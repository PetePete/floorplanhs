/**
 * What changed in the house, turned into something worth saying.
 *
 * The card is handed a fresh `hass` on every state change of every entity in
 * the house, several times a second on a busy install. This module answers one
 * question about that flood — "did something the user put on *this* plan just
 * happen?" — and it answers it with identity compares over the handful of
 * entities the card was given, so it can run on every push.
 *
 * It does not care *who* made the change. That is the whole point: the card's
 * own toggle, a wall switch, an automation at 3 a.m. and a voice assistant all
 * arrive here as the same thing — a new `HassEntity` object for an entity this
 * card is showing.
 *
 * Every function is pure. `now` is a parameter so the tests do not have to own
 * the clock.
 */

import { getEntityName } from '@/ha/registry';
import { diffStates, formatEntityState, iconFor, isActiveState } from '@/ha/state-mapper';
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
export function isReportable(previous: HassEntity | undefined, next: HassEntity | undefined): boolean {
  if (!previous || !next) return false;
  if (previous.state === next.state) return false;
  if (isNoise(previous.state) || isNoise(next.state)) return false;
  return !isMeasurement(next.state, next.attributes ?? {});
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

/**
 * The changes between two `hass` objects, as lines a person can read.
 *
 * No previous `hass` means this is the first push: the card is learning what
 * the house looks like, not watching it change, and announcing all of it would
 * greet every page load with a wall of toasts.
 */
export function collectStateChanges(
  previous: HomeAssistant | undefined,
  next: HomeAssistant,
  entities: readonly PlacedEntity[] = [],
  shortcuts: readonly ShortcutItem[] = [],
  now: number = Date.now(),
): StateChange[] {
  if (!previous?.states || !next.states) return [];

  const watched = watchedEntities(entities, shortcuts);
  if (watched.length === 0) return [];

  // Almost every push changes nothing this card is showing. Everything below
  // this line allocates, so nothing below it runs on the quiet path.
  const changed = diffStates(previous.states, next.states, watched);
  if (changed.length === 0) return [];

  const placedBy = new Map(entities.map((entry) => [entry.entity, entry]));
  const named = new Map(shortcuts.map((entry) => [entry.entity, entry.name]));

  const out: StateChange[] = [];
  for (const entityId of changed) {
    const before = previous.states[entityId];
    const after = next.states[entityId];
    if (!isReportable(before, after) || !before || !after) continue;

    const placed = placedBy.get(entityId);
    const attrs = after.attributes ?? {};
    const registryIcon = (next.entities?.[entityId] as { icon?: string | null } | undefined)?.icon;

    out.push({
      entityId,
      label: placed?.name?.trim() || named.get(entityId)?.trim() || getEntityName(next, entityId),
      icon: iconFor(entityId, attrs, placed, registryIcon ?? undefined, after.state),
      from: formatEntityState(next, before),
      to: formatEntityState(next, after),
      active: isActiveState(entityId, after.state, attrs),
      at: now,
    });
  }
  return out;
}
