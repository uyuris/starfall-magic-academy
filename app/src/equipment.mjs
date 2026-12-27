// One-off equipment instances (weapon / amulet) and the player's two equip slots.
//
// Equipment is unlike the quantity ledger in player_inventory: each crafted piece
// is a unique instance carrying its own tier/quality/name/flavor/effects, so it
// lives in a dedicated mutable surface `game_data/player_equipment.json`
// (`{ version, instances }`). An absent surface reads as "no instances" so existing
// saves need no rewrite; a present-but-malformed surface is corrupt state and throws.
//
// Equip owners each carry two slots (weapon / amulet). The hero's slots live on
// runtime_state as the optional `equipment_slots` field; a companion's slots live in
// the optional `companion_equipment_slots` map keyed by companion id — a selectable
// character id or a homunculus id (`{ <companion_id>: { weapon?, amulet? } }`). For both
// surfaces absent means unequipped, and any present value is strictly validated (allowed
// keys only, each a non-empty instance id that resolves to an instance whose kind matches
// the slot; a companion key must be a selectable character or homunculus id). Nothing here silently falls back —
// a missing surface/field/entry is the ONLY "empty" reading; everything else fails
// fast. Only occupied slots are ever persisted: a fully-unequipped owner leaves no
// entry and an emptied map leaves no field, so no empty container is written.
//
// Every equip target is named explicitly (`'player'`, a selectable character id, or a
// homunculus id); there is no implicit default owner. Instances are one-of-a-kind: an instance may be
// worn by at most one owner slot, enforced on the equip write and re-checked when the
// whole equip picture is read (a shared instance in persisted state is corrupt and
// throws, never silently auto-unequipped).
//
// Effects use a closed vocabulary. `element_spell_power` is weapon-only and applies
// to the instance's own element; the rest are scalar combat modifiers. Effects are
// split into `base_effects` (recipe + tier fixed) and `bonus_effects` (rolled);
// combat sums them.

import { createStorageApi } from './storage.mjs';
import { magicParameterDefinitions } from './parameters.mjs';
import { isSelectableCharacterId } from './characterCatalog.mjs';
import { isHomunculusIdFormat } from './companionRoster.mjs';

const EQUIPMENT_SURFACE_PATH = 'game_data/player_equipment.json';
const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

// The hero equip target. Companions are targeted by their selectable character id.
export const PLAYER_EQUIP_TARGET = 'player';

export const EQUIPMENT_KINDS = ['weapon', 'amulet'];
export const EQUIPMENT_SLOTS = ['weapon', 'amulet'];
export const WEAPON_TYPES = ['sword', 'staff', 'short_rod'];
export const EQUIPMENT_QUALITIES = ['common', 'fine', 'excellent', 'masterwork'];
export const EQUIPMENT_EFFECT_KEYS = ['attack', 'defense', 'max_hp', 'max_mp', 'spell_mp_discount', 'self_heal_bonus', 'element_spell_power'];
const WEAPON_ONLY_EFFECT_KEYS = new Set(['element_spell_power']);

const ELEMENT_KEYS = new Set(magicParameterDefinitions.map((definition) => definition.key));
const KIND_SET = new Set(EQUIPMENT_KINDS);
const SLOT_SET = new Set(EQUIPMENT_SLOTS);
const WEAPON_TYPE_SET = new Set(WEAPON_TYPES);
const QUALITY_SET = new Set(EQUIPMENT_QUALITIES);
const EFFECT_KEY_SET = new Set(EQUIPMENT_EFFECT_KEYS);

const AMULET_INSTANCE_KEYS = ['instance_id', 'kind', 'element', 'tier', 'quality', 'name', 'flavor', 'base_effects', 'bonus_effects'];
const WEAPON_INSTANCE_KEYS = [...AMULET_INSTANCE_KEYS, 'weapon_type'];

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`equipment ${label} must be a non-empty string`);
  return value;
}

function assertExactKeys(object, expectedKeys, label) {
  const actual = Object.keys(object).sort();
  const expected = [...expectedKeys].sort();
  const matches = actual.length === expected.length && actual.every((key, index) => key === expected[index]);
  if (!matches) throw new Error(`equipment ${label} keys must be exactly {${expected.join(', ')}}: got {${actual.join(', ')}}`);
}

function validateEffects(effects, kind, label) {
  if (effects === null || typeof effects !== 'object' || Array.isArray(effects)) {
    throw new Error(`equipment ${label} must be an object of effect -> positive integer`);
  }
  for (const [key, value] of Object.entries(effects)) {
    if (!EFFECT_KEY_SET.has(key)) throw new Error(`unknown equipment effect: ${key}`);
    if (WEAPON_ONLY_EFFECT_KEYS.has(key) && kind !== 'weapon') throw new Error(`equipment effect ${key} is weapon-only, not valid on a ${kind}`);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`equipment effect ${key} must be a positive integer: ${value}`);
  }
  return effects;
}

// Strict, exact-shape instance validator. Weapons carry weapon_type; amulets do not. `milestones` is optional:
// absent means the piece has crossed no milestone; a present value is validated (validateMilestones).
export function validateEquipmentInstance(instance) {
  if (instance === null || typeof instance !== 'object' || Array.isArray(instance)) throw new Error('equipment instance must be an object');
  if (!KIND_SET.has(instance.kind)) throw new Error(`equipment instance kind must be one of ${EQUIPMENT_KINDS.join('/')}: ${instance.kind}`);
  const baseKeys = instance.kind === 'weapon' ? WEAPON_INSTANCE_KEYS : AMULET_INSTANCE_KEYS;
  const hasMilestones = Object.hasOwn(instance, 'milestones');
  assertExactKeys(instance, hasMilestones ? [...baseKeys, 'milestones'] : baseKeys, `${instance.kind} instance`);
  nonEmptyString(instance.instance_id, 'instance_id');
  if (instance.kind === 'weapon' && !WEAPON_TYPE_SET.has(instance.weapon_type)) {
    throw new Error(`equipment weapon_type must be one of ${WEAPON_TYPES.join('/')}: ${instance.weapon_type}`);
  }
  if (!ELEMENT_KEYS.has(instance.element)) throw new Error(`equipment element must be a magic element: ${instance.element}`);
  if (!Number.isInteger(instance.tier) || instance.tier < 1 || instance.tier > 4) throw new Error(`equipment tier must be an integer 1..4: ${instance.tier}`);
  if (!QUALITY_SET.has(instance.quality)) throw new Error(`equipment quality must be one of ${EQUIPMENT_QUALITIES.join('/')}: ${instance.quality}`);
  nonEmptyString(instance.name, 'name');
  nonEmptyString(instance.flavor, 'flavor');
  validateEffects(instance.base_effects, instance.kind, 'base_effects');
  validateEffects(instance.bonus_effects, instance.kind, 'bonus_effects');
  if (hasMilestones) validateMilestones(instance.milestones);
  return instance;
}

export function emptyEquipmentSurface() {
  return { version: 1, instances: [] };
}

// Validates the whole surface: version 1, instances array, each instance valid,
// instance_id unique. Extra top-level keys throw.
export function validateEquipmentSurface(surface) {
  if (surface === null || typeof surface !== 'object' || Array.isArray(surface)) throw new Error('player_equipment surface must be an object');
  assertExactKeys(surface, ['version', 'instances'], 'surface');
  if (surface.version !== 1) throw new Error(`player_equipment version must be 1: ${surface.version}`);
  if (!Array.isArray(surface.instances)) throw new Error('player_equipment instances must be an array');
  const seen = new Set();
  for (const instance of surface.instances) {
    validateEquipmentInstance(instance);
    if (seen.has(instance.instance_id)) throw new Error(`duplicate equipment instance_id: ${instance.instance_id}`);
    seen.add(instance.instance_id);
  }
  return surface;
}

function storageFor({ root, storage }) {
  return storage ?? createStorageApi({ root });
}

// Loads the surface. Absent (older save / fresh default) reads as an empty surface;
// present-but-malformed throws.
export async function loadEquipmentSurface({ root, storage } = {}) {
  const raw = await storageFor({ root, storage }).readJsonIfExists(EQUIPMENT_SURFACE_PATH);
  if (raw === null || raw === undefined) return emptyEquipmentSurface();
  return validateEquipmentSurface(raw);
}

export function findEquipmentInstance(surface, instanceId) {
  return surface.instances.find((instance) => instance.instance_id === instanceId) ?? null;
}

// Appends a validated instance in one locked surface read-modify-write: the surface is read inside the lock and
// written once. A duplicate instance_id throws before any write.
export async function addEquipmentInstance({ root, storage, instance } = {}) {
  const api = storageFor({ root, storage });
  validateEquipmentInstance(instance);
  return withEquipmentSurfaceLock({ storage: api }, async () => {
    const surface = await loadEquipmentSurface({ storage: api });
    if (findEquipmentInstance(surface, instance.instance_id)) throw new Error(`equipment instance_id already exists: ${instance.instance_id}`);
    const next = { version: 1, instances: [...surface.instances, instance] };
    await api.writeJson(EQUIPMENT_SURFACE_PATH, next);
    return next;
  });
}

// Writes a whole validated surface. Callers inside withEquipmentSurfaceLock use it to write
// the surface they just re-read within the lock section.
export async function writeEquipmentSurface({ root, storage, surface } = {}) {
  const api = storageFor({ root, storage });
  validateEquipmentSurface(surface);
  await api.writeJson(EQUIPMENT_SURFACE_PATH, surface);
  return surface;
}

// ----- surface write serialization (per surface file) -----
//
// player_equipment.json is written with a plain read-modify-write (no storage-level lock, and the HTTP server does
// not serialize requests). Every equipment-domain write of the surface — a milestone record, an append, a reforge's,
// sale's, gift's or consignment payout's compare-and-write, a history rewrite's compare-and-replace, and each one's
// rollback — reads the surface afresh inside this per-file async mutex, so none of them can interleave with another.
// The routing finalize's whole-slot copy-back (routingFinalizeQueue.mjs) does not take this lock. The lock is not re-entrant: a section never calls another locked
// function.
const surfaceLockChains = new Map();

export function withEquipmentSurfaceLock({ root, storage } = {}, fn) {
  if (typeof fn !== 'function') throw new Error('withEquipmentSurfaceLock requires a function');
  const key = storageFor({ root, storage }).resolveWritePath(EQUIPMENT_SURFACE_PATH);
  const prior = surfaceLockChains.get(key) ?? Promise.resolve();
  const run = prior.then(fn, fn); // a prior section's failure must not stall the chain
  surfaceLockChains.set(key, run.then(() => {}, () => {})); // the stored tail never rejects the next waiter
  return run;
}

// ----- milestones -----
//
// A milestone the player's run crossed while a piece was worn is recorded on that piece as one entry of its optional
// `milestones` field: `{ kind, week, name, rewritten }`. Recording touches nothing else — the flavor stays as it
// is and no model is called. `rewritten` says whether the piece's flavor has since been rewritten to tell of the
// milestone (llm/equipmentHistoryRewrite.mjs); a piece holding an entry with `rewritten: false` is waiting for
// that rewrite. The kinds are a closed set and a piece carries each kind at most once. `week` is
// runtime_state.elapsed_weeks at the milestone. `name` follows the kind: a dungeon kind names the companion the
// piece was lent to (null on the hero's own piece), the solo championship names nobody, the pair championship
// names the pair partner.
const MILESTONE_NAME_RULES = Object.freeze({
  dungeon_floor5_boss: 'optional',
  dungeon_floor10_boss: 'optional',
  arena_solo_champion: 'none',
  arena_pair_champion: 'required'
});
export const EQUIPMENT_MILESTONE_KINDS = Object.freeze(Object.keys(MILESTONE_NAME_RULES));
const MILESTONE_KEYS = ['kind', 'week', 'name', 'rewritten'];

function assertMilestoneEvent({ kind, week, name }) {
  if (!Object.hasOwn(MILESTONE_NAME_RULES, kind)) {
    throw new Error(`equipment milestone kind must be one of ${EQUIPMENT_MILESTONE_KINDS.join('/')}: ${kind}`);
  }
  if (!Number.isInteger(week) || week < 0) throw new Error(`equipment milestone week must be a non-negative integer: ${week}`);
  const rule = MILESTONE_NAME_RULES[kind];
  if (name === null) {
    if (rule === 'required') throw new Error(`equipment milestone ${kind} requires a name`);
    return;
  }
  if (typeof name !== 'string' || name.trim() === '' || name.includes('\n')) {
    throw new Error(`equipment milestone ${kind} name must be null or a non-empty single-line string: ${JSON.stringify(name)}`);
  }
  if (rule === 'none') throw new Error(`equipment milestone ${kind} takes no name: ${name}`);
}

// A present `milestones` field is a non-empty array of exact-shape entries, one per kind at most.
function validateMilestones(milestones) {
  if (!Array.isArray(milestones) || milestones.length === 0) throw new Error('equipment milestones must be a non-empty array');
  const kinds = new Set();
  for (const milestone of milestones) {
    if (milestone === null || typeof milestone !== 'object' || Array.isArray(milestone)) throw new Error('equipment milestone must be an object');
    assertExactKeys(milestone, MILESTONE_KEYS, 'milestone');
    assertMilestoneEvent(milestone);
    if (typeof milestone.rewritten !== 'boolean') throw new Error(`equipment milestone rewritten must be a boolean: ${milestone.rewritten}`);
    if (kinds.has(milestone.kind)) throw new Error(`equipment milestone kind is recorded twice on one piece: ${milestone.kind}`);
    kinds.add(milestone.kind);
  }
  return milestones;
}

// The milestones of a piece whose flavor does not tell of them yet. A piece without the field has none.
export function unrewrittenEquipmentMilestones(instance) {
  return (instance.milestones ?? []).filter((milestone) => !milestone.rewritten);
}

// Records milestones on the player's saved pieces in one locked surface read-modify-write. Each record is
// `{ instance_id, kind, week, name }`, naming a piece by the id an entry snapshot carried. An id the surface does
// not hold — a piece gifted to a companion, or one sold or given away since entry — is left alone, and a piece
// already carrying the kind keeps its entry as it is. Every record is checked before anything is read or written.
// Returns the instance ids that gained an entry.
export async function recordEquipmentMilestones({ root, storage, records } = {}) {
  if (!Array.isArray(records)) throw new Error('equipment milestone records must be an array');
  for (const record of records) {
    nonEmptyString(record.instance_id, 'milestone instance_id');
    assertMilestoneEvent(record);
  }
  if (records.length === 0) return [];
  const api = storageFor({ root, storage });
  return withEquipmentSurfaceLock({ storage: api }, async () => {
    const surface = await loadEquipmentSurface({ storage: api });
    const recordedIds = [];
    const instances = surface.instances.map((instance) => {
      const milestones = [...(instance.milestones ?? [])];
      const before = milestones.length;
      for (const { instance_id, kind, week, name } of records) {
        if (instance_id !== instance.instance_id || milestones.some((milestone) => milestone.kind === kind)) continue;
        milestones.push({ kind, week, name, rewritten: false });
      }
      if (milestones.length === before) return instance;
      recordedIds.push(instance.instance_id);
      return { ...instance, milestones };
    });
    if (recordedIds.length === 0) return [];
    await writeEquipmentSurface({ storage: api, surface: { version: 1, instances } });
    return recordedIds;
  });
}

// Replaces a piece's flavor with a rewrite that was composed from `source` (the piece as it was read before the
// rewrite was composed) and marks every milestone of the piece rewritten, in one locked surface
// read-compare-write. The saved piece is looked up afresh: 'missing' when the surface no longer holds it,
// 'changed' when it differs from `source` in any way (a reforge, another milestone) — neither writes anything.
// Otherwise the surface is written and 'rewritten' is returned.
export async function replaceEquipmentFlavorIfUnchanged({ root, storage, source, flavor } = {}) {
  validateEquipmentInstance(source);
  if (unrewrittenEquipmentMilestones(source).length === 0) throw new Error(`equipment instance ${source.instance_id} has no milestone waiting for a rewrite`);
  nonEmptyString(flavor, 'rewritten flavor');
  const api = storageFor({ root, storage });
  const sourceJson = JSON.stringify(source);
  return withEquipmentSurfaceLock({ storage: api }, async () => {
    const surface = await loadEquipmentSurface({ storage: api });
    const index = surface.instances.findIndex((instance) => instance.instance_id === source.instance_id);
    if (index === -1) return 'missing';
    if (JSON.stringify(surface.instances[index]) !== sourceJson) return 'changed';
    const instances = [...surface.instances];
    instances[index] = { ...source, flavor, milestones: source.milestones.map((milestone) => ({ ...milestone, rewritten: true })) };
    await writeEquipmentSurface({ storage: api, surface: { version: 1, instances } });
    return 'rewritten';
  });
}

// A non-player equip owner: a selectable companion character OR a homunculus companion, validated by
// FORMAT only (`character_NNN` in range, or `homunculus_NNN` shape) — the same format-level check the
// domain already applies to selectable ids. "Is this homunculus currently active" is a save-level
// relationship concern enforced by the request-boundary callers (equipment API, dungeon enter) that own
// the homunculi surface, exactly as "does this selectable character exist" is not the domain's concern.
function isCompanionEquipKey(target) {
  return typeof target === 'string' && (isSelectableCharacterId(target) || isHomunculusIdFormat(target));
}

// The equip target is an explicit owner: the hero (`'player'`) or a companion (selectable character or
// homunculus). There is no implicit default — callers must name the owner.
function assertEquipTarget(target) {
  if (target === PLAYER_EQUIP_TARGET) return target;
  if (isCompanionEquipKey(target)) return target;
  throw new Error(`equip target must be '${PLAYER_EQUIP_TARGET}' or a selectable character id or a homunculus id: ${target}`);
}

// Structural read of one owner's two slots. Absent (undefined) reads as fully
// unequipped; a present value must be an object of allowed slot -> non-empty instance
// id; explicit null, empty string, unknown key, or a non-object throws. Resolution
// against the surface (existence + kind match) is a separate step.
function parseSlotObject(rawSlots, label) {
  if (rawSlots === undefined) return { weapon: null, amulet: null };
  if (rawSlots === null || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) {
    throw new Error(`${label} must be an object of slot -> instance_id`);
  }
  const result = { weapon: null, amulet: null };
  for (const [slot, instanceId] of Object.entries(rawSlots)) {
    if (!SLOT_SET.has(slot)) throw new Error(`unknown equipment slot: ${slot}`);
    result[slot] = nonEmptyString(instanceId, `slot ${slot} instance_id`);
  }
  return result;
}

// Validates runtime_state.companion_equipment_slots into { character_id: {weapon,amulet} }.
// Absent field = no companion equipped. A present value must be an object; each key a
// selectable character id (catalog predicate) and each value a slot object. Empty
// entries read as unequipped (the writer never persists them), matching the hero read.
function readCompanionSlotMap(state) {
  const raw = state?.companion_equipment_slots;
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('runtime_state.companion_equipment_slots must be an object of character_id -> slots');
  }
  const map = {};
  for (const [characterId, rawSlots] of Object.entries(raw)) {
    if (!isCompanionEquipKey(characterId)) throw new Error(`unknown companion equipment character: ${characterId}`);
    map[characterId] = parseSlotObject(rawSlots, `companion_equipment_slots.${characterId}`);
  }
  return map;
}

// Structural read of one explicit owner's slots from runtime_state.
export function readEquipmentSlots(state, target) {
  assertEquipTarget(target);
  if (target === PLAYER_EQUIP_TARGET) return parseSlotObject(state?.equipment_slots, 'runtime_state.equipment_slots');
  return readCompanionSlotMap(state)[target] ?? { weapon: null, amulet: null };
}

// The label an owner slot is reported under in exclusivity errors.
function ownerSlotLabel(owner, slot) {
  return `${owner} ${slot}`;
}

// Every occupied (owner, slot, instance_id) reference across the whole equip picture:
// the hero's slots followed by every companion entry's slots.
function* iterateEquippedReferences({ player, companions }) {
  for (const slot of EQUIPMENT_SLOTS) {
    if (player[slot] !== null) yield { owner: PLAYER_EQUIP_TARGET, slot, instance_id: player[slot] };
  }
  for (const [characterId, slots] of Object.entries(companions)) {
    for (const slot of EQUIPMENT_SLOTS) {
      if (slots[slot] !== null) yield { owner: characterId, slot, instance_id: slots[slot] };
    }
  }
}

// Fails fast when one instance_id is worn by more than one owner slot. A one-of-a-kind
// item is exclusive; persisted state that shares one across owners is corrupt and is
// never silently auto-unequipped.
function assertUniqueEquippedInstances(all) {
  const seen = new Map();
  for (const { owner, slot, instance_id } of iterateEquippedReferences(all)) {
    if (seen.has(instance_id)) {
      throw new Error(`equipment instance ${instance_id} is equipped by multiple owners: ${seen.get(instance_id)} and ${ownerSlotLabel(owner, slot)}`);
    }
    seen.set(instance_id, ownerSlotLabel(owner, slot));
  }
}

// Reads every equip owner's slots at once — the hero plus every companion entry — with
// the same strict validation, and additionally rejects a persisted state where one
// instance is shared across owners. This is the whole-picture read face used by the
// equip exclusivity check and by consumers that must see every owner.
export function readAllEquipmentSlots(state) {
  const player = parseSlotObject(state?.equipment_slots, 'runtime_state.equipment_slots');
  const companions = readCompanionSlotMap(state);
  assertUniqueEquippedInstances({ player, companions });
  return { player, companions };
}

// Resolves each occupied slot to its instance, requiring the instance to exist and
// its kind to match the slot. Never falls back to unequipped on a bad reference.
export function resolveEquippedInstances({ slots, surface }) {
  const resolved = { weapon: null, amulet: null };
  for (const slot of EQUIPMENT_SLOTS) {
    const instanceId = slots[slot];
    if (instanceId === null) continue;
    const instance = findEquipmentInstance(surface, instanceId);
    if (!instance) throw new Error(`equipment slot ${slot} references unknown instance: ${instanceId}`);
    if (instance.kind !== slot) throw new Error(`equipment slot ${slot} requires a ${slot}, but ${instanceId} is a ${instance.kind}`);
    resolved[slot] = instance;
  }
  return resolved;
}

// Sums base + bonus effects across the equipped instances into combat totals.
// element_spell_power accrues to the contributing (weapon) instance's own element.
export function aggregateEquipmentEffects(resolved) {
  const effects = { attack: 0, defense: 0, max_hp: 0, max_mp: 0, spell_mp_discount: 0, self_heal_bonus: 0, element_spell_power: {} };
  for (const slot of EQUIPMENT_SLOTS) {
    const instance = resolved[slot];
    if (!instance) continue;
    for (const source of [instance.base_effects, instance.bonus_effects]) {
      for (const [key, value] of Object.entries(source)) {
        if (key === 'element_spell_power') effects.element_spell_power[instance.element] = (effects.element_spell_power[instance.element] ?? 0) + value;
        else effects[key] += value;
      }
    }
  }
  return effects;
}

// Additive display summary of an equipped instance for the run view.
export function equipmentInstanceSummary(instance) {
  return {
    instance_id: instance.instance_id,
    kind: instance.kind,
    ...(instance.kind === 'weapon' ? { weapon_type: instance.weapon_type } : {}),
    element: instance.element,
    tier: instance.tier,
    quality: instance.quality,
    name: instance.name,
    flavor: instance.flavor,
    base_effects: { ...instance.base_effects },
    bonus_effects: { ...instance.bonus_effects }
  };
}

// Builds the per-run equipment snapshot: per-slot display summaries plus the
// aggregated combat effect totals. Returns null when nothing is equipped.
export function buildRunEquipment({ slots, surface }) {
  const resolved = resolveEquippedInstances({ slots, surface });
  if (!resolved.weapon && !resolved.amulet) return null;
  return {
    slots: {
      weapon: resolved.weapon ? equipmentInstanceSummary(resolved.weapon) : null,
      amulet: resolved.amulet ? equipmentInstanceSummary(resolved.amulet) : null
    },
    effects: aggregateEquipmentEffects(resolved)
  };
}

// Resolves one explicit owner's run equipment snapshot from runtime_state at entry
// (`'player'` or a selectable companion character id). Unequipped (absent slots)
// short-circuits to null without touching the surface. The target is required —
// `readEquipmentSlots` fails fast on an omitted or invalid owner.
export async function resolveRunEquipment({ root, storage, state, target } = {}) {
  const slots = readEquipmentSlots(state, target);
  if (slots.weapon === null && slots.amulet === null) return null;
  const surface = await loadEquipmentSurface({ storage: storageFor({ root, storage }) });
  return buildRunEquipment({ slots, surface });
}

// Folds the equipment effect totals onto a derived combat stat block. Stat-shaped
// effects merge into the snapshot the dungeon persists at entry; spell MP discount
// and self-heal bonus are applied by their consumers, not stored here. A null
// snapshot returns the stats unchanged (no equipment = no numeric change).
export function applyEquipmentToCombatStats(stats, equipment) {
  if (!equipment) return stats;
  const effects = equipment.effects;
  const spellPower = { ...stats.spell_power };
  for (const [element, bonus] of Object.entries(effects.element_spell_power)) {
    spellPower[element] = (spellPower[element] ?? 0) + bonus;
  }
  return {
    ...stats,
    max_hp: stats.max_hp + effects.max_hp,
    max_mp: stats.max_mp + effects.max_mp,
    melee_attack: stats.melee_attack + effects.attack,
    defense: stats.defense + effects.defense,
    spell_power: spellPower
  };
}

// Occupied-only projection of one owner's slots (drops unequipped slots).
function occupiedSlots(slots) {
  const occupied = {};
  for (const slot of EQUIPMENT_SLOTS) {
    if (slots[slot] !== null) occupied[slot] = slots[slot];
  }
  return occupied;
}

// Serializes the whole equip picture back onto runtime_state, keeping the
// "absent field = unequipped" invariant on both surfaces: only occupied slots are
// stored, a fully-unequipped hero drops `equipment_slots`, an emptied companion entry
// is removed, and an emptied companion map drops `companion_equipment_slots`. No empty
// container is ever written.
function writeAllEquipmentSlots(state, all) {
  const next = { ...state };
  const playerOccupied = occupiedSlots(all.player);
  if (Object.keys(playerOccupied).length === 0) delete next.equipment_slots;
  else next.equipment_slots = playerOccupied;

  const map = {};
  for (const [characterId, slots] of Object.entries(all.companions)) {
    const occupied = occupiedSlots(slots);
    if (Object.keys(occupied).length > 0) map[characterId] = occupied;
  }
  if (Object.keys(map).length === 0) delete next.companion_equipment_slots;
  else next.companion_equipment_slots = map;
  return next;
}

// Rejects equipping an instance already worn by any owner slot other than the exact
// target slot being written (re-equipping the same instance into the same slot is a
// no-op, not a conflict). Enforces one-of-a-kind exclusivity before any write, so a
// rejected equip leaves no partial state.
function assertInstanceFree({ all, instanceId, target, slot }) {
  for (const ref of iterateEquippedReferences(all)) {
    if (ref.instance_id !== instanceId) continue;
    if (ref.owner === target && ref.slot === slot) continue;
    throw new Error(`cannot equip ${instanceId}: already equipped by ${ownerSlotLabel(ref.owner, ref.slot)}`);
  }
}

// Returns the mutable slot object for an explicit owner within a read-all picture,
// creating an empty companion entry the first time that companion is equipped.
function targetSlotsIn(all, target) {
  if (target === PLAYER_EQUIP_TARGET) return all.player;
  return (all.companions[target] ??= { weapon: null, amulet: null });
}

// Equips an instance into an explicit owner's slot after verifying the instance
// exists, its kind matches the slot, and it is free of every other owner, then
// persists runtime_state. The whole equip picture is validated on read.
export async function equipItem({ root, storage, target, slot, instance_id } = {}) {
  assertEquipTarget(target);
  if (!SLOT_SET.has(slot)) throw new Error(`unknown equipment slot: ${slot}`);
  const instanceId = nonEmptyString(instance_id, 'instance_id');
  const api = storageFor({ root, storage });
  const surface = await loadEquipmentSurface({ storage: api });
  const instance = findEquipmentInstance(surface, instanceId);
  if (!instance) throw new Error(`cannot equip unknown instance: ${instanceId}`);
  if (instance.kind !== slot) throw new Error(`equipment slot ${slot} requires a ${slot}, but ${instanceId} is a ${instance.kind}`);
  const state = await api.readJson(RUNTIME_STATE_PATH);
  const all = readAllEquipmentSlots(state);
  assertInstanceFree({ all, instanceId, target, slot });
  targetSlotsIn(all, target)[slot] = instanceId;
  const nextState = writeAllEquipmentSlots(state, all);
  await api.writeJson(RUNTIME_STATE_PATH, nextState);
  return nextState;
}

// Clears an explicit owner's slot and persists runtime_state. The whole equip picture
// is validated on read.
export async function unequipItem({ root, storage, target, slot } = {}) {
  assertEquipTarget(target);
  if (!SLOT_SET.has(slot)) throw new Error(`unknown equipment slot: ${slot}`);
  const api = storageFor({ root, storage });
  const state = await api.readJson(RUNTIME_STATE_PATH);
  const all = readAllEquipmentSlots(state);
  targetSlotsIn(all, target)[slot] = null;
  const nextState = writeAllEquipmentSlots(state, all);
  await api.writeJson(RUNTIME_STATE_PATH, nextState);
  return nextState;
}
