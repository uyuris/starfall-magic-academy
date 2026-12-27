// 談話室 (lounge) HTTP surface: the routing-destination server routes for `lounge` → `academy-lounge`. It exposes
// the group-conversation lifecycle a 3 NPC + 主人公 round talk needs — the invitation candidates (the 縁のある生徒
// the player may seat at the table), enter (fresh week slot / same-week re-entry, with 0..2 invited), the per-utterance streamed NPC turn (SSE, 1 request = 1 scheduled speaker), the player's
// round-closing turn, end (aggregate finalization + content result), and the read of the talk as it stands (for a screen
// whose answer never arrived). It is a DEDICATED module, not optional fields mixed into the 1:1 conversation
// lifecycle/streaming API — the group cursor, speaker identity, and participant validation are a separate strict
// contract (upstream schema investigation Evidence 4).
//
// The persisted group record is the authoritative transcript + cursor: every request carries its cursor view and
// the server re-validates it against the record before generating, so a stale/duplicated client request fails
// fast instead of desyncing the round. There is NO reload resume — re-entering the same week starts a fresh
// conversation (same three participants via the play seed and the week, new transcript); a save/load leaves any in-flight
// record abandoned (never finalized). Every LM-backed route resolves the LM config first so an unconfigured LM
// fails fast (503) with nothing generated (the errand/study/auction contract). All routes are routing-only.

import { ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import { createStorageApi } from '../storage.mjs';
import { runRoutingReadBatch } from '../routingFinalizeQueue.mjs';
import { captureSave, runExclusiveConversationWork, runExclusiveGeneration } from './conversationTurnExclusion.mjs';
import { readPlaySeed } from '../playSeed.mjs';
import { assertRecognizedRoutingProvider } from './routingProvider.mjs';
import {
  listLoungeInviteCandidatesForRoot,
  startLoungeGroupConversation,
  runLoungeGroupTurn,
  readLoungeGroupRecord,
  appendLoungePlayerTurn
} from '../llm/loungeGroupTurn.mjs';
import { currentLoungeSpeaker, loungeAllParticipantsExited } from '../llm/loungeGroupRecord.mjs';
import { LOUNGE_MAX_INVITES } from '../llm/loungeParticipants.mjs';
import { loadLoungeSceneCatalog } from '../llm/loungeScene.mjs';
import { finalizeLoungeGroupConversation } from '../llm/loungeGroupFinalize.mjs';
import {
  ROUTING_ACTIVE_LOUNGE_STATE_KEY,
  buildActiveRoutingLounge,
  isLoungeConversationId,
  makeLoungeConversationId,
  readActiveRoutingLounge
} from '../routingLounge.mjs';
import { ROUTING_CONTENT_RESULT_STATE_KEY, buildLoungeContentResult } from '../routingContentResult.mjs';

const ROUTES = new Set([
  'GET /api/lounge/invite-candidates',
  'POST /api/lounge/enter',
  'GET /api/lounge/state',
  'POST /api/lounge/utterance/stream',
  'POST /api/lounge/player-turn',
  'POST /api/lounge/end'
]);

const STREAM_ROUTES = new Set([
  'POST /api/lounge/utterance/stream'
]);

function statusError(message, statusCode, { errorCode = null } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) error.errorCode = errorCode;
  return error;
}

function assertRoutingMode(activePlayMode) {
  if (!activePlayMode || typeof activePlayMode !== 'object') throw new Error('activePlayMode is required');
  if (activePlayMode.mode !== 'routing') {
    throw statusError('lounge content requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
}

function requiredConversationId(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw statusError('lounge conversation id is required', 400, { errorCode: 'LOUNGE_CONVERSATION_ID_REQUIRED' });
  return normalized;
}

function requiredContent(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw statusError('lounge player turn content is required', 400, { errorCode: 'LOUNGE_CONTENT_REQUIRED' });
  }
  return value.trim();
}

function integerField(value, label) {
  if (!Number.isInteger(value)) throw statusError(`lounge ${label} must be an integer`, 400, { errorCode: 'LOUNGE_CURSOR_FIELD_REQUIRED' });
  return value;
}

function requireLoungeWeek(state) {
  const week = state?.elapsed_weeks;
  if (!Number.isInteger(week) || week < 0) {
    throw statusError('lounge requires state.elapsed_weeks to be a non-negative integer', 409, { errorCode: 'LOUNGE_WEEK_UNAVAILABLE' });
  }
  return week;
}

// The active-lounge pointer must be present and must name exactly the conversation the request targets. A request
// for any other id (or with no active lounge) fails fast — the client never drives a conversation the server does
// not consider active.
function assertActiveLoungeMatches(state, requestedId) {
  const active = readActiveRoutingLounge(state);
  if (!active) throw statusError('no active lounge conversation', 409, { errorCode: 'LOUNGE_NOT_ACTIVE' });
  const normalizedId = requiredConversationId(requestedId);
  if (active.conversation_id !== normalizedId) {
    throw statusError(`lounge conversation is not active: ${normalizedId}`, 409, { errorCode: 'LOUNGE_CONVERSATION_MISMATCH' });
  }
  return active;
}

// Runs an utterance, a player turn or an end while holding the active lounge conversation, as every conversation's turn and end do: a
// load waits for it, and one that arrives while it is held is refused (409 CONVERSATION_POST_PROCESSING). `work` reads
// the save again under the hold.
async function runHoldingActiveLounge({ root, storage, requestedId }, work) {
  const active = assertActiveLoungeMatches(await storage.readJson('game_data/runtime_state.json'), requestedId);
  return await runExclusiveConversationWork({ root, conversationId: active.conversation_id }, work);
}

// The request-carried cursor must match the persisted record's authoritative cursor exactly, and it must be an
// NPC's turn (not the player's). A mismatch is a stale/duplicated request or a client desync — fail fast rather
// than generate an utterance for the wrong speaker.
function assertUtteranceCursor(record, body) {
  const roundNumber = integerField(body.round_number, 'round_number');
  const nextSpeakerIndex = integerField(body.next_speaker_index, 'next_speaker_index');
  if (record.cursor.round_number !== roundNumber || record.cursor.next_speaker_index !== nextSpeakerIndex) {
    throw statusError(
      `lounge cursor mismatch: request round ${roundNumber}/index ${nextSpeakerIndex} != record round ${record.cursor.round_number}/index ${record.cursor.next_speaker_index}`,
      409,
      { errorCode: 'LOUNGE_CURSOR_MISMATCH' }
    );
  }
  if (!currentLoungeSpeaker(record)) {
    throw statusError('lounge turn is the player, not an NPC', 409, { errorCode: 'LOUNGE_NOT_NPC_TURN' });
  }
}

// The player's round-closing turn: the request cursor must match the record and it must actually be the player's
// turn (all of the round's NPCs have spoken). appendLoungePlayerMessage re-checks the record cursor at the write
// boundary, but this gives a clean request-shaped 409.
function assertPlayerTurnCursor(record, body) {
  const roundNumber = integerField(body.round_number, 'round_number');
  const nextSpeakerIndex = integerField(body.next_speaker_index, 'next_speaker_index');
  if (record.cursor.round_number !== roundNumber || record.cursor.next_speaker_index !== nextSpeakerIndex) {
    throw statusError(
      `lounge cursor mismatch: request round ${roundNumber}/index ${nextSpeakerIndex} != record round ${record.cursor.round_number}/index ${record.cursor.next_speaker_index}`,
      409,
      { errorCode: 'LOUNGE_CURSOR_MISMATCH' }
    );
  }
  if (currentLoungeSpeaker(record)) {
    throw statusError('lounge round still has an NPC to speak before the player', 409, { errorCode: 'LOUNGE_NOT_PLAYER_TURN' });
  }
}

// The frontend-facing conversation shape (the upstream contract the frontend task consumes). Speaker identity
// (`character_id` / `character_name`) is preserved on every assistant message and on `next_speaker`; the cursor is
// the two client-carried fields (round + next NPC index).
function loungeConversationView(record) {
  const speaker = currentLoungeSpeaker(record);
  return {
    id: record.id,
    week: record.week,
    location_name: record.location_name,
    visible_situation: record.visible_situation,
    participants: record.participants.map((participant) => ({
      character_id: participant.character_id,
      character_name: participant.character_name
    })),
    messages: record.messages.map((message) => (message.role === 'assistant'
      ? {
        role: 'assistant',
        character_id: message.character_id,
        character_name: message.character_name,
        content: message.content,
        expression: message.expression,
        face_emotion_variant_id: message.face_emotion_variant_id
      }
      : { role: 'user', content: message.content })),
    cursor: { round_number: record.cursor.round_number, next_speaker_index: record.cursor.next_speaker_index },
    next_speaker: speaker ? { character_id: speaker.character_id, character_name: speaker.character_name } : null
  };
}

// The talk as the save holds it, for a screen that missed the answer of an utterance, a player turn or an end. Writes
// nothing and calls no model. The conversation is held before anything is read, so a read that arrives while an utterance
// or an end is at work is refused (409 CONVERSATION_POST_PROCESSING), and none of its writes is seen halfway.
//   talk under way: { conversation, participant_lifecycle }. `conversation` is the view the other routes answer. A
//     participant who left has `exited_after_message_count`: their seat is empty from that many messages on.
//   talk already ended: the fields of the end's answer the return to the hub needs (`finalization_status` is there only in
//     this case). The end discards the transcript, so there is none to answer.
async function readLoungeState({ root, storage, requestedId, postContentScreen }) {
  const conversationId = requiredConversationId(requestedId);
  return await runExclusiveConversationWork({ root, conversationId }, () => runRoutingReadBatch(async () => {
    const state = await storage.readJson('game_data/runtime_state.json');
    if (!readActiveRoutingLounge(state) && await isLoungeFinalized({ storage, conversationId })) {
      return {
        finalization_status: 'completed',
        transition: { next_screen: 'interaction' },
        post_content_screen: postContentScreen,
        state
      };
    }
    const active = assertActiveLoungeMatches(state, conversationId);
    const record = await readLoungeGroupRecord({ root, id: active.conversation_id });
    return { conversation: loungeConversationView(record), participant_lifecycle: record.participant_lifecycle };
  }));
}

// The finalization marker is written in the same commit that clears the active lounge, and names the conversation.
async function isLoungeFinalized({ storage, conversationId }) {
  if (!isLoungeConversationId(conversationId)) return false;
  return await storage.readJsonIfExists(`game_data/logs/finalization/${conversationId}.json`) !== null;
}

function loungeClientErrorStatus(error) {
  if (error?.statusCode === 400 || error?.statusCode === 404 || error?.statusCode === 409) return error.statusCode;
  if (error?.statusCode === 503) return 503;
  return null;
}

function loungeErrorPayload(error) {
  return { error: error.message, ...(error.errorCode ? { error_code: error.errorCode } : {}) };
}

function sendLoungeError(res, sendJson, error) {
  const status = loungeClientErrorStatus(error);
  if (status === null) throw error;
  return sendJson(res, loungeErrorPayload(error), status);
}

export function canHandleLoungeApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

// v2 shared completion helper: finalizes a lounge conversation and returns the completion payload — the exact shape both
// the manual `/api/lounge/end` handler and the utterance-stream auto-attach send back. It never reads HTTP body or SSE
// state directly. The end of the lounge — the routing content result carrying the three participants for the hub, the
// cleared active lounge, `current_screen` — is settled in the same commit that applies the finalization, so either all of
// it lands or the lounge stays open and the same end can be sent again. An unconfigured LM is a 503 before anything runs.
//
// Idempotency: the helper is one-shot per instance. A second call from the same instance throws a fail-fast
// error rather than finalizing twice. Callers construct one instance per HTTP request. Across requests, the
// `already finalized` guard of `finalizeLoungeGroupConversation` is the single source of truth.
export function createLoungeCompletionHelper() {
  let consumed = false;
  return async ({
    root,
    storage,
    active,
    resolveLoungeFinalizationProviders,
    postContentScreen,
    now
  }) => {
    if (consumed) {
      throw new Error('lounge completion helper cannot finalize twice from the same instance (per-request one-shot guard)');
    }
    consumed = true;
    if (typeof resolveLoungeFinalizationProviders !== 'function') throw new Error('resolveLoungeFinalizationProviders is required');
    const finalizationProviders = await resolveLoungeFinalizationProviders();
    let settled = null;
    await finalizeLoungeGroupConversation({
      root,
      conversationId: active.conversation_id,
      now,
      ...finalizationProviders,
      settlement: {
        undo: [],
        run: async ({ state, record }) => {
          const contentResult = buildLoungeContentResult({ week: record.week, now, participants: record.participants });
          const { [ROUTING_ACTIVE_LOUNGE_STATE_KEY]: _clearedActiveLounge, ...finalizedState } = state;
          settled = {
            contentResult,
            state: { ...finalizedState, current_screen: 'interaction', [ROUTING_CONTENT_RESULT_STATE_KEY]: contentResult }
          };
          await storage.writeJson('game_data/runtime_state.json', settled.state);
        }
      }
    });
    return {
      finalization_status: 'completed',
      lounge_result: settled.contentResult.detail,
      transition: { next_screen: 'interaction' },
      post_content_screen: postContentScreen,
      state: settled.state
    };
  };
}

// Streams one NPC utterance over SSE: opens the stream, notifies the chosen emotion FIRST (from the turn's
// onEmotion seam, which fires before the chat provider), then forwards each chat delta as assistant_delta, each
// appended assistant message's completion (one for a continue turn, two for a departure turn — the normal
// utterance then the departure utterance), and — when the departure exits the last active participant — attaches
// the shared completion helper and merges its payload into the terminal `result`.
//
// Event order:
//   continue turn: status → assistant_emotion → assistant_delta* → assistant_complete → result
//   depart turn:   status → assistant_emotion → assistant_delta* → assistant_complete → assistant_complete
//                  [→ lounge_draining → lounge_finalization_progress* → (merged completion in result)] → result
//
// The departure utterance is generated by `conversationCutoffProvider` which does not receive an onChatDelta
// callback (upstream contract), so the departure tokens never mix into the normal utterance's delta buffer. Both
// assistant messages carry the same immutable emotion (the emotion is decided once at the turn's start and
// reused for the departure), so only ONE `assistant_emotion` event is sent per turn.
//
// Auto attach: after the turn returns, if every participant has now exited, the shared completion helper is
// invoked with transition_source:'auto'. The `lounge_draining` signal lets the client raise its loading cover
// AFTER the departure utterance has streamed but BEFORE the finalization runs; `lounge_finalization_progress`
// mirrors the drain-in-turn progress signal errand/study-circle emit. A helper failure is surfaced as the SSE `error` event; nothing of the end is
// written, so a retry or a manual `/end` can still complete it. Once the helper returns, the completion payload's `state` / `transition`
// / `post_content_screen` / `finalization_status` fields are merged into the terminal `result` — the same shape
// the manual `/api/lounge/end` JSON response carries.
async function runLoungeUtteranceStream({ res, openSse, sendSseEvent, generate, attachCompletion }) {
  openSse(res);
  try {
    sendSseEvent(res, 'status', { phase: 'chat_started' });
    const result = await generate({
      onEmotion: (emotion) => sendSseEvent(res, 'assistant_emotion', {
        expression: emotion.expression,
        face_emotion_variant_id: emotion.face_emotion_variant_id
      }),
      onDelta: (delta) => sendSseEvent(res, 'assistant_delta', { delta }),
      onAssistantComplete: ({ content }) => sendSseEvent(res, 'assistant_complete', { content })
    });
    const terminalResult = {
      speaker: { character_id: result.speaker.character_id, character_name: result.speaker.character_name },
      emotion: {
        expression: result.emotion.expression,
        face_emotion_variant_id: result.emotion.face_emotion_variant_id
      },
      content: result.content,
      conversation: loungeConversationView(result.record)
    };
    if (loungeAllParticipantsExited(result.record) && typeof attachCompletion === 'function') {
      sendSseEvent(res, 'lounge_draining', {});
      sendSseEvent(res, 'lounge_finalization_progress', { phase: 'starting' });
      const completion = await attachCompletion();
      sendSseEvent(res, 'lounge_finalization_progress', { phase: 'promoted' });
      sendSseEvent(res, 'result', { ...terminalResult, ...completion });
    } else {
      sendSseEvent(res, 'result', terminalResult);
    }
  } catch (error) {
    sendSseEvent(res, 'error', loungeErrorPayload(error));
  } finally {
    res.end();
  }
}

export async function handleLoungeApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  activePlayMode,
  resolveLmStudioConfig,
  resolveRuntimeProviders,
  resolveLoungeFinalizationProviders,
  openSse,
  sendSseEvent
}) {
  if (!canHandleLoungeApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  const root = context.activeRoot ?? context.root;
  const authoringRoot = context.root;
  const storage = createStorageApi({ root });
  const postContentScreen = ROUTING_HUB_SCREEN;
  const route = `${req.method} ${url.pathname}`;

  // The one streamed route resolves the LM config (JSON 503) and validates the cursor (JSON 409) BEFORE opening
  // the SSE stream, so an unconfigured LM or a stale cursor is a clean JSON error, not an in-stream one.
  if (STREAM_ROUTES.has(route)) {
    const body = await readBody(req);
    const requestedProvider = assertRecognizedRoutingProvider(body.provider);
    try {
      await resolveLmStudioConfig();
      return await runHoldingActiveLounge({ root, storage, requestedId: body.id }, async () => {
        const state = await storage.readJson('game_data/runtime_state.json');
        const { conversation_id: conversationId } = assertActiveLoungeMatches(state, body.id);
        const record = await readLoungeGroupRecord({ root, id: conversationId });
        assertUtteranceCursor(record, body);
        const completeAuto = createLoungeCompletionHelper();
        return await runLoungeUtteranceStream({
          res,
          openSse,
          sendSseEvent,
          generate: async ({ onEmotion, onDelta, onAssistantComplete }) => {
            const providers = await resolveRuntimeProviders({ requestedProvider, context, onChatDelta: onDelta });
            return runLoungeGroupTurn({
              root,
              authoringRoot,
              id: record.id,
              chatProvider: providers.chatProvider,
              emotionProvider: providers.emotionProvider,
              conversationContinuationProvider: providers.conversationContinuationProvider,
              conversationCutoffProvider: providers.conversationCutoffProvider,
              characterSpeechConstraints: providers.characterSpeechConstraints,
              onEmotion,
              onAssistantComplete
            });
          },
          attachCompletion: async () => {
            const stateAfterTurn = await storage.readJson('game_data/runtime_state.json');
            const active = assertActiveLoungeMatches(stateAfterTurn, record.id);
            const now = new Date().toISOString();
            return completeAuto({
              root,
              storage,
              active,
              resolveLoungeFinalizationProviders,
              postContentScreen: 'interaction',
              now
            });
          }
        });
      });
    } catch (error) {
      return sendLoungeError(res, sendJson, error);
    }
  }

  // LM-free: the invitation picker's list of 縁のある生徒 for the current save, with the room's authored name (the same
  // catalog the enter's scene reads) so the entrance shows it at the top left before anyone is seated.
  if (req.method === 'GET' && url.pathname === '/api/lounge/invite-candidates') {
    try {
      const candidates = await listLoungeInviteCandidatesForRoot({ root, authoringRoot });
      const { location_name: locationName } = await loadLoungeSceneCatalog({ root });
      return sendJson(res, { candidates, max_invites: LOUNGE_MAX_INVITES, location_name: locationName });
    } catch (error) {
      return sendLoungeError(res, sendJson, error);
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/lounge/state') {
    try {
      return sendJson(res, await readLoungeState({ root, storage, requestedId: url.searchParams.get('id'), postContentScreen }));
    } catch (error) {
      return sendLoungeError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/lounge/enter') {
    const save = captureSave({ root });
    const body = await readBody(req);
    assertRecognizedRoutingProvider(body.provider);
    // Omitted means no invitation; any present value is validated by the participant draw (400 before any write).
    const invitedCharacterIds = Object.hasOwn(body, 'invited_character_ids') ? body.invited_character_ids : [];
    try {
      // Every enter starts a conversation of its own, so one that arrives while another is at work is refused rather than
      // run after it: the later one would leave the earlier record behind with nobody at the table.
      const entered = await runExclusiveGeneration({ save, name: 'lounge-enter' }, async () => {
        // The participant + scene draw is LM-free, but every subsequent utterance needs the model, so gate the
        // whole session on a configured LM here (nothing is persisted before the gate passes).
        await resolveLmStudioConfig();
        return await save.commit(async () => {
          const state = await save.storage.readJson('game_data/runtime_state.json');
          assertNoDungeonExploration(state);
          const week = requireLoungeWeek(state);
          const now = new Date().toISOString();
          // Always start FRESH: re-entering the same week with the same invitations reconstructs the same three
          // participants (the save's play seed and the week) with a new transcript and overwrites any prior active-lounge pointer. There is no
          // resume of an in-flight record.
          const conversationId = makeLoungeConversationId({ now, week });
          const record = await startLoungeGroupConversation({ root, authoringRoot, id: conversationId, playSeed: readPlaySeed(state), week, invitedCharacterIds });
          const nextState = {
            ...state,
            current_screen: 'academy-lounge',
            [ROUTING_ACTIVE_LOUNGE_STATE_KEY]: buildActiveRoutingLounge({ conversationId, week, startedAt: now })
          };
          await save.storage.writeJson('game_data/runtime_state.json', nextState);
          return { record, state: nextState };
        });
      });
      return sendJson(res, {
        conversation: loungeConversationView(entered.record),
        state: entered.state,
        post_content_screen: postContentScreen
      });
    } catch (error) {
      return sendLoungeError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/lounge/player-turn') {
    const body = await readBody(req);
    try {
      return await runHoldingActiveLounge({ root, storage, requestedId: body.id }, async () => {
        const state = await storage.readJson('game_data/runtime_state.json');
        const active = assertActiveLoungeMatches(state, body.id);
        const record = await readLoungeGroupRecord({ root, id: active.conversation_id });
        assertPlayerTurnCursor(record, body);
        const content = requiredContent(body.content);
        const nextRecord = await appendLoungePlayerTurn({ root, id: active.conversation_id, content });
        return sendJson(res, { conversation: loungeConversationView(nextRecord), state });
      });
    } catch (error) {
      return sendLoungeError(res, sendJson, error);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/lounge/end') {
    const body = await readBody(req);
    try {
      return await runHoldingActiveLounge({ root, storage, requestedId: body.id }, async () => {
        const state = await storage.readJson('game_data/runtime_state.json');
        const active = assertActiveLoungeMatches(state, body.id);
        const now = new Date().toISOString();
        const complete = createLoungeCompletionHelper();
        const payload = await complete({
          root,
          storage,
          active,
          resolveLoungeFinalizationProviders,
          postContentScreen: 'interaction',
          now
        });
        return sendJson(res, payload);
      });
    } catch (error) {
      return sendLoungeError(res, sendJson, error);
    }
  }

  return sendJson(res, { error: 'not found' }, 404);
}
