import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi } from './storage.mjs';
import { loadStageFlags } from './stageFlags.mjs';
import { loadWorldSettings, updatePlayerParameters } from './worldSettings.mjs';
import { loadAlchemyDefinitions } from './alchemyDefinitions.mjs';
import { MATERIAL_ELEMENTS, MATERIAL_TIERS, loadDungeonMaterialDefinitions, materialItemId } from './dungeonMaterialCatalog.mjs';
import {
  WEEKLY_GATHERING_MATERIAL_TIER,
  WEEKLY_GATHERING_SLOT_COUNT,
  WEEKLY_SHOP_SLOT_TIERS,
  weeklyGatheringMaterialIds,
  weeklyShopMaterialIds
} from './weeklyMaterialRotation.mjs';
import { loadAuctionInventoryItems } from './routingAuction.mjs';
import { loadSelfBoostDefinitions } from './auctionEffectItems.mjs';
import { readPlaySeed } from './playSeed.mjs';
import { resolveWeeklyBargainPool, selectWeeklyBargain } from './weeklyShopBargain.mjs';

const inventoryPath = 'game_data/player_inventory.json';
const catalogPath = 'game_data/shop_catalog.json';
const gatheringDefinitionsPath = 'game_data/gathering_points.json';
const gatheringStockPath = 'game_data/gathering_stock.json';
const runtimeStatePath = 'game_data/runtime_state.json';
const weeklyBargainPurchasedWeekKey = 'shop_weekly_bargain_purchased_week';
const keepsakeItemsFilename = 'keepsake_items.json';
const keepsakeItemKeys = ['item_id', 'name', 'description', 'icon', 'unsellable'];

const dungeonMaterialItemIds = new Set(
  MATERIAL_ELEMENTS.flatMap((element) => MATERIAL_TIERS.map((tier) => materialItemId(element, tier)))
);

const fallbackInventory = {
  money: 150,
  items: [],
  applied_money_delta_conversation_ids: []
};

const specialRewardItems = [
  {
    item_id: 'fairy_doll',
    name: '妖精さんの人形',
    description: '禁書庫の静かなティータイムのあと、鞄に紛れていた小さな妖精の人形。淡い茶葉の香りがする。',
    buy_price: 0,
    sell_price: 0,
    unsellable: true
  },
  {
    item_id: 'necromancy_book',
    name: '死霊術の本',
    description: '禁書庫で見つけた、死霊術について記された古い本。表紙は冷たく、開くと乾いた紙と封蝋の匂いがする。',
    buy_price: 0,
    sell_price: 0
  },
  {
    item_id: 'margin_starmap_bookmark',
    name: '余白星図の栞',
    description: '禁書庫の白紙本から抜け落ちた薄い栞。何も書かれていないはずの余白に、見るたび違う小さな星座が瞬いている。',
    buy_price: 0,
    sell_price: 0
  }
];

function storageApiFor(rootOrStorage) {
  if (rootOrStorage && typeof rootOrStorage.readJson === 'function' && typeof rootOrStorage.writeJson === 'function') {
    return rootOrStorage;
  }
  return createStorageApi({ root: rootOrStorage });
}

async function readJsonIfExists(rootOrStorage, relativePath, fallback) {
  const storage = storageApiFor(rootOrStorage);
  const value = await storage.readJsonIfExists(relativePath);
  return value == null ? structuredClone(fallback) : value;
}

async function readJson(rootOrStorage, relativePath) {
  const storage = storageApiFor(rootOrStorage);
  return await storage.readJson(relativePath);
}

async function writeJson(rootOrStorage, relativePath, value) {
  const storage = storageApiFor(rootOrStorage);
  await storage.writeJson(relativePath, value);
}

function normalizeQuantity(quantity) {
  const value = Number(quantity ?? 1);
  if (!Number.isInteger(value) || value <= 0) throw new Error('quantity_must_be_positive_integer');
  return value;
}

function normalizeInventory(inventory) {
  const appliedMoneyDeltaConversationIds = Array.isArray(inventory?.applied_money_delta_conversation_ids)
    ? [...new Set(inventory.applied_money_delta_conversation_ids
      .map((conversationId) => String(conversationId ?? '').trim())
      .filter(Boolean))].sort()
    : [];
  return {
    money: Math.max(0, Math.floor(Number(inventory?.money ?? 0))),
    items: (inventory?.items ?? [])
      .map((item) => ({ item_id: item.item_id, quantity: Math.max(0, Math.floor(Number(item.quantity ?? 0))) }))
      .filter((item) => item.item_id && item.quantity > 0),
    applied_money_delta_conversation_ids: appliedMoneyDeltaConversationIds
  };
}

function findCatalogItem(catalog, itemId) {
  const item = (catalog.items ?? []).find((candidate) => candidate.item_id === itemId);
  if (!item) throw new Error('unknown_shop_item');
  return item;
}

// Lookups over this list take the first definition with a matching item_id, so when an item is defined in
// more than one source (the star cradle seeds/eggs are in both the shop catalog and the gathering
// definitions), only the earliest one reaches the decorated inventory and the sell path; the later
// definitions' fields are not used for that item. The shop catalog comes first because it is the definition
// the player sees on the shop shelf and the one buyShopItem prices from, so an owned item keeps the shop's
// name, description, icon, and sell price.
function sellableItemDefinitions(catalog, stageRewardItems = []) {
  return [...(catalog.items ?? []), ...specialRewardItems, ...stageRewardItems];
}

function findSellableItem(catalog, stageRewardItems, itemId) {
  const item = sellableItemDefinitions(catalog, stageRewardItems).find((candidate) => candidate.item_id === itemId);
  if (!item) throw new Error('unknown_inventory_item');
  if (item.unsellable === true) throw new Error('unsellable_item');
  return item;
}

function itemQuantity(inventory, itemId) {
  return inventory.items.find((item) => item.item_id === itemId)?.quantity ?? 0;
}

function setItemQuantity(inventory, itemId, quantity) {
  const nextItems = inventory.items.filter((item) => item.item_id !== itemId);
  if (quantity > 0) nextItems.push({ item_id: itemId, quantity });
  nextItems.sort((a, b) => a.item_id.localeCompare(b.item_id));
  return { ...inventory, items: nextItems };
}

function stageRewardCatalogItems(definitions) {
  return (definitions.flags ?? [])
    .map((flag) => flag.reward_on_inventory_open)
    .filter((reward) => reward?.item_id)
    .map((reward) => ({
      item_id: reward.item_id,
      name: reward.name ?? reward.item_id,
      description: reward.description ?? '',
      buy_price: 0,
      sell_price: Math.max(0, Math.floor(Number(reward.sell_price ?? 0)))
    }));
}

// Every crafted alchemy item participates in the economy's display/sell/known-item set. Only products
// carry a positive sell price; gifts, ally/self boosts, and dungeon consumables sell for 0 (they are
// functional items, not 換金品), matching the existing sell_price-0 reward-item pattern.
async function loadAlchemyItems({ root }) {
  const definitions = await loadAlchemyDefinitions({ root });
  return definitions.items.map((item) => ({
    item_id: item.item_id,
    name: item.name,
    description: item.description,
    category: item.category,
    buy_price: 0,
    sell_price: item.category === 'product' ? item.sell_price : 0
  }));
}

function requiredString(value, fieldName) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${fieldName}_required`);
  return normalized;
}

function positiveInteger(value, fieldName) {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized <= 0) throw new Error(`${fieldName}_must_be_positive_integer`);
  return normalized;
}

function nonNegativeInteger(value, fieldName) {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < 0) throw new Error(`${fieldName}_must_be_non_negative_integer`);
  return normalized;
}

function normalizeGatheringPointMaterial(material) {
  const hasItemId = Object.prototype.hasOwnProperty.call(material, 'item_id');
  const hasWeeklySlot = Object.prototype.hasOwnProperty.call(material, 'weekly_material_slot');
  if (hasItemId === hasWeeklySlot) {
    throw new Error('gathering_material_requires_exactly_one_of_item_id_or_weekly_material_slot');
  }
  const quantity = positiveInteger(material.quantity ?? 1, 'gathering_material_quantity');
  if (hasItemId) return { item_id: requiredString(material.item_id, 'gathering_material_item_id'), quantity };
  const slot = material.weekly_material_slot;
  if (!Number.isInteger(slot) || slot < 0 || slot >= WEEKLY_GATHERING_SLOT_COUNT) {
    throw new Error(`gathering_weekly_material_slot_out_of_range: ${slot}`);
  }
  return { weekly_material_slot: slot, quantity };
}

// Validates gathering_points.json against the dungeon material catalog. A point supplies either a fixed
// gathering material (item_id listed in this file's materials) or the week's T1 magic material of one
// rotation slot (weekly_material_slot, resolved from dungeon_materials.json at load time). Each weekly
// slot is used by at most one point.
function normalizeGatheringDefinitions(rawDefinitions, dungeonMaterials) {
  const materials = (rawDefinitions.materials ?? []).map((material) => ({
    item_id: requiredString(material.item_id, 'material_item_id'),
    name: requiredString(material.name ?? material.item_id, 'material_name'),
    description: String(material.description ?? ''),
    buy_price: nonNegativeInteger(material.buy_price ?? 0, 'material_buy_price'),
    sell_price: nonNegativeInteger(material.sell_price ?? 0, 'material_sell_price'),
    icon: requiredString(material.icon, 'material_icon')
  }));
  const materialIds = new Set();
  for (const material of materials) {
    if (dungeonMaterialItemIds.has(material.item_id)) throw new Error(`gathering_material_shadows_dungeon_material: ${material.item_id}`);
    if (materialIds.has(material.item_id)) throw new Error(`duplicate_material_item_id: ${material.item_id}`);
    materialIds.add(material.item_id);
  }

  const points = (rawDefinitions.points ?? []).map((point) => {
    const material = normalizeGatheringPointMaterial(point.material ?? {});
    if (material.item_id && !materialIds.has(material.item_id)) throw new Error(`unknown_gathering_material: ${material.item_id}`);
    return {
      point_id: requiredString(point.point_id, 'gathering_point_id'),
      location_id: requiredString(point.location_id, 'gathering_location_id'),
      display_name: requiredString(point.display_name ?? point.point_id, 'gathering_display_name'),
      description: String(point.description ?? ''),
      image: requiredString(point.image, 'gathering_image'),
      stock_max: positiveInteger(point.stock_max, 'gathering_stock_max'),
      material
    };
  });
  const pointIds = new Set();
  const weeklySlots = new Set();
  for (const point of points) {
    if (pointIds.has(point.point_id)) throw new Error(`duplicate_gathering_point_id: ${point.point_id}`);
    pointIds.add(point.point_id);
    if (point.material.weekly_material_slot === undefined) continue;
    if (weeklySlots.has(point.material.weekly_material_slot)) {
      throw new Error(`duplicate_gathering_weekly_material_slot: ${point.material.weekly_material_slot}`);
    }
    weeklySlots.add(point.material.weekly_material_slot);
  }
  return {
    materials,
    points,
    dungeonMaterialById: new Map(dungeonMaterials.map((material) => [material.item_id, material]))
  };
}

// Resolves every point's material for the given week: a weekly slot becomes that week's
// material_<element>_t1, carried with its dungeon_materials.json definition. The returned material
// lookup covers exactly the materials the week's points supply.
function resolveGatheringWeek(definitions, { playSeed, elapsedWeeks }) {
  const weeklyIds = definitions.points.some((point) => point.material.weekly_material_slot !== undefined)
    ? weeklyGatheringMaterialIds({ playSeed, elapsedWeeks })
    : [];
  const fixedMaterialById = new Map(definitions.materials.map((material) => [material.item_id, material]));
  const materialById = new Map();
  const points = definitions.points.map((point) => {
    const itemId = point.material.item_id ?? weeklyIds[point.material.weekly_material_slot];
    const material = fixedMaterialById.get(itemId) ?? definitions.dungeonMaterialById.get(itemId);
    if (!material) throw new Error(`unknown_gathering_material: ${itemId}`);
    materialById.set(itemId, material);
    return { ...point, material: { item_id: itemId, quantity: point.material.quantity } };
  });
  return { points, materialById };
}

function fullGatheringStock(definitions) {
  return {
    version: 1,
    stocks: Object.fromEntries(definitions.points.map((point) => [point.point_id, point.stock_max]))
  };
}

function normalizeGatheringStock(rawStock, definitions) {
  if (rawStock == null) return fullGatheringStock(definitions);
  if (rawStock.version !== 1) throw new Error('invalid_gathering_stock_version');
  if (!rawStock.stocks || Array.isArray(rawStock.stocks) || typeof rawStock.stocks !== 'object') {
    throw new Error('invalid_gathering_stock_shape');
  }
  const expectedPointIds = new Set(definitions.points.map((point) => point.point_id));
  const stockPointIds = Object.keys(rawStock.stocks);
  const unknownPointId = stockPointIds.find((pointId) => !expectedPointIds.has(pointId));
  if (unknownPointId) throw new Error(`unknown_gathering_stock_point: ${unknownPointId}`);

  const stocks = {};
  for (const point of definitions.points) {
    if (!Object.prototype.hasOwnProperty.call(rawStock.stocks, point.point_id)) {
      throw new Error(`missing_gathering_stock_point: ${point.point_id}`);
    }
    const remaining = nonNegativeInteger(rawStock.stocks[point.point_id], 'gathering_stock_remaining');
    if (remaining > point.stock_max) throw new Error(`gathering_stock_exceeds_max: ${point.point_id}`);
    stocks[point.point_id] = remaining;
  }
  return { version: 1, stocks };
}

function decorateGatheringPoint(point, stock, materialById) {
  const material = materialById.get(point.material.item_id);
  if (!material) throw new Error(`unknown_gathering_material: ${point.material.item_id}`);
  return {
    point_id: point.point_id,
    location_id: point.location_id,
    display_name: point.display_name,
    description: point.description,
    image: point.image,
    material: {
      ...material,
      quantity: point.material.quantity
    },
    stock: {
      remaining: stock.stocks[point.point_id],
      max: point.stock_max
    }
  };
}

function decorateGathering(week, stock) {
  return {
    points: week.points.map((point) => decorateGatheringPoint(point, stock, week.materialById))
  };
}

function decorateInventory(inventory, catalog, stageRewardItems = []) {
  const itemDefinitions = sellableItemDefinitions(catalog, stageRewardItems);
  return {
    money: inventory.money,
    items: inventory.items.map((owned) => {
      const catalogItem = itemDefinitions.find((item) => item.item_id === owned.item_id);
      return {
        item_id: owned.item_id,
        name: catalogItem?.name ?? owned.item_id,
        description: catalogItem?.description ?? '',
        quantity: owned.quantity,
        sell_price: catalogItem?.sell_price ?? 0,
        ...(catalogItem?.icon ? { icon: catalogItem.icon } : {}),
        ...(catalogItem?.stat_effect ? { stat_effect: catalogItem.stat_effect } : {}),
        // unsellable is present only on keepsake definitions and the fairy doll; the shop's sell path rejects these.
        ...(catalogItem?.unsellable === true ? { unsellable: true } : {}),
        // element/tier are present only on dungeon material definitions; their absence
        // is the honest "this item is not a dungeon material", not a masked default.
        ...(catalogItem?.element ? { element: catalogItem.element } : {}),
        ...(Number.isInteger(catalogItem?.tier) ? { tier: catalogItem.tier } : {})
      };
    })
  };
}

function normalizeRewardGrant(reward) {
  if (!reward?.item_id) return null;
  return {
    item_id: reward.item_id,
    quantity: Math.max(1, Math.floor(Number(reward.quantity ?? 1)))
  };
}

function normalizeTransactionItems(items, label) {
  if (!Array.isArray(items)) throw new Error(`${label}_must_be_array`);
  return items.map((item, index) => ({
    item_id: requiredString(item?.item_id, `${label}_${index}_item_id`),
    quantity: positiveInteger(item?.quantity, `${label}_${index}_quantity`)
  }));
}

function combineItemQuantities(items) {
  const byId = new Map();
  for (const item of items) byId.set(item.item_id, (byId.get(item.item_id) ?? 0) + item.quantity);
  return [...byId.entries()]
    .map(([item_id, quantity]) => ({ item_id, quantity }))
    .sort((a, b) => a.item_id.localeCompare(b.item_id));
}

function assertKnownInventoryItems(itemDefinitions, items) {
  const known = new Set(itemDefinitions.map((item) => item.item_id));
  for (const item of items) {
    if (!known.has(item.item_id)) throw new Error(`unknown_inventory_item: ${item.item_id}`);
  }
}

function applyRewardGrants(inventory, rewards) {
  let nextInventory = inventory;
  for (const reward of rewards) {
    nextInventory = setItemQuantity(nextInventory, reward.item_id, itemQuantity(nextInventory, reward.item_id) + reward.quantity);
  }
  return nextInventory;
}

// What the week's draws are made from: the save's play seed and its academy week.
function weekDrawInputs(state) {
  return { playSeed: readPlaySeed(state), elapsedWeeks: state.elapsed_weeks };
}

async function loadWeekDrawInputs(root) {
  return weekDrawInputs(await readJson(root, runtimeStatePath));
}

// The week the save last bought its weekly bargain: absent / null means never; otherwise a non-negative
// integer no later than the current week (weeks only advance, so a later week is a corrupt save).
function weeklyBargainPurchasedWeek(state, elapsedWeeks) {
  const value = state[weeklyBargainPurchasedWeekKey];
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > elapsedWeeks) {
    throw new Error(`invalid_${weeklyBargainPurchasedWeekKey}: ${value}`);
  }
  return value;
}

function normalizeWeeklyMaterialSlots(rawSlots) {
  if (!Array.isArray(rawSlots) || rawSlots.length !== WEEKLY_SHOP_SLOT_TIERS.length) {
    throw new Error(`shop_weekly_material_slots_must_be_array_of_${WEEKLY_SHOP_SLOT_TIERS.length}`);
  }
  return rawSlots.map((slot, index) => {
    if (slot?.tier !== WEEKLY_SHOP_SLOT_TIERS[index]) {
      throw new Error(`shop_weekly_material_slot_${index}_tier_must_be_${WEEKLY_SHOP_SLOT_TIERS[index]}`);
    }
    return { tier: slot.tier, buy_price: positiveInteger(slot.buy_price, `shop_weekly_material_slot_${index}_buy_price`) };
  });
}

// The authored shop shelf from shop_catalog.json: the fixed items only. A missing file is fail-fast.
// Dungeon materials are never authored here — the weekly material slots borrow dungeon_materials.json
// entries, so an items[] entry carrying a material_* id is rejected rather than allowed to shadow the
// catalog's sell_price / icon / element / tier.
async function loadShopDefinitions({ root }) {
  const catalog = await readJson(root, catalogPath);
  return {
    shop_name: catalog.shop_name ?? '学園購買部',
    items: (catalog.items ?? []).map((item) => {
      if (dungeonMaterialItemIds.has(item.item_id)) throw new Error(`shop_item_shadows_dungeon_material: ${item.item_id}`);
      return {
        item_id: item.item_id,
        name: item.name ?? item.item_id,
        description: item.description ?? '',
        buy_price: Math.max(0, Math.floor(Number(item.buy_price ?? 0))),
        sell_price: Math.max(0, Math.floor(Number(item.sell_price ?? 0))),
        ...(item.icon !== undefined ? { icon: requiredString(item.icon, 'shop_item_icon') } : {}),
        ...(item.stat_effect ? {
          stat_effect: {
            group: item.stat_effect.group,
            key: item.stat_effect.key,
            amount: Math.max(1, Math.floor(Number(item.stat_effect.amount ?? 1)))
          }
        } : {})
      };
    }).filter((item) => item.item_id),
    weekly_material_slots: catalog.weekly_material_slots
  };
}

// The week's shelf: the fixed items followed by one dungeon material per weekly slot, carried with its
// dungeon_materials.json name / description / sell_price / icon / element / tier and the slot's buy
// price. A buy price at or under the material's sell price would be a resale profit and is fail-fast.
function weeklyShelf({ definitions, dungeonMaterials, playSeed, elapsedWeeks }) {
  const slots = normalizeWeeklyMaterialSlots(definitions.weekly_material_slots);
  const materialById = new Map(dungeonMaterials.map((material) => [material.item_id, material]));
  const weeklyItems = weeklyShopMaterialIds({ playSeed, elapsedWeeks }).map((itemId, index) => {
    const material = materialById.get(itemId);
    if (!material) throw new Error(`unknown_weekly_shop_material: ${itemId}`);
    if (slots[index].buy_price <= material.sell_price) {
      throw new Error(`shop_weekly_material_slot_${index}_buy_price_must_exceed_sell_price`);
    }
    return { ...material, buy_price: slots[index].buy_price };
  });
  return {
    shop_name: definitions.shop_name,
    items: [...definitions.items, ...weeklyItems]
  };
}

async function loadShopShelf({ root }) {
  const [definitions, dungeonMaterials, weekDraw] = await Promise.all([
    loadShopDefinitions({ root }),
    loadDungeonMaterialDefinitions({ root }),
    loadWeekDrawInputs(root)
  ]);
  return weeklyShelf({ definitions, dungeonMaterials, ...weekDraw });
}

// The week's 今週の掘り出し物 for this save, resolved against the authored catalogs, plus the runtime
// state it was read from. sold_out is true once the save bought it this week; a new week draws a new
// item that is not sold out.
async function loadWeeklyBargain({ root, definitions, dungeonMaterials, state }) {
  const [alchemyItems, rawGatheringDefinitions] = await Promise.all([
    loadAlchemyItems({ root }),
    readJson(root, gatheringDefinitionsPath)
  ]);
  const { playSeed, elapsedWeeks } = weekDrawInputs(state);
  const purchasedWeek = weeklyBargainPurchasedWeek(state, elapsedWeeks);
  const pool = resolveWeeklyBargainPool({
    shopItems: definitions.items,
    dungeonMaterials,
    alchemyItems,
    gatheringMaterials: normalizeGatheringDefinitions(rawGatheringDefinitions, dungeonMaterials).materials
  });
  const bargain = selectWeeklyBargain({ pool, playSeed, elapsedWeeks });
  return { ...bargain, sold_out: purchasedWeek === elapsedWeeks, week: elapsedWeeks };
}

// The week's shop: the shelf (items) and the save's weekly bargain (weekly_bargain).
export async function loadShopCatalog({ root }) {
  const [definitions, dungeonMaterials, state] = await Promise.all([
    loadShopDefinitions({ root }),
    loadDungeonMaterialDefinitions({ root }),
    readJson(root, runtimeStatePath)
  ]);
  const shelf = weeklyShelf({ definitions, dungeonMaterials, ...weekDrawInputs(state) });
  const weeklyBargain = await loadWeeklyBargain({ root, definitions, dungeonMaterials, state });
  return { ...shelf, weekly_bargain: weeklyBargain };
}

async function loadGatheringDefinitionsWith({ root, dungeonMaterials }) {
  return normalizeGatheringDefinitions(await readJson(root, gatheringDefinitionsPath), dungeonMaterials);
}

export async function loadGatheringDefinitions({ root }) {
  return loadGatheringDefinitionsWith({ root, dungeonMaterials: await loadDungeonMaterialDefinitions({ root }) });
}

// The magic materials one academy week of the save (its playSeed) offers, for a reader that stands outside that
// week's map: the gathering points a rotation slot supplies (each with its material), the materials of the gathering tier no point supplies
// that week, and the shop's weekly material slots with their buy prices. fixed_shop_items is the week-independent
// shelf beside those slots.
export async function loadWeeklyMaterialOffer({ root, playSeed, elapsedWeeks }) {
  const [shopDefinitions, dungeonMaterials] = await Promise.all([
    loadShopDefinitions({ root }),
    loadDungeonMaterialDefinitions({ root })
  ]);
  const gatheringDefinitions = await loadGatheringDefinitionsWith({ root, dungeonMaterials });
  const { points, materialById } = resolveGatheringWeek(gatheringDefinitions, { playSeed, elapsedWeeks });
  const gathering = points
    .filter((point) => dungeonMaterialItemIds.has(point.material.item_id))
    .map((point) => ({
      location_id: point.location_id,
      point_name: point.display_name,
      material: materialById.get(point.material.item_id)
    }));
  const gatheredIds = new Set(gathering.map((entry) => entry.material.item_id));
  return {
    gathering,
    absent_gathering_materials: dungeonMaterials.filter((material) => (
      material.tier === WEEKLY_GATHERING_MATERIAL_TIER && !gatheredIds.has(material.item_id)
    )),
    shop: weeklyShelf({ definitions: shopDefinitions, dungeonMaterials, playSeed, elapsedWeeks }).items
      .filter((item) => dungeonMaterialItemIds.has(item.item_id)),
    fixed_shop_items: shopDefinitions.items
  };
}

async function loadGatheringWeek({ root }) {
  const [definitions, weekDraw] = await Promise.all([
    loadGatheringDefinitions({ root }),
    loadWeekDrawInputs(root)
  ]);
  return { definitions, week: resolveGatheringWeek(definitions, weekDraw) };
}

export async function loadGathering({ root }) {
  const [{ definitions, week }, rawStock] = await Promise.all([
    loadGatheringWeek({ root }),
    readJsonIfExists(root, gatheringStockPath, null)
  ]);
  const stock = normalizeGatheringStock(rawStock, definitions);
  return decorateGathering(week, stock);
}

export async function resetGatheringStocks({ root }) {
  const { definitions, week } = await loadGatheringWeek({ root });
  const stock = fullGatheringStock(definitions);
  await writeJson(root, gatheringStockPath, stock);
  return decorateGathering(week, stock);
}

// Authored keepsake items (学園生ゆかりの品): rare finds from a deep dungeon run that open an event with one
// academy student while held. Strict: every entry has exactly item_id / name / description / icon / unsellable:true,
// icon is a non-empty string (the item's picture, carried onto the decorated inventory), ids are unique, and a
// missing file fails fast like the other authored catalogs read from the definitions root.
function normalizeKeepsakeItems(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file) || !Array.isArray(file.items)) {
    throw new Error('keepsake_items.json must be an object with an items array');
  }
  if (file.items.length === 0) throw new Error('keepsake_items.json items must not be empty');
  const seen = new Set();
  return file.items.map((entry, index) => {
    const label = `keepsake_items.json items[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${label} must be an object`);
    const keys = Object.keys(entry).sort();
    if (keys.join(',') !== [...keepsakeItemKeys].sort().join(',')) {
      throw new Error(`${label} must have exactly ${keepsakeItemKeys.join(', ')} (got ${keys.join(', ')})`);
    }
    for (const key of ['item_id', 'name', 'description']) {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) throw new Error(`${label}.${key} is required`);
    }
    if (typeof entry.icon !== 'string' || !entry.icon.trim()) throw new Error('keepsake_item_icon_required');
    if (entry.unsellable !== true) throw new Error(`${label}.unsellable must be true`);
    if (seen.has(entry.item_id)) throw new Error(`${label}.item_id is duplicated: ${entry.item_id}`);
    seen.add(entry.item_id);
    return {
      item_id: entry.item_id,
      name: entry.name,
      description: entry.description,
      icon: entry.icon,
      unsellable: true,
      buy_price: 0,
      sell_price: 0
    };
  });
}

export async function loadKeepsakeItemDefinitions({ root }) {
  if (!root) throw new Error('root is required');
  const storage = createStorageApi({ root });
  const definitionsPath = path.join(storage.paths.definitionsRoot, keepsakeItemsFilename);
  let raw;
  try {
    raw = await fs.readFile(definitionsPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`keepsake items file is missing: ${definitionsPath}`);
    throw error;
  }
  return normalizeKeepsakeItems(JSON.parse(raw));
}

// The single source of the full non-shop item definition set (stage rewards + gathering
// materials + alchemy products + dungeon materials + auction items + keepsakes) used to enrich a decorated inventory.
// Every path that returns an inventory rendered directly by the client — loadInventory and
// the buy/use/sell/consume responses — decorates with this same set so item names,
// descriptions, sell prices, and dungeon element/tier survive without a GET refetch.
async function loadFullExtraItemDefinitions({ root }) {
  const [definitions, alchemyItems, dungeonMaterials, auctionItems, keepsakeItems] = await Promise.all([
    loadStageFlags({ root }),
    loadAlchemyItems({ root }),
    loadDungeonMaterialDefinitions({ root }),
    loadAuctionInventoryItems({ root }),
    loadKeepsakeItemDefinitions({ root })
  ]);
  const gatheringDefinitions = await loadGatheringDefinitionsWith({ root, dungeonMaterials });
  // The star cradle seed/egg items are inventory-defined through the shop catalog (buyable) and the gathering
  // definitions (山林採集), both already merged above, so they enrich and are consumable without a separate
  // source here — no core inventory path takes a hard dependency on the star cradle catalog.
  return [
    ...stageRewardCatalogItems(definitions),
    ...gatheringDefinitions.materials,
    ...alchemyItems,
    ...dungeonMaterials,
    ...auctionItems,
    ...keepsakeItems
  ];
}

export async function loadInventory({ root }) {
  const [rawInventory, catalog, extraItems] = await Promise.all([
    readJsonIfExists(root, inventoryPath, fallbackInventory),
    loadShopDefinitions({ root }),
    loadFullExtraItemDefinitions({ root })
  ]);
  return decorateInventory(normalizeInventory(rawInventory), catalog, extraItems);
}

// The owned items the player can part with in the words of a conversation, as [{ item_id, name, quantity }]: everything in
// the bag that has a definition, but for the unsellable one-of-a-kind items.
export async function loadHandoverCandidates({ root, storage = createStorageApi({ root }) }) {
  const [rawInventory, catalog, extraItems] = await Promise.all([
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadShopDefinitions({ root }),
    loadFullExtraItemDefinitions({ root })
  ]);
  const itemDefinitions = sellableItemDefinitions(catalog, extraItems);
  return normalizeInventory(rawInventory).items.flatMap(({ item_id, quantity }) => {
    const definition = itemDefinitions.find((item) => item.item_id === item_id);
    return definition && definition.unsellable !== true ? [{ item_id, name: definition.name, quantity }] : [];
  });
}

// ----- inventory writes -----
//
// The inventory, the gathering stock and the runtime state are read, judged and written whole, so a request runs one of
// these inside the save section of the save it was accepted on (server/conversationTurnExclusion.mjs captureSave).
// `storage` is that save; without it, it is the save `root` has open. The definitions always come from `root`.

export async function grantInventoryRewards({ root, storage = createStorageApi({ root }), rewards = [] }) {
  const normalizedRewards = rewards
    .map((reward) => normalizeRewardGrant(reward))
    .filter(Boolean);
  const [rawInventory, catalog, definitions] = await Promise.all([
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadShopDefinitions({ root }),
    loadStageFlags({ root })
  ]);
  const stageRewardItems = stageRewardCatalogItems(definitions);
  const inventory = normalizeInventory(rawInventory);
  const nextInventory = applyRewardGrants(inventory, normalizedRewards);
  const changed = JSON.stringify(nextInventory) !== JSON.stringify(inventory);
  if (changed) await writeJson(storage, inventoryPath, nextInventory);
  return {
    granted_rewards: normalizedRewards,
    before_inventory: decorateInventory(inventory, catalog, stageRewardItems),
    inventory: decorateInventory(nextInventory, catalog, stageRewardItems)
  };
}

// Merges a dungeon run's material buffer ({ item_id: count }) into player_inventory
// on a kept run end (踏破/撤退). Only additive: owned items are never reduced. A
// buffer id outside the 24-material catalog fails fast rather than being accepted
// as an unknown item.
export async function depositDungeonMaterials({ root, storage = createStorageApi({ root }), materials }) {
  if (!root) throw new Error('root is required');
  if (!materials || typeof materials !== 'object' || Array.isArray(materials)) {
    throw new Error('materials must be an object of item_id -> count');
  }
  const grants = combineItemQuantities(Object.entries(materials).map(([itemId, quantity]) => ({
    item_id: requiredString(itemId, 'material_item_id'),
    quantity: positiveInteger(quantity, 'material_quantity')
  })));
  const [rawInventory, dungeonMaterials] = await Promise.all([
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadDungeonMaterialDefinitions({ root })
  ]);
  assertKnownInventoryItems(dungeonMaterials, grants);
  const inventory = normalizeInventory(rawInventory);
  const nextInventory = applyRewardGrants(inventory, grants);
  const changed = JSON.stringify(nextInventory) !== JSON.stringify(inventory);
  if (changed) await writeJson(storage, inventoryPath, nextInventory);
  return {
    deposited_materials: grants,
    before_inventory: decorateInventory(inventory, { items: [] }, dungeonMaterials),
    inventory: decorateInventory(nextInventory, { items: [] }, dungeonMaterials)
  };
}

// Debug helper: grants a fixed quantity of every dungeon material catalog entry
// through the additive depositDungeonMaterials path. The material set and per-item
// amount are the single source of truth here — the catalog supplies the ids, so a
// catalog addition is granted automatically without re-listing item ids anywhere.
export const DEBUG_DUNGEON_MATERIAL_GRANT_EACH = 10;

export async function grantAllDungeonMaterials({ root }) {
  if (!root) throw new Error('root is required');
  const definitions = await loadDungeonMaterialDefinitions({ root });
  const materials = Object.fromEntries(
    definitions.map((entry) => [entry.item_id, DEBUG_DUNGEON_MATERIAL_GRANT_EACH])
  );
  const result = await depositDungeonMaterials({ root, materials });
  return { grant_each: DEBUG_DUNGEON_MATERIAL_GRANT_EACH, ...result };
}

export async function buyShopItem({ root, storage = createStorageApi({ root }), itemId, quantity }) {
  const amount = normalizeQuantity(quantity);
  const [catalog, rawInventory, extraItems] = await Promise.all([
    loadShopShelf({ root }),
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadFullExtraItemDefinitions({ root })
  ]);
  const inventory = normalizeInventory(rawInventory);
  const item = findCatalogItem(catalog, itemId);
  const total = item.buy_price * amount;
  if (inventory.money < total) throw new Error('insufficient_money');
  const next = setItemQuantity({ ...inventory, money: inventory.money - total }, itemId, itemQuantity(inventory, itemId) + amount);
  await writeJson(storage, inventoryPath, next);
  return { item, quantity: amount, inventory: decorateInventory(next, catalog, extraItems) };
}

// Buys this week's bargain: one unit, once per week. Sold out (already bought this week) is rejected
// before anything is read for the purchase; insufficient money is rejected by the inventory
// transaction before any write. The item grant, the money debit, and the purchased-week record are
// one transaction: runtime_state is written in beforeWrite, and if the inventory write fails the rollback re-reads
// runtime_state and puts back only the purchased-week key (every other field stays as the fresh read holds it). A
// purchased-week key no longer holding this week's stamp means another write took it over: nothing is written and
// the rollback throws.
export async function buyWeeklyShopBargain({ root, storage = createStorageApi({ root }) }) {
  const [definitions, dungeonMaterials, state] = await Promise.all([
    loadShopDefinitions({ root }),
    loadDungeonMaterialDefinitions({ root }),
    readJson(storage, runtimeStatePath)
  ]);
  const bargain = await loadWeeklyBargain({ root, definitions, dungeonMaterials, state });
  if (bargain.sold_out) throw new Error('weekly_bargain_sold_out');
  const nextState = { ...state, [weeklyBargainPurchasedWeekKey]: bargain.week };
  const result = await consumeInventoryItems({
    root,
    storage,
    itemCosts: [],
    moneyCost: bargain.buy_price,
    rewards: [{ item_id: bargain.item_id, quantity: 1 }],
    beforeWrite: async () => { await writeJson(storage, runtimeStatePath, nextState); },
    rollbackBeforeWrite: async () => {
      const latest = await readJson(storage, runtimeStatePath);
      if (latest[weeklyBargainPurchasedWeekKey] !== bargain.week) {
        throw new Error(`runtime_state ${weeklyBargainPurchasedWeekKey} changed before its rollback`);
      }
      const restored = { ...latest };
      if (Object.hasOwn(state, weeklyBargainPurchasedWeekKey)) restored[weeklyBargainPurchasedWeekKey] = state[weeklyBargainPurchasedWeekKey];
      else delete restored[weeklyBargainPurchasedWeekKey];
      await writeJson(storage, runtimeStatePath, restored);
    }
  });
  return {
    weekly_bargain: { ...bargain, sold_out: true },
    inventory: result.inventory,
    state: nextState
  };
}

export async function sellShopItem({ root, storage = createStorageApi({ root }), itemId, quantity }) {
  const amount = normalizeQuantity(quantity);
  const [catalog, rawInventory, sellableExtraItems] = await Promise.all([
    loadShopDefinitions({ root }),
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadFullExtraItemDefinitions({ root })
  ]);
  const inventory = normalizeInventory(rawInventory);
  const item = findSellableItem(catalog, sellableExtraItems, itemId);
  const owned = itemQuantity(inventory, itemId);
  if (owned < amount) throw new Error('insufficient_item_quantity');
  const next = setItemQuantity({ ...inventory, money: inventory.money + (item.sell_price * amount) }, itemId, owned - amount);
  await writeJson(storage, inventoryPath, next);
  return { item, quantity: amount, inventory: decorateInventory(next, catalog, sellableExtraItems) };
}

// Applies one inventory transaction — item costs, a money debit (moneyCost), item
// rewards, and an optional money credit (moneyReward) — with an atomic side-write hook.
// beforeWrite runs after the next inventory is computed but before it is persisted, and
// its side write is rolled back through rollbackBeforeWrite if the inventory write then
// fails, so the inventory write and the side write are never partially applied. Equipment
// craft uses this to bundle material spend + surface append; equipment sale uses moneyReward
// to bundle the sale credit + surface removal. moneyReward defaults to 0, so a pure consume
// caller is unaffected. appliedConversationId puts a conversation on the money-delta ledger in the same inventory write.
export async function consumeInventoryItems({ root, storage = createStorageApi({ root }), itemCosts, moneyCost, moneyReward = 0, rewards, appliedConversationId = null, beforeWrite = null, rollbackBeforeWrite = null }) {
  if (!root) throw new Error('root is required');
  if (beforeWrite !== null && typeof beforeWrite !== 'function') throw new Error('beforeWrite must be a function');
  if (rollbackBeforeWrite !== null && typeof rollbackBeforeWrite !== 'function') throw new Error('rollbackBeforeWrite must be a function');
  const costs = combineItemQuantities(normalizeTransactionItems(itemCosts, 'item_costs'));
  const grants = combineItemQuantities(normalizeTransactionItems(rewards, 'rewards'));
  const money = nonNegativeInteger(moneyCost, 'money_cost');
  const reward = nonNegativeInteger(moneyReward, 'money_reward');
  const [catalog, rawInventory, extraItems] = await Promise.all([
    loadShopDefinitions({ root }),
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadFullExtraItemDefinitions({ root })
  ]);
  const itemDefinitions = sellableItemDefinitions(catalog, extraItems);
  assertKnownInventoryItems(itemDefinitions, [...costs, ...grants]);

  const inventory = normalizeInventory(rawInventory);
  if (inventory.money < money) throw new Error('insufficient_money');
  for (const cost of costs) {
    if (itemQuantity(inventory, cost.item_id) < cost.quantity) throw new Error('insufficient_item_quantity');
  }

  let nextInventory = { ...inventory, money: inventory.money - money + reward };
  for (const cost of costs) {
    nextInventory = setItemQuantity(nextInventory, cost.item_id, itemQuantity(nextInventory, cost.item_id) - cost.quantity);
  }
  for (const grant of grants) {
    nextInventory = setItemQuantity(nextInventory, grant.item_id, itemQuantity(nextInventory, grant.item_id) + grant.quantity);
  }
  if (appliedConversationId !== null) {
    nextInventory = {
      ...nextInventory,
      applied_money_delta_conversation_ids: [...inventory.applied_money_delta_conversation_ids, requiredString(appliedConversationId, 'applied_conversation_id')].sort()
    };
  }
  const changed = JSON.stringify(nextInventory) !== JSON.stringify(inventory);
  let beforeWriteResult = null;
  if (beforeWrite) {
    beforeWriteResult = await beforeWrite({
      before_inventory: decorateInventory(inventory, catalog, extraItems),
      inventory: decorateInventory(nextInventory, catalog, extraItems),
      before_inventory_state: structuredClone(inventory),
      inventory_state: structuredClone(nextInventory)
    });
  }
  try {
    if (changed) await writeJson(storage, inventoryPath, nextInventory);
  } catch (error) {
    if (rollbackBeforeWrite) {
      try {
        await rollbackBeforeWrite({ error, beforeWriteResult });
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
    }
    throw error;
  }
  return {
    item_costs: costs,
    money_cost: money,
    granted_rewards: grants,
    before_inventory: decorateInventory(inventory, catalog, extraItems),
    inventory: decorateInventory(nextInventory, catalog, extraItems),
    beforeWriteResult
  };
}

export async function collectGatheringPoint({ root, storage = createStorageApi({ root }), pointId }) {
  const normalizedPointId = requiredString(pointId, 'gathering_point_id');
  const { definitions, week } = await loadGatheringWeek({ root });
  const point = week.points.find((candidate) => candidate.point_id === normalizedPointId);
  if (!point) throw new Error('unknown_gathering_point');

  const [rawStock, rawInventory, catalog, extraItems] = await Promise.all([
    readJsonIfExists(storage, gatheringStockPath, null),
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadShopDefinitions({ root }),
    loadFullExtraItemDefinitions({ root })
  ]);
  const stock = normalizeGatheringStock(rawStock, definitions);
  const remaining = stock.stocks[point.point_id];
  if (remaining <= 0) throw new Error('gathering_stock_empty');

  const inventory = normalizeInventory(rawInventory);
  const nextStock = {
    version: 1,
    stocks: {
      ...stock.stocks,
      [point.point_id]: remaining - 1
    }
  };
  const nextInventory = setItemQuantity(
    inventory,
    point.material.item_id,
    itemQuantity(inventory, point.material.item_id) + point.material.quantity
  );

  await writeJson(storage, gatheringStockPath, nextStock);
  await writeJson(storage, inventoryPath, nextInventory);
  return {
    point: decorateGatheringPoint(point, nextStock, week.materialById),
    gathered_item: structuredClone(point.material),
    gathering: decorateGathering(week, nextStock),
    inventory: decorateInventory(nextInventory, catalog, extraItems)
  };
}

// Applies an alchemy self-boost item's parameter_effects list to the hero's parameters (multi-target
// capable, e.g. 賢者の霊薬). Each targeted parameter must exist (fail-fast, no silent slot creation) and
// is clamped to [0,100]. Returns the next parameters plus the per-effect before/after report.
function applySelfBoostEffects(world, parameterEffects, useCount) {
  const nextParameters = structuredClone(world.player_parameters);
  const effects = parameterEffects.map((effect) => {
    const slot = nextParameters?.[effect.group]?.[effect.key];
    if (!slot || typeof slot !== 'object') throw new Error(`player parameter is missing: ${effect.group}.${effect.key}`);
    const amount = effect.amount * useCount;
    const before = Math.max(0, Math.min(100, Number(slot.value ?? 0)));
    const after = Math.max(0, Math.min(100, before + amount));
    nextParameters[effect.group][effect.key] = { ...slot, value: after };
    return { group: effect.group, key: effect.key, label: slot.label, amount, before, after };
  });
  return { nextParameters, effects };
}

export async function useInventoryItem({ root, storage = createStorageApi({ root }), itemId, quantity }) {
  // 使用個数は buy/sell と同じ normalizeQuantity 契約（正の整数のみ・不正は quantity_must_be_positive_integer で
  // fail-fast）。「全部使う」は所持数を quantity として渡すだけで、専用フラグや silent fallback を持たない。
  const useCount = normalizeQuantity(quantity);
  const [catalog, rawInventory, world, extraItems, selfBoostDefinitions] = await Promise.all([
    loadShopDefinitions({ root }),
    readJsonIfExists(storage, inventoryPath, fallbackInventory),
    loadWorldSettings({ root }),
    loadFullExtraItemDefinitions({ root }),
    loadSelfBoostDefinitions({ root })
  ]);
  const inventory = normalizeInventory(rawInventory);
  const shopItem = (catalog.items ?? []).find((candidate) => candidate.item_id === itemId);
  const selfBoostItem = selfBoostDefinitions.find((candidate) => candidate.item_id === itemId);

  // Shop stat elixir: the single-parameter use path.
  if (shopItem?.stat_effect?.group && shopItem?.stat_effect?.key) {
    const owned = itemQuantity(inventory, itemId);
    if (owned < useCount) throw new Error('insufficient_item_quantity');
    const { group, key } = shopItem.stat_effect;
    const perUnitAmount = Math.max(1, Math.floor(Number(shopItem.stat_effect.amount ?? 1)));
    // 使用個数分の効果をまとめて加算し、既存と同じ [0,100] clamp を適用する（全部使うでも clamp 規則は同一）。
    const amount = perUnitAmount * useCount;
    const before = Math.max(0, Math.min(100, Number(world.player_parameters?.[group]?.[key]?.value ?? 0)));
    const after = Math.max(0, Math.min(100, before + amount));
    const nextParameters = structuredClone(world.player_parameters);
    nextParameters[group][key] = { ...nextParameters[group][key], value: after };
    const nextWorld = await updatePlayerParameters({ root, playerParameters: nextParameters });
    const nextInventory = setItemQuantity(inventory, itemId, owned - useCount);
    await writeJson(storage, inventoryPath, nextInventory);
    return {
      item: shopItem,
      effect: { group, key, label: world.player_parameters[group][key].label, amount, before, after, used_quantity: useCount },
      inventory: decorateInventory(nextInventory, catalog, extraItems),
      world: nextWorld
    };
  }

  // Self-boost elixir: applies its parameter_effects to the hero (may raise multiple parameters). Resolved from
  // the merged self-boost source (alchemy self_boost + auction self_boost treasure), so an オークション self_boost
  // 品 is used through the exact same path as an alchemy one.
  if (selfBoostItem) {
    const owned = itemQuantity(inventory, itemId);
    if (owned < useCount) throw new Error('insufficient_item_quantity');
    const { nextParameters, effects } = applySelfBoostEffects(world, selfBoostItem.parameter_effects, useCount);
    const nextWorld = await updatePlayerParameters({ root, playerParameters: nextParameters });
    const nextInventory = setItemQuantity(inventory, itemId, owned - useCount);
    await writeJson(storage, inventoryPath, nextInventory);
    return {
      item: selfBoostItem,
      effects,
      used_quantity: useCount,
      inventory: decorateInventory(nextInventory, catalog, extraItems),
      world: nextWorld
    };
  }

  // Every other category (gift / ally_boost / dungeon_consumable / product) and any non-usable item are
  // explicitly rejected — a known item is not-usable, an unrecognized id is unknown — never a silent no-op.
  // Gift/ally-boost delivery and dungeon consumable use are their own follow-up flows.
  const known = sellableItemDefinitions(catalog, extraItems).some((item) => item.item_id === itemId);
  throw new Error(known ? 'item_is_not_usable' : 'unknown_inventory_item');
}

// Applies what a conversation moved, once per conversation id: the money delta, and the items the player handed over
// (handedOver: [{ item_id, quantity }], each taken up to the quantity owned now). The money, the items and the ledger entry
// are one inventory write. handed_over_items is what left the bag, with what the client draws an item from.
export async function applyPlayerMoneyDelta({ root, storage = createStorageApi({ root }), conversationId = null, delta, handedOver = [] }) {
  const [catalog, rawInventory] = await Promise.all([
    loadShopDefinitions({ root }),
    readJsonIfExists(storage, inventoryPath, fallbackInventory)
  ]);
  const inventory = normalizeInventory(rawInventory);
  const amount = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0;
  const normalizedConversationId = String(conversationId ?? '').trim() || null;
  if (normalizedConversationId && inventory.applied_money_delta_conversation_ids.includes(normalizedConversationId)) {
    return {
      before_money: inventory.money,
      delta: amount,
      after_money: inventory.money,
      already_applied: true,
      handed_over_items: [],
      inventory: decorateInventory(inventory, catalog)
    };
  }
  const itemCosts = handedOver
    .map(({ item_id, quantity }) => ({ item_id, quantity: Math.min(quantity, itemQuantity(inventory, item_id)) }))
    .filter(({ quantity }) => quantity > 0);
  if (itemCosts.length > 0) {
    const applied = await consumeInventoryItems({
      root,
      storage,
      itemCosts,
      moneyCost: Math.min(Math.max(0, -amount), inventory.money),
      moneyReward: Math.max(0, amount),
      rewards: [],
      appliedConversationId: normalizedConversationId
    });
    return {
      before_money: inventory.money,
      delta: amount,
      after_money: applied.inventory.money,
      already_applied: false,
      handed_over_items: applied.item_costs.map(({ item_id, quantity }) => {
        const { name, icon, stat_effect } = applied.before_inventory.items.find((item) => item.item_id === item_id);
        return { item_id, name, quantity, ...(icon ? { icon } : {}), ...(stat_effect ? { stat_effect } : {}) };
      }),
      inventory: applied.inventory
    };
  }
  const nextAppliedIds = normalizedConversationId
    ? [...inventory.applied_money_delta_conversation_ids, normalizedConversationId].sort()
    : inventory.applied_money_delta_conversation_ids;
  const next = {
    ...inventory,
    money: Math.max(0, inventory.money + amount),
    applied_money_delta_conversation_ids: nextAppliedIds
  };
  await writeJson(storage, inventoryPath, next);
  return {
    before_money: inventory.money,
    delta: amount,
    after_money: next.money,
    already_applied: false,
    handed_over_items: [],
    inventory: decorateInventory(next, catalog)
  };
}
