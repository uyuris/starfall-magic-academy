// 今週の掘り出し物 (weekly shop bargain): one item a week on a corner of the shop shelf, chosen from
// the save's seed identity and the academy week, bought at most once that week.
//
// This module owns the candidate pool, the progression bands, and the deterministic pick. It reads
// nothing and writes nothing: economy.mjs loads the authored catalogs, hands them to
// resolveWeeklyBargainPool, and persists the purchase.
//
// The pool is a closed list of item ids per band, each resolved against its authored catalog
// (dungeon_materials.json / alchemy_recipes.json / gathering_points.json / shop_catalog.json). An id
// the catalog does not carry, or a price that is not a positive integer above the item's sell price
// (and, for an item the shelf also sells, below its shelf price), is fail-fast. Auction-only one-off
// equipment and grown star-cradle creatures are not inventory items of these catalogs, so the pool
// cannot name them.

import path from 'node:path';

import { createRng, deriveSeed } from './dungeon/dungeonRng.mjs';
import { MATERIAL_ELEMENTS, materialItemId } from './dungeonMaterialCatalog.mjs';

// Candidate groups, in the fixed order the pick draws from. The group is drawn first, then the item
// within it, so a large group (eleven shelf elixirs) does not crowd out the small ones.
export const WEEKLY_BARGAIN_CATEGORIES = Object.freeze(['material', 'alchemy', 'star_cradle', 'elixir']);

const STAR_CRADLE_CANDIDATES = Object.freeze([
  { item_id: 'star_cradle_yuragi_bulb', buy_price: 200 },
  { item_id: 'star_cradle_madara_egg', buy_price: 240 },
  { item_id: 'star_cradle_warm_egg', buy_price: 480 }
]);

function materialCandidates(tier, buyPrice) {
  return MATERIAL_ELEMENTS.map((element) => ({ item_id: materialItemId(element, tier), buy_price: buyPrice }));
}

function priced(itemIds, buyPrice) {
  return itemIds.map((itemId) => ({ item_id: itemId, buy_price: buyPrice }));
}

function elementIds(pattern) {
  return MATERIAL_ELEMENTS.map((element) => pattern.replace('<element>', element));
}

// Progression bands over elapsed_weeks. Each band's material tier is fixed (T2 / T3 / T4), so an
// early week can never offer a T3/T4 material. last_week null is open-ended.
export const WEEKLY_BARGAIN_BANDS = Object.freeze([
  Object.freeze({
    band: 'early',
    first_week: 0,
    last_week: 14,
    material: materialCandidates(2, 240),
    alchemy: [
      ...priced([
        'alchemy_stardust_konpeito',
        'alchemy_moonlight_yakigashi',
        'alchemy_sunny_tea_leaves',
        'alchemy_clearwater_candy',
        'alchemy_fragrant_potted_flower',
        'alchemy_breeze_ribbon'
      ], 360),
      ...priced(['alchemy_healing_elixir', 'alchemy_mana_elixir'], 300)
    ],
    star_cradle: STAR_CRADLE_CANDIDATES,
    elixir_buy_price: 1800
  }),
  Object.freeze({
    band: 'middle',
    first_week: 15,
    last_week: 32,
    material: materialCandidates(3, 720),
    alchemy: [
      ...priced([
        'alchemy_lamplight_perfume_oil',
        'alchemy_nightdew_perfume',
        'alchemy_starchart_bookmark',
        'alchemy_earth_ward_brooch'
      ], 600),
      ...priced(elementIds('alchemy_<element>_resonance_tonic'), 2400),
      ...priced(elementIds('alchemy_<element>_throwing_bomb'), 360),
      ...priced(['alchemy_healing_elixir', 'alchemy_mana_elixir'], 300)
    ],
    star_cradle: STAR_CRADLE_CANDIDATES,
    elixir_buy_price: 1650
  }),
  Object.freeze({
    band: 'late',
    first_week: 33,
    last_week: null,
    material: materialCandidates(4, 2400),
    alchemy: [
      ...priced(['alchemy_meteor_earrings', 'alchemy_sixcolor_kaleidoscope'], 1200),
      ...priced([
        'alchemy_might_elixir_kai',
        'alchemy_gale_elixir_kai',
        'alchemy_wisdom_elixir_kai',
        'alchemy_magic_elixir_kai',
        'alchemy_grace_elixir_kai'
      ], 3600),
      ...priced(elementIds('alchemy_<element>_great_blast'), 900),
      ...priced(['alchemy_full_healing_elixir', 'alchemy_full_moon_elixir', 'alchemy_revival_droplet'], 900)
    ],
    star_cradle: STAR_CRADLE_CANDIDATES,
    elixir_buy_price: 1550
  })
]);

const BARGAIN_SEED_BASE = 0x0ba7_6a1e;

function assertElapsedWeeks(elapsedWeeks) {
  if (!Number.isInteger(elapsedWeeks) || elapsedWeeks < 0) {
    throw new Error(`weekly shop bargain requires elapsed_weeks to be a non-negative integer: ${elapsedWeeks}`);
  }
  return elapsedWeeks;
}

// The band an academy week falls in.
export function weeklyBargainBand(elapsedWeeks) {
  const week = assertElapsedWeeks(elapsedWeeks);
  const band = WEEKLY_BARGAIN_BANDS.find((candidate) => week >= candidate.first_week && (candidate.last_week === null || week <= candidate.last_week));
  if (!band) throw new Error(`weekly shop bargain has no band for elapsed_weeks: ${week}`);
  return band;
}

// The save slot's stable identifier: the directory holding the active save's game_data (the slot id
// in routing play). The same identity equipmentCraft seeds its rolls with.
export function slotSeedIdentity(storage) {
  const mutableRoot = storage?.paths?.mutableRoot;
  if (typeof mutableRoot !== 'string' || !mutableRoot) throw new Error('weekly shop bargain requires storage.paths.mutableRoot');
  return path.basename(path.dirname(mutableRoot));
}

function stringSeed(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) || 1;
}

function definitionMap(definitions, label) {
  if (!Array.isArray(definitions)) throw new Error(`weekly shop bargain requires ${label} definitions as an array`);
  return new Map(definitions.map((definition) => [definition.item_id, definition]));
}

function requireDefinition(byId, itemId, label) {
  const definition = byId.get(itemId);
  if (!definition) throw new Error(`weekly_bargain_unknown_${label}_item: ${itemId}`);
  return definition;
}

function resolveCandidate({ category, itemId, buyPrice, definition, originalBuyPrice }) {
  if (!Number.isInteger(buyPrice) || buyPrice <= 0) throw new Error(`weekly_bargain_buy_price_must_be_positive_integer: ${itemId}`);
  const sellPrice = definition.sell_price;
  if (!Number.isInteger(sellPrice) || sellPrice < 0) throw new Error(`weekly_bargain_sell_price_must_be_non_negative_integer: ${itemId}`);
  if (buyPrice <= sellPrice) throw new Error(`weekly_bargain_buy_price_must_exceed_sell_price: ${itemId}`);
  if (originalBuyPrice !== null && buyPrice >= originalBuyPrice) {
    throw new Error(`weekly_bargain_buy_price_must_be_below_shelf_price: ${itemId}`);
  }
  return {
    item_id: itemId,
    name: definition.name,
    description: definition.description,
    icon: definition.icon ?? null,
    buy_price: buyPrice,
    original_buy_price: originalBuyPrice,
    sell_price: sellPrice,
    category,
    ...(definition.stat_effect ? { stat_effect: structuredClone(definition.stat_effect) } : {}),
    ...(definition.element ? { element: definition.element } : {}),
    ...(Number.isInteger(definition.tier) ? { tier: definition.tier } : {})
  };
}

// Resolves every band's candidates against the authored catalogs. The whole pool is checked on each
// call, so a broken entry fails the shop at once rather than in the one week that would draw it.
//   shopItems          — shop_catalog.json fixed shelf items (elixirs carry stat_effect; seeds carry the shelf price)
//   dungeonMaterials   — dungeon_materials.json entries
//   alchemyItems       — alchemy_recipes.json items as economy decorates them (category kept)
//   gatheringMaterials — gathering_points.json materials (the star cradle seed/egg display + icon)
// Returns [{ band, first_week, last_week, groups: { material, alchemy, star_cradle, elixir } }].
export function resolveWeeklyBargainPool({ shopItems, dungeonMaterials, alchemyItems, gatheringMaterials }) {
  const shopById = definitionMap(shopItems, 'shop');
  const materialById = definitionMap(dungeonMaterials, 'dungeon material');
  const alchemyById = definitionMap(alchemyItems, 'alchemy');
  const gatheringById = definitionMap(gatheringMaterials, 'gathering material');
  const elixirs = shopItems.filter((item) => item.stat_effect);
  if (elixirs.length === 0) throw new Error('weekly_bargain_requires_shelf_elixirs');

  return WEEKLY_BARGAIN_BANDS.map((band) => {
    const groups = {
      material: band.material.map(({ item_id: itemId, buy_price: buyPrice }) => resolveCandidate({
        category: 'material', itemId, buyPrice, definition: requireDefinition(materialById, itemId, 'material'), originalBuyPrice: null
      })),
      alchemy: band.alchemy.map(({ item_id: itemId, buy_price: buyPrice }) => {
        const definition = requireDefinition(alchemyById, itemId, 'alchemy');
        if (definition.category === 'product') throw new Error(`weekly_bargain_alchemy_product_not_allowed: ${itemId}`);
        return resolveCandidate({ category: 'alchemy', itemId, buyPrice, definition, originalBuyPrice: null });
      }),
      star_cradle: band.star_cradle.map(({ item_id: itemId, buy_price: buyPrice }) => resolveCandidate({
        category: 'star_cradle',
        itemId,
        buyPrice,
        definition: requireDefinition(gatheringById, itemId, 'star_cradle'),
        originalBuyPrice: shopById.get(itemId)?.buy_price ?? null
      })),
      elixir: elixirs.map((item) => resolveCandidate({
        category: 'elixir', itemId: item.item_id, buyPrice: band.elixir_buy_price, definition: item, originalBuyPrice: item.buy_price
      }))
    };
    return { band: band.band, first_week: band.first_week, last_week: band.last_week, groups };
  });
}

// The week's bargain for one save: pure over (slotIdentity, elapsedWeeks) and the resolved pool — no
// Math.random, no clock. Draws the group, then the item within it.
export function selectWeeklyBargain({ pool, slotIdentity, elapsedWeeks }) {
  if (typeof slotIdentity !== 'string' || !slotIdentity) throw new Error('weekly shop bargain requires a slotIdentity string');
  const week = assertElapsedWeeks(elapsedWeeks);
  const bandName = weeklyBargainBand(week).band;
  const band = pool.find((candidate) => candidate.band === bandName);
  if (!band) throw new Error(`weekly shop bargain pool has no band: ${bandName}`);
  const rng = createRng(deriveSeed(stringSeed(`${BARGAIN_SEED_BASE}|${slotIdentity}`), week));
  const category = rng.pick(WEEKLY_BARGAIN_CATEGORIES);
  return structuredClone(rng.pick(band.groups[category]));
}
