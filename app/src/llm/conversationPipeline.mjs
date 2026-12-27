import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildCharacterPrompt } from './promptBuilder.mjs';
import {
  buildConversationActorContextSnapshot,
  normalizeConversationActorContext
} from './conversationActorContext.mjs';
import { appendWeeklyActivityFacts } from '../weeklyActivityFacts.mjs';
import { buildContinuityPromptContext, mergeWorkRecordsById } from './continuityPromptContext.mjs';
import { carrySpeechSamples, readSpeechSamples, speechSamplesOfConversation, speechSamplesPath, speechSamplesSnapshot } from './speechSamples.mjs';
import { buildMentionedCharacterFacts } from './mentionedCharacterFacts.mjs';
import { faceExpressionChoicesText, faceExpressionSet } from '../faceExpressions.mjs';
import { buildDungeonCompanionPromptTailContext, buildDungeonMilestoneSituation } from '../dungeon/dungeonEngine.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import {
  applyUnconsumedRoutingConversationPointerToState,
  buildRoutingOpeningGuidance,
  buildRoutingPromptSceneFields,
  clearUnconsumedRoutingConversationPointerInState,
  conversationFinalizationStageFields,
  DUNGEON_SOURCE_TYPE,
  ELIGIBLE_HUB_POINTER_SOURCE_TYPES,
  INJECTED_SCENE_SOURCE_TYPES,
  normalizeRoutingHubContext,
  ROUTING_HUB_SOURCE_TYPE
} from '../routingMetaContext.mjs';
import { buildRoutingPersona, readRoutingPersonaKnownPlayerName, ROUTING_PERSONA_KNOWN_PLAYER_NAME_KEY, routingPersonaDisplayName, ROUTING_PERSONA_CHARACTER_ID, withRoutingPersonaKnownPlayerName } from '../routingPersona.mjs';
import { graduationConversationWeekContext, isGraduationEndingContext, resolveAcademyWeekNumber } from '../graduationEnding.mjs';
import {
  buildRoutingDestinationNarration,
  parseRoutingDestinationAnswer
} from '../routingDestinations.mjs';
import { routingDestinationChoicesForState } from '../routingDestinationSelection.mjs';
import { rememberAcademyMapConversationStart } from '../routingUnstartedWeek.mjs';
import {
  buildGraduationGuideSelectionNarration,
  normalizeRoutingGraduationGuideContext,
  parseGraduationGuideSelectionAnswer
} from '../routingGraduationGuide.mjs';
import { loadWorldSettings } from '../worldSettings.mjs';
import { LLM_EMPTY_UTTERANCE_ERROR_CODE } from './lmStudioClient.mjs';
import { validateConversationRecordUpdates } from './validator.mjs';
import {
  applyAcceptedStageFlags,
  collectAcceptedStageFlagRewards,
  defaultStageFlagJudgmentProvider,
  judgeStageFlagsAfterConversation
} from '../stageFlags.mjs';
import {
  applyAcceptedEventCompletions,
  applyAcceptedEventFlags,
  applyAcceptedEventParticipantOverrides,
  defaultEventCompletionJudgmentProvider,
  defaultEventFlagJudgmentProvider,
  defaultEventParticipantOverrideJudgmentProvider,
  judgeEventCompletionsAfterConversation,
  judgeEventFlagsAfterConversation,
  judgeEventParticipantOverridesAfterConversation
} from '../eventFlags.mjs';
import { applyPlayerMoneyDelta, grantInventoryRewards, loadHandoverCandidates } from '../economy.mjs';
import { selectRandomLocationSituation } from '../fieldRuntime.mjs';
import { captureSave } from '../server/conversationTurnExclusion.mjs';
import { createStorageApi } from '../storage.mjs';
import { removePendingFinalizationInState, runOutsideRoutingReadScope, trackFinalization } from '../routingFinalizeQueue.mjs';
import {
  normalizeDialogueActorFlagsFile,
  normalizeDialogueActorSkillsFile,
  resolveDialogueActor
} from './dialogueActor.mjs';
import {
  BUDDY_AFFINITY_DELTA,
  ENEMY_AFFINITY_DELTA,
  applyCharacterAffinityDelta,
  parseAffinityDeltaAnswer
} from '../affinityState.mjs';
import { applyHomunculusAffinityDelta } from '../homunculusAffinity.mjs';
import { isSelectableCharacterId } from '../characterCatalog.mjs';
import { isHomunculusIdFormat } from '../companionRoster.mjs';
import {
  loadMpReserveSurface,
  mpReservePercentFor,
  parseMpReservePercentAnswer,
  setMpReservePercent
} from '../mpReserve.mjs';
import { CONTINUITY_RECORD_LIMIT, pruneRecordFilesToLimit } from '../continuityRecords.mjs';

const RECALLED_WORK_RECORD_PROMPT_TURNS = 10;
const STAGE_MOVE_AGREEMENT_RECENT_EXCHANGES = 3;
const ALLOWED_FACE_EXPRESSIONS = faceExpressionSet;
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;

function storageFor(root) {
  return createStorageApi({ root });
}

async function readJson(root, relativePath) {
  return storageFor(root).readJson(relativePath);
}

async function readJsonIfExists(root, relativePath) {
  return storageFor(root).readJsonIfExists(relativePath);
}

async function readSkillsFile(root, characterId) {
  const actor = resolveDialogueActor(characterId);
  return normalizeDialogueActorSkillsFile(await readJsonIfExists(root, `${actor.basePath}/skills.json`), actor.id);
}

async function writeJson(root, relativePath, value) {
  await storageFor(root).writeJson(relativePath, value);
}

async function writeText(root, relativePath, value) {
  const fullPath = storageFor(root).resolveWritePath(relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, value, 'utf8');
}

async function listDirEntries(root, relativeDir, suffix) {
  const fullDir = await storageFor(root).resolveReadPath(relativeDir);
  try {
    const entries = await fs.readdir(fullDir);
    return entries.filter((entry) => entry.endsWith(suffix)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function listJson(root, relativeDir) {
  return storageFor(root).listJson(relativeDir);
}

async function listMarkdownRecords(root, relativeDir) {
  return storageFor(root).listMarkdownRecords(relativeDir);
}

export function mergeDialogueActorFlagsIntoState({ state, actor, flagsFile }) {
  const flags = normalizeDialogueActorFlagsFile(flagsFile, actor.id);
  state[actor.stateCollection] ??= {};
  state[actor.stateCollection][actor.id] ??= { flags: {} };
  state[actor.stateCollection][actor.id].flags = {
    ...flags,
    ...(state[actor.stateCollection][actor.id].flags ?? {})
  };
  return state[actor.stateCollection][actor.id].flags;
}

function applyAcceptedFlagToActorState(state, candidate) {
  const next = state;
  const actor = resolveDialogueActor(candidate.character_id);
  next[actor.stateCollection] ??= {};
  next[actor.stateCollection][actor.id] ??= { flags: {} };
  next[actor.stateCollection][actor.id].flags ??= {};
  const actorFlags = next[actor.stateCollection][actor.id].flags;
  if (Object.prototype.hasOwnProperty.call(actorFlags, candidate.flag)) {
    applyFlagUpdate(actorFlags, candidate);
    return next;
  }
  if (Object.prototype.hasOwnProperty.call(next.global_flags ?? {}, candidate.flag)) {
    applyFlagUpdate(next.global_flags, candidate);
    return next;
  }
  throw new Error(`accepted flag is not defined for dialogue actor or global state: ${candidate.flag}`);
}

export async function writeDialogueActorFlagsFromState({ root, state, actorId }) {
  const actor = resolveDialogueActor(actorId);
  const flags = state?.[actor.stateCollection]?.[actor.id]?.flags;
  if (!flags) return;
  await writeJson(root, `${actor.basePath}/flags.json`, flags);
}

export async function pruneFilesToLimit(root, relativeDir, suffix, limit = CONTINUITY_RECORD_LIMIT) {
  return pruneRecordFilesToLimit({ storage: storageFor(root), relativeDir, suffix, limit });
}

function applyFlagUpdate(target, candidate) {
  if (candidate.op === 'set') target[candidate.flag] = candidate.value;
  else if (candidate.op === 'increment') target[candidate.flag] = (Number(target[candidate.flag]) || 0) + candidate.value;
  else throw new Error(`unsupported accepted flag op: ${candidate.op}`);
}

export function applyAcceptedFlags(state, validator) {
  const next = JSON.parse(JSON.stringify(state));
  for (const candidate of validator.accepted_flags) {
    applyAcceptedFlagToActorState(next, candidate);
  }
  return next;
}

// The week a conversation belongs to is fixed at its start (resolveAcademyWeekNumber is the single derivation): a
// routing hub conversation is held before the week's action ('pre_action'), a graduation ending conversation takes
// the graduation week's context, and every other conversation runs inside the week's action ('active_action').
function academyWeekContextForConversationStart({ state, routingHub }) {
  if (routingHub) return 'pre_action';
  if (isGraduationEndingContext(state, null)) return graduationConversationWeekContext(state);
  return 'active_action';
}

function academyWeekSnapshotFromState(state, { routingHub }) {
  const context = academyWeekContextForConversationStart({ state, routingHub });
  return {
    academy_elapsed_weeks_at_start: state.elapsed_weeks,
    academy_week_number: resolveAcademyWeekNumber(state, { context })
  };
}

// An existing conversation carries the week snapshot written at its start; a missing / invalid snapshot is a broken
// record and throws.
function academyWeekSnapshotOfConversation(conversation) {
  const weekNumber = conversation.academy_week_number;
  const elapsedWeeksAtStart = conversation.academy_elapsed_weeks_at_start;
  if (!Number.isInteger(weekNumber) || weekNumber < 1) {
    throw new Error(`conversation ${conversation.id} academy_week_number must be a positive integer: ${JSON.stringify(weekNumber)}`);
  }
  if (!Number.isInteger(elapsedWeeksAtStart) || elapsedWeeksAtStart < 0) {
    throw new Error(`conversation ${conversation.id} academy_elapsed_weeks_at_start must be a non-negative integer: ${JSON.stringify(elapsedWeeksAtStart)}`);
  }
  return { academy_week_number: weekNumber, academy_elapsed_weeks_at_start: elapsedWeeksAtStart };
}

export function renderWorkRecordMarkdown({ id, draft }) {
  if (!Number.isInteger(draft.academy_week_number) || draft.academy_week_number < 1) {
    throw new Error(`work record ${id} academy_week_number must be a positive integer: ${JSON.stringify(draft.academy_week_number)}`);
  }
  return `# ${draft.title}\n\nID: ${id}\n\n## 第${draft.academy_week_number}週のサマリー\n\n${draft.summary}\n`;
}

function clampSentences(text, maxSentences) {
  const source = String(text ?? '').trim();
  if (!source) return source;
  const sentenceMatches = source.match(/[^。.!?！？]+[。.!?！？]+|[^。.!?！？]+$/gu) ?? [];
  return sentenceMatches.slice(0, maxSentences).join('').trim();
}

export function normalizeMemoryRecordForSave({ memoryUpdate, conversation, workRecordId }) {
  const memoryRecord = {
    ...(memoryUpdate.memory_record ?? memoryUpdate),
    visibility: 'character_known',
    source_conversation_id: conversation.id,
    work_record_id: workRecordId
  };
  return { ...memoryRecord, text: clampSentences(memoryRecord.text, 5) };
}

async function defaultChatProvider({ playerInput } = {}) {
  if (playerInput === null) return '……はい。まずはこの場所の様子を、落ち着いて見てみましょう。';
  return '……はい。今の話を手がかりに、目の前の状況から一つずつ確認します。';
}

function makeConversationId(now) {
  const stamp = now.replace(/[^0-9A-Za-z]/g, '').replace(/Z$/, '').slice(0, 18);
  return `conv_${stamp}_${randomUUID().slice(0, 8)}`;
}

function invalidConversationIdError(conversationId) {
  const error = new Error(`invalid conversationId: ${conversationId}`);
  error.code = 'INVALID_CONVERSATION_ID';
  error.errorCode = 'invalid_conversation_id';
  error.statusCode = 400;
  return error;
}

function assertValidConversationId(conversationId) {
  const normalized = String(conversationId ?? '').trim();
  if (!normalized) throw invalidConversationIdError(conversationId);
  if (!CONVERSATION_ID_PATTERN.test(normalized)) throw invalidConversationIdError(conversationId);
  return normalized;
}

// What a caller settles in the same commit as a turn or a finalization, after its state is written: `run` reads and writes
// the save, and `undo` names every file it writes that the turn or the finalization does not. A finalization calls
// `prepare`, when there is one, after its own answers and before the commit, with the memory it is going to keep (or
// null): the place for what the settlement asks the model.
const NO_SETTLEMENT = Object.freeze({ undo: [], run: async () => {} });

function conversationLogPath(conversationId) {
  return `game_data/logs/conversations/${assertValidConversationId(conversationId)}.json`;
}

function firstUserText(conversation) {
  return conversation.messages.find((message) => message.role === 'user')?.content ?? '会話した';
}

function firstAssistantText(conversation) {
  return conversation.messages.find((message) => message.role === 'assistant')?.content ?? 'リナが応答した';
}

export function buildEmotionChoicePrompt({ profile, currentConversation = [], playerInput }) {
  if (!profile?.display_name) throw new Error('profile.display_name is required');
  const conversationText = currentConversation.length === 0 ? '- なし' : currentConversation.map((message) => {
    const speaker = message.role === 'assistant' ? profile.display_name : '主人公';
    return `- ${speaker}: ${message.content}`;
  }).join('\n');
  return [
    `次の主人公の入力を受け取った直後の${profile.display_name}の感情を、顔アイコン用に1つだけ選ぶ。`,
    `使えるexpression: ${faceExpressionChoicesText}`,
    '返答本文はまだ書かない。JSONのexpressionだけを返す。',
    '',
    '直前までの会話:',
    conversationText,
    '',
    `主人公の発言: ${playerInput ?? ''}`
  ].join('\n');
}

export function normalizeEmotionChoice(choice) {
  const rawExpression = typeof choice === 'string' ? choice : choice?.expression ?? choice?.emotion ?? choice?.face_emotion_variant_id;
  const expression = String(rawExpression ?? 'neutral').replace(/^face_/, '');
  const normalized = ALLOWED_FACE_EXPRESSIONS.has(expression) ? expression : 'neutral';
  return { expression: normalized, face_emotion_variant_id: `face_${normalized}` };
}

// The face the reply ends on is judged from the finished reply, like the turn's other judgments: an answer outside the
// expression set fails the turn with INVALID_LLM_END_EMOTION_OUTPUT before anything is persisted.
function parseEndEmotionChoice(choice) {
  const { expression, face_emotion_variant_id } = normalizeEmotionChoice(choice);
  if (choice?.expression !== expression) {
    const error = new Error(`end emotion choice must be one of the face expressions, got ${JSON.stringify(choice)}`);
    error.code = 'INVALID_LLM_END_EMOTION_OUTPUT';
    error.errorCode = 'INVALID_LLM_END_EMOTION_OUTPUT';
    error.statusCode = 503;
    throw error;
  }
  return { end_expression: expression, end_face_emotion_variant_id: face_emotion_variant_id };
}

async function defaultEmotionProvider() {
  return { expression: 'neutral' };
}

async function defaultWorkRecordRecallProvider() {
  return { work_record_ids: [] };
}

async function defaultConversationContinuationProvider() {
  return true;
}

async function defaultConversationCutoffProvider({ profile } = {}) {
  return `${profile?.display_name ?? '相手'}は、ここで会話を切り上げることにした。`;
}

async function defaultStageMoveAgreementProvider() {
  return false;
}

async function defaultStageMoveDestinationProvider() {
  return 'none';
}

async function defaultStageMoveCutoffProvider({ profile } = {}) {
  return `${profile?.display_name ?? '相手'}は、移動のために今いる場所での会話を区切った。`;
}

async function defaultStageMoveOpeningProvider({ profile } = {}) {
  return `${profile?.display_name ?? '相手'}は、新しい場所の様子を静かに確認した。`;
}

function assertRoutingDestinationProvider(provider) {
  if (typeof provider !== 'function') throw new Error('routingDestinationProvider is required when routingHubContext is provided');
}

function assertRoutingTransitionProvider(provider) {
  if (typeof provider !== 'function') throw new Error('routingTransitionProvider is required when a routing destination is decided');
}

function assertRoutingGraduationGuideProvider(provider) {
  if (typeof provider !== 'function') throw new Error('routingGraduationGuideProvider is required when the graduation guide is active');
}

// The conversation continuation (会話終了) judgment is a strict boolean true/false. LM output that is
// neither ('', 'maybe', JSON, ...) is invalid and fails fast with a structured error carrying
// INVALID_LLM_CONTINUATION_OUTPUT, thrown before the turn is persisted, so the client can surface the
// cause and route the player to the LM settings instead of the turn silently ending the conversation.
function parseConversationContinuationChoice(choice) {
  if (typeof choice === 'boolean') return choice;
  const text = String(choice ?? '').trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  const error = new Error(`conversation continuation judgment must be true or false, got ${JSON.stringify(String(choice ?? '').trim())}`);
  error.code = 'INVALID_LLM_CONTINUATION_OUTPUT';
  error.errorCode = 'INVALID_LLM_CONTINUATION_OUTPUT';
  error.statusCode = 503;
  throw error;
}

// The errand achievement (依頼達成) judgment is a strict boolean true/false: true means the authored
// achievement condition has been met in the conversation, false means it has not yet. Any other output
// ('', 'maybe', JSON, ...) is invalid and fails fast with a structured error carrying
// INVALID_LLM_ERRAND_JUDGMENT_OUTPUT, thrown before the turn is persisted, so the client surfaces the
// cause (LM misbehavior) instead of the turn silently ending or not ending the errand. This is the single
// place errand achievement output is parsed.
function parseErrandAchievementJudgment(choice) {
  if (typeof choice === 'boolean') return choice;
  const text = String(choice ?? '').trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  const error = new Error(`errand achievement judgment must be true or false, got ${JSON.stringify(String(choice ?? '').trim())}`);
  error.code = 'INVALID_LLM_ERRAND_JUDGMENT_OUTPUT';
  error.errorCode = 'INVALID_LLM_ERRAND_JUDGMENT_OUTPUT';
  error.statusCode = 503;
  throw error;
}

function assertErrandAchievementProvider(provider) {
  if (typeof provider !== 'function') throw new Error('errandAchievementProvider is required for an errand turn');
}

function assertErrandWrapUpProvider(provider) {
  if (typeof provider !== 'function') throw new Error('errandWrapUpProvider is required when an errand is achieved');
}

// The study circle achievement (研究会達成) judgment is the exact mirror of the errand one: a strict boolean
// true/false where true means the authored achievement condition has been met in the conversation. Any other
// output fails fast with a structured error carrying INVALID_LLM_STUDY_CIRCLE_JUDGMENT_OUTPUT, thrown before
// the turn is persisted, so the client surfaces the LM misbehavior instead of the turn silently ending or not
// ending the study circle. This is the single place study circle achievement output is parsed.
function parseStudyCircleAchievementJudgment(choice) {
  if (typeof choice === 'boolean') return choice;
  const text = String(choice ?? '').trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  const error = new Error(`study circle achievement judgment must be true or false, got ${JSON.stringify(String(choice ?? '').trim())}`);
  error.code = 'INVALID_LLM_STUDY_CIRCLE_JUDGMENT_OUTPUT';
  error.errorCode = 'INVALID_LLM_STUDY_CIRCLE_JUDGMENT_OUTPUT';
  error.statusCode = 503;
  throw error;
}

function assertStudyCircleAchievementProvider(provider) {
  if (typeof provider !== 'function') throw new Error('studyCircleAchievementProvider is required for a study circle turn');
}

function assertStudyCircleWrapUpProvider(provider) {
  if (typeof provider !== 'function') throw new Error('studyCircleWrapUpProvider is required when a study circle is achieved');
}

function normalizeStrictBooleanChoice(choice, label) {
  const raw = typeof choice === 'object' && choice !== null
    ? choice.value ?? choice.answer ?? choice.agreed ?? choice.stage_move_agreement ?? choice.stageMoveAgreement
    : choice;
  if (typeof raw === 'boolean') return raw;
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  throw new Error(`${label} must be true or false`);
}

async function defaultPromptPrewarmProvider() {
  return '';
}

function serializePromptPrewarmError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    ...(error?.stack ? { stack: error.stack } : {})
  };
}

const PROMPT_PREWARM_FAILED_ERROR_CODE = 'PROMPT_PREWARM_FAILED';

// The prompt prewarm is the last stage of a turn's post-processing: the turn awaits it before it returns, so the
// turn's response marks the end of everything the turn runs. The turn is already written when the prewarm runs, so
// a failed prewarm keeps the turn: the outcome is recorded on the written conversation and returned as `failure`
// for the turn to raise as PROMPT_PREWARM_FAILED.
async function runPromptPrewarm({
  root,
  conversation,
  prewarmPrompt,
  state,
  profile,
  currentConversation,
  recalledWorkRecords,
  promptPrewarmProvider
}) {
  let update;
  let failure = null;
  try {
    update = {
      prewarm_text: await promptPrewarmProvider({
        prompt: prewarmPrompt,
        state,
        profile,
        currentConversation,
        recalledWorkRecords
      })
    };
  } catch (error) {
    failure = error;
    const failedAt = new Date().toISOString();
    const serializedError = serializePromptPrewarmError(error);
    await writeJson(root, `game_data/logs/prompt_prewarm_errors/${conversation.id}.json`, {
      conversation_id: conversation.id,
      character_id: conversation.character_id,
      failed_at: failedAt,
      recalled_work_record_ids: recalledWorkRecords.map((record) => record.id),
      error: serializedError
    });
    update = {
      prewarm_text: null,
      prewarm_error: {
        failed_at: failedAt,
        message: serializedError.message
      }
    };
  }
  const prewarmedConversation = {
    ...conversation,
    next_prompt_cache: { ...conversation.next_prompt_cache, ...update }
  };
  await writeJson(root, conversationLogPath(conversation.id), prewarmedConversation);
  return { conversation: prewarmedConversation, failure };
}

function promptPrewarmFailedError(cause, turnResult) {
  const error = new Error(`prompt prewarm failed after the turn was written: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  error.statusCode = 503;
  error.errorCode = PROMPT_PREWARM_FAILED_ERROR_CODE;
  error.turnResult = turnResult;
  return error;
}

function uniqueExistingWorkRecordIds(ids, allWorkRecords, limit = Infinity) {
  const existingIds = new Set(allWorkRecords.map((record) => record.id));
  const result = [];
  for (const rawId of ids ?? []) {
    const id = String(rawId ?? '').trim();
    if (!id || !existingIds.has(id) || result.includes(id)) continue;
    result.push(id);
    if (result.length >= limit) break;
  }
  return result;
}

function linkedWorkRecordIdsFromContinuity({ memories = [], skills = [] }) {
  return Array.from(new Set([
    ...memories.map((memory) => memory.work_record_id),
    ...skills.map((skill) => skill.work_record_id)
  ].filter(Boolean)));
}

function normalizePendingRecalledWorkRecords(conversation, allWorkRecords) {
  const existingIds = new Set(allWorkRecords.map((record) => record.id));
  const byId = new Map();
  for (const rawEntry of conversation?.pending_recalled_work_records ?? []) {
    const id = String(rawEntry?.id ?? rawEntry?.work_record_id ?? '').trim();
    if (!id || !existingIds.has(id)) continue;
    const turnsRemaining = Math.trunc(Number(rawEntry?.turns_remaining ?? rawEntry?.remaining_turns ?? 0));
    if (turnsRemaining <= 0) continue;
    byId.set(id, { id, turns_remaining: turnsRemaining });
  }
  for (const id of uniqueExistingWorkRecordIds(conversation?.pending_recalled_work_record_ids ?? [], allWorkRecords)) {
    if (!byId.has(id)) byId.set(id, { id, turns_remaining: RECALLED_WORK_RECORD_PROMPT_TURNS });
  }
  return Array.from(byId.values());
}

function pendingRecalledWorkRecordIds(conversation, allWorkRecords) {
  return normalizePendingRecalledWorkRecords(conversation, allWorkRecords).map((entry) => entry.id);
}

function updatePendingRecalledWorkRecordsAfterTurn({ pendingEntries, recalledIds }) {
  const next = new Map();
  for (const entry of pendingEntries ?? []) {
    const turnsRemaining = Math.trunc(Number(entry.turns_remaining ?? 0));
    if (turnsRemaining > 1) next.set(entry.id, { id: entry.id, turns_remaining: turnsRemaining - 1 });
  }
  for (const id of recalledIds ?? []) {
    next.set(id, { id, turns_remaining: RECALLED_WORK_RECORD_PROMPT_TURNS });
  }
  return Array.from(next.values());
}

async function defaultMemoryUpdateProvider({ conversation, workRecordId, now }) {
  return {
    memory_record: {
      id: `mem_${conversation.id}`,
      character_id: conversation.character_id,
      visibility: 'character_known',
      type: 'relationship_change',
      text: `リナは、主人公が「${firstUserText(conversation)}」と声をかけたことで、主人公が薬草園の異常を一緒に確認しようとしている相手だと受け止めた。`,
      source_conversation_id: conversation.id,
      work_record_id: workRecordId,
      created_at: now,
      tags: [conversation.character_id, 'relationship_change', 'conversation']
    }
  };
}

async function defaultSkillNecessityProvider() {
  return { necessary: true, raw_answer: 'true' };
}

async function defaultSkillUpdateProvider({ conversation, workRecordId, now }) {
  return {
    skill_record: {
      id: `skill_${conversation.id}`,
      character_id: conversation.character_id,
      visibility: 'character_known',
      type: 'self_change',
      name: '会話からの自己変化',
      description: `リナは主人公との会話を通じて、気になる点を一人で抱え込まず相手に確認を求める意識を少し強めた。`,
      source_conversation_id: conversation.id,
      work_record_id: workRecordId,
      created_at: now,
      tags: [conversation.character_id, 'self_change', 'conversation']
    }
  };
}

async function defaultWorkRecordProvider({ conversation, workRecordId }) {
  return {
    work_record: {
      id: workRecordId,
      character_id: conversation.character_id,
      source_conversation_id: conversation.id,
      title: '放課後の薬草園で棚札の確認について話した',
      summary: `主人公はリナに「${firstUserText(conversation)}」と話しかけ、薬草園の棚札を一緒に確認しようとした。リナは「${firstAssistantText(conversation)}」と返し、記録と現場を落ち着いて見比べようとした。二人の間には、違和感をその場で確認する会話の流れが生まれた。`,
      flag_update_candidates: [
        { character_id: conversation.character_id, flag: `knowledge.${conversation.character_id}.player_checked_garden_label`, op: 'set', value: true }
      ],
      warnings: []
    },
    ...(conversation.source_type === ROUTING_HUB_SOURCE_TYPE ? { introduced_player_name: null } : {})
  };
}

async function defaultMoneyDeltaProvider() {
  return '0';
}

async function defaultBuddyAgreementProvider() {
  return 'false';
}

async function defaultEnemyHostilityProvider() {
  return 'false';
}

function buildConversationFinalizationPrompt({ conversation, workRecordId, finalInstruction }) {
  return [
    '次の会話セッションだけを根拠に、会話終了後の処理を1つ実行する。',
    '根拠はここに示す会話セッションだけ。',
    '',
    JSON.stringify({
      conversation_id: conversation.id,
      character_id: conversation.character_id,
      character_name: conversation.character_name ?? null,
      work_record_id: workRecordId,
      ...conversationFinalizationStageFields(conversation),
      messages: conversation.messages
    }, null, 2),
    '',
    finalInstruction
  ].join('\n');
}

// What the money judgment asks, whichever prompt carries it: only the money that changed hands between the player and the
// partner in this conversation. The capture scripts' fixed answers find the judgment by its first sentence.
const MONEY_DELTA_JUDGMENT = [
  'この会話の場で、ユーザーと会話相手とのあいだで実際に受け渡しが成立したお金の額を判定する。',
  'ユーザーが会話相手から受け取った額は正の整数、会話相手へ渡した額は負の整数で表し、両方あれば合計する。',
  '別の時や別の場所で得た報酬・賞金や使った代金の報告、いまの所持金の話題、品物や相場の値段の話、将来の支払いや貸し借りの約束、差し出されたが受け取られなかったお金は、この場で成立した受け渡しではないため額に含めない。',
  'この場で成立したお金の受け渡しが無ければ0。'
].join('\n');

function buildMoneyDeltaPrompt({ conversation, workRecordId, currentMoney }) {
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      MONEY_DELTA_JUDGMENT,
      '回答は数値のみ。説明、単位、JSON、Markdownコードブロック、ラベルは出力しない。'
    ].join('\n')
  });
}

// The money judgment of a conversation in which the player can part with items of the bag: the same question about the
// money, and in the same answer the items that really left the player's hands. `candidates` is what the bag holds now
// (loadHandoverCandidates), `deliveredItemId` the item the hand-over button already took one of, or null. The count asked
// for such an item includes that one, and parseMoneyAndHandoverAnswer takes it off again.
function buildMoneyAndHandoverPrompt({ conversation, workRecordId, candidates, deliveredItemId }) {
  const delivered = candidates.find((item) => item.item_id === deliveredItemId);
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      MONEY_DELTA_JUDGMENT,
      '',
      'あわせて、この会話の中でユーザーが実際に手放した鞄の品と個数を判定する。',
      'ユーザーの鞄の品（item_id: 品名、持っている個数）:',
      ...candidates.map((item) => `- ${item.item_id}: ${item.name}、${item.quantity}個`),
      '手放した品とは、会話の中で実際に相手へ譲り渡した品、売って引き渡した品、元の場所へ返した品だけを指す。',
      '見せただけの品、渡す約束だけの品、相手が受け取らなかった品、貸してその場で戻った品、話題に出ただけの品、鞄の品の一覧に無い品は含めない。',
      ...(delivered ? [`${delivered.name}は、会話の中で差し出した1個がすでに鞄から減っている。${delivered.name}を手放した個数は、この1個も含めた合計で答える。`] : []),
      '',
      '回答の1行目は、所持金の増減の数値のみ。',
      '手放した品があれば、2行目から1行に1品ずつ、item_idと個数を半角空白で区切って書く。無ければ1行目だけで終える。',
      '説明、単位、品名、JSON、Markdownコードブロック、ラベルは出力しない。'
    ].join('\n')
  });
}

function buildAffinityDeltaPrompt({ conversation, workRecordId }) {
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      '会話相手の主人公への好感度の変化量を判定する。',
      '好感度の変化量を判定する基準: +10=距離が決定的に縮まる出来事があった／+5=心に残る良い会話／+1〜3=感じの良い会話／0=特筆なし／−1〜3=引っかかり／−5=明確な不快／−10=決定的な失望・裏切り',
      '回答は−10〜+10 の整数のみを出力する。説明・単位・JSON・Markdown・ラベル禁止。'
    ].join('\n')
  });
}

function buildMpReservePrompt({ conversation, workRecordId, currentReservePercent }) {
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      'ダンジョンで同行するとき、会話相手が残りMPの何%を「MP温存ライン」にしたいかを判定する。',
      'MP温存ラインとは、残りMPがその割合以下になったら攻撃に魔法・近接でMPを使うのをやめて回復のために温存する、という下限の割合。',
      `会話相手が現在設定しているMP温存ラインは ${currentReservePercent} %。この会話で本人が温存の方針について語っていなければ、同じ値をそのまま答える。`,
      'この会話で本人がMPをもっと残したい・温存したいと望んだなら値を上げ、もっと攻撃に使いたい・出し惜しみしないと望んだなら値を下げる。',
      '回答は0〜100の整数のみを出力する。説明・単位・記号・JSON・Markdown・ラベル禁止。'
    ].join('\n')
  });
}

function buildBuddyAgreementPrompt({ conversation, workRecordId }) {
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      '会話相手と主人公がバディになる合意が相互に成立したかを判定する。',
      'trueにするのは、主人公側がバディになる意思を示し、会話相手側もその場で明確に承諾した場合だけ。',
      '片方だけの希望、将来の約束、冗談、曖昧な協力、単なる仲良し表現ではfalse。',
      '回答はtrueもしくはfalseのみを返す。',
      'JSON、Markdownコードブロック、理由、補足、ラベルは出力しない。'
    ].join('\n')
  });
}

function buildEnemyHostilityPrompt({ conversation, workRecordId }) {
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      '会話相手と主人公の敵対関係が相互に成立したかを判定する。',
      'trueにするのは、主人公側と会話相手側のどちらも、相手を敵・脅威・明確な対立相手として扱う意思をその場で示した場合だけ。',
      '一方的な怒り、軽い口論、競争、警戒、冗談、将来の可能性、単なる不仲表現ではfalse。',
      '回答はtrueもしくはfalseのみを返す。',
      'JSON、Markdownコードブロック、理由、補足、ラベルは出力しない。'
    ].join('\n')
  });
}

function buildEnemyReconciliationPrompt({ conversation, workRecordId }) {
  return buildConversationFinalizationPrompt({
    conversation,
    workRecordId,
    finalInstruction: [
      '現在敵対関係にある会話相手と主人公のあいだで、敵対関係が解消された（和解が成立した）かを判定する。',
      'trueにするのは、主人公側・会話相手側のどちらから切り出したかを問わず、一方が謝罪や敵対を終える意思を示し、他方もその場でそれを受け入れて（ぶっきらぼうな容認や、そばに居ることの承認を含む）敵としての対立が解消された場合だけ。',
      '一方通行の謝罪、拒絶、結論の先送りや保留、一時的な休戦や利害一致だけの共闘、敵対関係に触れない世間話ではfalse。',
      '回答はtrueもしくはfalseのみを返す。',
      'JSON、Markdownコードブロック、理由、補足、ラベルは出力しない。'
    ].join('\n')
  });
}

function selectableDestinationLocations({ locations, currentLocationId, random }) {
  return (locations ?? [])
    .filter((location) => location?.screen === 'field')
    .filter((location) => location.id !== currentLocationId)
    .map((location) => ({
      location_id: String(location.id ?? '').trim(),
      location_name: String(location.display_name ?? location.id ?? '').trim(),
      location_visible_situation: selectRandomLocationSituation({ location, random })
    }))
    .filter((location) => location.location_id && location.location_name);
}

function parseMoneyDeltaAnswer(answer) {
  const raw = String(answer ?? '').trim();
  if (!/^[-+]?\d+$/u.test(raw)) return 0;
  return Math.trunc(Number(raw));
}

// The answer to buildMoneyAndHandoverPrompt: the money delta on the first line, then one `item_id count` line per item. An
// answer of any other form moves neither money nor items. An id that is no candidate is dropped, and the one the hand-over
// button already took is taken off its item's count.
function parseMoneyAndHandoverAnswer(answer, { candidates, deliveredItemId }) {
  const [moneyLine, ...itemLines] = String(answer ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const items = itemLines.map((line) => /^(\S+)\s+(\d+)$/u.exec(line));
  if (!/^[-+]?\d+$/u.test(moneyLine ?? '') || items.includes(null)) return { delta: 0, handedOver: [] };
  const counts = new Map();
  for (const [, itemId, count] of items) counts.set(itemId, (counts.get(itemId) ?? 0) + Number(count));
  return {
    delta: Math.trunc(Number(moneyLine)),
    handedOver: candidates
      .map(({ item_id, quantity }) => ({
        item_id,
        quantity: Math.min(quantity, (counts.get(item_id) ?? 0) - (item_id === deliveredItemId ? 1 : 0))
      }))
      .filter(({ quantity }) => quantity > 0)
  };
}

function parseBooleanOnlyAnswer(answer) {
  return String(answer ?? '').trim().toLowerCase() === 'true';
}

function parseStageMoveDestinationAnswer(answer, destinations) {
  const normalized = String(answer ?? '').trim();
  if (!normalized) return null;
  if (normalized.toLowerCase() === 'none') return null;
  const destinationMap = new Map((destinations ?? []).map((destination) => [destination.location_id, destination]));
  return destinationMap.get(normalized) ?? null;
}

function recentStageMoveConversation(messages) {
  return (messages ?? []).slice(-(STAGE_MOVE_AGREEMENT_RECENT_EXCHANGES * 2));
}

function buildStageMoveNarration(location) {
  const situation = String(location.location_visible_situation ?? '').trim();
  return situation ? `舞台は${location.location_name}へ移った。${situation}` : `舞台は${location.location_name}へ移った。`;
}

function stageMoveGuidanceMessage() {
  return 'この先に続く自然な発話を生成する。';
}

function buddyFlagId(characterId) {
  return `relationship.${characterId}.buddy`;
}

function enemyFlagId(characterId) {
  return `relationship.${characterId}.enemy`;
}

function normalizedEnemyCharacterIds(state) {
  return Array.isArray(state?.current_enemy_character_ids)
    ? state.current_enemy_character_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
    : [];
}

function isCurrentEnemyCharacter(state, characterId) {
  return normalizedEnemyCharacterIds(state).includes(characterId);
}

function collectionRelationshipFlagActorIds(state) {
  const ids = [];
  for (const collectionName of ['characters', 'homunculi']) {
    for (const [characterId, entry] of Object.entries(state?.[collectionName] ?? {})) {
      const flags = entry?.flags ?? {};
      if (Object.entries(flags).some(([key, value]) => value === true && key.startsWith('relationship.') && (key.endsWith('.buddy') || key.endsWith('.enemy')))) {
        ids.push(characterId);
      }
    }
  }
  return ids;
}

// Applies an established buddy agreement to runtime state. The buddy is exclusive across BOTH rosters:
// every previous buddy flag (in `characters` or `homunculi`) is cleared, then the new buddy's flag is set
// under its own collection (a homunculus id under `homunculi`, every other id under `characters`) and
// `current_buddy_character_id` is set to it. Mutual exclusion with enemy: if the new buddy was an enemy,
// its enemy status is also cleared. A non-established judgment is a no-op that keeps the current buddy.
// This is the finalization write path; the debug setter mirrors the same roster-crossing rule.
function applyBuddyAgreementToState(state, { characterId, established }) {
  const next = JSON.parse(JSON.stringify(state));
  next.characters ??= {};
  if (established) {
    for (const collectionName of ['characters', 'homunculi']) {
      const collection = next[collectionName];
      if (!collection) continue;
      for (const entry of Object.values(collection)) {
        if (!entry?.flags) continue;
        for (const key of Object.keys(entry.flags)) {
          if (key.startsWith('relationship.') && key.endsWith('.buddy')) delete entry.flags[key];
        }
      }
    }
    const collectionName = isHomunculusIdFormat(characterId) ? 'homunculi' : 'characters';
    next[collectionName] ??= {};
    next[collectionName][characterId] ??= { flags: {} };
    next[collectionName][characterId].flags ??= {};
    next[collectionName][characterId].flags[buddyFlagId(characterId)] = true;
    next.current_buddy_character_id = characterId;
    next.current_enemy_character_ids = normalizedEnemyCharacterIds(next).filter((id) => id !== characterId);
    if (next.characters[characterId]?.flags) {
      delete next.characters[characterId].flags[enemyFlagId(characterId)];
    }
  }
  return next;
}

// Applies an enemy relationship judgment to runtime state:
// - `hostility` with `established: true` marks the character as an enemy and clears its buddy status if it was the buddy.
// - `reconciliation` with `resolved: true` removes the character from enemies and clears its enemy flag.
// Any false judgment leaves existing enemy/buddy membership untouched.
function applyEnemyRelationshipToState(state, { characterId, judgmentKind, established, resolved }) {
  const next = JSON.parse(JSON.stringify(state));
  next.characters ??= {};
  const currentEnemyIds = normalizedEnemyCharacterIds(next);
  if (judgmentKind === 'reconciliation') {
    if (resolved) {
      next.characters[characterId] ??= { flags: {} };
      next.characters[characterId].flags ??= {};
      delete next.characters[characterId].flags[enemyFlagId(characterId)];
      next.current_enemy_character_ids = currentEnemyIds.filter((id) => id !== characterId);
    } else {
      next.current_enemy_character_ids = currentEnemyIds;
    }
    return next;
  }
  if (judgmentKind === 'hostility') {
    if (established) {
      next.characters[characterId] ??= { flags: {} };
      next.characters[characterId].flags ??= {};
      next.characters[characterId].flags[enemyFlagId(characterId)] = true;
      next.current_enemy_character_ids = [...new Set([...currentEnemyIds, characterId])];
      if (next.current_buddy_character_id === characterId) {
        next.current_buddy_character_id = null;
      }
      delete next.characters[characterId].flags[buddyFlagId(characterId)];
    } else {
      next.current_enemy_character_ids = currentEnemyIds;
    }
    return next;
  }
  throw new Error(`unsupported enemy judgment kind: ${judgmentKind}`);
}

function scoreRecordForInput(record, playerInput) {
  const input = String(playerInput ?? '').toLowerCase();
  if (!input) return 0;
  const source = `${record.title}\n${record.body}\n${record.tags?.join(' ') ?? ''}`.toLowerCase();
  const tokens = Array.from(new Set(input.match(/[\p{Letter}\p{Number}_]+/gu) ?? [])).filter((token) => token.length >= 2);
  return tokens.reduce((score, token) => score + (source.includes(token) ? token.length : 0), 0);
}

function selectRelevantWorkRecords(workRecords, playerInput, limit = 3) {
  return workRecords
    .map((record, index) => ({ record, index, score: scoreRecordForInput(record, playerInput) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, limit)
    .map((item) => item.record);
}

async function readConversationIfExists(root, conversationId) {
  if (!conversationId) return null;
  return readJsonIfExists(root, conversationLogPath(conversationId));
}

function conversationConflict(message, errorCode) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = errorCode;
  return error;
}

// Refuses an id a conversation of the save already has: a new conversation never takes the place of a record.
export async function assertConversationIdIsNew({ storage, conversationId }) {
  if (await storage.readJsonIfExists(conversationLogPath(conversationId)) === null) return;
  throw conversationConflict(`the conversation already exists: ${conversationId}`, 'CONVERSATION_ALREADY_EXISTS');
}

// The conversation a turn that names one goes on from: its record, unfinished and with the actor of the turn.
function requireContinuedConversation({ conversationId, characterId, conversation }) {
  const mismatch = (message) => conversationConflict(message, 'ROUTING_TURN_CONTEXT_MISMATCH');
  if (!conversation) throw mismatch(`the conversation has no record: ${conversationId}`);
  if (conversation.discarded_after_work_record_id) throw mismatch(`the conversation has already ended: ${conversationId}`);
  if (conversation.id !== conversationId || conversation.character_id !== characterId) {
    throw mismatch(`the conversation ${conversationId} is not one with ${characterId}`);
  }
  return conversation;
}

function resolveActiveConversation({ state, characterId, conversation }) {
  if (conversation?.discarded_after_work_record_id) return null;
  if (conversation?.character_id === characterId && state.current_interaction_character_id === characterId) return conversation;
  return null;
}

function normalizeConversationRoutingHubContext(conversation) {
  if (!Object.prototype.hasOwnProperty.call(conversation ?? {}, 'routing_hub')) return undefined;
  return normalizeRoutingHubContext(conversation.routing_hub);
}

function resolveRoutingHubActiveConversation({ activeConversation, requestedConversationId, routingHubContext }) {
  if (!activeConversation) return null;
  const conversationRoutingHubContext = normalizeConversationRoutingHubContext(activeConversation);
  if (conversationRoutingHubContext === undefined) {
    if (requestedConversationId && activeConversation.id === requestedConversationId) {
      throw new Error('routingHubContext cannot continue a non-routing conversation');
    }
    return null;
  }
  if (conversationRoutingHubContext.persona_variant !== routingHubContext.persona_variant) {
    throw new Error('routingHubContext persona_variant must match active routing conversation');
  }
  return activeConversation;
}

function conversationActorContextFromActiveConversation(conversation) {
  if (!Object.hasOwn(conversation ?? {}, 'conversation_actor_context')) {
    throw new Error('active conversation is missing conversation_actor_context');
  }
  return normalizeConversationActorContext(conversation.conversation_actor_context);
}

function cloneRuntimeState(state) {
  if (!state || typeof state !== 'object') throw new Error('runtime state is required');
  return JSON.parse(JSON.stringify(state));
}

export function academyPostTurnStatePolicy(state, { conversation, actorId, stageMove }) {
  if (!conversation?.id) throw new Error('postTurnStatePolicy conversation is required');
  if (!actorId) throw new Error('postTurnStatePolicy actorId is required');
  const nextState = cloneRuntimeState(state);
  nextState.last_conversation_id = conversation.id;
  nextState.current_screen = 'interaction';
  nextState.current_interaction_character_id = actorId;
  if (stageMove) {
    nextState.current_location_id = stageMove.to_location_id;
    nextState.current_location_visible_situation = stageMove.to_visible_situation;
  }
  return nextState;
}
Object.defineProperty(academyPostTurnStatePolicy, 'stageMoveEnabled', { value: true });

export function companionPostTurnStatePolicy(state) {
  return cloneRuntimeState(state);
}
Object.defineProperty(companionPostTurnStatePolicy, 'stageMoveEnabled', { value: false });

function assertPostTurnStatePolicy(postTurnStatePolicy) {
  if (typeof postTurnStatePolicy !== 'function') throw new Error('postTurnStatePolicy is required');
  if (typeof postTurnStatePolicy.stageMoveEnabled !== 'boolean') throw new Error('postTurnStatePolicy.stageMoveEnabled is required');
}

function enrichEventContextWithSourceWorkRecord(eventContext, allWorkRecords) {
  if (!eventContext || typeof eventContext !== 'object') return null;
  const sourceConversationId = String(eventContext.source_conversation_id ?? '').trim();
  const sourceWorkRecordId = sourceConversationId ? `wr_${sourceConversationId}` : '';
  const sourceWorkRecord = allWorkRecords.find((record) => record.id === sourceWorkRecordId);
  if (!sourceWorkRecord?.body) return { ...eventContext };
  return {
    ...eventContext,
    source_work_record_id: sourceWorkRecord.id,
    source_work_record_body: sourceWorkRecord.body
  };
}

// The token an authored persona-specific event context (e.g. the routing opening greeting) uses to
// refer to the speaker by name. It is interpolated with the speaking profile's display name at
// prompt-build time so the injected text follows the active persona (the selected routing variant)
// instead of baking in a fixed name.
export const EVENT_CONTEXT_PERSONA_NAME_TOKEN = '{{persona_name}}';

// The event context fields rendered into the prompt (renderEventContext: 「イベント: <event_label>」/
// 「イベント文脈: <opening_context>」). Both may carry the authored persona-name token, so both are
// interpolated — a token surviving into the prompt is a leak, not a display fallback.
const EVENT_CONTEXT_PERSONA_NAME_FIELDS = ['event_label', 'opening_context'];

function interpolateEventContextPersonaName(eventContext, displayName) {
  if (!eventContext || typeof eventContext !== 'object') return eventContext;
  const fieldsWithToken = EVENT_CONTEXT_PERSONA_NAME_FIELDS.filter(
    (field) => typeof eventContext[field] === 'string' && eventContext[field].includes(EVENT_CONTEXT_PERSONA_NAME_TOKEN)
  );
  if (fieldsWithToken.length === 0) return eventContext;
  if (typeof displayName !== 'string' || displayName === '') {
    throw new Error('a display name is required to interpolate the event context persona token');
  }
  const interpolated = { ...eventContext };
  for (const field of fieldsWithToken) {
    interpolated[field] = eventContext[field].split(EVENT_CONTEXT_PERSONA_NAME_TOKEN).join(displayName);
  }
  return interpolated;
}

const UNRESOLVED_TEMPLATE_VARIABLE = /\{\{[^}]*\}\}/;

// The one way an event context reaches a prompt or a conversation record: attach the source work record,
// interpolate the persona-name token with the speaking profile's display name, and fail fast when an authored
// field still carries a template variable (an unknown token is an authoring error, not text to show).
function resolveEventContextForPrompt({ eventContext, allWorkRecords, displayName }) {
  const resolved = interpolateEventContextPersonaName(
    enrichEventContextWithSourceWorkRecord(eventContext, allWorkRecords),
    displayName
  );
  if (!resolved) return resolved;
  for (const field of EVENT_CONTEXT_PERSONA_NAME_FIELDS) {
    const unresolved = typeof resolved[field] === 'string' ? resolved[field].match(UNRESOLVED_TEMPLATE_VARIABLE) : null;
    if (unresolved) {
      throw new Error(`event context ${field} has an unresolved template variable: ${unresolved[0]}`);
    }
  }
  return resolved;
}

// `save` is the save the request was accepted on (captureSave); a caller that starts the session in the step it is
// accepted in leaves it out. `withinCommit` is what the start writes besides the state (the actor's storage); it runs in
// the same save section, ahead of the state.
export async function startInteractionSession({ root, characterId = 'lina', save = captureSave({ root }), withinCommit = null }) {
  if (!root) throw new Error('root is required');
  const actor = resolveDialogueActor(characterId);
  return await save.commit(async () => {
    if (withinCommit) await withinCommit();
    const state = await save.storage.readJson('game_data/runtime_state.json');
    const nextState = JSON.parse(JSON.stringify(state));
    nextState.current_screen = 'interaction';
    nextState.current_interaction_character_id = actor.id;
    nextState.last_conversation_id = null;
    nextState.pending_interaction_context = null;
    await save.storage.writeJson('game_data/runtime_state.json', nextState);
    rememberAcademyMapConversationStart({ root, before: state, after: nextState });
    return { state: nextState };
  });
}

// The first line is written onto the save it was generated for. When the save moved on meanwhile (the week was given
// back, or another conversation started), nothing is written: the late line must not bring the old week back. A save
// opened meanwhile is told by the save section itself, however alike the two saves look.
function assertOpeningStateUnchanged({ latest, state }) {
  const keys = ['elapsed_weeks', 'last_conversation_id', 'current_interaction_character_id'];
  if (keys.every((key) => (latest[key] ?? null) === (state[key] ?? null))) return;
  const error = new Error('the save moved on while the first line was being generated');
  error.statusCode = 409;
  error.errorCode = 'CONVERSATION_OPENING_SUPERSEDED';
  throw error;
}

function assertRoutingHubActor(actorId, routingHubContext) {
  if (routingHubContext !== undefined && actorId !== ROUTING_PERSONA_CHARACTER_ID) {
    throw new Error(`routingHubContext requires characterId to be ${ROUTING_PERSONA_CHARACTER_ID}`);
  }
}

// The 案内人's graduation conversation (the guide conversation gone on past the player choosing the 案内人 herself, on
// the terrace) speaks in the effective routing persona of the save's variant — not the raw game_data/lina profile —
// even though it no longer carries the routing hub context. The gate is explicit (not an implicit fallback): the
// actor is the routing persona AND there is no hub context AND the active/pending context is the graduation
// ending event. A selectable roster partner (a character_### guide selection) fails this
// gate and keeps its own disk profile; the routing hub turn is handled by its own hub-context branch above.
function isGraduationPersonaPhase2({ actorId, routingHubContext, state, activeConversation }) {
  return actorId === ROUTING_PERSONA_CHARACTER_ID
    && routingHubContext === undefined
    && isGraduationEndingContext(state, activeConversation);
}

// The prompt profile for a guide-persona graduation phase 2. The effective variant must be supplied — a
// phase-2-with-lina turn that reaches here without a variant is a wiring bug, so fail fast rather than fall
// back to the disk lina profile.
function graduationPersonaPromptProfile(graduationPersonaVariant, state) {
  if (graduationPersonaVariant === undefined) {
    throw new Error('graduationPersonaVariant is required for the guide graduation phase 2 conversation');
  }
  return routingPersonaPromptProfile(graduationPersonaVariant, state);
}

// The guide persona as the prompt sees it: the variant's persona plus the name the player introduced to it,
// when the save holds one.
function routingPersonaPromptProfile(personaVariant, state) {
  return withRoutingPersonaKnownPlayerName(buildRoutingPersona(personaVariant), readRoutingPersonaKnownPlayerName(state));
}

async function loadConversationContext({ root, characterId, state, playerInput = '', routingHubContext, graduationPersonaVariant }) {
  const actor = resolveDialogueActor(characterId);
  const actorId = actor.id;
  assertRoutingHubActor(actorId, routingHubContext);
  const [locations, profile, flags, skillsFile, memories, allWorkRecords, previousConversation, world] = await Promise.all([
    readJson(root, 'game_data/locations.json'),
    readJson(root, `${actor.basePath}/profile.json`),
    readJson(root, `${actor.basePath}/flags.json`),
    readSkillsFile(root, actorId),
    listJson(root, `${actor.basePath}/memory`),
    listMarkdownRecords(root, `${actor.basePath}/work_records`),
    readConversationIfExists(root, state.last_conversation_id),
    loadWorldSettings({ root })
  ]);
  mergeDialogueActorFlagsIntoState({ state, actor, flagsFile: flags });

  const resolvedActiveConversation = resolveActiveConversation({ state, characterId: actorId, conversation: previousConversation });
  const activeConversation = routingHubContext === undefined ? resolvedActiveConversation : null;
  const currentConversation = activeConversation?.messages ?? [];
  const pendingRecallIds = pendingRecalledWorkRecordIds(activeConversation, allWorkRecords);
  const pendingRecallRecords = allWorkRecords.filter((record) => pendingRecallIds.includes(record.id));
  const selectedWorkRecords = mergeWorkRecordsById(
    selectRelevantWorkRecords(allWorkRecords, playerInput),
    pendingRecallRecords
  );
  const continuityPromptContext = buildContinuityPromptContext({
    memories,
    workRecords: selectedWorkRecords,
    allWorkRecords
  });
  const location = locations.find((item) => item.id === state.current_location_id);
  const promptProfile = routingHubContext !== undefined
    ? routingPersonaPromptProfile(routingHubContext.persona_variant, state)
    : isGraduationPersonaPhase2({ actorId, routingHubContext, state, activeConversation })
      ? graduationPersonaPromptProfile(graduationPersonaVariant, state)
      : profile;
  const pendingEventContext = resolveEventContextForPrompt({
    eventContext: state.pending_interaction_context ?? null,
    allWorkRecords,
    displayName: promptProfile.display_name
  });
  const eventContext = state.current_interaction_character_id === actorId ? pendingEventContext : null;
  return {
    profile: promptProfile,
    actorProfile: profile,
    actorFlagsFile: flags,
    location,
    world,
    actor,
    skillsFile,
    memories: continuityPromptContext.memoriesForPrompt,
    activeConversation,
    currentConversation,
    selectedWorkRecords: continuityPromptContext.workRecordsForPrompt,
    pendingEventContext,
    eventContext
  };
}

// Validate an injected dungeon scene context. Fail fast (no silent fallback to
// the academy field scene) when a caller opts into the dungeon scene but does
// not supply a well-formed one.
function assertDungeonSceneContext(dungeonSceneContext) {
  if (typeof dungeonSceneContext !== 'object' || dungeonSceneContext === null) {
    throw new Error('dungeonSceneContext must be an object');
  }
  const locationName = String(dungeonSceneContext.location_name ?? '').trim();
  if (!locationName) throw new Error('dungeonSceneContext.location_name is required');
  if (typeof dungeonSceneContext.visible_situation !== 'string') {
    throw new Error('dungeonSceneContext.visible_situation must be a string');
  }
  const scene = { location_name: locationName, visible_situation: dungeonSceneContext.visible_situation };
  if (Object.prototype.hasOwnProperty.call(dungeonSceneContext, 'prompt_tail_context')) {
    if (typeof dungeonSceneContext.prompt_tail_context !== 'string') {
      throw new Error('dungeonSceneContext.prompt_tail_context must be a string');
    }
    const promptTailContext = dungeonSceneContext.prompt_tail_context.trim();
    if (!promptTailContext) throw new Error('dungeonSceneContext.prompt_tail_context must not be empty');
    scene.prompt_tail_context = promptTailContext;
  }
  return scene;
}

// The record-metadata scene an injected-scene conversation (dungeon / errand / study circle) carries in place
// of a field location. Each of these 舞台 is dynamic per session, so — unlike the hub, whose scene is a fixed
// constant recovered at finalization — the actual session scene is stamped onto the conversation record,
// letting conversationFinalizationStageFields reproduce it for the post-processing prompts. The injected scene
// context opts in by declaring one of the INJECTED_SCENE_SOURCE_TYPES as its source_type; an injected scene
// without a source_type declaration is not an injected-scene record and keeps the field descriptor unchanged.
// Returns null when there is no opt-in, or the { source_type, location_name, visible_situation } scene to stamp
// when there is. A declared source_type outside the injected-scene set is a caller bug and fails fast rather
// than silently degrading to a field record.
function injectedConversationRecordScene(dungeonSceneContext) {
  if (dungeonSceneContext === undefined || dungeonSceneContext === null) return null;
  if (typeof dungeonSceneContext !== 'object' || Array.isArray(dungeonSceneContext)) return null;
  if (!Object.prototype.hasOwnProperty.call(dungeonSceneContext, 'source_type')) return null;
  if (!INJECTED_SCENE_SOURCE_TYPES.has(dungeonSceneContext.source_type)) {
    throw new Error(`injected scene context source_type must be one of: ${[...INJECTED_SCENE_SOURCE_TYPES].join(', ')}`);
  }
  const scene = assertDungeonSceneContext(dungeonSceneContext);
  return {
    source_type: dungeonSceneContext.source_type,
    location_name: scene.location_name,
    visible_situation: scene.visible_situation
  };
}

// Builds the character-prompt scene. Two explicit modes selected by the caller,
// distinguished by whether `dungeonSceneContext` was passed at all (`undefined`),
// NOT by truthiness — so a provided-but-invalid value (e.g. null) fails fast
// instead of silently degrading to the academy scene:
// - undefined  → academy mode: derive the stage/situation from the player's
//   field location (that IS the academy's own scene, not a fallback).
// - anything else → dungeon mode: validate and use the injected dungeon scene;
//   a malformed value throws rather than degrading to the field scene.
function buildPromptScene({ world, state, location, dungeonSceneContext, routingHubContext, routingGraduationGuideContext }) {
  const base = {
    academy_name: world?.academy_name ?? '星灯魔法学園',
    world_description: world?.world_description ?? '',
    player_name: world?.player_name ?? '主人公',
    player_parameters: world?.player_parameters
  };
  if (routingHubContext !== undefined && dungeonSceneContext !== undefined) {
    throw new Error('routingHubContext and dungeonSceneContext cannot be used together');
  }
  if (dungeonSceneContext !== undefined) {
    const dungeon = assertDungeonSceneContext(dungeonSceneContext);
    return {
      ...base,
      location_name: dungeon.location_name,
      visible_situation: dungeon.visible_situation,
      ...(dungeon.prompt_tail_context ? { prompt_tail_context: dungeon.prompt_tail_context } : {})
    };
  }
  if (routingHubContext !== undefined) {
    return {
      ...base,
      ...buildRoutingPromptSceneFields({ state, routingHubContext, routingGraduationGuideContext })
    };
  }
  return {
    ...base,
    location_name: location?.display_name ?? state.current_location_id,
    visible_situation: state.current_location_visible_situation ?? location?.visible_situation ?? ''
  };
}

// The scene of the dungeon companion's conversation — the one that declares the dungeon source_type — carries the board of
// the run they explore. Every other scene is the caller's as it is.
function dungeonSceneContextForPrompt({ dungeonSceneContext, state }) {
  if (dungeonSceneContext?.source_type !== DUNGEON_SOURCE_TYPE || !state.dungeon_run?.companion) return dungeonSceneContext;
  return { ...dungeonSceneContext, prompt_tail_context: buildDungeonCompanionPromptTailContext(state.dungeon_run) };
}

// A student the player already shares history with, met one-on-one on the academy map, opens from that history: the
// first line's scene carries the stage but no visible situation. Shared history is what the prompt itself shows
// (memories or work records), never the affinity. Every other opening keeps its situation line, and so does every
// later turn of the same conversation.
function opensFromSharedHistory({ context, state, dungeonSceneContext, routingHubContext }) {
  return dungeonSceneContext === undefined
    && routingHubContext === undefined
    && isSelectableCharacterId(context.actor.id)
    && context.location?.region === 'academy'
    && (state.pending_interaction_context ?? null) === null
    && (context.memories.length > 0 || context.selectedWorkRecords.length > 0);
}

// `save` is the save the opening was accepted on (runExclusiveConversationOpening's callers capture it); a caller that
// holds the play area (the hub start) leaves it out. The record and the state are written in one save section;
// `withinCommit` — what a destination writes once its first line is in — runs last in that same section.
export async function runConversationOpening({
  root,
  save = captureSave({ root }).forConversationOpening(),
  id,
  characterId = 'lina',
  now = new Date().toISOString(),
  chatProvider = defaultChatProvider,
  characterSpeechConstraints = [],
  dungeonSceneContext,
  routingHubContext,
  graduationPersonaVariant,
  onAssistantComplete,
  withinCommit = null
}) {
  if (!root) throw new Error('root is required');
  const requestedConversationId = id == null ? null : assertValidConversationId(id);
  const promptRoutingHubContext = normalizeRoutingHubContext(routingHubContext);

  const state = await readJson(root, 'game_data/runtime_state.json');
  const context = await loadConversationContext({ root, characterId, state, routingHubContext: promptRoutingHubContext, graduationPersonaVariant });
  if (promptRoutingHubContext === undefined && !requestedConversationId && context.activeConversation?.messages?.length) {
    conversationActorContextFromActiveConversation(context.activeConversation);
    return { conversation: context.activeConversation, state };
  }
  const promptDungeonSceneContext = dungeonSceneContextForPrompt({ dungeonSceneContext, state });
  const injectedRecordScene = injectedConversationRecordScene(dungeonSceneContext);
  const conversationActorContext = appendWeeklyActivityFacts(
    await buildConversationActorContextSnapshot({
      root,
      actor: context.actor,
      profile: context.actorProfile
    }),
    state,
    context.actor.id
  );
  const speechSamples = await readSpeechSamples({ storage: storageFor(root), actorId: context.actor.id });

  const scene = buildPromptScene({
    world: context.world,
    state,
    location: context.location,
    dungeonSceneContext: promptDungeonSceneContext,
    routingHubContext: promptRoutingHubContext
  });
  const openingScene = opensFromSharedHistory({
    context,
    state,
    dungeonSceneContext: promptDungeonSceneContext,
    routingHubContext: promptRoutingHubContext
  })
    ? { ...scene, visible_situation: '' }
    : scene;

  const prompt = buildCharacterPrompt({
    profile: context.profile,
    scene: openingScene,
    memories: context.memories,
    skills: context.skillsFile.skills ?? [],
    workRecords: context.selectedWorkRecords,
    currentConversation: [],
    eventContext: context.eventContext,
    characterSpeechConstraints,
    conversationActorContext,
    speechSamples,
    openingGuidanceContext: promptRoutingHubContext !== undefined && !context.eventContext
      ? buildRoutingOpeningGuidance({ state, routingHubContext: promptRoutingHubContext })
      : null,
    playerInput: null,
    openingTurn: true
  });

  const assistantText = await chatProvider({ prompt, state, profile: context.profile, playerInput: null });
  onAssistantComplete?.({ content: assistantText });
  const academyWeekSnapshot = academyWeekSnapshotFromState(state, { routingHub: promptRoutingHubContext !== undefined });
  const conversation = {
    id: requestedConversationId ?? assertValidConversationId(makeConversationId(now)),
    character_id: context.actor.id,
    character_name: context.profile.display_name,
    created_at: now,
    updated_at: now,
    academy_week_number: academyWeekSnapshot.academy_week_number,
    academy_elapsed_weeks_at_start: academyWeekSnapshot.academy_elapsed_weeks_at_start,
    source_type: promptRoutingHubContext !== undefined
      ? ROUTING_HUB_SOURCE_TYPE
      : injectedRecordScene !== null
        ? injectedRecordScene.source_type
        : state.pending_interaction_context?.source_type ?? 'field',
    event_flag_id: state.pending_interaction_context?.event_flag_id ?? null,
    event_label: context.pendingEventContext?.event_label ?? null,
    source_conversation_id: state.pending_interaction_context?.source_conversation_id ?? null,
    // The routing hub and an injected-scene session (dungeon / errand / study) are not field locations: the
    // record omits location_id / time_slot (「該当しない」). The hub's 舞台 is a constant recovered at
    // finalization; an injected-scene 舞台 is dynamic per session, so its record carries that session's
    // location_name / visible_situation. Field sessions keep location_id / time_slot.
    ...(promptRoutingHubContext !== undefined
      ? {}
      : injectedRecordScene !== null
        ? { location_name: injectedRecordScene.location_name, visible_situation: injectedRecordScene.visible_situation }
        : { location_id: state.current_location_id, time_slot: state.time_slot }),
    conversation_actor_context: conversationActorContext,
    ...speechSamplesSnapshot(speechSamples),
    ...(promptRoutingHubContext !== undefined ? { routing_hub: promptRoutingHubContext } : {}),
    prompt,
    messages: [{ role: 'assistant', content: assistantText }]
  };
  return await save.commit(async () => {
    const nextState = await save.storage.readJson('game_data/runtime_state.json');
    assertOpeningStateUnchanged({ latest: nextState, state });
    assertNoDungeonExploration(nextState);
    await assertConversationIdIsNew({ storage: save.storage, conversationId: conversation.id });
    await save.storage.writeJson(conversationLogPath(conversation.id), conversation);

    mergeDialogueActorFlagsIntoState({ state: nextState, actor: context.actor, flagsFile: context.actorFlagsFile });
    nextState.last_conversation_id = conversation.id;
    nextState.current_screen = 'interaction';
    nextState.current_interaction_character_id = context.actor.id;
    await save.storage.writeJson('game_data/runtime_state.json', nextState);
    if (withinCommit) await withinCommit();

    return { conversation, state: nextState };
  });
}

function companionCalloutConflict(message) {
  const error = new Error(message);
  error.statusCode = 409;
  error.errorCode = 'no_companion';
  return error;
}

// The dungeon companion's unprompted line at a run milestone (dungeonEngine fireMilestoneCallout). No player
// utterance: the prompt is the companion's usual character prompt (profile, parameters, memories, skills, work
// records, the conversation's actor context with its affinity / relationship, and the conversation so far) whose
// 追加の現在状況 is the milestone situation line followed by the board summary
// (buildDungeonCompanionPromptTailContext). The line and its expression are appended to the run's companion
// conversation as one assistant message, so the player's next companion turn continues from it. Runtime state is
// not written.
export async function runDungeonCompanionCallout({
  root,
  id,
  characterId,
  milestone,
  now = new Date().toISOString(),
  chatProvider = defaultChatProvider,
  emotionProvider = defaultEmotionProvider,
  characterSpeechConstraints = [],
  dungeonSceneContext
}) {
  if (!root) throw new Error('root is required');
  const conversationId = assertValidConversationId(id);
  if (!characterId) throw new Error('characterId is required');
  const injectedRecordScene = injectedConversationRecordScene(dungeonSceneContext);
  if (injectedRecordScene?.source_type !== DUNGEON_SOURCE_TYPE) {
    throw new Error('dungeonSceneContext with the dungeon source_type is required for a companion callout');
  }
  if (Object.prototype.hasOwnProperty.call(dungeonSceneContext, 'prompt_tail_context')) {
    throw new Error('a companion callout builds its own prompt_tail_context');
  }

  const state = await readJson(root, 'game_data/runtime_state.json');
  const run = state.dungeon_run;
  if (!run || run.status !== 'active' || run.pending_finalize) throw companionCalloutConflict('no active dungeon run to call out in');
  if (run.companion?.conversation_id !== conversationId || run.companion.character_id !== characterId) {
    throw companionCalloutConflict('the callout does not name the active run companion');
  }
  if (run.companion.down) throw companionCalloutConflict('a downed companion does not call out');
  const milestoneSituation = buildDungeonMilestoneSituation(run, milestone);

  const actor = resolveDialogueActor(characterId);
  const [profile, flags, skillsFile, memories, allWorkRecords, conversation, world] = await Promise.all([
    readJson(root, `${actor.basePath}/profile.json`),
    readJson(root, `${actor.basePath}/flags.json`),
    readSkillsFile(root, actor.id),
    listJson(root, `${actor.basePath}/memory`),
    listMarkdownRecords(root, `${actor.basePath}/work_records`),
    readConversationIfExists(root, conversationId),
    loadWorldSettings({ root })
  ]);
  if (!conversation || conversation.character_id !== actor.id || conversation.source_type !== DUNGEON_SOURCE_TYPE) {
    throw companionCalloutConflict(`dungeon companion conversation ${conversationId} is not in progress`);
  }
  mergeDialogueActorFlagsIntoState({ state, actor, flagsFile: flags });
  const pendingRecallIds = normalizePendingRecalledWorkRecords(conversation, allWorkRecords).map((entry) => entry.id);
  const continuityPromptContext = buildContinuityPromptContext({
    memories,
    workRecords: mergeWorkRecordsById(
      selectRelevantWorkRecords(allWorkRecords, milestoneSituation),
      allWorkRecords.filter((record) => pendingRecallIds.includes(record.id))
    ),
    allWorkRecords
  });
  const currentConversation = conversation.messages;
  const promptArgs = {
    profile,
    scene: buildPromptScene({
      world,
      state,
      location: null,
      dungeonSceneContext: {
        ...dungeonSceneContext,
        prompt_tail_context: `- いま迎えた節目（これを受けて主人公へ自分から短く声をかける）: ${milestoneSituation}\n${buildDungeonCompanionPromptTailContext(run)}`
      }
    }),
    memories: continuityPromptContext.memoriesForPrompt,
    skills: skillsFile.skills ?? [],
    workRecords: continuityPromptContext.workRecordsForPrompt,
    currentConversation,
    characterSpeechConstraints,
    conversationActorContext: conversationActorContextFromActiveConversation(conversation),
    speechSamples: speechSamplesOfConversation(conversation),
    playerInput: null
  };
  const emotionPrompt = buildCharacterPrompt({ ...promptArgs, turnType: 'emotion_choice' });
  const emotion = normalizeEmotionChoice(await emotionProvider({ prompt: emotionPrompt, state, profile, playerInput: null, currentConversation }));
  const prompt = buildCharacterPrompt({ ...promptArgs, replyExpression: emotion.expression });
  const assistantText = String(await chatProvider({ prompt, state, profile, playerInput: null, emotion }) ?? '').trim();
  if (!assistantText) throw new Error('dungeon companion callout generated an empty line');

  const nextConversation = {
    ...conversation,
    updated_at: now,
    messages: [...currentConversation, { role: 'assistant', content: assistantText, ...emotion }]
  };
  await writeJson(root, conversationLogPath(conversationId), nextConversation);
  return { conversation: nextConversation, prompt, milestone_situation: milestoneSituation };
}

function giftReactionError(message, { statusCode, errorCode }) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

// The narration appended to the conversation record as the player-side event line when a gift / ally-boost
// item is handed over in conversation. It is a fixed scene line (地の文), not an LLM utterance, so the
// reaction that follows has an explicit hand-over to react to and the item stays in the ongoing transcript.
export function conversationGiftHandoverNarration({ itemName }) {
  const name = String(itemName ?? '').trim();
  if (!name) throw new Error('itemName is required for the gift handover narration');
  return `主人公が「${name}」を差し出した。`;
}

// Generates ONLY the recipient's reaction to a handed-over gift / ally-boost item. This is a dedicated,
// judgment-free generation seam: it builds one character prompt (turnType 'gift_reaction') from the active
// conversation transcript + persona + the item's name/description and returns the reaction text plus the
// hand-over narration. It runs no continuation / errand / study-circle / stage-move judgment and writes
// nothing — the caller's atomic economy transaction owns appending the two messages and applying the effect,
// so a generation failure (LM unreachable / empty output) fails fast (503) with nothing consumed or written.
export async function runConversationGiftReaction({
  root,
  conversationId,
  characterId,
  giftItem,
  chatProvider = defaultChatProvider,
  characterSpeechConstraints = [],
  dungeonSceneContext
}) {
  if (!root) throw new Error('root is required');
  const requestedConversationId = assertValidConversationId(conversationId);
  if (!giftItem || typeof giftItem !== 'object') throw new Error('giftItem is required');
  const itemName = String(giftItem.name ?? '').trim();
  if (!itemName) throw new Error('giftItem.name is required');
  const actor = resolveDialogueActor(characterId);
  const actorId = actor.id;

  const state = await readJson(root, 'game_data/runtime_state.json');
  const context = await loadConversationContext({ root, characterId: actorId, state, playerInput: '' });
  const activeConversation = context.activeConversation;
  if (!activeConversation || activeConversation.id !== requestedConversationId) {
    throw giftReactionError('no active conversation is open for this gift', {
      statusCode: 409,
      errorCode: 'GIFT_NO_ACTIVE_CONVERSATION'
    });
  }

  // Re-derive the routing hub snapshot from the persisted conversation, server-authoritatively, the same
  // discipline a hub continuation turn uses. When present, the guide (routing persona `lina`) is an explicitly
  // accepted recipient and reacts in the save's variant persona — never the raw disk lina profile. A hub
  // snapshot on any other actor is a wiring bug (fail fast, no silent fallback). When absent, the recipient
  // must be a selectable roster character; every other actor is rejected.
  const routingHubContext = normalizeConversationRoutingHubContext(activeConversation);
  if (routingHubContext === undefined) {
    if (!isSelectableCharacterId(actorId)) {
      throw giftReactionError(`conversation gift is only supported for selectable roster characters: ${actorId}`, {
        statusCode: 409,
        errorCode: 'GIFT_ACTOR_NOT_SELECTABLE'
      });
    }
  } else if (actorId !== ROUTING_PERSONA_CHARACTER_ID) {
    throw new Error(`routing hub gift requires actor ${ROUTING_PERSONA_CHARACTER_ID}`);
  }
  const promptProfile = routingHubContext !== undefined
    ? routingPersonaPromptProfile(routingHubContext.persona_variant, state)
    : context.profile;

  const promptDungeonSceneContext = dungeonSceneContextForPrompt({ dungeonSceneContext, state });
  const scene = buildPromptScene({
    world: context.world,
    state,
    location: context.location,
    dungeonSceneContext: promptDungeonSceneContext,
    routingHubContext
  });
  const prompt = buildCharacterPrompt({
    profile: promptProfile,
    scene,
    memories: context.memories,
    skills: context.skillsFile.skills ?? [],
    workRecords: context.selectedWorkRecords,
    currentConversation: activeConversation.messages ?? [],
    characterSpeechConstraints,
    conversationActorContext: conversationActorContextFromActiveConversation(activeConversation),
    speechSamples: speechSamplesOfConversation(activeConversation),
    turnType: 'gift_reaction',
    giftItemName: itemName,
    giftItemDescription: giftItem.description ?? null,
    playerInput: null
  });

  let reactionText;
  try {
    reactionText = String(await chatProvider({ prompt, state, profile: promptProfile, playerInput: null }) ?? '').trim();
  } catch (error) {
    if (error?.errorCode !== LLM_EMPTY_UTTERANCE_ERROR_CODE) throw error;
    reactionText = '';
  }
  if (!reactionText) {
    throw giftReactionError('gift reaction generation produced no text', {
      statusCode: 503,
      errorCode: 'GIFT_REACTION_GENERATION_FAILED'
    });
  }
  return {
    conversation: activeConversation,
    reaction_text: reactionText,
    handover_narration: conversationGiftHandoverNarration({ itemName })
  };
}

// One player turn and the reply to it. The player's side comes as exactly one of:
//   - playerInput: what the player said. The prompt carries it as the protagonist's utterance (主人公の発言) and the
//     record keeps it as the turn's user line.
//   - playerEventLine: a line describing what the player did (地の文, e.g. a showcase's 主人公が「…」を見せた。). The
//     prompt carries no utterance — the turn is generated as a continuation, and the caller states the act as facts
//     in dungeonSceneContext.prompt_tail_context — while the record keeps the line as the turn's user line, so the
//     act stays in the transcript from the next turn on.
export async function runConversationTurn({
  root,
  id,
  characterId = 'lina',
  playerInput: spokenPlayerInput,
  playerEventLine,
  now = new Date().toISOString(),
  chatProvider = defaultChatProvider,
  emotionProvider = defaultEmotionProvider,
  workRecordRecallProvider = defaultWorkRecordRecallProvider,
  promptPrewarmProvider = defaultPromptPrewarmProvider,
  conversationContinuationProvider = defaultConversationContinuationProvider,
  conversationCutoffProvider = defaultConversationCutoffProvider,
  errandJudgmentContext,
  errandAchievementProvider,
  errandWrapUpProvider,
  studyCircleJudgmentContext,
  studyCircleAchievementProvider,
  studyCircleWrapUpProvider,
  stageMoveAgreementProvider = defaultStageMoveAgreementProvider,
  stageMoveDestinationProvider = defaultStageMoveDestinationProvider,
  stageMoveCutoffProvider = defaultStageMoveCutoffProvider,
  stageMoveOpeningProvider = defaultStageMoveOpeningProvider,
  routingDestinationProvider,
  routingTransitionProvider,
  routingGraduationGuideProvider,
  routingGraduationGuideContext,
  stageMoveLocationSituationRandom = Math.random,
  characterSpeechConstraints = [],
  dungeonSceneContext,
  routingHubContext,
  graduationPersonaVariant,
  onEmotion,
  onAssistantComplete,
  onEndEmotion,
  onStageMove,
  postTurnStatePolicy,
  settlement = NO_SETTLEMENT
}) {
  assertPostTurnStatePolicy(postTurnStatePolicy);
  if (!root) throw new Error('root is required');
  if (spokenPlayerInput !== undefined && playerEventLine !== undefined) {
    throw new Error('playerInput and playerEventLine are exclusive');
  }
  if (playerEventLine !== undefined && (typeof playerEventLine !== 'string' || !playerEventLine.trim())) {
    throw new Error('playerEventLine must be a non-empty string');
  }
  if (playerEventLine === undefined && !spokenPlayerInput) throw new Error('playerInput is required');
  // The utterance every prompt and provider sees (null for an event turn) and the line the record keeps.
  const playerInput = playerEventLine === undefined ? spokenPlayerInput : null;
  const recordedPlayerLine = playerEventLine === undefined ? spokenPlayerInput : playerEventLine;
  const save = captureSave({ root });
  const requestedConversationId = id == null ? null : assertValidConversationId(id);
  const promptRoutingHubContext = normalizeRoutingHubContext(routingHubContext);
  // The graduation guide (routing week-50) is a hub-only overlay: it presents the top-N characters and judges
  // the player's chosen graduation partner instead of a routing destination. It only applies to the routing
  // hub persona turn, so a guide context without a routing hub context is a wiring bug — fail fast.
  const promptRoutingGraduationGuideContext = normalizeRoutingGraduationGuideContext(routingGraduationGuideContext);
  if (promptRoutingGraduationGuideContext !== undefined && promptRoutingHubContext === undefined) {
    throw new Error('routingGraduationGuideContext requires routingHubContext');
  }

  const state = await readJson(root, 'game_data/runtime_state.json');
  const actor = resolveDialogueActor(characterId);
  const actorId = actor.id;
  assertRoutingHubActor(actorId, promptRoutingHubContext);
  const [locations, profile, flags, skillsFile, memories, allWorkRecords, previousConversation, world] = await Promise.all([
    readJson(root, 'game_data/locations.json'),
    readJson(root, `${actor.basePath}/profile.json`),
    readJson(root, `${actor.basePath}/flags.json`),
    readSkillsFile(root, actorId),
    listJson(root, `${actor.basePath}/memory`),
    listMarkdownRecords(root, `${actor.basePath}/work_records`),
    readConversationIfExists(root, requestedConversationId ?? state.last_conversation_id),
    loadWorldSettings({ root })
  ]);
  mergeDialogueActorFlagsIntoState({ state, actor, flagsFile: flags });

  const resolvedActiveConversation = requestedConversationId === null
    ? resolveActiveConversation({ state, characterId: actorId, conversation: previousConversation })
    : requireContinuedConversation({ conversationId: requestedConversationId, characterId: actorId, conversation: previousConversation });
  const activeConversation = promptRoutingHubContext === undefined
    ? resolvedActiveConversation
    : resolveRoutingHubActiveConversation({
      activeConversation: resolvedActiveConversation,
      requestedConversationId,
      routingHubContext: promptRoutingHubContext
    });
  const currentConversation = activeConversation?.messages ?? [];
  const pendingRecallEntries = normalizePendingRecalledWorkRecords(activeConversation, allWorkRecords);
  const pendingRecallIds = pendingRecallEntries.map((entry) => entry.id);
  const pendingRecallRecords = allWorkRecords.filter((record) => pendingRecallIds.includes(record.id));
  const selectedWorkRecords = mergeWorkRecordsById(
    selectRelevantWorkRecords(allWorkRecords, playerInput),
    pendingRecallRecords
  );
  const continuityPromptContext = buildContinuityPromptContext({
    memories,
    workRecords: selectedWorkRecords,
    allWorkRecords
  });
  const location = locations.find((item) => item.id === state.current_location_id);
  const promptDungeonSceneContext = dungeonSceneContextForPrompt({ dungeonSceneContext, state });
  const injectedRecordScene = injectedConversationRecordScene(dungeonSceneContext);
  // Defensive invariant against injected-scene route omissions. An in-progress injected-scene conversation
  // (dungeon / errand / study circle / atelier) must be continued with its injected scene re-supplied EVERY
  // turn — that scene is what stamps location_name / visible_situation back onto the record. If a caller
  // continues such a conversation without a scene (injectedRecordScene === null), the record below would
  // inherit the injected source_type but be written in the field shape (location_id / time_slot), which
  // finalization's stage-descriptor guard then rejects. Fail fast BEFORE any provider call or record write so
  // a route that forgets to inject the scene cannot corrupt the conversation log. A routing hub turn overrides
  // source_type to the hub type and is exempt; field / event / new_game turns keep a non-injected
  // source_type and are byte-for-byte unaffected.
  if (
    promptRoutingHubContext === undefined
    && injectedRecordScene === null
    && activeConversation
    && INJECTED_SCENE_SOURCE_TYPES.has(activeConversation.source_type)
  ) {
    throw new Error(`${activeConversation.source_type} conversation must be continued with its injected scene`);
  }
  const promptProfile = promptRoutingHubContext !== undefined
    ? routingPersonaPromptProfile(promptRoutingHubContext.persona_variant, state)
    : isGraduationPersonaPhase2({ actorId, routingHubContext: promptRoutingHubContext, state, activeConversation })
      ? graduationPersonaPromptProfile(graduationPersonaVariant, state)
      : profile;
  const pendingEventContext = resolveEventContextForPrompt({
    eventContext: state.pending_interaction_context ?? null,
    allWorkRecords,
    displayName: promptProfile.display_name
  });
  const conversationActorContext = activeConversation
    ? conversationActorContextFromActiveConversation(activeConversation)
    : appendWeeklyActivityFacts(
      await buildConversationActorContextSnapshot({ root, actor, profile }),
      state,
      actor.id
    );
  const speechSamples = activeConversation
    ? speechSamplesOfConversation(activeConversation)
    : await readSpeechSamples({ storage: storageFor(root), actorId });
  const promptArgs = {
    profile: promptProfile,
    scene: buildPromptScene({
      world,
      state,
      location,
      dungeonSceneContext: promptDungeonSceneContext,
      routingHubContext: promptRoutingHubContext,
      routingGraduationGuideContext: promptRoutingGraduationGuideContext
    }),
    memories: continuityPromptContext.memoriesForPrompt,
    skills: skillsFile.skills ?? [],
    workRecords: continuityPromptContext.workRecordsForPrompt,
    currentConversation,
    characterSpeechConstraints,
    conversationActorContext,
    speechSamples,
    eventContext: state.current_interaction_character_id === actorId ? pendingEventContext : null,
    // Every request of this turn carries the same lines; the conversation record's messages never do.
    mentionedCharacterFacts: await buildMentionedCharacterFacts({ root, actor, playerInput, currentConversation, routingHubContext: promptRoutingHubContext }),
    playerInput
  };
  const emotionPrompt = buildCharacterPrompt({ ...promptArgs, turnType: 'emotion_choice' });
  const emotion = normalizeEmotionChoice(await emotionProvider({ prompt: emotionPrompt, state, profile: promptProfile, playerInput, currentConversation }));
  onEmotion?.(emotion);

  // The reply is shown with the chosen face, so its prompt states that face; the judgments of the turn are prompted from
  // promptArgs, which does not carry it.
  const replyPromptArgs = { ...promptArgs, replyExpression: emotion.expression };
  // (A) On a graduation guide continuation turn the persona's speech uses a dedicated final instruction
  // (turnType 'graduation_guide_reply') instead of the default one, so it draws out or receives
  // the choice of the partner rather than routing to a normal destination. An explicit branch on the guide context —
  // no silent fallback — keeps every non-guide reply on the unchanged default instruction. The emotion / helper
  // prompts keep the default turnType and are byte-equivalent.
  const prompt = promptRoutingGraduationGuideContext !== undefined
    ? buildCharacterPrompt({
      ...replyPromptArgs,
      turnType: 'graduation_guide_reply',
      graduationGuideCandidates: promptRoutingGraduationGuideContext.candidates
    })
    : buildCharacterPrompt(replyPromptArgs);

  const generatedAssistantText = await chatProvider({ prompt, state, profile: promptProfile, playerInput, emotion });
  onAssistantComplete?.({ content: generatedAssistantText, emotion });
  // The face the reply ends on, chosen once the whole reply is written and before any judgment of the turn. Its prompt
  // is the judgments' prompt up to the final instruction (the history with this exchange in it), so they share the prefix.
  const playerMessage = { role: 'user', content: recordedPlayerLine };
  const replyMessage = { role: 'assistant', content: generatedAssistantText, ...emotion };
  const repliedConversation = [...currentConversation, playerMessage, replyMessage];
  const endEmotion = parseEndEmotionChoice(await emotionProvider({
    prompt: buildCharacterPrompt({
      ...promptArgs,
      currentConversation: repliedConversation,
      playerInput: null,
      turnType: 'end_emotion_choice'
    }),
    state,
    profile: promptProfile,
    playerInput,
    currentConversation: repliedConversation
  }));
  onEndEmotion?.(endEmotion);
  const provisionalMessages = [...currentConversation, playerMessage, { ...replyMessage, ...endEmotion }];
  // Every utterance that follows the reply within this turn keeps the face the reply ended on, from its first word to
  // its last.
  const followUpEmotion = {
    expression: endEmotion.end_expression,
    face_emotion_variant_id: endEmotion.end_face_emotion_variant_id,
    ...endEmotion
  };
  const followUpPromptArgs = { ...promptArgs, replyExpression: followUpEmotion.expression };
  // Those utterances (the new-stage opening aside) are prompted from the history before the turn, then the player's
  // utterance and the reply once each. provisionalMessages already holds both, so it is never the history here.
  const followUpReplyPromptArgs = { ...followUpPromptArgs, generatedAssistantText };
  let continueConversation;
  let continuationPrompt = null;
  let continuationModelResponse = null;
  let cutoffPrompt = null;
  let cutoffAssistantText = null;
  let errandAchievementJudgment = null;
  let errandAchievement = null;
  let studyCircleAchievementJudgment = null;
  let studyCircleAchievement = null;
  let graduationGuideSelectionJudgment = null;
  let graduationGuideSelection = null;
  let nextMessages;
  let routingDestinationResult = null;
  let routingDestinationJudgment = null;
  // A normal-week hub turn judges the destination first, on the player's utterance and the guide's reply together. A
  // decided destination (the title included) is the send-off: the conversation closes with the transition reply, and
  // neither the continuation judgment nor the cutoff reply runs. Only an undecided turn goes on to the continuation
  // judgment below.
  if (promptRoutingHubContext !== undefined && promptRoutingGraduationGuideContext === undefined) {
    assertRoutingDestinationProvider(routingDestinationProvider);
    // Week-filtered candidate set (single source): an event week offers only the fixed event + the
    // neutral exit; a non-event week offers the current catalog plus the gated destinations this hub context
    // has unlocked. The prompt, the provider hint, and the accepted set all read the same rows of that set so
    // they cannot drift — and the unlock (fail-closed) reads from the same stored hub context throughout.
    const weekRoutingDestinationChoices = routingDestinationChoicesForState(state, promptRoutingHubContext.unlocked_gated_destination_ids ?? []);
    const routingDestinationPrompt = buildCharacterPrompt({
      ...promptArgs,
      currentConversation: provisionalMessages,
      playerInput: null,
      turnType: 'routing_destination_selection',
      destinations: weekRoutingDestinationChoices
    });
    const routingDestinationModelResponse = await routingDestinationProvider({
      prompt: routingDestinationPrompt,
      state,
      profile: promptProfile,
      playerInput,
      generatedAssistantText,
      currentConversation: provisionalMessages,
      destinations: weekRoutingDestinationChoices
    });
    const routingDestinationAnswer = parseRoutingDestinationAnswer(routingDestinationModelResponse, weekRoutingDestinationChoices);
    const routingDestination = routingDestinationAnswer?.destination ?? null;
    const mapRegion = routingDestinationAnswer?.map_region ?? null;
    routingDestinationJudgment = {
      prompt: routingDestinationPrompt,
      model_response: String(routingDestinationModelResponse ?? '').trim(),
      decided: routingDestination !== null,
      destination_id: routingDestination?.id ?? null,
      map_region: mapRegion
    };
    if (routingDestination) {
      assertRoutingTransitionProvider(routingTransitionProvider);
      const routingTransitionPrompt = buildCharacterPrompt({
        ...followUpReplyPromptArgs,
        turnType: 'routing_transition_reply',
        routingDestination
      });
      const routingTransitionAssistantText = String(await routingTransitionProvider({
        prompt: routingTransitionPrompt,
        state,
        profile: promptProfile,
        playerInput,
        emotion: followUpEmotion,
        generatedAssistantText,
        currentConversation: provisionalMessages,
        destination: routingDestination
      }) ?? '').trim();
      if (!routingTransitionAssistantText) throw new Error('routing transition reply is required');
      onAssistantComplete?.({ content: routingTransitionAssistantText, emotion: followUpEmotion });
      const routingDestinationNarration = buildRoutingDestinationNarration(routingDestination);
      nextMessages = [
        ...provisionalMessages,
        { role: 'assistant', content: routingTransitionAssistantText, ...followUpEmotion },
        { role: 'system', content: routingDestinationNarration }
      ];
      routingDestinationJudgment = {
        ...routingDestinationJudgment,
        destination_label: routingDestination.label,
        transition_prompt: routingTransitionPrompt,
        transition_assistant_text: routingTransitionAssistantText,
        narration: routingDestinationNarration
      };
      routingDestinationResult = {
        destination_id: routingDestination.id,
        destination_label: routingDestination.label,
        map_region: mapRegion,
        transition_assistant_text: routingTransitionAssistantText,
        narration: routingDestinationNarration
      };
    }
  }
  if (promptRoutingGraduationGuideContext !== undefined) {
    // Graduation guide turn (routing week 50): the partner-selection judgment REPLACES the continuation
    // judgment. The guide conversation continues until the player picks one of the presented characters — it
    // is never unilaterally cut off by the persona and never decides a routing destination. A judged 'none'
    // (or the strict parser rejecting an unusable answer) keeps the conversation going; a matched candidate id
    // confirms the graduation partner and ends this turn so phase 2 (the character event) can begin.
    assertRoutingGraduationGuideProvider(routingGraduationGuideProvider);
    const candidates = promptRoutingGraduationGuideContext.candidates;
    // The guide persona (案内人自身) is a permanent selection option alongside the memory-ranked candidates:
    // its id is the fixed routing persona actor id, its display name the effective variant proper name. It is
    // presented to the judgment (in the candidate table) and accepted by the parse, so the presented options
    // and the closed judgment set never disagree. A guide turn always carries the hub context (asserted
    // above), so the variant is available here without threading graduationPersonaVariant.
    const guidePersonaOption = {
      character_id: ROUTING_PERSONA_CHARACTER_ID,
      display_name: routingPersonaDisplayName(promptRoutingHubContext.persona_variant)
    };
    const selectionCandidates = [...candidates, guidePersonaOption];
    const selectionPrompt = buildCharacterPrompt({
      ...promptArgs,
      currentConversation: provisionalMessages,
      playerInput: null,
      turnType: 'graduation_guide_selection',
      graduationGuideCandidates: selectionCandidates
    });
    const selectionModelResponse = await routingGraduationGuideProvider({
      prompt: selectionPrompt,
      state,
      profile: promptProfile,
      playerInput,
      generatedAssistantText,
      currentConversation: provisionalMessages,
      candidates: selectionCandidates
    });
    const selectedCandidate = parseGraduationGuideSelectionAnswer(selectionModelResponse, candidates, guidePersonaOption);
    continueConversation = selectedCandidate === null;
    if (selectedCandidate) {
      const narration = buildGraduationGuideSelectionNarration(selectedCandidate);
      nextMessages = [
        ...provisionalMessages,
        { role: 'system', content: narration }
      ];
      graduationGuideSelection = {
        character_id: selectedCandidate.character_id,
        display_name: selectedCandidate.display_name,
        narration
      };
    } else {
      nextMessages = provisionalMessages;
    }
    graduationGuideSelectionJudgment = {
      prompt: selectionPrompt,
      model_response: String(selectionModelResponse ?? '').trim(),
      decided: selectedCandidate !== null,
      character_id: selectedCandidate?.character_id ?? null,
      candidate_character_ids: candidates.map((candidate) => candidate.character_id),
      ...(selectedCandidate ? { display_name: selectedCandidate.display_name, narration: graduationGuideSelection.narration } : {})
    };
  } else if (errandJudgmentContext !== undefined) {
    // Errand turn: the per-turn achievement judgment REPLACES the continuation judgment. An errand ends
    // only by achievement (server-side auto-end, this turn) or by the player's manual exit; the client
    // character never unilaterally cuts an errand off. condition_text is the authored, per-type achievement
    // condition, judged against the full provisional transcript as a strict true/false.
    assertErrandAchievementProvider(errandAchievementProvider);
    const conditionText = errandJudgmentContext.condition_text;
    if (typeof conditionText !== 'string' || !conditionText.trim()) {
      throw new Error('errandJudgmentContext.condition_text is required for an errand turn');
    }
    const achievementPrompt = buildCharacterPrompt({
      ...promptArgs,
      currentConversation: provisionalMessages,
      playerInput: null,
      turnType: 'errand_achievement_judgment',
      errandCondition: conditionText
    });
    const achievementModelResponse = await errandAchievementProvider({
      prompt: achievementPrompt,
      state,
      profile: promptProfile,
      playerInput,
      generatedAssistantText,
      currentConversation: provisionalMessages,
      condition_text: conditionText
    });
    const achieved = parseErrandAchievementJudgment(achievementModelResponse);
    continueConversation = !achieved;
    let wrapUpPrompt = null;
    let wrapUpAssistantText = null;
    if (achieved) {
      assertErrandWrapUpProvider(errandWrapUpProvider);
      wrapUpPrompt = buildCharacterPrompt({
        ...followUpReplyPromptArgs,
        turnType: 'errand_wrap_up_reply'
      });
      wrapUpAssistantText = String(await errandWrapUpProvider({
        prompt: wrapUpPrompt,
        state,
        profile: promptProfile,
        playerInput,
        emotion: followUpEmotion,
        generatedAssistantText,
        currentConversation: provisionalMessages,
        condition_text: conditionText
      }) ?? '').trim();
      if (!wrapUpAssistantText) throw new Error('errand wrap-up reply is required');
      onAssistantComplete?.({ content: wrapUpAssistantText, emotion: followUpEmotion });
      nextMessages = [
        ...provisionalMessages,
        { role: 'assistant', content: wrapUpAssistantText, ...followUpEmotion }
      ];
      errandAchievement = {
        condition_text: conditionText,
        model_response: String(achievementModelResponse ?? '').trim(),
        wrap_up_assistant_text: wrapUpAssistantText
      };
    } else {
      nextMessages = provisionalMessages;
    }
    errandAchievementJudgment = {
      condition_text: conditionText,
      prompt: achievementPrompt,
      model_response: String(achievementModelResponse ?? '').trim(),
      achieved,
      generated_assistant_text: generatedAssistantText,
      wrap_up_prompt: wrapUpPrompt,
      wrap_up_assistant_text: wrapUpAssistantText
    };
  } else if (studyCircleJudgmentContext !== undefined) {
    // Study circle turn: the exact mirror of the errand branch above. The per-turn achievement judgment
    // REPLACES the continuation judgment; a study circle ends only by achievement (server-side auto-end, this
    // turn) or by the player's manual exit, never by a unilateral character cutoff. condition_text is the
    // authored, per-type achievement condition, judged against the full provisional transcript as a strict
    // true/false.
    assertStudyCircleAchievementProvider(studyCircleAchievementProvider);
    const conditionText = studyCircleJudgmentContext.condition_text;
    if (typeof conditionText !== 'string' || !conditionText.trim()) {
      throw new Error('studyCircleJudgmentContext.condition_text is required for a study circle turn');
    }
    const achievementPrompt = buildCharacterPrompt({
      ...promptArgs,
      currentConversation: provisionalMessages,
      playerInput: null,
      turnType: 'study_circle_achievement_judgment',
      studyCircleCondition: conditionText
    });
    const achievementModelResponse = await studyCircleAchievementProvider({
      prompt: achievementPrompt,
      state,
      profile: promptProfile,
      playerInput,
      generatedAssistantText,
      currentConversation: provisionalMessages,
      condition_text: conditionText
    });
    const achieved = parseStudyCircleAchievementJudgment(achievementModelResponse);
    continueConversation = !achieved;
    let wrapUpPrompt = null;
    let wrapUpAssistantText = null;
    if (achieved) {
      assertStudyCircleWrapUpProvider(studyCircleWrapUpProvider);
      wrapUpPrompt = buildCharacterPrompt({
        ...followUpReplyPromptArgs,
        turnType: 'study_circle_wrap_up_reply'
      });
      wrapUpAssistantText = String(await studyCircleWrapUpProvider({
        prompt: wrapUpPrompt,
        state,
        profile: promptProfile,
        playerInput,
        emotion: followUpEmotion,
        generatedAssistantText,
        currentConversation: provisionalMessages,
        condition_text: conditionText
      }) ?? '').trim();
      if (!wrapUpAssistantText) throw new Error('study circle wrap-up reply is required');
      onAssistantComplete?.({ content: wrapUpAssistantText, emotion: followUpEmotion });
      nextMessages = [
        ...provisionalMessages,
        { role: 'assistant', content: wrapUpAssistantText, ...followUpEmotion }
      ];
      studyCircleAchievement = {
        condition_text: conditionText,
        model_response: String(achievementModelResponse ?? '').trim(),
        wrap_up_assistant_text: wrapUpAssistantText
      };
    } else {
      nextMessages = provisionalMessages;
    }
    studyCircleAchievementJudgment = {
      condition_text: conditionText,
      prompt: achievementPrompt,
      model_response: String(achievementModelResponse ?? '').trim(),
      achieved,
      generated_assistant_text: generatedAssistantText,
      wrap_up_prompt: wrapUpPrompt,
      wrap_up_assistant_text: wrapUpAssistantText
    };
  } else if (routingDestinationResult) {
    continueConversation = true;
  } else {
    continuationPrompt = buildCharacterPrompt({
      ...promptArgs,
      turnType: 'conversation_continuation_judgment'
    });
    continuationModelResponse = await conversationContinuationProvider({
      prompt: continuationPrompt,
      state,
      profile: promptProfile,
      playerInput,
      generatedAssistantText,
      currentConversation: provisionalMessages
    });
    continueConversation = parseConversationContinuationChoice(continuationModelResponse);
    cutoffPrompt = continueConversation ? null : buildCharacterPrompt({
      ...followUpReplyPromptArgs,
      turnType: 'conversation_cutoff_reply'
    });
    cutoffAssistantText = continueConversation ? null : await conversationCutoffProvider({
      prompt: cutoffPrompt,
      state,
      profile: promptProfile,
      playerInput,
      emotion: followUpEmotion,
      generatedAssistantText,
      currentConversation: provisionalMessages
    });
    if (cutoffAssistantText) {
      onAssistantComplete?.({ content: cutoffAssistantText, emotion: followUpEmotion });
    }
    nextMessages = continueConversation ? provisionalMessages : [
      ...provisionalMessages,
      { role: 'assistant', content: cutoffAssistantText, ...followUpEmotion }
    ];
  }
  let stageMove = null;
  let postTurnPromptArgs = promptArgs;
  if (continueConversation && postTurnStatePolicy.stageMoveEnabled && promptRoutingHubContext === undefined) {
    const stageMoveRecentConversation = recentStageMoveConversation(provisionalMessages);
    const stageMoveAgreementPrompt = buildCharacterPrompt({
      ...promptArgs,
      currentConversation: stageMoveRecentConversation,
      playerInput: null,
      turnType: 'stage_move_agreement_judgment'
    });
    const rawStageMoveAgreement = await stageMoveAgreementProvider({
      prompt: stageMoveAgreementPrompt,
      state,
      profile: promptProfile,
      playerInput,
      generatedAssistantText,
      currentConversation: stageMoveRecentConversation
    });
    const stageMoveAgreed = normalizeStrictBooleanChoice(rawStageMoveAgreement, 'stage move agreement');
    if (stageMoveAgreed) {
      const destinations = selectableDestinationLocations({
        locations,
        currentLocationId: state.current_location_id,
        random: stageMoveLocationSituationRandom
      });
      const stageMoveDestinationPrompt = buildCharacterPrompt({
        ...promptArgs,
        currentConversation: provisionalMessages,
        playerInput: null,
        turnType: 'stage_move_destination_selection',
        destinations
      });
      const rawStageMoveDestination = await stageMoveDestinationProvider({
        prompt: stageMoveDestinationPrompt,
        state,
        profile: promptProfile,
        playerInput,
        generatedAssistantText,
        currentConversation: provisionalMessages,
        destinations
      });
      const stageMoveDestination = parseStageMoveDestinationAnswer(rawStageMoveDestination, destinations);
      if (stageMoveDestination) {
        const stageMoveCutoffPrompt = buildCharacterPrompt({
          ...followUpReplyPromptArgs,
          turnType: 'stage_move_cutoff_reply'
        });
        const stageMoveCutoffAssistantText = String(await stageMoveCutoffProvider({
          prompt: stageMoveCutoffPrompt,
          state,
          profile: promptProfile,
          playerInput,
          emotion: followUpEmotion,
          generatedAssistantText,
          currentConversation: provisionalMessages,
          destination: stageMoveDestination
        }) ?? '').trim();
        if (!stageMoveCutoffAssistantText) throw new Error('stage move cutoff reply is required');
        onAssistantComplete?.({ content: stageMoveCutoffAssistantText, emotion: followUpEmotion });
        // The move is announced between the cutoff (the last line at the old stage) and the new-stage opening, so a
        // screen can move its stage before the opening line arrives.
        onStageMove?.({
          to_location_id: stageMoveDestination.location_id,
          to_location_name: stageMoveDestination.location_name,
          to_visible_situation: stageMoveDestination.location_visible_situation
        });

        const stageMoveNarration = buildStageMoveNarration(stageMoveDestination);
        const stageMoveContextMessages = [
          ...provisionalMessages,
          { role: 'assistant', content: stageMoveCutoffAssistantText, ...followUpEmotion },
          { role: 'system', content: stageMoveNarration },
          { role: 'system', content: stageMoveGuidanceMessage() }
        ];
        const stageMoveScene = {
          ...promptArgs.scene,
          location_name: stageMoveDestination.location_name,
          visible_situation: stageMoveDestination.location_visible_situation ?? ''
        };
        const stageMoveOpeningPromptArgs = {
          ...followUpPromptArgs,
          scene: stageMoveScene,
          currentConversation: stageMoveContextMessages,
          playerInput: null
        };
        const stageMoveOpeningPrompt = buildCharacterPrompt(stageMoveOpeningPromptArgs);
        const stageMoveOpeningAssistantText = await stageMoveOpeningProvider({
          prompt: stageMoveOpeningPrompt,
          state,
          profile: promptProfile,
          currentConversation: stageMoveContextMessages,
          location: stageMoveDestination,
          destination: stageMoveDestination
        });
        const stageMoveOpeningMessage = {
          role: 'assistant',
          content: stageMoveOpeningAssistantText,
          ...followUpEmotion
        };
        onAssistantComplete?.({ content: stageMoveOpeningAssistantText, emotion: followUpEmotion });
        nextMessages = [
          ...stageMoveContextMessages,
          stageMoveOpeningMessage
        ];
        postTurnPromptArgs = {
          ...promptArgs,
          scene: stageMoveScene
        };
        stageMove = {
          to_location_id: stageMoveDestination.location_id,
          to_location_name: stageMoveDestination.location_name,
          to_visible_situation: stageMoveDestination.location_visible_situation,
          cutoff_assistant_text: stageMoveCutoffAssistantText,
          narration: stageMoveNarration,
          next_assistant_message: stageMoveOpeningMessage
        };
      }
    }
  }
  const candidateWorkRecordIds = uniqueExistingWorkRecordIds(
    linkedWorkRecordIdsFromContinuity({ memories, skills: skillsFile.skills ?? [] }),
    allWorkRecords
  );
  const recallPromptArgs = { ...postTurnPromptArgs, currentConversation: nextMessages, playerInput: null };
  const recallPrompt = buildCharacterPrompt({
    ...recallPromptArgs,
    turnType: 'work_record_recall',
    candidateWorkRecordIds
  });
  const recallDecision = candidateWorkRecordIds.length > 0
    ? await workRecordRecallProvider({
      prompt: recallPrompt,
      state,
      profile: promptProfile,
      currentConversation: nextMessages,
      memories,
      candidateWorkRecordIds
    })
    : { work_record_ids: [] };
  const allowedRecallIds = new Set(candidateWorkRecordIds);
  const recalledWorkRecordIds = uniqueExistingWorkRecordIds(recallDecision?.work_record_ids ?? recallDecision?.workRecordIds ?? [], allWorkRecords)
    .filter((id) => allowedRecallIds.has(id));
  const recalledWorkRecords = allWorkRecords.filter((record) => recalledWorkRecordIds.includes(record.id));
  const enrichedWorkRecords = mergeWorkRecordsById(continuityPromptContext.workRecordsForPrompt, recalledWorkRecords);
  // The prewarm serves the next turn of this conversation, so a turn that closes the conversation (a character
  // cutoff, an achieved errand / study circle, a settled dorm visit, a chosen graduation partner, a decided routing send-off) has no
  // user for it and does not run it.
  const conversationContinuesAfterTurn = continueConversation && !routingDestinationResult;
  const prewarmPrompt = conversationContinuesAfterTurn && recalledWorkRecords.length > 0
    ? buildCharacterPrompt({
      ...recallPromptArgs,
      workRecords: enrichedWorkRecords,
      turnType: 'prefix_prewarm'
    })
    : null;
  const retainedPendingRecallRecords = updatePendingRecalledWorkRecordsAfterTurn({
    pendingEntries: pendingRecallEntries,
    recalledIds: recalledWorkRecordIds
  });
  const academyWeekSnapshot = activeConversation
    ? academyWeekSnapshotOfConversation(activeConversation)
    : academyWeekSnapshotFromState(state, { routingHub: promptRoutingHubContext !== undefined });
  const conversation = {
    id: activeConversation?.id ?? assertValidConversationId(makeConversationId(now)),
    character_id: actorId,
    character_name: promptRoutingHubContext !== undefined ? promptProfile.display_name : activeConversation?.character_name ?? promptProfile.display_name,
    created_at: activeConversation?.created_at ?? now,
    updated_at: now,
    academy_week_number: academyWeekSnapshot.academy_week_number,
    academy_elapsed_weeks_at_start: academyWeekSnapshot.academy_elapsed_weeks_at_start,
    source_type: promptRoutingHubContext !== undefined
      ? ROUTING_HUB_SOURCE_TYPE
      : injectedRecordScene !== null
        ? injectedRecordScene.source_type
        : activeConversation?.source_type ?? state.pending_interaction_context?.source_type ?? 'field',
    event_flag_id: activeConversation?.event_flag_id ?? state.pending_interaction_context?.event_flag_id ?? null,
    event_label: activeConversation?.event_label ?? pendingEventContext?.event_label ?? null,
    source_conversation_id: activeConversation?.source_conversation_id ?? state.pending_interaction_context?.source_conversation_id ?? null,
    // The routing hub and an injected-scene session (dungeon / errand / study) are not field locations: the
    // record omits location_id / time_slot (「該当しない」). Neither turn triggers a stage move (routing
    // destinations replace it for the hub; the companion policy disables it for injected-scene sessions), so no
    // field location leaks. An injected-scene turn carries that session's location_name / visible_situation;
    // field sessions keep location_id / time_slot.
    ...(promptRoutingHubContext !== undefined
      ? {}
      : injectedRecordScene !== null
        ? { location_name: injectedRecordScene.location_name, visible_situation: injectedRecordScene.visible_situation }
        : {
          location_id: stageMove?.to_location_id ?? activeConversation?.location_id ?? state.current_location_id,
          time_slot: activeConversation?.time_slot ?? state.time_slot
        }),
    conversation_actor_context: conversationActorContext,
    ...speechSamplesSnapshot(speechSamples),
    ...(promptRoutingHubContext !== undefined ? { routing_hub: promptRoutingHubContext } : {}),
    // The gift gate belongs to the conversation, not to one turn: every turn carries it on.
    ...(Object.hasOwn(activeConversation ?? {}, 'gift_given') ? { gift_given: activeConversation.gift_given } : {}),
    prompt,
    // A graduation guide, errand, or study circle turn records its judgment in place of the
    // continuation judgment (each replaces it). Every other turn keeps the continuation record; a turn that decided a
    // routing destination never asked, so its prompt and response are null.
    ...(promptRoutingGraduationGuideContext !== undefined
      ? { graduation_guide_judgment: graduationGuideSelectionJudgment }
      : errandJudgmentContext !== undefined
        ? { errand_achievement_judgment: errandAchievementJudgment }
        : studyCircleJudgmentContext !== undefined
          ? { study_circle_achievement_judgment: studyCircleAchievementJudgment }
          : {
            conversation_continuation: {
              prompt: continuationPrompt,
              model_response: continuationModelResponse,
              continue_conversation: continueConversation,
              generated_assistant_text: generatedAssistantText,
              cutoff_prompt: cutoffPrompt,
              cutoff_assistant_text: cutoffAssistantText
            }
          }),
    ...(routingDestinationJudgment ? { routing_destination_judgment: routingDestinationJudgment } : {}),
    work_record_recall: {
      candidate_work_record_ids: candidateWorkRecordIds,
      recalled_work_record_ids: recalledWorkRecordIds,
      prompt: recallPrompt,
      model_response: recallDecision
    },
    pending_recalled_work_record_ids: retainedPendingRecallRecords.map((entry) => entry.id),
    pending_recalled_work_records: retainedPendingRecallRecords,
    next_prompt_cache: prewarmPrompt ? {
      recalled_work_record_ids: recalledWorkRecordIds,
      prompt: prewarmPrompt,
      prewarm_text: null
    } : null,
    ...(stageMove ? { stage_move: stageMove } : {}),
    messages: nextMessages
  };
  // The turn lands on the save as it stands after the model has answered: the policy changes only what the turn owns.
  const nextState = await save.commit(async () => {
    if (activeConversation === null) {
      await assertConversationIdIsNew({ storage: save.storage, conversationId: conversation.id });
    } else if ((await save.storage.readJsonIfExists(conversationLogPath(conversation.id)))?.discarded_after_work_record_id) {
      // A finalization retry holds no conversation, so this one can have ended while the model was answering.
      throw conversationConflict(`the conversation has already ended: ${conversation.id}`, 'ROUTING_TURN_CONTEXT_MISMATCH');
    }
    const currentState = await save.storage.readJson('game_data/runtime_state.json');
    mergeDialogueActorFlagsIntoState({ state: currentState, actor, flagsFile: await save.storage.readJson(`${actor.basePath}/flags.json`) });
    const turnedState = postTurnStatePolicy(currentState, { conversation, actorId, stageMove });
    if (!turnedState || typeof turnedState !== 'object') throw new Error('postTurnStatePolicy must return state');
    await save.storage.writeJson(conversationLogPath(conversation.id), conversation);
    await save.storage.writeJson('game_data/runtime_state.json', turnedState);
    await settlement.run({ state: turnedState, conversation });
    return turnedState;
  }, { undo: ['game_data/runtime_state.json', conversationLogPath(conversation.id), ...settlement.undo] });

  const prewarm = prewarmPrompt
    ? await runPromptPrewarm({
      root,
      conversation,
      prewarmPrompt,
      state,
      profile: promptProfile,
      currentConversation: nextMessages,
      recalledWorkRecords,
      promptPrewarmProvider
    })
    : { conversation, failure: null };
  const turnResult = turnResultFor({ conversation: prewarm.conversation, state: nextState });
  if (prewarm.failure) throw promptPrewarmFailedError(prewarm.failure, turnResult);
  return turnResult;

  function turnResultFor(base) {
    if (graduationGuideSelection) return { ...base, routing_graduation_guide_selection: graduationGuideSelection };
    if (routingDestinationResult) return { ...base, routing_destination: routingDestinationResult };
    if (errandAchievement) return { ...base, errand_achievement: errandAchievement };
    if (studyCircleAchievement) return { ...base, study_circle_achievement: studyCircleAchievement };
    return stageMove ? { ...base, stage_move: stageMove } : base;
  }
}

export async function appendSkillRecord({ root, characterId, skillRecord }) {
  const actor = resolveDialogueActor(characterId);
  const relativePath = `${actor.basePath}/skills.json`;
  const skillsFile = await readSkillsFile(root, actor.id);
  const staticSkills = (skillsFile.skills ?? []).filter((skill) => skill.type !== 'self_change');
  const dynamicSkills = (skillsFile.skills ?? []).filter((skill) => skill.type === 'self_change' && skill.id !== skillRecord.id);
  const nextDynamicSkills = [...dynamicSkills, skillRecord].slice(-CONTINUITY_RECORD_LIMIT);
  const next = { ...skillsFile, skills: [...staticSkills, ...nextDynamicSkills] };
  await writeJson(root, relativePath, next);
}

async function discardConversationContent({ root, conversation, workRecordId, academyWeekSnapshot }) {
  await writeJson(root, conversationLogPath(conversation.id), {
    id: conversation.id,
    character_id: conversation.character_id,
    character_name: conversation.character_name,
    created_at: conversation.created_at,
    updated_at: conversation.updated_at,
    academy_week_number: academyWeekSnapshot.academy_week_number,
    academy_elapsed_weeks_at_start: academyWeekSnapshot.academy_elapsed_weeks_at_start,
    source_type: conversation.source_type ?? 'field',
    location_id: conversation.location_id,
    time_slot: conversation.time_slot,
    discarded_after_work_record_id: workRecordId,
    message_count: conversation.messages.length,
    prompt_discarded: true,
    messages: []
  });
}

// The explicit finalization policy for a dialogue actor kind: which post-turn provider set runs. Keeping it a
// resolved policy (rather than scattered `actor.kind` checks) makes the supported combinations explicit and
// fail-fast on an unsupported kind. `relationship` is split into independent `buddy` / `enemy` sub-policies
// because a homunculus can become a buddy but never an enemy. Each sub-policy carries `writeLog`: whether this
// relation emits its `buddy_updates` / `enemy_updates` log artifact. Character and creature emit both logs even
// when the relation is skipped (a `skipped:true` record), reproducing today's on-disk artifacts exactly; a
// homunculus emits the buddy log (it judges buddy) but no enemy log (it can never be an enemy). Character and
// creature reproduce today's behavior exactly. A homunculus runs memory/work-record, its own affinity (with the
// same +10 buddy delta), a buddy judgment, and the MP reserve line (it can join a run as a companion) — but no
// enemy judgment, stage flags/rewards, event flags/completions, or money.
function resolveConversationFinalizationPolicy(actor, conversation) {
  // The routing hub is a metaphysical meta-surface whose persona (案内人) is not an event character: a hub
  // conversation (迎え / 週次 / 卒業ガイド, all stamped source_type 'routing_hub') never drives the event-flag /
  // participant-override / completion judgments. Stage-flag judgment (already zero-candidate at the hub for
  // lack of a location_id), rewards, money, affinity, and relationship are unaffected. Every non-hub
  // conversation keeps the full trio.
  const isRoutingHubConversation = conversation.source_type === ROUTING_HUB_SOURCE_TYPE;
  // Items leave the bag by the words of an academy-map or Sanrin conversation only: an event keeps the player's items by
  // contract, and no other conversation asks about them.
  const judgesItemHandover = conversation.source_type === 'field';
  if (actor.kind === 'character') {
    const relationshipPolicy = actor.id === ROUTING_PERSONA_CHARACTER_ID
      ? { mode: 'skip', reason: 'routing_persona', writeLog: true }
      : { mode: 'judge', writeLog: true };
    return {
      kind: 'character',
      runFieldJudgments: true,
      judgesItemHandover,
      runEventJudgments: !isRoutingHubConversation,
      eventSkipReason: isRoutingHubConversation ? 'routing_hub_conversation' : null,
      relationship: { buddy: relationshipPolicy, enemy: relationshipPolicy },
      affinity: { mode: 'character' },
      // Only the selectable roster can join a run as a dungeon companion, so only they carry an MP
      // reserve line. The routing persona (a non-selectable character id) is skipped.
      mpReserve: isSelectableCharacterId(actor.id) ? { mode: 'judge' } : { mode: 'skip', reason: 'non_selectable_character' }
    };
  }
  if (actor.kind === 'creature') {
    const relationshipPolicy = { mode: 'skip', reason: 'creature_actor', writeLog: true };
    return {
      kind: 'creature',
      runFieldJudgments: true,
      judgesItemHandover,
      runEventJudgments: !isRoutingHubConversation,
      eventSkipReason: isRoutingHubConversation ? 'routing_hub_conversation' : null,
      relationship: { buddy: relationshipPolicy, enemy: relationshipPolicy },
      affinity: { mode: 'skip', reason: 'creature_actor' },
      mpReserve: { mode: 'skip', reason: 'creature_actor' }
    };
  }
  if (actor.kind === 'homunculus') {
    return {
      kind: 'homunculus',
      runFieldJudgments: false,
      fieldSkipReason: 'homunculus_actor',
      runEventJudgments: false,
      eventSkipReason: 'homunculus_actor',
      // A homunculus can be made a buddy (roster-crossing exclusive) but never an enemy: it judges and logs
      // buddy, and emits no enemy artifact at all.
      relationship: { buddy: { mode: 'judge', writeLog: true }, enemy: { mode: 'skip', reason: 'homunculus_actor', writeLog: false } },
      affinity: { mode: 'homunculus' },
      mpReserve: { mode: 'judge' }
    };
  }
  throw new Error(`unsupported dialogue actor kind for conversation finalization: ${actor.kind}`);
}

// Finalization progress phases (block-boundary vocabulary for the in-turn SSE loading-screen constellation).
// One drained job emits this closed set in order: memory update → skill-necessity → work-record draft →
// the grouped field/relation/affinity/MP judgments → the commit that applies all of them.
// The grouping keeps a multi-job drain within the constellation's 13-edge cap; any phase outside the set is a
// programming error and fail-fasts (no silent drop).
export const FINALIZATION_PROGRESS_PHASES = Object.freeze(['memory', 'skill', 'work_record', 'state_effects', 'commit']);
const FINALIZATION_PROGRESS_PHASE_SET = new Set(FINALIZATION_PROGRESS_PHASES);

export function reportFinalizationProgress(progressReporter, phase, characterId) {
  if (!FINALIZATION_PROGRESS_PHASE_SET.has(phase)) {
    throw new Error(`unsupported finalization progress phase: ${phase}`);
  }
  // A missing reporter means no observer is attached (a non-SSE finalize path); it is the explicit absence of
  // an observer, not a default value, so nothing is emitted. A present reporter must be callable.
  if (progressReporter == null) return;
  if (typeof progressReporter !== 'function') throw new Error('progressReporter must be a function when provided');
  progressReporter({ phase, character_id: characterId });
}

// Finalizes a conversation in two steps: the model answers everything first and nothing is written, then one journaled
// commit applies the answers to the save as it stands at that moment. What the player changed while the model was
// answering stays, and only what the finalization owns is written: the actor's records and affinity, the flags, the
// rewards and the money, the reserve line, the logs, the conversation record and this conversation's queued job.
//
//   leaveInteraction      the conversation ends with it: the save stands in no conversation afterwards.
//   keepLastConversation  last_conversation_id stays where it is (the retry of an older conversation).
//   settlement            what the caller settles in the same commit (NO_SETTLEMENT).
//
// A failure leaves the save as it was. The returned state is the applied one, before the settlement and with the job.
export async function finalizeConversation(args) {
  return await runOutsideRoutingReadScope(() => trackFinalization(() => finalizeConversationOnSave(args)));
}

async function finalizeConversationOnSave({
  root,
  conversationId,
  characterId = 'lina',
  now = new Date().toISOString(),
  leaveInteraction = false,
  keepLastConversation = false,
  settlement = NO_SETTLEMENT,
  progressReporter = null,
  ...generation
}) {
  if (!root) throw new Error('root is required');
  if (!conversationId) throw new Error('conversationId is required');
  if (progressReporter != null && typeof progressReporter !== 'function') {
    throw new Error('progressReporter must be a function when provided');
  }
  const normalizedConversationId = assertValidConversationId(conversationId);
  const actor = resolveDialogueActor(characterId);
  const save = captureSave({ root });
  const generated = await generateConversationFinalization({ ...generation, save, conversationId: normalizedConversationId, actor, now, progressReporter });
  if (settlement.prepare) {
    const { validator } = await readFinalizationOnSave({ storage: save.storage, conversationId: normalizedConversationId, actor, generated });
    await settlement.prepare({ acceptedMemory: validator.accepted_memory[0] ?? null });
  }
  const result = await save.commit(
    () => applyConversationFinalization({ save, conversationId: normalizedConversationId, actor, now, generated, leaveInteraction, keepLastConversation, settlement }),
    {
      undo: async () => [...await conversationFinalizationFiles({ storage: save.storage, conversationId: normalizedConversationId, actor, generated }), ...settlement.undo],
      journal: normalizedConversationId
    }
  );
  reportFinalizationProgress(progressReporter, 'commit', result.conversation.character_id);
  return result;
}

async function readConversationToFinalize({ storage, conversationId }) {
  const conversation = await storage.readJson(conversationLogPath(conversationId));
  if (conversation.discarded_after_work_record_id || await storage.readJsonIfExists(`game_data/logs/finalization/${conversationId}.json`) !== null) {
    throw new Error(`conversation already finalized: ${conversationId}`);
  }
  return conversation;
}

// The save's state with the actor's (and current buddy's, if different) flag files merged in.
async function readStateWithActorFlags({ storage, actor }) {
  const state = await storage.readJson('game_data/runtime_state.json');
  mergeDialogueActorFlagsIntoState({ state, actor, flagsFile: await storage.readJsonIfExists(`${actor.basePath}/flags.json`) });
  const buddyId = String(state.current_buddy_character_id ?? '').trim();
  if (buddyId && buddyId !== actor.id) {
    const buddyActor = resolveDialogueActor(buddyId);
    mergeDialogueActorFlagsIntoState({
      state,
      actor: buddyActor,
      flagsFile: await storage.readJsonIfExists(`${buddyActor.basePath}/flags.json`)
    });
  }
  return state;
}

function validateFinalizedRecords({ state, conversation, workRecordId, memoryUpdate, skillUpdate, workRecordUpdate }) {
  const academyWeekSnapshot = academyWeekSnapshotOfConversation(conversation);
  const workRecordDraft = {
    ...(workRecordUpdate.work_record ?? workRecordUpdate),
    id: workRecordId,
    source_conversation_id: conversation.id,
    work_record_id: workRecordId,
    academy_week_number: academyWeekSnapshot.academy_week_number,
    academy_elapsed_weeks_at_start: academyWeekSnapshot.academy_elapsed_weeks_at_start
  };
  return validateConversationRecordUpdates({
    sourceType: 'dialogue',
    state,
    memoryRecord: normalizeMemoryRecordForSave({ memoryUpdate, conversation, workRecordId }),
    skillRecord: skillUpdate.skipped ? null : { ...(skillUpdate.skill_record ?? skillUpdate), visibility: 'character_known', source_conversation_id: conversation.id, work_record_id: workRecordId },
    workRecordDraft,
    flagUpdateCandidates: workRecordDraft.flag_update_candidates ?? workRecordUpdate.flag_update_candidates ?? []
  });
}

// The field-anchored judgments (stage flags and their rewards, event flags, participant overrides, completions), each
// judged on what the ones before it accepted. Called twice: while generating, with the model as the providers and a
// storage that writes nothing, and while applying, with the model's answers as the providers and the save. A flag that
// is no candidate any more on the save as it stands then is rejected there; one that became a candidate meanwhile was
// never asked about and stays as it is.
async function runFieldJudgments({ root, storage, state, conversation, workRecordId, validator, finalizationPolicy, providers, now }) {
  const stageFlagJudgment = await judgeStageFlagsAfterConversation({
    root: storage,
    state,
    conversation,
    workRecordId,
    stageFlagJudgmentProvider: providers.stageFlagJudgmentProvider,
    now
  });
  const stageReward = await grantInventoryRewards({ root, storage, rewards: collectAcceptedStageFlagRewards(stageFlagJudgment) });
  const { inventory } = stageReward;
  const stateWithStageFlags = applyAcceptedStageFlags(applyAcceptedFlags(state, validator), stageFlagJudgment);
  if (!finalizationPolicy.runEventJudgments) {
    // Explicit hub-conversation skip of the event-flag / participant-override / completion judgments: no LM
    // call, no event_*_judgments log written, and no event flag / source / completion write to state.
    const eventSkip = { accepted: [], rejected: [], skipped: true, reason: finalizationPolicy.eventSkipReason };
    return {
      stageFlagJudgment,
      stageReward,
      eventFlagJudgment: { ...eventSkip },
      eventParticipantOverrideJudgment: { ...eventSkip },
      eventCompletionJudgment: { ...eventSkip },
      state: applyAcceptedEventCompletions(stateWithStageFlags, eventSkip)
    };
  }
  const eventFlagJudgment = await judgeEventFlagsAfterConversation({
    root: storage,
    state: stateWithStageFlags,
    inventory,
    conversation,
    workRecordId,
    eventFlagJudgmentProvider: providers.eventFlagJudgmentProvider,
    now
  });
  const stateAfterStageAndEvent = applyAcceptedEventFlags(stateWithStageFlags, eventFlagJudgment);
  const eventParticipantOverrideJudgment = await judgeEventParticipantOverridesAfterConversation({
    root: storage,
    state: stateAfterStageAndEvent,
    inventory,
    conversation,
    workRecordId,
    eventParticipantOverrideJudgmentProvider: providers.eventParticipantOverrideJudgmentProvider,
    now
  });
  const stateAfterParticipantOverrides = applyAcceptedEventParticipantOverrides(stateAfterStageAndEvent, eventParticipantOverrideJudgment);
  const eventCompletionJudgment = await judgeEventCompletionsAfterConversation({
    root: storage,
    state: stateAfterParticipantOverrides,
    conversation,
    workRecordId,
    eventCompletionJudgmentProvider: providers.eventCompletionJudgmentProvider,
    now
  });
  return {
    stageFlagJudgment,
    stageReward,
    eventFlagJudgment,
    eventParticipantOverrideJudgment,
    eventCompletionJudgment,
    state: applyAcceptedEventCompletions(stateAfterParticipantOverrides, eventCompletionJudgment)
  };
}

// Everything the model decides about the conversation, read off the save without writing to it. Every answer is parsed
// here, so an invalid one fails before the commit.
async function generateConversationFinalization({
  save,
  conversationId,
  actor,
  now,
  memoryUpdateProvider = defaultMemoryUpdateProvider,
  skillNecessityProvider = defaultSkillNecessityProvider,
  skillUpdateProvider = defaultSkillUpdateProvider,
  workRecordProvider = defaultWorkRecordProvider,
  stageFlagJudgmentProvider = defaultStageFlagJudgmentProvider,
  eventFlagJudgmentProvider = defaultEventFlagJudgmentProvider,
  eventCompletionJudgmentProvider = defaultEventCompletionJudgmentProvider,
  eventParticipantOverrideJudgmentProvider = defaultEventParticipantOverrideJudgmentProvider,
  moneyDeltaProvider = defaultMoneyDeltaProvider,
  buddyAgreementProvider = defaultBuddyAgreementProvider,
  enemyHostilityProvider = defaultEnemyHostilityProvider,
  affinityDeltaProvider,
  mpReserveProvider,
  preservePrefixClusterOrder = false,
  progressReporter
}) {
  const { root } = save;
  const storage = { ...save.storage, writeJson: async () => {} };
  const conversation = await readConversationToFinalize({ storage, conversationId });
  const state = await readStateWithActorFlags({ storage, actor });
  const finalizationPolicy = resolveConversationFinalizationPolicy(actor, conversation);
  const workRecordId = `wr_${conversation.id}`;

  let memoryUpdate;
  let skillNecessity;
  let workRecordUpdate;
  if (preservePrefixClusterOrder) {
    // Serial common-prefix cluster. Its block boundaries are the only place a finalization progress reporter fires the
    // memory/skill/work_record phases — emitted here because these awaits are already serial, so no ordering is
    // introduced for the UI. The Promise.all branch below is never serialized for progress: it carries no reporter.
    memoryUpdate = await memoryUpdateProvider({ conversation, state, workRecordId, now });
    reportFinalizationProgress(progressReporter, 'memory', conversation.character_id);
    skillNecessity = await skillNecessityProvider({ conversation, state, workRecordId, now });
    reportFinalizationProgress(progressReporter, 'skill', conversation.character_id);
    workRecordUpdate = await workRecordProvider({ conversation, state, workRecordId, now });
    reportFinalizationProgress(progressReporter, 'work_record', conversation.character_id);
  } else {
    [memoryUpdate, skillNecessity, workRecordUpdate] = await Promise.all([
      memoryUpdateProvider({ conversation, state, workRecordId, now }),
      skillNecessityProvider({ conversation, state, workRecordId, now }),
      workRecordProvider({ conversation, state, workRecordId, now })
    ]);
  }
  const necessary = skillNecessity?.necessary === true ? true : skillNecessity?.necessary === false ? false : null;
  const skillUpdate = necessary === true
    ? await skillUpdateProvider({ conversation, state, workRecordId, now })
    : {
      skipped: true,
      reason: necessary === false ? 'no_decisive_behavior_change' : 'invalid_skill_necessity_answer',
      raw_answer: String(skillNecessity?.raw_answer ?? '').trim(),
      source_conversation_id: conversation.id,
      work_record_id: workRecordId
    };

  let field = null;
  let money = null;
  if (finalizationPolicy.runFieldJudgments) {
    field = await runFieldJudgments({
      root,
      storage,
      state,
      conversation,
      workRecordId,
      validator: validateFinalizedRecords({ state, conversation, workRecordId, memoryUpdate, skillUpdate, workRecordUpdate }),
      finalizationPolicy,
      providers: { stageFlagJudgmentProvider, eventFlagJudgmentProvider, eventParticipantOverrideJudgmentProvider, eventCompletionJudgmentProvider },
      now
    });
    const currentMoney = field.stageReward.inventory.money;
    const candidates = finalizationPolicy.judgesItemHandover ? await loadHandoverCandidates({ root, storage }) : [];
    const handover = { candidates, deliveredItemId: conversation.gift_given?.item_id ?? null };
    const prompt = candidates.length > 0
      ? buildMoneyAndHandoverPrompt({ conversation, workRecordId, ...handover })
      : buildMoneyDeltaPrompt({ conversation, workRecordId, currentMoney });
    const raw = await moneyDeltaProvider({ prompt, conversation, state, workRecordId, now, currentMoney });
    money = {
      prompt,
      raw,
      ...(candidates.length > 0 ? parseMoneyAndHandoverAnswer(raw, handover) : { delta: parseMoneyDeltaAnswer(raw), handedOver: [] })
    };
  }

  // The judgments about the actor of the conversation: the prompt, the model's answer and what it means, or null where
  // the policy asks nothing.
  const judgeActor = async ({ prompt, provider, parse, extra = {} }) => {
    const raw = await provider({
      prompt,
      conversation,
      state,
      workRecordId,
      now,
      characterId: conversation.character_id,
      characterName: conversation.character_name ?? null,
      ...extra
    });
    return { prompt, raw, value: parse(raw) };
  };
  const buddy = finalizationPolicy.relationship.buddy.mode === 'skip' ? null : await judgeActor({
    prompt: buildBuddyAgreementPrompt({ conversation, workRecordId }),
    provider: buddyAgreementProvider,
    parse: parseBooleanOnlyAnswer
  });
  const enemyTargetWasEnemy = isCurrentEnemyCharacter(state, conversation.character_id);
  const enemyJudgmentKind = enemyTargetWasEnemy ? 'reconciliation' : 'hostility';
  const enemy = finalizationPolicy.relationship.enemy.mode === 'skip' ? null : {
    ...(await judgeActor({
      prompt: enemyTargetWasEnemy
        ? buildEnemyReconciliationPrompt({ conversation, workRecordId })
        : buildEnemyHostilityPrompt({ conversation, workRecordId }),
      provider: enemyHostilityProvider,
      parse: parseBooleanOnlyAnswer,
      extra: { judgmentKind: enemyJudgmentKind }
    })),
    judgmentKind: enemyJudgmentKind
  };
  let affinity = null;
  if (finalizationPolicy.affinity.mode !== 'skip') {
    if (typeof affinityDeltaProvider !== 'function') throw new Error('affinityDeltaProvider is required');
    affinity = await judgeActor({
      prompt: buildAffinityDeltaPrompt({ conversation, workRecordId }),
      provider: affinityDeltaProvider,
      parse: parseAffinityDeltaAnswer
    });
  }
  // MP reserve line: the companion behavior line the actor wants (0..100 percent, overwritten each conversation), for any
  // actor that can join a run as a dungeon companion. The parse is strict: a non-integer / out-of-range answer fails
  // fast, never silently keeping the old line.
  let mpReserve = null;
  if (finalizationPolicy.mpReserve.mode === 'judge') {
    if (typeof mpReserveProvider !== 'function') throw new Error('mpReserveProvider is required');
    const currentReservePercent = mpReservePercentFor(await loadMpReserveSurface({ storage }), conversation.character_id);
    mpReserve = await judgeActor({
      prompt: buildMpReservePrompt({ conversation, workRecordId, currentReservePercent }),
      provider: mpReserveProvider,
      parse: parseMpReservePercentAnswer,
      extra: { currentReservePercent }
    });
  }
  // All field/relation/affinity/MP-reserve judgments are decided by here — one grouped boundary before the commit.
  reportFinalizationProgress(progressReporter, 'state_effects', conversation.character_id);
  return { workRecordId, finalizationPolicy, memoryUpdate, skillUpdate, workRecordUpdate, field, money, buddy, enemy, affinity, mpReserve };
}

const FINALIZATION_LOG_DIRS = Object.freeze([
  'memory_updates',
  'skill_updates',
  'work_record_updates',
  'validator',
  'finalization',
  'stage_flag_judgments',
  'stage_reward_updates',
  'event_flag_judgments',
  'event_participant_override_judgments',
  'event_completion_judgments',
  'money_updates',
  'buddy_updates',
  'enemy_updates',
  'affinity_updates',
  'mp_reserve_updates'
]);

// The conversation and the state as the save stands, and the generated records that are accepted on them.
async function readFinalizationOnSave({ storage, conversationId, actor, generated }) {
  const { workRecordId, memoryUpdate, skillUpdate, workRecordUpdate } = generated;
  const conversation = await readConversationToFinalize({ storage, conversationId });
  const state = await readStateWithActorFlags({ storage, actor });
  return { conversation, state, validator: validateFinalizedRecords({ state, conversation, workRecordId, memoryUpdate, skillUpdate, workRecordUpdate }) };
}

// Every path applyConversationFinalization writes on the save as it stands, but for the settlement's own.
async function conversationFinalizationFiles({ storage, conversationId, actor, generated }) {
  const { state, validator } = await readFinalizationOnSave({ storage, conversationId, actor, generated });
  const leavesOf = (characterIds, leaf) => [...new Set(characterIds.filter(Boolean))].map((characterId) => `${resolveDialogueActor(characterId).basePath}/${leaf}`);
  return [
    'game_data/runtime_state.json',
    'game_data/player_inventory.json',
    'game_data/mp_reserve.json',
    conversationLogPath(conversationId),
    ...FINALIZATION_LOG_DIRS.map((dir) => `game_data/logs/${dir}/${conversationId}.json`),
    ...leavesOf(validator.accepted_memory.map((record) => record.character_id), 'memory'),
    ...leavesOf(validator.accepted_skills.map((record) => record.character_id), 'skills.json'),
    ...leavesOf([
      actor.id,
      state.current_buddy_character_id,
      ...normalizedEnemyCharacterIds(state),
      ...collectionRelationshipFlagActorIds(state),
      ...validator.accepted_flags.map((candidate) => candidate.character_id)
    ], 'flags.json'),
    `${actor.basePath}/work_records`,
    speechSamplesPath(actor.id),
    ...(generated.affinity === null ? [] : [`${actor.basePath}/affinity.json`])
  ];
}

// Applies the generated answers to the save as it stands, inside the save section.
async function applyConversationFinalization({ save, conversationId, actor, now, generated, leaveInteraction, keepLastConversation, settlement }) {
  const { root, storage } = save;
  const { workRecordId, finalizationPolicy, memoryUpdate, skillUpdate, workRecordUpdate } = generated;
  const { conversation, state, validator } = await readFinalizationOnSave({ storage, conversationId, actor, generated });
  const writeLog = (dir, value) => storage.writeJson(`game_data/logs/${dir}/${conversation.id}.json`, value);
  const updateHead = { conversation_id: conversation.id, work_record_id: workRecordId };
  const actorHead = { ...updateHead, character_id: conversation.character_id, character_name: conversation.character_name ?? null };

  await writeLog('memory_updates', memoryUpdate);
  await writeLog('skill_updates', skillUpdate);
  await writeLog('work_record_updates', workRecordUpdate);
  await writeLog('validator', validator);
  // Explicit finalization marker. Routing hub entry uses the pair to classify runtime_state.last_conversation_id when its
  // validator log is absent: no marker means an opening that was never finalized (a legitimate runtime state →
  // conversation_without_memory), a marker without its validator log means a finalized conversation whose validator was
  // lost (corrupt → fail-fast).
  await writeLog('finalization', { ...updateHead, finalized_at: now });

  const acceptedMemory = validator.accepted_memory[0] ?? null;
  const acceptedSkill = validator.accepted_skills[0] ?? null;
  if (acceptedMemory) {
    const memoryActor = resolveDialogueActor(acceptedMemory.character_id);
    await storage.writeJson(`${memoryActor.basePath}/memory/${acceptedMemory.id}.json`, acceptedMemory);
    await pruneFilesToLimit(root, `${memoryActor.basePath}/memory`, '.json');
  }
  if (acceptedSkill) await appendSkillRecord({ root, characterId: acceptedSkill.character_id, skillRecord: acceptedSkill });

  // Field-anchored side effects run for character/creature; a homunculus policy skips the whole region — no judgments,
  // no inventory/state mutations, and no logs — keeping only the accepted work-record flags on state.
  let field;
  let stageRewardUpdate;
  let moneyUpdate;
  if (finalizationPolicy.runFieldJudgments) {
    const answered = (judgment) => async () => judgment.raw_result;
    field = await runFieldJudgments({
      root,
      storage,
      state,
      conversation,
      workRecordId,
      validator,
      finalizationPolicy,
      providers: {
        stageFlagJudgmentProvider: answered(generated.field.stageFlagJudgment),
        eventFlagJudgmentProvider: answered(generated.field.eventFlagJudgment),
        eventParticipantOverrideJudgmentProvider: answered(generated.field.eventParticipantOverrideJudgment),
        eventCompletionJudgmentProvider: answered(generated.field.eventCompletionJudgment)
      },
      now
    });
    stageRewardUpdate = field.stageReward;
    await writeLog('stage_reward_updates', { ...updateHead, ...stageRewardUpdate, updated_at: now });
    const appliedMoney = await applyPlayerMoneyDelta({ root, storage, conversationId: conversation.id, delta: generated.money.delta, handedOver: generated.money.handedOver });
    const priorMoneyUpdate = appliedMoney.already_applied
      ? await storage.readJsonIfExists(`game_data/logs/money_updates/${conversation.id}.json`)
      : null;
    const handedOverItems = priorMoneyUpdate?.handed_over_items ?? appliedMoney.handed_over_items;
    moneyUpdate = {
      ...updateHead,
      raw_answer: String(generated.money.raw ?? '').trim(),
      delta: priorMoneyUpdate?.delta ?? appliedMoney.delta,
      before_money: priorMoneyUpdate?.before_money ?? appliedMoney.before_money,
      after_money: priorMoneyUpdate?.after_money ?? appliedMoney.after_money,
      already_applied: appliedMoney.already_applied === true,
      // On the log only when items left the bag.
      ...(handedOverItems.length > 0 ? { handed_over_items: handedOverItems } : {}),
      prompt: generated.money.prompt,
      updated_at: now
    };
    await writeLog('money_updates', moneyUpdate);
  } else {
    const fieldSkip = { skipped: true, reason: finalizationPolicy.fieldSkipReason };
    const judgmentSkip = { accepted: [], rejected: [], ...fieldSkip };
    field = {
      stageFlagJudgment: { ...judgmentSkip },
      eventFlagJudgment: { ...judgmentSkip },
      eventParticipantOverrideJudgment: { ...judgmentSkip },
      eventCompletionJudgment: { ...judgmentSkip },
      state: applyAcceptedEventCompletions(applyAcceptedFlags(state, validator), judgmentSkip)
    };
    stageRewardUpdate = { ...updateHead, ...fieldSkip, updated_at: now };
    moneyUpdate = { ...updateHead, ...fieldSkip, updated_at: now };
  }

  // A relation emits its log artifact per its `writeLog` policy: character and creature write both logs even
  // when the relation is skipped (a `skipped:true` record), a homunculus writes only the buddy log. A judged
  // relation always writes.
  const { buddy: buddyPolicy, enemy: enemyPolicy } = finalizationPolicy.relationship;
  const buddyEstablished = generated.buddy?.value === true;
  const enemyJudgmentKind = generated.enemy?.judgmentKind ?? null;
  const enemyHostilityJudged = enemyJudgmentKind === 'hostility' && generated.enemy.value === true;
  const enemyReconciled = enemyJudgmentKind === 'reconciliation' && generated.enemy.value === true;
  // Buddy agreement takes precedence when both buddy agreement and enemy hostility are judged true in the same
  // conversation. Reconciliation never applies ENEMY_AFFINITY_DELTA, and first-time hostility only applies it
  // when the character is not already an enemy on the save at commit time.
  const enemyEstablished = enemyHostilityJudged && !buddyEstablished;
  const applyEnemyHostilityDelta = enemyEstablished && !isCurrentEnemyCharacter(state, conversation.character_id);
  const buddyUpdate = generated.buddy === null
    ? { ...actorHead, skipped: true, reason: buddyPolicy.reason, updated_at: now }
    : {
      ...actorHead,
      flag: buddyFlagId(conversation.character_id),
      established: buddyEstablished,
      raw_answer: String(generated.buddy.raw ?? '').trim(),
      prompt: generated.buddy.prompt,
      updated_at: now
    };
  const enemyUpdate = generated.enemy === null
    ? { ...actorHead, skipped: true, reason: enemyPolicy.reason, updated_at: now }
    : {
      ...actorHead,
      flag: enemyFlagId(conversation.character_id),
      judgment_kind: enemyJudgmentKind,
      ...(enemyJudgmentKind === 'reconciliation'
        ? { resolved: enemyReconciled }
        : { established: enemyEstablished }),
      raw_answer: String(generated.enemy.raw ?? '').trim(),
      prompt: generated.enemy.prompt,
      updated_at: now
    };
  if (buddyPolicy.writeLog) await writeLog('buddy_updates', buddyUpdate);
  if (enemyPolicy.writeLog) await writeLog('enemy_updates', enemyUpdate);

  const affinityUpdate = await applyGeneratedAffinity({ root, storage, conversation, actorHead, finalizationPolicy, judged: generated.affinity, buddyEstablished, applyEnemyHostilityDelta, now });
  await writeLog('affinity_updates', affinityUpdate);

  let mpReserveUpdate;
  if (generated.mpReserve === null) {
    mpReserveUpdate = { ...actorHead, skipped: true, reason: finalizationPolicy.mpReserve.reason, updated_at: now };
  } else {
    const beforePercent = mpReservePercentFor(await loadMpReserveSurface({ storage }), conversation.character_id);
    await setMpReservePercent({ storage, characterId: conversation.character_id, percent: generated.mpReserve.value });
    mpReserveUpdate = {
      ...actorHead,
      raw_answer: String(generated.mpReserve.raw ?? '').trim(),
      before_percent: beforePercent,
      after_percent: generated.mpReserve.value,
      prompt: generated.mpReserve.prompt,
      updated_at: now
    };
    // Only an actual judgment writes a log file (matching money / buddy / enemy, which write no log for
    // an actor kind they do not apply to); the skipped record stays in the return object only.
    await writeLog('mp_reserve_updates', mpReserveUpdate);
  }

  let nextState = field.state;
  if (generated.buddy !== null) {
    nextState = applyBuddyAgreementToState(nextState, { characterId: conversation.character_id, established: buddyEstablished });
  }
  if (generated.enemy !== null) {
    nextState = applyEnemyRelationshipToState(nextState, {
      characterId: conversation.character_id,
      judgmentKind: enemyJudgmentKind,
      established: enemyEstablished,
      resolved: enemyReconciled
    });
  }
  // The save may already stand in another conversation (the retry of an older one): that one stays the active one.
  const standsInAnotherConversation = state.current_interaction_character_id != null && state.last_conversation_id != null;
  if (!keepLastConversation && !standsInAnotherConversation) nextState.last_conversation_id = conversation.id;
  if (leaveInteraction) {
    nextState.current_interaction_character_id = null;
    nextState.pending_interaction_context = null;
  }
  if (validator.accepted_work_record) {
    await writeText(root, `${actor.basePath}/work_records/${workRecordId}.md`, renderWorkRecordMarkdown({ id: workRecordId, draft: validator.accepted_work_record }));
    await pruneFilesToLimit(root, `${actor.basePath}/work_records`, '.md');
  }
  const actorFlagWriteIds = [...new Set([
    actor.id,
    state.current_buddy_character_id,
    nextState.current_buddy_character_id,
    ...normalizedEnemyCharacterIds(state),
    ...normalizedEnemyCharacterIds(nextState),
    ...collectionRelationshipFlagActorIds(state),
    ...validator.accepted_flags.map((candidate) => candidate.character_id)
  ].filter(Boolean))];
  await Promise.all(actorFlagWriteIds.map((targetActorId) => writeDialogueActorFlagsFromState({ root, state: nextState, actorId: targetActorId })));
  // Unconsumed routing-conversation pointer: the routing hub consumes any prior pointer (clears to null); an eligible
  // finalization (field/errand/study_circle/dungeon/homunculus) overwrites the single slot with its own identity —
  // never accumulating, never inferred. event/graduation/new_game and every other source_type keep the pointer untouched.
  if (conversation.source_type === ROUTING_HUB_SOURCE_TYPE) {
    nextState = clearUnconsumedRoutingConversationPointerInState(nextState);
    nextState = applyIntroducedPlayerNameToState(nextState, workRecordUpdate);
  } else if (ELIGIBLE_HUB_POINTER_SOURCE_TYPES.has(conversation.source_type)) {
    nextState = applyUnconsumedRoutingConversationPointerToState({
      state: nextState,
      conversation,
      terminalSignalAt: now
    });
  }
  const settledState = removePendingFinalizationInState(nextState, conversation.id);
  await storage.writeJson('game_data/runtime_state.json', settledState);
  if (validator.accepted_work_record) {
    await carrySpeechSamples({
      storage,
      actorId: actor.id,
      utterances: conversation.messages.filter((message) => message.role === 'assistant').map((message) => message.content)
    });
    await discardConversationContent({ root, conversation, workRecordId, academyWeekSnapshot: academyWeekSnapshotOfConversation(conversation) });
  }
  await settlement.run({ state: settledState, conversation, moneyUpdate });

  return {
    conversation: await storage.readJson(conversationLogPath(conversation.id)),
    memory_update: memoryUpdate,
    skill_update: skillUpdate,
    work_record_update: workRecordUpdate,
    stage_reward_update: stageRewardUpdate,
    money_update: moneyUpdate,
    buddy_update: buddyUpdate,
    enemy_update: enemyUpdate,
    affinity_update: affinityUpdate,
    mp_reserve_update: mpReserveUpdate,
    validator,
    stage_flags: field.stageFlagJudgment,
    event_flags: field.eventFlagJudgment,
    event_participant_overrides: field.eventParticipantOverrideJudgment,
    event_completions: field.eventCompletionJudgment,
    state: nextState,
    finalization_status: 'completed'
  };
}

// The ±10 conversation-end judgment on the actor's own affinity file, plus the buddy / enemy delta. A homunculus can be
// made a buddy but never an enemy, so it has no enemy delta.
async function applyGeneratedAffinity({ root, storage, conversation, actorHead, finalizationPolicy, judged, buddyEstablished, applyEnemyHostilityDelta, now }) {
  const { mode, reason } = finalizationPolicy.affinity;
  if (mode === 'skip') return { ...actorHead, skipped: true, reason, updated_at: now };
  const deltas = {
    conversationId: conversation.id,
    conversationDelta: judged.value,
    buddyDelta: buddyEstablished ? BUDDY_AFFINITY_DELTA : 0
  };
  let applied;
  if (mode === 'character') {
    applied = await applyCharacterAffinityDelta({ root, characterId: conversation.character_id, ...deltas, enemyDelta: applyEnemyHostilityDelta ? ENEMY_AFFINITY_DELTA : 0 });
  } else if (mode === 'homunculus') {
    applied = await applyHomunculusAffinityDelta({ storage, homunculusId: conversation.character_id, ...deltas });
  } else {
    throw new Error(`unsupported finalization affinity mode: ${mode}`);
  }
  const prior = applied.already_applied ? await storage.readJsonIfExists(`game_data/logs/affinity_updates/${conversation.id}.json`) : null;
  return {
    ...actorHead,
    raw_answer: String(judged.raw ?? '').trim(),
    conversation_delta: prior?.conversation_delta ?? applied.conversation_delta,
    buddy_delta: prior?.buddy_delta ?? applied.buddy_delta,
    ...(mode === 'character' ? { enemy_delta: prior?.enemy_delta ?? applied.enemy_delta } : {}),
    total_delta: prior?.total_delta ?? applied.total_delta,
    before_affinity: prior?.before_affinity ?? applied.before_affinity,
    after_affinity: prior?.after_affinity ?? applied.after_affinity,
    already_applied: applied.already_applied === true,
    prompt: judged.prompt,
    updated_at: now
  };
}

// A hub conversation's work record states the name the player introduced in it (string) or that there was
// none (null). A new introduction overwrites the guide-known name; none keeps what the guide already knows.
function applyIntroducedPlayerNameToState(state, workRecordUpdate) {
  if (!Object.hasOwn(workRecordUpdate ?? {}, 'introduced_player_name')) {
    throw new Error('routing hub work record update must state introduced_player_name (a name or null)');
  }
  const name = workRecordUpdate.introduced_player_name;
  if (name === null) return state;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error('routing hub work record introduced_player_name must be a non-empty string or null');
  }
  return { ...state, [ROUTING_PERSONA_KNOWN_PLAYER_NAME_KEY]: name };
}

export async function getContinuityRecordStatus({ root, characterId = 'lina' }) {
  if (!root) throw new Error('root is required');
  const state = await readJson(root, 'game_data/runtime_state.json');
  const actor = resolveDialogueActor(characterId);
  const [memories, skillsFile, workRecords] = await Promise.all([
    listJson(root, `${actor.basePath}/memory`),
    readSkillsFile(root, actor.id),
    listMarkdownRecords(root, `${actor.basePath}/work_records`)
  ]);
  const skillRecords = (skillsFile.skills ?? []).filter((skill) => skill.type === 'self_change');
  const activeConversation = state.current_interaction_character_id === actor.id
    ? await readConversationIfExists(root, state.last_conversation_id)
    : null;
  const lastConversationId = state.last_conversation_id ?? null;
  return {
    character_id: actor.id,
    responsibilities: {
      memory: '主人公との関係性変化と、それがどの経験・会話から生じたかを5文以下で保持する。',
      skills: 'キャラクター自身の変化と、それがどの経験・会話から生じたかを1文で保持する。Hermes Agentのスキルではなくゲーム内キャラクター技能・変化記録である。',
      work_records: 'その会話セッションで行われたやり取りを20文以下のサマリとして保持する。全文ログではなく、作成後は会話セッション本文を破棄する。'
    },
    limits: { memory: CONTINUITY_RECORD_LIMIT, skills: CONTINUITY_RECORD_LIMIT, work_records: CONTINUITY_RECORD_LIMIT, per_conversation_session: 1 },
    records: {
      memory: {
        count: memories.length,
        latest_ids: memories.slice(-5).map((memory) => memory.id),
        linked_work_record_ids: memories.slice(-5).map((memory) => memory.work_record_id).filter(Boolean),
        items: memories.slice(-20).map((memory) => ({
          id: memory.id,
          type: memory.type ?? 'memory',
          text: memory.text ?? '',
          source_conversation_id: memory.source_conversation_id ?? null,
          work_record_id: memory.work_record_id ?? null,
          tags: memory.tags ?? []
        }))
      },
      skills: {
        count: skillRecords.length,
        latest_ids: skillRecords.slice(-5).map((skill) => skill.id),
        linked_work_record_ids: skillRecords.slice(-5).map((skill) => skill.work_record_id).filter(Boolean),
        items: skillRecords.slice(-20).map((skill) => ({
          id: skill.id,
          name: skill.name ?? '会話からの自己変化',
          description: skill.description ?? '',
          source_conversation_id: skill.source_conversation_id ?? null,
          work_record_id: skill.work_record_id ?? null,
          tags: skill.tags ?? []
        }))
      },
      work_records: {
        count: workRecords.length,
        latest_ids: workRecords.slice(-5).map((record) => record.id),
        items: workRecords.slice(-20).map((record) => ({
          id: record.id,
          title: record.title,
          body: record.body,
          tags: record.tags ?? []
        }))
      }
    },
    active_session: activeConversation ? {
      conversation_id: activeConversation.id,
      source_type: activeConversation.source_type ?? 'field',
      message_count: activeConversation.messages?.length ?? 0,
      finalized: Boolean(activeConversation.discarded_after_work_record_id)
    } : null,
    pending_interaction_context: state.pending_interaction_context ?? null,
    last_finalization: lastConversationId ? {
      conversation_id: lastConversationId,
      memory_update: await readJsonIfExists(root, `game_data/logs/memory_updates/${lastConversationId}.json`),
      skill_update: await readJsonIfExists(root, `game_data/logs/skill_updates/${lastConversationId}.json`),
      work_record_update: await readJsonIfExists(root, `game_data/logs/work_record_updates/${lastConversationId}.json`),
      validator: await readJsonIfExists(root, `game_data/logs/validator/${lastConversationId}.json`),
      conversation_log: await readConversationIfExists(root, lastConversationId)
    } : null
  };
}

export async function resetContinuityRecords({ root, characterId = 'lina', target = 'all' }) {
  if (!root) throw new Error('root is required');
  const actor = resolveDialogueActor(characterId);
  const resetTargets = target === 'all' ? ['memory', 'skills', 'work_records'] : [target];
  const allowedTargets = new Set(['memory', 'skills', 'work_records']);
  for (const resetTarget of resetTargets) {
    if (!allowedTargets.has(resetTarget)) throw new Error(`unsupported continuity reset target: ${resetTarget}`);
  }
  const removed = { memory: [], skills: [], work_records: [] };

  if (resetTargets.includes('memory')) {
    const relativeDir = `${actor.basePath}/memory`;
    const entries = await listDirEntries(root, relativeDir, '.json');
    for (const entry of entries) {
      const record = await readJsonIfExists(root, path.join(relativeDir, entry));
      const generated = Boolean(record?.source_conversation_id || record?.work_record_id || record?.id?.startsWith('mem_conv_'));
      if (generated) {
        await fs.rm(storageFor(root).resolveWritePath(path.join(relativeDir, entry)), { force: true });
        removed.memory.push(entry);
      }
    }
  }

  if (resetTargets.includes('skills')) {
    const relativePath = `${actor.basePath}/skills.json`;
    const skillsFile = await readSkillsFile(root, actor.id);
    const staticSkills = (skillsFile.skills ?? []).filter((skill) => skill.type !== 'self_change');
    removed.skills = (skillsFile.skills ?? []).filter((skill) => skill.type === 'self_change').map((skill) => skill.id);
    await writeJson(root, relativePath, { ...skillsFile, skills: staticSkills });
  }

  if (resetTargets.includes('work_records')) {
    const relativeDir = `${actor.basePath}/work_records`;
    const entries = await listDirEntries(root, relativeDir, '.md');
    await Promise.all(entries.map((entry) => fs.rm(storageFor(root).resolveWritePath(path.join(relativeDir, entry)), { force: true })));
    removed.work_records = entries;
  }

  return {
    character_id: actor.id,
    reset_targets: resetTargets,
    removed,
    status: await getContinuityRecordStatus({ root, characterId: actor.id })
  };
}
