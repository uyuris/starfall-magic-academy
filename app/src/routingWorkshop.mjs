// Workshop: the routing "工房" destination (the 6th content destination).
//
// This is the feature owner for the workshop routing surface. Catalog registration
// (routingDestinations) and the dispatch mapping (routingDispatch → academy-workshop,
// a normal week-progressing destination) live in those shared modules; this module
// owns the arrival view and the craft-execution orchestration.
//
// The arrival view lists the full 96-recipe craft catalog in the same
// "material cost + held" grammar the alchemy arrival uses, plus a qualitative
// craftsmanship OUTLOOK derived only from the skill score S. The confirmed roll's
// quality is deliberately withheld: the actual craftsmanship is revealed only when the
// player crafts. Craft execution names the piece (preview → LLM naming → gate) and then, in
// one save section, completes the craft, takes its pin off and records the workshop content
// result. Any failure leaves materials unconsumed (the naming writes nothing and completeCraft
// is atomic); there is no automatic naming fallback.
//
// The arrival view also lists every reforgeable (tier 1..3) owned instance as a
// reforge target — including ones the hero wears or a companion borrows, tagged with
// who holds them — priced at the target-tier cost with the same S-derived outlook.
// The reforge roll's outcome (resulting quality / bonus_effects) is withheld the same
// way; only the recipe-fixed target base_effects are shown. Reforge execution is an
// LLM-free atomic step that keeps the instance's identity and equip state.

import { createStorageApi } from './storage.mjs';
import { completeCraft, completeReforge, listCraftRecipes, previewCraft, previewReforgeTargets } from './equipmentCraft.mjs';
import { PLAYER_EQUIP_TARGET, readAllEquipmentSlots } from './equipment.mjs';
import { isSelectableCharacterId, selectableCharacterChoice } from './characterCatalog.mjs';
import { resolveActiveHomunculusActor } from './buddyResolution.mjs';
import { generateCraftNaming, normalizeCraftInscription } from './llm/craftNaming.mjs';
import { loadDungeonMaterialDefinitions } from './dungeonMaterialCatalog.mjs';
import { ROUTING_CONTENT_RESULT_STATE_KEY, buildWorkshopContentResult } from './routingContentResult.mjs';
import { removeCraftPinIfPresent } from './craftPins.mjs';

export const WORKSHOP_DESTINATION_ID = 'workshop';

// Qualitative craftsmanship outlook, derived only from the skill score S (0..100). It
// is a coarse skill forecast, NOT the confirmed quality rank — the two intentionally
// use different vocabularies so the outlook never leaks the rolled quality. Ordered
// ascending by the minimum S that reaches the band.
const WORKSHOP_OUTLOOK_BANDS = Object.freeze([
  Object.freeze({ min: 0, label: 'おぼつかない' }),
  Object.freeze({ min: 25, label: 'まずまず' }),
  Object.freeze({ min: 50, label: '確かな手応え' }),
  Object.freeze({ min: 75, label: '練達の域' })
]);

export function workshopSkillOutlook(skillScore) {
  if (!Number.isInteger(skillScore) || skillScore < 0) {
    throw new Error(`workshop skill outlook requires a non-negative integer skill score: ${skillScore}`);
  }
  let band = 0;
  for (let index = 0; index < WORKSHOP_OUTLOOK_BANDS.length; index += 1) {
    if (skillScore >= WORKSHOP_OUTLOOK_BANDS[index].min) band = index;
  }
  return { band, label: WORKSHOP_OUTLOOK_BANDS[band].label };
}

function materialDisplayName(materialNameById, itemId) {
  const name = materialNameById.get(itemId);
  if (!name) throw new Error(`unknown workshop material item_id: ${itemId}`);
  return name;
}

// Maps a previewCraft result to an arrival-view recipe row. Base effects are
// recipe-fixed (known before crafting) and are exposed; the roll outputs
// (quality / bonus_effects / instance_id) are deliberately withheld so the arrival
// view never reveals the confirmed craftsmanship.
function toArrivalRecipe(preview, materialNameById) {
  return {
    recipe_id: preview.recipe_id,
    kind: preview.kind,
    ...(preview.kind === 'weapon' ? { weapon_type: preview.weapon_type } : {}),
    element: preview.element,
    tier: preview.tier,
    base_effects: { ...preview.base_effects },
    costs: arrivalCosts(preview.material_costs, preview.money_cost, preview.money_owned, materialNameById),
    affordable: preview.affordable,
    outlook: workshopSkillOutlook(preview.skill_score)
  };
}

function arrivalCosts(materialCosts, moneyCost, moneyOwned, materialNameById) {
  return {
    items: materialCosts.map((cost) => ({
      item_id: cost.item_id,
      display_name: materialDisplayName(materialNameById, cost.item_id),
      required: cost.quantity,
      held: cost.owned
    })),
    money: { required: moneyCost, held: moneyOwned }
  };
}

// Who currently holds each equipped instance: instance_id -> owner id ('player' or a
// companion id), from the whole-picture slot read (a shared instance is corrupt and throws).
function equippedOwnerByInstance(state) {
  const all = readAllEquipmentSlots(state);
  const owners = new Map();
  for (const instanceId of Object.values(all.player)) {
    if (instanceId !== null) owners.set(instanceId, PLAYER_EQUIP_TARGET);
  }
  for (const [companionId, slots] of Object.entries(all.companions)) {
    for (const instanceId of Object.values(slots)) {
      if (instanceId !== null) owners.set(instanceId, companionId);
    }
  }
  return owners;
}

// The display name of a companion equip owner: a selectable character's roster name or
// an active homunculus's name. A lent slot naming neither is corrupt state and throws.
async function companionOwnerName({ root, authoringRoot, storage, companionId }) {
  if (isSelectableCharacterId(companionId)) {
    return (await selectableCharacterChoice({ root, authoringRoot, characterId: companionId })).display_name;
  }
  return (await resolveActiveHomunculusActor({ storage, homunculusId: companionId })).display_name;
}

async function buildEquippedByResolver({ api, authoringRoot }) {
  const state = await api.readJson('game_data/runtime_state.json');
  const owners = equippedOwnerByInstance(state);
  const names = new Map();
  for (const owner of new Set(owners.values())) {
    if (owner === PLAYER_EQUIP_TARGET) continue;
    names.set(owner, await companionOwnerName({ root: api.paths.projectRoot, authoringRoot, storage: api, companionId: owner }));
  }
  return (instanceId) => {
    const owner = owners.get(instanceId);
    if (owner === undefined) return null;
    if (owner === PLAYER_EQUIP_TARGET) return { target: PLAYER_EQUIP_TARGET, label: '装備中' };
    return { target: owner, label: names.get(owner) };
  };
}

// Maps a reforge preview to an arrival-view reforge target. The source instance and the
// recipe-fixed target base_effects are exposed; the roll outcome (resulting quality /
// bonus_effects) is withheld so the arrival view never reveals the reforged craftsmanship.
function toArrivalReforgeTarget(preview, materialNameById, equippedBy) {
  const source = preview.source;
  return {
    instance_id: source.instance_id,
    name: source.name,
    flavor: source.flavor,
    kind: source.kind,
    ...(source.kind === 'weapon' ? { weapon_type: source.weapon_type } : {}),
    element: source.element,
    tier: source.tier,
    target_tier: preview.target_tier,
    quality: source.quality,
    base_effects: { ...source.base_effects },
    target_base_effects: { ...preview.reforged.base_effects },
    bonus_effects: { ...source.bonus_effects },
    costs: arrivalCosts(preview.material_costs, preview.money_cost, preview.money_owned, materialNameById),
    affordable: preview.affordable,
    outlook: workshopSkillOutlook(preview.skill_score),
    equipped_by: equippedBy(source.instance_id)
  };
}

// Builds the workshop arrival view: the full recipe catalog priced against the save's
// current inventory, with the S-derived outlook per recipe, plus every reforgeable owned
// instance as a reforge target. Reuses the deterministic previewCraft / previewReforgeTargets
// (rather than duplicating the skill-score formula) and drops the roll outputs.
// `authoringRoot` resolves a lending companion's roster name. Returns
// { week, recipes, reforge_targets }.
export async function buildWorkshopArrivalView({ root, storage, authoringRoot } = {}) {
  if (typeof authoringRoot !== 'string' || !authoringRoot) throw new Error('workshop arrival view requires an authoringRoot');
  const api = storage ?? createStorageApi({ root });
  const materials = await loadDungeonMaterialDefinitions({ root: api.paths.projectRoot });
  const materialNameById = new Map(materials.map((material) => [material.item_id, material.name]));
  const recipes = listCraftRecipes();
  let week = null;
  const rows = [];
  for (const recipe of recipes) {
    const preview = await previewCraft({ storage: api, recipe_id: recipe.recipe_id });
    week = preview.week;
    rows.push(toArrivalRecipe(preview, materialNameById));
  }
  const equippedBy = await buildEquippedByResolver({ api, authoringRoot });
  const reforgeTargets = (await previewReforgeTargets({ storage: api }))
    .map((preview) => toArrivalReforgeTarget(preview, materialNameById, equippedBy));
  return { week, recipes: rows, reforge_targets: reforgeTargets };
}

// Records the workshop content result on the save, destructively replacing any earlier one this visit. The screen is left
// unchanged: the player stays in the workshop, so several crafts in one visit each replace the result.
async function recordWorkshopContentResult({ storage, contentResult }) {
  const state = await storage.readJson('game_data/runtime_state.json');
  const nextState = { ...state, [ROUTING_CONTENT_RESULT_STATE_KEY]: contentResult };
  await storage.writeJson('game_data/runtime_state.json', nextState);
  return nextState;
}

// Executes one craft on `save` (the save the request was accepted on, captureSave): names it, then completes it, takes
// its pin off and records its content result in one save section. `now` is validated up front so a missing timestamp
// fails fast before the model is called. Returns { result, state }: completeCraft's result (recipe_id, week, quality,
// instance, consumed_costs, inventory) plus content_result, and the state as recorded.
export async function executeWorkshopCraft({ save, recipe_id, inscription, config, fetchImpl, now } = {}) {
  if (typeof now !== 'string' || !now) throw new Error('workshop craft requires a recorded_at timestamp');
  const { storage } = save;
  const { name, flavor } = await generateCraftNaming({ storage, recipe_id, inscription, config, fetchImpl });
  return await save.commit(async () => {
    const crafted = await completeCraft({ storage, recipe_id, name, flavor });
    await removeCraftPinIfPresent({ storage, kind: 'workshop', recipeId: crafted.recipe_id });
    const contentResult = buildWorkshopContentResult({
      week: crafted.week,
      now,
      recipeId: crafted.recipe_id,
      instance: crafted.instance
    });
    const state = await recordWorkshopContentResult({ storage, contentResult });
    return { result: { ...crafted, content_result: contentResult }, state };
  });
}

// Executes one reforge on `save`: validates `now` before anything is spent, then runs the atomic completeReforge and
// records the content result for the reforged instance (under the target-tier recipe id of the same
// kind/weapon_type/element) in one save section. Returns { result, state }: completeReforge's result (instance_id,
// target_recipe_id, week, previous, instance, quality_improved, consumed_costs, inventory) plus content_result, and the
// state as recorded.
export async function executeWorkshopReforge({ save, instance_id, now } = {}) {
  if (typeof now !== 'string' || !now) throw new Error('workshop reforge requires a recorded_at timestamp');
  const { storage } = save;
  return await save.commit(async () => {
    const reforged = await completeReforge({ storage, instance_id });
    const contentResult = buildWorkshopContentResult({
      week: reforged.week,
      now,
      recipeId: reforged.target_recipe_id,
      instance: reforged.instance
    });
    const state = await recordWorkshopContentResult({ storage, contentResult });
    return { result: { ...reforged, content_result: contentResult }, state };
  });
}
