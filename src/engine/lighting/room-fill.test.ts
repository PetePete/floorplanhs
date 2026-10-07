import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { buildFromSh3d } from '@/engine/model/sh3d/sh3d-build';
import {
  TEST_HOME_TWO_ROOMS_SH3D,
  TWO_ROOMS,
  TWO_ROOM_CENTRES,
} from '@/engine/model/sh3d/test-home';
import {
  insideDistance,
  WALL_BOUNDS_FEATHER_M,
  WASH_HUE_KEEP,
  MAX_POOLS,
  MAX_ROOMS,
  outlineOf,
  RoomFill,
  type RoomFillLight,
  type RoomShape,
} from '@/engine/lighting/room-fill';

/**
 * The point of room fill is that a lit room stops at its walls. Everything here
 * tests that boundary, because a fill that leaks into the neighbouring room is
 * indistinguishable from a plain point light — the thing this mode exists to
 * replace.
 */

const house = buildFromSh3d(TEST_HOME_TWO_ROOMS_SH3D(), { textures: false });

function fresh(): RoomFill {
  const fill = new RoomFill();
  // A model is only indexed once; each test gets its own so stamping and the
  // material patch start from a clean state.
  fill.setModel(house.root, house.levels);
  return fill;
}

/** Centre of a named room's floor mesh, lifted to about lamp height. */
function lampIn(room: string): THREE.Vector3 {
  const mesh = [...house.nodes.values()].find(
    (node) => node.userData.room === room && node.userData.part === 'floor',
  ) as THREE.Mesh | undefined;
  expect(mesh, `a floor mesh for room "${room}"`).toBeDefined();
  const box = new THREE.Box3().setFromObject(mesh!);
  const centre = box.getCenter(new THREE.Vector3());
  centre.y = box.max.y + 2;
  return centre;
}

/** Wide enough that a pool covers a test room; the falloff has its own tests. */
const DEFAULT_TEST_RADIUS = 8;

function light(position: THREE.Vector3, color = new THREE.Color(1, 1, 1)): RoomFillLight {
  return { room: null, level: null, position, color, weight: 1, radius: DEFAULT_TEST_RADIUS };
}

describe('room index', () => {
  it('finds the rooms the model declares', () => {
    const fill = fresh();
    expect(fill.roomCount).toBeGreaterThan(1);
    expect(fill.roomCount).toBeLessThanOrEqual(MAX_ROOMS);
    fill.dispose();
  });

  it('places a point inside a room in that room and nowhere else', () => {
    const fill = fresh();
    const rooms = [...house.nodes.values()]
      .filter((n) => n.userData.part === 'floor' && typeof n.userData.room === 'string')
      .map((n) => n.userData.room as string);
    expect(rooms.length).toBeGreaterThan(1);

    for (const room of new Set(rooms)) {
      expect(fill.roomAt(lampIn(room)), `lamp in ${room}`).toBe(room);
    }
    fill.dispose();
  });

  it('keeps the two rooms apart across the partition', () => {
    const fill = fresh();
    expect(fill.roomAt(new THREE.Vector3(...TWO_ROOM_CENTRES.west))).toBe(TWO_ROOMS.west);
    expect(fill.roomAt(new THREE.Vector3(...TWO_ROOM_CENTRES.east))).toBe(TWO_ROOMS.east);
    // Inside the partition itself, which belongs to neither.
    expect(fill.roomAt(new THREE.Vector3(0, 2.2, 0))).toBeNull();
    fill.dispose();
  });

  it('names the room a point falls in, for drag-and-drop', () => {
    // Dropping a marker outside a room records the one it came from, which is
    // what makes the leader line appear; that needs a name, not a slot index.
    const fill = fresh();
    expect(fill.roomNameAt(...TWO_ROOM_CENTRES.west)).toBe(TWO_ROOMS.west);
    expect(fill.roomNameAt(...TWO_ROOM_CENTRES.east)).toBe(TWO_ROOMS.east);
    expect(fill.roomNameAt(40, 2.2, 40), 'outside the building').toBeNull();
    fill.dispose();
  });

  it('puts a point outside the building in no room at all', () => {
    const fill = fresh();
    expect(fill.roomAt(new THREE.Vector3(500, 1.5, 500))).toBeNull();
    fill.dispose();
  });

  it('stamps a room index onto the geometry', () => {
    const fill = fresh();
    let stamped = 0;
    let nonZero = 0;
    house.root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const attribute = mesh.geometry.getAttribute('fpRoom');
      if (!attribute) return;
      stamped += 1;
      for (let i = 0; i < attribute.count; i += 1) {
        if (attribute.getX(i) > 0) {
          nonZero += 1;
          break;
        }
      }
    });
    expect(stamped).toBeGreaterThan(0);
    expect(nonZero).toBeGreaterThan(0);
    fill.dispose();
  });

  it('removes the attribute again on dispose, so a reload re-stamps cleanly', () => {
    const fill = fresh();
    fill.dispose();
    let remaining = 0;
    house.root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh && mesh.geometry.getAttribute('fpRoom')) remaining += 1;
    });
    expect(remaining).toBe(0);
  });
});

describe('fill levels', () => {
  it('lights nothing while the mode is off', () => {
    const fill = fresh();
    const rooms = roomNames();
    fill.apply([light(lampIn(rooms[0]))]);
    expect(uniformOf(fill)).toBe(0);
    fill.dispose();
  });

  it('lights the room a lamp stands in, and only that one', () => {
    const fill = fresh();
    fill.setEnabled(true);
    fill.apply([light(new THREE.Vector3(...TWO_ROOM_CENTRES.west))]);

    const values = uniformArray(fill);
    // Exactly one room's r, g, b — the neighbour across the partition stays 0.
    expect(values.filter((v) => v > 0).length).toBe(3);

    const west = [...values];
    fill.apply([light(new THREE.Vector3(...TWO_ROOM_CENTRES.east))]);
    const east = uniformArray(fill);
    expect(east.filter((v) => v > 0).length).toBe(3);
    // Different slots, or the two rooms are not actually distinguished.
    expect(east.findIndex((v) => v > 0)).not.toBe(west.findIndex((v) => v > 0));
    fill.dispose();
  });

  it('does not make a second lamp in the same room twice as bright', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const room = roomNames()[0];
    const one = lampIn(room);

    fill.apply([light(one)]);
    const single = uniformArray(fill).reduce((a, b) => a + b, 0);

    const other = one.clone();
    other.x += 0.2;
    fill.apply([light(one), light(other)]);
    const pair = uniformArray(fill).reduce((a, b) => a + b, 0);

    expect(pair).toBeCloseTo(single, 5);
    fill.dispose();
  });

  it('mixes the colours of two lamps rather than picking one', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const room = roomNames()[0];
    const a = lampIn(room);
    const b = a.clone();
    b.x += 0.2;

    fill.apply([
      { ...light(a), color: new THREE.Color(1, 0, 0) },
      { ...light(b), color: new THREE.Color(0, 0, 1) },
    ]);

    const values = uniformArray(fill);
    const slot = values.findIndex((v) => v > 0);
    // Red and blue at equal weight give an even split, with no green.
    expect(values[slot]).toBeCloseTo(values[slot + 2], 5);
    expect(values[slot + 1]).toBe(0);
    fill.dispose();
  });

  it('scales with strength', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const at = lampIn(roomNames()[0]);

    fill.apply([light(at)]);
    const base = uniformOf(fill);
    fill.setStrength(0.5);
    fill.apply([light(at)]);
    expect(uniformOf(fill)).toBeCloseTo(base * 0.5, 5);
    fill.dispose();
  });

  it('ignores a lamp that is off', () => {
    const fill = fresh();
    fill.setEnabled(true);
    fill.apply([{ ...light(lampIn(roomNames()[0])), weight: 0 }]);
    expect(uniformOf(fill)).toBe(0);
    fill.dispose();
  });

  it('honours an explicit room override over the position', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const rooms = roomNames();

    fill.apply([light(lampIn(rooms[0]))]);
    const byPosition = [...uniformArray(fill)];

    // Same lamp, but told it belongs to a different room.
    fill.apply([{ ...light(lampIn(rooms[0])), room: rooms[1] }]);
    const byName = [...uniformArray(fill)];

    expect(byName).not.toEqual(byPosition);
    expect(byName.filter((v) => v > 0).length).toBe(3);
    fill.dispose();
  });
});

/**
 * The overlay is the whole feature: without it a lit room tints nothing at all,
 * and in the default hidden-line style there is no other surface it could tint.
 */
describe('fill overlay', () => {
  function overlay(fill: RoomFill): THREE.Mesh | null {
    return (fill as unknown as { wash: THREE.Mesh | null }).wash;
  }

  it('builds one mesh covering the rooms', () => {
    const fill = fresh();
    const mesh = overlay(fill);
    expect(mesh, 'the overlay mesh').not.toBeNull();
    expect(mesh!.geometry.getAttribute('position').count).toBeGreaterThan(0);
    expect(mesh!.geometry.getAttribute('fpRoom')).toBeDefined();
    fill.dispose();
  });

  it('covers floors and walls, and leaves the ceilings alone', () => {
    const fill = fresh();
    const mesh = overlay(fill)!;
    const position = mesh.geometry.getAttribute('position');
    const walls = mesh.geometry.getAttribute('fpWall');
    expect(walls, 'a wall flag per vertex').toBeDefined();

    let wallVertices = 0;
    let top = 0;
    for (let i = 0; i < position.count; i += 1) {
      if (walls.getX(i) > 0.5) wallVertices += 1;
      top = Math.max(top, position.getY(i));
    }

    // Walls reach up from the floor…
    expect(wallVertices, 'wall vertices in the overlay').toBeGreaterThan(0);
    expect(top, 'the overlay reaches wall height').toBeGreaterThan(0.5);

    // …and nothing else comes with them. Counted per part against the source
    // meshes rather than measured in Y, because a wall runs the full height of
    // its storey and so overlaps the ceiling slab it must not include: a
    // ceiling is the one surface nobody looks at, and in a plan view it is all
    // you would see of the storey below it.
    const sourceVertices = (part: string): number => {
      let total = 0;
      house.root.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry || mesh.userData.part !== part) return;
        const index = mesh.geometry.getIndex();
        total += index ? index.count : mesh.geometry.getAttribute('position').count;
      });
      return total;
    };

    // Every floor of this house has a room, so all of them come across whole --
    // and nothing else does, which is where the ceilings are ruled out. Walls
    // are counted separately because they no longer arrive as they left: the
    // stretches that cross a room boundary are cut up, and the ones facing no
    // room at all are dropped.
    expect(position.count - wallVertices, 'the floors, and only the floors').toBe(
      sourceVertices('floor'),
    );
    expect(wallVertices, 'walls in the overlay').toBeGreaterThan(0);
    expect(wallVertices % 3, 'whole triangles').toBe(0);
    fill.dispose();
  });

  it('drops the outer face of an exterior wall instead of carrying it', () => {
    // It has no room to be lit by -- a house glowing from the garden is not
    // what a floorplan is for -- and that is half the wall geometry, so it is
    // left out of the buffer rather than discarded per fragment.
    const fill = fresh();
    const mesh = overlay(fill)!;
    const position = mesh.geometry.getAttribute('position');
    const rooms = mesh.geometry.getAttribute('fpRoom');
    const walls = mesh.geometry.getAttribute('fpWall');

    let unroomed = 0;
    let wallVertices = 0;
    for (let i = 0; i < position.count; i += 1) {
      if (walls.getX(i) < 0.5) continue;
      wallVertices += 1;
      if (rooms.getX(i) < 0.5) unroomed += 1;
    }
    expect(wallVertices, 'walls in the overlay').toBeGreaterThan(0);
    expect(unroomed, 'wall geometry belonging to no room').toBe(0);
    fill.dispose();
  });

  it('turns the walls off without touching a buffer', () => {
    const fill = fresh();
    const before = overlay(fill)!.geometry.getAttribute('position').count;
    fill.setWalls(false);
    expect((fill as unknown as { wallMix: { value: number } }).wallMix.value).toBe(0);
    // The geometry is untouched; the shader discards instead. That is what
    // makes the switch instant and reversible.
    expect(overlay(fill)!.geometry.getAttribute('position').count).toBe(before);
    fill.dispose();
  });

  it('resolves a wall face to the room it looks at', () => {
    const fill = fresh();
    // The two rooms are split by a 10 cm partition at x = 0, so its two faces
    // sit at x = -0.05 and x = +0.05. Each has to answer with its own side, or
    // a shared wall lights on the wrong one.
    const west = fill.slotAt(-0.05, 1.2, 0);
    const east = fill.slotAt(0.05, 1.2, 0);
    expect(west).toBeGreaterThanOrEqual(0);
    expect(east).toBeGreaterThanOrEqual(0);
    expect(west).not.toBe(east);

    // The building's outer face belongs to no room at all.
    expect(fill.slotAt(-3, 1.2, 0)).toBe(-1);
    fill.dispose();
  });

  it('reads the same uniform the fill is written into', () => {
    const fill = fresh();
    const material = overlay(fill)!.material as THREE.ShaderMaterial;
    const own = (fill as unknown as { uniform: { value: Float32Array } }).uniform;
    expect(material.uniforms.fpRoomFill).toBe(own);
    fill.dispose();
  });

  it('never occludes, never picks, and grows no edges', () => {
    const fill = fresh();
    const mesh = overlay(fill)!;
    const material = mesh.material as THREE.ShaderMaterial;
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(false);
    // fp3dInternal keeps it out of the ghost clone and the edge overlay;
    // noPick keeps a dropped entity from landing on it.
    expect(mesh.userData.fp3dInternal).toBe(true);
    expect(mesh.userData.noPick).toBe(true);
    fill.dispose();
  });

  it('is cut by the section, like everything else in the model', () => {
    const fill = fresh();
    const material = overlay(fill)!.material as THREE.ShaderMaterial;

    // three.js splices the clipping chunks into its own materials but leaves a
    // ShaderMaterial alone, so these have to be in the source by hand. Miss
    // them and the overlay is the one thing a cross-section does not cut —
    // silently, with a lit room bleeding through the cut face.
    expect(material.clipping, 'clipping enabled').toBe(true);
    expect(material.vertexShader).toContain('#include <clipping_planes_pars_vertex>');
    expect(material.vertexShader).toContain('#include <clipping_planes_vertex>');
    expect(material.fragmentShader).toContain('#include <clipping_planes_pars_fragment>');
    expect(material.fragmentShader).toContain('#include <clipping_planes_fragment>');
    // The chunk reads this exact name out of the surrounding scope.
    expect(material.vertexShader).toContain('vec4 mvPosition =');
    fill.dispose();
  });

  it('names chunks three.js actually ships', () => {
    for (const chunk of [
      'clipping_planes_pars_vertex',
      'clipping_planes_vertex',
      'clipping_planes_pars_fragment',
      'clipping_planes_fragment',
    ]) {
      expect(THREE.ShaderChunk[chunk as keyof typeof THREE.ShaderChunk], chunk).toBeTruthy();
    }
  });

  it('deepens the tint on a light ground, where a near-white lamp would vanish', () => {
    const fill = fresh();
    const material = overlay(fill)!.material as THREE.ShaderMaterial;

    const onDark = {
      opacity: material.uniforms.fpWashOpacity.value as number,
      tint: material.uniforms.fpWashTint.value as number,
    };
    fill.setGroundDark(false);
    const onLight = {
      opacity: material.uniforms.fpWashOpacity.value as number,
      tint: material.uniforms.fpWashTint.value as number,
    };

    // Heavier, and taken below white — otherwise it is almost exactly the
    // colour of the paper it is lying on.
    expect(onLight.opacity).toBeGreaterThan(onDark.opacity);
    expect(onLight.tint).toBeLessThan(onDark.tint);
    // The edges read the same figure, so a lit line deepens with it.
    expect(fill.litScale).toBe(onLight.tint);
    fill.dispose();
  });

  it('encodes its colour on the way out, like every other material', () => {
    // The renderer draws straight to an sRGB canvas: no composer, no linear
    // target, nothing that converts a fragment afterwards. three.js puts that
    // conversion into its own materials through this include and nowhere else,
    // so leaving it out of a hand-written shader is not a small darkening --
    // the colour arrives linear, the steep lower half of the curve costs green
    // and blue far more than red, and a warm white lamp washes the room orange.
    const fill = fresh();
    const material = overlay(fill)!.material as THREE.ShaderMaterial;
    expect(material.fragmentShader).toContain('#include <colorspace_fragment>');
    fill.dispose();
  });

  it('takes the lamp hue half-way to white before painting with it', () => {
    // Without this a warm bulb reads as paint rather than as light: the hue is
    // normalised on its brightest channel, so red is pinned at 1 and the drawing
    // -- unlike a photograph, and unlike the eye looking at a real room -- has
    // nothing to white-balance it against. Asserted on the shader because that
    // is where the mix happens; the figure itself is a look and will be retuned.
    const fill = fresh();
    const material = overlay(fill)!.material as THREE.ShaderMaterial;
    expect(material.fragmentShader).toContain('mix(vec3(1.0), fill / level,');
    // …and a mix that keeps all of it, or none, is not one.
    expect(WASH_HUE_KEEP).toBeGreaterThan(0);
    expect(WASH_HUE_KEEP).toBeLessThan(1);
    fill.dispose();
  });

  it('takes the overlay away again on dispose', () => {
    const fill = fresh();
    const mesh = overlay(fill)!;
    fill.dispose();
    expect(mesh.parent).toBeNull();
  });
});

describe('two rooms stacked on top of each other', () => {
  /** One room per storey, same footprint, floors at 0 and 2.62 m. */
  function stacked(): RoomFill {
    const root = new THREE.Group();
    const slab = (level: string, room: string, top: number): THREE.Mesh => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(4, 0.12, 4));
      mesh.position.set(0, top - 0.06, 0);
      mesh.userData = { level, room, part: 'floor' };
      return mesh;
    };
    root.add(slab('lower', 'cellar', 0), slab('upper', 'bedroom', 2.62));
    root.updateMatrixWorld(true);

    const fill = new RoomFill();
    fill.setModel(root, [
      { id: 'lower', name: 'Cellar', elevation: 0, height: 2.62 },
      { id: 'upper', name: 'Bedroom', elevation: 2.62, height: 2.5 },
    ]);
    return fill;
  }

  it('puts a lamp just above a floor in that floor’s room', () => {
    // Each room's height range runs a hand's width past its storey, so a lamp
    // two centimetres above an upstairs floor is inside the cellar's range too.
    // Taking the first match meant the cellar won — measured on a real house,
    // 14 of 17 placed lamps lit the storey below the one they were dropped on.
    const fill = stacked();
    expect(fill.roomAt(new THREE.Vector3(0, 2.64, 0))).toBe('bedroom');
    expect(fill.roomAt(new THREE.Vector3(0, 0.02, 0))).toBe('cellar');
    fill.dispose();
  });

  it('lets an explicit storey settle it outright', () => {
    const fill = stacked();
    expect(fill.roomNameAt(0, 2.64, 0, 'upper')).toBe('bedroom');
    // Same point, the other storey asked for: still answered, from its own room.
    expect(fill.roomNameAt(0, 2.64, 0, 'lower')).toBe('cellar');
    fill.dispose();
  });

  it('lights the room a placed lamp is actually in', () => {
    const fill = stacked();
    fill.setEnabled(true);
    fill.apply([
      {
        room: null,
        level: 'upper',
        position: new THREE.Vector3(0, 2.64, 0),
        color: new THREE.Color(1, 1, 1),
        weight: 1,
        radius: DEFAULT_TEST_RADIUS,
      },
    ]);
    const values = uniformArray(fill);
    const cellar = values.slice(0, 3).reduce((a, b) => a + b, 0);
    const bedroom = values.slice(3, 6).reduce((a, b) => a + b, 0);
    expect(bedroom, 'the room the lamp is in').toBeGreaterThan(0);
    expect(cellar, 'the room below it').toBe(0);
    fill.dispose();
  });
});

/**
 * The same room name on two storeys — a shower over a shower, a hall over a
 * hall. Ordinary in a house, and it used to mean one of them took both lamps
 * while the other never lit however plainly its own lamp was on.
 */
describe('one room name, two storeys', () => {
  function twoShowers(): RoomFill {
    const root = new THREE.Group();
    const slab = (level: string, room: string, top: number): THREE.Mesh => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(4, 0.12, 4));
      mesh.position.set(0, top - 0.06, 0);
      mesh.userData = { level, room, part: 'floor' };
      return mesh;
    };
    root.add(slab('lower', 'dusche', 0), slab('upper', 'dusche', 2.62));
    root.updateMatrixWorld(true);

    const fill = new RoomFill();
    fill.setModel(root, [
      { id: 'lower', name: 'Lower', elevation: 0, height: 2.62 },
      { id: 'upper', name: 'Upper', elevation: 2.62, height: 2.5 },
    ]);
    fill.setEnabled(true);
    return fill;
  }

  /** [lower, upper] brightness, from the only observable output there is. */
  function lit(fill: RoomFill): [number, number] {
    const values = uniformArray(fill);
    const sum = (from: number): number =>
      values.slice(from, from + 3).reduce((a, b) => a + b, 0);
    return [sum(0), sum(3)];
  }

  function lamp(y: number, level: string | null): RoomFillLight {
    return {
      room: 'dusche',
      level,
      position: new THREE.Vector3(0, y, 0),
      color: new THREE.Color(1, 1, 1),
      weight: 1,
      radius: DEFAULT_TEST_RADIUS,
    };
  }

  it('lights the upstairs shower when the lamp hangs upstairs', () => {
    const fill = twoShowers();
    fill.apply([lamp(2.9, null)]);
    const [lower, upper] = lit(fill);
    expect(upper, 'the shower the lamp is in').toBeGreaterThan(0);
    expect(lower, 'the shower a storey below it').toBe(0);
    fill.dispose();
  });

  it('lights the downstairs one when the lamp hangs downstairs', () => {
    const fill = twoShowers();
    fill.apply([lamp(0.3, null)]);
    const [lower, upper] = lit(fill);
    expect(lower).toBeGreaterThan(0);
    expect(upper).toBe(0);
    fill.dispose();
  });

  /** A storey stated outright still settles it, without consulting the floor. */
  it('takes the storey the lamp names over the one it stands on', () => {
    const fill = twoShowers();
    fill.apply([lamp(2.9, 'lower')]);
    const [lower, upper] = lit(fill);
    expect(lower).toBeGreaterThan(0);
    expect(upper).toBe(0);
    fill.dispose();
  });

  /** Named but standing nowhere: any room of that name beats no room at all. */
  it('still finds a room for a lamp parked outside the plan', () => {
    const fill = twoShowers();
    fill.apply([
      { ...lamp(1, null), position: new THREE.Vector3(40, 1, 40) },
    ]);
    const [lower, upper] = lit(fill);
    expect(lower + upper).toBeGreaterThan(0);
    fill.dispose();
  });
});

/* ------------------------------------------------------------------ helpers */

function roomNames(): string[] {
  const names = new Set<string>();
  house.root.traverse((object) => {
    if (object.userData.part === 'floor' && typeof object.userData.room === 'string') {
      names.add(object.userData.room);
    }
  });
  return [...names];
}

/** The private uniform is the only observable output; read it deliberately. */
function uniformArray(fill: RoomFill): number[] {
  const uniform = (fill as unknown as { uniform: { value: Float32Array } }).uniform;
  return [...uniform.value];
}

function uniformOf(fill: RoomFill): number {
  return uniformArray(fill).reduce((a, b) => a + b, 0);
}

/* ------------------------------------------------------------------ pools */

/**
 * The pools are what turn a flat coloured rectangle into light that came from
 * somewhere. What matters is that each one lands under its own lamp, in its own
 * room, and that a lamp which never got a slot still lights the room it is in.
 */
describe('light pools', () => {
  function poolsOf(fill: RoomFill): Float32Array {
    return (fill as unknown as { pools: { value: Float32Array } }).pools.value;
  }

  function metaOf(fill: RoomFill): Float32Array {
    return (fill as unknown as { poolMeta: { value: Float32Array } }).poolMeta.value;
  }

  it('puts a pool under the lamp, in the room the lamp is in', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const at = lampIn(TWO_ROOMS.west);
    fill.apply([light(at)]);

    const pools = poolsOf(fill);
    expect(pools[0]).toBeCloseTo(at.x, 5);
    expect(pools[1]).toBeCloseTo(at.y, 5);
    expect(pools[2]).toBeCloseTo(at.z, 5);
    expect(pools[3]).toBe(DEFAULT_TEST_RADIUS);
    // Slot + 1, so a zero in this lane is "no pool" rather than "room 0".
    expect(metaOf(fill)[1]).toBe(fill.slotAt(at.x, at.y, at.z) + 1);
    fill.dispose();
  });

  it('terminates the list so the shader stops walking it', () => {
    const fill = fresh();
    fill.setEnabled(true);
    fill.apply([light(lampIn(TWO_ROOMS.west))]);
    expect(metaOf(fill)[3]).toBe(0);
    fill.dispose();
  });

  it('clears the pools when every lamp goes out', () => {
    const fill = fresh();
    fill.setEnabled(true);
    fill.apply([light(lampIn(TWO_ROOMS.west))]);
    expect(metaOf(fill)[1]).toBeGreaterThan(0);

    fill.apply([]);
    expect(metaOf(fill)[1]).toBe(0);
    fill.dispose();
  });

  it('gains a dimmer lamp down against the brightest in its room', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const at = lampIn(TWO_ROOMS.west);
    const dim = { ...light(at), weight: 0.25 };
    const bright = { ...light(at), weight: 1 };
    fill.apply([dim, bright]);

    const meta = metaOf(fill);
    expect(meta[0]).toBeCloseTo(0.25, 5);
    expect(meta[2]).toBeCloseTo(1, 5);
    fill.dispose();
  });

  it('keeps no more pools than the shader has slots', () => {
    const fill = fresh();
    fill.setEnabled(true);
    const at = lampIn(TWO_ROOMS.west);
    fill.apply(Array.from({ length: MAX_POOLS + 4 }, () => light(at)));

    const meta = metaOf(fill);
    for (let i = 0; i < MAX_POOLS; i += 1) expect(meta[i * 2 + 1]).toBeGreaterThan(0);
    expect(poolsOf(fill).length).toBe(MAX_POOLS * 4);
    fill.dispose();
  });

  it('holds the falloff between a flat wash and full pools', () => {
    const fill = fresh();
    const mix = (): number =>
      (fill as unknown as { poolMix: { value: number } }).poolMix.value;

    fill.setFalloff(0);
    expect(mix()).toBe(0);
    fill.setFalloff(2);
    expect(mix()).toBe(1);
    fill.setFalloff(-1);
    expect(mix()).toBe(0);
    fill.dispose();
  });

  it('lights a room the same however many lamps missed a pool slot', () => {
    // The pool list is a drawing budget, not a lighting one: the room's own
    // tint is unchanged by whether a lamp got a slot in it.
    const fill = fresh();
    fill.setEnabled(true);
    const at = lampIn(TWO_ROOMS.west);
    fill.apply([light(at)]);
    const one = uniformArray(fill).reduce((a, b) => a + b, 0);

    fill.apply(Array.from({ length: MAX_POOLS + 4 }, () => light(at)));
    expect(uniformArray(fill).reduce((a, b) => a + b, 0)).toBeCloseTo(one, 5);
    fill.dispose();
  });
});

/* ---------------------------------------------------- walls stay in a room */

/**
 * A shared wall is one plane with two rooms behind it, and the room index is
 * flat across a triangle. Without the footprint test the whole wall lights up
 * when either room does, and the light crosses a wall that is standing there.
 */
describe('wall bounds', () => {
  function overlay(fill: RoomFill): THREE.Mesh {
    return (fill as unknown as { wash: THREE.Mesh }).wash;
  }

  it('measures every wall vertex against the outline of its room', () => {
    // The distance is what the shader interpolates, and interpolating is the
    // whole point: a yes/no answer per triangle puts the edge of the light on
    // the triangulation, and a staircase of triangles is not a thing a house
    // does. A wall face lies on the room polygon it looks at, so most of these
    // sit close to zero -- positive just inside, negative just outside.
    const fill = fresh();
    const mesh = overlay(fill);
    const walls = mesh.geometry.getAttribute('fpWall');
    const inside = mesh.geometry.getAttribute('fpInside');
    expect(inside, 'a distance per vertex').toBeDefined();

    let measured = 0;
    let lowest = Infinity;
    let highest = -Infinity;
    for (let i = 0; i < walls.count; i += 1) {
      if (walls.getX(i) < 0.5) {
        // A floor is its room and never leaves it.
        expect(inside.getX(i), 'floors are never faded out').toBe(1);
        continue;
      }
      const d = inside.getX(i);
      expect(Number.isFinite(d), 'a real distance').toBe(true);
      // No tight bound: a piece of shared wall is handed to its neighbour as
      // well, and that copy's far corners are legitimately metres outside the
      // room measuring them. House-scale is all this can say.
      expect(Math.abs(d), 'a distance within the house').toBeLessThan(50);
      lowest = Math.min(lowest, d);
      highest = Math.max(highest, d);
      measured += 1;
    }
    expect(measured, 'wall vertices measured').toBeGreaterThan(0);

    // The assertion this test was missing, and the reason a broken outline
    // shipped: with no outline every distance comes out 0, every fragment
    // reads fully lit, and a test that only checked "finite and smallish"
    // passed on a measurement that was doing nothing at all. A fade needs a
    // range to fade over.
    expect(highest, 'wall standing inside its room').toBeGreaterThan(0.01);
    expect(lowest, 'wall reaching past its room, to be faded out').toBeLessThan(-0.01);
    fill.dispose();
  });

  it('gives every room it indexed a usable outline', () => {
    // Through the whole pipeline -- a real sh3d archive, the real builder, the
    // real indexer -- because the shape of a floor slab is what broke this. A
    // slab is a box: its top and its underside project onto the same quad in
    // XZ, so keeping both made every boundary edge appear twice, and an
    // outline built from "edges used once" came out empty for every room in
    // every model. The fade then measured nothing, everywhere, in silence.
    const fill = fresh();
    const shapes = (fill as unknown as { shapes: Array<{ room: string; outline: Float32Array }> })
      .shapes;
    expect(shapes.length, 'rooms indexed').toBeGreaterThan(0);
    for (const shape of shapes) {
      expect(shape.outline.length, `an outline for ${shape.room}`).toBeGreaterThan(0);
      // Segments of four numbers, and a room is at least a triangle.
      expect(shape.outline.length % 4).toBe(0);
      expect(shape.outline.length / 4).toBeGreaterThanOrEqual(3);
    }
    fill.dispose();
  });

  it('gives every room enough wall to finish fading on', () => {
    // The defect this exists to catch: a wall between two rooms is one
    // surface, and if each room is given only the stretch it stands on, its
    // light stops dead on the boundary at whatever strength it had. A hard
    // full-brightness edge down the middle of a shared wall -- which is most
    // of the walls in a house.
    //
    // So every room's wall geometry has to reach at least a full feather past
    // its own outline, or the fade cannot get to zero before the geometry
    // runs out.
    const fill = fresh();
    const mesh = overlay(fill);
    const rooms = mesh.geometry.getAttribute('fpRoom');
    const walls = mesh.geometry.getAttribute('fpWall');
    const inside = mesh.geometry.getAttribute('fpInside');

    const deepest = new Map<number, number>();
    for (let i = 0; i < rooms.count; i += 1) {
      if (walls.getX(i) < 0.5) continue;
      const slot = rooms.getX(i) - 1;
      deepest.set(slot, Math.min(deepest.get(slot) ?? Infinity, inside.getX(i)));
    }

    expect(deepest.size, 'rooms with wall geometry').toBeGreaterThan(1);
    for (const [slot, reach] of deepest) {
      expect(reach, `room ${slot} reaches past its own outline`).toBeLessThanOrEqual(
        -WALL_BOUNDS_FEATHER_M,
      );
    }
    fill.dispose();
  });

  it('cuts a wall until every piece of it stands in one room', () => {
    // Per triangle, not per vertex: a wall's corner vertices sit at the
    // *building's* corner, outside the room in the perpendicular axis, and the
    // room is flat across a triangle -- so one such corner as the provoking
    // vertex would unlight the whole triangle.
    const fill = fresh();
    const mesh = overlay(fill);
    const rooms = mesh.geometry.getAttribute('fpRoom');
    const walls = mesh.geometry.getAttribute('fpWall');

    let checked = 0;
    for (let i = 0; i + 2 < rooms.count; i += 3) {
      if (walls.getX(i) < 0.5) continue;
      expect(rooms.getX(i), 'every wall triangle has a room').toBeGreaterThan(0);
      // One room for the whole triangle, or the flat varying is a lie.
      expect(rooms.getX(i + 1)).toBe(rooms.getX(i));
      expect(rooms.getX(i + 2)).toBe(rooms.getX(i));
      checked += 1;
    }
    expect(checked, 'wall triangles with a room').toBeGreaterThan(0);
    fill.dispose();
  });

  it('lets the light go as it climbs, the same way for the wash and the lines', () => {
    // One curve, two consumers: the wall wash reads it in the shader and the
    // edge overlay reads it in TypeScript. If they disagreed, the surface of a
    // wall and the line along the top of it would stop at different heights.
    const fill = fresh();
    const slot = fill.slotAt(-1.5, 1.2, 0);
    expect(slot).toBeGreaterThanOrEqual(0);

    const span = (fill as unknown as { roomY: { value: Float32Array } }).roomY.value;
    const floor = span[slot * 2];
    const ceiling = span[slot * 2 + 1];

    expect(fill.litFalloffAt(slot, floor), 'full at the floor').toBeCloseTo(1, 5);
    expect(fill.litFalloffAt(slot, ceiling), 'gone at the ceiling').toBeCloseTo(0, 5);
    // …and on the way up it only ever loses.
    let previous = 1;
    for (let i = 0; i <= 10; i += 1) {
      const here = fill.litFalloffAt(slot, floor + ((ceiling - floor) * i) / 10);
      expect(here).toBeLessThanOrEqual(previous + 1e-9);
      previous = here;
    }
    fill.dispose();
  });

  it('keeps a line lit when it has no room to measure against', () => {
    // A slot the index does not know is not a reason to drop a colour.
    const fill = fresh();
    expect(fill.litFalloffAt(-1, 1)).toBe(1);
    expect(fill.litFalloffAt(999, 1)).toBe(1);
    fill.dispose();
  });

  it('lights a wall on one side only', () => {
    // The rule that stops a room printing its near wall through itself. Both
    // faces of every wall are in the overlay, so the shader has to be the thing
    // that drops the one turned away from the camera -- the geometry cannot,
    // since which face that is changes as the camera moves.
    const fill = fresh();
    const source = (overlay(fill).material as THREE.ShaderMaterial).fragmentShader;
    expect(source).toContain('if (wall && turned <= 0.0) discard;');
    // …and turned in rather than switched on, or a wall pops as the house turns.
    expect(source).toContain('smoothstep(0.0, 0.3, towards)');
    expect(source).toContain('* turned');
    // …and the floor keeps its fraction, which is a different question.
    expect(source).toContain('towards > 0.0 ? 1.0 :');
    fill.dispose();
  });

  it('cuts only where cutting settles something', () => {
    // The whole point of asking before cutting. A fixed grid over every wall
    // took this house from 36 wall vertices to 6732; the walls that stand
    // wholly inside one room have no reason to be touched at all.
    const fill = fresh();
    const mesh = overlay(fill);
    const walls = mesh.geometry.getAttribute('fpWall');
    let wallVertices = 0;
    for (let i = 0; i < walls.count; i += 1) if (walls.getX(i) > 0.5) wallVertices += 1;

    let source = 0;
    house.root.traverse((object) => {
      const m = object as THREE.Mesh;
      if (!m.isMesh || !m.geometry || m.userData.part !== 'walls') return;
      const index = m.geometry.getIndex();
      source += index ? index.count : m.geometry.getAttribute('position').count;
    });

    // Every exterior wall of this house runs past both rooms, so there is real
    // cutting to do -- and every piece of a shared wall is handed to both rooms
    // that meet on it, so the count carries those copies too. Still nothing
    // like the cost of cutting everything: a fixed grid over every wall took
    // this fixture to 6732 vertices.
    expect(wallVertices).toBeGreaterThan(source / 4);
    expect(wallVertices, 'cut where it matters, not everywhere').toBeLessThan(source * 25);
    fill.dispose();
  });

  it('never biases itself towards the camera', () => {
    // A polygon offset on a copy of the walls pushes a room's wash through the
    // ten centimetres of the wall in front of it.
    const fill = fresh();
    const material = overlay(fill).material as THREE.ShaderMaterial;
    expect(material.polygonOffset).toBeFalsy();
    expect(material.depthWrite).toBe(false);
    fill.dispose();
  });

  /**
   * The wall triangles standing in one vertical plane, grouped by the room slot
   * stamped on them, and how far each group runs along the plane's free
   * horizontal axis. A copy handed to a second room is a second group in the
   * same plane, which is what makes both questions below readable off it.
   */
  function faceSpans(
    fill: RoomFill,
    axis: 'x' | 'z',
    at: number,
  ): Map<number, { min: number; max: number }> {
    const mesh = overlay(fill);
    const pos = mesh.geometry.getAttribute('position');
    const walls = mesh.geometry.getAttribute('fpWall');
    const rooms = mesh.geometry.getAttribute('fpRoom');
    const across = axis === 'x' ? (i: number) => pos.getX(i) : (i: number) => pos.getZ(i);
    const along = axis === 'x' ? (i: number) => pos.getZ(i) : (i: number) => pos.getX(i);

    const spans = new Map<number, { min: number; max: number }>();
    for (let i = 0; i + 2 < pos.count; i += 3) {
      if (walls.getX(i) < 0.5) continue;
      const plane = [across(i), across(i + 1), across(i + 2)];
      if (Math.max(...plane) - Math.min(...plane) > 1e-4) continue;
      if (Math.abs(plane[0] - at) > 1e-3) continue;
      const reach = [along(i), along(i + 1), along(i + 2)];
      const span = spans.get(rooms.getX(i) - 1) ?? { min: Infinity, max: -Infinity };
      span.min = Math.min(span.min, ...reach);
      span.max = Math.max(span.max, ...reach);
      spans.set(rooms.getX(i) - 1, span);
    }
    return spans;
  }

  /** The slot of one side of the two-room fixture, asked at wall height. */
  function slotOf(fill: RoomFill, side: 'west' | 'east'): number {
    const [x, , z] = TWO_ROOM_CENTRES[side];
    return fill.slotAt(x, 1.2, z);
  }

  // The partition stands on world x = 0 and is 10 cm thick, so each of its
  // faces is 10 cm outside the room behind it -- inside the 15 cm feather, and
  // that is why this is where the artefact appeared.
  const PARTITION_FACES = { west: -0.05, east: 0.05 } as const;

  /** Inner face of the south exterior wall, which both rooms stand on. */
  const SOUTH_INNER_FACE = -1.9;

  it('hands a face of a shared wall only to the room on the side it looks at', () => {
    // Measured where a piece of wall *is*, both faces of the partition fall
    // inside the other room's feather, and a copy across that gap is not a
    // cross-fade: it is the east room printing its colour on the face the west
    // room looks at, light straight through a standing wall. On the real house
    // that was 7.5 m2 of it, at full strength up to 1.24 m outside the room.
    const fill = fresh();
    const west = slotOf(fill, 'west');
    const east = slotOf(fill, 'east');
    expect(west, 'a slot for the west room').toBeGreaterThanOrEqual(0);
    expect(east, 'a slot for the east room').toBeGreaterThanOrEqual(0);
    expect(west).not.toBe(east);

    expect([...faceSpans(fill, 'x', PARTITION_FACES.west).keys()]).toEqual([west]);
    expect([...faceSpans(fill, 'x', PARTITION_FACES.east).keys()]).toEqual([east]);
    fill.dispose();
  });

  it('still carries a room across the junction on a face it shares end to end', () => {
    // The other half of the same rule, and the reason the probe asks which side
    // rather than refusing every copy: the inner face of an exterior wall is
    // one plane that both rooms stand in front of, and where one room's stretch
    // of it gives way to the next, each has to reach into the other to have
    // anything to fade over. Refuse the copy here and the fade has nowhere to
    // happen -- a hard full-brightness edge down the middle of the face.
    const fill = fresh();
    const spans = faceSpans(fill, 'z', SOUTH_INNER_FACE);
    const west = spans.get(slotOf(fill, 'west'));
    const east = spans.get(slotOf(fill, 'east'));
    expect(west, 'the west room on the south face').toBeDefined();
    expect(east, 'the east room on the south face').toBeDefined();

    // Each reaches past its own outline to the far face of the partition, which
    // is as far as geometry goes: the wall it fades towards is in the way.
    expect(east!.min, 'the east room reaching west of the partition').toBeLessThanOrEqual(
      PARTITION_FACES.west + 1e-3,
    );
    expect(west!.max, 'the west room reaching east of it').toBeGreaterThanOrEqual(
      PARTITION_FACES.east - 1e-3,
    );
    fill.dispose();
  });
});

/* ------------------------------------------------------- the room's outline */

/**
 * What the wall fade is measured against. A room arrives as triangles and
 * nothing else, so its outline has to be recovered from them -- and the
 * distance to that outline is what the shader interpolates, because a yes/no
 * answer per triangle puts the edge of the light on the triangulation.
 */
describe('room outline', () => {
  /** A 4 x 4 m square room at the origin, as two triangles. */
  function square(): RoomShape {
    const triangles = new Float32Array([
      -2, -2, 2, -2, 2, 2,
      -2, -2, 2, 2, -2, 2,
    ]);
    return {
      level: 'level0',
      room: 'square',
      floorY: 0,
      triangles,
      outline: outlineOf(triangles),
      minX: -2,
      maxX: 2,
      minZ: -2,
      maxZ: 2,
      minY: -0.1,
      maxY: 2.6,
    };
  }

  it('keeps the edges of the soup that only one triangle uses', () => {
    // The diagonal the square was cut along is shared by both triangles and is
    // not a wall of anything; the four sides are used once each.
    const outline = outlineOf(square().triangles);
    expect(outline.length / 4, 'segments in the outline').toBe(4);
  });

  it('cannot see a room that was handed to it twice', () => {
    // Exactly what a floor slab does if both of its horizontal faces are kept:
    // the same quad, wound both ways, so every edge is used twice and nothing
    // is a boundary. The guard for this is in `buildShape`, which must hand
    // over one face only -- this test is here to say what happens if it ever
    // stops doing so, because the failure is silent and total.
    const one = square().triangles;
    const doubled = new Float32Array(one.length * 2);
    doubled.set(one, 0);
    for (let i = 0; i + 5 < one.length; i += 6) {
      // The same triangle, wound the other way.
      doubled.set([one[i], one[i + 1], one[i + 4], one[i + 5], one[i + 2], one[i + 3]],
        one.length + i);
    }
    expect(outlineOf(doubled).length, 'no outline survives a doubled soup').toBe(0);
  });

  it('measures positive inside the room and negative outside it', () => {
    const shape = square();
    expect(insideDistance(shape, 0, 0), 'the middle').toBeCloseTo(2, 5);
    expect(insideDistance(shape, 1.5, 0), 'near the east wall').toBeCloseTo(0.5, 5);
    // Past the room, which is the case the whole fade exists for: a wall that
    // runs on beyond the room it was lighting.
    expect(insideDistance(shape, 3, 0), 'a metre past the east wall').toBeCloseTo(-1, 5);
    expect(insideDistance(shape, 0, -5)).toBeCloseTo(-3, 5);
  });

  it('reads zero on the wall face itself', () => {
    // A wall face lies on the room polygon it looks at, so this is the value
    // nearly every wall vertex gets -- and it has to come out lit, not faded.
    expect(insideDistance(square(), 2, 0)).toBeCloseTo(0, 5);
  });

  it('measures round a corner rather than through it', () => {
    // Diagonally outside: the nearest way out is the corner itself.
    const shape = square();
    expect(insideDistance(shape, 5, 6)).toBeCloseTo(-5, 5);
  });

  it('survives a room with no outline at all', () => {
    const shape = { ...square(), outline: new Float32Array(0) };
    expect(insideDistance(shape, 0, 0)).toBe(0);
  });
});
