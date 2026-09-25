import { describe, expect, it } from 'vitest';

import { isReportable, keepLatest, StateWatcher, watchedEntities } from '@/ha/notifications';
import type { PlacedEntity, ShortcutItem } from '@/types/config';
import type { HassEntity, HomeAssistant } from '@/types/hass';

/* --------------------------------------------------------------- fixtures */

function entity(
  entity_id: string,
  state: string,
  attributes: Record<string, unknown> = {},
): HassEntity {
  return {
    entity_id,
    state,
    attributes,
    last_changed: '2026-01-01T00:00:00Z',
    last_updated: '2026-01-01T00:00:00Z',
  };
}

/** Enough of a `hass` for the mapper: states, and a language for the formatter. */
function hass(...entities: HassEntity[]): HomeAssistant {
  const states: Record<string, HassEntity> = {};
  for (const item of entities) states[item.entity_id] = item;
  return { states, language: 'en' } as unknown as HomeAssistant;
}

function placed(entity_id: string, extra: Partial<PlacedEntity> = {}): PlacedEntity {
  return { entity: entity_id, position: [0, 0, 0], ...extra };
}

/* ----------------------------------------------------------------- watched */

describe('watchedEntities', () => {
  it('watches what is on the plan and what is on the shelf, each once', () => {
    const shortcuts: ShortcutItem[] = [{ entity: 'script.night' }, { entity: 'light.hall' }];
    expect(watchedEntities([placed('light.hall'), placed('cover.garage')], shortcuts)).toEqual([
      'light.hall',
      'cover.garage',
      'script.night',
    ]);
  });
});

/* ------------------------------------------------------------- the rule */

describe('isReportable', () => {
  it('reports a state that changed', () => {
    expect(isReportable(entity('light.a', 'off'), entity('light.a', 'on'))).toBe(true);
  });

  it('ignores an attribute-only change', () => {
    // A light dimming through a transition pushes a new object per step.
    expect(
      isReportable(
        entity('light.a', 'on', { brightness: 40 }),
        entity('light.a', 'on', { brightness: 200 }),
      ),
    ).toBe(false);
  });

  it('ignores a reading, whether it carries a unit or is merely a number', () => {
    expect(
      isReportable(
        entity('sensor.t', '21.4', { unit_of_measurement: '°C' }),
        entity('sensor.t', '21.5', { unit_of_measurement: '°C' }),
      ),
    ).toBe(false);
    expect(isReportable(entity('sensor.n', '3'), entity('sensor.n', '4'))).toBe(false);
  });

  it('reports a worded sensor, which is an event and not a measurement', () => {
    expect(isReportable(entity('sensor.laundry', 'idle'), entity('sensor.laundry', 'running'))).toBe(
      true,
    );
  });

  it('stays quiet about an entity nobody has heard from yet', () => {
    expect(isReportable(entity('light.a', 'unknown'), entity('light.a', 'on'))).toBe(false);
  });

  it('reports a light that dropped off the network', () => {
    expect(isReportable(entity('light.a', 'on'), entity('light.a', 'unavailable'))).toBe(true);
  });
});

/* ---------------------------------------------------------------- watcher */

describe('StateWatcher', () => {
  const entities = [placed('light.kitchen', { name: 'Kitchen ceiling' })];

  it('says nothing on the first push, which is the card learning the house', () => {
    const watcher = new StateWatcher();
    expect(watcher.update(hass(entity('light.kitchen', 'on')), entities, [])).toEqual([]);
  });

  it('reports a change nobody made through the card', () => {
    const watcher = new StateWatcher();
    watcher.update(hass(entity('light.kitchen', 'off')), entities, []);

    const [change, ...rest] = watcher.update(
      hass(entity('light.kitchen', 'on', { brightness: 255 })),
      entities,
      [],
      1000,
    );
    expect(rest).toEqual([]);
    expect(change.entityId).toBe('light.kitchen');
    expect(change.label).toBe('Kitchen ceiling');
    expect(change.active).toBe(true);
    expect(change.at).toBe(1000);
    expect(change.from.toLowerCase()).toContain('off');
    expect(change.to.toLowerCase()).toContain('on');
  });

  it('sees a change through a host that hands back the same hass object', () => {
    // The dev harness does exactly this, and so does anything keeping a mutable
    // façade over the state machine. Object identity is not the dirty check.
    const watcher = new StateWatcher();
    const shared = hass(entity('light.kitchen', 'off'));
    expect(watcher.update(shared, entities, [])).toEqual([]);

    shared.states['light.kitchen'] = entity('light.kitchen', 'on');
    expect(watcher.update(shared, entities, [])).toHaveLength(1);
    // …and stays quiet once it has been told.
    expect(watcher.update(shared, entities, [])).toEqual([]);
  });

  it('reports each step of a light that goes on, off and on again', () => {
    const watcher = new StateWatcher();
    watcher.update(hass(entity('light.kitchen', 'off')), entities, []);
    for (const state of ['on', 'off', 'on']) {
      expect(watcher.update(hass(entity('light.kitchen', state)), entities, [])).toHaveLength(1);
    }
  });

  it('ignores entities that are not on this card', () => {
    const watcher = new StateWatcher();
    watcher.update(hass(entity('light.kitchen', 'off'), entity('light.attic', 'off')), entities, []);
    expect(
      watcher.update(hass(entity('light.kitchen', 'off'), entity('light.attic', 'on')), entities, []),
    ).toEqual([]);
  });

  it('says nothing about an entity it has no earlier state for', () => {
    // A marker dropped a moment ago must not announce itself.
    const watcher = new StateWatcher();
    watcher.update(hass(), entities, []);
    expect(watcher.update(hass(entity('light.kitchen', 'on')), entities, [])).toEqual([]);
  });

  it('reports the shelf as well as the plan', () => {
    const watcher = new StateWatcher();
    const shortcuts: ShortcutItem[] = [{ entity: 'script.night' }];
    watcher.update(hass(entity('script.night', 'off')), [], shortcuts);
    const changes = watcher.update(hass(entity('script.night', 'on')), [], shortcuts);
    expect(changes.map((change) => change.entityId)).toEqual(['script.night']);
  });

  it('forgets its baseline on reset, and primes again in silence', () => {
    const watcher = new StateWatcher();
    watcher.update(hass(entity('light.kitchen', 'off')), entities, []);
    watcher.reset();
    expect(watcher.update(hass(entity('light.kitchen', 'on')), entities, [])).toEqual([]);
  });

  it('survives a hass with no states at all', () => {
    const watcher = new StateWatcher();
    expect(watcher.update({} as HomeAssistant, entities, [])).toEqual([]);
  });
});

/* ------------------------------------------------------------------- feed */

describe('keepLatest', () => {
  it('gives every change its own line', () => {
    // A lamp on and then off is two things that happened. Collapsing them onto
    // one row loses the one you were more likely to have missed.
    const on = { entityId: 'light.a', to: 'On' };
    const off = { entityId: 'light.a', to: 'Off' };
    expect(keepLatest([on], [off], 5)).toEqual([on, off]);
  });

  it('keeps the newest and drops the rest', () => {
    const lines = [1, 2, 3, 4, 5, 6].map((n) => ({ n }));
    expect(keepLatest(lines.slice(0, 4), lines.slice(4), 3)).toEqual(lines.slice(3));
  });

  it('holds at least one line however small the limit is asked to be', () => {
    const line = { n: 1 };
    expect(keepLatest([], [line], 0)).toEqual([line]);
    expect(keepLatest([], [line], -3)).toEqual([line]);
  });

  it('leaves the list alone when nothing arrived', () => {
    const lines = [{ n: 1 }, { n: 2 }];
    expect(keepLatest(lines, [], 5)).toEqual(lines);
  });
});
