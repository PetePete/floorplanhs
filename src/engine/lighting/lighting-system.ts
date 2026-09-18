/**
 * The lighting subsystem: one {@link LightRig} per placed light entity, the
 * sun/sky rig, and the budget that decides which lamps are allowed to stay
 * live at all.
 *
 * `syncLight` is on the hot path — it runs for every light entity on every HA
 * state push — so it does nothing but compare numbers and stage tween targets.
 * All GPU-visible work happens in `update`, which the render loop only calls
 * when a frame is actually drawn.
 */

import * as THREE from 'three';
import type { LevelDefinition, PlacedEntity, RenderConfig, RenderStyle, Vec3 } from '@/types/config';
import { DEFAULT_RENDER_CONFIG } from '@/types/config';
import type {
  ILightingSystem,
  LightSample,
  QualityTier,
  RenderContext,
} from '@/engine/contracts';
import { LightRig } from '@/engine/lighting/light-rig';
import { AmbientRig } from '@/engine/lighting/ambient-rig';
import { LightBudget, type LightCandidate } from '@/engine/lighting/light-budget';
import { RoomFill, type RoomFillLight, type RoomFillSource } from '@/engine/lighting/room-fill';

/**
 * Can a wall catch light?
 *
 * Only where a wall is drawn at all. The default style is a hidden-line
 * drawing: there the surfaces write depth but no colour, so a wall is a plane
 * you see the rest of the house through, and a tint on it is not light landing
 * on a wall — it *is* the wall, a filled grey panel where the drawing had an
 * outline and the room behind it in view.
 *
 * A line drawing already carries the light another way: a lit room's edges take
 * its colour. That is what a drawing made of lines has to offer, and it is the
 * right answer there, so this rule costs nothing.
 */
export function wallsCatchLight(walls: boolean, style: RenderStyle): boolean {
  return walls && style === 'solid';
}

/** A sample staged before `init(ctx)` — three.js objects may not exist yet. */
interface PendingLight {
  placed: PlacedEntity;
  sample: LightSample;
}

export class LightingSystem implements ILightingSystem {
  private ctx: RenderContext | null = null;

  private readonly root = new THREE.Group();
  private readonly rigs = new Map<string, LightRig>();
  private readonly budget = new LightBudget();
  private readonly ambientRig: AmbientRig;
  private readonly roomFill = new RoomFill();
  /** Explicit `entities[].room` overrides, by entity id. */
  private readonly roomHints = new Map<string, string | null>();
  /** Reused per frame; `apply` only ever reads it during the call. */
  private readonly fillSamples: RoomFillLight[] = [];

  /** Calls that arrived before `init`; replayed in order once the ctx exists. */
  private readonly pending = new Map<string, PendingLight>();

  /** Config object identity per entity — the viewer clones on config change,
   *  so a reference diff is a free and complete "did the YAML change" test. */
  private readonly appliedConfigs = new Map<string, PlacedEntity['light']>();

  /** Reused every evaluation; the budget runs on every light state change. */
  private readonly candidates: LightCandidate[] = [];

  private renderCfg: Required<RenderConfig>;
  private tier: QualityTier = 'high';
  private visibleLevels: Set<string> | null = null;

  private releaseLease: (() => void) | null = null;
  private modelChildCount = -1;
  private disposed = false;

  constructor(render?: RenderConfig) {
    this.renderCfg = { ...DEFAULT_RENDER_CONFIG, ...(render ?? {}) };
    this.roomFill.setEnabled(this.renderCfg.lightMode === 'room');
    this.roomFill.setStrength(this.renderCfg.roomFillStrength);
    this.roomFill.setFalloff(this.renderCfg.roomFillFalloff);
    this.roomFill.setWalls(wallsCatchLight(this.renderCfg.roomFillWalls, this.renderCfg.style));
    this.root.name = 'lighting';
    this.ambientRig = new AmbientRig({
      intensity: this.renderCfg.ambientIntensity,
      environment: true,
    });
  }

  /* ------------------------------------------------------------ lifecycle */

  init(ctx: RenderContext): void {
    this.ctx = ctx;
    this.tier = ctx.quality;
    ctx.scene.add(this.root);

    this.budget.setQuality(this.tier);

    this.ambientRig.init(ctx);

    for (const [entityId, entry] of this.pending) {
      this.applyLight(entityId, entry.placed, entry.sample);
    }
    this.pending.clear();
    this.budget.markDirty();
    ctx.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseLease?.();
    this.releaseLease = null;

    for (const rig of this.rigs.values()) rig.dispose();
    this.rigs.clear();
    this.pending.clear();
    this.appliedConfigs.clear();
    this.candidates.length = 0;
    this.budget.reset();

    this.roomFill.dispose();
    this.roomHints.clear();
    this.fillSamples.length = 0;

    this.ambientRig.dispose();
    this.root.parent?.remove(this.root);
    this.root.clear();
    this.ctx = null;
  }

  /* --------------------------------------------------------------- inputs */

  syncLight(placed: PlacedEntity, sample: LightSample): void {
    const entityId = placed.entity;
    if (!this.ctx) {
      this.pending.set(entityId, { placed, sample });
      return;
    }
    this.applyLight(entityId, placed, sample);
  }

  private applyLight(entityId: string, placed: PlacedEntity, sample: LightSample): void {
    const ctx = this.ctx;
    if (!ctx) return;

    this.roomHints.set(entityId, placed.room ?? null);

    let rig = this.rigs.get(entityId);
    if (!rig) {
      rig = new LightRig({
        entityId,
        position: placed.position,
        level: placed.level ?? null,
        config: placed.light,
        quality: this.tier,
        clippingPlanes: ctx.clippingPlanes,
        glow: this.renderCfg.glow,
      });
      rig.setEmissiveOnly(this.roomFillActive);
      this.root.add(rig.group);
      this.rigs.set(entityId, rig);
      this.appliedConfigs.set(entityId, placed.light);
      this.budget.markDirty();
    } else if (this.appliedConfigs.get(entityId) !== placed.light) {
      this.appliedConfigs.set(entityId, placed.light);
      rig.applyConfig(placed.light);
      this.budget.markDirty();
    }

    const p = rig.worldPosition;
    if (p.x !== placed.position[0] || p.y !== placed.position[1] || p.z !== placed.position[2]) {
      rig.setPosition(placed.position);
      this.budget.markDirty();
    }
    rig.setLevel(placed.level ?? null);
    rig.setCulledByLevel(this.isLevelHidden(placed.level ?? null));

    if (rig.setSample(sample)) {
      this.budget.markDirty();
      this.takeLease();
    }
    ctx.invalidate();
  }

  removeLight(entityId: string): void {
    this.pending.delete(entityId);
    this.appliedConfigs.delete(entityId);
    this.roomHints.delete(entityId);
    const rig = this.rigs.get(entityId);
    if (!rig) return;
    this.rigs.delete(entityId);
    rig.dispose();
    this.budget.forget(entityId);
    this.budget.markDirty();
    this.ctx?.invalidate();
  }

  /** Live during a drag: no tween, no budget churn, just move the rig. */
  moveLight(entityId: string, position: Vec3): void {
    const rig = this.rigs.get(entityId);
    if (rig) {
      rig.setPosition(position);
      rig.setCulledByClip(this.isClippedOut(rig.worldPosition));
    } else {
      const entry = this.pending.get(entityId);
      if (entry) entry.placed = { ...entry.placed, position };
    }
    this.ctx?.invalidate();
  }

  getLightIds(): string[] {
    const ids = [...this.rigs.keys()];
    for (const id of this.pending.keys()) if (!this.rigs.has(id)) ids.push(id);
    return ids;
  }

  /* ------------------------------------------------- optional wiring (extra) */

  /** Re-apply a changed render block (exposure, ambient level). */
  setRenderConfig(render: RenderConfig): void {
    const wasRoomFill = this.roomFillActive;
    this.renderCfg = { ...DEFAULT_RENDER_CONFIG, ...render };
    this.ambientRig.setAmbientIntensity(this.renderCfg.ambientIntensity);

    this.roomFill.setEnabled(this.roomFillActive);
    this.roomFill.setStrength(this.renderCfg.roomFillStrength);
    this.roomFill.setFalloff(this.renderCfg.roomFillFalloff);
    this.roomFill.setWalls(wallsCatchLight(this.renderCfg.roomFillWalls, this.renderCfg.style));
    for (const rig of this.rigs.values()) rig.setGlow(this.renderCfg.glow);
    if (wasRoomFill !== this.roomFillActive) {
      for (const rig of this.rigs.values()) rig.setEmissiveOnly(this.roomFillActive);
      this.budget.markDirty();
    }
    this.ctx?.invalidate();
  }

  private get roomFillActive(): boolean {
    return this.renderCfg.lightMode === 'room';
  }

  /**
   * Hand the loaded house over so rooms can be indexed. Not part of
   * `ILightingSystem`: only the room-fill mode needs it, and a viewer that never
   * calls it simply gets no fill.
   */
  setModel(root: THREE.Object3D | null, levels: readonly LevelDefinition[]): void {
    this.roomFill.setModel(root, levels, this.ctx?.clippingPlanes ?? null);
    for (const rig of this.rigs.values()) rig.setEmissiveOnly(this.roomFillActive);
    this.refreshRoomFill();
    this.ctx?.invalidate();
  }

  /** Rooms the model actually has, for the editor's room picker. */
  get roomCount(): number {
    return this.roomFill.roomCount;
  }

  /** Read-only view of the per-room fill, for whatever else wants to show it. */
  get fillSource(): RoomFillSource {
    return this.roomFill;
  }

  /** Fires when a room's fill colour actually changed, not every frame. */
  setFillListener(cb: (() => void) | null): void {
    this.roomFill.onChange = cb;
  }

  /** Lift each room's tint with its storey; see `engine/model/explode.ts`. */
  setLevelOffsets(offsets: ReadonlyMap<string, number> | null): void {
    this.roomFill.setLevelOffsets(offsets);
    this.ctx?.invalidate();
  }

  /** What the drawing stands on, so the room tint can read against it. */
  setGroundDark(dark: boolean): void {
    this.roomFill.setGroundDark(dark);
    this.ctx?.invalidate();
  }

  /**
   * Hide the lamps of hidden storeys. Not part of `ILightingSystem`, so the
   * Viewer has to opt in; until it does, section clipping still culls lights.
   */
  setVisibleLevels(levelIds: string[] | null): void {
    this.visibleLevels = levelIds && levelIds.length > 0 ? new Set(levelIds) : null;
    this.roomFill.setVisibleLevels(levelIds);
    for (const rig of this.rigs.values()) rig.setCulledByLevel(this.isLevelHidden(rig.level));
    this.budget.markDirty();
    this.ctx?.invalidate();
  }

  /** Hard cap on simultaneously active lights; null restores the tier default. */
  setMaxLights(max: number | null): void {
    this.budget.setMaxLights(max);
    this.ctx?.invalidate();
  }


  /* --------------------------------------------------------------- update */

  update(dt: number, ctx: RenderContext): void {
    if (this.disposed) return;

    if (ctx.quality !== this.tier) {
      this.tier = ctx.quality;
      this.budget.setQuality(this.tier);
      for (const rig of this.rigs.values()) rig.setQuality(this.tier);
      this.budget.markDirty();
    }

    this.refreshModelBounds(ctx);

    let animating = false;

    const cameraPosition = ctx.activeCamera.position;
    if (this.rigs.size > 0 && this.budget.shouldEvaluate(now(), cameraPosition)) {
      this.evaluateBudget(cameraPosition);
    }

    for (const rig of this.rigs.values()) {
      if (rig.update(dt)) animating = true;
    }

    // Unconditional, and deliberately so. Gating this on "a rig animated this
    // frame" loses the final value of any tween that completes inside a single
    // update, and loses the whole thing when a lamp's state changes without a
    // tween at all. It walks a handful of rigs and writes 72 floats; next to
    // everything else a frame does, that is free.
    if (this.roomFillActive) this.refreshRoomFill();

    if (animating) this.takeLease();
    else this.dropLease();
  }

  /**
   * The Viewer does not hand model bounds to the lighting system, so the sun's
   * bounds are taken from the model root the first time it has content
   * and again whenever the model is swapped.
   */
  private refreshModelBounds(ctx: RenderContext): void {
    const count = ctx.modelRoot.children.length;
    if (count === 0 || count === this.modelChildCount) return;
    this.modelChildCount = count;
    scratchBox.setFromObject(ctx.modelRoot);
  }

  private evaluateBudget(cameraPosition: THREE.Vector3): void {
    const list = this.candidates;
    list.length = 0;
    for (const rig of this.rigs.values()) {
      rig.setCulledByClip(this.isClippedOut(rig.worldPosition));
      if (!rig.countsAgainstBudget) {
        // Emissive-only rigs cost no shader slot; they are never budgeted out.
        rig.setCulledByBudget(false);
        continue;
      }
      list.push(rig.getCandidate());
    }

    const grants = this.budget.evaluate(list, cameraPosition);
    for (const [entityId, rig] of this.rigs) {
      if (!rig.countsAgainstBudget) continue;
      rig.setCulledByBudget(!grants.active.has(entityId));
    }
    list.length = 0;
  }

  private isLevelHidden(levelId: string | null): boolean {
    if (!this.visibleLevels || !levelId) return false;
    return !this.visibleLevels.has(levelId);
  }

  /**
   * three.js keeps the half-space with a non-negative signed distance, so a
   * light behind any active section plane has been cut away with the room it
   * lives in and must stop lighting the rest of the house.
   */
  private isClippedOut(position: THREE.Vector3): boolean {
    const planes = this.ctx?.clippingPlanes;
    if (!planes || planes.length === 0) return false;
    for (let i = 0; i < planes.length; i += 1) {
      if (planes[i].distanceToPoint(position) < 0) return true;
    }
    return false;
  }

  /** Rebuild the per-room fill colours from every rig's current tween state. */
  private refreshRoomFill(): void {
    const samples = this.fillSamples;
    samples.length = 0;
    for (const [entityId, rig] of this.rigs) {
      const weight = rig.fillWeight;
      if (weight <= 1e-4) continue;
      samples.push({
        room: this.roomHints.get(entityId) ?? null,
        level: rig.level,
        position: rig.worldPosition,
        color: rig.fillColor,
        weight,
        radius: rig.fillRadius,
      });
    }
    this.roomFill.apply(samples);
  }

  /* ---------------------------------------------------------------- lease */

  private takeLease(): void {
    if (this.releaseLease || !this.ctx) return;
    this.releaseLease = this.ctx.holdContinuous();
  }

  private dropLease(): void {
    if (!this.releaseLease) return;
    this.releaseLease();
    this.releaseLease = null;
  }
}

const scratchBox = new THREE.Box3();

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
