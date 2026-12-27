import { ensureSelectableCharacterStorage, isSelectableCharacterId, selectableCharacterPromptProfile } from './characterCatalog.mjs';
import { ensureCreatureStorage, isCreatureId } from './creatureCatalog.mjs';
import { isHomunculusIdFormat } from './companionRoster.mjs';
import { resolveActiveHomunculusActor } from './buddyResolution.mjs';
import { atelierChildLabel, readAtelierChildProfile } from './homunculusSurface.mjs';
import {
  GRADUATION_ENDING_WEEK,
  latestAppliedRoutingWeekProgression,
  readReturnedPreEntryVisitOfThisWeek,
  resolveAcademyWeekNumber
} from './graduationEnding.mjs';
import { loadWeeklyMaterialOffer } from './economy.mjs';
import { readPlaySeed } from './playSeed.mjs';
import { MONEY_COST_BY_TIER } from './equipmentCraft.mjs';
import { loadAuctionCatalog } from './routingAuction.mjs';
import { loadErrandTypeCatalog } from './routingErrands.mjs';
import { academyMapPlaceOfLocation } from './routingDestinations.mjs';
import { loadAlchemyDefinitions } from './alchemyDefinitions.mjs';
import { loadStudyCircleDefinitions } from './studyCircleDefinitions.mjs';
import { STUDY_CIRCLE_WEEKLY_OFFER_COUNT, loadStudyCircleTypeCatalog } from './routingStudyCircle.mjs';
import { ARENA_BRACKET_UNIT_COUNT } from './arena/arenaTournament.mjs';
import { normalizeRoutingHubContext, readUnconsumedRoutingConversationPointer } from './routingMetaContext.mjs';
import { readRoutingContentResult, requireRoutingContentWeek } from './routingContentResult.mjs';
import { loadStarCradleCatalog } from './starCradleCatalog.mjs';
import { buildStarCradleView } from './starCradleOperations.mjs';
import { unlockedGatedDestinationIdsForParameters } from './homunculusUnlock.mjs';
import { createStorageApi } from './storage.mjs';

const PLAYER_PARAMETERS_PATH = 'game_data/runtime/player_parameters.json';
const PLAYER_INVENTORY_PATH = 'game_data/player_inventory.json';
// The length a partner's facts line stays within: whole sentences of the way of speaking are added up to it, and the
// first one always stands.
const PARTNER_FACTS_TARGET_LENGTH = 120;
const TEACHER_SCHOOL_YEAR = '教師';
const GENDERED_NOUNS = { female: '女性', male: '男性' };

function storageFor(root) {
  return createStorageApi({ root });
}

function requireNonEmptyString(value, label) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

async function selectableCharacterSummary({ root, authoringRoot, characterId }) {
  const normalizedCharacterId = requireNonEmptyString(characterId, 'character id');
  const { profile } = await ensureSelectableCharacterStorage({
    root,
    authoringRoot,
    characterId: normalizedCharacterId
  });
  return {
    character_id: normalizedCharacterId,
    display_name: requireNonEmptyString(profile.display_name, `${normalizedCharacterId} display_name`)
  };
}

// Who an academy person is on sight. A teacher's club names no post, so the post is their identity; a student's
// identity can tell an upbringing or a secret, so a student's post is the club alone.
function selectableCharacterStanding(profile) {
  const schoolYear = requireNonEmptyString(profile.school_year, `${profile.character_id} school_year`);
  const noun = GENDERED_NOUNS[profile.gender];
  const person = noun
    ? `${schoolYear}の${noun}。`
    : `${schoolYear}。男女のどちらとも決めつけず、彼とも彼女とも言わずに名前で呼ぶ。`;
  const post = schoolYear === TEACHER_SCHOOL_YEAR ? requiredPost(profile) : `所属・役目: ${requiredPost(profile)}`;
  return `${person}${post}。`;
}

function requiredPost(profile) {
  const key = profile.school_year === TEACHER_SCHOOL_YEAR ? 'identity' : 'club';
  return requireNonEmptyString(profile[key], `${profile.character_id} ${key}`);
}

// The same standing as one noun phrase, year and post, for a record that keeps who a person was (the arena's last match).
export function selectableCharacterPost(profile) {
  const schoolYear = requireNonEmptyString(profile.school_year, `${profile.character_id} school_year`);
  return `${schoolYear}・${requiredPost(profile)}`;
}

function withSpeakingManner(standing, speakingBasis, targetLength = PARTNER_FACTS_TARGET_LENGTH) {
  const sentences = String(speakingBasis ?? '').replace(/\s+/g, '').match(/[^。]+。?/g) ?? [];
  if (sentences.length === 0) return standing;
  let line = `${standing}話し方: ${sentences[0]}`;
  for (const sentence of sentences.slice(1)) {
    if (line.length + sentence.length > targetLength) break;
    line += sentence;
  }
  return line;
}

// What meeting the partner once tells, as one line: year or post, gender, club and way of speaking. The rest of the
// profile (prompt_description) holds what the partner may not have told, so it never crosses into the hub.
export async function buildPartnerFacts({ root, authoringRoot = root, storage, characterId }) {
  if (isSelectableCharacterId(characterId)) {
    const profile = await selectableCharacterPromptProfile({ root, authoringRoot, characterId });
    return withSpeakingManner(selectableCharacterStanding(profile), profile.speaking_basis);
  }
  if (isCreatureId(characterId)) {
    const { profile } = await ensureCreatureStorage({ root, authoringRoot, creatureId: characterId });
    const kindLabel = requireNonEmptyString(profile.kind_label, `${characterId} kind_label`);
    const habitat = requireNonEmptyString(profile.habitat, `${characterId} habitat`);
    return withSpeakingManner(`山林に棲む${kindLabel}。居場所は${habitat}。`, profile.speaking_basis);
  }
  if (isHomunculusIdFormat(characterId)) {
    const profile = await readAtelierChildProfile({ storage, homunculusId: characterId });
    return withSpeakingManner(`錬成室の${atelierChildLabel(profile, characterId)}。`, profile.speaking_basis);
  }
  throw new Error(`recent conversation partner is of no known kind: ${characterId}`);
}

// The same line for an academy person who is only named in someone else's conversation. Their way of speaking stops at
// its first sentence: told at length, it leads the model to make up shared memories of them.
export function buildNamedCharacterFacts(profile) {
  return withSpeakingManner(selectableCharacterStanding(profile), profile.speaking_basis, 0);
}

async function buildRecentConversationContext({ root, authoringRoot, storage, state }) {
  const partnerFacts = (characterId) => buildPartnerFacts({ root, authoringRoot, storage, characterId });
  const pointer = readUnconsumedRoutingConversationPointer(state);
  if (pointer === null) {
    return {
      kind: 'no_new_conversation',
      conversation_id: null,
      character_id: null,
      character_name: null,
      character_facts: null,
      memory_text: null
    };
  }
  if (pointer.kind === 'lounge') {
    // Every lounge participant carries its own validator log (participant-scoped `logs/validator/<conv>_<pid>.json`).
    // The pointer's `validator_log_paths` are the participants' logs in participant order, so index-aligned reads
    // preserve the identity binding without a secondary lookup. Three cases per participant, symmetric with the 1:1
    // branch above: validator with `accepted_memory[0].text` → the memory text verbatim; validator with an empty
    // `accepted_memory` → explicit null (`conversation_without_memory` counterpart, rendered as the "新しい記憶なし"
    // fallback line); missing validator log → fail fast (the finalizer writes all three validator logs inside the
    // same save.commit as the pointer, so a pointer targeting a missing validator is genuine corruption).
    if (pointer.summary_source.validator_log_paths.length !== pointer.participants.length) {
      throw new Error(
        `unconsumed_routing_conversation lounge pointer participant/validator count mismatch for conversation: ${pointer.conversation_id}`
      );
    }
    const memories = [];
    for (const [index, participant] of pointer.participants.entries()) {
      const validatorLogPath = pointer.summary_source.validator_log_paths[index];
      const validator = await storage.readJsonIfExists(validatorLogPath);
      if (!validator) {
        throw new Error(
          `validator log is missing for lounge pointer-targeted participant: ${pointer.conversation_id} / ${participant.character_id}`
        );
      }
      if (!Array.isArray(validator.accepted_memory)) {
        throw new Error(
          `validator accepted_memory must be an array for lounge participant: ${pointer.conversation_id} / ${participant.character_id}`
        );
      }
      if (validator.accepted_memory.length === 0) {
        memories.push({
          character_id: participant.character_id,
          character_name: participant.character_name,
          memory_text: null
        });
        continue;
      }
      const memoryText = requireNonEmptyString(
        validator.accepted_memory[0]?.text,
        `validator accepted_memory[0].text for lounge participant ${pointer.conversation_id} / ${participant.character_id}`
      );
      memories.push({
        character_id: participant.character_id,
        character_name: participant.character_name,
        memory_text: memoryText
      });
    }
    return {
      kind: 'lounge_conversation',
      conversation_id: pointer.conversation_id,
      participants: await Promise.all(pointer.participants.map(async (participant) => ({
        character_id: participant.character_id,
        character_name: participant.character_name,
        character_facts: await partnerFacts(participant.character_id)
      }))),
      memories
    };
  }
  // A 1:1 pointer reads its participant identity directly from the pointer (populated in the save.commit that applies
  // the finalization) and its recent memory from the pointer's summary_source. Finalization writes the validator log
  // unconditionally BEFORE the state pointer is written in the same save.commit, so the validator log MUST
  // exist when a pointer targets it. Missing validator here is corruption, not an unfinalized-opening case.
  const [participant] = pointer.participants;
  if (!participant) throw new Error(`unconsumed_routing_conversation.participants is empty for 1:1 pointer: ${pointer.conversation_id}`);
  const validator = await storage.readJsonIfExists(pointer.summary_source.validator_log_path);
  if (!validator) {
    throw new Error(`validator log is missing for pointer-targeted conversation: ${pointer.conversation_id}`);
  }
  if (!Array.isArray(validator.accepted_memory)) {
    throw new Error(`validator accepted_memory must be an array for conversation: ${pointer.conversation_id}`);
  }
  if (validator.accepted_memory.length === 0) {
    return {
      kind: 'conversation_without_memory',
      conversation_id: pointer.conversation_id,
      character_id: participant.character_id,
      character_name: participant.character_name,
      character_facts: await partnerFacts(participant.character_id),
      memory_text: null
    };
  }
  const memoryText = requireNonEmptyString(
    validator.accepted_memory[0]?.text,
    `validator accepted_memory[0].text for conversation ${pointer.conversation_id}`
  );
  return {
    kind: 'conversation_memory',
    conversation_id: pointer.conversation_id,
    character_id: participant.character_id,
    character_name: participant.character_name,
    character_facts: await partnerFacts(participant.character_id),
    memory_text: memoryText
  };
}

// Resolves the current buddy id to its `{ character_id, display_name }` prompt summary across both rosters:
// a selectable character via the roster, an ACTIVE homunculus via its surface active entry. A homunculus
// buddy id that is not active is corrupt/dangling state and throws (the same severity as an unknown
// selectable id), so the hub start fails fast rather than rendering a stale buddy.
async function resolveBuddySummary({ root, authoringRoot, buddyId }) {
  if (isHomunculusIdFormat(buddyId)) {
    const actor = await resolveActiveHomunculusActor({ root, homunculusId: buddyId });
    return { character_id: actor.homunculus_id, display_name: actor.display_name };
  }
  return selectableCharacterSummary({ root, authoringRoot, characterId: buddyId });
}

async function buildRelationshipContext({ root, authoringRoot, state }) {
  if (!Object.prototype.hasOwnProperty.call(state, 'current_buddy_character_id')) {
    throw new Error('runtime_state.current_buddy_character_id is required');
  }
  if (!Object.prototype.hasOwnProperty.call(state, 'current_enemy_character_ids')) {
    throw new Error('runtime_state.current_enemy_character_ids is required');
  }
  const buddyId = state.current_buddy_character_id === null
    ? null
    : requireNonEmptyString(state.current_buddy_character_id, 'runtime_state.current_buddy_character_id');
  const enemyIds = state.current_enemy_character_ids;
  if (!Array.isArray(enemyIds)) {
    throw new Error('runtime_state.current_enemy_character_ids must be an array');
  }
  const buddy = buddyId
    ? await resolveBuddySummary({ root, authoringRoot, buddyId })
    : null;
  const enemies = [];
  const seen = new Set();
  for (const [index, rawEnemyId] of enemyIds.entries()) {
    const enemyId = requireNonEmptyString(rawEnemyId, `runtime_state.current_enemy_character_ids[${index}]`);
    if (seen.has(enemyId)) {
      throw new Error(`runtime_state.current_enemy_character_ids[${index}] must not duplicate ${enemyId}`);
    }
    enemies.push(await selectableCharacterSummary({ root, authoringRoot, characterId: enemyId }));
    seen.add(enemyId);
  }
  return { buddy, enemies };
}

// The visit the player came back from without entering, as the latest outing of this hub, or null.
function buildPreEntryVisitContext(state) {
  return readReturnedPreEntryVisitOfThisWeek(state);
}

// The content result is the latest outing only while no returned visit stands after it: the hub that sent the
// player out to that visit already handed the result over, so it is not handed over again.
async function buildContentResultContext({ root, authoringRoot, storage, state, preEntryVisitContext }) {
  if (preEntryVisitContext !== null) return null;
  const record = readRoutingContentResult(state);
  if (!record) return null;
  const latestProgression = latestAppliedRoutingWeekProgression(state);
  if (!latestProgression) return null;
  if (latestProgression.elapsed_weeks !== record.week || latestProgression.destination_id !== record.destination_id) {
    return null;
  }
  const companionCharacterId = record.kind === 'dungeon'
    ? record.detail.companion_character_id
    : null;
  // The last dungeon's companion is a buddy — a selectable character or an active homunculus — so it is
  // resolved across both rosters, the same as the relationship buddy.
  const companion = companionCharacterId
    ? await resolveBuddySummary({ root, authoringRoot, buddyId: companionCharacterId })
    : null;
  if (record.kind !== 'homunculus') return { record, companion };
  const homunculusId = record.detail.homunculus_id;
  const childLabel = atelierChildLabel(await readAtelierChildProfile({ storage, homunculusId }), homunculusId);
  return { record, companion, atelier_child_label: childLabel };
}

// The gated-destination unlocks for this hub context, derived from the save's live player parameters. An
// absent parameters file keeps the gate closed (fail-closed) — a gated destination is never offered on an
// unverifiable gate.
async function buildUnlockedGatedDestinationIds({ storage }) {
  const playerParameters = await storage.readJsonIfExists(PLAYER_PARAMETERS_PATH);
  return unlockedGatedDestinationIdsForParameters(playerParameters);
}

async function buildAlchemyContext({ root }) {
  const definitions = await loadAlchemyDefinitions({ root });
  return {
    recipe_count: definitions.recipes.length
  };
}

async function buildStudyCircleContext({ root }) {
  const definitions = await loadStudyCircleDefinitions({ root });
  return {
    theme_count: definitions.length,
    weekly_offer_count: STUDY_CIRCLE_WEEKLY_OFFER_COUNT
  };
}

// The 星の揺り籠 hub context: a present-tense, player-disclosed snapshot of the little garden so the persona can
// speak to "the cradle right now". Built purely from the same view the HTTP surface serves (C-28 read-out: growth
// and reveal are elapsed-weeks reads, no write), so nothing is duplicated or re-derived here. Only disclosed
// fields cross into the prompt — a pre-reveal individual carries its stage and seed item, never its hidden
// variety; the second-form mutation appears only once the creature is adult, exactly as plantView / creatureView
// gate them. An empty garden (no pots, creatures, or caged) yields empty arrays and renders no line.
async function buildStarCradleContext({ storage, state }) {
  const catalog = await loadStarCradleCatalog({ storage });
  const currentWeek = requireRoutingContentWeek(state);
  const view = await buildStarCradleView({ storage, catalog, currentWeek });
  return {
    pots: view.pots.map((pot) => ({
      stage: pot.stage,
      seed_item_name: pot.seed_item.name,
      revealed: pot.revealed,
      ...(pot.revealed ? { variety_name: pot.variety.name } : {})
    })),
    creatures: view.creatures.map((creature) => ({
      stage: creature.stage,
      seed_item_name: creature.seed_item.name,
      revealed: creature.revealed,
      adult: creature.adult,
      name: creature.name,
      ...(creature.revealed ? { variety_name: creature.variety.name } : {}),
      ...(creature.adult ? { mutation_name: creature.mutation ? creature.mutation.name : null } : {})
    })),
    caged: view.caged.map((instance) => ({
      name: instance.name,
      variety_name: instance.variety.name,
      mutation_name: instance.mutation ? instance.mutation.name : null
    }))
  };
}

async function readPlayerMoney({ storage }) {
  const inventory = await storage.readJson(PLAYER_INVENTORY_PATH);
  return inventory.money;
}

function rangeOf(values) {
  return { min: Math.min(...values), max: Math.max(...values) };
}

// The week's magic materials and the price ranges of the destinations money matters to. The hub stands before the
// week's action, and the gathering points and the shop read elapsed_weeks after the dispatch advanced it, so the week
// they will offer is the displayed academy week. In the graduation week the hub sends the player to no destination,
// so both are null.
async function buildWeeklyEconomyContext({ root, state }) {
  const weekNumber = resolveAcademyWeekNumber(state, { context: 'pre_action' });
  if (weekNumber >= GRADUATION_ENDING_WEEK) return { weekly_material_context: null, price_context: null };
  const [offer, auctionCatalog, errandCatalog, studyCircleCatalog, alchemyDefinitions] = await Promise.all([
    loadWeeklyMaterialOffer({ root, playSeed: readPlaySeed(state), elapsedWeeks: weekNumber }),
    loadAuctionCatalog({ root }),
    loadErrandTypeCatalog({ root }),
    loadStudyCircleTypeCatalog({ root }),
    loadAlchemyDefinitions({ root })
  ]);
  const auctionBands = Object.values(auctionCatalog.price_bands);
  const errandBandLimits = (stages) => rangeOf(stages.flatMap((bands) => (
    Object.values(bands).flatMap((band) => [band.min, band.max])
  )));
  return {
    weekly_material_context: {
      gathering: offer.gathering.map((entry) => {
        const place = academyMapPlaceOfLocation(entry.location_id);
        return {
          region_name: place.region_label,
          location_name: place.display_name,
          point_name: entry.point_name,
          material_name: entry.material.name
        };
      }),
      absent_gathering_material_names: offer.absent_gathering_materials.map((material) => material.name),
      shop: offer.shop.map((item) => ({ material_name: item.name, tier: item.tier, buy_price: item.buy_price }))
    },
    price_context: {
      auction_initial_price: rangeOf(auctionBands.flatMap((band) => [band.price_min, band.price_max])),
      auction_min_increment: rangeOf(auctionBands.map((band) => band.min_increment)),
      errand_reward: errandBandLimits(Object.values(errandCatalog.reward_bands)),
      errand_early_reward: errandBandLimits([errandCatalog.reward_bands.early]),
      study_circle_early_reward: studyCircleCatalog.reward_money_bands.early,
      study_circle_middle_reward: studyCircleCatalog.reward_money_bands.middle,
      study_circle_late_reward: studyCircleCatalog.reward_money_bands.late,
      shop_fixed_price: rangeOf(offer.fixed_shop_items.map((item) => item.buy_price)),
      workshop_cost: rangeOf(Object.values(MONEY_COST_BY_TIER)),
      alchemy_cost: rangeOf(alchemyDefinitions.recipes.map((recipe) => recipe.money_cost))
    }
  };
}

export async function buildRoutingHubContextSnapshot({
  root,
  authoringRoot = root,
  state,
  personaVariant
}) {
  if (!root) throw new Error('root is required');
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('runtime state is required');
  const storage = storageFor(root);
  const preEntryVisitContext = buildPreEntryVisitContext(state);
  return normalizeRoutingHubContext({
    persona_variant: personaVariant,
    unlocked_gated_destination_ids: await buildUnlockedGatedDestinationIds({ storage }),
    recent_conversation_context: await buildRecentConversationContext({ root, authoringRoot, storage, state }),
    relationship_context: await buildRelationshipContext({ root, authoringRoot, state }),
    alchemy_context: await buildAlchemyContext({ root }),
    study_circle_context: await buildStudyCircleContext({ root }),
    arena_context: { bracket_size: ARENA_BRACKET_UNIT_COUNT },
    star_cradle_context: await buildStarCradleContext({ storage, state }),
    player_money: await readPlayerMoney({ storage }),
    ...(await buildWeeklyEconomyContext({ root, state })),
    pre_entry_visit_context: preEntryVisitContext,
    content_result_context: await buildContentResultContext({ root, authoringRoot, storage, state, preEntryVisitContext })
  });
}
