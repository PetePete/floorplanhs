import { describe, expect, it } from 'vitest';

import { collectStateChanges, isReportable, watchedEntities } from '@/ha/notifications';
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

/* ---------------------------------------------------------------- collect */

describe('collectStateChanges', () => {
  const entities = [placed('light.kitchen', { name: 'Kitchen ceiling' })];

  it('says nothing on the first push, which is the card learning the house', () => {
    const next = hass(entity('light.kitchen', 'on'));
    expect(collectStateChanges(undefined, next, entities)).toEqual([]);
  });

  it('reports a change nobody made through the card', () => {
    const before = hass(entity('light.kitchen', 'off'));
    const after = hass(entity('light.kitchen', 'on', { brightness: 255 }));

    const [change, ...rest] = collectStateChanges(before, after, entities, [], 1000);
    expect(rest).toEqual([]);
    expect(change.entityId).toBe('light.kitchen');
    expect(change.label).toBe('Kitchen ceiling');
    expect(change.active).toBe(true);
    expect(change.at).toBe(1000);
    expect(change.from.toLowerCase()).toContain('off');
    expect(change.to.toLowerCase()).toContain('on');
  });

  it('ignores entities that are not on this card', () => {
    const before = hass(entity('light.kitchen', 'off'), entity('light.attic', 'off'));
    const after = hass(entity('light.kitchen', 'off'), entity('light.attic', 'on'));
    expect(collectStateChanges(before, after, entities)).toEqual([]);
  });

  it('says nothing about an entity it has no earlier state for', () => {
    // A marker dropped a moment ago must not announce itself.
    const before = hass();
    const after = hass(entity('light.kitchen', 'on'));
    expect(collectStateChanges(before, after, entities)).toEqual([]);
  });

  it('reports the shelf as well as the plan', () => {
    const before = hass(entity('script.night', 'off'));
    const after = hass(entity('script.night', 'on'));
    const changes = collectStateChanges(before, after, [], [{ entity: 'script.night' }]);
    expect(changes.map((change) => change.entityId)).toEqual(['script.night']);
  });

  it('survives a hass with no states at all', () => {
    expect(collectStateChanges({} as HomeAssistant, {} as HomeAssistant, entities)).toEqual([]);
  });
});
