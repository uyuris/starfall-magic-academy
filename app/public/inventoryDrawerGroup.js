// Pure ESM grouping helper for the shared left-drawer 持ち物 list across routing-hub, academy-map,
// and conversation-day. Classifies enriched inventory items into 4 player-facing categories
// (能力アップ品 / 消耗品 / 素材 / その他) and omits any empty category so 0-count headings never appear.

export const INVENTORY_DRAWER_GROUPS = Object.freeze([
  Object.freeze({ key: 'stat_boost', label: '能力アップ品' }),
  Object.freeze({ key: 'consumable', label: '消耗品' }),
  Object.freeze({ key: 'material', label: '素材' }),
  Object.freeze({ key: 'other', label: 'その他' })
]);

function assertItemObject(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`inventory drawer item must be an object, got ${JSON.stringify(item)}`);
  }
}

function hasStatEffect(item) {
  const effect = item.stat_effect;
  return Boolean(
    effect &&
    typeof effect === 'object' &&
    typeof effect.group === 'string' &&
    effect.group !== '' &&
    typeof effect.key === 'string' &&
    effect.key !== ''
  );
}

// Whether this inventory item is a self stat-boost item that can be used immediately from the left drawer
// via POST /api/inventory/use. Mirrors the server-authoritative stat_effect / usable annotations without
// hardcoding item ids or names.
export function isStatBoostInventoryItem(item) {
  assertItemObject(item);
  if (hasStatEffect(item)) return true;
  return item.usable === true;
}

export function classifyInventoryDrawerItem(item) {
  assertItemObject(item);
  if (isStatBoostInventoryItem(item)) return 'stat_boost';
  const isDungeonMaterial =
    typeof item.element === 'string' &&
    item.element !== '' &&
    Number.isInteger(item.tier);
  const isGatheringMaterial =
    typeof item.icon === 'string' &&
    item.icon.includes('/material-icons/');
  if (isDungeonMaterial || isGatheringMaterial) return 'material';
  if (item.gift_category === 'gift' || item.gift_category === 'ally_boost') return 'consumable';
  // Alchemy dungeon consumables carry alchemy_* ids with sell_price === 0 once self_boost / gift / ally_boost
  // are separated above; alchemy products carry sell_price > 0 and fall through to その他.
  if (typeof item.item_id === 'string' && item.item_id.startsWith('alchemy_') && item.sell_price === 0) {
    return 'consumable';
  }
  return 'other';
}

export function groupInventoryDrawerItems(items) {
  if (!Array.isArray(items)) {
    throw new Error(`groupInventoryDrawerItems requires an items array, got ${JSON.stringify(items)}`);
  }
  const buckets = new Map(INVENTORY_DRAWER_GROUPS.map((group) => [group.key, []]));
  for (const item of items) {
    const key = classifyInventoryDrawerItem(item);
    buckets.get(key).push(item);
  }
  const result = [];
  for (const group of INVENTORY_DRAWER_GROUPS) {
    const groupedItems = buckets.get(group.key);
    if (groupedItems.length > 0) {
      result.push({ key: group.key, label: group.label, items: groupedItems });
    }
  }
  return result;
}
