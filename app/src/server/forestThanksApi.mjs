// 森のお礼の品の HTTP API。
// - POST /api/routing/forest-thanks/check: ハブに入る前に 1 回呼ぶ、当週の判定（同じ週は記録をそのまま返し、引き直さない）。
//   届く週は ① 情景の一文を生成 → ② granted: false で今週の記録と水位を書く → ③ 持ち物へ入れる → ④ granted: true。
//   同じ週にまた呼ばれたとき、granted: false なら ③④ だけを行い、true なら何もしない。
//   body は { provider?: 'lmstudio' | 'mock' }（無ければ 'lmstudio'＝保存済みの LM 設定。ほかの値は 400）。
//   応答は { forest_thanks, state }。forest_thanks は届いた週なら記録に品の名を添えたもの、届かない週は null。
// 走査: 引く週だけ、クリーチャー C 体の記憶の dir を 1 回ずつ readdir する（file の中身は読まない）。
// 届く週は、選ばれた 1 体のいちばん新しい記憶 1 件・profile・場所と採取点の定義を読む。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createStorageApi } from '../storage.mjs';
import { creatureCount, creatureIdForIndex } from '../creatureCatalog.mjs';
import { consumeInventoryItems, loadGatheringDefinitions } from '../economy.mjs';
import { slotSeedIdentity } from '../weeklyShopBargain.mjs';
import {
  assessForestThanksWeek,
  beginForestThanksDelivery,
  completeForestThanksGrant,
  drawWeeklyForestThanks,
  forestThanksCradleItemIds,
  selectForestThanksItem,
  ROUTING_FOREST_THANKS_STATE_KEY
} from '../routingForestThanks.mjs';
import {
  buildForestThanksSceneMaterial,
  generateForestThanksScene,
  mockForestThanksScene
} from '../llm/forestThanksScene.mjs';

const FOREST_THANKS_ROUTES = new Set([
  'POST /api/routing/forest-thanks/check'
]);

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

// body.provider の閉集合。無い・'lmstudio' は保存済みの LM 設定（provider は lmstudio / gemini）で生成し、
// 'mock' は呼び手が明示したときだけ LM も LM 設定も使わない一文にする。LM の失敗は mock へ落とさない。
const LM_PROVIDER = 'lmstudio';
const MOCK_PROVIDER = 'mock';
const FOREST_THANKS_PROVIDERS = new Set([LM_PROVIDER, MOCK_PROVIDER]);

function statusError(message, statusCode, { errorCode = null } = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) error.errorCode = errorCode;
  return error;
}

function assertRoutingMode(activePlayMode) {
  if (!activePlayMode || typeof activePlayMode !== 'object') throw new Error('activePlayMode is required');
  if (activePlayMode.mode !== 'routing') {
    throw statusError('forest thanks requires routing mode', 409, { errorCode: 'ROUTING_MODE_REQUIRED' });
  }
}

export function canHandleForestThanksApiRoute(method, pathname) {
  return FOREST_THANKS_ROUTES.has(`${method} ${pathname}`);
}

function creatureMemoryDir(creatureId) {
  return `game_data/creatures/${creatureId}/memory`;
}

// クリーチャー C 体それぞれの記憶の file 名の一覧（C 回分の readdir。中身は読まない）。dir が無いのは記憶 0 件。
async function loadCreatureMemoryIndex(storage) {
  const index = [];
  for (let creatureIndex = 1; creatureIndex <= creatureCount; creatureIndex += 1) {
    const creatureId = creatureIdForIndex(creatureIndex);
    const dir = await storage.resolveReadPath(creatureMemoryDir(creatureId));
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      names = [];
    }
    index.push({ creature_id: creatureId, memory_file_names: names.filter((name) => name.endsWith('.json')) });
  }
  return index;
}

async function readCreatureProfile(storage, creatureId) {
  const profile = await storage.readJson(`game_data/creatures/${creatureId}/profile.json`);
  if (profile?.character_id !== creatureId) throw new Error(`creature profile id mismatch: ${creatureId}`);
  return profile;
}

async function readEncounterLocations(storage) {
  const definitionPath = path.join(storage.paths.definitionsRoot, 'creature_encounters.json');
  const definition = JSON.parse(await fs.readFile(definitionPath, 'utf8'));
  if (!definition?.locations || typeof definition.locations !== 'object' || Array.isArray(definition.locations)) {
    throw new Error('creature_encounters.json locations must be an object');
  }
  return definition.locations;
}

async function readNewestMemoryText(storage, creatureId, fileName) {
  const record = await storage.readJson(path.posix.join(creatureMemoryDir(creatureId), fileName));
  if (typeof record?.text !== 'string' || !record.text.trim()) {
    throw new Error(`creature memory text must be a non-empty string: ${creatureId}/${fileName}`);
  }
  return record.text.trim();
}

// 持ち物の定義（素材 24 種と採取の品）から品の定義（名と絵）を引く。定義に無い id は止まる。
function itemDefinitionFrom(gatheringDefinitions, itemId) {
  const material = gatheringDefinitions.dungeonMaterialById.get(itemId)
    ?? gatheringDefinitions.materials.find((entry) => entry.item_id === itemId);
  if (!material) throw new Error(`forest thanks item is not an inventory definition: ${itemId}`);
  return material;
}

// ③ 持ち物へ入れる。品 id を持ち物の定義と照らす経路（consumeInventoryItems）を経由する。
async function grantForestThanksItem(root, record) {
  await consumeInventoryItems({
    root,
    itemCosts: [],
    moneyCost: 0,
    rewards: [{ item_id: record.item_id, quantity: record.quantity }]
  });
}

function requireRequestedProvider(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw statusError('forest thanks request body must be an object', 400, { errorCode: 'FOREST_THANKS_REQUEST_INVALID' });
  }
  if (body.provider === undefined) return LM_PROVIDER;
  if (!FOREST_THANKS_PROVIDERS.has(body.provider)) {
    throw statusError(`forest thanks provider must be one of: ${[...FOREST_THANKS_PROVIDERS].join(', ')}`, 400, { errorCode: 'FOREST_THANKS_PROVIDER_INVALID' });
  }
  return body.provider;
}

async function resolveSceneText({ requestedProvider, resolveLmStudioConfig, material }) {
  if (requestedProvider === MOCK_PROVIDER) return mockForestThanksScene(material);
  const config = await resolveLmStudioConfig();
  try {
    return await generateForestThanksScene({ config, material });
  } catch (error) {
    if (error?.errorCode === 'FOREST_THANKS_SCENE_FAILED') error.statusCode = 502;
    throw error;
  }
}

async function deliveredPayload(root, record) {
  const gatheringDefinitions = await loadGatheringDefinitions({ root });
  const itemDefinition = itemDefinitionFrom(gatheringDefinitions, record.item_id);
  return { ...record, item_name: itemDefinition.name, item_icon: itemDefinition.icon };
}

export async function handleForestThanksApi({
  req,
  res,
  url,
  context,
  sendJson,
  readBody,
  resolveLmStudioConfig,
  activePlayMode
}) {
  if (!canHandleForestThanksApiRoute(req.method, url.pathname)) return false;
  assertRoutingMode(activePlayMode);
  const root = context.activeRoot ?? context.root;
  const storage = createStorageApi({ root });

  if (req.method === 'POST' && url.pathname === '/api/routing/forest-thanks/check') {
    if (typeof resolveLmStudioConfig !== 'function') throw new Error('resolveLmStudioConfig is required');
    const requestedProvider = requireRequestedProvider(await readBody(req));
    const state = await storage.readJson(RUNTIME_STATE_PATH);
    const assessment = assessForestThanksWeek(state);

    // 同じ週: 引き直さない。granted: false の記録からは ③④ だけを行う。
    if (assessment.current) {
      const record = assessment.current;
      if (record.status === 'none') return sendJson(res, { forest_thanks: null, state });
      if (record.granted) return sendJson(res, { forest_thanks: await deliveredPayload(root, record), state });
      await grantForestThanksItem(root, record);
      const grantedState = completeForestThanksGrant(state);
      await storage.writeJson(RUNTIME_STATE_PATH, grantedState);
      return sendJson(res, {
        forest_thanks: await deliveredPayload(root, grantedState[ROUTING_FOREST_THANKS_STATE_KEY]),
        state: grantedState
      });
    }

    const memoryIndex = assessment.drawable ? await loadCreatureMemoryIndex(storage) : [];
    const draw = drawWeeklyForestThanks({ state, slotIdentity: slotSeedIdentity(storage), memoryIndex });
    if (draw.outcome === 'none') {
      await storage.writeJson(RUNTIME_STATE_PATH, draw.state);
      return sendJson(res, { forest_thanks: null, state: draw.state });
    }
    if (draw.outcome !== 'deliver') throw new Error(`unexpected forest thanks draw outcome: ${draw.outcome}`);

    const [profile, encounterLocations, gatheringDefinitions, memoryText] = await Promise.all([
      readCreatureProfile(storage, draw.creature_id),
      readEncounterLocations(storage),
      loadGatheringDefinitions({ root }),
      readNewestMemoryText(storage, draw.creature_id, draw.newest_memory_file)
    ]);
    const item = selectForestThanksItem({
      week: draw.week,
      magic: profile.parameters?.magic,
      cradleItemIds: forestThanksCradleItemIds({
        creatureId: draw.creature_id,
        encounterLocations,
        gatheringPoints: gatheringDefinitions.points
      }),
      itemRolls: draw.item_rolls
    });
    const itemDefinition = itemDefinitionFrom(gatheringDefinitions, item.item_id);
    const itemName = itemDefinition.name;

    // ① 一文を生成する。失敗はここで止まり、記録も持ち物も書かない。
    const material = buildForestThanksSceneMaterial({ creature: profile, memoryText, itemName });
    const scene = await resolveSceneText({ requestedProvider, resolveLmStudioConfig, material });

    // ② granted: false で今週の記録と水位を書く。
    const recordedState = beginForestThanksDelivery(state, {
      week: draw.week,
      creature_id: draw.creature_id,
      creature_name: material.display_name,
      item_id: item.item_id,
      quantity: item.quantity,
      scene,
      newest_memory_file: draw.newest_memory_file
    });
    await storage.writeJson(RUNTIME_STATE_PATH, recordedState);
    // ③ 持ち物へ入れる → ④ granted: true。
    await grantForestThanksItem(root, recordedState[ROUTING_FOREST_THANKS_STATE_KEY]);
    const grantedState = completeForestThanksGrant(recordedState);
    await storage.writeJson(RUNTIME_STATE_PATH, grantedState);
    return sendJson(res, {
      forest_thanks: { ...grantedState[ROUTING_FOREST_THANKS_STATE_KEY], item_name: itemName, item_icon: itemDefinition.icon },
      state: grantedState
    });
  }

  return sendJson(res, { error: 'not found' }, 404);
}
