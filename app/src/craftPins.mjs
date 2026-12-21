// 作りたい印 (craft pins): the per-slot mutable player surface that marks up to three 工房 / 調合室
// recipes the player wants to make next.
//
// It lives in `game_data/craft_pins.json` (`{ version, pins }`), the same player-surface convention as
// player_equipment / library_collection. An absent surface reads as no pins (the honest initial state,
// and what a routing new game writes); a present-but-malformed surface is corrupt state and throws —
// the read validates the exact shape and that every pinned recipe exists in its catalog (工房 96 種 =
// equipmentCraft, 調合室 56 種 = alchemy_recipes.json). It is carried by slot save/load/clone like the
// other player surfaces.
//
// Pin order on disk is the order the player pinned them. A pin is removed explicitly, or automatically
// when its recipe is crafted (routingWorkshop / routingAlchemy call removeCraftPinIfPresent after a
// successful craft). The summary derives, from the pins and the current inventory, the summed material
// requirement per material and whether each pinned recipe — and each destination — can be crafted now.

import path from 'node:path';

import { createStorageApi } from './storage.mjs';
import { listCraftRecipes } from './equipmentCraft.mjs';
import { loadAlchemyDefinitions } from './alchemyDefinitions.mjs';
import { MATERIAL_ELEMENTS, loadDungeonMaterialDefinitions, materialItemId } from './dungeonMaterialCatalog.mjs';
import { loadInventory } from './economy.mjs';

export const CRAFT_PINS_PATH = 'game_data/craft_pins.json';
export const CRAFT_PINS_VERSION = 1;
export const CRAFT_PINS_MAX = 3;
export const CRAFT_PIN_KINDS = Object.freeze(['workshop', 'alchemy']);

const KIND_SET = new Set(CRAFT_PIN_KINDS);
const SURFACE_KEYS = ['version', 'pins'];
const PIN_KEYS = ['kind', 'recipe_id'];

// Reads and writes of one slot's pins run one at a time, so a concurrent add / remove never writes back
// a snapshot that drops the other's change.
const writeChains = new Map();

function craftPinError(message, statusCode, errorCode) {
  const error = new Error(`craft pins: ${message}`);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertExactKeys(object, expectedKeys, label) {
  const actual = Object.keys(object).sort();
  const expected = [...expectedKeys].sort();
  const matches = actual.length === expected.length && actual.every((key, index) => key === expected[index]);
  if (!matches) throw new Error(`craft pins ${label} keys must be exactly {${expected.join(', ')}}: got {${actual.join(', ')}}`);
}

function storageFor({ root, storage }) {
  return storage ?? createStorageApi({ root });
}

function pinKey(kind, recipeId) {
  return `${kind}\u0000${recipeId}`;
}

export function emptyCraftPins() {
  return { version: CRAFT_PINS_VERSION, pins: [] };
}

// The two recipe catalogs a pin may point into, keyed by recipe id.
async function loadCraftPinCatalogs(api) {
  const definitions = await loadAlchemyDefinitions({ root: api.paths.projectRoot });
  return {
    workshop: new Map(listCraftRecipes().map((recipe) => [recipe.recipe_id, recipe])),
    alchemy: new Map(definitions.recipes.map((recipe) => [recipe.recipe_id, recipe]))
  };
}

function validIdsOf(catalogs) {
  return { validWorkshopIds: new Set(catalogs.workshop.keys()), validAlchemyIds: new Set(catalogs.alchemy.keys()) };
}

// Validates the whole surface: version 1, a pins array of at most CRAFT_PINS_MAX exact {kind, recipe_id}
// entries, each kind known, each recipe_id present in its kind's catalog, no (kind, recipe_id) twice.
export function validateCraftPinsSurface(raw, { validWorkshopIds, validAlchemyIds } = {}) {
  if (!(validWorkshopIds instanceof Set) || !(validAlchemyIds instanceof Set)) {
    throw new Error('validateCraftPinsSurface requires validWorkshopIds and validAlchemyIds Sets');
  }
  if (!isPlainObject(raw)) throw new Error('craft pins surface must be an object');
  assertExactKeys(raw, SURFACE_KEYS, 'surface');
  if (raw.version !== CRAFT_PINS_VERSION) throw new Error(`craft pins version must be ${CRAFT_PINS_VERSION}: ${raw.version}`);
  if (!Array.isArray(raw.pins)) throw new Error('craft pins pins must be an array');
  if (raw.pins.length > CRAFT_PINS_MAX) throw new Error(`craft pins must hold at most ${CRAFT_PINS_MAX} pins: got ${raw.pins.length}`);
  const validIdsByKind = { workshop: validWorkshopIds, alchemy: validAlchemyIds };
  const seen = new Set();
  for (const pin of raw.pins) {
    if (!isPlainObject(pin)) throw new Error('craft pin must be an object');
    assertExactKeys(pin, PIN_KEYS, 'pin');
    if (!KIND_SET.has(pin.kind)) throw new Error(`craft pin kind must be one of ${CRAFT_PIN_KINDS.join('/')}: ${JSON.stringify(pin.kind)}`);
    if (typeof pin.recipe_id !== 'string' || pin.recipe_id.length === 0) throw new Error('craft pin recipe_id must be a non-empty string');
    if (!validIdsByKind[pin.kind].has(pin.recipe_id)) throw new Error(`craft pin recipe_id is not in the ${pin.kind} catalog: ${pin.recipe_id}`);
    const key = pinKey(pin.kind, pin.recipe_id);
    if (seen.has(key)) throw new Error(`duplicate craft pin: ${pin.kind} ${pin.recipe_id}`);
    seen.add(key);
  }
  return raw;
}

async function readCraftPins(api, catalogs) {
  const raw = await api.readJsonIfExists(CRAFT_PINS_PATH);
  if (raw === null) return emptyCraftPins();
  return validateCraftPinsSurface(raw, validIdsOf(catalogs));
}

// Loads the pins. Absent reads as no pins; present-but-malformed (or pointing at a recipe that is not in
// its catalog) throws.
export async function loadCraftPins({ root, storage } = {}) {
  const api = storageFor({ root, storage });
  return readCraftPins(api, await loadCraftPinCatalogs(api));
}

function serialized(api, operation) {
  const key = path.resolve(api.resolveWritePath(CRAFT_PINS_PATH));
  const previous = writeChains.get(key) ?? Promise.resolve();
  const run = previous.then(operation, operation);
  const tail = run.catch(() => {});
  writeChains.set(key, tail);
  tail.then(() => { if (writeChains.get(key) === tail) writeChains.delete(key); });
  return run;
}

function requireKind(kind) {
  if (!KIND_SET.has(kind)) throw craftPinError(`kind must be one of ${CRAFT_PIN_KINDS.join('/')}: ${JSON.stringify(kind)}`, 400, 'INVALID_CRAFT_PIN_KIND');
  return kind;
}

function requireRecipeIdString(recipeId) {
  if (typeof recipeId !== 'string' || recipeId.length === 0) throw craftPinError('recipe_id must be a non-empty string', 400, 'INVALID_CRAFT_PIN_RECIPE_ID');
  return recipeId;
}

// Pins one recipe. An unknown kind or a recipe outside its catalog is 400, a pin already present is 409
// CRAFT_PIN_ALREADY_EXISTS, a fourth pin is 409 CRAFT_PIN_LIMIT_REACHED — all before any write. Returns
// the saved surface.
export async function addCraftPin({ root, storage, kind, recipeId } = {}) {
  requireKind(kind);
  requireRecipeIdString(recipeId);
  const api = storageFor({ root, storage });
  const catalogs = await loadCraftPinCatalogs(api);
  if (!catalogs[kind].has(recipeId)) throw craftPinError(`no ${kind} recipe has the id ${recipeId}`, 400, 'CRAFT_PIN_RECIPE_NOT_FOUND');
  return serialized(api, async () => {
    const surface = await readCraftPins(api, catalogs);
    if (surface.pins.some((pin) => pin.kind === kind && pin.recipe_id === recipeId)) {
      throw craftPinError(`${kind} ${recipeId} is already pinned`, 409, 'CRAFT_PIN_ALREADY_EXISTS');
    }
    if (surface.pins.length >= CRAFT_PINS_MAX) {
      throw craftPinError(`at most ${CRAFT_PINS_MAX} recipes can be pinned`, 409, 'CRAFT_PIN_LIMIT_REACHED');
    }
    const next = { version: CRAFT_PINS_VERSION, pins: [...surface.pins, { kind, recipe_id: recipeId }] };
    await api.writeJson(CRAFT_PINS_PATH, next);
    return next;
  });
}

// Unpins one recipe. An unknown kind or an empty recipe id is 400; a recipe that is not pinned is 404
// CRAFT_PIN_NOT_FOUND, before any write. Returns the saved surface.
export async function removeCraftPin({ root, storage, kind, recipeId } = {}) {
  requireKind(kind);
  requireRecipeIdString(recipeId);
  const api = storageFor({ root, storage });
  const catalogs = await loadCraftPinCatalogs(api);
  return serialized(api, async () => {
    const surface = await readCraftPins(api, catalogs);
    if (!surface.pins.some((pin) => pin.kind === kind && pin.recipe_id === recipeId)) {
      throw craftPinError(`${kind} ${recipeId} is not pinned`, 404, 'CRAFT_PIN_NOT_FOUND');
    }
    const next = { version: CRAFT_PINS_VERSION, pins: surface.pins.filter((pin) => !(pin.kind === kind && pin.recipe_id === recipeId)) };
    await api.writeJson(CRAFT_PINS_PATH, next);
    return next;
  });
}

// Unpins a recipe that was just crafted. With no matching pin it writes nothing (an absent surface stays
// absent). Returns the surface as it now stands.
export async function removeCraftPinIfPresent({ root, storage, kind, recipeId } = {}) {
  if (!KIND_SET.has(kind)) throw new Error(`craft pin kind must be one of ${CRAFT_PIN_KINDS.join('/')}: ${JSON.stringify(kind)}`);
  if (typeof recipeId !== 'string' || recipeId.length === 0) throw new Error('craft pin recipe_id must be a non-empty string');
  const api = storageFor({ root, storage });
  const catalogs = await loadCraftPinCatalogs(api);
  return serialized(api, async () => {
    const surface = await readCraftPins(api, catalogs);
    if (!surface.pins.some((pin) => pin.kind === kind && pin.recipe_id === recipeId)) return surface;
    const next = { version: CRAFT_PINS_VERSION, pins: surface.pins.filter((pin) => !(pin.kind === kind && pin.recipe_id === recipeId)) };
    await api.writeJson(CRAFT_PINS_PATH, next);
    return next;
  });
}

// The pins with the summed material need and craftability against the current inventory.
//   pins: [{ kind, recipe_id, craftable, money_required, money_held }] in pin order.
//   materials: { [item_id]: { item_id, held, required, direct_required, choice_required, has_choice, satisfied } }
//     for every material any pin references. A fixed cost (工房 / fixed 調合) adds its quantity to
//     direct_required; a 6属性選択 調合 (material_choice_cost { tier, quantity }) adds quantity to
//     choice_required of all six element materials at that tier and marks them has_choice.
//     required = direct_required + choice_required, satisfied = held >= required.
//   A pin is craftable when the money is held and every fixed cost is held (fixed), or any one of the six
//   choice materials is held in the needed quantity (choice). craftable_destinations.{workshop,alchemy} is
//   true when any pin of that kind is craftable; any_craftable is either.
export async function buildCraftPinsSummary({ root, storage } = {}) {
  const api = storageFor({ root, storage });
  const projectRoot = api.paths.projectRoot;
  const catalogs = await loadCraftPinCatalogs(api);
  const [surface, inventory, materialDefinitions] = await Promise.all([
    readCraftPins(api, catalogs),
    loadInventory({ root: projectRoot }),
    loadDungeonMaterialDefinitions({ root: projectRoot })
  ]);
  const materialIds = new Set(materialDefinitions.map((material) => material.item_id));
  const heldOf = (itemId) => inventory.items.find((item) => item.item_id === itemId)?.quantity ?? 0;
  const moneyHeld = inventory.money;

  const materials = {};
  const materialRow = (itemId) => {
    if (!materialIds.has(itemId)) throw new Error(`craft pins: unknown material item_id: ${itemId}`);
    materials[itemId] ??= { item_id: itemId, held: heldOf(itemId), required: 0, direct_required: 0, choice_required: 0, has_choice: false, satisfied: true };
    return materials[itemId];
  };

  const pins = surface.pins.map((pin) => {
    const recipe = catalogs[pin.kind].get(pin.recipe_id);
    const moneyRequired = recipe.money_cost;
    let materialsHeld;
    if (recipe.material_choice_cost) {
      const { tier, quantity } = recipe.material_choice_cost;
      materialsHeld = false;
      for (const element of MATERIAL_ELEMENTS) {
        const row = materialRow(materialItemId(element, tier));
        row.choice_required += quantity;
        row.has_choice = true;
        if (row.held >= quantity) materialsHeld = true;
      }
    } else {
      materialsHeld = true;
      for (const cost of recipe.material_costs) {
        const row = materialRow(cost.item_id);
        row.direct_required += cost.quantity;
        if (row.held < cost.quantity) materialsHeld = false;
      }
    }
    return {
      kind: pin.kind,
      recipe_id: pin.recipe_id,
      craftable: materialsHeld && moneyHeld >= moneyRequired,
      money_required: moneyRequired,
      money_held: moneyHeld
    };
  });

  for (const row of Object.values(materials)) {
    row.required = row.direct_required + row.choice_required;
    row.satisfied = row.held >= row.required;
  }
  const craftableDestinations = {
    workshop: pins.some((pin) => pin.kind === 'workshop' && pin.craftable),
    alchemy: pins.some((pin) => pin.kind === 'alchemy' && pin.craftable)
  };
  return {
    max_pins: CRAFT_PINS_MAX,
    pins,
    materials,
    craftable_destinations: craftableDestinations,
    any_craftable: craftableDestinations.workshop || craftableDestinations.alchemy
  };
}
