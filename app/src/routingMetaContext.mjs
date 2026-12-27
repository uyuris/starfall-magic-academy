import { GRADUATION_ENDING_WEEK, resolveAcademyWeekNumber, validateRoutingPreEntryVisit } from './graduationEnding.mjs';
import { graduationGuideCandidateNote, normalizeRoutingGraduationGuideContext } from './routingGraduationGuide.mjs';
import {
  abilityParameterDefinitions,
  magicParameterDefinitions,
  renderParameterScaleForPrompt
} from './parameters.mjs';
import { validateRoutingPersonaVariant } from './playMode.mjs';
import { routingPersonaDisplayName } from './routingPersona.mjs';
import {
  GATED_ROUTING_DESTINATION_IDS,
  academyMapPlaceOfLocation,
  renderHomunculusSynthesisCost,
  renderStudyCircleReward,
  routingDestinations,
  validateRoutingDestinations
} from './routingDestinations.mjs';
import { routingDestinationsForState } from './routingDestinationSelection.mjs';
import { validateRoutingContentResult } from './routingContentResult.mjs';
import { AUCTION_WEEKLY_LOT_COUNT } from './routingAuction.mjs';
import { TRAINING_ACTION_LIMIT, trainingDefinitions } from './training.mjs';
import { MAX_FLOORS } from './dungeon/dungeonEngine.mjs';
import { arenaHpLevelLabel } from './arena/arenaTournament.mjs';
import { renderArenaObservedFacts } from './arena/arenaObservedFacts.mjs';
import { MILESTONE_FLOORS } from './dungeon/dungeonGeneration.mjs';
import { tierForFloor } from './dungeon/dungeonMaterials.mjs';
import { MATERIAL_ELEMENTS } from './dungeonMaterialCatalog.mjs';
import { WEEKLY_GATHERING_MATERIAL_TIER, WEEKLY_GATHERING_SLOT_COUNT, WEEKLY_SHOP_SLOT_TIERS } from './weeklyMaterialRotation.mjs';
import { EQUIPMENT_KINDS, WEAPON_TYPES, EQUIPMENT_QUALITIES } from './equipment.mjs';

export const ROUTING_HUB_LOCATION_NAME = '案内人の部屋';
export const ROUTING_HUB_VISIBLE_SITUATION = '学園の校舎から切り離された深い夜空のただ中に、石造りの円い床が浮かんでいる。頭上では月の満ち欠けを刻んだ文字盤の環がゆっくりと巡り、大小の天球儀が静かに揺れている。足もとには、星明かりが淡く溜まっている。';
// The source_type stamped on every routing hub conversation record (迎え / 週次会話). The hub is a
// metaphysical meta-surface, not a field session, so its records declare this instead of reusing 'field'.
export const ROUTING_HUB_SOURCE_TYPE = 'routing_hub';
// The source_type stamped on every dungeon companion conversation record (encounter opening + exploration
// turns). A dungeon session is not a field location: unlike the hub (whose scene is a fixed constant), the
// dungeon 舞台 is dynamic per run/floor, so the record additionally carries that floor's location_name /
// visible_situation and drops the field location_id / time_slot.
export const DUNGEON_SOURCE_TYPE = 'dungeon';
// The source_type stamped on every routing errand conversation record (依頼主との会話). Like the dungeon, an
// errand is not a field location and its 舞台 is per-errand dynamic, so the record carries the errand scene's
// location_name / visible_situation instead of the residual field location_id / time_slot.
export const ERRAND_SOURCE_TYPE = 'errand';
// The source_type stamped on every routing study circle conversation record (主催キャラとの会話). Same shape as
// errand: not a field location, per-study dynamic 舞台 carried on the record.
export const STUDY_CIRCLE_SOURCE_TYPE = 'study_circle';
// The source_type stamped on every homunculus atelier conversation record (錬成室のうちの子との会話). The atelier
// is not a field location; its 舞台 is a fixed authored scene supplied per conversation, so — like the other
// injected-scene sessions — the record carries location_name / visible_situation instead of location_id /
// time_slot.
export const HOMUNCULUS_SOURCE_TYPE = 'homunculus';
// The source_type stamped on every 談話室 group conversation record (3 NPC + 主人公 のラウンド談話). Like the
// other injected-scene sessions the lounge is not a field location; its 舞台 is a per-conversation authored scene
// (location_name「寮の談話室」＋ week-seed 抽選の visible_situation), so — unlike the routing hub's fixed constant
// scene — the record carries location_name / visible_situation instead of location_id / time_slot.
export const LOUNGE_SOURCE_TYPE = 'lounge';
// The source_type stamped on the 案内人's graduation conversation once the player chooses the 案内人 herself: the
// guide (hub) conversation goes on as the graduation conversation on the terrace at night. Its 舞台 is the fixed
// authored terrace scene below, injected every turn like the atelier scene, so the record carries location_name /
// visible_situation instead of the hub's constant scene or a field location_id / time_slot.
export const GUIDE_GRADUATION_SOURCE_TYPE = 'guide_graduation';
export const GUIDE_GRADUATION_LOCATION_NAME = '月の文字盤の露台';
// Pure scene: only what is physically on the terrace now (the moon, the dial rings, the hanging globes, the railing).
export const GUIDE_GRADUATION_VISIBLE_SITUATION = '雲海の上に満月が懸かり、天の川が手すりの向こうへ淡く流れ落ちている。月の満ち欠けを刻んだ文字盤の環が頭上をゆっくり巡り、鎖に吊られた天球儀が夜風にかすかに揺れる。足もとの石畳には星明かりが薄く溜まっている。';
// The source_types whose 舞台 is injected per-conversation (dynamic per run / errand / study, the fixed
// atelier and terrace scenes, or the authored lounge scene) and is therefore stamped onto the conversation record — as
// opposed to the routing hub (fixed constant scene) or a field session (location_id / time_slot). Records with
// these source_types omit location_id / time_slot and carry location_name / visible_situation;
// conversationFinalizationStageFields reads that scene back for the post-processing prompts.
export const INJECTED_SCENE_SOURCE_TYPES = Object.freeze(new Set([
  DUNGEON_SOURCE_TYPE,
  ERRAND_SOURCE_TYPE,
  STUDY_CIRCLE_SOURCE_TYPE,
  HOMUNCULUS_SOURCE_TYPE,
  LOUNGE_SOURCE_TYPE,
  GUIDE_GRADUATION_SOURCE_TYPE
]));
// The injected-scene context (opening / turn scene input) for the 案内人's graduation conversation on the terrace.
export function guideGraduationSceneContext() {
  return {
    source_type: GUIDE_GRADUATION_SOURCE_TYPE,
    location_name: GUIDE_GRADUATION_LOCATION_NAME,
    visible_situation: GUIDE_GRADUATION_VISIBLE_SITUATION
  };
}
// The closed set of finalized conversation source_types that write the top-level unconsumed_routing_conversation
// pointer. field 1:1 + lounge + errand + study_circle + dungeon + homunculus finalizations set the pointer in
// the save.commit that applies them; hub (routing_hub), event, graduation, new_game and every other
// source_type NEVER touch the pointer. The set is the fail-fast judgment basis for both set and clear: a helper
// call for a source_type outside this set throws instead of silently degrading.
export const ELIGIBLE_HUB_POINTER_SOURCE_TYPES = Object.freeze(new Set([
  'field',
  LOUNGE_SOURCE_TYPE,
  ERRAND_SOURCE_TYPE,
  STUDY_CIRCLE_SOURCE_TYPE,
  DUNGEON_SOURCE_TYPE,
  HOMUNCULUS_SOURCE_TYPE
]));
// The closed vocabulary for the top-level unconsumed_routing_conversation.kind. '1_to_1' covers every eligible
// single-actor source_type (field/errand/study_circle/dungeon/homunculus). 'lounge' covers the three-participant
// group finalization.
export const UNCONSUMED_ROUTING_CONVERSATION_KINDS = Object.freeze(['1_to_1', 'lounge']);
// The state key for the top-level unconsumed_routing_conversation pointer. Set in the save.commit
// that applies an eligible finalization and cleared in the one that applies a hub finalization; kept null in fresh
// state and canonical seed.
export const UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY = 'unconsumed_routing_conversation';
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;
const RECENT_CONVERSATION_CONTEXT_KINDS = Object.freeze([
  'no_new_conversation',
  'conversation_memory',
  'conversation_without_memory',
  'lounge_conversation'
]);
const RECENT_ONE_TO_ONE_CONTEXT_KEYS = Object.freeze([
  'kind', 'conversation_id', 'character_id', 'character_name', 'character_facts', 'memory_text'
]);
const LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT = 3;
const UNCONSUMED_ROUTING_CONVERSATION_SUMMARY_SOURCE_KINDS = Object.freeze(['validator', 'lounge_participant_validator']);
const LOUNGE_MISSING_MEMORY_TEXT = '新しい記憶なし';
const ROUTING_OPENING_SMALLTALK_COMMON_GUIDANCE = '行き先の確認・催促から入らない。世間話から入る。世間話がひと段落してから、主人公の様子に合わせて自然に次の行き先の話題へ移る。';

function requiredStringSimple(value, label) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

// The closed shape of the top-level unconsumed_routing_conversation pointer object. Called by both the
// finalizer set path (validating the value it is about to write) and any reader that resolves it back to a
// hub-context recent-conversation entry. Fields are strict: unknown top-level keys, wrong kind vocab, and
// participant-count / participant-shape mismatches all throw.
export function validateUnconsumedRoutingConversationPointer(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('unconsumed_routing_conversation must be null or an object');
  }
  const allowedKeys = new Set(['conversation_id', 'kind', 'participants', 'summary_source', 'terminal_signal_at']);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) throw new Error(`unconsumed_routing_conversation has an unexpected key: ${key}`);
  }
  for (const key of allowedKeys) {
    if (!hasOwn(value, key)) throw new Error(`unconsumed_routing_conversation.${key} is required`);
  }
  const conversationId = normalizeNullableConversationId(value.conversation_id, 'unconsumed_routing_conversation.conversation_id');
  if (!conversationId) throw new Error('unconsumed_routing_conversation.conversation_id is required');
  const kind = requiredStringSimple(value.kind, 'unconsumed_routing_conversation.kind');
  if (!UNCONSUMED_ROUTING_CONVERSATION_KINDS.includes(kind)) {
    throw new Error(`unconsumed_routing_conversation.kind must be one of: ${UNCONSUMED_ROUTING_CONVERSATION_KINDS.join(', ')}`);
  }
  if (!Array.isArray(value.participants)) {
    throw new Error('unconsumed_routing_conversation.participants must be an array');
  }
  const expectedParticipantCount = kind === 'lounge' ? LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT : 1;
  if (value.participants.length !== expectedParticipantCount) {
    throw new Error(`unconsumed_routing_conversation.participants must be exactly ${expectedParticipantCount} entries for kind ${kind}`);
  }
  const seenParticipantIds = new Set();
  const participants = value.participants.map((entry, index) => {
    const participant = normalizeRecentConversationContextParticipant(entry, `unconsumed_routing_conversation.participants[${index}]`);
    if (seenParticipantIds.has(participant.character_id)) {
      throw new Error(`unconsumed_routing_conversation.participants has a duplicate character_id: ${participant.character_id}`);
    }
    seenParticipantIds.add(participant.character_id);
    return participant;
  });
  if (!value.summary_source || typeof value.summary_source !== 'object' || Array.isArray(value.summary_source)) {
    throw new Error('unconsumed_routing_conversation.summary_source must be an object');
  }
  const summarySourceKeys = new Set(Object.keys(value.summary_source));
  const summarySourceKind = requiredStringSimple(value.summary_source.kind, 'unconsumed_routing_conversation.summary_source.kind');
  if (!UNCONSUMED_ROUTING_CONVERSATION_SUMMARY_SOURCE_KINDS.includes(summarySourceKind)) {
    throw new Error(`unconsumed_routing_conversation.summary_source.kind must be one of: ${UNCONSUMED_ROUTING_CONVERSATION_SUMMARY_SOURCE_KINDS.join(', ')}`);
  }
  const expectedSummarySourceKind = kind === 'lounge' ? 'lounge_participant_validator' : 'validator';
  if (summarySourceKind !== expectedSummarySourceKind) {
    throw new Error(`unconsumed_routing_conversation.summary_source.kind must be ${expectedSummarySourceKind} for kind ${kind}`);
  }
  if (kind === 'lounge') {
    if (!Array.isArray(value.summary_source.validator_log_paths)) {
      throw new Error('unconsumed_routing_conversation.summary_source.validator_log_paths must be an array');
    }
    if (value.summary_source.validator_log_paths.length !== LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT) {
      throw new Error(`unconsumed_routing_conversation.summary_source.validator_log_paths must be exactly ${LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT} entries`);
    }
    const validatorLogPaths = value.summary_source.validator_log_paths.map((entry, index) => (
      requiredStringSimple(entry, `unconsumed_routing_conversation.summary_source.validator_log_paths[${index}]`)
    ));
    const expectedLoungeKeyCount = 2;
    if (
      summarySourceKeys.size !== expectedLoungeKeyCount
      || !summarySourceKeys.has('kind')
      || !summarySourceKeys.has('validator_log_paths')
    ) {
      throw new Error(`unconsumed_routing_conversation.summary_source has unexpected keys: ${[...summarySourceKeys].join(', ')}`);
    }
    const terminalSignalAt = requiredStringSimple(value.terminal_signal_at, 'unconsumed_routing_conversation.terminal_signal_at');
    return {
      conversation_id: conversationId,
      kind,
      participants,
      summary_source: { kind: summarySourceKind, validator_log_paths: validatorLogPaths },
      terminal_signal_at: terminalSignalAt
    };
  }
  const validatorLogPath = requiredStringSimple(value.summary_source.validator_log_path, 'unconsumed_routing_conversation.summary_source.validator_log_path');
  const expectedKeyCount = 2;
  if (summarySourceKeys.size !== expectedKeyCount || !summarySourceKeys.has('kind') || !summarySourceKeys.has('validator_log_path')) {
    throw new Error(`unconsumed_routing_conversation.summary_source has unexpected keys: ${[...summarySourceKeys].join(', ')}`);
  }
  const terminalSignalAt = requiredStringSimple(value.terminal_signal_at, 'unconsumed_routing_conversation.terminal_signal_at');
  return {
    conversation_id: conversationId,
    kind,
    participants,
    summary_source: { kind: summarySourceKind, validator_log_path: validatorLogPath },
    terminal_signal_at: terminalSignalAt
  };
}

// The pure state transform that writes the pointer in the save.commit that applies a finalization. For an eligible
// source_type it derives the closed pointer shape from the finalized conversation, deterministically overwriting
// any prior unconsumed value (single slot, never queued). For the routing hub source_type it writes explicit null,
// consuming any prior pointer. Every other source_type (event / graduation / new_game / ...) is
// rejected — the transform never silently degrades to a no-op, because the eligible set IS the fail-fast basis
// for both set and clear.
export function applyUnconsumedRoutingConversationPointerToState({ state, conversation, participants = null, terminalSignalAt }) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('applyUnconsumedRoutingConversationPointerToState requires a runtime state object');
  }
  if (!conversation || typeof conversation !== 'object') {
    throw new Error('applyUnconsumedRoutingConversationPointerToState requires the finalized conversation record');
  }
  const conversationId = requiredStringSimple(conversation.id, 'conversation.id');
  const sourceType = requiredStringSimple(conversation.source_type, 'conversation.source_type');
  if (sourceType === ROUTING_HUB_SOURCE_TYPE) {
    return { ...state, [UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY]: null };
  }
  if (!ELIGIBLE_HUB_POINTER_SOURCE_TYPES.has(sourceType)) {
    throw new Error(`unconsumed_routing_conversation pointer is not defined for source_type: ${sourceType}`);
  }
  const normalizedTerminalSignalAt = requiredStringSimple(terminalSignalAt, 'terminalSignalAt');
  const pointer = sourceType === LOUNGE_SOURCE_TYPE
    ? (() => {
      const loungeParticipants = (Array.isArray(participants) ? participants : []).map((entry, index) => (
        normalizeRecentConversationContextParticipant(entry, `unconsumed_routing_conversation.participants[${index}]`)
      ));
      return {
        conversation_id: conversationId,
        kind: 'lounge',
        participants: loungeParticipants,
        summary_source: {
          kind: 'lounge_participant_validator',
          validator_log_paths: loungeParticipants.map((participant) => (
            `game_data/logs/validator/${conversationId}_${participant.character_id}.json`
          ))
        },
        terminal_signal_at: normalizedTerminalSignalAt
      };
    })()
    : {
      conversation_id: conversationId,
      kind: '1_to_1',
      participants: [{
        character_id: requiredStringSimple(conversation.character_id, 'conversation.character_id'),
        character_name: requiredStringSimple(conversation.character_name, 'conversation.character_name')
      }],
      summary_source: {
        kind: 'validator',
        validator_log_path: `game_data/logs/validator/${conversationId}.json`
      },
      terminal_signal_at: normalizedTerminalSignalAt
    };
  return {
    ...state,
    [UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY]: validateUnconsumedRoutingConversationPointer(pointer)
  };
}

// The clear-side companion of the set transform: writes explicit null regardless of the current value, so a hub
// finalization consumes any prior eligible pointer. Kept as a distinct entry point (never inferred from a hub
// conversation record) so the hub's clear boundary is explicit in the finalizer.
export function clearUnconsumedRoutingConversationPointerInState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('clearUnconsumedRoutingConversationPointerInState requires a runtime state object');
  }
  return { ...state, [UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY]: null };
}

// A save whose runtime_state has no top-level pointer field predates the pointer and cannot be loaded; the
// save listing surfaces it as an incompatible slot under this error_code.
export const ROUTING_CONVERSATION_POINTER_MISSING_ERROR_CODE = 'slot_routing_conversation_pointer_missing';

export function assertUnconsumedRoutingConversationPointerPresent(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('assertUnconsumedRoutingConversationPointerPresent requires a runtime state object');
  }
  if (!hasOwn(state, UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY)) {
    const error = new Error(`runtime_state.${UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY} is missing: this save predates it and cannot be loaded`);
    error.code = ROUTING_CONVERSATION_POINTER_MISSING_ERROR_CODE;
    error.errorCode = ROUTING_CONVERSATION_POINTER_MISSING_ERROR_CODE;
    error.statusCode = 400;
    throw error;
  }
}

// Strict read of the top-level pointer for the hub snapshot. An absent field fails fast as a pre-pointer save;
// a value present is validated against the closed schema.
export function readUnconsumedRoutingConversationPointer(state) {
  assertUnconsumedRoutingConversationPointerPresent(state);
  return validateUnconsumedRoutingConversationPointer(state[UNCONSUMED_ROUTING_CONVERSATION_STATE_KEY]);
}

function renderParameterMeaning(definition) {
  const label = String(definition.label ?? '').trim();
  const meaning = String(definition.prompt_meaning ?? '').trim();
  if (!label) throw new Error(`parameter label is required: ${definition.key ?? '(unknown)'}`);
  if (!meaning) throw new Error(`parameter prompt_meaning is required: ${definition.key ?? label}`);
  return `  - ${label}: ${meaning}`;
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value ?? {}, key);
}

function normalizeNullableConversationId(value, label) {
  if (value === null) return null;
  const normalized = String(value ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(normalized)) throw new Error(`${label} must be null or a valid conversation id`);
  return normalized;
}

function normalizeRequiredString(value, label) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

function normalizePositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

function requireNull(value, label) {
  if (value !== null) throw new Error(`${label} must be null`);
  return null;
}

function normalizeNullableCharacterSummary(value, label) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object or null`);
  }
  return {
    character_id: normalizeRequiredString(value.character_id, `${label}.character_id`),
    display_name: normalizeRequiredString(value.display_name, `${label}.display_name`)
  };
}

function normalizeRecentConversationContextParticipant(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const extraKeys = Object.keys(value).filter((key) => key !== 'character_id' && key !== 'character_name');
  if (extraKeys.length) throw new Error(`${label} has unexpected key: ${extraKeys[0]}`);
  return {
    character_id: normalizeRequiredString(value.character_id, `${label}.character_id`),
    character_name: normalizeRequiredString(value.character_name, `${label}.character_name`)
  };
}

// One lounge participant of the recent-conversation snapshot: the pointer's identity with the facts line.
function normalizeRecentConversationContextPartner(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const { character_facts: characterFacts, ...identity } = value;
  return {
    ...normalizeRecentConversationContextParticipant(identity, label),
    character_facts: normalizeRequiredString(characterFacts, `${label}.character_facts`)
  };
}

// One participant's memory entry inside a lounge_conversation recent-conversation snapshot. Participant identity is
// pinned to the participants[index] entry so a memories[] element cannot silently drift into another participant's
// slot. memory_text carries the accepted memory verbatim, or explicit null when the participant's validator log
// exists with an empty accepted_memory array (the lounge counterpart of the 1:1 conversation_without_memory kind).
function normalizeRecentConversationContextMemory(value, participant, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const allowedKeys = new Set(['character_id', 'character_name', 'memory_text']);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) throw new Error(`${label} has unexpected key: ${key}`);
  }
  for (const key of allowedKeys) {
    if (!hasOwn(value, key)) throw new Error(`${label}.${key} is required`);
  }
  const characterId = normalizeRequiredString(value.character_id, `${label}.character_id`);
  const characterName = normalizeRequiredString(value.character_name, `${label}.character_name`);
  if (characterId !== participant.character_id) {
    throw new Error(`${label}.character_id must match participants[].character_id: ${participant.character_id}`);
  }
  if (characterName !== participant.character_name) {
    throw new Error(`${label}.character_name must match participants[].character_name: ${participant.character_name}`);
  }
  const memoryText = value.memory_text === null
    ? null
    : normalizeRequiredString(value.memory_text, `${label}.memory_text`);
  return { character_id: characterId, character_name: characterName, memory_text: memoryText };
}

// Closed 4-kind schema:
// - no_new_conversation: no unconsumed pointer (or the hub owns it).
// - conversation_memory / conversation_without_memory: an eligible 1:1 finalization (field / errand /
//   study_circle / dungeon / homunculus).
// - lounge_conversation: an eligible lounge group finalization (three participants).
// character_facts is what meeting the partner once tells (routingHubContextSnapshot.mjs), one line for every partner:
// on the context itself for a 1:1 conversation, on each participant for the lounge.
// Each kind carries only its own fields — a field belonging to another kind is rejected, so the four kinds are
// disjoint and the reader never confuses one for another.
function normalizeRecentConversationContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.recent_conversation_context must be an object');
  }
  if (!hasOwn(value, 'kind')) throw new Error('routingHubContext.recent_conversation_context.kind is required');
  const kind = normalizeRequiredString(value.kind, 'routingHubContext.recent_conversation_context.kind');
  if (!RECENT_CONVERSATION_CONTEXT_KINDS.includes(kind)) {
    throw new Error(`routingHubContext.recent_conversation_context.kind must be one of: ${RECENT_CONVERSATION_CONTEXT_KINDS.join(', ')}`);
  }
  if (kind === 'lounge_conversation') {
    for (const key of ['kind', 'conversation_id', 'participants', 'memories']) {
      if (!hasOwn(value, key)) throw new Error(`routingHubContext.recent_conversation_context.${key} is required`);
    }
    const extraKeys = Object.keys(value).filter((key) => (
      key !== 'kind' && key !== 'conversation_id' && key !== 'participants' && key !== 'memories'
    ));
    if (extraKeys.length) {
      throw new Error(`routingHubContext.recent_conversation_context has unexpected key for lounge_conversation: ${extraKeys[0]}`);
    }
    const conversationId = normalizeNullableConversationId(
      value.conversation_id,
      'routingHubContext.recent_conversation_context.conversation_id'
    );
    if (!conversationId) throw new Error('routingHubContext.recent_conversation_context.conversation_id is required');
    if (!Array.isArray(value.participants) || value.participants.length !== LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT) {
      throw new Error(`routingHubContext.recent_conversation_context.participants must be exactly ${LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT} entries`);
    }
    const seen = new Set();
    const participants = value.participants.map((entry, index) => {
      const participant = normalizeRecentConversationContextPartner(
        entry,
        `routingHubContext.recent_conversation_context.participants[${index}]`
      );
      if (seen.has(participant.character_id)) {
        throw new Error(`routingHubContext.recent_conversation_context.participants has a duplicate character_id: ${participant.character_id}`);
      }
      seen.add(participant.character_id);
      return participant;
    });
    if (!Array.isArray(value.memories) || value.memories.length !== LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT) {
      throw new Error(`routingHubContext.recent_conversation_context.memories must be exactly ${LOUNGE_RECENT_CONVERSATION_PARTICIPANT_COUNT} entries`);
    }
    const memories = value.memories.map((entry, index) => (
      normalizeRecentConversationContextMemory(
        entry,
        participants[index],
        `routingHubContext.recent_conversation_context.memories[${index}]`
      )
    ));
    return { kind, conversation_id: conversationId, participants, memories };
  }
  for (const key of RECENT_ONE_TO_ONE_CONTEXT_KEYS) {
    if (!hasOwn(value, key)) throw new Error(`routingHubContext.recent_conversation_context.${key} is required`);
  }
  const extraKeys = Object.keys(value).filter((key) => !RECENT_ONE_TO_ONE_CONTEXT_KEYS.includes(key));
  if (extraKeys.length) {
    throw new Error(`routingHubContext.recent_conversation_context has unexpected key for ${kind}: ${extraKeys[0]}`);
  }
  const conversationId = normalizeNullableConversationId(
    value.conversation_id,
    'routingHubContext.recent_conversation_context.conversation_id'
  );
  if (kind === 'no_new_conversation') {
    return {
      kind,
      conversation_id: conversationId,
      character_id: requireNull(value.character_id, 'routingHubContext.recent_conversation_context.character_id'),
      character_name: requireNull(value.character_name, 'routingHubContext.recent_conversation_context.character_name'),
      character_facts: requireNull(value.character_facts, 'routingHubContext.recent_conversation_context.character_facts'),
      memory_text: requireNull(value.memory_text, 'routingHubContext.recent_conversation_context.memory_text')
    };
  }
  if (!conversationId) throw new Error('routingHubContext.recent_conversation_context.conversation_id is required');
  return {
    kind,
    conversation_id: conversationId,
    character_id: normalizeRequiredString(value.character_id, 'routingHubContext.recent_conversation_context.character_id'),
    character_name: normalizeRequiredString(value.character_name, 'routingHubContext.recent_conversation_context.character_name'),
    character_facts: normalizeRequiredString(value.character_facts, 'routingHubContext.recent_conversation_context.character_facts'),
    memory_text: kind === 'conversation_memory'
      ? normalizeRequiredString(value.memory_text, 'routingHubContext.recent_conversation_context.memory_text')
      : requireNull(value.memory_text, 'routingHubContext.recent_conversation_context.memory_text')
  };
}

function normalizeRelationshipContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.relationship_context must be an object');
  }
  if (!Array.isArray(value.enemies)) throw new Error('routingHubContext.relationship_context.enemies must be an array');
  const enemies = value.enemies.map((enemy, index) => {
    const normalized = normalizeNullableCharacterSummary(
      enemy,
      `routingHubContext.relationship_context.enemies[${index}]`
    );
    if (normalized === null) throw new Error(`routingHubContext.relationship_context.enemies[${index}] must be an object`);
    return normalized;
  });
  return {
    buddy: normalizeNullableCharacterSummary(value.buddy, 'routingHubContext.relationship_context.buddy'),
    enemies
  };
}

function normalizeContentResultContext(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.content_result_context must be an object or null');
  }
  const record = validateRoutingContentResult(value.record);
  const companion = normalizeNullableCharacterSummary(
    value.companion,
    'routingHubContext.content_result_context.companion'
  );
  if (record.kind === 'dungeon' && record.detail.companion_character_id !== null) {
    if (!companion) throw new Error('routingHubContext.content_result_context.companion is required for a dungeon companion result');
    if (companion.character_id !== record.detail.companion_character_id) {
      throw new Error('routingHubContext.content_result_context.companion must match record.detail.companion_character_id');
    }
  }
  if (record.kind !== 'dungeon' && companion !== null) {
    throw new Error('routingHubContext.content_result_context.companion is only valid for dungeon results');
  }
  if (record.kind !== 'homunculus') {
    if (hasOwn(value, 'atelier_child_label')) {
      throw new Error('routingHubContext.content_result_context.atelier_child_label is only valid for homunculus results');
    }
    return { record, companion };
  }
  return {
    record,
    companion,
    atelier_child_label: normalizeRequiredString(
      value.atelier_child_label,
      'routingHubContext.content_result_context.atelier_child_label'
    )
  };
}

// The visit the player came back from without entering (graduationEnding.mjs routing_pre_entry_visit), handed to
// the guide as the latest outing. Only a returned visit stands here; a visit still in progress is not an outing yet.
function normalizePreEntryVisitContext(value) {
  if (value === null) return null;
  const visit = validateRoutingPreEntryVisit(value);
  if (!visit.returned_before_entry) {
    throw new Error('routingHubContext.pre_entry_visit_context must be a visit returned before entry');
  }
  return visit;
}

function normalizeAlchemyContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.alchemy_context must be an object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'recipe_count') throw new Error(`routingHubContext.alchemy_context has unexpected key: ${key}`);
  }
  if (!hasOwn(value, 'recipe_count')) throw new Error('routingHubContext.alchemy_context.recipe_count is required');
  return {
    recipe_count: normalizePositiveInteger(value.recipe_count, 'routingHubContext.alchemy_context.recipe_count')
  };
}

// The 闘技会 hub context: the minimal, permanent-destination fact ルミ can speak to — the bracket size. It is
// optional (present only when the caller supplies it, like unlocked_gated_destination_ids), so a hub-context
// literal that predates the arena — or a fixture that omits it — simply renders no 闘技会 仕組み line, exactly
// as the alchemy / study circle lines render only when their context is present.
function normalizeArenaContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.arena_context must be an object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'bracket_size') throw new Error(`routingHubContext.arena_context has unexpected key: ${key}`);
  }
  if (!hasOwn(value, 'bracket_size')) throw new Error('routingHubContext.arena_context.bracket_size is required');
  return {
    bracket_size: normalizePositiveInteger(value.bracket_size, 'routingHubContext.arena_context.bracket_size')
  };
}

function normalizeBoolean(value, label) {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`);
  return value;
}

// One pot's disclosed status. Before bloom only the stage and the planted seed item are known; the variety is
// hidden, so a variety_name present pre-reveal is a disclosure leak — reject it rather than pass it through.
function normalizeStarCradlePot(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const revealed = normalizeBoolean(value.revealed, `${label}.revealed`);
  const normalized = {
    stage: normalizeRequiredString(value.stage, `${label}.stage`),
    seed_item_name: normalizeRequiredString(value.seed_item_name, `${label}.seed_item_name`),
    revealed
  };
  if (revealed) {
    normalized.variety_name = normalizeRequiredString(value.variety_name, `${label}.variety_name`);
  } else if (hasOwn(value, 'variety_name')) {
    throw new Error(`${label}.variety_name must be absent before the plant blooms`);
  }
  return normalized;
}

// One creature's disclosed status. name is player-set (nullable, disclosed at any stage); the variety is hidden
// until hatch and the second-form mutation until adulthood, so each is rejected when present out of its disclosed
// stage. adult without revealed is an impossible stage and fails fast.
function normalizeStarCradleCreature(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const revealed = normalizeBoolean(value.revealed, `${label}.revealed`);
  const adult = normalizeBoolean(value.adult, `${label}.adult`);
  if (adult && !revealed) throw new Error(`${label}.adult requires revealed`);
  const normalized = {
    stage: normalizeRequiredString(value.stage, `${label}.stage`),
    seed_item_name: normalizeRequiredString(value.seed_item_name, `${label}.seed_item_name`),
    revealed,
    adult,
    name: value.name === null ? null : normalizeRequiredString(value.name, `${label}.name`)
  };
  if (revealed) {
    normalized.variety_name = normalizeRequiredString(value.variety_name, `${label}.variety_name`);
  } else if (hasOwn(value, 'variety_name')) {
    throw new Error(`${label}.variety_name must be absent before the egg hatches`);
  }
  if (adult) {
    normalized.mutation_name = value.mutation_name === null
      ? null
      : normalizeRequiredString(value.mutation_name, `${label}.mutation_name`);
  } else if (hasOwn(value, 'mutation_name')) {
    throw new Error(`${label}.mutation_name must be absent before the creature is an adult`);
  }
  return normalized;
}

// One caged (one-off item) creature: always an adult, so fully disclosed — a named-or-null resident, its variety and
// its second form (null when it took none).
function normalizeStarCradleCaged(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return {
    name: value.name === null ? null : normalizeRequiredString(value.name, `${label}.name`),
    variety_name: normalizeRequiredString(value.variety_name, `${label}.variety_name`),
    mutation_name: value.mutation_name === null
      ? null
      : normalizeRequiredString(value.mutation_name, `${label}.mutation_name`)
  };
}

// The 星の揺り籠 hub context: present-only passthrough (like arena_context) carrying the disclosed current state of
// the garden — growing pots, resident creatures, and caged items. Empty arrays are the honest "nothing growing";
// the renderer draws no line for them.
function normalizeStarCradleContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.star_cradle_context must be an object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'pots' && key !== 'creatures' && key !== 'caged') {
      throw new Error(`routingHubContext.star_cradle_context has unexpected key: ${key}`);
    }
  }
  for (const key of ['pots', 'creatures', 'caged']) {
    if (!Array.isArray(value[key])) throw new Error(`routingHubContext.star_cradle_context.${key} must be an array`);
  }
  return {
    pots: value.pots.map((pot, index) => normalizeStarCradlePot(pot, `routingHubContext.star_cradle_context.pots[${index}]`)),
    creatures: value.creatures.map((creature, index) => normalizeStarCradleCreature(creature, `routingHubContext.star_cradle_context.creatures[${index}]`)),
    caged: value.caged.map((instance, index) => normalizeStarCradleCaged(instance, `routingHubContext.star_cradle_context.caged[${index}]`))
  };
}

function normalizeStudyCircleContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('routingHubContext.study_circle_context must be an object');
  }
  for (const key of ['theme_count', 'weekly_offer_count']) {
    if (!hasOwn(value, key)) throw new Error(`routingHubContext.study_circle_context.${key} is required`);
  }
  return {
    theme_count: normalizePositiveInteger(value.theme_count, 'routingHubContext.study_circle_context.theme_count'),
    weekly_offer_count: normalizePositiveInteger(value.weekly_offer_count, 'routingHubContext.study_circle_context.weekly_offer_count')
  };
}

function requireExactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const key of keys) {
    if (!hasOwn(value, key)) throw new Error(`${label}.${key} is required`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`${label} has unexpected key: ${key}`);
  }
}

function requireArrayOf(value, count, label) {
  if (!Array.isArray(value) || value.length !== count) throw new Error(`${label} must be exactly ${count} entries`);
  return value;
}

function normalizeMoneyAmount(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

// The magic materials of the week the player is about to spend: what each weekly gathering point supplies, the
// materials of that tier no point supplies, and the shop's weekly slots. null in the graduation week.
function normalizeWeeklyMaterialContext(value) {
  if (value === null) return null;
  const label = 'routingHubContext.weekly_material_context';
  requireExactKeys(value, ['gathering', 'absent_gathering_material_names', 'shop'], label);
  const gathering = requireArrayOf(value.gathering, WEEKLY_GATHERING_SLOT_COUNT, `${label}.gathering`).map((entry, index) => {
    const keys = ['region_name', 'location_name', 'point_name', 'material_name'];
    requireExactKeys(entry, keys, `${label}.gathering[${index}]`);
    return Object.fromEntries(keys.map((key) => [key, normalizeRequiredString(entry[key], `${label}.gathering[${index}].${key}`)]));
  });
  const absentNames = requireArrayOf(
    value.absent_gathering_material_names,
    MATERIAL_ELEMENTS.length - WEEKLY_GATHERING_SLOT_COUNT,
    `${label}.absent_gathering_material_names`
  ).map((name, index) => normalizeRequiredString(name, `${label}.absent_gathering_material_names[${index}]`));
  if (new Set([...gathering.map((entry) => entry.material_name), ...absentNames]).size !== MATERIAL_ELEMENTS.length) {
    throw new Error(`${label} must name each material of the gathering tier exactly once`);
  }
  const shop = requireArrayOf(value.shop, WEEKLY_SHOP_SLOT_TIERS.length, `${label}.shop`).map((entry, index) => {
    requireExactKeys(entry, ['material_name', 'tier', 'buy_price'], `${label}.shop[${index}]`);
    if (entry.tier !== WEEKLY_SHOP_SLOT_TIERS[index]) {
      throw new Error(`${label}.shop[${index}].tier must be ${WEEKLY_SHOP_SLOT_TIERS[index]}`);
    }
    return {
      material_name: normalizeRequiredString(entry.material_name, `${label}.shop[${index}].material_name`),
      tier: entry.tier,
      buy_price: normalizePositiveInteger(entry.buy_price, `${label}.shop[${index}].buy_price`)
    };
  });
  return { gathering, absent_gathering_material_names: absentNames, shop };
}

const PRICE_CONTEXT_KEYS = Object.freeze([
  'auction_initial_price',
  'auction_min_increment',
  'errand_reward',
  'errand_early_reward',
  'study_circle_early_reward',
  'study_circle_middle_reward',
  'study_circle_late_reward',
  'shop_fixed_price',
  'workshop_cost',
  'alchemy_cost'
]);

// The authored price and reward ranges ({ min, max } in G) of the destinations money matters to. null in the
// graduation week.
function normalizePriceContext(value) {
  if (value === null) return null;
  const label = 'routingHubContext.price_context';
  requireExactKeys(value, PRICE_CONTEXT_KEYS, label);
  return Object.fromEntries(PRICE_CONTEXT_KEYS.map((key) => {
    requireExactKeys(value[key], ['min', 'max'], `${label}.${key}`);
    const min = normalizeMoneyAmount(value[key].min, `${label}.${key}.min`);
    const max = normalizeMoneyAmount(value[key].max, `${label}.${key}.max`);
    if (min > max) throw new Error(`${label}.${key}.min must not exceed max`);
    return [key, { min, max }];
  }));
}

// The gated destinations unlocked for this hub context. Optional and fail-closed: an absent field is the
// honest "nothing unlocked" (the required security semantic, not a compat mask), so a context literal that
// predates the gate — or a fixture that omits it — offers no gated destination. Every listed id must be a
// real gated destination; duplicates collapse.
function normalizeUnlockedGatedDestinationIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('routingHubContext.unlocked_gated_destination_ids must be an array');
  const seen = new Set();
  for (const id of value) {
    if (!GATED_ROUTING_DESTINATION_IDS.has(id)) {
      throw new Error(`routingHubContext.unlocked_gated_destination_ids contains a non-gated destination: ${id}`);
    }
    seen.add(id);
  }
  return [...seen];
}

export function normalizeRoutingHubContext(routingHubContext) {
  if (routingHubContext === undefined) return undefined;
  if (!routingHubContext || typeof routingHubContext !== 'object' || Array.isArray(routingHubContext)) {
    throw new Error('routingHubContext must be an object');
  }
  const normalized = {
    persona_variant: validateRoutingPersonaVariant(routingHubContext.persona_variant)
  };
  // Optional passthrough: present in the output only when the caller supplied it (the real hub snapshot
  // always does). A caller that omits it keeps the pre-gate shape unchanged, and every reader treats an
  // absent value as the fail-closed empty unlock set.
  if (hasOwn(routingHubContext, 'unlocked_gated_destination_ids')) {
    normalized.unlocked_gated_destination_ids = normalizeUnlockedGatedDestinationIds(routingHubContext.unlocked_gated_destination_ids);
  }
  // Optional passthrough: present in the output only when the caller supplied it (the real hub snapshot
  // always does). Absent keeps the pre-arena shape unchanged and renders no 闘技会 仕組み line.
  if (hasOwn(routingHubContext, 'arena_context')) {
    normalized.arena_context = normalizeArenaContext(routingHubContext.arena_context);
  }
  // Optional passthrough: present in the output only when the caller supplied it (the real hub snapshot always
  // does). Absent keeps the pre-cradle shape unchanged and renders no 星の揺り籠 line, so persisted hub
  // conversations started before this field keep continuing without a 409.
  if (hasOwn(routingHubContext, 'star_cradle_context')) {
    normalized.star_cradle_context = normalizeStarCradleContext(routingHubContext.star_cradle_context);
  }
  // Optional passthrough: present in the output only when the caller supplied it (the real hub snapshot always
  // does). Absent renders no 直近の外出 line.
  if (hasOwn(routingHubContext, 'pre_entry_visit_context')) {
    normalized.pre_entry_visit_context = normalizePreEntryVisitContext(routingHubContext.pre_entry_visit_context);
  }
  for (const key of [
    'recent_conversation_context', 'relationship_context', 'alchemy_context', 'study_circle_context', 'content_result_context',
    'player_money', 'weekly_material_context', 'price_context'
  ]) {
    if (!hasOwn(routingHubContext, key)) throw new Error(`routingHubContext.${key} is required`);
  }
  normalized.recent_conversation_context = normalizeRecentConversationContext(routingHubContext.recent_conversation_context);
  normalized.relationship_context = normalizeRelationshipContext(routingHubContext.relationship_context);
  normalized.alchemy_context = normalizeAlchemyContext(routingHubContext.alchemy_context);
  normalized.study_circle_context = normalizeStudyCircleContext(routingHubContext.study_circle_context);
  normalized.content_result_context = normalizeContentResultContext(routingHubContext.content_result_context);
  normalized.player_money = normalizeMoneyAmount(routingHubContext.player_money, 'routingHubContext.player_money');
  normalized.weekly_material_context = normalizeWeeklyMaterialContext(routingHubContext.weekly_material_context);
  normalized.price_context = normalizePriceContext(routingHubContext.price_context);
  if ((normalized.weekly_material_context === null) !== (normalized.price_context === null)) {
    throw new Error('routingHubContext.weekly_material_context and price_context must both be present or both be null');
  }
  // A returned visit is the latest outing, so the content result before it was already handed over by the hub
  // that sent the player out; both standing as the latest outing is a desync of the snapshot.
  if (normalized.pre_entry_visit_context != null && normalized.content_result_context !== null) {
    throw new Error('routingHubContext holds both a returned pre-entry visit and a content result as the latest outing');
  }
  return normalized;
}

// What a week of practice, a study circle or a dungeon run left in the 主人公, as what they can now do (or do less well)
// than before: one fact for each parameter that moved, told without its name or its amount.
const GROWTH_FACTS = {
  magic: {
    light: { up: '手のひらに出した光が前より長く続く', down: '手のひらに出した光が前より早く消える' },
    dark: { up: '伸ばした影の縁が前よりはっきり定まる', down: '伸ばした影の縁が前よりぼやける' },
    fire: { up: '出した炎が前より揺れずに燃え続ける', down: '出した炎が前より揺れて消えやすい' },
    water: { up: '集めた水が前より長く形を保つ', down: '集めた水が前より早く形を失う' },
    earth: { up: '固めた土が前より強い力に耐える', down: '固めた土が前より欠けやすい' },
    wind: { up: '起こした風が前より狙った向きへ吹く', down: '起こした風が前より狙いから外れる' }
  },
  abilities: {
    strength: { up: '重い物を前より長く支えていられる', down: '重い物を支える腕が前より早く疲れる' },
    agility: { up: '合図を受けてからの踏み出しが前より速い', down: '合図を受けてからの踏み出しが前より遅い' },
    academics: { up: '読んだ内容を前より詰まらずに説明できる', down: '読んだ内容の説明に前より時間がかかる' },
    magical_power: { up: '術を続けて使っても前より息が上がらない', down: '術を続けて使うと前より早く息が上がる' },
    charisma: { up: '話し始めると前より多くの人が耳を傾ける', down: '話している途中で人の目が前より早く離れる' }
  }
};
assertLabelsCover(GROWTH_FACTS.magic, magicParameterDefinitions.map((definition) => definition.key), 'magic growth');
assertLabelsCover(GROWTH_FACTS.abilities, abilityParameterDefinitions.map((definition) => definition.key), 'ability growth');

function renderGrowthFacts(map) {
  const facts = ['magic', 'abilities'].flatMap((group) => Object.entries(map[group])
    .filter(([, amount]) => amount !== 0)
    .map(([key, amount]) => labelFor(GROWTH_FACTS[group], key, `${group} growth`)[amount > 0 ? 'up' : 'down']));
  return facts.length ? facts.join('、') : '前と変わったところはない';
}

// What is done in each practice, by training id. A study circle's theme is one of the same practices.
const PRACTICE_FACTS = {
  physical_drills: '演習場での走り込みと基礎体術',
  library_study: '図書塔での古書と講義ノートの読み込み',
  mana_control: '星灯石を使って魔力の出力を一定に保つ練習',
  elemental_sparring: '炎と石つぶてと影を撃ち合う実戦形式の手合わせ',
  salon_practice: '先輩や同級生を相手にした交渉と発表の練習',
  healing_practice: '光を傷に当てて塞ぐ術の反復',
  shadow_control: '影を薄く伸ばして形を保つ訓練',
  flame_focus: '小さな火球を消さずに保つ練習',
  water_meditation: '水面に魔力を映して呼吸を整える瞑想',
  earth_barrier: '土の壁を素早く立てて保つ演習',
  wind_step: '風を足場にした短い踏み込みの反復',
  ritual_research: '儀式の術式の組み立てを読み解く研究',
  artifact_appraisal: '古い魔導具の紋様を読み解く演習',
  barrier_weaving: '透明な結界の糸を重ねて衝撃を受け止める実習',
  broom_flight: '箒での低空旋回と急停止の反復',
  familiar_bonding: '小さな使い魔と合図を交わす練習',
  potion_brewing: '薬草と魔力水を温度を見ながら煎じる実習',
  rune_calligraphy: '光るインクで古代ルーンを書き写す鍛錬',
  spirit_listening: '薄暗い静室で精霊の声を聴き分ける訓練',
  star_observation: '天文塔で星図と魔力の満ち引きを照合する観測'
};
assertLabelsCover(PRACTICE_FACTS, trainingDefinitions.map((definition) => definition.id), 'practice');

// The week's practices in the order they were first done, each with the days it was done on.
function renderPractices(trainings) {
  const daysById = new Map();
  for (const entry of trainings) daysById.set(entry.training_id, [...(daysById.get(entry.training_id) ?? []), entry.day_name]);
  return [...daysById].map(([id, days]) => `${days.join('・')}に${labelFor(PRACTICE_FACTS, id, 'practice')}`).join('、');
}

function renderPartnerFacts({ character_name: name, character_facts: facts }) {
  return `  - ${name}は${facts}`;
}

export function renderRecentConversationContext(context, personaName) {
  if (!context) return [];
  if (context.kind === 'no_new_conversation') {
    return [`- 直近の行き先での会話: 新しい会話はなく、${personaName}が覗ける新しい記憶はない。`];
  }
  if (context.kind === 'lounge_conversation') {
    const roster = context.participants.map((participant) => participant.character_name).join('・');
    const memoryLines = context.memories.map((memory) => {
      const memoryText = memory.memory_text === null ? LOUNGE_MISSING_MEMORY_TEXT : memory.memory_text;
      return `  - ${memory.character_name}と主人公の談話室での会話で${personaName}が覗ける一番新しい記憶: ${memoryText}`;
    });
    return [
      `- 直近の行き先での会話: ${roster}と主人公の談話室での複数人談話。`,
      ...context.participants.map(renderPartnerFacts),
      ...memoryLines
    ];
  }
  const head = `- 直近の行き先での会話: ${context.character_name}との会話。`;
  const facts = renderPartnerFacts(context);
  if (context.kind === 'conversation_without_memory') {
    return [head, facts, '  - その会話で新しい記憶は生まれていない。'];
  }
  return [head, facts, `  - ${personaName}が覗ける一番新しい記憶: ${context.memory_text}`];
}

// What a finished craft is like to hold and look at, by the closed equipment vocabulary: the form, what its material does,
// and how finely it is finished. The material's rarity is told by the dungeon floors it comes from.
const CRAFT_WEAPON_LABELS = { sword: '剣', staff: '杖', short_rod: '短杖' };
const CRAFT_FORMS = {
  weapon: (detail) => labelFor(CRAFT_WEAPON_LABELS, detail.weapon_type, 'craft weapon'),
  amulet: () => '護符'
};
const CRAFT_MATERIAL_FACTS = {
  light: '暗がりに置くと淡く光る',
  dark: '明るい所へ出しても表が黒いままに見える',
  fire: '手をかざすと熱が伝わる',
  water: '触れると冷たく、表がかすかに湿っている',
  earth: '見た目よりも重い',
  wind: '見た目よりも軽く、近くの塵がゆっくり動く'
};
const CRAFT_FINISH_FACTS = {
  common: '継ぎ目と磨きにむらが残っている',
  fine: '継ぎ目も磨きもむらなく整っている',
  excellent: '細部まで寸法が揃っている',
  masterwork: '目を近づけても継ぎ目が見つからない'
};
assertLabelsCover(CRAFT_MATERIAL_FACTS, magicParameterDefinitions.map((definition) => definition.key), 'craft material');
assertLabelsCover(CRAFT_FORMS, EQUIPMENT_KINDS, 'craft kind');
assertLabelsCover(CRAFT_WEAPON_LABELS, WEAPON_TYPES, 'craft weapon');
assertLabelsCover(CRAFT_FINISH_FACTS, EQUIPMENT_QUALITIES, 'craft finish');

function assertLabelsCover(labels, keys, what) {
  const labelKeys = Object.keys(labels).sort();
  const canonical = [...keys].sort();
  const matches = labelKeys.length === canonical.length && labelKeys.every((key, index) => key === canonical[index]);
  if (!matches) throw new Error(`content result ${what} labels must cover exactly {${canonical.join(', ')}}: got {${labelKeys.join(', ')}}`);
}

function labelFor(labels, key, what) {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) throw new Error(`content result ${what} is not a known value: ${key}`);
  return labels[key];
}

// How the 主人公 took part in the 闘技会, and how it ended for the side the record follows.
const ARENA_ENTRY_FACTS = {
  solo: '主人公が一人で出場した', pair: '主人公が相棒と二人で出場した', spectate: '主人公は出場せず、相棒の出場を客席から見た'
};
const ARENA_OUTCOME_FACTS = {
  champion: '優勝した', eliminated: '途中で敗退した', spectated_champion: '相棒が優勝した', spectated_eliminated: '相棒は途中で敗退した'
};

// What a lost match did to one opponent: felled, brought down to the HP it ended on, or (about) unhurt.
function renderArenaOpponentLeft(fighter) {
  if (fighter.hp === 0) return `${fighter.name}を倒し`;
  const level = arenaHpLevelLabel(fighter);
  return level.startsWith('残り') ? `${fighter.name}の体力を${level}まで減らし` : `${fighter.name}の体力は${level}のままで`;
}

// How the 主人公's side (the バディー in a spectated tournament) fought its last match, as one sentence. A lost match says how
// far the opponents were driven, a won one how much the own side had left. What was seen in the ring follows it.
function renderArenaLastMatch({ mode, outcome, last_match: lastMatch }) {
  const { own, opponents, rounds } = lastMatch;
  const won = outcome === 'champion' || outcome === 'spectated_champion';
  const faced = opponents.map((fighter) => `${fighter.name}（${fighter.standing}）`).join('と');
  const attacks = own.map((fighter) => (
    fighter.hits > 0 ? `${fighter.name}は攻撃を${fighter.hits}回当て` : `${fighter.name}は攻撃を一度も当てられず`
  )).join('、');
  const hitsTaken = opponents.reduce((total, fighter) => total + fighter.hits, 0);
  const taken = hitsTaken > 0 ? `相手の攻撃を${hitsTaken}回受け` : '相手の攻撃を一度も受けず';
  // Only the 主人公 can use the revive, and only on the fallen partner.
  const revive = lastMatch.revive_used ? `、途中で倒れた${own[1].name}が一度復帰し` : '';
  // The losing side still stands only when the round cap settled the match by the remaining HP.
  const settled = (won ? opponents : own).some((fighter) => fighter.hp > 0)
    ? `攻防を${rounds}巡重ねても決着がつかずに残りの体力の差で` : `攻防を${rounds}巡重ねた末に`;
  const seen = renderArenaObservedFacts({
    own: own.map((fighter) => ({ ...fighter, label: fighter.name })),
    opponents: opponents.map((fighter) => ({ ...fighter, label: fighter.name })),
    won,
    decidingBlow: lastMatch.deciding_blow
  });
  const ring = seen.length ? `試合場で見えたこと: ${seen.join('。')}。` : '';
  const subject = mode === 'spectate' ? `相棒の${own[0].name}の最後の一戦は` : '最後の一戦は';
  const head = `${subject}${lastMatch.round_label}で、${faced}を相手に、${attacks}`;
  if (won) {
    const left = own.map((fighter) => (fighter.hp > 0 ? `${fighter.name}の体力は${arenaHpLevelLabel(fighter)}` : `${fighter.name}は倒れていた`)).join('、');
    return `${head}、${taken}${revive}、${settled}勝った（決着のとき、${left}）。${ring}`;
  }
  const driven = opponents.map(renderArenaOpponentLeft).join('、');
  return `${head}、${driven}${driven.endsWith('し') ? 'たが' : ''}、${taken}${revive}、${settled}敗れた。${ring}`;
}

function craftForm(piece) {
  return labelFor(CRAFT_FORMS, piece.kind, 'craft kind')(piece);
}

// One workshop piece by its form and name, and the companion it is lent to.
function workshopPieceName(piece) {
  return `${craftForm(piece)}「${piece.name}」${piece.lent_to === null ? '' : `（いまは${piece.lent_to}に貸している）`}`;
}

// What the 主人公 did to one piece in the workshop.
const WORKSHOP_ACTION_FACTS = {
  crafted: (piece) => `${workshopPieceName(piece)}を新しく作った`,
  reforged: (piece) => `前から持っている${workshopPieceName(piece)}を打ち直した`
};

// Every piece of one workshop stay in order, then what the last of them is made of and how it came out.
function renderWorkshopPieces(pieces) {
  const worked = pieces.map((piece) => labelFor(WORKSHOP_ACTION_FACTS, piece.action, 'workshop action')(piece)).join('。続けて、');
  const last = pieces.at(-1);
  return `${worked}。「${last.name}」は、${renderCraftedPiece(last)}`;
}

// A finished craft by what it is made of and how it came out. Its own name is told by the caller; its flavor is prose, not
// a fact of the week, so it is left out.
function renderCraftedPiece(detail) {
  const form = craftForm(detail);
  const floors = dungeonMaterialBands().filter((band) => band.tier === detail.tier).map(renderFloorBand).join('と');
  if (!floors) throw new Error(`content result craft material has no dungeon floor: tier ${detail.tier}`);
  return `ダンジョンの${floors}で採れるのと同じ素材を使った${form}で、${labelFor(CRAFT_MATERIAL_FACTS, detail.element, 'craft material')}。${labelFor(CRAFT_FINISH_FACTS, detail.quality, 'craft finish')}`;
}

export function renderContentResultContext(context) {
  if (!context) return [];
  const { record } = context;
  if (record.kind === 'training') {
    const { outcome, trainings, parameter_deltas: deltas } = record.detail;
    if (trainings.length === 0) return ['- 直近コンテンツ結果: 鍛錬の一週間を、何もせずに休んだ。'];
    return [
      `- 直近コンテンツ結果: 鍛錬の一週間。${renderPractices(trainings)}に取り組んだ。${outcome === 'skipped' ? '残りの日は休んだ。' : ''}週を終えての手応え: ${renderGrowthFacts(deltas)}。`
    ];
  }
  if (record.kind === 'errand') {
    const client = record.detail.client_display_name;
    return record.detail.achieved
      ? [`- 直近コンテンツ結果: 依頼（${record.detail.title}）を達成。依頼主: ${client}。報酬: ${record.detail.reward_money}G。`]
      : [`- 直近コンテンツ結果: 依頼（${record.detail.title}）を達成できずに終了。依頼主: ${client}。報酬なし。`];
  }
  if (record.kind === 'alchemy') {
    return [
      `- 直近コンテンツ結果: 調合で「${record.detail.name}」（${alchemyCategoryLabel(record.detail.category)}）を${record.detail.quantity}つ仕上げた。`
    ];
  }
  if (record.kind === 'study_circle') {
    const activity = `${record.detail.host_display_name}が開いた研究会で、${labelFor(PRACTICE_FACTS, record.detail.theme_id, 'practice')}に取り組んだ`;
    return record.detail.achieved
      ? [`- 直近コンテンツ結果: ${activity}。課題をやり遂げた。手応え: ${renderGrowthFacts(record.detail.parameter_deltas)}。活動助成金: ${record.detail.reward_money}G。`]
      : [`- 直近コンテンツ結果: ${activity}。課題はやり遂げられずに終わった。`];
  }
  if (record.kind === 'workshop') {
    return [
      `- 直近コンテンツ結果: 工房で、${renderWorkshopPieces(record.detail.pieces)}。`
    ];
  }
  if (record.kind === 'library') {
    const books = record.detail.books.map((book) => `『${book.title}』（${book.category}）`).join('、');
    return [
      `- 直近コンテンツ結果: 大書庫で読書。読んだ本: ${books}。`
    ];
  }
  if (record.kind === 'homunculus') {
    const child = `${context.atelier_child_label}の${record.detail.display_name}`;
    if (record.detail.action === 'created') {
      return [`- 直近コンテンツ結果: 錬成室で${child}を錬成した。`];
    }
    if (record.detail.action === 'conversation') {
      return [`- 直近コンテンツ結果: 錬成室で${child}と言葉を交わした。`];
    }
    return [`- 直近コンテンツ結果: 錬成室で${child}と別れを告げた。銘: ${record.detail.epitaph}。`];
  }
  if (record.kind === 'arena') {
    const entry = labelFor(ARENA_ENTRY_FACTS, record.detail.mode, 'arena entry');
    const outcome = labelFor(ARENA_OUTCOME_FACTS, record.detail.outcome, 'arena outcome');
    const materials = record.detail.materials.length
      ? record.detail.materials.map((material) => `${material.display_name}×${material.quantity}`).join('、')
      : 'なし';
    return [
      `- 直近コンテンツ結果: 闘技会。${entry}。${record.detail.wins}勝して${outcome}。賞金${record.detail.prize_money}G。獲得素材: ${materials}。${renderArenaLastMatch(record.detail)}`
    ];
  }
  if (record.kind === 'auction') {
    const lotLines = record.detail.lots.map((lot) => {
      if (lot.result === 'won_by_player') return `「${lot.item_name}」を${lot.price}Gで自分が落札`;
      if (lot.result === 'won_by_other') return `「${lot.item_name}」は${lot.winner_display_name}が${lot.price}Gで落札`;
      return `「${lot.item_name}」は流札`;
    });
    const won = record.detail.lots.filter((lot) => lot.result === 'won_by_player');
    const wonSummary = won.length
      ? `自分の落札品: ${won.map((lot) => `「${lot.item_name}」`).join('、')}`
      : '自分の落札品: なし';
    // The house lots come first, then what the player put up, then what the player bought: the two 自分の labels keep
    // the player's sale and purchase apart.
    const ownSummary = `${renderAuctionConsignment(record.detail.consignment)}${wonSummary}`;
    if (record.detail.outcome === 'left_early') {
      // 途中退席: only the resolved lots are listed; the unheld lots were never put up, so they are not named.
      const heading = lotLines.length
        ? `競売場（会場の全${AUCTION_WEEKLY_LOT_COUNT}ロット中${lotLines.length}ロットが決着したところで途中退席）。${lotLines.join('。')}。`
        : `競売場（会場の全${AUCTION_WEEKLY_LOT_COUNT}ロットのうち一つも決着しないうちに途中退席）。`;
      return [`- 直近コンテンツ結果: ${heading}${ownSummary}。`];
    }
    return [
      `- 直近コンテンツ結果: 競売場（会場の全${record.detail.lots.length}ロット）。${lotLines.join('。')}。${ownSummary}。`
    ];
  }
  if (record.kind === 'lounge') {
    const names = record.detail.participants.map((participant) => participant.character_name).join('・');
    return [
      `- 直近コンテンツ結果: 談話室で${names}と車座になって語らった。`
    ];
  }
  if (record.kind === 'concert_hall') {
    const titles = record.detail.pieces.map((piece) => `〈${piece.title}〉（${piece.direction_label}）`).join('、');
    return [
      `- 直近コンテンツ結果: 先週は奏楽堂で楽師に曲を作ってもらい、${titles}を奏でた。`
    ];
  }
  if (record.kind === 'dungeon') {
    const outcomeLabels = {
      cleared: '踏破',
      retreated: '撤退',
      dead: '全滅'
    };
    const companionName = context.companion ? context.companion.display_name : 'なし';
    return [
      `- 直近コンテンツ結果: ダンジョン（${outcomeLabels[record.detail.outcome] ?? record.detail.outcome}）。${record.detail.max_floors}階まであるうちの${record.detail.floor_reached}階まで進んだ。持ち帰った手応え: ${renderGrowthFacts(record.detail.applied_gains)}。同行者: ${companionName}。倒した敵: ${renderDungeonDefeatedEnemies(record.detail.defeated_enemies, context.companion)}。`
    ];
  }
  // The record is already validated against the closed content-result vocabulary
  // upstream (validateRoutingContentResult), and every kind that reaches the hub
  // renderer has an explicit branch above. A kind with no branch here is a desync
  // (e.g. a content result that should have been gated out of the hub context but
  // was not), so fail fast instead of silently mis-rendering it as another kind.
  throw new Error(`routing content result render has no branch for kind: ${record.kind}`);
}

// The enemies one dungeon run defeated, each with its count and who defeated it (主人公 or the companion's name);
// 0体 when the run defeated none.
function renderDungeonDefeatedEnemies(defeatedEnemies, companion) {
  if (defeatedEnemies.length === 0) return '0体';
  return defeatedEnemies.map((entry) => {
    if (entry.by === 'companion' && !companion) throw new Error('a dungeon defeat by the companion requires the companion summary');
    const defeater = entry.by === 'player' ? '主人公' : companion.display_name;
    return `${entry.name}×${entry.count}（${defeater}が倒した）`;
  }).join('、');
}

function routingDestinationLabel(destinationId) {
  const destination = routingDestinations.find((entry) => entry.id === destinationId);
  if (!destination) throw new Error(`pre-entry visit destination has no routing destination: ${destinationId}`);
  return destination.label;
}

// The latest outing when the player came back without entering: where they went, that the week was given back,
// and on the academy map what they gathered where and what they bought or sold at the shop. One line.
export function renderPreEntryVisitContext(visit) {
  if (!visit) return [];
  const label = routingDestinationLabel(visit.destination_id);
  if (visit.destination_id !== 'academy-map') {
    return [`- 直近の外出: ${label}へ向かったが、中身には入らずにこの部屋へ戻ってきた（この外出で週は使っていない）。`];
  }
  const gathered = visit.gathered.length
    ? visit.gathered.map((entry) => {
      const place = academyMapPlaceOfLocation(entry.location_id);
      return `${place.region_label}の${place.display_name}（${entry.point_name}）で${entry.item_name}×${entry.quantity}`;
    }).join('、')
    : 'なし';
  const bought = visit.trades.filter((entry) => entry.action === 'buy').map((entry) => `${entry.item_name}×${entry.quantity}`);
  const sold = visit.trades.filter((entry) => entry.action === 'sell').map((entry) => `${entry.item_name}×${entry.quantity}`);
  return [
    `- 直近の外出: ${label}へ出かけ、人と会話を始めずにこの部屋へ戻ってきた（この外出で週は使っていない）。採取: ${gathered}。購買で買った品: ${bought.length ? bought.join('、') : 'なし'}。購買で売った品: ${sold.length ? sold.join('、') : 'なし'}。`
  ];
}

// The player's own consignment as one sentence (empty when nothing of theirs resolved). An item name that carries its
// own 「」 (a named creature) is quoted with 『』.
function renderAuctionConsignment(consignment) {
  if (consignment === null) return '';
  const name = /[「」]/.test(consignment.item_name) ? `『${consignment.item_name}』` : `「${consignment.item_name}」`;
  return consignment.result === 'won_by_other'
    ? `自分の出品: ${name}が${consignment.winner_display_name}に${consignment.price}Gで落札された。`
    : `自分の出品: ${name}は買い手がつかず流札し、手元に戻った。`;
}

const ALCHEMY_CATEGORY_LABELS = Object.freeze({
  gift: '人に贈る品',
  ally_boost: '仲間に飲ませる薬',
  self_boost: '自分で飲む薬',
  dungeon_consumable: 'ダンジョンへ持ち込む品',
  product: '売って金に換える品'
});

function alchemyCategoryLabel(category) {
  const label = ALCHEMY_CATEGORY_LABELS[category];
  if (!label) throw new Error(`unknown alchemy content result category: ${category}`);
  return label;
}

// The 星の揺り籠 current-status lines (1〜2 of them, or none for an empty garden): one line for what is growing,
// one for what sits caged. Present-tense and disclosure-safe — a pre-reveal individual is named only by its stage
// and seed item, a revealed one by its variety, an adult by its variety and (if it took one) its second form.
function renderStarCradleContext(context) {
  if (!context) return [];
  const growing = [];
  for (const pot of context.pots) {
    growing.push(pot.revealed ? `開花した鉢「${pot.variety_name}」` : `${pot.stage}の鉢（${pot.seed_item_name}）`);
  }
  for (const creature of context.creatures) {
    const named = creature.name ? `「${creature.name}」` : '';
    if (creature.adult) {
      const mutation = creature.mutation_name ? `・${creature.mutation_name}` : '';
      growing.push(`成体${named}（${creature.variety_name}${mutation}）`);
    } else if (creature.revealed) {
      growing.push(`幼体${named}（${creature.variety_name}）`);
    } else {
      growing.push(`${creature.stage}${named}（${creature.seed_item_name}）`);
    }
  }
  const caged = context.caged.map((instance) => {
    const mutation = instance.mutation_name ? `・${instance.mutation_name}` : '';
    return `${instance.name ? `「${instance.name}」` : '名無し'}（${instance.variety_name}${mutation}）`;
  });
  const lines = [];
  if (growing.length) lines.push(`- 星の揺り籠で育っているもの: ${growing.join('、')}。`);
  if (caged.length) lines.push(`- 星の揺り籠の籠入りの生き物: ${caged.join('、')}。`);
  return lines;
}

function renderMoney(amount) {
  return `${amount.toLocaleString('en-US')} G`;
}

function renderMoneyRange({ min, max }) {
  return `${min.toLocaleString('en-US')}〜${renderMoney(max)}`;
}

function renderMaterialTier(tier) {
  return `第${tier}階級`;
}

// The dungeon's floor bands, each with the tier of magic material its enemies drop, read off the drop rule itself.
function dungeonMaterialBands() {
  const bands = [];
  for (let floor = 1; floor <= MAX_FLOORS; floor += 1) {
    const tier = tierForFloor(floor);
    const band = bands.at(-1);
    if (band?.tier === tier) band.last = floor;
    else bands.push({ tier, first: floor, last: floor });
  }
  return bands;
}

function renderFloorBand({ first, last }) {
  return first === last ? `${first}階` : `${first}〜${last}階`;
}

// The player's money and the week's magic materials, in the current-status lines. A material no gathering point
// supplies this week is told with whether the shop has it and the dungeon floors that drop its tier.
function renderWeeklyEconomyContext({ player_money: playerMoney, weekly_material_context: materials }) {
  const gatheringTier = renderMaterialTier(WEEKLY_GATHERING_MATERIAL_TIER);
  const gathering = materials.gathering
    .map((entry) => `${entry.region_name}の${entry.location_name}（${entry.point_name}）で${entry.material_name}`)
    .join('、');
  const shopNames = new Set(materials.shop.map((entry) => entry.material_name));
  const absent = materials.absent_gathering_material_names
    .map((name) => `${name}（今週の購買に${shopNames.has(name) ? '並ぶ' : 'も無い'}）`)
    .join('、');
  const gatheringTierFloors = dungeonMaterialBands()
    .filter((band) => band.tier === WEEKLY_GATHERING_MATERIAL_TIER)
    .map(renderFloorBand)
    .join('、');
  const shop = materials.shop
    .map((entry) => `${entry.material_name}（${renderMaterialTier(entry.tier)}・${renderMoney(entry.buy_price)}）`)
    .join('、');
  return [
    `- 主人公の所持金: ${renderMoney(playerMoney)}`,
    `- 今週採取できる${gatheringTier}の魔力素材: ${gathering}。今週はどの採取の地点にも無い${gatheringTier}の魔力素材: ${absent}。ダンジョンでは${gatheringTierFloors}の敵が落とす。`,
    `- 今週の購買に並ぶ魔力素材: ${shop}。`
  ];
}

function renderDungeonMaterialFacts() {
  const bandTexts = dungeonMaterialBands().map((band) => (
    `${renderFloorBand(band)}${band.last === MAX_FLOORS ? 'とボス' : ''}は${renderMaterialTier(band.tier)}`
  ));
  return `敵が落とす魔力素材は、${bandTexts.join('、')}。${MILESTONE_FLOORS.join('階と')}階を除く階にまれに出る光る個体は、階層帯の1段上の階級を落とす。`;
}

function renderRelationshipContext(context) {
  if (!context) return [];
  const buddy = context.buddy ? context.buddy.display_name : 'なし';
  const enemies = context.enemies.length
    ? context.enemies.map((enemy) => enemy.display_name).join('、')
    : 'なし';
  return [
    `- 現在の相棒: ${buddy}`,
    `- 現在のライバル: ${enemies}`
  ];
}

function contentResultTopicText(context) {
  const lines = renderContentResultContext(context);
  if (lines.length !== 1) throw new Error('routing opening smalltalk content result context is required');
  return lines[0].replace(/^- /, '');
}

function preEntryVisitTopicText(visit) {
  const lines = renderPreEntryVisitContext(visit);
  if (lines.length !== 1) throw new Error('routing opening smalltalk pre-entry visit context is required');
  return lines[0].replace(/^- /, '');
}

// The displayed graduation week (第50週): the hub meets the player on the day of graduation and sends them to no destination.
function isGraduationWeek(weekNumber) {
  return weekNumber >= GRADUATION_ENDING_WEEK;
}

// The graduation day's greeting. The last week's outing is told only by the current-status lines, so the greeting points
// at them, and only when there is one. Whom to end the run with is left to the guide turns that follow.
function buildGraduationDayOpeningGuidance(normalizedRoutingHubContext) {
  const hasRecentOuting = normalizedRoutingHubContext.recent_conversation_context.kind !== 'no_new_conversation'
    || normalizedRoutingHubContext.pre_entry_visit_context != null
    || normalizedRoutingHubContext.content_result_context !== null;
  const recentOutingText = hasRecentOuting
    ? '現在状況にある直近の出来事は、最後の週の思い出として自然に受け止めてから、今日の話へつなげてよい。そこに書かれていない出来事は付け足さない。'
    : '';
  return [
    '出迎えの話題:',
    `- 話題の起点: 今日は第${GRADUATION_ENDING_WEEK}週、主人公が学園で過ごしてきた五十週の締めくくりとなる卒業の日である。この日を迎えた主人公を、自分の言葉で出迎える。${recentOutingText}`,
    '- 共通方針: 今日が卒業の日であることを、主人公に伝わるようにはっきり言う。次の行き先の話はしない。最後の時を共に過ごす相手の名を並べたり、相手を選ぶよう急かしたりせず、主人公の返事を待つ。'
  ].join('\n');
}

export function buildRoutingOpeningGuidance({ state, routingHubContext }) {
  const normalizedRoutingHubContext = normalizeRoutingHubContext(routingHubContext);
  if (normalizedRoutingHubContext === undefined) {
    throw new Error('routingHubContext is required for routing opening guidance');
  }
  if (isGraduationWeek(resolveAcademyWeekNumber(state, { context: 'pre_action' }))) {
    return buildGraduationDayOpeningGuidance(normalizedRoutingHubContext);
  }
  const recent = normalizedRoutingHubContext.recent_conversation_context;
  let topicGuidance;
  if (recent.kind === 'conversation_memory') {
    topicGuidance = `直近会話で残った記憶「${recent.memory_text}」を話題の起点として、その話題から自然に世間話を切り出す。`;
  } else if (recent.kind === 'conversation_without_memory') {
    topicGuidance = `直近に${recent.character_name}との会話があった事実に軽く触れつつ、様子を伺う世間話から入る。新しい記憶は生まれていないため、記憶を捏造しない。`;
  } else if (recent.kind === 'lounge_conversation') {
    const roster = recent.participants.map((participant) => participant.character_name).join('・');
    const memoryClauses = recent.memories.map((memory) => {
      const memoryText = memory.memory_text === null ? LOUNGE_MISSING_MEMORY_TEXT : memory.memory_text;
      return `${memory.character_name}に残った記憶「${memoryText}」`;
    }).join('、');
    topicGuidance = `直近に${roster}との談話室での複数人談話があり、参加者それぞれに新しい記憶が残っている（${memoryClauses}）。この3人分の記憶を並列に話題の起点として、その場の様子を伺う世間話から自然に切り出す。特定の一人分の記憶に偏らず、また記憶本文を捏造しない。`;
  } else if (recent.kind === 'no_new_conversation' && normalizedRoutingHubContext.pre_entry_visit_context != null) {
    topicGuidance = `${preEntryVisitTopicText(normalizedRoutingHubContext.pre_entry_visit_context)}を話題の起点として、自然に世間話を切り出す。`;
  } else if (recent.kind === 'no_new_conversation' && normalizedRoutingHubContext.content_result_context !== null) {
    topicGuidance = `${contentResultTopicText(normalizedRoutingHubContext.content_result_context)}この出来事を話題の起点として、自然に世間話を切り出す。並んだ事実を順に読み上げたり、出来栄えや勝ち負けを採点したりしない。案内人自身の来歴や普段の仕事や気がかりに照らして、どこに目が留まり、何を思い浮かべたかから話す。`;
  } else if (recent.kind === 'no_new_conversation') {
    topicGuidance = '一般的な出迎えとして、体調・気分・近況を伺う世間話から入る。';
  } else {
    throw new Error(`routingHubContext.recent_conversation_context.kind must be one of: ${RECENT_CONVERSATION_CONTEXT_KINDS.join(', ')}`);
  }
  return [
    '出迎えの話題:',
    `- 話題の起点: ${topicGuidance}`,
    `- 共通方針: ${ROUTING_OPENING_SMALLTALK_COMMON_GUIDANCE}`
  ].join('\n');
}

// The graduation guide framing (routing week-50 卒業ガイド). When present it replaces the "行き先を決める"
// framing with a top-priority "誰と学園生活を締めくくるかを決める" directive. The opening has already met the player on
// the day of graduation, so the guide goes on from there: while no partner is chosen she names every candidate and
// herself (案内人自身, an always-available choice) and asks; a clear choice is received without naming them again. She
// explicitly refuses to route to any normal destination. Absent =
// a normal hub turn, so non-guide turns render nothing extra and stay byte-equivalent. personaName is the
// effective variant's proper name (the guide-self option's shown name); it is required whenever the guide
// framing renders, so the presented options never disagree with the closed judgment set.
function renderRoutingGraduationGuideContext(normalizedGuideContext, personaName) {
  if (normalizedGuideContext === undefined) return [];
  if (typeof personaName !== 'string' || !personaName) {
    throw new Error('routing graduation guide framing requires the persona name');
  }
  return [
    '- 卒業ガイド【最優先・今週で唯一の目的】: 今日は第50週、学園生活を締めくくる卒業の日。もう次の行き先を決める週ではない。鍛錬・ダンジョン・依頼・調合・研究会・闘技会・錬成室・学園マップといった通常の行き先へは一切案内しない。誰と最後の時を過ごして学園生活を締めくくるかだけを、主人公と決める。',
    '  - 締めくくりの相手候補:',
    ...normalizedGuideContext.candidates.map((candidate) => `    - ${candidate.display_name}${graduationGuideCandidateNote(candidate)}`),
    `    - ${personaName}（案内人自身。主人公が望めば案内人と締めくくることもできる）`,
    '  - 主人公のことは、すでに卒業の日として出迎えている。その流れを引き継ぎ、今日が卒業の日であることを初めて明かすように説明し直さない。',
    '  - 主人公がまだ相手を決めていないときや、候補にない名を挙げたときは、候補の全員の名を示し、誰と締めくくりたいかを尋ねる。迷っているうちは急かさず会話を続けるが、通常の行き先の話には戻さない。',
    '  - 主人公が候補の誰か、または案内人自身をはっきり選んだときは、ほかの候補を並べ直さず、その選択を受け止める。'
  ];
}

// The academy map facilities whose activity is a destination of its own, from the destinations offered this week. The
// guide and the destination judgment share this rule, so the way there she tells never disagrees with the send-off.
function renderFacilityActivityLine(destinations) {
  const facilities = destinations.filter((destination) => destination.facility);
  if (facilities.length === 0) return [];
  const pairs = facilities.map((destination) => `${destination.facility}は${destination.label}`).join('、');
  return [`  - 施設での活動: ${pairs}の活動の場所。その活動は学園マップを通らず行き先に直接決まる。そこに居る人と1対1で会って話すなら学園マップ。`];
}

export function buildRoutingMetaContext({ state, routingHubContext, routingGraduationGuideContext } = {}) {
  const weekNumber = resolveAcademyWeekNumber(state, { context: 'pre_action' });
  const normalizedRoutingHubContext = normalizeRoutingHubContext(routingHubContext);
  const normalizedGuideContext = normalizeRoutingGraduationGuideContext(routingGraduationGuideContext);
  // The unlocked gated destinations (fail-closed: absent hub context or absent field offers none) drive the
  // same candidate set the destination-selection gate uses, so the catalog Lumi offers and the set she can
  // decide never disagree.
  const unlockedGatedDestinationIds = normalizedRoutingHubContext?.unlocked_gated_destination_ids ?? [];
  const normalizedDestinations = validateRoutingDestinations(
    routingDestinationsForState(state, unlockedGatedDestinationIds)
  );
  const atelierUnlocked = unlockedGatedDestinationIds.includes('homunculus');
  const parameterDefinitions = [...magicParameterDefinitions, ...abilityParameterDefinitions];
  const parameterScale = renderParameterScaleForPrompt();
  const alchemyContext = normalizedRoutingHubContext?.alchemy_context;
  const studyCircleContext = normalizedRoutingHubContext?.study_circle_context;
  const arenaContext = normalizedRoutingHubContext?.arena_context;
  // The week's materials and the price ranges stand on a normal week only: the graduation week's snapshot holds
  // neither, and a guide turn renders none of their lines.
  const priceContext = normalizedGuideContext === undefined ? normalizedRoutingHubContext?.price_context ?? null : null;
  // The current-status lines name the persona (the guide who "peeks" the memory), so they follow the
  // active variant's display name. It is only needed when a hub context is present (the lines render).
  const personaName = normalizedRoutingHubContext
    ? routingPersonaDisplayName(normalizedRoutingHubContext.persona_variant)
    : null;
  const currentContextLines = [
    ...renderRecentConversationContext(normalizedRoutingHubContext?.recent_conversation_context, personaName),
    ...renderPreEntryVisitContext(normalizedRoutingHubContext?.pre_entry_visit_context),
    ...renderContentResultContext(normalizedRoutingHubContext?.content_result_context),
    ...renderRelationshipContext(normalizedRoutingHubContext?.relationship_context),
    ...renderStarCradleContext(normalizedRoutingHubContext?.star_cradle_context),
    ...(priceContext ? renderWeeklyEconomyContext(normalizedRoutingHubContext) : [])
  ];

  // The standing world-law facts every hub conversation carries — 迎え and every weekly turn alike. They name
  // the place (月の文字盤の空間), the persona's memory-peek reach, the load-not-save world rule, and the
  // mid-conversation-abort warning. The persona line follows the active variant's display name (personaName is
  // the resolved name, non-empty whenever a hub context is present), so it never leaves an unresolved token.
  const worldLawLines = personaName ? [
    isGraduationWeek(weekNumber)
      ? '- 今会話しているこの場所は、主人公が週ごとの行き先を決めてきた月の文字盤の空間。卒業の日の今日は、行き先を決める場所ではなく、主人公を学園生活の締めくくりへ送り出す場所'
      : '- 今会話しているこの場所は、その週の行き先を決めるための月の文字盤の空間',
    `- ${personaName}は主人公の一番新しい記憶だけを覗ける`,
    '- 「ロード機能」は世界線を変える機能で、「セーブ機能」はない。常に情報は更新され、過去の特定のタイミングに戻ってやり直す手段はない。',
    '- 会話の途中で不正に終了するとデータ破損・起動不能になる可能性がある'
  ] : [];

  // During a graduation guide turn the destination-selection gate is replaced by the partner-selection
  // judgment (spec C-03), so on week-50+ routing there is no destination path to take. The destination catalog
  // would then be a pure decoy that pulls the guide toward a normal branch, so it is not rendered on guide
  // turns. A normal (guide-absent) hub turn renders it exactly as before (byte-equivalent).
  const destinationCatalogLines = [
    '- 行き先:',
    ...normalizedDestinations.map((destination) => `  - ${destination.label}: ${destination.description}`),
    '- 行き先の仕組み:',
    `  - 鍛錬: ${trainingDefinitions.length}種の鍛錬から選び、週あたり${TRAINING_ACTION_LIMIT}行動で一週間の鍛錬を進める。`,
    `  - ダンジョン: 最大${MAX_FLOORS}層の探索と戦闘を行い、終了時に確定した獲得分だけを持ち帰る。${priceContext ? renderDungeonMaterialFacts() : ''}`,
    `  - 依頼: 学園内外の小さな依頼を1件引き受け、依頼主との会話を経て、終了時に固定の所持金報酬を受け取る。${priceContext ? `報酬は時期に応じて${renderMoneyRange(priceContext.errand_reward)}、序盤は${renderMoneyRange(priceContext.errand_early_reward)}。` : ''}`,
    ...(alchemyContext ? [
      `  - 調合: 常設の全${alchemyContext.recipe_count}種のレシピブックから、素材と所持金を支払えるものを滞在中に何度でも調合し、贈り物・仲間強化薬・自分用強化薬・ダンジョン消耗品・換金品のいずれかのアイテムを得る。${priceContext ? `作る品ごとに素材と費用${renderMoneyRange(priceContext.alchemy_cost)}がかかる。` : ''}`
    ] : []),
    ...(studyCircleContext ? [
      `  - 研究会: 全${studyCircleContext.theme_count}種のテーマから週${studyCircleContext.weekly_offer_count}件のオファーを見て1件を選び、主催キャラクターと会話する。${priceContext ? renderStudyCircleReward({
        early: priceContext.study_circle_early_reward,
        middle: priceContext.study_circle_middle_reward,
        late: priceContext.study_circle_late_reward
      }) : ''}`
    ] : []),
    ...(arenaContext ? [
      `  - 闘技会: 週替わりの${arenaContext.bracket_size}枠シングルエリミネーショントーナメントに、一人・二人（主人公＋バディー）・バディー観戦のいずれかで出場する。実戦の戦闘で勝ち抜いた数に応じて賞金とダンジョン素材を得る。`
    ] : []),
    ...(atelierUnlocked ? [
      `  - 錬成室: ${renderHomunculusSynthesisCost()}同時に持てるのは3体まで。生まれた子は錬成室に住み、会いに行って言葉を交わせる。`,
      '  - ホムンクルスの入手: 錬成室での錬成のほか、競売場で生き物の品を落札して迎えることもできる。落札した生き物も錬成室に住み、錬成した子と合わせて同時に持てるのは3体まで。'
    ] : []),
    ...(priceContext ? [
      `  - 工房: 作成には属性の素材に加えて費用${renderMoneyRange(priceContext.workshop_cost)}がかかる。`,
      `  - 競売場: 全${AUCTION_WEEKLY_LOT_COUNT}品。開始値は${renderMoneyRange(priceContext.auction_initial_price)}、最低入札額は開始値に増分${renderMoneyRange(priceContext.auction_min_increment)}を足した額。手持ちの装備・持ち物・籠入りの生き物を1品出品できる。入札せずに見送ることも途中で席を立つこともできる。`,
      `  - 学園マップの購買: 常設品は${renderMoneyRange(priceContext.shop_fixed_price)}、週替わりの魔力素材は${normalizedRoutingHubContext.weekly_material_context.shop.map((entry) => renderMoney(entry.buy_price)).join('と')}。手持ちの品を売れる。`
    ] : []),
    ...renderFacilityActivityLine(normalizedDestinations),
    '  - 学園マップ: この部屋には地図を開く手段が無い。この部屋での会話で行き先が学園マップに決まると地図が開き、週が1つ進む。地図で人と会話を始めずにこの部屋へ戻ると、進んだ週は戻る。',
    '  - 星の揺り籠: 行き先ではなく、この部屋の左上に漂う天球儀のこと。主人公が天球儀に触れると小さな箱庭が開き、種と球根は鉢に植え、卵は巣に置ける。週が進むうちに育ち、何が咲き何が孵るかは育つまで誰にも分からない。部屋を出ずにいつでも覗けて、週は進まない。',
    // Until the 錬成室 is unlocked its existence and threshold stay hidden (the gate is fail-closed), so the guide
    // carries only the world/knowledge-state fact that no such facility is open and she does not know the details.
    ...(atelierUnlocked ? [] : [
      '- 現在利用できる学園施設は提示されている行き先一覧がすべてであり、ホムンクルスの製法やそのための特別な施設については現段階では開かれておらず案内人も詳細を知らない。'
    ])
  ];

  return [
    '案内人の部屋での会話の前提:',
    `- 週進行: 現在は第${weekNumber}週。行き先が確定した時点で即1週進む（各行き先の説明で週を進めないと明記されたものを除く）。`,
    `- 卒業: 第${GRADUATION_ENDING_WEEK}週に卒業を迎える。`,
    ...worldLawLines,
    ...renderRoutingGraduationGuideContext(normalizedGuideContext, personaName),
    ...(normalizedGuideContext === undefined ? destinationCatalogLines : []),
    ...(currentContextLines.length ? [`- ${personaName}が参照できる現在状況:`, ...currentContextLines] : []),
    '- パラメーター仕様:',
    `  - 全${parameterDefinitions.length}項目。数値範囲は${parameterScale}で、大きいほどその能力が高い。`,
    '  - 魔法習熟度:',
    ...magicParameterDefinitions.map(renderParameterMeaning),
    '  - 基礎能力:',
    ...abilityParameterDefinitions.map(renderParameterMeaning)
  ].join('\n');
}

export function buildRoutingPromptSceneFields({ state, routingHubContext, routingGraduationGuideContext }) {
  return {
    location_name: ROUTING_HUB_LOCATION_NAME,
    visible_situation: ROUTING_HUB_VISIBLE_SITUATION,
    prompt_tail_context: buildRoutingMetaContext({ state, routingHubContext, routingGraduationGuideContext })
  };
}

// The stage descriptor embedded in every conversation-finalization / post-processing prompt (memory,
// skill, work_record, money, affinity, stage/event-flag judgments), so the generating model writes for the
// correct 舞台. Three shapes:
// - routing hub: not a field location. The record carries source_type 'routing_hub' and the canonical hub
//   scene (the same location_name + visible_situation constants the live hub prompt uses, so stage never
//   drifts) in place of a field location_id / time_slot.
// - injected-scene sessions (dungeon / errand / study circle): not field locations either, and their 舞台 is
//   dynamic per session, so the record itself carries that session's location_name / visible_situation (stamped
//   at record time from the injected scene); this reads them straight back. A record of one of these
//   source_types missing that scene is a defect — fail fast, do not degrade.
// - everything else (field / event / new_game / graduation_ending / ...): a field-anchored session carries its
//   location_id / time_slot exactly as before, so those records render byte-for-byte unchanged.
// The field location_id / time_slot are legitimately absent for hub / injected-scene records —「該当しない」, the
// same "absent = not this kind" schema meaning materials use for element/tier.
export function conversationFinalizationStageFields(conversation) {
  if (conversation.source_type === ROUTING_HUB_SOURCE_TYPE) {
    return {
      source_type: ROUTING_HUB_SOURCE_TYPE,
      location_name: ROUTING_HUB_LOCATION_NAME,
      visible_situation: ROUTING_HUB_VISIBLE_SITUATION
    };
  }
  if (INJECTED_SCENE_SOURCE_TYPES.has(conversation.source_type)) {
    if (typeof conversation.location_name !== 'string' || !conversation.location_name.trim()) {
      throw new Error(`${conversation.source_type} conversation record must carry a non-empty location_name for finalization`);
    }
    if (typeof conversation.visible_situation !== 'string') {
      throw new Error(`${conversation.source_type} conversation record must carry a visible_situation string for finalization`);
    }
    return {
      source_type: conversation.source_type,
      location_name: conversation.location_name,
      visible_situation: conversation.visible_situation
    };
  }
  return {
    source_type: conversation.source_type,
    location_id: conversation.location_id,
    time_slot: conversation.time_slot
  };
}
