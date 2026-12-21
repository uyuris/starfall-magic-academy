// 作りたい印 (craft pins) のクライアント共通純モジュール（DOM 非依存 ESM）。
// /api/craft-pins の summary 応答を厳密検証し、レシピ登録判定・上限判定・素材バッジ整形・
// 行き先充足判定・軽量星 SVG 生成を一元提供する。不正 payload や不正引数は silent fallback せず即 throw する。

export const CRAFT_PINS_MAX = 3;
export const CRAFT_PIN_KINDS = Object.freeze(['workshop', 'alchemy']);

const CRAFT_PIN_KIND_SET = new Set(CRAFT_PIN_KINDS);
const CRAFT_PIN_STAR_STATES = new Set(['unpinned', 'starlight', 'gold']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function requireValidSummary(summary) {
  if (!isPlainObject(summary) || !Array.isArray(summary.pins) || !isPlainObject(summary.materials) || !isPlainObject(summary.craftable_destinations)) {
    throw new Error(`craft pins client: invalid summary object: ${JSON.stringify(summary)}`);
  }
  return summary;
}

function requireKind(kind) {
  if (!CRAFT_PIN_KIND_SET.has(kind)) {
    throw new Error(`craft pins client: kind must be one of ${CRAFT_PIN_KINDS.join('/')}, got ${JSON.stringify(kind)}`);
  }
  return kind;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`craft pins client: ${label} must be a non-empty string, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function emptyCraftPinsSummary() {
  return {
    max_pins: CRAFT_PINS_MAX,
    pins: [],
    materials: {},
    craftable_destinations: { workshop: false, alchemy: false },
    any_craftable: false
  };
}

export function parseCraftPinsSummary(payload) {
  if (!isPlainObject(payload)) {
    throw new Error(`craft pins summary must be an object, got ${JSON.stringify(payload)}`);
  }
  if (payload.max_pins !== CRAFT_PINS_MAX) {
    throw new Error(`craft pins summary max_pins must be ${CRAFT_PINS_MAX}, got ${JSON.stringify(payload.max_pins)}`);
  }
  if (!Array.isArray(payload.pins)) {
    throw new Error(`craft pins summary pins must be an array, got ${JSON.stringify(payload.pins)}`);
  }
  if (payload.pins.length > CRAFT_PINS_MAX) {
    throw new Error(`craft pins summary pins length must be <= ${CRAFT_PINS_MAX}, got ${payload.pins.length}`);
  }
  const seenPins = new Set();
  const pins = payload.pins.map((pin, index) => {
    if (!isPlainObject(pin)) {
      throw new Error(`craft pins summary pins[${index}] must be an object`);
    }
    const kind = requireKind(pin.kind);
    const recipeId = requireNonEmptyString(pin.recipe_id, `pins[${index}].recipe_id`);
    if (typeof pin.craftable !== 'boolean') {
      throw new Error(`craft pins summary pins[${index}].craftable must be a boolean`);
    }
    if (!isNonNegativeInteger(pin.money_required)) {
      throw new Error(`craft pins summary pins[${index}].money_required must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(pin.money_held)) {
      throw new Error(`craft pins summary pins[${index}].money_held must be a non-negative integer`);
    }
    const dedupKey = `${kind}\u0000${recipeId}`;
    if (seenPins.has(dedupKey)) {
      throw new Error(`craft pins summary has duplicate pin ${kind}:${recipeId}`);
    }
    seenPins.add(dedupKey);
    return {
      kind,
      recipe_id: recipeId,
      craftable: pin.craftable,
      money_required: pin.money_required,
      money_held: pin.money_held
    };
  });

  if (!isPlainObject(payload.materials)) {
    throw new Error(`craft pins summary materials must be an object, got ${JSON.stringify(payload.materials)}`);
  }
  const materials = {};
  for (const [key, row] of Object.entries(payload.materials)) {
    requireNonEmptyString(key, 'materials key');
    if (!isPlainObject(row)) {
      throw new Error(`craft pins summary materials[${key}] must be an object`);
    }
    if (row.item_id !== key) {
      throw new Error(`craft pins summary materials[${key}].item_id mismatch: ${JSON.stringify(row.item_id)}`);
    }
    if (!isNonNegativeInteger(row.held)) {
      throw new Error(`craft pins summary materials[${key}].held must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(row.required)) {
      throw new Error(`craft pins summary materials[${key}].required must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(row.direct_required)) {
      throw new Error(`craft pins summary materials[${key}].direct_required must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(row.choice_required)) {
      throw new Error(`craft pins summary materials[${key}].choice_required must be a non-negative integer`);
    }
    if (row.required !== row.direct_required + row.choice_required) {
      throw new Error(`craft pins summary materials[${key}].required (${row.required}) !== direct_required + choice_required (${row.direct_required + row.choice_required})`);
    }
    if (typeof row.has_choice !== 'boolean') {
      throw new Error(`craft pins summary materials[${key}].has_choice must be a boolean`);
    }
    if (typeof row.satisfied !== 'boolean') {
      throw new Error(`craft pins summary materials[${key}].satisfied must be a boolean`);
    }
    if (row.satisfied !== (row.held >= row.required)) {
      throw new Error(`craft pins summary materials[${key}].satisfied (${row.satisfied}) does not match held >= required (${row.held} >= ${row.required})`);
    }
    materials[key] = {
      item_id: row.item_id,
      held: row.held,
      required: row.required,
      direct_required: row.direct_required,
      choice_required: row.choice_required,
      has_choice: row.has_choice,
      satisfied: row.satisfied
    };
  }

  if (!isPlainObject(payload.craftable_destinations)) {
    throw new Error('craft pins summary craftable_destinations must be an object');
  }
  if (typeof payload.craftable_destinations.workshop !== 'boolean') {
    throw new Error('craft pins summary craftable_destinations.workshop must be a boolean');
  }
  if (typeof payload.craftable_destinations.alchemy !== 'boolean') {
    throw new Error('craft pins summary craftable_destinations.alchemy must be a boolean');
  }
  if (typeof payload.any_craftable !== 'boolean') {
    throw new Error('craft pins summary any_craftable must be a boolean');
  }

  return {
    max_pins: CRAFT_PINS_MAX,
    pins,
    materials,
    craftable_destinations: {
      workshop: payload.craftable_destinations.workshop,
      alchemy: payload.craftable_destinations.alchemy
    },
    any_craftable: payload.any_craftable
  };
}

export function isRecipePinned(summary, kind, recipeId) {
  requireValidSummary(summary);
  requireKind(kind);
  requireNonEmptyString(recipeId, 'recipeId');
  return summary.pins.some((pin) => pin.kind === kind && pin.recipe_id === recipeId);
}

export function findCraftPin(summary, kind, recipeId) {
  requireValidSummary(summary);
  requireKind(kind);
  requireNonEmptyString(recipeId, 'recipeId');
  return summary.pins.find((pin) => pin.kind === kind && pin.recipe_id === recipeId) ?? null;
}

export function isCraftPinLimitReached(summary) {
  requireValidSummary(summary);
  return summary.pins.length >= summary.max_pins;
}

export function craftPinMaterialIndicator(summary, itemId) {
  requireValidSummary(summary);
  requireNonEmptyString(itemId, 'itemId');
  if (!Object.hasOwn(summary.materials, itemId)) return null;
  const row = summary.materials[itemId];
  return {
    held: row.held,
    required: row.required,
    satisfied: row.satisfied,
    state: row.satisfied ? 'gold' : 'starlight',
    text: `${row.held} / ${row.required}`
  };
}

export function craftPinDestinationReady(summary, destinationId) {
  requireValidSummary(summary);
  requireNonEmptyString(destinationId, 'destinationId');
  if (destinationId === 'workshop') return summary.craftable_destinations.workshop;
  if (destinationId === 'alchemy') return summary.craftable_destinations.alchemy;
  return false;
}

export function craftPinHasAnyReady(summary) {
  requireValidSummary(summary);
  return summary.any_craftable;
}

// <defs> や id を持たない軽量インライン SVG（viewBox="0 0 16 16"・currentColor）。
// unpinned は輪郭星、starlight / gold は塗り星で明瞭に描き分ける。
export function craftPinStarSvg(state) {
  if (!CRAFT_PIN_STAR_STATES.has(state)) {
    throw new Error(`craft pins client: unknown star state ${JSON.stringify(state)}`);
  }
  const path = 'M8 1.4 L9.92 5.42 L14.35 6.02 L11.12 9.12 L11.92 13.52 L8 11.4 L4.08 13.52 L4.88 9.12 L1.65 6.02 L6.08 5.42 Z';
  if (state === 'unpinned') {
    return `<svg class="craft-pin-star" data-pin-star="unpinned" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="${path}" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" /></svg>`;
  }
  return `<svg class="craft-pin-star" data-pin-star="${state}" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="${path}" fill="currentColor" /></svg>`;
}
