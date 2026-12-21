// 森のお礼の品のドメイン正本。
// 山林で記憶を重ねたクリーチャーから、routing の週の始まりにお礼の品と情景のひと言が届くかを週 seed で
// 決定的に判定し、品を選び、その週の結果とクリーチャーごとの記憶の水位を runtime_state に持つ。
// 純ロジック: storage も LLM も触らず、記憶の file 名の一覧・profile の魔法の値・場所と採取点の定義は
// 呼び出し側が渡す。Math.random と時刻は使わない。
import { isCreatureId } from './creatureCatalog.mjs';
import { MATERIAL_ELEMENTS, materialItemId } from './dungeonMaterialCatalog.mjs';
import { requireRoutingContentWeek } from './routingContentResult.mjs';
import { ROUTING_OPENING_EVENT_COMPLETED_FLAG_ID } from './routingOpeningEvent.mjs';
import { weeklyBargainBand } from './weeklyShopBargain.mjs';

export const ROUTING_FOREST_THANKS_STATE_KEY = 'routing_forest_thanks';
export const FOREST_THANKS_MEMORY_MARKS_STATE_KEY = 'forest_thanks_memory_marks';
export const FOREST_THANKS_STATUSES = Object.freeze(['none', 'delivered']);

// 前回のお礼の後に、この件数以上の新しい記憶がたまったクリーチャーが対象になる。
export const FOREST_THANKS_MIN_NEW_MEMORIES = 2;
// 対象が居る週に届く確率。
export const FOREST_THANKS_PROBABILITY = 0.6;
// 揺り籠の採取点がある場所のクリーチャーで、品が種・卵になる確率。
export const FOREST_THANKS_CRADLE_PROBABILITY = 0.25;
export const FOREST_THANKS_MATERIAL_QUANTITY = 2;
export const FOREST_THANKS_CRADLE_QUANTITY = 1;
// 卒業ガイド週（elapsed_weeks >= 49）からは届かない。
export const FOREST_THANKS_LAST_ELIGIBLE_WEEK = 48;
// 今週の掘り出し物の段の境目に合わせた素材の段（序盤 T1・中盤 T2・終盤 T3）。
export const FOREST_THANKS_MATERIAL_TIER_BY_BAND = Object.freeze({ early: 1, middle: 2, late: 3 });

const MEMORY_FILE_PATTERN = /^mem_.+\.json$/;
const NONE_KEYS = new Set(['week', 'status', 'last_delivery_week']);
const DELIVERED_KEYS = new Set([
  'week',
  'status',
  'last_delivery_week',
  'creature_id',
  'creature_name',
  'item_id',
  'quantity',
  'scene',
  'granted'
]);
const MEMORY_INDEX_ENTRY_KEYS = new Set(['creature_id', 'memory_file_names']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertExactKeys(value, expected, label) {
  const keys = Object.keys(value);
  const missing = [...expected].filter((key) => !Object.prototype.hasOwnProperty.call(value, key));
  const extra = keys.filter((key) => !expected.has(key));
  if (missing.length || extra.length) {
    throw new Error(`${label} keys mismatch (missing: [${missing.join(', ')}], extra: [${extra.join(', ')}])`);
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function stringSeed(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) || 1;
}

// Park–Miller LCG。(slotIdentity, week) から同じ列を再現する。
export function createRoll(seedString) {
  const modulus = 2147483647;
  let current = stringSeed(seedString) % modulus;
  if (current <= 0) current += modulus - 1;
  return () => {
    current = (current * 48271) % modulus;
    return current / modulus;
  };
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

function requirePositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

function requireCreatureId(value, label) {
  requireNonEmptyString(value, label);
  if (!isCreatureId(value)) throw new Error(`${label} is not a creature id: ${value}`);
  return value;
}

function requireMemoryFileName(value, label) {
  requireNonEmptyString(value, label);
  if (!MEMORY_FILE_PATTERN.test(value)) throw new Error(`${label} must be a mem_<conversation id>.json file name: ${value}`);
  return value;
}

function requireRuntimeState(state) {
  if (!isPlainObject(state)) throw new Error('runtime state must be an object');
  return state;
}

function requireUnitRoll(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
    throw new Error(`${label} must be a number in [0, 1)`);
  }
  return value;
}

// ----- state slots -----

// 不在・明示 null は「まだ一度も届いていない」はじめの状態で null。在るなら status 別の exact keys で検査する。
export function validateRoutingForestThanksState(raw) {
  if (raw === null || raw === undefined) return null;
  const label = ROUTING_FOREST_THANKS_STATE_KEY;
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object`);
  if (!FOREST_THANKS_STATUSES.includes(raw.status)) {
    throw new Error(`${label}.status must be one of: ${FOREST_THANKS_STATUSES.join(', ')}`);
  }
  requireNonNegativeInteger(raw.week, `${label}.week`);

  if (raw.status === 'none') {
    assertExactKeys(raw, NONE_KEYS, label);
    if (raw.last_delivery_week !== null) {
      requireNonNegativeInteger(raw.last_delivery_week, `${label}.last_delivery_week`);
      if (raw.last_delivery_week >= raw.week) throw new Error(`${label}.last_delivery_week must precede week`);
    }
    return { week: raw.week, status: 'none', last_delivery_week: raw.last_delivery_week };
  }

  assertExactKeys(raw, DELIVERED_KEYS, label);
  if (raw.last_delivery_week !== raw.week) throw new Error(`${label}.last_delivery_week must equal week for a delivered record`);
  requireCreatureId(raw.creature_id, `${label}.creature_id`);
  requireNonEmptyString(raw.creature_name, `${label}.creature_name`);
  requireNonEmptyString(raw.item_id, `${label}.item_id`);
  requirePositiveInteger(raw.quantity, `${label}.quantity`);
  requireNonEmptyString(raw.scene, `${label}.scene`);
  if (typeof raw.granted !== 'boolean') throw new Error(`${label}.granted must be a boolean`);
  return {
    week: raw.week,
    status: 'delivered',
    last_delivery_week: raw.last_delivery_week,
    creature_id: raw.creature_id,
    creature_name: raw.creature_name,
    item_id: raw.item_id,
    quantity: raw.quantity,
    scene: raw.scene,
    granted: raw.granted
  };
}

// 不在・明示 null は「どのクリーチャーにもまだ水位が無い」はじめの状態で空。在るなら
// クリーチャー id → 前回のお礼の時点でいちばん新しかった記憶の file 名、の形を検査する。
export function validateForestThanksMemoryMarks(raw) {
  if (raw === null || raw === undefined) return {};
  const label = FOREST_THANKS_MEMORY_MARKS_STATE_KEY;
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object`);
  const marks = {};
  for (const [creatureId, fileName] of Object.entries(raw)) {
    requireCreatureId(creatureId, `${label} key`);
    marks[creatureId] = requireMemoryFileName(fileName, `${label}.${creatureId}`);
  }
  return marks;
}

function readRecord(state) {
  return validateRoutingForestThanksState(requireRuntimeState(state)[ROUTING_FOREST_THANKS_STATE_KEY]);
}

function readMarks(state) {
  return validateForestThanksMemoryMarks(requireRuntimeState(state)[FOREST_THANKS_MEMORY_MARKS_STATE_KEY]);
}

function withRecord(state, record) {
  const next = structuredClone(state);
  next[ROUTING_FOREST_THANKS_STATE_KEY] = record;
  return next;
}

// ----- week assessment -----

function isEligibleWeek(state, week) {
  if (state.global_flags?.[ROUTING_OPENING_EVENT_COMPLETED_FLAG_ID] !== true) return false;
  if (week > FOREST_THANKS_LAST_ELIGIBLE_WEEK) return false;
  if (state.ending_started === true || state.ending_completed === true) return false;
  return true;
}

// 今週の位置づけ。両方の記録の形をここで検査する（在るのに形が違えば止まる）。
// current は今週の記録（無ければ null）。drawable は、今週まだ記録が無く、対象外の週でも届いた次の週でもないこと
// ＝記憶の file 名の一覧を集めて引く意味がある週。
export function assessForestThanksWeek(state) {
  requireRuntimeState(state);
  const week = requireRoutingContentWeek(state);
  const existing = readRecord(state);
  readMarks(state);
  if (existing && existing.week > week) {
    throw new Error(`${ROUTING_FOREST_THANKS_STATE_KEY}.week ${existing.week} is ahead of elapsed_weeks ${week}`);
  }
  if (existing && existing.week === week) {
    return { week, current: existing, last_delivery_week: existing.last_delivery_week, drawable: false };
  }
  const lastDeliveryWeek = existing === null ? null : existing.last_delivery_week;
  const drawable = isEligibleWeek(state, week) && !(lastDeliveryWeek !== null && week - lastDeliveryWeek === 1);
  return { week, current: null, last_delivery_week: lastDeliveryWeek, drawable };
}

// ----- candidates -----

function validateMemoryIndex(memoryIndex) {
  if (!Array.isArray(memoryIndex)) throw new Error('forest thanks memory index must be an array');
  const seen = new Set();
  return memoryIndex.map((entry, index) => {
    const label = `forest thanks memory index[${index}]`;
    if (!isPlainObject(entry)) throw new Error(`${label} must be an object`);
    assertExactKeys(entry, MEMORY_INDEX_ENTRY_KEYS, label);
    requireCreatureId(entry.creature_id, `${label}.creature_id`);
    if (seen.has(entry.creature_id)) throw new Error(`duplicate forest thanks memory index creature: ${entry.creature_id}`);
    seen.add(entry.creature_id);
    if (!Array.isArray(entry.memory_file_names)) throw new Error(`${label}.memory_file_names must be an array`);
    const names = entry.memory_file_names
      .map((name, nameIndex) => requireMemoryFileName(name, `${label}.memory_file_names[${nameIndex}]`))
      .slice()
      .sort();
    for (let nameIndex = 1; nameIndex < names.length; nameIndex += 1) {
      if (names[nameIndex] === names[nameIndex - 1]) throw new Error(`${label} has a duplicate memory file: ${names[nameIndex]}`);
    }
    return { creature_id: entry.creature_id, memory_file_names: names };
  });
}

// 水位（前回のお礼の時点でいちばん新しかった file 名）より名前が後の記憶の件数。水位が無ければ全部が新しい。
// 記憶の file 名は mem_<会話 id>.json で、名前順が書かれた順になる（刈りも名前順で古い方から消す）ので、
// 件数でなく名前で比べれば、100 件で刈られた後もずれない。
export function countNewForestMemories(memoryFileNames, mark) {
  if (!Array.isArray(memoryFileNames)) throw new Error('memoryFileNames must be an array');
  if (mark !== null) requireMemoryFileName(mark, 'mark');
  return memoryFileNames.filter((name) => mark === null || name > mark).length;
}

// 新しい記憶が FOREST_THANKS_MIN_NEW_MEMORIES 件以上のクリーチャーを creature_id 昇順で返す。
export function collectForestThanksCandidates({ state, memoryIndex }) {
  const marks = readMarks(state);
  return validateMemoryIndex(memoryIndex)
    .map((entry) => ({
      creature_id: entry.creature_id,
      new_memory_count: countNewForestMemories(entry.memory_file_names, marks[entry.creature_id] ?? null),
      newest_memory_file: entry.memory_file_names.at(-1) ?? null
    }))
    .filter((candidate) => candidate.new_memory_count >= FOREST_THANKS_MIN_NEW_MEMORIES)
    .sort((a, b) => a.creature_id.localeCompare(b.creature_id));
}

// ----- draw -----

function rollFor(slotIdentity, week) {
  return createRoll(`forest-thanks|${slotIdentity}|${week}`);
}

// 当週の判定（入力 state は mutate しない）。
// - 今週の記録がある: { outcome: 'recorded', record }（引き直さない。state は書かない）。
// - 届かない: { outcome: 'none', record, state }（none を記録した state。last_delivery_week は引き継ぐ）。
// - 届く: { outcome: 'deliver', week, creature_id, newest_memory_file, item_rolls }（state はまだ書かない。
//   品は selectForestThanksItem に item_rolls を渡して選び、beginForestThanksDelivery で記録する）。
// memoryIndex は [{ creature_id, memory_file_names }]。引く週（assessForestThanksWeek の drawable）でなければ
// 中身は見ないので、呼び出し側は空の配列を渡してよい。
export function drawWeeklyForestThanks({ state, slotIdentity, memoryIndex }) {
  requireNonEmptyString(slotIdentity, 'slotIdentity');
  const assessment = assessForestThanksWeek(state);
  if (assessment.current) return { outcome: 'recorded', record: assessment.current };
  const none = { week: assessment.week, status: 'none', last_delivery_week: assessment.last_delivery_week };
  const noneResult = { outcome: 'none', record: none, state: withRecord(state, none) };
  if (!assessment.drawable) {
    validateMemoryIndex(memoryIndex);
    return noneResult;
  }

  const candidates = collectForestThanksCandidates({ state, memoryIndex });
  const roll = rollFor(slotIdentity, assessment.week);
  if (candidates.length === 0 || roll() >= FOREST_THANKS_PROBABILITY) return noneResult;
  const chosen = candidates[Math.floor(roll() * candidates.length)];
  return {
    outcome: 'deliver',
    week: assessment.week,
    creature_id: chosen.creature_id,
    newest_memory_file: chosen.newest_memory_file,
    item_rolls: [roll(), roll()]
  };
}

// ----- item -----

// そのクリーチャーが出る場所（creature_encounters.json の locations）のどこかにある、揺り籠の種・卵の
// 採取点（gathering_points.json の points のうち item_id を持つ点）の品 id を、重ねずに昇順で返す。
export function forestThanksCradleItemIds({ creatureId, encounterLocations, gatheringPoints }) {
  requireCreatureId(creatureId, 'creatureId');
  if (!isPlainObject(encounterLocations)) throw new Error('encounterLocations must be an object');
  if (!Array.isArray(gatheringPoints)) throw new Error('gatheringPoints must be an array');
  const locationIds = new Set(
    Object.entries(encounterLocations)
      .filter(([, creatureIds]) => {
        if (!Array.isArray(creatureIds)) throw new Error('encounterLocations values must be arrays');
        return creatureIds.includes(creatureId);
      })
      .map(([locationId]) => locationId)
  );
  if (locationIds.size === 0) throw new Error(`creature has no encounter location: ${creatureId}`);
  const itemIds = new Set();
  for (const point of gatheringPoints) {
    if (!isPlainObject(point) || !isPlainObject(point.material)) throw new Error('gathering point must carry a material object');
    if (!locationIds.has(point.location_id)) continue;
    if (point.material.item_id === undefined) continue;
    itemIds.add(requireNonEmptyString(point.material.item_id, `gathering point ${point.point_id} material.item_id`));
  }
  return [...itemIds].sort();
}

// parameters.magic がいちばん高い属性（同点なら素材の属性の並び MATERIAL_ELEMENTS の先）。
export function forestThanksTopElement(magic) {
  if (!isPlainObject(magic)) throw new Error('creature parameters.magic must be an object');
  let top = null;
  for (const element of MATERIAL_ELEMENTS) {
    const value = magic[element];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`creature parameters.magic.${element} must be a number`);
    if (top === null || value > top.value) top = { element, value };
  }
  return top.element;
}

export function forestThanksMaterialTier(week) {
  const { band } = weeklyBargainBand(week);
  const tier = FOREST_THANKS_MATERIAL_TIER_BY_BAND[band];
  if (tier === undefined) throw new Error(`forest thanks has no material tier for band: ${band}`);
  return tier;
}

// 品を選ぶ。既定は いちばん高い属性 × 今週の段 の素材を FOREST_THANKS_MATERIAL_QUANTITY 個。
// cradleItemIds があれば、item_rolls[0] が FOREST_THANKS_CRADLE_PROBABILITY 未満のときにその品（複数なら
// item_rolls[1] で一様に選ぶ）を FOREST_THANKS_CRADLE_QUANTITY 個にする。
export function selectForestThanksItem({ week, magic, cradleItemIds, itemRolls }) {
  requireNonNegativeInteger(week, 'week');
  if (!Array.isArray(cradleItemIds)) throw new Error('cradleItemIds must be an array');
  cradleItemIds.forEach((itemId, index) => requireNonEmptyString(itemId, `cradleItemIds[${index}]`));
  if (!Array.isArray(itemRolls) || itemRolls.length !== 2) throw new Error('itemRolls must be two rolls');
  const [cradleRoll, pickRoll] = itemRolls.map((value, index) => requireUnitRoll(value, `itemRolls[${index}]`));
  if (cradleItemIds.length > 0 && cradleRoll < FOREST_THANKS_CRADLE_PROBABILITY) {
    return {
      item_id: cradleItemIds[Math.floor(pickRoll * cradleItemIds.length)],
      quantity: FOREST_THANKS_CRADLE_QUANTITY
    };
  }
  return {
    item_id: materialItemId(forestThanksTopElement(magic), forestThanksMaterialTier(week)),
    quantity: FOREST_THANKS_MATERIAL_QUANTITY
  };
}

// ----- transitions -----

// 二度渡さない順序の ②: 一文の生成が済んだ後、持ち物へ入れる前に、granted: false の今週の記録と
// そのクリーチャーの水位を 1 つの state に書く。今週の記録が既にあれば止まる。
export function beginForestThanksDelivery(state, delivery) {
  const assessment = assessForestThanksWeek(state);
  if (assessment.current) throw new Error(`forest thanks for week ${assessment.week} is already recorded`);
  if (!assessment.drawable) throw new Error(`forest thanks cannot be delivered in week ${assessment.week}`);
  if (!isPlainObject(delivery)) throw new Error('forest thanks delivery must be an object');
  if (delivery.week !== assessment.week) throw new Error(`forest thanks delivery week ${delivery.week} is not the current week ${assessment.week}`);
  const record = validateRoutingForestThanksState({
    week: delivery.week,
    status: 'delivered',
    last_delivery_week: delivery.week,
    creature_id: delivery.creature_id,
    creature_name: delivery.creature_name,
    item_id: delivery.item_id,
    quantity: delivery.quantity,
    scene: delivery.scene,
    granted: false
  });
  const newestMemoryFile = requireMemoryFileName(delivery.newest_memory_file, 'delivery.newest_memory_file');
  const marks = { ...readMarks(state), [record.creature_id]: newestMemoryFile };
  const next = withRecord(state, record);
  next[FOREST_THANKS_MEMORY_MARKS_STATE_KEY] = validateForestThanksMemoryMarks(marks);
  return next;
}

// 二度渡さない順序の ④: 持ち物へ入れた後に granted: true にする。今週の granted: false の記録でなければ止まる。
export function completeForestThanksGrant(state) {
  const assessment = assessForestThanksWeek(state);
  const record = assessment.current;
  if (!record || record.status !== 'delivered') throw new Error(`no delivered forest thanks is recorded for week ${assessment.week}`);
  if (record.granted) throw new Error(`forest thanks for week ${assessment.week} is already granted`);
  return withRecord(state, { ...record, granted: true });
}
