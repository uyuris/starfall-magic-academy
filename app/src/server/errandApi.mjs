import {
  listSelectableCharacters,
  selectableCharacterChoice,
  ensureSelectableCharacterStorage
} from '../characterCatalog.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import { isRoutingContentResultOfThisWeek } from '../graduationEnding.mjs';
import { openStartedConversation } from '../routingUnstartedWeek.mjs';
import { loadWorldSettings } from '../worldSettings.mjs';
import { assertRecognizedRoutingProvider } from './routingProvider.mjs';
import { captureSave, runExclusiveConversationOpening } from './conversationTurnExclusion.mjs';
import { readStartedConversation } from './startedConversationReplay.mjs';
import { streamWeeklyOffers } from './weeklyOfferProgress.mjs';
import { generateErrandOfferText } from '../llm/errandOffer.mjs';
import { weeklyErrandOfferSteps } from '../routingErrandOffers.mjs';
import {
  ROUTING_ACTIVE_ERRAND_STATE_KEY,
  buildActiveRoutingErrand,
  buildRoutingErrandSceneContext,
  findPersistedErrandOffer,
  loadErrandTypeCatalog,
  makeErrandConversationId,
  readActiveRoutingErrand,
  readErrandInterruptedWeek,
  readWeeklyErrandOffers,
  toPublicErrandOffer
} from '../routingErrands.mjs';

const ROUTES = new Set([
  'GET /api/errand',
  'POST /api/errand/start'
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
    throw statusError('errand content requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
}

function requiredErrandId(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized) {
    throw statusError('errand_id is required', 400, { errorCode: 'ERRAND_ID_REQUIRED' });
  }
  return normalized;
}

export function canHandleErrandApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

// The mock provider produces deterministic, gate-clean offer text without touching the
// LLM (the ?provider=mock affordance for tests). It never embeds the type name, which may
// carry parentheses that the offer gate forbids; the type id (an ascii slug) is safe. The
// title is a fixed phrase, so its length never depends on the client's name. The
// appeal is the own-voice pitch (persona is ignored by the mock — it is deterministic).
function mockErrandOfferText({ type, clientDisplayName }) {
  return {
    title: '相談に乗ってほしい',
    situation: `作業台に、${type.id}に使う用具が種類ごとに並べて置かれている。`,
    motivation: `${clientDisplayName}が、会話を通じて相談に乗ってほしいと考えている。`,
    location_id: 'magic_tool_workshop',
    appeal: `ねえ、少しだけいいかな。${type.id}のことで手を貸してほしいんだ。あなたとなら落ち着いて話せそうだから、声をかけたんだよ。`
  };
}

// Resolves the offer-text generator for this request. The mock generator is used when
// ?provider=mock; otherwise the real generator resolves the LM config AND the world
// description LAZILY on first call, so a fresh-week fetch that returns persisted offers never
// touches either and a pure re-fetch cannot fail on an unconfigured LM or missing world.
function resolveOfferTextGenerator({ requestedProvider, resolveLmStudioConfig, resolveWorldDescription }) {
  if (requestedProvider === 'mock') {
    return async ({ type, clientDisplayName }) => mockErrandOfferText({ type, clientDisplayName });
  }
  if (typeof resolveLmStudioConfig !== 'function') throw new Error('resolveLmStudioConfig is required');
  if (typeof resolveWorldDescription !== 'function') throw new Error('resolveWorldDescription is required');
  let configPromise = null;
  let worldPromise = null;
  return async ({ type, clientDisplayName, persona, memories }) => {
    if (!configPromise) configPromise = resolveLmStudioConfig();
    if (!worldPromise) worldPromise = resolveWorldDescription();
    const [config, world] = await Promise.all([configPromise, worldPromise]);
    return generateErrandOfferText({ config, type, clientDisplayName, persona, memories, world });
  };
}

export async function handleErrandApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  openSse,
  sendSseEvent,
  resolveRuntimeProviders,
  resolveLmStudioConfig,
  runConversationOpening,
  startInteractionSession,
  activePlayMode
}) {
  if (!canHandleErrandApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  const root = context.activeRoot ?? context.root;
  const authoringRoot = context.root;
  const save = captureSave({ root });

  if (req.method === 'GET' && url.pathname === '/api/errand') {
    const { storage } = save;
    const catalog = await loadErrandTypeCatalog({ root });
    const characters = await listSelectableCharacters({ root, authoringRoot });
    const generateOfferText = resolveOfferTextGenerator({
      requestedProvider: assertRecognizedRoutingProvider(url.searchParams.get('provider')),
      resolveLmStudioConfig,
      resolveWorldDescription: async () => {
        const world = await loadWorldSettings({ root });
        const description = String(world?.world_description ?? '').trim();
        if (!description) throw new Error('world_description is required for errand offer generation');
        return description;
      }
    });
    const displayNameById = new Map(characters.map((character) => [character.character_id, character.display_name]));
    const { elapsed_weeks: week } = await storage.readJson('game_data/runtime_state.json');
    return await streamWeeklyOffers({
      res,
      openSse,
      sendSseEvent,
      save,
      room: 'errand',
      week,
      source: {
        ...weeklyErrandOfferSteps({
          save,
          week,
          catalog,
          characters,
          memoriesFor: (clientCharacterId) => storage.listJson(`game_data/characters/${clientCharacterId}/memory`),
          generateOfferText
        }),
        present: (offer) => {
          const displayName = displayNameById.get(offer.client_character_id);
          if (!displayName) throw new Error(`errand client is not a selectable character: ${offer.client_character_id}`);
          return toPublicErrandOffer(offer, displayName);
        }
      }
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/errand/start') {
    if (typeof resolveRuntimeProviders !== 'function') throw new Error('resolveRuntimeProviders is required');
    if (typeof runConversationOpening !== 'function') throw new Error('runConversationOpening is required');
    if (typeof startInteractionSession !== 'function') throw new Error('startInteractionSession is required');

    const body = await readBody(req);
    const requestedProvider = assertRecognizedRoutingProvider(body.provider);
    const errandId = requiredErrandId(body.errand_id);
    const openingSave = save.forConversationOpening();
    const { storage } = openingSave;
    return await runExclusiveConversationOpening({ save: openingSave, name: `errand-start:${errandId}` }, async ({ opened }) => {
      const { state, started } = await openingSave.commit(async () => {
        const currentState = await storage.readJson('game_data/runtime_state.json');
        assertNoDungeonExploration(currentState);
        const active = readActiveRoutingErrand(currentState);
        if (!active) {
          // The week's one errand conversation was finished or broken off.
          if (isRoutingContentResultOfThisWeek(currentState, 'errand') || readErrandInterruptedWeek(currentState) === currentState.elapsed_weeks) {
            throw statusError(`the routing errand of this week is already over: week ${currentState.elapsed_weeks}`, 409, {
              errorCode: 'ROUTING_ERRAND_ALREADY_ACTIVE'
            });
          }
          return { state: currentState, started: null };
        }
        const conversation = await readStartedConversation({
          storage,
          state: currentState,
          active,
          characterId: active.client_character_id,
          sameStart: active.errand_id === errandId
        });
        if (!conversation) {
          throw statusError(`routing errand is already active: ${active.conversation_id}`, 409, {
            errorCode: 'ROUTING_ERRAND_ALREADY_ACTIVE'
          });
        }
        const offer = findPersistedErrandOffer({ offers: readWeeklyErrandOffers(currentState), errandId });
        return {
          state: currentState,
          started: { conversation, state: currentState, errand: toPublicErrandOffer(offer, active.client_display_name) }
        };
      });
      if (started) return sendJson(res, started);
      // Start resolves ONLY from the persisted weekly slot; it never (re)generates. A missing
      // slot or a slot for a past week means the week's offers have not been fetched — the
      // caller must GET /api/errand first.
      const offers = readWeeklyErrandOffers(state);
      if (!offers) {
        throw statusError('weekly errand offers have not been generated yet', 409, { errorCode: 'ERRAND_OFFERS_NOT_READY' });
      }
      if (offers.week !== state.elapsed_weeks) {
        throw statusError(`weekly errand offers are stale: offers week ${offers.week} != current week ${state.elapsed_weeks}`, 409, {
          errorCode: 'ERRAND_OFFERS_NOT_READY'
        });
      }
      const offer = findPersistedErrandOffer({ offers, errandId });
      const client = await selectableCharacterChoice({ root, authoringRoot, characterId: offer.client_character_id });
      await openingSave.commit(() => ensureSelectableCharacterStorage({ root, authoringRoot, characterId: offer.client_character_id }));

      const now = new Date().toISOString();
      const conversationId = makeErrandConversationId({
        now,
        week: offers.week,
        errandId: offer.errand_id,
        clientCharacterId: offer.client_character_id
      });
      const activeErrand = buildActiveRoutingErrand({
        offer,
        clientDisplayName: client.display_name,
        conversationId,
        week: offers.week,
        startedAt: now
      });
      let stateBeforeStart = null;
      const { state: startedState } = await startInteractionSession({
        root,
        save: openingSave,
        characterId: offer.client_character_id,
        withinCommit: async () => {
          stateBeforeStart = await storage.readJson('game_data/runtime_state.json');
          assertNoDungeonExploration(stateBeforeStart);
        }
      });
      let nextState = null;
      const opening = await openStartedConversation({
        save: openingSave,
        before: stateBeforeStart,
        after: startedState,
        open: async () => runConversationOpening({
          root,
          save: openingSave,
          id: conversationId,
          characterId: offer.client_character_id,
          now,
          withinCommit: async () => {
            nextState = {
              ...await storage.readJson('game_data/runtime_state.json'),
              current_screen: 'interaction',
              current_interaction_character_id: offer.client_character_id,
              last_conversation_id: conversationId,
              [ROUTING_ACTIVE_ERRAND_STATE_KEY]: activeErrand
            };
            await storage.writeJson('game_data/runtime_state.json', nextState);
          },
          dungeonSceneContext: buildRoutingErrandSceneContext(activeErrand),
          ...await resolveRuntimeProviders({ requestedProvider, context })
        })
      });

      opened();
      return sendJson(res, {
        ...opening,
        state: nextState,
        errand: toPublicErrandOffer(offer, client.display_name)
      });
    });
  }

  return sendJson(res, { error: 'not found' }, 404);
}
