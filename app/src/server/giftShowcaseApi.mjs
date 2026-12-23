// 4 種贈り物・お披露目（工房一点物装備の贈呈・奏楽堂自作譜のお披露目・星の揺り籠の生き物お披露目・
// 大書庫の収蔵本を見せる）の HTTP API ルートモジュール。
//
// ルート:
//   GET  /api/conversation/showcase-candidates  — アクティブスロットの未装備工房装備・収蔵自作譜・籠入り生き物・収蔵本一覧
//   POST /api/conversation/gift-equipment       — 未装備工房装備の移譲＋反応ターン実行＋記憶永続
//   POST /api/conversation/showcase-piece       — 収蔵自作譜のお披露目反応ターン実行＋記憶永続
//   POST /api/conversation/showcase-creature    — 籠入り生き物のお披露目反応ターン実行＋記憶永続
//   POST /api/conversation/showcase-book        — 収蔵本を見せる反応ターン実行＋記憶永続（収蔵庫は読むだけで書かない）

import { isSelectableCharacterId } from '../characterCatalog.mjs';
import { createStorageApi } from '../storage.mjs';
import { runExclusiveConversationWork } from './conversationTurnExclusion.mjs';
import { assertRecognizedRoutingProvider } from './routingProvider.mjs';
import { companionPostTurnStatePolicy } from '../llm/conversationPipeline.mjs';
import {
  GIFT_SHOWCASE_KIND_CONCERT_PIECE,
  GIFT_SHOWCASE_KIND_EQUIPMENT,
  GIFT_SHOWCASE_KIND_LIBRARY_BOOK,
  GIFT_SHOWCASE_KIND_STAR_CREATURE,
  buildGiftShowcaseTurnContext
} from '../llm/giftShowcasePrompt.mjs';
import {
  giftEquipmentToCharacter,
  recordGiftShowcaseMemory
} from '../companionGiftShowcase.mjs';
import {
  findEquipmentInstance,
  loadEquipmentSurface
} from '../equipment.mjs';
import { equippedInstanceIds } from '../equipmentSale.mjs';
import { loadConcertHallCatalog } from '../concertHallCatalog.mjs';
import {
  findConcertHallPiece,
  loadConcertHallPieces
} from '../concertHallPieces.mjs';
import { loadStarCradleCatalog } from '../starCradleCatalog.mjs';
import { loadStarCradleCreaturesSurface } from '../starCradleSurface.mjs';
import { resolveCreatureIdentity } from '../starCradle.mjs';
import { loadLibraryCollection } from '../libraryCollection.mjs';
import { assertNoDungeonExploration } from '../dungeonExploration.mjs';
import { DUNGEON_SOURCE_TYPE } from '../routingMetaContext.mjs';
import { buildRoutingErrandSceneContext, readActiveRoutingErrand } from '../routingErrands.mjs';
import { buildRoutingStudyCircleSceneContext, readActiveRoutingStudyCircle } from '../routingStudyCircle.mjs';

const ROUTES = new Set([
  'GET /api/conversation/showcase-candidates',
  'POST /api/conversation/gift-equipment',
  'POST /api/conversation/showcase-piece',
  'POST /api/conversation/showcase-creature',
  'POST /api/conversation/showcase-book'
]);

const WEAPON_TYPE_NOUNS = Object.freeze({
  sword: '剣',
  staff: '杖',
  short_rod: '短杖'
});

function showcaseError(message, statusCode, errorCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.errorCode = errorCode;
  return error;
}

function assertRoutingMode(activePlayMode) {
  if (!activePlayMode || typeof activePlayMode !== 'object') {
    throw new Error('activePlayMode is required');
  }
  if (activePlayMode.mode !== 'routing') {
    throw showcaseError('conversation showcase requires routing mode', 409, 'ROUTING_MODE_REQUIRED');
  }
}

function requiredIdField(body, field, errorCode) {
  const value = body[field];
  if (typeof value !== 'string' || !value.trim()) {
    throw showcaseError(`${field} is required`, 400, errorCode);
  }
  return value.trim();
}

function summarizeEquipmentCandidate(instance) {
  return {
    instance_id: instance.instance_id,
    name: instance.name,
    kind: instance.kind,
    ...(instance.kind === 'weapon' ? { weapon_type: instance.weapon_type } : {}),
    element: instance.element,
    tier: instance.tier,
    quality: instance.quality,
    flavor: instance.flavor
  };
}

function findConcertHallAxisEntry(axes, axisName, id) {
  const list = axes?.[axisName];
  if (!Array.isArray(list)) {
    throw new Error(`concert hall catalog axes.${axisName} is missing`);
  }
  const entry = list.find((candidate) => candidate.id === id);
  if (!entry) {
    throw new Error(`concert hall catalog ${axisName} entry not found: ${id}`);
  }
  return entry;
}

function summarizePieceCandidate(entry, axes) {
  const direction = findConcertHallAxisEntry(axes, 'directions', entry.direction_id);
  const subject = findConcertHallAxisEntry(axes, 'subjects', entry.subject_id);
  return {
    entry_id: entry.entry_id,
    title: entry.title,
    direction_id: entry.direction_id,
    direction_label: direction.label,
    subject_id: entry.subject_id,
    subject_label: subject.label,
    composed_week: entry.composed_week
  };
}

function summarizeCreatureCandidate(instance, catalog) {
  const { variety, mutation } = resolveCreatureIdentity(catalog, instance);
  return {
    instance_id: instance.instance_id,
    name: instance.name,
    species_id: variety.id,
    species_name: variety.name,
    species_flavor: variety.flavor,
    element: variety.element,
    mutation_name: mutation ? mutation.name : null,
    caged_week: instance.caged_week
  };
}

function summarizeBookCandidate(entry) {
  return {
    entry_id: entry.entry_id,
    title: entry.title,
    category: entry.category,
    layer: entry.layer,
    read_week: entry.read_week,
    favorite: entry.favorite
  };
}

async function resolveActiveShowcaseConversation({ storage, heldConversationId }) {
  const state = await storage.readJson('game_data/runtime_state.json');
  assertNoDungeonExploration(state);
  const conversationId = String(state.last_conversation_id ?? '').trim();
  const characterId = String(state.current_interaction_character_id ?? '').trim();
  if (state.current_screen !== 'interaction' || conversationId !== heldConversationId || !characterId) {
    throw showcaseError('no active conversation is open for gift or showcase', 409, 'SHOWCASE_NO_ACTIVE_CONVERSATION');
  }
  const conversation = await storage.readJsonIfExists(`game_data/logs/conversations/${conversationId}.json`);
  if (!conversation || conversation.character_id !== characterId) {
    throw showcaseError('no active conversation is open for gift or showcase', 409, 'SHOWCASE_NO_ACTIVE_CONVERSATION');
  }
  if (!isSelectableCharacterId(characterId)) {
    throw showcaseError(
      `gift or showcase is only supported for selectable roster characters: ${characterId}`,
      409,
      'SHOWCASE_ACTOR_NOT_SELECTABLE'
    );
  }
  if (conversation.discarded_after_work_record_id) {
    throw showcaseError('the active conversation is already finalized', 409, 'SHOWCASE_CONVERSATION_FINALIZED');
  }
  // A dungeon companion's conversation belongs to its run, which is over by now: nothing is given or shown in it.
  if (conversation.source_type === DUNGEON_SOURCE_TYPE) {
    throw showcaseError('no active conversation is open for gift or showcase', 409, 'SHOWCASE_NO_ACTIVE_CONVERSATION');
  }
  const profile = await storage.readJson(`game_data/characters/${characterId}/profile.json`);
  const characterName = String(profile?.display_name ?? '').trim();
  if (!characterName) {
    throw new Error(`character profile display_name is missing for ${characterId}`);
  }
  return { state, conversation, conversationId, characterId, characterName };
}

async function buildShowcaseSceneContext({ root, storage, state, conversationId, characterId, promptTailContext }) {
  const activeErrand = readActiveRoutingErrand(state);
  let baseScene = null;
  if (activeErrand && activeErrand.conversation_id === conversationId) {
    baseScene = buildRoutingErrandSceneContext(activeErrand);
  } else {
    const activeStudyCircle = readActiveRoutingStudyCircle(state);
    if (activeStudyCircle && activeStudyCircle.conversation_id === conversationId) {
      baseScene = buildRoutingStudyCircleSceneContext(activeStudyCircle);
    }
  }
  if (!baseScene) {
    const locations = await storage.readJson('game_data/locations.json');
    const location = locations.find((item) => item.id === state.current_location_id);
    const locationName = String(location?.display_name ?? state.current_location_id ?? '').trim();
    if (!locationName) {
      throw new Error(`unable to resolve location_name for current_location_id: ${state.current_location_id}`);
    }
    const visibleSituation = String(state.current_location_visible_situation ?? location?.visible_situation ?? '');
    baseScene = { location_name: locationName, visible_situation: visibleSituation };
  }
  const combinedTail = baseScene.prompt_tail_context
    ? `${baseScene.prompt_tail_context}\n\n${promptTailContext}`
    : promptTailContext;
  return {
    ...baseScene,
    prompt_tail_context: combinedTail
  };
}

// The workshop piece to give, owned and worn by nobody. Judged before the reaction is generated and again when it lands.
async function requireGiftableEquipment({ storage, state, instanceId }) {
  const instance = findEquipmentInstance(await loadEquipmentSurface({ storage }), instanceId);
  if (!instance) {
    throw showcaseError(`equipment instance not found: ${instanceId}`, 404, 'SHOWCASE_EQUIPMENT_NOT_FOUND');
  }
  if (equippedInstanceIds(state).has(instanceId)) {
    throw showcaseError(`equipment instance is currently equipped: ${instanceId}`, 409, 'SHOWCASE_EQUIPMENT_EQUIPPED');
  }
  return instance;
}

// Runs the reaction turn. What it leaves besides the conversation — the memory, and the gift when there is one
// ({ undo, give }) — is settled in the turn's own commit, so a refused gift leaves no reaction behind.
async function executeShowcaseReactionTurn({
  root,
  storage,
  state,
  conversationId,
  characterId,
  showcaseContext,
  providers,
  runConversationTurn,
  memory,
  gift = null,
  now
}) {
  const dungeonSceneContext = await buildShowcaseSceneContext({
    root,
    storage,
    state,
    conversationId,
    characterId,
    promptTailContext: showcaseContext.prompt_tail_context
  });
  let settled = null;
  const turn = await runConversationTurn({
    root,
    id: conversationId,
    characterId,
    playerEventLine: showcaseContext.player_line,
    now,
    chatProvider: providers.chatProvider,
    emotionProvider: providers.emotionProvider,
    workRecordRecallProvider: providers.workRecordRecallProvider,
    promptPrewarmProvider: providers.promptPrewarmProvider,
    conversationContinuationProvider: async () => true,
    characterSpeechConstraints: providers.characterSpeechConstraints ?? [],
    dungeonSceneContext,
    postTurnStatePolicy: companionPostTurnStatePolicy,
    settlement: {
      undo: [`game_data/characters/${characterId}/memory`, ...(gift?.undo ?? [])],
      run: async ({ state: turnedState, conversation }) => {
        const reply = extractLatestAssistantReply(conversation);
        const gifted = gift ? await gift.give(turnedState) : null;
        settled = { reply, gifted, ...await recordGiftShowcaseMemory({ root, characterId, ...memory, now }) };
      }
    }
  });
  return { turn, reply: settled.reply, gifted: settled.gifted, memory: settled.memory };
}

function extractLatestAssistantReply(conversation) {
  const messages = conversation?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('showcase turn conversation has no messages');
  }
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant' || typeof last.content !== 'string' || !last.content.trim()) {
    throw new Error('showcase turn conversation did not end with a non-empty assistant message');
  }
  const { role: _role, content, ...emotion } = last;
  return { assistant_message: content, emotion };
}

function buildEquipmentGiftMemoryText(instance) {
  const part = instance.kind === 'weapon' ? WEAPON_TYPE_NOUNS[instance.weapon_type] : '護符';
  return `主人公が工房で自ら仕立てた${part}の${instance.name}を贈り物として差し出してくれた。受け取った品を大切にし、これからダンジョンでも身に着けて使うつもりである。`;
}

function buildPieceShowcaseMemoryText(piece, direction, subject) {
  return `主人公が奏楽堂で自ら作った曲の${piece.title}をその場で奏でて聴かせてくれた。${direction.label}の響きと${subject.label}の情景が心に残った。`;
}

function buildCreatureShowcaseMemoryText({ speciesName, nickname, mutationName }) {
  const nameClause = nickname ? `で${nickname}と呼んでいる個体` : '';
  const tail = mutationName
    ? `珍しい${mutationName}の姿に育った様子が印象に残った。`
    : '大切に育てられた生き物の姿が印象に残った。';
  return `主人公が星の揺り籠で自ら育てた${speciesName}${nameClause}を籠に入れて見せてくれた。${tail}`;
}

function buildBookShowcaseMemoryText(entry) {
  return `主人公が大書庫で読んで棚に収めている${entry.category}の本の${entry.title}を見せてくれた。本の中身について、主人公と感想や考えを語り合った。`;
}

export function canHandleGiftShowcaseApiRoute(method, pathname) {
  return ROUTES.has(`${method} ${pathname}`);
}

export async function handleGiftShowcaseApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  resolveRuntimeProviders,
  runConversationTurn,
  activePlayMode
}) {
  if (!canHandleGiftShowcaseApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  if (typeof resolveRuntimeProviders !== 'function') throw new Error('resolveRuntimeProviders is required');
  if (typeof runConversationTurn !== 'function') throw new Error('runConversationTurn is required');

  const root = context.activeRoot ?? context.root;
  const storage = createStorageApi({ root });

  if (req.method === 'GET' && url.pathname === '/api/conversation/showcase-candidates') {
    const [state, equipmentSurface, piecesSurface, concertCatalog, cagedSurface, starCradleCatalog, libraryCollection] = await Promise.all([
      storage.readJson('game_data/runtime_state.json'),
      loadEquipmentSurface({ storage }),
      loadConcertHallPieces({ storage }),
      loadConcertHallCatalog({ root }),
      loadStarCradleCreaturesSurface({ storage }),
      loadStarCradleCatalog({ root }),
      loadLibraryCollection({ storage })
    ]);
    const equipped = equippedInstanceIds(state);
    const equipment = equipmentSurface.instances
      .filter((instance) => !equipped.has(instance.instance_id))
      .map(summarizeEquipmentCandidate);
    const pieces = piecesSurface.entries.map((entry) => summarizePieceCandidate(entry, concertCatalog.axes));
    const creatures = cagedSurface.instances.map((instance) => summarizeCreatureCandidate(instance, starCradleCatalog));
    const books = libraryCollection.entries.map(summarizeBookCandidate);
    return sendJson(res, { equipment, pieces, creatures, books });
  }

  const body = await readBody(req, { notObjectErrorCode: 'SHOWCASE_BODY_INVALID' });
  const requestedProvider = assertRecognizedRoutingProvider(body.provider);
  const acceptedState = await storage.readJson('game_data/runtime_state.json');
  assertNoDungeonExploration(acceptedState);
  const heldConversationId = String(acceptedState.last_conversation_id ?? '').trim();
  if (!heldConversationId) {
    throw showcaseError('no active conversation is open for gift or showcase', 409, 'SHOWCASE_NO_ACTIVE_CONVERSATION');
  }
  // The gift or showcase holds its conversation like a turn does: from before its checks until the response has been sent.
  return await runExclusiveConversationWork({ root, conversationId: heldConversationId }, () => runGiftShowcaseReaction({
    req,
    res,
    url,
    context,
    sendJson,
    resolveRuntimeProviders,
    runConversationTurn,
    root,
    storage,
    body,
    requestedProvider,
    heldConversationId
  }));
}

async function runGiftShowcaseReaction({
  req,
  res,
  url,
  context,
  sendJson,
  resolveRuntimeProviders,
  runConversationTurn,
  root,
  storage,
  body,
  requestedProvider,
  heldConversationId
}) {
  const { state, conversationId, characterId, characterName } = await resolveActiveShowcaseConversation({ storage, heldConversationId });
  const now = new Date().toISOString();

  if (req.method === 'POST' && url.pathname === '/api/conversation/gift-equipment') {
    const instanceId = requiredIdField(body, 'instance_id', 'SHOWCASE_INSTANCE_ID_REQUIRED');
    const instance = await requireGiftableEquipment({ storage, state, instanceId });
    const showcaseContext = buildGiftShowcaseTurnContext({
      kind: GIFT_SHOWCASE_KIND_EQUIPMENT,
      characterName,
      equipment: instance
    });
    const providers = await resolveRuntimeProviders({ requestedProvider, context });
    const { turn, reply, gifted, memory } = await executeShowcaseReactionTurn({
      root,
      storage,
      state,
      conversationId,
      characterId,
      showcaseContext,
      providers,
      runConversationTurn,
      memory: {
        showcaseKind: 'equipment_gift',
        eventKey: instanceId,
        text: buildEquipmentGiftMemoryText(instance)
      },
      gift: {
        undo: ['game_data/companion_equipment.json', 'game_data/player_equipment.json'],
        give: async (turnedState) => {
          await requireGiftableEquipment({ storage, state: turnedState, instanceId });
          return await giftEquipmentToCharacter({ root, characterId, instanceId });
        }
      },
      now
    });
    const stateAfter = await storage.readJson('game_data/runtime_state.json');
    return sendJson(res, {
      result: {
        kind: 'equipment_gift',
        equipment: summarizeEquipmentCandidate(instance),
        gifted,
        memory,
        player_line: showcaseContext.player_line,
        conversation: turn.conversation,
        assistant_message: reply.assistant_message,
        emotion: reply.emotion
      },
      state: stateAfter
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation/showcase-piece') {
    const entryId = requiredIdField(body, 'entry_id', 'SHOWCASE_PIECE_ID_REQUIRED');
    const [piece, concertCatalog] = await Promise.all([
      findConcertHallPiece({ storage, entryId }),
      loadConcertHallCatalog({ root })
    ]);
    const direction = findConcertHallAxisEntry(concertCatalog.axes, 'directions', piece.direction_id);
    const subject = findConcertHallAxisEntry(concertCatalog.axes, 'subjects', piece.subject_id);
    const showcaseContext = buildGiftShowcaseTurnContext({
      kind: GIFT_SHOWCASE_KIND_CONCERT_PIECE,
      characterName,
      piece: {
        title: piece.title,
        direction: { label: direction.label, description: direction.description },
        subject: { label: subject.label, description: subject.description },
        inspiration: piece.inspiration === null ? null : {
          kind: piece.inspiration.kind,
          characterName: piece.inspiration.character_name,
          summary: piece.inspiration.summary,
          week: piece.inspiration.week
        }
      }
    });
    const providers = await resolveRuntimeProviders({ requestedProvider, context });
    const { turn, reply, memory } = await executeShowcaseReactionTurn({
      root,
      storage,
      state,
      conversationId,
      characterId,
      showcaseContext,
      providers,
      runConversationTurn,
      memory: {
        showcaseKind: 'composition_showcase',
        eventKey: `${conversationId}_${entryId}`,
        text: buildPieceShowcaseMemoryText(piece, direction, subject)
      },
      now
    });
    const stateAfter = await storage.readJson('game_data/runtime_state.json');
    return sendJson(res, {
      result: {
        kind: 'composition_showcase',
        piece: {
          ...summarizePieceCandidate(piece, concertCatalog.axes),
          score: piece.score
        },
        memory,
        player_line: showcaseContext.player_line,
        conversation: turn.conversation,
        assistant_message: reply.assistant_message,
        emotion: reply.emotion
      },
      state: stateAfter
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation/showcase-creature') {
    const instanceId = requiredIdField(body, 'instance_id', 'SHOWCASE_CREATURE_ID_REQUIRED');
    const [cagedSurface, starCradleCatalog] = await Promise.all([
      loadStarCradleCreaturesSurface({ storage }),
      loadStarCradleCatalog({ root })
    ]);
    const instance = cagedSurface.instances.find((candidate) => candidate.instance_id === instanceId);
    if (!instance) {
      throw showcaseError(`caged creature instance not found: ${instanceId}`, 404, 'SHOWCASE_CREATURE_NOT_FOUND');
    }
    const { variety, mutation } = resolveCreatureIdentity(starCradleCatalog, instance);
    const mutationName = mutation ? mutation.name : null;
    const showcaseContext = buildGiftShowcaseTurnContext({
      kind: GIFT_SHOWCASE_KIND_STAR_CREATURE,
      characterName,
      creature: {
        speciesName: variety.name,
        speciesFlavor: variety.flavor,
        nickname: instance.name,
        mutationName
      }
    });
    const providers = await resolveRuntimeProviders({ requestedProvider, context });
    const { turn, reply, memory } = await executeShowcaseReactionTurn({
      root,
      storage,
      state,
      conversationId,
      characterId,
      showcaseContext,
      providers,
      runConversationTurn,
      memory: {
        showcaseKind: 'creature_showcase',
        eventKey: `${conversationId}_${instanceId}`,
        text: buildCreatureShowcaseMemoryText({
          speciesName: variety.name,
          nickname: instance.name,
          mutationName
        })
      },
      now
    });
    const stateAfter = await storage.readJson('game_data/runtime_state.json');
    return sendJson(res, {
      result: {
        kind: 'creature_showcase',
        creature: summarizeCreatureCandidate(instance, starCradleCatalog),
        memory,
        player_line: showcaseContext.player_line,
        conversation: turn.conversation,
        assistant_message: reply.assistant_message,
        emotion: reply.emotion
      },
      state: stateAfter
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/conversation/showcase-book') {
    const entryId = requiredIdField(body, 'entry_id', 'SHOWCASE_BOOK_ID_REQUIRED');
    const libraryCollection = await loadLibraryCollection({ storage });
    const entry = libraryCollection.entries.find((candidate) => candidate.entry_id === entryId);
    if (!entry) {
      throw showcaseError(`library collection book not found: ${entryId}`, 404, 'SHOWCASE_BOOK_NOT_FOUND');
    }
    const showcaseContext = buildGiftShowcaseTurnContext({
      kind: GIFT_SHOWCASE_KIND_LIBRARY_BOOK,
      characterName,
      book: {
        title: entry.title,
        category: entry.category,
        text: entry.text,
        readWeek: entry.read_week
      }
    });
    const providers = await resolveRuntimeProviders({ requestedProvider, context });
    const { turn, reply, memory } = await executeShowcaseReactionTurn({
      root,
      storage,
      state,
      conversationId,
      characterId,
      showcaseContext,
      providers,
      runConversationTurn,
      memory: {
        showcaseKind: 'library_book',
        eventKey: `${conversationId}_${entryId}`,
        text: buildBookShowcaseMemoryText(entry)
      },
      now
    });
    const stateAfter = await storage.readJson('game_data/runtime_state.json');
    return sendJson(res, {
      result: {
        kind: 'library_book',
        book: summarizeBookCandidate(entry),
        memory,
        player_line: showcaseContext.player_line,
        conversation: turn.conversation,
        assistant_message: reply.assistant_message,
        emotion: reply.emotion
      },
      state: stateAfter
    });
  }

  return false;
}
