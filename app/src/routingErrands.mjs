import { promises as fs } from 'node:fs';
import path from 'node:path';

import { createRng } from './dungeon/dungeonRng.mjs';
import { playDrawSeed, readPlaySeed } from './playSeed.mjs';
import { createStorageApi } from './storage.mjs';
import { academyStageName, requiredAcademyStageId } from './academyStages.mjs';
import { ERRAND_SOURCE_TYPE } from './routingMetaContext.mjs';

export const ROUTING_ACTIVE_ERRAND_STATE_KEY = 'routing_active_errand';
export const ROUTING_ERRAND_INTERRUPTED_WEEK_STATE_KEY = 'routing_errand_interrupted_week';
export const ROUTING_WEEKLY_ERRAND_OFFERS_STATE_KEY = 'routing_weekly_errand_offers';

const ERRAND_TYPES_PATH = 'data/definitions/errand_types.json';
const ERRAND_ID_PATTERN = /^[a-z0-9_-]+$/;
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;
const BANNED_SITUATION_PATTERN = /誰|持ち主|気配|らしい|溜め息|温もり|温み|余韻|余熱|名残|見当たらない|立ち去|席を外|願かけ/u;

// The catalog's closed vocabularies. The reward bands are keyed small/medium/large
// (小/中/大) inside each reward stage; the categories are the six authored errand-type groups.
// Both are pinned here so a stray band reference or category slug in the data fails the loader fast.
export const ERRAND_REWARD_BAND_KEYS = Object.freeze(['small', 'medium', 'large']);

// The academy reward stages: routing money rewards (errand reward, study circle grant) grow with the
// elapsed academy weeks — 序盤 = 表示第1〜14週 (elapsed 0..13), 中盤 = 表示第15〜32週 (elapsed 14..31),
// 終盤 = 表示第33週〜 (elapsed 32..). Each stage's first elapsed week is pinned here, the one definition
// errand and study circle rewards share.
export const ROUTING_REWARD_STAGES = Object.freeze([
  Object.freeze({ stage: 'early', first_elapsed_week: 0 }),
  Object.freeze({ stage: 'middle', first_elapsed_week: 14 }),
  Object.freeze({ stage: 'late', first_elapsed_week: 32 })
]);
export const ROUTING_REWARD_STAGE_KEYS = Object.freeze(ROUTING_REWARD_STAGES.map((entry) => entry.stage));

// The reward stage an elapsed academy week falls in.
export function routingRewardStage(elapsedWeeks) {
  const week = nonNegativeInteger(elapsedWeeks, 'reward stage elapsed_weeks');
  let current = null;
  for (const entry of ROUTING_REWARD_STAGES) {
    if (week >= entry.first_elapsed_week) current = entry.stage;
  }
  return current;
}

// Validates a per-stage object: exactly the stage keys, each value passed through validateStage.
export function validateRoutingRewardStages(value, label, validateStage) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const keys = Object.keys(value).sort();
  const expected = [...ROUTING_REWARD_STAGE_KEYS].sort();
  const matches = keys.length === expected.length && keys.every((key, index) => key === expected[index]);
  if (!matches) throw new Error(`${label} keys must be exactly {${expected.join(', ')}}: got {${keys.join(', ')}}`);
  const stages = {};
  for (const stage of ROUTING_REWARD_STAGE_KEYS) stages[stage] = validateStage(value[stage], `${label}.${stage}`);
  return stages;
}
export const ERRAND_CATEGORY_KEYS = Object.freeze(['study', 'training', 'craft', 'life', 'campus', 'quirk']);
export const ERRAND_TYPE_COUNT = 205;

function requiredString(value, label) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

function requiredErrandId(value, label = 'errand id') {
  const normalized = requiredString(value, label);
  if (!ERRAND_ID_PATTERN.test(normalized)) throw new Error(`${label} must match ${ERRAND_ID_PATTERN}`);
  return normalized;
}

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

function nonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

function validConversationId(value, label = 'conversation_id') {
  const normalized = requiredString(value, label);
  if (!CONVERSATION_ID_PATTERN.test(normalized)) throw new Error(`${label} must be a valid conversation id`);
  return normalized;
}

function validateSituation(value, label) {
  const normalized = requiredString(value, label);
  if (BANNED_SITUATION_PATTERN.test(normalized)) {
    throw new Error(`${label} contains non-scene wording`);
  }
  return normalized;
}

// ----- errand type catalog -----

function validateRewardBand(band, label) {
  if (!band || typeof band !== 'object' || Array.isArray(band)) throw new Error(`${label} must be an object`);
  const min = band.min;
  const max = band.max;
  if (!Number.isInteger(min) || min <= 0) throw new Error(`${label}.min must be a positive integer`);
  if (!Number.isInteger(max) || max <= 0) throw new Error(`${label}.max must be a positive integer`);
  if (min > max) throw new Error(`${label}.min must not exceed ${label}.max`);
  return { min, max };
}

function validateRewardBands(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const keys = Object.keys(value).sort();
  const expected = [...ERRAND_REWARD_BAND_KEYS].sort();
  const matches = keys.length === expected.length && keys.every((key, index) => key === expected[index]);
  if (!matches) throw new Error(`${label} keys must be exactly {${expected.join(', ')}}: got {${keys.join(', ')}}`);
  const bands = {};
  for (const key of ERRAND_REWARD_BAND_KEYS) bands[key] = validateRewardBand(value[key], `${label}.${key}`);
  // Bands must be strictly ordered and non-overlapping: small < medium < large.
  if (bands.small.max >= bands.medium.min) throw new Error(`${label} small must end below medium`);
  if (bands.medium.max >= bands.large.min) throw new Error(`${label} medium must end below large`);
  return bands;
}

// The reward bands per stage: each stage carries its own small/medium/large bands, and a later stage
// pays more — every band's range sits strictly above the same band of the stage before it.
function validateStagedRewardBands(value) {
  const stages = validateRoutingRewardStages(value, 'errand reward_bands', validateRewardBands);
  for (let index = 1; index < ROUTING_REWARD_STAGE_KEYS.length; index += 1) {
    const previous = stages[ROUTING_REWARD_STAGE_KEYS[index - 1]];
    const current = stages[ROUTING_REWARD_STAGE_KEYS[index]];
    for (const band of ERRAND_REWARD_BAND_KEYS) {
      if (current[band].min <= previous[band].min || current[band].max <= previous[band].max) {
        throw new Error(`errand reward_bands.${ROUTING_REWARD_STAGE_KEYS[index]}.${band} must sit above the previous stage`);
      }
    }
  }
  return stages;
}

function validateErrandType(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`errand type[${index}] must be an object`);
  }
  const category = requiredString(entry.category, `errand type[${index}].category`);
  if (!ERRAND_CATEGORY_KEYS.includes(category)) {
    throw new Error(`errand type[${index}].category must be one of {${ERRAND_CATEGORY_KEYS.join(', ')}}: got ${category}`);
  }
  const rewardBand = requiredString(entry.reward_band, `errand type[${index}].reward_band`);
  if (!ERRAND_REWARD_BAND_KEYS.includes(rewardBand)) {
    throw new Error(`errand type[${index}].reward_band must be a known band: ${rewardBand}`);
  }
  return {
    id: requiredErrandId(entry.id, `errand type[${index}].id`),
    category,
    name: requiredString(entry.name, `errand type[${index}].name`),
    reward_band: rewardBand,
    condition_text: requiredString(entry.condition_text, `errand type[${index}].condition_text`)
  };
}

export function validateErrandTypeCatalog(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('errand type catalog must be an object');
  const bands = validateStagedRewardBands(value.reward_bands);
  if (!Array.isArray(value.types)) throw new Error('errand type catalog types must be an array');
  if (value.types.length !== ERRAND_TYPE_COUNT) {
    throw new Error(`errand type catalog must contain exactly ${ERRAND_TYPE_COUNT} types: got ${value.types.length}`);
  }
  const seen = new Set();
  const types = value.types.map((entry, index) => {
    const type = validateErrandType(entry, index);
    if (seen.has(type.id)) throw new Error(`errand type id must be unique: ${type.id}`);
    seen.add(type.id);
    return type;
  });
  return { reward_bands: bands, types };
}

export async function loadErrandTypeCatalog({ root } = {}) {
  if (!root) throw new Error('root is required');
  const storage = createStorageApi({ root });
  const catalogPath = path.join(storage.paths.resourceRoot, ERRAND_TYPES_PATH);
  let raw;
  try {
    raw = await fs.readFile(catalogPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`errand type catalog file is missing: ${catalogPath}`);
    throw error;
  }
  return validateErrandTypeCatalog(JSON.parse(raw));
}

// ----- deterministic weekly skeleton draw -----

function weekFromState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('runtime state is required');
  return nonNegativeInteger(state.elapsed_weeks, 'runtime_state.elapsed_weeks');
}

function validateOfferCharacter(character, index) {
  if (!character || typeof character !== 'object' || Array.isArray(character)) {
    throw new Error(`selectable character[${index}] must be an object`);
  }
  return {
    character_id: requiredString(character.character_id, `selectable character[${index}].character_id`),
    display_name: requiredString(character.display_name, `selectable character[${index}].display_name`)
  };
}

// Takes `count` items a week off an endless run of cycles: each cycle holds every item once, in an order of its own
// drawn from the save's seed, so all items come round equally often. A cycle's opening items never repeat the closing
// ones of the cycle before it, so no item appears twice within a week or in two weeks in a row, across a cycle's end
// too. Returns [{ item, cycle }].
export function drawWeeklyFromCycles({ items, playSeed, salt, week, count }) {
  const guard = 2 * positiveInteger(count, 'weekly draw count') - 1;
  if (items.length < 3 * guard) throw new Error(`weekly draw of ${count} needs at least ${3 * guard} items: got ${items.length}`);
  const shuffled = (cycle) => createRng(playDrawSeed({ playSeed, salt, index: cycle })).shuffle(items);
  const orderOf = (cycle) => {
    const order = shuffled(cycle);
    if (cycle === 0) return order;
    // Only the first `guard` places and the middle are exchanged, so a cycle's closing items are those of its shuffle.
    const closing = new Set(shuffled(cycle - 1).slice(-guard));
    let spare = guard;
    for (let place = 0; place < guard; place += 1) {
      if (!closing.has(order[place])) continue;
      while (closing.has(order[spare])) spare += 1;
      [order[place], order[spare]] = [order[spare], order[place]];
      spare += 1;
    }
    return order;
  };
  const orders = new Map();
  return Array.from({ length: count }, (_, offset) => {
    const position = nonNegativeInteger(week, 'week') * count + offset;
    const cycle = Math.floor(position / items.length);
    if (!orders.has(cycle)) orders.set(cycle, orderOf(cycle));
    return { item: orders.get(cycle)[position % items.length], cycle };
  });
}

// Deterministic reward for a type this week: an integer inside the type's band (the band of the
// week's reward stage), drawn from the save's seed. Same (save, type, week) always yields the same amount.
export function errandRewardMoney({ band, playSeed, week, typeId }) {
  return createRng(playDrawSeed({ playSeed, salt: `errand-reward:${typeId}`, index: week })).int(band.min, band.max);
}

// Draws the deterministic skeleton for the week from the save's seed: three distinct types (none of them last
// week's), a band-bounded reward per offer (the week's reward stage picks the band set), and a unique selectable
// client per offer. No LLM, no prose — this is the economy-bearing part the design keeps out of the model's hands. Returns
// { week, skeletons: [{ type_id, category, name, reward_band, condition_text, reward_money, client_character_id }] }.
export function drawWeeklyErrandSkeletons({ state, catalog, characters }) {
  const week = weekFromState(state);
  const playSeed = readPlaySeed(state);
  const { reward_bands: stagedBands, types } = validateErrandTypeCatalog(catalog);
  const bands = stagedBands[routingRewardStage(week)];
  if (!Array.isArray(characters)) throw new Error('selectable characters must be an array');
  const normalizedCharacters = characters.map(validateOfferCharacter);
  if (normalizedCharacters.length < 3) throw new Error('at least three selectable characters are required for errand offers');

  const selectedTypes = drawWeeklyFromCycles({ items: types, playSeed, salt: 'errand-type', week, count: 3 });
  const clients = createRng(playDrawSeed({ playSeed, salt: 'errand-client', index: week })).shuffle(normalizedCharacters);

  const skeletons = selectedTypes.map(({ item: type }, index) => {
    return {
      type_id: type.id,
      category: type.category,
      name: type.name,
      reward_band: type.reward_band,
      condition_text: type.condition_text,
      reward_money: errandRewardMoney({ band: bands[type.reward_band], playSeed, week, typeId: type.id }),
      client_character_id: clients[index].character_id
    };
  });

  return { week, skeletons };
}

// ----- persisted weekly offers (runtime_state slot) -----

function validatePersistedErrandOffer(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`weekly errand offer[${index}] must be an object`);
  }
  return {
    errand_id: requiredErrandId(value.errand_id, `weekly errand offer[${index}].errand_id`),
    type_id: requiredErrandId(value.type_id, `weekly errand offer[${index}].type_id`),
    title: requiredString(value.title, `weekly errand offer[${index}].title`),
    situation: validateSituation(value.situation, `weekly errand offer[${index}].situation`),
    motivation: requiredString(value.motivation, `weekly errand offer[${index}].motivation`),
    location_id: requiredAcademyStageId(value.location_id, `weekly errand offer[${index}].location_id`),
    // appeal (依頼主当人の語り) is required: an old-form persisted offer without it fails fast
    // here — there is no compat read / migration / default fill (the week regenerates on advance).
    appeal: requiredString(value.appeal, `weekly errand offer[${index}].appeal`),
    condition_text: requiredString(value.condition_text, `weekly errand offer[${index}].condition_text`),
    reward_money: positiveInteger(value.reward_money, `weekly errand offer[${index}].reward_money`),
    client_character_id: requiredString(value.client_character_id, `weekly errand offer[${index}].client_character_id`)
  };
}

export function validateWeeklyErrandOffers(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routing weekly errand offers must be an object');
  }
  if (!Array.isArray(value.offers)) throw new Error('routing weekly errand offers.offers must be an array');
  if (value.offers.length !== 3) throw new Error('routing weekly errand offers must contain exactly three offers');
  const week = nonNegativeInteger(value.week, 'routing weekly errand offers week');
  const seenErrandIds = new Set();
  const offers = value.offers.map((offer, index) => {
    const normalized = validatePersistedErrandOffer(offer, index);
    if (seenErrandIds.has(normalized.errand_id)) {
      throw new Error(`weekly errand offer errand_id must be unique: ${normalized.errand_id}`);
    }
    seenErrandIds.add(normalized.errand_id);
    return normalized;
  });
  return { week, offers };
}

export function readWeeklyErrandOffers(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('runtime state is required to read the weekly errand offers');
  }
  if (!Object.prototype.hasOwnProperty.call(state, ROUTING_WEEKLY_ERRAND_OFFERS_STATE_KEY)) return null;
  return validateWeeklyErrandOffers(state[ROUTING_WEEKLY_ERRAND_OFFERS_STATE_KEY]);
}

export function findPersistedErrandOffer({ offers, errandId }) {
  const normalizedErrandId = requiredErrandId(errandId);
  const offer = offers?.offers?.find((candidate) => candidate.errand_id === normalizedErrandId) ?? null;
  if (!offer) {
    const error = new Error(`errand is not offered this week: ${normalizedErrandId}`);
    error.statusCode = 400;
    error.errorCode = 'ERRAND_NOT_OFFERED';
    throw error;
  }
  return validatePersistedErrandOffer(offer, 0);
}

// The public offer is the client-facing subset. The motivation and the achievement condition
// (`condition_text`) stay internal: the motivation is the scene-injection tail, and the condition
// is the authored judgment value the achievement check uses — neither is display text and neither
// is shown to the player. The appeal (依頼主当人の語り) is the card's主表示; situation and location_id
// are public because the conversation stands on that 舞台 and its detail popup reads the situation as
// its pure-scene description — the offer card itself renders neither situation nor a condition.
export function toPublicErrandOffer(offer, clientDisplayName) {
  const normalized = validatePersistedErrandOffer(offer, 0);
  return {
    errand_id: normalized.errand_id,
    type_id: normalized.type_id,
    title: normalized.title,
    situation: normalized.situation,
    location_id: normalized.location_id,
    appeal: normalized.appeal,
    reward_money: normalized.reward_money,
    client_character_id: normalized.client_character_id,
    client_display_name: requiredString(clientDisplayName, 'client_display_name')
  };
}

// ----- active errand (opened conversation) -----

export function makeErrandConversationId({ now, week, errandId, clientCharacterId }) {
  const stamp = requiredString(now, 'now').replace(/[^0-9A-Za-z]/g, '');
  const normalizedErrandId = requiredErrandId(errandId);
  const normalizedClientId = requiredString(clientCharacterId, 'client_character_id').replace(/[^0-9A-Za-z_-]/g, '_');
  return validConversationId(`conv_errand_${nonNegativeInteger(week, 'week')}_${normalizedErrandId}_${normalizedClientId}_${stamp}`);
}

// Builds the active errand from a persisted weekly offer. The generated motivation
// becomes prompt_tail_context so the scene-context injection contract is unchanged;
// type_id and condition_text ride along for the (later) achievement judgment.
export function buildActiveRoutingErrand({
  offer,
  clientDisplayName,
  conversationId,
  week,
  startedAt
}) {
  const normalizedOffer = validatePersistedErrandOffer(offer, 0);
  return validateActiveRoutingErrand({
    errand_id: normalizedOffer.errand_id,
    type_id: normalizedOffer.type_id,
    title: normalizedOffer.title,
    situation: normalizedOffer.situation,
    location_id: normalizedOffer.location_id,
    prompt_tail_context: normalizedOffer.motivation,
    condition_text: normalizedOffer.condition_text,
    reward_money: normalizedOffer.reward_money,
    client_character_id: normalizedOffer.client_character_id,
    client_display_name: requiredString(clientDisplayName, 'client_display_name'),
    conversation_id: validConversationId(conversationId),
    week: nonNegativeInteger(week, 'week'),
    started_at: requiredString(startedAt, 'started_at')
  });
}

export function validateActiveRoutingErrand(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routing active errand must be an object');
  }
  return {
    errand_id: requiredErrandId(value.errand_id, 'routing active errand errand_id'),
    type_id: requiredErrandId(value.type_id, 'routing active errand type_id'),
    title: requiredString(value.title, 'routing active errand title'),
    situation: validateSituation(value.situation, 'routing active errand situation'),
    location_id: requiredAcademyStageId(value.location_id, 'routing active errand location_id'),
    prompt_tail_context: requiredString(value.prompt_tail_context, 'routing active errand prompt_tail_context'),
    condition_text: requiredString(value.condition_text, 'routing active errand condition_text'),
    reward_money: positiveInteger(value.reward_money, 'routing active errand reward_money'),
    client_character_id: requiredString(value.client_character_id, 'routing active errand client_character_id'),
    client_display_name: requiredString(value.client_display_name, 'routing active errand client_display_name'),
    conversation_id: validConversationId(value.conversation_id, 'routing active errand conversation_id'),
    week: nonNegativeInteger(value.week, 'routing active errand week'),
    started_at: requiredString(value.started_at, 'routing active errand started_at')
  };
}

export function readActiveRoutingErrand(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('runtime state is required to read the active routing errand');
  }
  if (!Object.prototype.hasOwnProperty.call(state, ROUTING_ACTIVE_ERRAND_STATE_KEY)) return null;
  const value = state[ROUTING_ACTIVE_ERRAND_STATE_KEY];
  return validateActiveRoutingErrand(value);
}

// The week whose errand conversation a slot load broke off, or null. It keeps that week told as used once the active
// errand is gone.
export function readErrandInterruptedWeek(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('runtime state is required to read the errand interrupted week');
  }
  const week = state[ROUTING_ERRAND_INTERRUPTED_WEEK_STATE_KEY];
  if (week === undefined) return null;
  return nonNegativeInteger(week, 'routing errand interrupted week');
}

// The state with this week's active errand broken off unachieved: the active errand is gone (no reward, no content
// result) and its week is recorded as interrupted. A state without an active errand of this week comes back as it is.
export function withActiveErrandInterrupted(state) {
  const active = readActiveRoutingErrand(state);
  if (active?.week !== state.elapsed_weeks) return state;
  const { [ROUTING_ACTIVE_ERRAND_STATE_KEY]: _interrupted, ...rest } = state;
  return { ...rest, [ROUTING_ERRAND_INTERRUPTED_WEEK_STATE_KEY]: active.week };
}

// source_type marks this as an errand record so the conversation record stamps the errand 舞台
// (location_name / visible_situation) instead of the residual field location, and finalization reads it back.
// The scene names the 舞台 only by its display name: a location_id on the record would make the conversation a field
// one, whose stage flags are judged after it.
//
// The prompt_tail_context is an errand statement: a framing block (framing + title + motivation +
// the fact that the protagonist read this errand's card and came to take it on + the client opens)
// so the client knows it is the one presenting an errand and speaks the specific request from its
// own side (without the framing, terse or soft-request personas read the motivation as a passive
// "current situation" and open reactively without ever issuing the request — measured), followed
// by a goal block that names the achievement condition (condition_text, verbatim third-person),
// forbids meta speech about it, and steers the conversation to actually reach that point in-scene
// (the NPC voices its own understanding/conclusion, the pair carries the moment through rather than
// deferring, and the protagonist is prompted for their own step). This reuses the existing
// scene-context injection path (prompt_tail_context → 追加の現在状況); it does not add a new injection
// route, and it uses only fields the active errand already carries (title + motivation +
// condition_text), so the active record shape is unchanged. The appeal stays presentation-only and
// is never injected here.
export function buildRoutingErrandSceneContext(activeErrand) {
  const errand = validateActiveRoutingErrand(activeErrand);
  return {
    source_type: ERRAND_SOURCE_TYPE,
    location_name: academyStageName(errand.location_id),
    visible_situation: errand.situation,
    prompt_tail_context: [
      'あなたは今、目の前の主人公にひとつの依頼を持ちかけている。この会話はその依頼を相談して進めるための場である。',
      `あなたが持ちかけている依頼: ${errand.title}`,
      `あなたがこの依頼を持ちかける事情: ${errand.prompt_tail_context}`,
      '目の前の主人公は、あなたが出したこの依頼の札を読み、引き受けるつもりでここへ来ている。',
      'この依頼で主人公に何をしてほしいのかを、あなた自身が分かった上で、あなたの方から話を切り出す。',
      `この依頼が果たされたと言えるのは、次のことが会話の中で実際に起きたときである: ${errand.condition_text}`,
      'ただし「達成条件」といった言葉やこの文面そのものは決して口に出さず、会話の内容として自然にそこへ向かう。',
      'この到達点には、あなた自身（依頼主）の反応や言葉も含まれることがある。その場合は、あなた自身がその反応・納得・結論を、会話の自然な流れの中で自分から言葉にして示す。',
      'この到達点を先延ばしにしたり、下調べや段取りの相談だけで終わらせたりしない。会話の中で実際にその場面をやり切ることを目指し、主人公にも具体的な行動や答えを促し、頃合いを見てあなた自身の理解・納得・結論をはっきり言葉にして区切りをつける。',
      '特に、主人公自身が担う一歩（たとえば候補をひとつ選ぶ・指し示す・自分の答えや説明を口にする等）がまだ果たされていないなら、あなたの側だけで先に進めてしまわず、主人公にその一歩を具体的に問いかけ、主人公自身に決めさせてから次へ進む。',
      'ただし急いで結論へ運んだり主人公を質問攻めにしたりはせず、まず相手のやり取りを受け止めながら自然にそこへ近づける。'
    ].join('\n')
  };
}
