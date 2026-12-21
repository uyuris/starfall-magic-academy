// Gifting one-off workshop equipment to academy students, and the gift / showcase memories.
//
// A gift is a transfer of ownership, not a lend: the instance leaves the player's surface
// (`game_data/player_equipment.json`) and moves into the per-student gift ledger
// `game_data/companion_equipment.json`. The ledger holds, per selectable student, the gift
// history (every gifted instance, in gift order) and the two gift slots (weapon / amulet), where
// each slot is the most recently gifted instance of that kind. An absent ledger reads as empty;
// a present-but-malformed ledger throws.
//
// The lent slots (`runtime_state.companion_equipment_slots`, equipment.mjs) stay the player's
// explicit per-slot choice. When a student fields as a companion (practice dungeon / arena buddy),
// each slot resolves to the lent instance when one is equipped there, else to the gifted one — one
// instance per slot, effects never stacked across the two sources.
//
// Gift / showcase memories (equipment gift, composition showcase, creature showcase, library book) are written to
// `game_data/characters/<id>/memory/` through the same validator + retention seam as conversation
// finalization (validateConversationRecordUpdates / pruneRecordFilesToLimit).

import { createStorageApi } from './storage.mjs';
import { isSelectableCharacterId } from './characterCatalog.mjs';
import {
  EQUIPMENT_SLOTS,
  aggregateEquipmentEffects,
  buildRunEquipment,
  findEquipmentInstance,
  loadEquipmentSurface,
  readAllEquipmentSlots,
  resolveRunEquipment,
  validateEquipmentInstance,
  withEquipmentSurfaceLock,
  writeEquipmentSurface
} from './equipment.mjs';
import { validateConversationRecordUpdates } from './llm/validator.mjs';
import { memoryChronologyKey } from './llm/continuityPromptContext.mjs';
import { pruneRecordFilesToLimit } from './continuityRecords.mjs';

const GIFT_LEDGER_PATH = 'game_data/companion_equipment.json';
const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

export const GIFT_SHOWCASE_KINDS = ['equipment_gift', 'composition_showcase', 'creature_showcase', 'library_book'];
const GIFT_SHOWCASE_KIND_SET = new Set(GIFT_SHOWCASE_KINDS);
const EVENT_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

function assertExactKeys(object, expectedKeys, label) {
  const actual = Object.keys(object).sort();
  const expected = [...expectedKeys].sort();
  const matches = actual.length === expected.length && actual.every((key, index) => key === expected[index]);
  if (!matches) throw new Error(`${label} keys must be exactly {${expected.join(', ')}}: got {${actual.join(', ')}}`);
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

function assertGiftRecipient(characterId) {
  if (!isSelectableCharacterId(characterId)) throw new Error(`gift recipient must be a selectable character id: ${characterId}`);
  return characterId;
}

function assertNonNegativeWeek(week, label) {
  if (!Number.isInteger(week) || week < 0) throw new Error(`${label} must be a non-negative integer: ${week}`);
  return week;
}

// ----- gift ledger -----

export function emptyGiftLedger() {
  return { version: 1, characters: {} };
}

// The slot picture a history implies: per kind, the instance_id of the last gift of that kind.
function latestGiftSlots(history) {
  const slots = {};
  for (const entry of history) slots[entry.instance.kind] = entry.instance.instance_id;
  return slots;
}

function validateGiftEntry(characterId, entry, seenInstanceIds) {
  const label = `companion_equipment.characters.${characterId}`;
  assertPlainObject(entry, label);
  assertExactKeys(entry, ['slots', 'history'], label);
  if (!Array.isArray(entry.history) || entry.history.length === 0) throw new Error(`${label}.history must be a non-empty array`);
  for (const record of entry.history) {
    assertPlainObject(record, `${label}.history[]`);
    assertExactKeys(record, ['instance', 'gifted_week'], `${label}.history[]`);
    validateEquipmentInstance(record.instance);
    assertNonNegativeWeek(record.gifted_week, `${label}.history[].gifted_week`);
    if (seenInstanceIds.has(record.instance.instance_id)) {
      throw new Error(`companion_equipment instance_id appears more than once: ${record.instance.instance_id}`);
    }
    seenInstanceIds.add(record.instance.instance_id);
  }
  assertPlainObject(entry.slots, `${label}.slots`);
  const expectedSlots = latestGiftSlots(entry.history);
  assertExactKeys(entry.slots, Object.keys(expectedSlots), `${label}.slots`);
  for (const slot of EQUIPMENT_SLOTS) {
    if (entry.slots[slot] !== expectedSlots[slot]) {
      throw new Error(`${label}.slots.${slot} must be the latest gifted ${slot}: expected ${expectedSlots[slot]}, got ${entry.slots[slot]}`);
    }
  }
  return entry;
}

// Strict, whole-ledger validator: version 1, characters keyed by selectable id, each entry a
// non-empty gift history whose slots are exactly the latest gift per kind, instance ids unique
// across the whole ledger.
export function validateGiftLedger(ledger) {
  assertPlainObject(ledger, 'companion_equipment');
  assertExactKeys(ledger, ['version', 'characters'], 'companion_equipment');
  if (ledger.version !== 1) throw new Error(`companion_equipment version must be 1: ${ledger.version}`);
  assertPlainObject(ledger.characters, 'companion_equipment.characters');
  const seenInstanceIds = new Set();
  for (const [characterId, entry] of Object.entries(ledger.characters)) {
    if (!isSelectableCharacterId(characterId)) throw new Error(`companion_equipment character must be a selectable character id: ${characterId}`);
    validateGiftEntry(characterId, entry, seenInstanceIds);
  }
  return ledger;
}

export async function loadGiftLedger({ root }) {
  const raw = await createStorageApi({ root }).readJsonIfExists(GIFT_LEDGER_PATH);
  if (raw === null) return emptyGiftLedger();
  return validateGiftLedger(raw);
}

// ----- gift transfer -----

// Moves one unequipped workshop instance from the player's surface into a student's gift ledger.
// Rejected before any write: a non-selectable recipient, an unknown instance, or an instance worn by
// any owner (the hero's slots or a companion's lent slots). The transfer runs inside the equipment
// surface lock: the surface and the ledger are read afresh there, and a piece that changed or left
// since it was checked stops the gift before anything is written. The ledger is written first and the
// player surface second (only the gifted piece is taken off the fresh read); a failed surface write
// restores the prior ledger, so the instance is never left in both places or in neither.
export async function giftEquipmentToCharacter({ root, characterId, instanceId }) {
  assertGiftRecipient(characterId);
  if (typeof instanceId !== 'string' || !instanceId) throw new Error('gift instanceId must be a non-empty string');
  const storage = createStorageApi({ root });
  const surface = await loadEquipmentSurface({ storage });
  const instance = findEquipmentInstance(surface, instanceId);
  if (!instance) throw new Error(`cannot gift unknown equipment instance: ${instanceId}`);
  const state = await storage.readJson(RUNTIME_STATE_PATH);
  const week = assertNonNegativeWeek(state.elapsed_weeks, 'runtime_state.elapsed_weeks');
  const { player, companions } = readAllEquipmentSlots(state);
  for (const [owner, slots] of [['player', player], ...Object.entries(companions)]) {
    for (const slot of EQUIPMENT_SLOTS) {
      if (slots[slot] === instanceId) throw new Error(`cannot gift equipped instance ${instanceId}: equipped by ${owner} ${slot}`);
    }
  }

  const instanceJson = JSON.stringify(instance);
  return withEquipmentSurfaceLock({ storage }, async () => {
    const latest = await loadEquipmentSurface({ storage });
    const index = latest.instances.findIndex((candidate) => candidate.instance_id === instanceId);
    if (index === -1 || JSON.stringify(latest.instances[index]) !== instanceJson) {
      throw new Error(`cannot gift equipment instance ${instanceId}: it changed before the gift was written`);
    }
    const priorRaw = await storage.readJsonIfExists(GIFT_LEDGER_PATH);
    const ledger = priorRaw === null ? emptyGiftLedger() : validateGiftLedger(priorRaw);
    const priorEntry = ledger.characters[characterId];
    const history = [...(priorEntry ? priorEntry.history : []), { instance, gifted_week: week }];
    const entry = { slots: latestGiftSlots(history), history };
    const nextLedger = validateGiftLedger({ version: 1, characters: { ...ledger.characters, [characterId]: entry } });

    await storage.writeJson(GIFT_LEDGER_PATH, nextLedger);
    try {
      await writeEquipmentSurface({ storage, surface: { version: 1, instances: latest.instances.toSpliced(index, 1) } });
    } catch (error) {
      // Takes back only this student's entry: re-read the ledger and, while the entry is still exactly as written,
      // put back the prior entry (or drop it), leaving every other student's entry as the fresh read holds it.
      // Anything else means another write moved it: nothing is written and that conflict is thrown.
      const rollbackLedger = validateGiftLedger((await storage.readJsonIfExists(GIFT_LEDGER_PATH)) ?? emptyGiftLedger());
      if (JSON.stringify(rollbackLedger.characters[characterId]) !== JSON.stringify(entry)) {
        throw new Error(`gift ledger entry of ${characterId} changed before its rollback`, { cause: error });
      }
      const { [characterId]: _given, ...others } = rollbackLedger.characters;
      const characters = priorEntry ? { ...others, [characterId]: priorEntry } : others;
      await storage.writeJson(GIFT_LEDGER_PATH, validateGiftLedger({ version: 1, characters }));
      throw error;
    }
    return { character_id: characterId, instance, gifted_week: week, slots: entry.slots };
  });
}

// ----- companion equipment resolution -----

// A student's gift slots as a run-equipment snapshot (`{ slots, effects }`, the shape
// applyEquipmentToCombatStats consumes), or null when the student holds no gift.
export async function resolveCompanionGiftedEquipment({ root, characterId }) {
  assertGiftRecipient(characterId);
  const ledger = await loadGiftLedger({ root });
  const entry = ledger.characters[characterId];
  if (!entry) return null;
  const slots = { weapon: entry.slots.weapon ?? null, amulet: entry.slots.amulet ?? null };
  return buildRunEquipment({ slots, surface: { version: 1, instances: entry.history.map((record) => record.instance) } });
}

// The equipment a companion fields with: per slot, the lent instance (runtime_state
// companion_equipment_slots) when one is equipped there, else the gifted instance. A homunculus
// companion receives no gifts and resolves to its lent equipment alone; a student without gifts
// resolves to exactly its lent equipment snapshot.
export async function resolveCompanionRunEquipment({ root, state, companionId }) {
  const lent = await resolveRunEquipment({ root, state, target: companionId });
  if (!isSelectableCharacterId(companionId)) return lent;
  const gifted = await resolveCompanionGiftedEquipment({ root, characterId: companionId });
  if (!gifted) return lent;
  const slots = {};
  for (const slot of EQUIPMENT_SLOTS) slots[slot] = lent?.slots[slot] ?? gifted.slots[slot];
  return { slots, effects: aggregateEquipmentEffects(slots) };
}

// ----- gift / showcase memory -----

function memoryDir(characterId) {
  return `game_data/characters/${characterId}/memory`;
}

// Persists one gift / showcase memory for a student. The memory id is deterministic in
// (showcaseKind, eventKey), so a repeated call for the same event is a no-op that returns the
// stored record. The record is ordered after every existing memory (source_conversation_id =
// '<latest chronology key>_<memory suffix>'), validated by the conversation record validator, and
// the directory is pruned to the shared continuity limit. A rejected record throws.
export async function recordGiftShowcaseMemory({ root, characterId, showcaseKind, eventKey, text, now }) {
  assertGiftRecipient(characterId);
  if (!GIFT_SHOWCASE_KIND_SET.has(showcaseKind)) throw new Error(`showcaseKind must be one of ${GIFT_SHOWCASE_KINDS.join('/')}: ${showcaseKind}`);
  if (typeof eventKey !== 'string' || !EVENT_KEY_PATTERN.test(eventKey)) throw new Error(`gift showcase eventKey must match ${EVENT_KEY_PATTERN}: ${eventKey}`);
  if (typeof text !== 'string' || !text.trim()) throw new Error('gift showcase memory text must be a non-empty string');
  if (typeof now !== 'string' || Number.isNaN(Date.parse(now))) throw new Error(`gift showcase memory now must be an ISO-8601 string: ${now}`);

  const storage = createStorageApi({ root });
  const dir = memoryDir(characterId);
  const suffix = `showcase_${showcaseKind}_${eventKey}`;
  const memoryId = `mem_${suffix}`;
  const existing = await storage.readJsonIfExists(`${dir}/${memoryId}.json`);
  if (existing !== null) return { written: false, memory: existing };

  const memories = await storage.listJson(dir);
  const base = memories.map(memoryChronologyKey).reduce((latest, key) => (key.localeCompare(latest) > 0 ? key : latest), '0000');
  const sourceConversationId = `${base}_${suffix}`;
  const memoryRecord = {
    id: memoryId,
    character_id: characterId,
    visibility: 'character_known',
    type: showcaseKind,
    text: text.trim(),
    source_conversation_id: sourceConversationId,
    work_record_id: `wr_${sourceConversationId}`,
    created_at: now,
    tags: [characterId, showcaseKind, 'gift_showcase']
  };
  const validation = validateConversationRecordUpdates({ state: { characters: { [characterId]: {} } }, memoryRecord });
  if (validation.rejected_memory.length > 0) {
    throw new Error(`gift showcase memory rejected: ${validation.rejected_memory[0].reason}`);
  }
  const accepted = validation.accepted_memory[0];
  await storage.writeJson(`${dir}/${accepted.id}.json`, accepted);
  await pruneRecordFilesToLimit({ storage, relativeDir: dir, suffix: '.json' });
  return { written: true, memory: accepted };
}
