/**
 * What changed in the house, turned into something worth saying.
 *
 * The card is handed `hass` on every state change of every entity in the house,
 * several times a second on a busy install. This module answers one question
 * about that flood — "did something the user put on *this* plan just happen?" —
 * and it answers it by remembering what it last saw, entity by entity.
 *
 * Remembering rather than comparing two `hass` objects is the whole design.
 * Home Assistant replaces the object on every push, but nothing in the contract
 * *promises* that, and a host that hands the same instance back (the dev
 * harness does, and so does anything that keeps a mutable façade) would leave a
 * card that trusted the identity permanently silent. The subsystems that get
 * this right — the lighting rig, the marker layer — all keep their own last
 * seen state, and so does this.
 *
 * It does not care *who* made the change. That is the point: the card's own
 * toggle, a wall switch, an automation at 3 a.m. and a voice assistant all
 * arrive as the same thing — a new state for an entity this card is showing.
 */

import { getEntityName } from '@/ha/registry';
import { formatEntityState, iconFor, isActiveState } from '@/ha/state-mapper';
import { DEFAULT_UI_CONFIG, type PlacedEntity, type ShortcutItem } from '@/types/config';
import type { HassEntity, HassEntityAttributeBase, HomeAssistant } from '@/types/hass';

/** How many changes the desktop panel keeps, when the config does not say. */
export const NOTIFICATION_LIMIT = DEFAULT_UI_CONFIG.notificationLimit;

/** A config that asks for more than this is asking for a logbook, not a card. */
export const MAX_NOTIFICATION_LIMIT = 20;

/** One thing that happened, ready to render. */
export interface StateChange {
  entityId: string;
  /** The name the plan uses for it — the placed override wins, as on the marker. */
  label: string;
  /** `mdi:*`, resolved exactly the way the marker's icon is. */
  icon: string;
  /** Formatted state it came from. */
  from: string;
  /** Formatted state it is in now. */
  to: string;
  /** Drives the accent, same rule the markers use. */
  active: boolean;
  at: number;
}

/**
 * A reading is not an event.
 *
 * A thermometer that ticks 21.4 -> 21.5 is not news, and three of them would
 * fill a five-slot panel inside a minute with nothing anyone asked to be told.
 * A sensor whose state is a word — `home`, `wet`, `detected` — is news, so the
 * test is on the value rather than on the domain.
 */
function isMeasurement(state: string, attrs: HassEntityAttributeBase): boolean {
  if (typeof attrs.unit_of_measurement === 'string' && attrs.unit_of_measurement !== '') return true;
  const trimmed = state.trim();
  return trimmed !== '' && Number.isFinite(Number(trimmed));
}

/**
 * `unknown` is the state of an entity nobody has heard from yet — a restarted
 * integration, a freshly added helper. Reporting the moment it stops being
 * unknown is reporting Home Assistant's own startup, not the house's.
 */
function isNoise(state: string): boolean {
  return state === '' || state === 'unknown';
}

/** Worth telling somebody about? The rule, on its own, so a test can hold it. */
export function isReportable(
  previous: HassEntity | undefined,
  next: HassEntity | undefined,
): boolean {
  if (!previous || !next) return false;
  if (previous.state === next.state) return false;
  if (isNoise(previous.state) || isNoise(next.state)) return false;
  return !isMeasurement(next.state, next.attributes ?? {});
}

/**
 * Stable empties. `?? []` at the call site would hand the watcher a fresh array
 * on every push and defeat the identity check its watched list is cached on.
 */
const NO_ENTITIES: readonly PlacedEntity[] = [];
const NO_SHORTCUTS: readonly ShortcutItem[] = [];

/**
 * The feed after new changes arrive.
 *
 * Every change is its own line. A lamp switched on and then off is two things
 * that happened, and collapsing them onto one row loses the one you were more
 * likely to have missed -- which is the opposite of what a feed is for. The
 * cost is real and deliberate: a lamp somebody is flicking can fill the whole
 * feed, and `keep` is what bounds that.
 */
export function keepLatest<T>(
  current: readonly T[],
  incoming: readonly T[],
  keep: number,
): T[] {
  const limit = Math.max(1, Math.floor(keep));
  const next = [...current, ...incoming];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/** Everything this card was given, each entity once. Placement order is kept. */
export function watchedEntities(
  entities: readonly PlacedEntity[] = [],
  shortcuts: readonly ShortcutItem[] = [],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...entities.map((e) => e.entity), ...shortcuts.map((s) => s.entity)]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** One change, as a line a person can read. */
export function describeChange(
  hass: HomeAssistant,
  before: HassEntity,
  after: HassEntity,
  placed: PlacedEntity | undefined,
  shortcutName: string | undefined,
  now: number,
): StateChange {
  const entityId = after.entity_id;
  const attrs = after.attributes ?? {};
  const registryIcon = (hass.entities?.[entityId] as { icon?: string | null } | undefined)?.icon;

  return {
    entityId,
    label: placed?.name?.trim() || shortcutName?.trim() || getEntityName(hass, entityId),
    icon: iconFor(entityId, attrs, placed, registryIcon ?? undefined, after.state),
    from: formatEntityState(hass, before),
    to: formatEntityState(hass, after),
    active: isActiveState(entityId, after.state, attrs),
    at: now,
  };
}

/**
 * Watches the entities one card was given and reports what moved.
 *
 * Stateful on purpose — see the module note. One of these per card; it holds
 * nothing but the last state object it saw per entity, so there is nothing to
 * dispose beyond dropping the card itself.
 */
export class StateWatcher {
  private readonly seen = new Map<string, HassEntity>();
  /** The watched list, rebuilt only when the config arrays are replaced. */
  private watched: string[] = [];
  private watchedFrom: readonly [unknown, unknown] = [null, null];

  /**
   * Fold a push in, and say what it changed.
   *
   * The first push after a reset says nothing at all, and does so without a
   * flag: an entity with no remembered state has nothing to have changed
   * *from*, which is the same rule that keeps a marker you dropped a second ago
   * from announcing itself.
   */
  update(
    hass: HomeAssistant,
    placed: readonly PlacedEntity[] | undefined,
    docked: readonly ShortcutItem[] | undefined,
    now: number = Date.now(),
  ): StateChange[] {
    const entities = placed ?? NO_ENTITIES;
    const shortcuts = docked ?? NO_SHORTCUTS;
    const watched = this.watchedFor(entities, shortcuts);
    if (watched.length === 0 || !hass.states) return [];

    let changes: StateChange[] | null = null;
    for (const entityId of watched) {
      const after = hass.states[entityId];
      const before = this.seen.get(entityId);
      if (after) this.seen.set(entityId, after);
      else this.seen.delete(entityId);

      if (!isReportable(before, after) || !before || !after) continue;
      // Allocated only once something the card is showing has actually moved;
      // this runs on every push Home Assistant makes.
      changes ??= [];
      changes.push(
        describeChange(
          hass,
          before,
          after,
          entities.find((entry) => entry.entity === entityId),
          shortcuts.find((entry) => entry.entity === entityId)?.name,
          now,
        ),
      );
    }
    return changes ?? [];
  }

  /** Forget the baseline. The next push primes it again and reports nothing. */
  reset(): void {
    this.seen.clear();
    this.watched = [];
    this.watchedFrom = [null, null];
  }

  /**
   * The watched list, cached against the config arrays it came from. They are
   * replaced wholesale whenever the config changes, so identity is the whole
   * dirty check — and this runs on every push.
   */
  private watchedFor(
    entities: readonly PlacedEntity[],
    shortcuts: readonly ShortcutItem[],
  ): string[] {
    if (this.watchedFrom[0] === entities && this.watchedFrom[1] === shortcuts) return this.watched;
    this.watchedFrom = [entities, shortcuts];
    this.watched = watchedEntities(entities, shortcuts);
    // An entity taken off the plan must not keep a slot in memory for the life
    // of the dashboard.
    const live = new Set(this.watched);
    for (const entityId of [...this.seen.keys()]) {
      if (!live.has(entityId)) this.seen.delete(entityId);
    }
    return this.watched;
  }
}
