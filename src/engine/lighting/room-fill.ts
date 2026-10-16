/**
 * Room fill: a lamp that is on tints its whole room evenly — floor, walls,
 * ceiling and furniture — instead of casting a physically correct pool of
 * light around itself.
 *
 * ## Why this is not done with three.js lights
 *
 * A real light has no idea what a room is. Making one stop at a wall needs a
 * shadow map, and a shadow-casting point light costs six cube-face passes per
 * refresh — the single most expensive thing this card can do, and the reason
 * shadows are off by default. Turning them on for every lamp just to get a
 * crisp room boundary would be backwards.
 *
 * ## How it works instead
 *
 * The room boundary is resolved once, at load, and baked into the geometry:
 * every vertex gets a room index. A single merged overlay mesh then re-draws
 * every surface that belongs to a room, translucent, with the room's fill
 * colour looked up per fragment from one uniform array.
 *
 * An overlay rather than a change to the surface materials, because the default
 * style is a hidden-line drawing: there, the real surfaces write depth but no
 * colour, so anything shaded onto them is invisible by construction. The
 * overlay works in both styles, is one draw call, and is a shader this file
 * owns end to end — no splicing into three.js's own chunks, which fails
 * silently whenever they are renamed.
 *
 * ## Walls
 *
 * Floors, ceilings and furniture carry `userData.room` from the model builders.
 * Walls do not: they are merged into one mesh per storey, and Sweet Home 3D
 * records no wall-to-room association at all — a wall's two faces belong to two
 * different rooms, so there is no answer at mesh level.
 *
 * They are handled by `slotAt`, which the edge overlay calls per line vertex.
 * The test is boundary-inclusive on purpose: a wall's inner face lies exactly
 * on the room polygon it faces, while its outer face is a wall thickness
 * beyond, so each side of a shared wall resolves to the room it looks at
 * without any offsetting or guesswork. That is also why this does not try to
 * step along vertex normals — a wall's *corner* vertices sit at the building
 * corner, outside the room in the perpendicular axis, and no offset along the
 * face normal brings them back in.
 */

import * as THREE from 'three';
import type { LevelDefinition } from '@/types/config';
import { pointInTriangles } from '@/util/math';

/** GLSL's, so the shader and the edge lines cannot drift apart. */
function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Rooms per model. Sized to cover a large house; the uniform array costs
 * MAX_ROOMS * 3 floats whether or not they are used, and beyond this the
 * remaining rooms simply never light rather than the shader failing to compile.
 */
export const MAX_ROOMS = 24;

/**
 * Lamps that may lay down a pool of light at once. Beyond this a lamp still
 * lights its room — it just stops shaping where the light lands; see the
 * `any` fallback in the wash fragment.
 */
export const MAX_POOLS = 16;

/**
 * How much of a lit room's tint survives where no lamp reaches.
 *
 * Not zero, and that is the whole balance of this mode. The pool is what makes
 * the light read as light rather than as a coloured rectangle; the floor under
 * it is what keeps "which room is on" answerable from across the room, which is
 * the question the card exists to answer.
 */
const POOL_FLOOR = 0.22;

/**
 * How much of the floor's strength a wall's pool is drawn at.
 *
 * Well under it, because a wall is not a floor: you see a room's near wall from
 * behind and its far wall from in front, so every pixel in the middle of a room
 * is covered twice over before the floor underneath is counted at all. The
 * backface term takes the first bite out of that and this takes the second.
 */
const WASH_WALL_SCALE = 0.62;

/**
 * Over how many metres a wall's light dies as it leaves its room.
 *
 * Measured from the room's real outline, so a wall lights as far as the room
 * reaches and then goes out over this distance.
 *
 * It has to *fit on the geometry that exists*. A piece of wall is kept or
 * dropped by where its middle falls, so a kept piece reaches at most about two
 * thirds of {@link WALL_MIN_CELL_M} past the room. Ask for a wider fade than
 * that and it never reaches zero before the geometry ends: the light stops at
 * whatever value it had got down to, along the edge of the cut, which is the
 * staircase this fade exists to remove.
 */
export const WALL_BOUNDS_FEATHER_M = 0.15;

/**
 * How small a piece of wall is cut before the overlay stops asking which room
 * it faces, in metres.
 *
 * A wall face arrives as two triangles spanning the whole wall, and a triangle
 * can only belong to one room -- the room is flat across it. So a wall running
 * past the end of the room it was attributed to went on being lit for as far as
 * the triangle reached, and no clamp against a *bounding box* can stop that: a
 * room's box is bigger than the room wherever the room is not a rectangle, and
 * few rooms are.
 *
 * Cutting happens only where it settles something -- see `attributeWall`. A
 * face standing wholly inside one room stays the two triangles it arrived as,
 * however large; only a stretch that crosses a boundary is cut, down to this,
 * which puts the edge of the light within half of it. Splitting every wall to a
 * fixed grid instead took a two-room test house from 36 vertices to 6732, and
 * would have done far worse to a real one.
 */
const WALL_MIN_CELL_M = 0.35;

/** Stops a degenerate triangle from splitting forever. */
const WALL_SPLIT_DEPTH = 8;

/**
 * How far a corner is stepped towards the middle of its own triangle before the
 * room index is asked about it, in metres.
 *
 * A wall's corner vertices sit at the *building's* corner, outside the room in
 * the perpendicular axis -- the room index says so in its own header. Asked
 * where they are, they answer "no room", and a face lying entirely within one
 * room looks as though it straddles a boundary. A few centimetres towards the
 * middle of the face is enough to get off the corner and nowhere near enough to
 * leave the room.
 */
const WALL_PROBE_INSET_M = 0.12;

/**
 * How far up a wall the tint holds before it starts to go, as a fraction of the
 * storey height.
 *
 * A lamp hangs near the ceiling, so a straight distance falloff is *strongest*
 * along the top of the wall -- and the top of the wall is where the drawing has
 * its hardest line, the one the eye follows around the room. Colour laid right
 * up to it reads as a painted band rather than as light, and stops the wall
 * from dissolving into the dark the way a lit room does.
 *
 * So the light holds through the lower part of the wall and is gone by the
 * ceiling, which is the opposite of what a photometer would say and what the
 * drawing needs.
 */
const WALL_TOP_FADE_FROM = 0.45;

/**
 * How square-on a wall has to be turned before its light is at full strength.
 *
 * A hard front/back test is a switch, and the card draws an axonometric: the
 * view direction is the same everywhere, so a whole wall crosses that switch at
 * once and pops from lit to dark as the house is turned. Worse near the top of
 * the orbit, where a vertical wall sits within a few degrees of edge-on and the
 * smallest move flips it.
 *
 * A wall seen edge-on has almost no surface facing you anyway, so fading it in
 * over the first few degrees costs nothing and turns the switch into a turn.
 */
const WALL_FACING_FADE = 0.3;

/** Vertex attribute holding the 1-based room index; 0 means "no room". */
const ROOM_ATTRIBUTE = 'fpRoom';

/** Vertex attribute flagging a wall, which is lit in three dimensions. */
const WALL_ATTRIBUTE = 'fpWall';

/** Vertex attribute: metres from here to leaving the room. Negative outside. */
const INSIDE_ATTRIBUTE = 'fpInside';

/** Reused by `attributeWall`, which runs once per piece of every wall at load. */
const scratchCentroid = new THREE.Vector3();
const scratchProbe = new THREE.Vector3();
const scratchMiddle = new THREE.Vector3();

/** The middle of a triangle. Reused, so read it before calling again. */
function middleOf(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): THREE.Vector3 {
  return scratchMiddle.copy(a).add(b).add(c).multiplyScalar(1 / 3);
}

/** Rooms are open at the top of their storey; slabs sit slightly outside it. */
const LEVEL_SLACK_M = 0.12;

/** Meshes of this pseudo-room carry no room of their own. See the module note. */
const STRUCTURE_ROOM = 'structure';

/** Per-room accumulator layout: r, g, b, summed weight, peak weight. */
const ACC_STRIDE = 5;

/** Room names are user text and may contain anything but a NUL. */
const KEY_SEPARATOR = '\u0000';

function roomKey(level: string, room: string): string {
  return `${level}${KEY_SEPARATOR}${room}`;
}

export interface RoomShape {
  level: string;
  room: string;
  /** Height of this room's own floor; see `locate`. */
  floorY: number;
  /** Floor polygon as world-space XZ triangles, flat: [ax,az,bx,bz,cx,cz, …]. */
  triangles: Float32Array;
  /**
   * The room's own outline as world-space XZ segments, flat: [ax,az,bx,bz, …].
   *
   * The edges of the triangulation that only one triangle uses, which is the
   * boundary of the whole soup however it happens to be cut up. Kept so the
   * overlay can measure how far a point is from leaving the room, rather than
   * only whether it has.
   */
  outline: Float32Array;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  minY: number;
  maxY: number;
}

/**
 * What the edge overlay needs to draw a lit room's lines in its light colour.
 * Deliberately narrow: the overlay must not be able to reach into the room
 * index and mutate it.
 */
export interface RoomFillSource {
  /**
   * How far a lit room's colour should be taken below white before use, so a
   * near-white lamp still reads against a light ground. 1 on a dark one.
   */
  readonly litScale: number;
  /** Room slot for a mesh that declares one, or -1. */
  slotForMesh(mesh: THREE.Object3D): number;
  /**
   * Room slot for a world point, or -1. Boundary-inclusive, which is what makes
   * it usable on wall geometry: a wall's inner face lies exactly on the room
   * polygon it faces, and its outer face a wall thickness beyond it.
   */
  slotAt(x: number, y: number, z: number, level?: string | null): number;
  /** Name of the room a world point falls in, or null when it is outside. */
  roomNameAt(x: number, y: number, z: number, level?: string | null): string | null;
  /** Current fill of a slot into `out`; returns its 0..1 level, 0 when dark. */
  levelInto(slot: number, out: THREE.Color): number;
  /**
   * How much of a lit room's colour something at this height should take: 1
   * down at the floor, falling to 0 at the ceiling.
   *
   * The wash and the edge lines share it so the surface of a wall and the line
   * along the top of it cannot disagree about where the light stops.
   */
  litFalloffAt(slot: number, y: number): number;
}

/** One lamp's contribution, in linear RGB already scaled by its weight. */
export interface RoomFillLight {
  room: string | null;
  level: string | null;
  position: THREE.Vector3;
  color: THREE.Color;
  weight: number;
  /** Metres to where this lamp's pool has fallen to nothing. */
  radius: number;
}

/**
 * How opaque a fully lit room's floor tint is, and how far its hue is taken
 * below white first — both depending on what the drawing is standing on.
 *
 * A lamp's colour is close to white. Over a dark ground it reads as light,
 * which is exactly right. Over a *light* ground at the same strength it is
 * very nearly invisible, because it is almost the colour already there. So on
 * light the hue is deepened and given more weight: the room reads as a richer
 * wash of the light's colour instead of a paler one.
 */
const WASH_ON_DARK = { opacity: 0.5, tint: 1 };
const WASH_ON_LIGHT = { opacity: 0.62, tint: 0.5 };

/**
 * How much of a lamp's own hue the wash keeps, against white.
 *
 * A lamp's colour is normalised on its brightest channel, so whatever the bulb
 * is, red comes out at 1 and the other two carry the whole difference. For a
 * warm bulb that is a deeply saturated orange: 2900 K lands on rgb(255,174,103)
 * and an orange-tinted one on rgb(255,157,71). Photographed, that is simply
 * what the room looks like, because the eye white-balances the whole picture.
 * The drawing gives it nothing to balance against -- the ambient stays neutral
 * and the walls stay white -- so the full chroma reads as paint on the floor
 * rather than as a lamp being on.
 *
 * Halfway to white keeps the warmth and drops the colour: the same two lamps
 * become rgb(255,219,198) and rgb(255,213,193), and a cool bulb stays
 * recognisably cool. The hue that is left still separates one room from the
 * next, which is what the wash is for.
 */
export const WASH_HUE_KEEP = 0.5;

/**
 * Floor faces pointing away from the camera are drawn at a fraction of that. A
 * room is a box seen from outside: without this you look through the near
 * wall's back face *and* the far wall's front face and every room reads as
 * double strength, with the corners darkest of all.
 *
 * Walls do not get the fraction. They get nothing — see the discard in the
 * fragment shader, which is the rule that keeps the light on the side of the
 * wall the lamp is actually on.
 */
const WASH_BACKFACE = 0.45;

/**
 * The clipping chunks are included by hand. three.js splices them into its own
 * materials but leaves a `ShaderMaterial` alone — it only supplies the uniform
 * and `NUM_CLIPPING_PLANES` — so without these the overlay is the one thing in
 * the scene a cross-section does not cut, and a lit room bleeds straight
 * through the cut face.
 *
 * `clipping_planes_vertex` reads a variable literally named `mvPosition`, hence
 * the name below.
 */
const WASH_VERTEX = /* glsl */ `
#include <common>
#include <clipping_planes_pars_vertex>
attribute float fpRoom;
attribute float fpWall;
attribute float fpInside;
flat varying float vFpRoom;
flat varying float vFpWall;
varying float vFpInside;
varying vec3 vFpNormal;
varying vec3 vFpView;
varying vec3 vFpWorld;
uniform float fpRoomLift[${MAX_ROOMS}];
void main() {
  vFpRoom = fpRoom;
  vFpWall = fpWall;
  // Interpolated, unlike the room: how far this point is from leaving the room
  // is a distance, and a distance across a triangle is exactly what a varying
  // is for. This is what keeps the edge of the light off the triangulation.
  vFpInside = fpInside;
  vFpNormal = normalize(normalMatrix * normal);
  // The wash was built by copying every vertex into world space, so the
  // attribute *is* the world position and a pool can be measured against it
  // without a matrix.
  //
  // Deliberately the position *before* the storey lift below. The lamps are not
  // parented to the storeys and so are never lifted at all; measuring a lifted
  // surface against an unlifted lamp would drop every pool through the floor
  // the moment the storeys came apart.
  vFpWorld = position;
  // The overlay is one merged mesh in world space, so the exploded view cannot
  // move it by parenting the way it moves a storey's geometry. Each vertex
  // already carries its room, so it carries its storey's lift with it.
  int liftIndex = int(fpRoom + 0.5) - 1;
  vec3 lifted = position;
  if (liftIndex >= 0) lifted.y += fpRoomLift[liftIndex];
  vec4 mvPosition = modelViewMatrix * vec4(lifted, 1.0);
  vFpView = -mvPosition.xyz;
  gl_Position = projectionMatrix * mvPosition;
  #include <clipping_planes_vertex>
}
`;

const WASH_FRAGMENT = /* glsl */ `
#include <common>
#include <clipping_planes_pars_fragment>
flat varying float vFpRoom;
flat varying float vFpWall;
varying float vFpInside;
varying vec3 vFpNormal;
varying vec3 vFpView;
varying vec3 vFpWorld;
uniform vec3 fpRoomFill[${MAX_ROOMS}];
/** xyz = the lamp's world position, w = pool radius in metres. */
uniform vec4 fpPools[${MAX_POOLS}];
/** x = strength against the brightest lamp in the same room, y = slot + 1. */
uniform vec2 fpPoolMeta[${MAX_POOLS}];
/** x = the room's floor, y = its ceiling. */
uniform vec2 fpRoomY[${MAX_ROOMS}];
uniform float fpPoolMix;
uniform float fpWallMix;
uniform float fpWashOpacity;
uniform float fpWashTint;
void main() {
  #include <clipping_planes_fragment>
  int index = int(vFpRoom + 0.5) - 1;
  if (index < 0) discard;
  bool wall = vFpWall > 0.5;
  if (wall && fpWallMix <= 0.0) discard;
  vec3 fill = fpRoomFill[index];
  float level = max(fill.r, max(fill.g, fill.b));
  if (level <= 0.001) discard;

  // A wall is lit only across the room it belongs to.
  //
  // A floor mesh belongs to one room and answers for every one of its pixels.
  // A wall does not: walls are merged into one mesh per storey, and a single
  // face can run the length of two rooms -- kitchen and hall on one plane, two
  // triangles between them. The room index is flat across a triangle, so
  // without this the whole face lights up when either room does, and the light
  // crosses a wall that is standing right there.
  //
  // Each vertex was measured against the room's real outline on the way in, and
  // a distance interpolates where a room index cannot. So the light ends where
  // the room does, on a straight edge, instead of on whichever triangles
  // happened to survive being cut up.
  float bounded = 1.0;
  if (wall) {
    bounded = smoothstep(-${WALL_BOUNDS_FEATHER_M}, 0.0, vFpInside);

    // Let it go before the ceiling line. See WALL_TOP_FADE_FROM.
    vec2 span = fpRoomY[index];
    float up = clamp((vFpWorld.y - span.x) / max(span.y - span.x, 0.001), 0.0, 1.0);
    bounded *= 1.0 - smoothstep(${WALL_TOP_FADE_FROM}, 1.0, up);

    if (bounded <= 0.0) discard;
  }

  // Each lamp lays a soft disc of light on the floor under itself. The pools
  // are packed from the front, so the first empty slot ends the walk.
  float pooled = 0.0;
  bool lit = false;
  for (int i = 0; i < ${MAX_POOLS}; i++) {
    vec2 meta = fpPoolMeta[i];
    if (meta.y < 0.5) break;
    if (abs(meta.y - float(index + 1)) > 0.5) continue;
    vec4 pool = fpPools[i];
    lit = true;
    // A floor is measured flat and a wall in three dimensions. Flat, because a
    // ceiling lamp is metres above its own floor and a straight distance would
    // dim the pool directly under it; in three dimensions on a wall, because
    // that is what puts the bright patch level with the lamp and lets it fall
    // away towards the floor and the ceiling.
    float d = wall ? length(vFpWorld - pool.xyz) : length(vFpWorld.xz - pool.xz);
    float t = clamp(d / max(pool.w, 0.001), 0.0, 1.0);
    // (1 - t*t) squared: one under the lamp, nothing at the rim, and flat at
    // both ends, so neither the hotspot nor the rim of the pool draws a ring.
    float f = 1.0 - t * t;
    f = f * f * meta.x;
    // Screened rather than summed: a second lamp fills the room in further
    // without the overlap between the two burning out.
    pooled += f - pooled * f;
  }

  // A room whose lamps all missed out on a pool slot keeps the flat wash it
  // had before, which is dimmer than it should be but never darker than off.
  float shaped = lit ? mix(1.0, ${POOL_FLOOR} + (1.0 - ${POOL_FLOOR}) * pooled, fpPoolMix) : 1.0;

  float towards = dot(normalize(vFpNormal), normalize(vFpView));

  // A wall is lit on one side only: the side the lamp is on.
  //
  // Every wall is in here twice, once per face, and the room a face looks into
  // decides which lamps light it. The near wall of a room has its lit face
  // pointing away from you -- so without this you read that face *through* the
  // wall, as a panel of light standing in front of the room it belongs to.
  // That is the wrong wall, at the wrong depth, and in a hidden-line drawing,
  // where the wall itself paints nothing, it is the only thing you see.
  //
  // What survives is the far wall of the room, whose lit face is turned towards
  // you -- the wall you would see lit if you took the near one away, and taking
  // the near one away is exactly what this drawing does. Faded in rather than
  // switched on; see WALL_FACING_FADE.
  float turned = smoothstep(0.0, ${WALL_FACING_FADE}, towards);
  if (wall && turned <= 0.0) discard;

  float facing = towards > 0.0 ? 1.0 : ${WASH_BACKFACE};
  float surface = wall ? ${WASH_WALL_SCALE} * fpWallMix * bounded * turned : 1.0;
  // Normalise the hue out of the level so a dim lamp tints rather than greys,
  // and take it half-way to white on the way past. See WASH_HUE_KEEP.
  vec3 hue = mix(vec3(1.0), fill / level, ${WASH_HUE_KEEP.toFixed(2)});
  gl_FragColor = vec4(
    hue * fpWashTint,
    clamp(level * shaped, 0.0, 1.0) * fpWashOpacity * facing * surface
  );

  // A lamp's colour arrives linear and the canvas wants sRGB. three.js writes
  // that conversion into its own materials through this include and nowhere
  // else, so a hand-written shader that leaves it out is not merely a little
  // dark: the lower half of the curve is squeezed hardest, green and blue lose
  // far more of themselves than red does, and warm white comes out orange.
  #include <colorspace_fragment>
}
`;

export class RoomFill {
  /** Shared by every patched material, so one write updates them all. */
  private readonly uniform = { value: new Float32Array(MAX_ROOMS * 3) };
  private readonly washOpacity = { value: WASH_ON_DARK.opacity };
  private readonly washTint = { value: WASH_ON_DARK.tint };
  private readonly roomLift = { value: new Float32Array(MAX_ROOMS) };
  /** Per room: the floor it stands on and the ceiling above it. */
  private readonly roomY = { value: new Float32Array(MAX_ROOMS * 2) };
  private readonly pools = { value: new Float32Array(MAX_POOLS * 4) };
  private readonly poolMeta = { value: new Float32Array(MAX_POOLS * 2) };
  private readonly poolMix = { value: 1 };
  private readonly wallMix = { value: 1 };
  /** Staged pools before their gains are known: slot, x, y, z, radius, weight. */
  private readonly poolScratch = new Float32Array(MAX_POOLS * 6);
  private groundDark = true;
  private wash: THREE.Mesh | null = null;
  private washMaterial: THREE.ShaderMaterial | null = null;
  private readonly shapes: RoomShape[] = [];
  private readonly slotOf = new Map<string, number>();
  private enabled = false;
  private strength = 1;
  private visibleLevels: Set<string> | null = null;
  /** Set when the uniform no longer matches the lights; cleared by `flush`. */
  private dirty = false;

  /* ----------------------------------------------------------------- model */

  /**
   * Index the rooms of a freshly loaded model and prepare its geometry. Safe to
   * call with the same model twice; stamping is idempotent per geometry.
   */
  setModel(
    root: THREE.Object3D | null,
    levels: readonly LevelDefinition[],
    clippingPlanes: THREE.Plane[] | null = null,
  ): void {
    this.clearModel();
    if (!root) return;

    root.updateMatrixWorld(true);
    const byRoom = collectRoomMeshes(root);
    const levelById = new Map(levels.map((l) => [l.id, l]));

    let capped = 0;
    for (const [key, entry] of byRoom) {
      if (this.shapes.length >= MAX_ROOMS) {
        capped += 1;
        continue;
      }
      const shape = buildShape(entry, levelById.get(entry.level));
      if (!shape) continue;
      this.slotOf.set(key, this.shapes.length);
      this.shapes.push(shape);
    }

    if (capped > 0) {
      console.warn(
        '[floorplan-3d] %d rooms past the limit of %d will not light. See MAX_ROOMS.',
        capped,
        MAX_ROOMS,
      );
    }

    if (this.shapes.length === 0) return;

    // The outline is what the wall fade is measured against, and a room without
    // one fades nothing -- silently, and everywhere. It has happened once
    // already; it is not going to happen quietly a second time.
    const blind = this.shapes.filter((shape) => shape.outline.length === 0);
    if (blind.length > 0) {
      console.warn(
        '[floorplan-3d] %d of %d rooms have no usable outline (%s); walls will light to their full extent',
        blind.length,
        this.shapes.length,
        blind.map((shape) => shape.room).join(', '),
      );
    }

    // Before the wash: the shader reads these for every wall fragment, and a
    // model whose rooms had not been measured yet would light none of them.
    const span = this.roomY.value;
    span.fill(0);
    for (let i = 0; i < this.shapes.length; i += 1) {
      const shape = this.shapes[i];
      span[i * 2] = shape.floorY;
      // `maxY` carries the slack that makes the room's Y test forgiving at its
      // edges; the ceiling the eye sees is that much lower.
      span[i * 2 + 1] = shape.maxY - LEVEL_SLACK_M;
    }

    this.buildWash(root, clippingPlanes);
  }

  /**
   * One merged overlay of the lit rooms' floors and walls, in a single draw call.
   *
   * Floors used to be the whole of it, because a room is a box and a flat tint
   * on every face of it stacks: near wall's back face, far wall's front face,
   * floor, ceiling — four layers over the middle of a room, muddiest exactly in
   * the corners. What makes the walls worth having now is that the tint is no
   * longer flat. A pool falls off with distance from its lamp, so the two wall
   * faces a line of sight crosses are at different strengths and rarely both
   * near their brightest; the backface term and {@link WASH_WALL_SCALE} take
   * the rest of the stacking out.
   *
   * Ceilings stay out. A ceiling is the one surface nobody is looking at, and
   * in a plan or an exploded view it is all you can see of the storey below.
   *
   * Positions are copied into world space rather than the source meshes being
   * re-rendered with a second material, so this stays one draw call however
   * many rooms there are.
   */
  private buildWash(root: THREE.Object3D, clippingPlanes: THREE.Plane[] | null): void {
    const positions: number[] = [];
    const normals: number[] = [];
    const rooms: number[] = [];
    const walls: number[] = [];
    const insides: number[] = [];

    const normal = new THREE.Vector3();

    const emit = (triangle: readonly THREE.Vector3[], slot: number, isWall: boolean): void => {
      const shape = this.shapes[slot];
      for (const corner of triangle) {
        rooms.push(slot + 1);
        walls.push(isWall ? 1 : 0);
        // A floor is its room and never leaves it; only a wall has to say how
        // far it is from the edge.
        insides.push(isWall && shape ? insideDistance(shape, corner.x, corner.z) : 1);
        positions.push(corner.x, corner.y, corner.z);
        normals.push(normal.x, normal.y, normal.z);
      }
    };

    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      if (mesh.userData.fp3dInternal === true) return;
      const part = mesh.userData.part;
      const isWall = part === 'walls';
      if (part !== 'floor' && !isWall) return;

      // A floor answers for all of its vertices at once. A wall answers for none
      // of them, and cannot be asked vertex by vertex either: a wall's corner
      // vertices sit at the *building's* corner, outside the room in the
      // perpendicular axis, and the room index says so itself. The room is
      // flat across a triangle, so one such corner as the provoking vertex
      // unlights the whole triangle -- a wedge of dark wall split along the
      // triangulation, which is not a shape anything in a house has.
      //
      // So a wall is asked once per triangle, at the centroid. A centroid is in
      // the middle of a face by construction, never at a corner of anything.
      const declared = isWall ? -1 : this.slotForMesh(mesh);
      if (!isWall && declared < 0) return;
      const level = typeof mesh.userData.level === 'string' ? mesh.userData.level : null;

      const geometry = mesh.geometry;
      const position = geometry.getAttribute('position');
      if (!position) return;
      const source = geometry.getAttribute('normal');
      const index = geometry.getIndex();
      const count = index ? index.count : position.count;

      for (let i = 0; i + 2 < count; i += 3) {
        const at0 = index ? index.getX(i) : i;
        const at1 = index ? index.getX(i + 1) : i + 1;
        const at2 = index ? index.getX(i + 2) : i + 2;

        // One normal for the triangle, read once. A wall is a box and a floor
        // is a slab, so the three vertices of either agree -- there is nothing
        // to interpolate, and the pieces a wall is cut into can all be handed
        // the same one.
        if (source) {
          normal.fromBufferAttribute(source, at0).transformDirection(mesh.matrixWorld);
        } else {
          normal.set(0, 1, 0);
        }

        const corners: THREE.Vector3[] = [];
        for (const at of [at0, at1, at2]) {
          corners.push(
            new THREE.Vector3().fromBufferAttribute(position, at).applyMatrix4(mesh.matrixWorld),
          );
        }

        if (isWall) this.attributeWall(corners[0], corners[1], corners[2], level, normal, emit);
        else emit(corners, declared, false);
      }
    });

    if (positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute(ROOM_ATTRIBUTE, new THREE.Float32BufferAttribute(rooms, 1));
    geometry.setAttribute(WALL_ATTRIBUTE, new THREE.Float32BufferAttribute(walls, 1));
    geometry.setAttribute(INSIDE_ATTRIBUTE, new THREE.Float32BufferAttribute(insides, 1));

    const material = new THREE.ShaderMaterial({
      uniforms: {
        fpRoomFill: this.uniform,
        fpWashOpacity: this.washOpacity,
        fpWashTint: this.washTint,
        fpRoomLift: this.roomLift,
        fpPools: this.pools,
        fpPoolMeta: this.poolMeta,
        fpRoomY: this.roomY,
        fpPoolMix: this.poolMix,
        fpWallMix: this.wallMix,
      },
      vertexShader: WASH_VERTEX,
      fragmentShader: WASH_FRAGMENT,
      transparent: true,
      // Never occlude, and never hide behind itself: this is a tint over
      // surfaces that already wrote the depth it is being tested against.
      depthWrite: false,
      // No polygon offset, however tempting. The overlay is an exact copy of
      // surfaces that have already written depth, so every fragment ties, and
      // the default LessEqual test hands a tie to the later draw — which is
      // this. Biasing it towards the camera on top of that is enough to push a
      // room's wash through the ten centimetres of the wall in front of it, and
      // light coming through a wall is a worse fault than any it cures.
      side: THREE.DoubleSide,
      // Unconditional: the planes array is shared and starts empty, so deciding
      // this from its length at build time means the overlay is compiled
      // without clipping and never picks it up when a cut is made later.
      clipping: true,
    });
    if (clippingPlanes) material.clippingPlanes = clippingPlanes;

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'roomFillWash';
    // Excluded from the section controller's ghost clone, the edge overlay and
    // picking: it mirrors geometry all three have already handled.
    mesh.userData.fp3dInternal = true;
    mesh.userData.noPick = true;
    mesh.renderOrder = 1;
    mesh.raycast = () => {};
    root.add(mesh);

    this.wash = mesh;
    this.washMaterial = material;
  }

  /* ---------------------------------------------------------------- lights */

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.dirty = true;
  }

  setStrength(strength: number): void {
    if (this.strength === strength) return;
    this.strength = strength;
    this.dirty = true;
  }

  /**
   * How much of the room's tint is shaped into pools under its lamps.
   *
   * 0 is the flat wash this mode started as — every square metre of a lit room
   * the same. 1 puts the light where the lamps are and lets the far corners
   * fall away, which is what a lit room looks like.
   */
  /**
   * Whether the pools climb the walls as well as lying on the floor.
   *
   * A uniform rather than a rebuild: the wall geometry is in the overlay either
   * way, and a fragment that is switched off discards before it costs anything,
   * so this can be turned over live without touching a buffer.
   */
  setWalls(enabled: boolean): void {
    const next = enabled ? 1 : 0;
    if (this.wallMix.value === next) return;
    this.wallMix.value = next;
    this.dirty = true;
  }

  setFalloff(falloff: number): void {
    const next = falloff < 0 ? 0 : falloff > 1 ? 1 : falloff;
    if (this.poolMix.value === next) return;
    this.poolMix.value = next;
    this.dirty = true;
  }

  /**
   * Recompute every room's fill from the current lamps. Cheap enough to run on
   * every frame that has any tweening light; there are only ever a handful.
   *
   * Two lamps in one room do not add up to twice the brightness — the room is
   * lit or it is not. The strongest one sets the level and the colours mix by
   * weight, which is what "the room is on" looks like.
   */
  apply(lights: Iterable<RoomFillLight>): void {
    if (this.shapes.length === 0) return;

    const acc = this.scratch();
    const staged = this.poolScratch;
    let poolCount = 0;

    if (this.enabled) {
      for (const light of lights) {
        if (light.weight <= 1e-4) continue;
        const slot = this.slotFor(light);
        if (slot < 0) continue;
        const at = slot * ACC_STRIDE;
        acc[at] += light.color.r * light.weight;
        acc[at + 1] += light.color.g * light.weight;
        acc[at + 2] += light.color.b * light.weight;
        acc[at + 3] += light.weight;
        acc[at + 4] = Math.max(acc[at + 4], light.weight);

        // Staged rather than written: a pool's strength is relative to the
        // brightest lamp in its room, and that is only known once every lamp
        // has been counted.
        if (poolCount < MAX_POOLS && light.radius > 0) {
          const to = poolCount * 6;
          staged[to] = slot;
          staged[to + 1] = light.position.x;
          staged[to + 2] = light.position.y;
          staged[to + 3] = light.position.z;
          staged[to + 4] = light.radius;
          staged[to + 5] = light.weight;
          poolCount += 1;
        }
      }
    }
    this.writePools(staged, poolCount, acc);

    const out = this.uniform.value;
    let changed = false;
    for (let i = 0; i < this.shapes.length; i += 1) {
      const shape = this.shapes[i];
      if (this.visibleLevels && shape.level && !this.visibleLevels.has(shape.level)) {
        if (out[i * 3] !== 0 || out[i * 3 + 1] !== 0 || out[i * 3 + 2] !== 0) changed = true;
        out[i * 3] = 0;
        out[i * 3 + 1] = 0;
        out[i * 3 + 2] = 0;
        continue;
      }
      const at = i * ACC_STRIDE;
      const total = acc[at + 3];
      // Colour is the weighted mean; level is the strongest lamp alone. Summing
      // would make a room with four lamps four times as bright as the same room
      // with one, which is not what "the room is on" looks like.
      const scale = total > 0 ? (acc[at + 4] * this.strength) / total : 0;
      const r = acc[at] * scale;
      const g = acc[at + 1] * scale;
      const b = acc[at + 2] * scale;
      if (out[i * 3] !== r || out[i * 3 + 1] !== g || out[i * 3 + 2] !== b) changed = true;
      out[i * 3] = r;
      out[i * 3 + 1] = g;
      out[i * 3 + 2] = b;
    }
    this.dirty = false;
    // Rewriting the edge colours walks every line vertex, so it happens on a
    // real change rather than on every frame the fill is recomputed.
    if (changed) this.onChange?.();
  }

  /**
   * Work out which room a piece of wall faces, cutting it up only where that
   * cannot be answered for the whole of it at once.
   *
   * The test is the room's real outline, run on the CPU where the floor
   * polygons already live, so the lit stretch of a wall follows the room itself
   * rather than the box around it. A face whose middle and corners all agree is
   * emitted whole however large it is; one that straddles a boundary is halved
   * through its longest edge and each half asked again, down to
   * {@link WALL_MIN_CELL_M}.
   *
   * Pieces belonging to no room are dropped rather than handed to the shader to
   * discard: the outer faces of exterior walls and the far stretch of every
   * shared wall are most of the wall geometry in a model, and none of it could
   * ever be drawn.
   */
  private attributeWall(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    level: string | null,
    normal: THREE.Vector3,
    emit: (triangle: readonly THREE.Vector3[], slot: number, isWall: boolean) => void,
    depth = 0,
  ): void {
    const middle = scratchCentroid.copy(a).add(b).add(c).multiplyScalar(1 / 3);
    const here = this.slotAt(middle.x, middle.y, middle.z, level);

    const ab = a.distanceTo(b);
    const bc = b.distanceTo(c);
    const ca = c.distanceTo(a);
    const longest = Math.max(ab, bc, ca);

    if (longest > WALL_MIN_CELL_M && depth < WALL_SPLIT_DEPTH) {
      const agreed =
        this.probeSlot(a, middle, level) === here &&
        this.probeSlot(b, middle, level) === here &&
        this.probeSlot(c, middle, level) === here;
      if (!agreed) {
        // Through the midpoint of the longest edge, which keeps the halves well
        // shaped however thin the triangle was. Cut into splinters instead,
        // their middles would line up down the face and answer the room
        // question no better than the whole triangle did.
        if (longest === ab) {
          const m = a.clone().add(b).multiplyScalar(0.5);
          this.attributeWall(a, m, c, level, normal, emit, depth + 1);
          this.attributeWall(m, b, c, level, normal, emit, depth + 1);
        } else if (longest === bc) {
          const m = b.clone().add(c).multiplyScalar(0.5);
          this.attributeWall(a, b, m, level, normal, emit, depth + 1);
          this.attributeWall(a, m, c, level, normal, emit, depth + 1);
        } else {
          const m = c.clone().add(a).multiplyScalar(0.5);
          this.attributeWall(a, b, m, level, normal, emit, depth + 1);
          this.attributeWall(m, b, c, level, normal, emit, depth + 1);
        }
        return;
      }
    }

    this.emitPiece(a, b, c, here, level, normal, emit);
  }

  /**
   * Hand one piece of wall to every room it reaches into, not only to the room
   * it stands in.
   *
   * A wall between two rooms is one surface, and each room's light has to be
   * able to die on it. Give the piece only to the room its middle falls in and
   * the light stops dead on that room's boundary at whatever strength it had:
   * the neighbour's geometry starts there, but it carries the *neighbour's*
   * distance, so there is nothing for the first room to fade across. That is a
   * hard full-brightness edge down the middle of a shared wall, and it was most
   * of this house.
   *
   * So a piece belongs to its own room at full strength and to any room within
   * a feather of it as well, each copy carrying its own distance. The far
   * copy's fade completes inside the feather and the rest of it is fragments
   * the shader throws away -- and when the neighbour is dark, the copy costs
   * nothing at all, because an unlit room discards on its level.
   */
  private emitPiece(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    here: number,
    level: string | null,
    normal: THREE.Vector3,
    emit: (triangle: readonly THREE.Vector3[], slot: number, isWall: boolean) => void,
  ): void {
    if (here >= 0) emit([a, b, c], here, true);

    this.forEachRoomReached(a, b, c, level, here, normal, (slot) =>
      emit([a, b, c], slot, true),
    );
  }

  /**
   * Every room this piece of wall reaches into, other than the one it stands in.
   *
   * Measured a few centimetres along the face's own normal, and that is the
   * whole of it. A wall is ten centimetres thick and the fade is fifteen, so
   * asked where they *are*, the two faces of a shared wall are each inside the
   * other's fade -- and copying across that gap is not a cross-fade at all, it
   * is a room lighting the far side of the wall it stops at. Which is light
   * through a wall, the complaint this feature has already earned once.
   *
   * Stepping along the normal first asks the question that actually matters:
   * is that room on the side this face looks at? Along a shared wall the
   * neighbour is behind it and is not copied. Where one room's stretch of a
   * face gives way to the next room's, the neighbour is in front of it and is
   * -- which is exactly the junction the fade exists for.
   */
  private forEachRoomReached(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    level: string | null,
    here: number,
    normal: THREE.Vector3,
    visit: (slot: number) => void,
  ): void {
    const middle = middleOf(a, b, c);
    const size = Math.max(a.distanceTo(middle), b.distanceTo(middle), c.distanceTo(middle));
    const reach = WALL_BOUNDS_FEATHER_M + size;

    for (let slot = 0; slot < this.shapes.length; slot += 1) {
      if (slot === here) continue;
      const shape = this.shapes[slot];
      if (level && shape.level && shape.level !== level) continue;
      if (middle.y < shape.minY || middle.y > shape.maxY) continue;
      if (middle.x < shape.minX - reach || middle.x > shape.maxX + reach) continue;
      if (middle.z < shape.minZ - reach || middle.z > shape.maxZ + reach) continue;

      // Any corner within the feather is enough: a piece reaching into the fade
      // band by one edge still has to carry that band.
      const near =
        this.facing(shape, a, normal) > -WALL_BOUNDS_FEATHER_M ||
        this.facing(shape, b, normal) > -WALL_BOUNDS_FEATHER_M ||
        this.facing(shape, c, normal) > -WALL_BOUNDS_FEATHER_M;
      if (!near) continue;

      // …and the piece as a whole has to be near, not merely touching with one
      // corner. The copy is shaded by interpolating the distance across the
      // triangle, which only approximates the real field while the triangle is
      // small; a piece whose middle is far outside would carry a lit room well
      // past its own wall however near one of its corners happens to be.
      if (this.facing(shape, middle, normal) < -(WALL_BOUNDS_FEATHER_M + WALL_MIN_CELL_M)) continue;

      visit(slot);
    }
  }

  /** How far into `shape` a point on a face lies, looked at from that face. */
  private facing(shape: RoomShape, point: THREE.Vector3, normal: THREE.Vector3): number {
    const probe = scratchProbe.copy(point).addScaledVector(normal, WALL_PROBE_INSET_M);
    return insideDistance(shape, probe.x, probe.z);
  }

  /** The room at a corner, asked a few centimetres in. See WALL_PROBE_INSET_M. */
  private probeSlot(corner: THREE.Vector3, middle: THREE.Vector3, level: string | null): number {
    const reach = corner.distanceTo(middle);
    const t = reach > 0 ? Math.min(0.5, WALL_PROBE_INSET_M / reach) : 0;
    const probe = scratchProbe.copy(corner).lerp(middle, t);
    return this.slotAt(probe.x, probe.y, probe.z, level);
  }

  /**
   * Publish the staged pools, packed from the front.
   *
   * Packed densely because the shader stops walking at the first empty slot,
   * which is what keeps the cost of this proportional to the lamps that are on
   * rather than to the size of the array.
   */
  private writePools(staged: Float32Array, count: number, acc: Float32Array): void {
    const out = this.pools.value;
    const meta = this.poolMeta.value;
    for (let i = 0; i < count; i += 1) {
      const from = i * 6;
      const slot = staged[from];
      const peak = acc[slot * ACC_STRIDE + 4];
      const to = i * 4;
      out[to] = staged[from + 1];
      out[to + 1] = staged[from + 2];
      out[to + 2] = staged[from + 3];
      out[to + 3] = staged[from + 4];
      meta[i * 2] = peak > 0 ? staged[from + 5] / peak : 0;
      meta[i * 2 + 1] = slot + 1;
    }
    // One cleared slot is the terminator; the rest never gets read.
    if (count < MAX_POOLS) meta[count * 2 + 1] = 0;
  }

  /**
   * What the drawing stands on. Not the theme: an opaque `render.background`
   * overrules it, and the tint has to answer to what is actually behind it.
   */
  setGroundDark(dark: boolean): void {
    if (this.groundDark === dark) return;
    this.groundDark = dark;
    const wash = dark ? WASH_ON_DARK : WASH_ON_LIGHT;
    this.washOpacity.value = wash.opacity;
    this.washTint.value = wash.tint;
    this.dirty = true;
    this.onChange?.();
  }

  /** How far a lit hue is taken below white; see `setGroundDark`. */
  get litScale(): number {
    return this.washTint.value;
  }

  /** See {@link RoomFillSource.litFalloffAt}. The curve the shader runs, in TS. */
  litFalloffAt(slot: number, y: number): number {
    const shape = this.shapes[slot];
    if (!shape) return 1;
    const ceiling = shape.maxY - LEVEL_SLACK_M;
    const height = ceiling - shape.floorY;
    if (!(height > 0)) return 1;
    const up = clamp01((y - shape.floorY) / height);
    return 1 - smoothstep(WALL_TOP_FADE_FROM, 1, up);
  }

  /** Lift each room's tint with its storey in the exploded view. */
  setLevelOffsets(offsets: ReadonlyMap<string, number> | null): void {
    const lift = this.roomLift.value;
    for (let i = 0; i < this.shapes.length; i += 1) {
      lift[i] = offsets?.get(this.shapes[i].level) ?? 0;
    }
  }

  /** Hide the wash of a storey that is not on screen. */
  setVisibleLevels(levelIds: string[] | null): void {
    this.visibleLevels = levelIds && levelIds.length > 0 ? new Set(levelIds) : null;
    this.dirty = true;
  }

  /**
   * Room slot for a mesh, from the room its builder stamped on it. Structure
   * meshes return -1: a wall belongs to the rooms on *both* sides, so there is
   * no honest answer and its lines stay neutral.
   */
  slotForMesh(mesh: THREE.Object3D): number {
    const room = typeof mesh.userData.room === 'string' ? mesh.userData.room : '';
    if (!room || room === STRUCTURE_ROOM) return -1;
    const level = typeof mesh.userData.level === 'string' ? mesh.userData.level : '';
    return this.slotOf.get(roomKey(level, room)) ?? -1;
  }

  slotAt(x: number, y: number, z: number, level?: string | null): number {
    return this.locate(x, y, z, level);
  }

  roomNameAt(x: number, y: number, z: number, level?: string | null): string | null {
    const slot = this.locate(x, y, z, level);
    return slot < 0 ? null : this.shapes[slot].room;
  }

  /** Reads back what `apply` wrote. Returns the 0..1 level, 0 when unlit. */
  levelInto(slot: number, out: THREE.Color): number {
    if (slot < 0 || slot >= this.shapes.length) return 0;
    const at = slot * 3;
    const v = this.uniform.value;
    const level = Math.max(v[at], v[at + 1], v[at + 2]);
    if (level <= 0.001) return 0;
    // Hue without the level, so the caller decides how to spend the brightness.
    out.setRGB(v[at] / level, v[at + 1] / level, v[at + 2] / level, THREE.LinearSRGBColorSpace);
    return Math.min(level, 1);
  }

  /** Called after every `apply` that changed something. */
  onChange: (() => void) | null = null;

  /** True while the uniform is known to be stale (mode or strength changed). */
  get needsApply(): boolean {
    return this.dirty;
  }

  get roomCount(): number {
    return this.shapes.length;
  }

  /** Which room a world point falls in, or null. Exposed for placement UI. */
  roomAt(point: THREE.Vector3): string | null {
    const slot = this.locate(point.x, point.y, point.z);
    return slot < 0 ? null : this.shapes[slot].room;
  }

  dispose(): void {
    this.clearModel();
  }

  /* --------------------------------------------------------------- private */

  private slotFor(light: RoomFillLight): number {
    if (light.room) {
      const explicit = this.slotOf.get(roomKey(light.level ?? '', light.room));
      if (explicit !== undefined) return explicit;

      // A room name with no level qualifier still has to resolve, and a house
      // routinely has the same name on more than one storey — a bathroom over
      // a bathroom, a hall over a hall. Taking the first key that answers to
      // the name gave both lamps to one of them, so the other never lit at all
      // however plainly its lamp was on. The lamp is standing in exactly one
      // of them; ask the floor before asking the list.
      const here = this.locate(light.position.x, light.position.y, light.position.z, light.level);
      if (here >= 0 && this.shapes[here].room === light.room) return here;
      for (const [key, slot] of this.slotOf) {
        if (key.endsWith(`${KEY_SEPARATOR}${light.room}`)) return slot;
      }
      return here;
    }
    return this.locate(light.position.x, light.position.y, light.position.z, light.level);
  }

  /**
   * The room a world point falls in.
   *
   * Storeys deliberately overlap here: each room's height range is its storey
   * plus a hand's width above and below, so a lamp just under a ceiling or a
   * line just above a floor still counts as inside. That slack is also why the
   * first match is the wrong answer — a lamp two centimetres above an upstairs
   * floor is inside the *cellar's* range too, and on a real house 14 of 17
   * rooms lit the wrong storey because the cellar came first in the list.
   *
   * So the point belongs to the room whose own floor is directly beneath it,
   * and an explicit storey — a placed lamp records one — settles it outright.
   */
  private locate(x: number, y: number, z: number, level?: string | null): number {
    let best = -1;
    let bestFloor = -Infinity;
    for (let i = 0; i < this.shapes.length; i += 1) {
      const s = this.shapes[i];
      if (level && s.level && s.level !== level) continue;
      // Same tolerance as the triangle test, or the cheap reject throws away
      // exactly the boundary hits that test exists to accept.
      if (x < s.minX - EDGE_TOLERANCE_M || x > s.maxX + EDGE_TOLERANCE_M) continue;
      if (z < s.minZ - EDGE_TOLERANCE_M || z > s.maxZ + EDGE_TOLERANCE_M) continue;
      if (y < s.minY || y > s.maxY) continue;
      if (!pointInTriangles(s.triangles, x, z, EDGE_TOLERANCE_M)) continue;

      // Floors at or below the point win over floors above it, and among those
      // the highest one — the storey you would be standing on.
      const floor = s.floorY <= y + EDGE_TOLERANCE_M ? s.floorY : -1e6 - s.floorY;
      if (floor > bestFloor) {
        bestFloor = floor;
        best = i;
      }
    }
    // An explicit storey that has no room at that point is a miss worth
    // retrying without it: the storey may be right and the polygon just short.
    if (best < 0 && level) return this.locate(x, y, z, null);
    return best;
  }

  private clearModel(): void {
    if (this.wash) {
      this.wash.removeFromParent();
      this.wash.geometry.dispose();
      this.wash = null;
    }
    this.washMaterial?.dispose();
    this.washMaterial = null;
    this.shapes.length = 0;
    this.slotOf.clear();
    this.uniform.value.fill(0);
  }

  private readonly accumulator = new Float32Array(MAX_ROOMS * ACC_STRIDE);
  private scratch(): Float32Array {
    this.accumulator.fill(0);
    return this.accumulator;
  }
}

/**
 * The boundary of a triangle soup: every edge that only one triangle uses.
 *
 * A room arrives as triangles and nothing else -- the floor meshes *are* the
 * polygon -- so its outline has to be recovered rather than read. An edge
 * shared by two triangles is interior to the room; an edge used once is on the
 * way out of it. Endpoints are keyed at millimetre precision, which is finer
 * than any floor plan states and coarse enough that two triangles meeting at a
 * shared corner agree they are touching.
 */
export function outlineOf(triangles: Float32Array): Float32Array {
  const seen = new Map<string, number>();
  const at = (i: number): [number, number] => [triangles[i], triangles[i + 1]];
  const key = (a: [number, number], b: [number, number]): string => {
    const one = `${Math.round(a[0] * 1000)},${Math.round(a[1] * 1000)}`;
    const two = `${Math.round(b[0] * 1000)},${Math.round(b[1] * 1000)}`;
    return one < two ? `${one}|${two}` : `${two}|${one}`;
  };

  const edges: Array<[[number, number], [number, number]]> = [];
  for (let i = 0; i + 5 < triangles.length; i += 6) {
    const a = at(i);
    const b = at(i + 2);
    const c = at(i + 4);
    for (const edge of [
      [a, b],
      [b, c],
      [c, a],
    ] as Array<[[number, number], [number, number]]>) {
      const k = key(edge[0], edge[1]);
      seen.set(k, (seen.get(k) ?? 0) + 1);
      edges.push(edge);
    }
  }

  const out: number[] = [];
  for (const edge of edges) {
    if (seen.get(key(edge[0], edge[1])) !== 1) continue;
    out.push(edge[0][0], edge[0][1], edge[1][0], edge[1][1]);
  }
  return new Float32Array(out);
}

/**
 * Metres from a point to leaving the room: positive inside, negative outside.
 *
 * Interpolated across a triangle by the shader, which is the whole reason for
 * measuring rather than testing. A yes/no answer per triangle puts the edge of
 * the light on the triangulation; a distance puts it on the room.
 */
export function insideDistance(shape: RoomShape, x: number, z: number): number {
  const outline = shape.outline;
  if (outline.length === 0) return 0;

  let nearest = Infinity;
  for (let i = 0; i + 3 < outline.length; i += 4) {
    const ax = outline[i];
    const az = outline[i + 1];
    const dx = outline[i + 2] - ax;
    const dz = outline[i + 3] - az;
    const lengthSq = dx * dx + dz * dz;
    let t = lengthSq > 0 ? ((x - ax) * dx + (z - az) * dz) / lengthSq : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = x - (ax + dx * t);
    const pz = z - (az + dz * t);
    const d = px * px + pz * pz;
    if (d < nearest) nearest = d;
  }

  const distance = Math.sqrt(nearest);
  return pointInTriangles(shape.triangles, x, z, EDGE_TOLERANCE_M) ? distance : -distance;
}

/* ------------------------------------------------------------------ index */

interface RoomMeshes {
  level: string;
  room: string;
  floors: THREE.Mesh[];
  all: THREE.Mesh[];
}

function collectRoomMeshes(root: THREE.Object3D): Map<string, RoomMeshes> {
  const byRoom = new Map<string, RoomMeshes>();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const room = typeof mesh.userData.room === 'string' ? mesh.userData.room : '';
    if (!room || room === STRUCTURE_ROOM) return;
    const level = typeof mesh.userData.level === 'string' ? mesh.userData.level : '';
    const key = roomKey(level, room);
    let entry = byRoom.get(key);
    if (!entry) {
      entry = { level, room, floors: [], all: [] };
      byRoom.set(key, entry);
    }
    entry.all.push(mesh);
    if (mesh.userData.part === 'floor') entry.floors.push(mesh);
  });
  return byRoom;
}

/**
 * The floor meshes *are* the room polygon — triangulated, in world space and
 * exact for any shape Sweet Home 3D can draw. Reconstructing an outline from
 * them would only lose information.
 */
function buildShape(
  entry: RoomMeshes,
  level: LevelDefinition | undefined,
): RoomShape | null {
  const sources = entry.floors.length > 0 ? entry.floors : entry.all;
  const triangles: number[] = [];
  const bounds = new THREE.Box3();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();

  for (const mesh of sources) {
    const position = mesh.geometry.getAttribute('position');
    if (!position) continue;
    const index = mesh.geometry.getIndex();
    const triCount = index ? index.count / 3 : position.count / 3;
    for (let t = 0; t < triCount; t += 1) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(position, i0).applyMatrix4(mesh.matrixWorld);
      b.fromBufferAttribute(position, i1).applyMatrix4(mesh.matrixWorld);
      c.fromBufferAttribute(position, i2).applyMatrix4(mesh.matrixWorld);
      // The *top* of the slab, and only the top.
      //
      // A floor slab is a box: sides, an underside and a top. The sides are
      // degenerate in XZ and were already dropped here. The underside was not,
      // and it projects onto exactly the same quad as the top -- which is
      // invisible to a point-in-polygon test, and fatal to `outlineOf`: with
      // both faces present every boundary edge is used twice, the "edge used
      // once" rule keeps nothing, and every room comes out with no outline at
      // all. That made the wall fade a no-op on every model in the world.
      //
      // `triangleArea2D` is the y of the face normal, negated, so an upward
      // face is the negative half.
      if (triangleArea2D(a, b, c) > -1e-6) continue;
      triangles.push(a.x, a.z, b.x, b.z, c.x, c.z);
    }
    bounds.expandByObject(mesh);
  }

  if (triangles.length === 0 || bounds.isEmpty()) return null;

  const minY = level ? level.elevation - LEVEL_SLACK_M : bounds.min.y - LEVEL_SLACK_M;
  const maxY = level ? level.elevation + level.height + LEVEL_SLACK_M : bounds.max.y + 3;

  return {
    level: entry.level,
    room: entry.room,
    floorY: level ? level.elevation : bounds.max.y,
    triangles: new Float32Array(triangles),
    minX: bounds.min.x,
    maxX: bounds.max.x,
    minZ: bounds.min.z,
    maxZ: bounds.max.z,
    outline: outlineOf(new Float32Array(triangles)),
    minY,
    maxY,
  };
}

function triangleArea2D(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  return (b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z);
}

/**
 * How far outside a room polygon still counts as inside, in metres.
 *
 * A wall's inner face is meant to land exactly on the polygon it faces, but the
 * two numbers come from different places in the file — a wall thickness and a
 * traced outline — and float arithmetic finishes the job: 2.95 - 3.00 is not
 * -0.05. Without a tolerance a wall face resolves to no room roughly half the
 * time, at random.
 *
 * Comfortably under the thinnest interior wall, so the far face of a partition
 * is never pulled into the near room.
 */
const EDGE_TOLERANCE_M = 0.03;

