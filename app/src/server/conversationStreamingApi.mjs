import { academyPostTurnStatePolicy, companionPostTurnStatePolicy } from '../llm/conversationPipeline.mjs';
import { buildRoutingErrandSceneContext } from '../routingErrands.mjs';
import { buildRoutingStudyCircleSceneContext } from '../routingStudyCircle.mjs';
import { atelierInjectedSceneContext } from '../homunculusScene.mjs';
import { academyOpeningName, assertOpeningAllowed, attachRoutingErrandCompletion, attachRoutingGraduationGuideSelection, attachRoutingStudyCircleCompletion, attachRoutingTurnDispatch, graduationOpeningSceneContext, requestedOpening, requestedTurn, resolveConversationLifecycleRoot, resolveConversationTurnRequest, resolveRoutingGraduationGuideContext } from './conversationLifecycleApi.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from '../routingPersona.mjs';
import { captureSave, runExclusiveConversationOpening, runExclusiveConversationWork } from './conversationTurnExclusion.mjs';
import { openAcademyMapConversation } from '../routingUnstartedWeek.mjs';

const CONVERSATION_STREAMING_ROUTES = new Set([
  'POST /api/conversation/opening/stream',
  'POST /api/conversation/stream'
]);

export function canHandleConversationStreamingApiRoute(method, pathname) {
  return CONVERSATION_STREAMING_ROUTES.has(`${method} ${pathname}`);
}

export function isConversationOpeningStreamRoute(method, pathname) {
  return method === 'POST' && pathname === '/api/conversation/opening/stream';
}

// A PROMPT_PREWARM_FAILED error is raised after the turn was written, so it carries the written turn
// (`turn_result`, the payload `result` would have carried): the client keeps the turn and only reports the failure.
export function serializeStreamError(error) {
  const payload = { error: error.message };
  if (error?.errorCode) payload.error_code = error.errorCode;
  if (error?.turnResult) payload.turn_result = error.turnResult;
  return payload;
}

export async function streamConversationTurnSse({
  res,
  root,
  context,
  body,
  resolveConversationId,
  resolveCharacterId,
  resolveDungeonSceneContext = null,
  resolveRoutingHubContext = null,
  resolveRoutingGraduationGuideContext = null,
  resolveErrandJudgmentContext = null,
  resolveStudyCircleJudgmentContext = null,
  finalizeTurnResult = null,
  postTurnStatePolicy,
  graduationPersonaVariant,
  resolveRuntimeProviders,
  runConversationTurn,
  sendSseEvent
}) {
  if (typeof resolveConversationId !== 'function') throw new Error('resolveConversationId is required');
  if (typeof resolveCharacterId !== 'function') throw new Error('resolveCharacterId is required');
  if (resolveDungeonSceneContext !== null && typeof resolveDungeonSceneContext !== 'function') {
    throw new Error('resolveDungeonSceneContext must be a function when provided');
  }
  if (resolveRoutingHubContext !== null && typeof resolveRoutingHubContext !== 'function') {
    throw new Error('resolveRoutingHubContext must be a function when provided');
  }
  if (resolveRoutingGraduationGuideContext !== null && typeof resolveRoutingGraduationGuideContext !== 'function') {
    throw new Error('resolveRoutingGraduationGuideContext must be a function when provided');
  }
  if (resolveErrandJudgmentContext !== null && typeof resolveErrandJudgmentContext !== 'function') {
    throw new Error('resolveErrandJudgmentContext must be a function when provided');
  }
  if (resolveStudyCircleJudgmentContext !== null && typeof resolveStudyCircleJudgmentContext !== 'function') {
    throw new Error('resolveStudyCircleJudgmentContext must be a function when provided');
  }
  if (finalizeTurnResult !== null && typeof finalizeTurnResult !== 'function') {
    throw new Error('finalizeTurnResult must be a function when provided');
  }
  if (typeof postTurnStatePolicy !== 'function') throw new Error('postTurnStatePolicy is required');
  sendSseEvent(res, 'status', { phase: 'chat_started' });
  try {
    const conversationId = await resolveConversationId(body);
    const characterId = await resolveCharacterId(body);
    const routingHubContext = resolveRoutingHubContext ? await resolveRoutingHubContext(body) : undefined;
    // Graduation guide (routing week 50): only a routing hub turn resolves it, and only while the guide phase
    // is active (the resolver returns undefined otherwise). When present, the turn judges the player's chosen
    // graduation partner instead of a routing destination.
    const routingGraduationGuideContext = resolveRoutingGraduationGuideContext
      ? await resolveRoutingGraduationGuideContext(body)
      : undefined;
    // Academy turns pass no resolver and keep their field-location scene (scene
    // stays undefined). An injected-scene turn (dungeon companion / errand / study
    // circle) injects a resolver that MUST yield its scene: a resolver resolving to
    // undefined is a bug, not an opt-out, so fail fast instead of silently degrading
    // to the academy field scene. Any other value (incl. null/malformed) flows to
    // runConversationTurn, whose scene builder validates it and throws on a bad shape.
    let dungeonSceneContext;
    if (resolveDungeonSceneContext) {
      dungeonSceneContext = await resolveDungeonSceneContext(body);
      if (dungeonSceneContext === undefined) {
        throw new Error('resolveDungeonSceneContext must resolve to a dungeon scene, not undefined');
      }
    }
    // Errand turns inject the per-turn achievement judgment context (the authored condition_text). Only an
    // errand turn passes a resolver; every other turn keeps errandJudgmentContext undefined, so the
    // achievement judgment never runs and the turn stays byte-equivalent.
    const errandJudgmentContext = resolveErrandJudgmentContext ? await resolveErrandJudgmentContext(body) : undefined;
    // A study circle turn injects the same per-turn achievement judgment context as errand (the authored
    // condition_text). Only a study circle turn passes a resolver; every other turn keeps
    // studyCircleJudgmentContext undefined, so the achievement judgment never runs and the turn stays
    // byte-equivalent.
    const studyCircleJudgmentContext = resolveStudyCircleJudgmentContext ? await resolveStudyCircleJudgmentContext(body) : undefined;
    const providers = await resolveRuntimeProviders({
      requestedProvider: body.provider,
      context,
      onChatDelta: (delta) => sendSseEvent(res, 'assistant_delta', { delta })
    });
    const result = await runConversationTurn({
      root,
      id: conversationId,
      characterId,
      playerInput: body.player_input,
      now: new Date().toISOString(),
      ...providers,
      dungeonSceneContext,
      errandJudgmentContext,
      studyCircleJudgmentContext,
      routingHubContext,
      routingGraduationGuideContext,
      graduationPersonaVariant,
      onEmotion: (emotion) => sendSseEvent(res, 'assistant_emotion', emotion),
      onAssistantComplete: ({ content, emotion }) => sendSseEvent(res, 'assistant_complete', { content, ...emotion }),
      onEndEmotion: (endEmotion) => sendSseEvent(res, 'assistant_end_emotion', endEmotion),
      onStageMove: (stageMove) => sendSseEvent(res, 'stage_move', stageMove),
      postTurnStatePolicy
    });
    // Drain-on-exit: a decided routing turn runs its full pending-finalization drain in
    // finalizeTurnResult (attachRoutingTurnDispatch) after the send-off has already streamed. Emit a
    // routing_draining signal here — after the send-off (assistant_complete), before the drain — so the
    // client shows the loading screen WHILE the drain runs (the send-off is shown first, not hidden),
    // matching the loading-during-drain of the conversation-end path. It carries the academy map's side too: the finalized
    // record keeps none, so an exit answered after the drain cannot tell it.
    if (result?.routing_destination) {
      sendSseEvent(res, 'routing_draining', { destination_id: result.routing_destination.destination_id ?? null, map_region: result.routing_destination.map_region });
    }
    // Drain-on-exit for an achievement auto-end: an achieved errand / study circle turn runs its completion
    // drain in finalizeTurnResult (attachRoutingErrandCompletion / attachRoutingStudyCircleCompletion) after
    // the wrap-up assistant_complete has already streamed. Emit an achievement_draining signal here — after
    // the wrap-up, before the drain — so the client covers the drain with the loading screen (the wrap-up is
    // shown first, not hidden), the same layer and流儀 as routing_draining. The emit predicate is the exact
    // pair-key the completion attach uses (errand_achievement / study_circle_achievement), so the signal
    // cannot be emitted on a stream whose finalization does not attach the matching completion result, and
    // the matching completion result cannot be attached without this signal: no half-signal in either
    // direction. errand and study circle are mutually exclusive on a single turn (the stream setup throws if
    // both are active), so at most one kind is present.
    if (result?.errand_achievement || result?.study_circle_achievement) {
      sendSseEvent(res, 'achievement_draining', { kind: result.errand_achievement ? 'errand' : 'study_circle' });
    }
    // Drain-on-exit for the graduation guide selection of a partner other than the 案内人 (routing phase 2): finalizeTurnResult
    // (attachRoutingGraduationGuideSelection) drains the hub conversation and starts that partner's graduation event
    // after the reply has streamed. Emit a graduation_guide_draining signal here — after the reply, before the drain
    // — so the client covers the drain with the loading screen, the same流儀 as routing_draining. Choosing the 案内人
    // herself drains nothing (the conversation goes on on the terrace), so it sends no such signal.
    if (result?.routing_graduation_guide_selection && result.routing_graduation_guide_selection.character_id !== ROUTING_PERSONA_CHARACTER_ID) {
      sendSseEvent(res, 'graduation_guide_draining', { character_id: result.routing_graduation_guide_selection.character_id });
    }
    // In-turn finalization progress: the drain that finalizeTurnResult runs (routing dispatch / achievement
    // auto-end / graduation guide) emits its block boundaries on this already-open SSE as finalization_progress
    // events. They sit AFTER the *_draining signal above and BEFORE the result below, so the loading screen the
    // client raises during the drain advances the constellation per block. When no finalizeTurnResult is wired
    // (no drain), the reporter is never called and no such event is sent.
    const finalizationProgressReporter = ({ phase, character_id }) => {
      sendSseEvent(res, 'finalization_progress', { phase, character_id });
    };
    const responseResult = finalizeTurnResult ? await finalizeTurnResult(result, finalizationProgressReporter) : result;
    sendSseEvent(res, 'result', responseResult);
  } catch (error) {
    sendSseEvent(res, 'error', serializeStreamError(error));
  } finally {
    res.end();
  }
}

export async function handleConversationStreamingApi({
  req,
  res,
  url,
  context,
  readBody,
  readJson,
  readJsonIfExists,
  resolveRuntimeProviders,
  runConversationOpening,
  runConversationTurn,
  runConversationFinalization,
  markGraduationEndingComplete,
  isGraduationEndingContext,
  openSse,
  sendSseEvent,
  activePlayMode
}) {
  const root = resolveConversationLifecycleRoot(context, activePlayMode);

  if (req.method === 'POST' && url.pathname === '/api/conversation/opening/stream') {
    const save = captureSave({ root }).forConversationOpening();
    const body = await readBody(req);
    const { conversationId, characterId } = await requestedOpening({ root, body });
    return await runExclusiveConversationOpening({ save, name: academyOpeningName(characterId), conversationId }, async ({ opened }) => {
      await assertOpeningAllowed({ save, conversationId });
      openSse(res);
      try {
        sendSseEvent(res, 'status', { phase: 'opening_started' });
        const open = async () => runConversationOpening({
          root,
          save,
          id: conversationId,
          characterId,
          now: new Date().toISOString(),
          dungeonSceneContext: await graduationOpeningSceneContext({ root, characterId, readJson }),
          graduationPersonaVariant: activePlayMode.routing_persona_variant,
          onAssistantComplete: ({ content }) => sendSseEvent(res, 'assistant_complete', { content }),
          ...await resolveRuntimeProviders({
            requestedProvider: body.provider,
            context,
            onChatDelta: (delta) => sendSseEvent(res, 'assistant_delta', { delta })
          })
        });
        const result = await openAcademyMapConversation({ save, open });
        opened();
        sendSseEvent(res, 'result', result);
      } catch (error) {
        sendSseEvent(res, 'error', serializeStreamError(error));
      } finally {
        res.end();
      }
      return true;
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation/stream') {
    const body = await readBody(req);
    const turn = await requestedTurn({ root, body });
    return await runExclusiveConversationWork({ root, conversationId: turn.conversationId }, async () => {
      const turnRequest = await resolveConversationTurnRequest({ root, turn, readJson, readJsonIfExists });
      // An injected-scene conversation takes its 舞台 anew every turn, as on the non-stream route.
      const { activeErrand, activeStudyCircle, activeAtelierConversation, graduationScene } = turnRequest;
      const injectedScene = activeErrand
        ? buildRoutingErrandSceneContext(activeErrand)
        : activeStudyCircle
          ? buildRoutingStudyCircleSceneContext(activeStudyCircle)
          : activeAtelierConversation
            ? atelierInjectedSceneContext()
            : graduationScene;
      openSse(res);
      await streamConversationTurnSse({
        res,
        root,
        context,
        body,
        resolveConversationId: async () => turnRequest.conversationId,
        resolveCharacterId: async () => turnRequest.characterId,
        resolveRoutingHubContext: async () => turnRequest.routingHubContext,
        resolveRoutingGraduationGuideContext: async () => (turnRequest.routingHubContext === undefined
          ? undefined
          : await resolveRoutingGraduationGuideContext({ root, authoringRoot: context.root, state: turnRequest.state })),
        ...(injectedScene ? { resolveDungeonSceneContext: async () => injectedScene } : {}),
        ...(activeErrand ? {
          resolveErrandJudgmentContext: async () => ({ condition_text: activeErrand.condition_text })
        } : {}),
        ...(activeStudyCircle ? {
          resolveStudyCircleJudgmentContext: async () => ({ condition_text: activeStudyCircle.condition_text })
        } : {}),
        postTurnStatePolicy: injectedScene ? companionPostTurnStatePolicy : academyPostTurnStatePolicy,
        graduationPersonaVariant: activePlayMode.routing_persona_variant,
        resolveRuntimeProviders,
        runConversationTurn,
        sendSseEvent,
        // A streaming turn is finalized through all in-turn seams: a decided routing hub sendoff drains via
        // attachRoutingTurnDispatch, an achieved errand auto-ends via attachRoutingErrandCompletion, and an
        // achieved study circle auto-ends via attachRoutingStudyCircleCompletion. Each is a no-op unless its own
        // signal (routing_destination / errand_achievement / study_circle_achievement) is on the turn, and hub /
        // errand / study circle are mutually exclusive, so chaining them returns the right completion contract.
        finalizeTurnResult: async (turnResult, progressReporter) => {
          const dispatched = await attachRoutingTurnDispatch({
            root,
            context,
            body,
            turnResult,
            resolveRuntimeProviders,
            readJson,
            readJsonIfExists,
            runConversationFinalization,
            markGraduationEndingComplete,
            isGraduationEndingContext,
            progressReporter
          });
          const completedErrand = await attachRoutingErrandCompletion({
            root,
            context,
            body,
            turnResult: dispatched,
            resolveRuntimeProviders,
            readJson,
            readJsonIfExists,
            runConversationFinalization,
            markGraduationEndingComplete,
            isGraduationEndingContext,
            progressReporter
          });
          const completedStudyCircle = await attachRoutingStudyCircleCompletion({
            root,
            context,
            body,
            turnResult: completedErrand,
            resolveRuntimeProviders,
            readJson,
            readJsonIfExists,
            runConversationFinalization,
            markGraduationEndingComplete,
            isGraduationEndingContext,
            progressReporter
          });
          return attachRoutingGraduationGuideSelection({
            root,
            context,
            body,
            turnResult: completedStudyCircle,
            resolveRuntimeProviders,
            readJson,
            runConversationFinalization,
            progressReporter
          });
        }
      });
      return true;
    });
  }

  return false;
}
