// 談話室 (lounge) group turn orchestrator: the HTTP-independent domain/session layer that starts a group
// conversation and generates one NPC utterance per call. It owns the scheduling the 1:1 pipeline does not — which
// of the three seated participants speaks next — and assembles that speaker's prompt with the SAME parts the 昼会話
// pipeline uses (buildCharacterPrompt: persona profile, 会話相手コンテキスト snapshot, モデル別発話禁止規則, authored
// scene, the speaker's own 記憶・変化の記録・過去の記録, 無改変 final instruction), differing only in that the shared
// history renders each NPC under its own name and the continuity is capped per utterance (loadLoungeSpeakerContinuity).
// Each speaker's prompt reads only that speaker's own continuity — the other two participants' inner records never
// enter it.
// The group record is the authoritative transcript + cursor: every utterance is appended and persisted before the
// call returns, and the LM is reached only through injected provider seams so the domain flow is testable without a
// live model.

import { createStorageApi } from '../storage.mjs';
import {
  listSelectableCharacterChoices,
  selectableCharacterDisplaySummary,
  selectableCharacterPromptProfile
} from '../characterCatalog.mjs';
import { characterAffinityPath, finalizedConversationIds, normalizeCharacterAffinityFile } from '../affinitySchema.mjs';
import { loadWorldSettings } from '../worldSettings.mjs';
import { buildCharacterPrompt } from './promptBuilder.mjs';
import { buildConversationActorContextSnapshot } from './conversationActorContext.mjs';
import { buildContinuityPromptContext, sortMemoriesByChronology } from './continuityPromptContext.mjs';
import { normalizeDialogueActorSkillsFile, resolveDialogueActor } from './dialogueActor.mjs';
import { readSpeechSamples } from './speechSamples.mjs';
import { normalizeEmotionChoice } from './conversationPipeline.mjs';
import { parseLoungeContinuationChoice } from './lmStudioClient.mjs';
import { listLoungeInviteCandidates, selectLoungeParticipants } from './loungeParticipants.mjs';
import { resolveLoungeScene } from './loungeScene.mjs';
import {
  createLoungeGroupRecord,
  validateLoungeGroupRecord,
  currentLoungeSpeaker,
  loungeActorContextFor,
  loungeSpeechSamplesFor,
  applyLoungeAssistantTurn,
  appendLoungePlayerMessage
} from './loungeGroupRecord.mjs';

const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9_-]+$/;

// Per-utterance continuity caps. A lounge speaker reads its most recent LOUNGE_PROMPT_MEMORY_LIMIT memories, of which
// only the newest LOUNGE_PROMPT_WORK_RECORD_SUBSTITUTIONS is replaced by its work record (the rest stay as the short
// memory text), and its most recent LOUNGE_PROMPT_SKILL_LIMIT 変化の記録. This keeps one utterance's prompt at or below
// the 1:1 conversation's continuity size (all memories with the newest three substituted, plus relevance-selected
// work records and every skill).
const LOUNGE_PROMPT_MEMORY_LIMIT = 8;
const LOUNGE_PROMPT_WORK_RECORD_SUBSTITUTIONS = 1;
const LOUNGE_PROMPT_SKILL_LIMIT = 5;

function assertConversationId(id) {
  const normalized = String(id ?? '').trim();
  if (!CONVERSATION_ID_PATTERN.test(normalized)) throw new Error(`lounge conversation id must be a valid conversation id: ${normalized || '(empty)'}`);
  return normalized;
}

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

function loungeRecordPath(id) {
  return `game_data/logs/lounge/${assertConversationId(id)}.json`;
}

// Reads and validates the persisted group record. A missing record for an id the caller believes is active is a
// wiring error, not a soft state — fail fast rather than silently start a fresh conversation.
export async function readLoungeGroupRecord({ root, id }) {
  if (!root) throw new Error('root is required');
  const storage = createStorageApi({ root });
  const raw = await storage.readJsonIfExists(loungeRecordPath(id));
  if (raw == null) throw new Error(`lounge group record not found: ${assertConversationId(id)}`);
  return validateLoungeGroupRecord(raw);
}

async function writeLoungeGroupRecord({ root, record }) {
  const validated = validateLoungeGroupRecord(record);
  const storage = createStorageApi({ root });
  await storage.writeJson(loungeRecordPath(validated.id), validated);
  return validated;
}

// The prompt-facing scene for a lounge turn: the shared world fields (academy / world description / player) plus the
// record's authored lounge 舞台 and the names of the three seated participants. The names come from the original
// participants array, which never shrinks, so the line they render as stays the same for the whole conversation. The
// world fields are required (loadWorldSettings always resolves them) — a missing one is a corrupt world surface, not
// a case to paper over.
function loungeScene(world, record) {
  return {
    academy_name: requiredString(world.academy_name, 'world academy_name'),
    world_description: requiredString(world.world_description, 'world world_description'),
    player_name: requiredString(world.player_name, 'world player_name'),
    player_parameters: world.player_parameters,
    location_name: record.location_name,
    visible_situation: record.visible_situation,
    seated_character_names: record.participants.map((participant) => participant.character_name)
  };
}

// The shared, speaker-named history handed to buildCharacterPrompt. Each NPC line carries its own speaker_name so
// the prompt renders「- 話者名: 本文」per NPC; player lines render as 主人公 (no speaker_name). This is the ONLY
// place the persisted per-message identity is projected into the prompt — it is never completed from a top-level
// actor.
function loungePromptHistory(messages) {
  return messages.map((message) => (message.role === 'assistant'
    ? { role: 'assistant', content: message.content, speaker_name: message.character_name }
    : { role: 'user', content: message.content }));
}

// The speaker's own capped continuity for one utterance, read from that speaker's actor dir only. The memory
// ordering and the newest-memory → work_record substitution are the shared continuityPromptContext rules the 1:1
// pipeline uses; skills.json keeps static skills first and appends 変化の記録 chronologically, so the tail is the most
// recent changes.
async function loadLoungeSpeakerContinuity({ root, characterId }) {
  const actor = resolveDialogueActor(characterId);
  const storage = createStorageApi({ root });
  const [memories, allWorkRecords, rawSkillsFile] = await Promise.all([
    storage.listJson(`${actor.basePath}/memory`),
    storage.listMarkdownRecords(`${actor.basePath}/work_records`),
    storage.readJsonIfExists(`${actor.basePath}/skills.json`)
  ]);
  const continuity = buildContinuityPromptContext({
    memories: sortMemoriesByChronology(memories).slice(-LOUNGE_PROMPT_MEMORY_LIMIT),
    allWorkRecords,
    recentMemoryCount: LOUNGE_PROMPT_WORK_RECORD_SUBSTITUTIONS
  });
  return {
    memories: continuity.memoriesForPrompt,
    workRecords: continuity.workRecordsForPrompt,
    skills: normalizeDialogueActorSkillsFile(rawSkillsFile, actor.id).skills.slice(-LOUNGE_PROMPT_SKILL_LIMIT)
  };
}

// The selectable roster with each character's player relationship fields (is_buddy / is_enemy / affinity /
// has_conversation_history) — the same derivation the character roster screen uses: buddy and enemies from
// runtime_state, affinity and conversation history from each character's affinity file. One runtime_state read plus
// one affinity read per roster entry.
async function loungeRelationshipRoster({ root, authoringRoot }) {
  const storage = createStorageApi({ root });
  const [choices, state] = await Promise.all([
    listSelectableCharacterChoices({ root, authoringRoot }),
    storage.readJson('game_data/runtime_state.json')
  ]);
  const buddyId = state.current_buddy_character_id;
  if (buddyId !== null && typeof buddyId !== 'string') throw new Error('runtime_state.current_buddy_character_id must be a string or null');
  if (!Array.isArray(state.current_enemy_character_ids)) throw new Error('runtime_state.current_enemy_character_ids must be an array');
  const enemyIds = new Set(state.current_enemy_character_ids);
  return Promise.all(choices.map(async (choice) => {
    const affinityFile = normalizeCharacterAffinityFile(await storage.readJsonIfExists(characterAffinityPath(choice.id)), choice.id);
    return {
      character_id: choice.id,
      character_name: choice.display_name,
      is_buddy: choice.id === buddyId,
      is_enemy: enemyIds.has(choice.id),
      affinity: affinityFile.affinity,
      has_conversation_history: finalizedConversationIds(affinityFile).length > 0
    };
  }));
}

// The 縁のある生徒 the player may invite to the lounge table, in listLoungeInviteCandidates order, each with the
// display fields the invitation picker shows (display name + neutral face). Reads the same relationship roster the
// participant draw reads, then one display-summary read per candidate.
export async function listLoungeInviteCandidatesForRoot({ root, authoringRoot = root }) {
  if (!root) throw new Error('root is required');
  const candidates = listLoungeInviteCandidates(await loungeRelationshipRoster({ root, authoringRoot }));
  return Promise.all(candidates.map(async (candidate) => {
    const summary = await selectableCharacterDisplaySummary({ root, authoringRoot, characterId: candidate.character_id });
    return {
      character_id: candidate.character_id,
      display_name: summary.display_name,
      face_url: summary.face_url,
      is_buddy: candidate.is_buddy,
      is_enemy: candidate.is_enemy,
      affinity: candidate.affinity
    };
  }));
}

// The 主人公との関係 actor-context section for a seated participant: its buddy / enemy standing with the player, or
// null when it is neither.
function loungeRelationshipSection(rosterEntry) {
  const entries = [];
  if (rosterEntry.is_buddy) {
    entries.push({ title: 'バディ', body: '主人公とは互いにバディになると合意した間柄である。' });
  }
  if (rosterEntry.is_enemy) {
    entries.push({ title: 'エネミー', body: '主人公とは互いに相手を敵・明確な対立相手として扱う敵対関係にある。' });
  }
  return entries.length === 0 ? null : { title: '主人公との関係', entries };
}

// Seats the week's three participants (the player's 0..2 invited 縁のある生徒 plus the week draw for the rest),
// snapshots each one's actor context (系統知識 + 好感度 + 主人公との関係) and speech samples, draws the week's
// authored scene, and persists the initial record (empty transcript, cursor at round 1 / first NPC). Returns the
// created record. The participant draw (a 縁あり + 面識薄 mix over the roster's player relationship state) and the
// scene draw are deterministic in (play seed, week), so re-entering the same week with unchanged relationships and
// the same invitations reconstructs the same three participants and scene. An invalid invitation (selectLoungeParticipants)
// throws before the record is written.
export async function startLoungeGroupConversation({ root, authoringRoot = root, id, playSeed, week, invitedCharacterIds = [] }) {
  if (!root) throw new Error('root is required');
  const conversationId = assertConversationId(id);
  const scene = await resolveLoungeScene({ root, playSeed, week });
  const roster = await loungeRelationshipRoster({ root, authoringRoot });
  const rosterById = new Map(roster.map((entry) => [entry.character_id, entry]));
  const participants = selectLoungeParticipants({ roster, playSeed, week, invitedCharacterIds });
  const conversationActorContexts = [];
  const speechSamples = [];
  for (const participant of participants) {
    const profile = await selectableCharacterPromptProfile({ root, authoringRoot, characterId: participant.character_id });
    const conversationActorContext = await buildConversationActorContextSnapshot({
      root,
      actor: { kind: 'character', id: participant.character_id },
      profile
    });
    if (conversationActorContext === null) {
      throw new Error(`lounge participant actor context is empty: ${participant.character_id}`);
    }
    const relationshipSection = loungeRelationshipSection(rosterById.get(participant.character_id));
    conversationActorContexts.push({
      character_id: participant.character_id,
      conversation_actor_context: relationshipSection === null
        ? conversationActorContext
        : { sections: [...conversationActorContext.sections, relationshipSection] }
    });
    const samples = await readSpeechSamples({ storage: createStorageApi({ root }), actorId: participant.character_id });
    if (samples.length > 0) speechSamples.push({ character_id: participant.character_id, samples });
  }
  const record = createLoungeGroupRecord({
    id: conversationId,
    week,
    participants,
    conversationActorContexts,
    speechSamples,
    locationName: scene.location_name,
    visibleSituation: scene.visible_situation
  });
  await writeLoungeGroupRecord({ root, record });
  return record;
}

// Generates the current NPC speaker's single utterance and, per the v2 group turn contract, immediately after the
// normal utterance runs a strict per-speaker continuation-希望 judgment. When the judgment is `true`, the turn is
// exactly the v1 single-utterance turn: one assistant message appended, cursor advanced by one speaker slot. When
// the judgment is `false`, the same current speaker generates one additional departure utterance in the same round,
// both messages are appended atomically as separate assistant lines carrying the same speaker identity and the same
// emotion, and the current speaker's participant lifecycle entry transitions from active to exited with its
// `exited_after_message_count` boundary; the cursor then advances one slot and fast-forwards over any inactive
// suffix. All record state changes (both messages, lifecycle update, cursor advance) are one atomic transition and
// a single persist at the end of the turn — a malformed judgment output or a departure-generation failure throws
// before persist, so no half-appended turn is ever written.
//
// Every prompt of the turn carries the current speaker's own capped continuity (loadLoungeSpeakerContinuity); neither
// the judgment nor the departure-reply prompt modifies the shared history the normal utterance sees.
//
// LM seam:
//  - `chatProvider` — normal utterance (streamed 1-shot as in v1)
//  - `emotionProvider` — the same emotion selection as v1, reused for both normal and departure messages
//  - `conversationContinuationProvider` — the reflection-text continuation-judgment provider (fail-closed strict
//    boolean, `parseLoungeContinuationChoice`); the runtime bundle already includes it
//  - `conversationCutoffProvider` — the non-streamed chat provider for the departure utterance (no `onChatDelta`,
//    so the departure tokens never mix into the normal utterance's SSE delta buffer)
//
// SSE callback seam:
//  - `onEmotion(emotion)` — fires BEFORE `chatProvider` starts (v1 seam, unchanged)
//  - `onAssistantComplete({ content, emotion })` — fires once for every assistant message the turn appends. For a
//    continue turn it fires once (for the normal utterance, when `chatProvider` returns). For a departure turn it
//    fires twice: once for the normal utterance, then once for the departure utterance. The SSE layer uses this to
//    send one `assistant_complete` per appended message.
export async function runLoungeGroupTurn({
  root,
  authoringRoot = root,
  id,
  chatProvider,
  emotionProvider,
  conversationContinuationProvider,
  conversationCutoffProvider,
  characterSpeechConstraints = [],
  onEmotion,
  onAssistantComplete
}) {
  if (!root) throw new Error('root is required');
  if (typeof chatProvider !== 'function') throw new Error('chatProvider is required');
  if (typeof emotionProvider !== 'function') throw new Error('emotionProvider is required');
  if (typeof conversationContinuationProvider !== 'function') throw new Error('conversationContinuationProvider is required');
  if (typeof conversationCutoffProvider !== 'function') throw new Error('conversationCutoffProvider is required');
  const record = await readLoungeGroupRecord({ root, id });
  const speaker = currentLoungeSpeaker(record);
  if (!speaker) throw new Error('lounge turn: the player speaks next, there is no NPC utterance to generate');

  const [profile, world, continuity] = await Promise.all([
    selectableCharacterPromptProfile({ root, authoringRoot, characterId: speaker.character_id }),
    loadWorldSettings({ root }),
    loadLoungeSpeakerContinuity({ root, characterId: speaker.character_id })
  ]);
  const scene = loungeScene(world, record);
  const conversationActorContext = loungeActorContextFor(record, speaker.character_id);
  const currentConversation = loungePromptHistory(record.messages);
  const promptArgs = {
    profile,
    scene,
    memories: continuity.memories,
    skills: continuity.skills,
    workRecords: continuity.workRecords,
    characterSpeechConstraints,
    conversationActorContext,
    speechSamples: loungeSpeechSamplesFor(record, speaker.character_id),
    currentConversation,
    playerInput: null
  };

  const emotionPrompt = buildCharacterPrompt({ ...promptArgs, turnType: 'emotion_choice' });
  const emotion = normalizeEmotionChoice(await emotionProvider({ prompt: emotionPrompt, profile, playerInput: null, currentConversation }));
  onEmotion?.(emotion);
  // Both utterances of the turn are shown with the chosen face, so their prompts state it; the judgment's does not.
  const replyPromptArgs = { ...promptArgs, replyExpression: emotion.expression };
  const prompt = buildCharacterPrompt(replyPromptArgs);
  const content = await chatProvider({ prompt, profile, playerInput: null, emotion });
  onAssistantComplete?.({ content, emotion });

  // The provisional history the judgment and departure reply see: v1 history + the current speaker's just-generated
  // normal utterance. Rendered with the shared speaker-named renderer via `loungePromptHistory`, so the two extra
  // prompts see the same「話者名: 本文」form the normal utterance uses.
  const provisionalMessages = [
    ...record.messages,
    { role: 'assistant', character_id: speaker.character_id, character_name: speaker.character_name, content, expression: emotion.expression, face_emotion_variant_id: emotion.face_emotion_variant_id }
  ];
  const provisionalHistory = loungePromptHistory(provisionalMessages);
  const provisionalPromptArgs = { ...promptArgs, currentConversation: provisionalHistory };

  const continuationPrompt = buildCharacterPrompt({ ...provisionalPromptArgs, turnType: 'lounge_continuation_judgment' });
  const continuationModelResponse = await conversationContinuationProvider({
    prompt: continuationPrompt,
    profile,
    playerInput: null,
    generatedAssistantText: content,
    currentConversation: provisionalHistory
  });
  const continueParticipation = parseLoungeContinuationChoice(continuationModelResponse);

  let departureContent = null;
  let departurePrompt = null;
  if (!continueParticipation) {
    departurePrompt = buildCharacterPrompt({
      ...replyPromptArgs,
      turnType: 'lounge_departure_reply',
      generatedAssistantText: content
    });
    const rawDeparture = await conversationCutoffProvider({
      prompt: departurePrompt,
      profile,
      playerInput: null,
      emotion,
      generatedAssistantText: content,
      currentConversation: provisionalHistory
    });
    departureContent = String(rawDeparture ?? '').trim();
    if (!departureContent) throw new Error('lounge departure reply is required');
    onAssistantComplete?.({ content: departureContent, emotion });
  }

  const nextRecord = applyLoungeAssistantTurn(record, {
    characterId: speaker.character_id,
    content,
    emotion,
    departure: departureContent === null ? null : { content: departureContent, emotion }
  });
  await writeLoungeGroupRecord({ root, record: nextRecord });
  return {
    record: nextRecord,
    speaker,
    emotion,
    prompt,
    emotionPrompt,
    content,
    continuation: {
      prompt: continuationPrompt,
      model_response: String(continuationModelResponse ?? '').trim(),
      continued: continueParticipation
    },
    departure: departureContent === null ? null : { prompt: departurePrompt, content: departureContent, emotion }
  };
}

// Appends the player's round-closing utterance to the persisted record and opens the next round. The persisted
// record is the authoritative cursor, so a premature player turn (the round's NPCs have not all spoken) throws
// inside appendLoungePlayerMessage rather than being silently accepted. Persists and returns the advanced record.
export async function appendLoungePlayerTurn({ root, id, content }) {
  if (!root) throw new Error('root is required');
  const record = await readLoungeGroupRecord({ root, id });
  const nextRecord = appendLoungePlayerMessage(record, content);
  await writeLoungeGroupRecord({ root, record: nextRecord });
  return nextRecord;
}
