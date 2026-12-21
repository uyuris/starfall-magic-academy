// keep: (a) セーブスロット排他・ステージング昇格リカバリ・書込失敗ロールバック原子性・マイグレーション非対象ファイル保全および配布物 API キー非混入を守る
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { withSlotMutationLock } from '../src/slotMutationLock.mjs';
import {
  initializeNewPlayArea,
  isValidSlot,
  listSlotIds,
  listValidSlotIds,
  readActiveSlot,
  readSlotMeta,
  resolvePlayRoot,
  resolveSlotProjectRoot,
  resolveValidActivePlayRoot,
  setActiveSlot
} from '../src/playSession.mjs';
import {
  createSaveSlot,
  deleteSaveSlot,
  listSaveSlots,
  loadSaveSlot,
  updateSaveSlotNote
} from '../src/saveLoad.mjs';
import { loadQuoteBookmarks, saveQuoteBookmark } from '../src/quoteBookmarks.mjs';
import { withArenaWriteLock } from '../src/arena/arenaSession.mjs';
import { createStorageApi } from '../src/storage.mjs';
import { runtimePathsManifestFilename } from '../src/runtimePaths.mjs';
import { writeRuntimePathsManifest } from '../src/runtimeSlotBootstrap.mjs';
import {
  enqueuePendingFinalization,
  recoverPromotingFinalizations,
  resolveFinalizeStagingDir,
  runAtomicFinalizationWithStaging
} from '../src/routingFinalizeQueue.mjs';
import { handleSaveLoadApi } from '../src/server/saveLoadApi.mjs';
import { loadLibraryCollection, validateLibraryCollection } from '../src/libraryCollection.mjs';
import { addCraftPin, CRAFT_PINS_PATH, loadCraftPins, removeCraftPin } from '../src/craftPins.mjs';
import { sellEquipmentInstance } from '../src/equipmentSale.mjs';
import { loadEquipmentSurface } from '../src/equipment.mjs';
import { completeReforge, getCraftRecipe } from '../src/equipmentCraft.mjs';
import { MATERIAL_ELEMENTS, MATERIAL_TIERS } from '../src/dungeonMaterialCatalog.mjs';
import {
  LIBRARY_COLLECTION_SCAN_ROOT,
  PRESERVED_ENTRY_FIELDS,
  migrateLibraryCollectionV3,
  preservedFieldsDigest
} from '../src/libraryCollectionMigration.mjs';
import { ATELIER_LOCATION_NAME } from '../src/homunculusScene.mjs';
import { HOMUNCULUS_SOURCE_TYPE } from '../src/routingMetaContext.mjs';
import { repairAtelierConversationScene } from '../src/repairAtelierConversationScene.mjs';
import { removeWeekEventSaveData } from '../src/removeWeekEventSaveData.mjs';
import { createCharacterDeletionPlan, deleteFlaggedCharacters } from '../src/characterDeletion.mjs';
import {
  AUCTION_SOLD_LEDGER_STATE_KEY,
  ROUTING_AUCTION_CONSIGNMENT_STATE_KEY,
  ROUTING_AUCTION_STATE_KEY,
  buildAuctionSlot,
  drawWeeklyAuctionLots,
  loadAuctionCatalog
} from '../src/routingAuction.mjs';
import { handleLmStudioSettingsApi } from '../src/server/lmStudioSettingsApi.mjs';
import { removeStaleAuctionBidderState } from '../../scripts/remove-stale-auction-bidder-state.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROUTING = { playMode: 'routing', routingPersonaVariant: 'fallen_star' };
const NOW = '2026-07-10T00:00:00.000Z';
const MINIMAL_CHARACTER_IDS = ['lina', 'character_001', 'character_002', 'character_005'];

let sharedMinimalCharactersRoot = null;

test.before(async () => {
  sharedMinimalCharactersRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'starfall-perm-chars-'));
  for (const id of MINIMAL_CHARACTER_IDS) {
    const src = path.join(REPO_ROOT, 'content/characters', id, 'profile.json');
    const dst = path.join(sharedMinimalCharactersRoot, id, 'profile.json');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
});

test.after(async () => {
  if (sharedMinimalCharactersRoot) {
    await fs.rm(sharedMinimalCharactersRoot, { recursive: true, force: true });
    sharedMinimalCharactersRoot = null;
  }
});

async function createTempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function writeText(root, relativePath, value) {
  const fullPath = path.join(root, relativePath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, value, 'utf8');
}

async function writeJson(root, relativePath, value) {
  await writeText(root, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(root, relativePath) {
  return JSON.parse(await fs.readFile(path.join(root, relativePath), 'utf8'));
}

async function exists(targetPath) {
  return fs.access(targetPath).then(() => true).catch(() => false);
}

// Isolated split-layout root: definitions/seeds/content point read-only at the repository,
// while mutableRoot lives exclusively inside the per-test temporary directory.
async function makeIsolatedPlayRoot(t, prefix = 'starfall-perm-') {
  const root = await createTempDir(t, prefix);
  const mutableRoot = path.join(root, 'data/mutable/game_data');
  await fs.mkdir(path.join(mutableRoot, 'runtime'), { recursive: true });
  await fs.cp(path.join(REPO_ROOT, 'data/seeds/game_data/runtime_state.json'), path.join(mutableRoot, 'runtime_state.json'));
  await writeJson(root, runtimePathsManifestFilename, {
    configRoot: path.join(root, 'app/config'),
    definitionsRoot: path.join(REPO_ROOT, 'data/definitions/game_data'),
    seedsRoot: path.join(REPO_ROOT, 'data/seeds/game_data'),
    mutableRoot,
    characterContentRoot: sharedMinimalCharactersRoot,
    creatureContentRoot: path.join(REPO_ROOT, 'content/creatures'),
    canonicalAssetsRoot: path.join(REPO_ROOT, 'assets/canonical'),
    publicRoot: path.join(REPO_ROOT, 'app/public'),
    resourceRoot: root
  });
  return { root, mutableRoot };
}

async function snapshotTree(root) {
  const files = [];
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else files.push([path.relative(root, fullPath).split(path.sep).join('/'), await fs.readFile(fullPath, 'utf8')]);
    }
  }
  await walk(root);
  return files;
}

// ============================================================================
// 1. (a) セーブスロット排他ロック・並行書込直列化・有効スロット採番・対象外スロット非破壊
// ============================================================================

test('(1) withSlotMutationLock rejects invalid root and serializes FIFO with reentrancy and error release', async (t) => {
  await assert.rejects(() => withSlotMutationLock('', async () => {}), /non-empty string/);
  await assert.rejects(() => withSlotMutationLock(null, async () => {}), /non-empty string/);
  await assert.rejects(() => withSlotMutationLock(123, async () => {}), /non-empty string/);

  const rootA = await createTempDir(t, 'starfall-lock-a-');
  const rootB = await createTempDir(t, 'starfall-lock-b-');

  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const p1 = withSlotMutationLock(rootA, async () => {
    events.push('1:start');
    const nested = await withSlotMutationLock(path.join(rootA, '.'), async () => {
      events.push('1:reenter');
      return 'reentered';
    });
    assert.equal(nested, 'reentered');
    await withSlotMutationLock(rootB, async () => {
      events.push('1:other-root');
    });
    await firstGate;
    events.push('1:end');
    return 'one';
  });

  const p2 = withSlotMutationLock(rootA, async () => {
    events.push('2:throw');
    throw new Error('boom-from-2');
  });

  const p3 = withSlotMutationLock(rootA, async () => {
    events.push('3:run');
    return 'three';
  });

  assert.equal(events[0], '1:start');
  releaseFirst();

  assert.equal(await p1, 'one');
  await assert.rejects(() => p2, /boom-from-2/);
  assert.equal(await p3, 'three');
  assert.deepEqual(events, ['1:start', '1:reenter', '1:other-root', '1:end', '2:throw', '3:run']);
});

test('(1) concurrent slot initializations, mutations, orphan numbering, non-target preservation, bookmarks & arena lock', async (t) => {
  const { root } = await makeIsolatedPlayRoot(t, 'starfall-slot-concurrent-');

  // Concurrent initializeNewPlayArea serializes cleanly to slot_001..slot_004.
  const initResults = await Promise.all([
    initializeNewPlayArea({ root, ...ROUTING }),
    initializeNewPlayArea({ root, ...ROUTING }),
    initializeNewPlayArea({ root, ...ROUTING }),
    initializeNewPlayArea({ root, ...ROUTING })
  ]);
  assert.deepEqual(initResults.map((r) => r.slot.slot_id), ['slot_001', 'slot_002', 'slot_003', 'slot_004']);
  assert.deepEqual(await listValidSlotIds(root), ['slot_001', 'slot_002', 'slot_003', 'slot_004']);
  const active = await readActiveSlot(root);
  const manifest = JSON.parse(await fs.readFile(path.join(resolvePlayRoot(root), runtimePathsManifestFilename), 'utf8'));
  assert.equal(active.slot_id, 'slot_004');
  assert.equal(path.basename(path.dirname(manifest.mutableRoot)), active.slot_id);

  // Concurrent save x save (same ID): 1 succeeds, 1 fails with 409.
  const saveSettled = await Promise.allSettled([
    createSaveSlot({ root, slotId: 'slot_009', ...ROUTING }),
    createSaveSlot({ root, slotId: 'slot_009', ...ROUTING })
  ]);
  assert.equal(saveSettled.filter((r) => r.status === 'fulfilled').length, 1);
  const saveRejected = saveSettled.find((r) => r.status === 'rejected');
  assert.equal(saveRejected.reason.statusCode, 409);
  assert.equal(await isValidSlot(root, 'slot_009'), true);

  // Snapshot non-target slot_001 before mutating other slots.
  const slot001Dir = resolveSlotProjectRoot(root, 'slot_001');
  const slot001Before = await snapshotTree(slot001Dir);

  // Concurrent save x delete (different targets): no orphan dirs left behind.
  const saveDeleteSettled = await Promise.allSettled([
    createSaveSlot({ root, slotId: 'slot_010', ...ROUTING }),
    deleteSaveSlot({ root, slotId: 'slot_002' })
  ]);
  assert.equal(saveDeleteSettled[0].status, 'fulfilled');
  assert.equal(saveDeleteSettled[1].status, 'fulfilled');
  assert.deepEqual(await listSlotIds(root), await listValidSlotIds(root));
  assert.equal(await isValidSlot(root, 'slot_010'), true);
  assert.equal(await isValidSlot(root, 'slot_002'), false);

  // Concurrent delete x delete (same target): 1 succeeds, 1 fails with 400.
  const deleteSettled = await Promise.allSettled([
    deleteSaveSlot({ root, slotId: 'slot_009' }),
    deleteSaveSlot({ root, slotId: 'slot_009' })
  ]);
  assert.equal(deleteSettled.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(deleteSettled.find((r) => r.status === 'rejected').reason.statusCode, 400);

  // Concurrent note x note (same target): FIFO without corrupt meta.json.
  const [note1, note2] = await Promise.all([
    updateSaveSlotNote({ root, slotId: 'slot_003', playerNote: 'first-note' }),
    updateSaveSlotNote({ root, slotId: 'slot_003', playerNote: 'second-note' })
  ]);
  assert.equal(note1.player_note, 'first-note');
  assert.equal(note2.player_note, 'second-note');
  assert.equal((await readSlotMeta(root, 'slot_003')).player_note, 'second-note');

  // Non-target slot_001 remained untouched by delete/note mutations on other slots.
  assert.deepEqual(await snapshotTree(slot001Dir), slot001Before);

  // Concurrent quote bookmark saves to one slot retain all bookmarks.
  await Promise.all([0, 1, 2, 3, 4].map((turn) => saveQuoteBookmark({
    root: slot001Dir,
    entry: {
      character_id: 'character_001',
      character_name: '星見の子',
      text: `流れ星の記憶 ${turn}`,
      location_name: '天文塔',
      week: 3,
      conversation_id: 'conv_quote_001',
      turn_index: turn
    }
  })));
  const storedBookmarks = await loadQuoteBookmarks({ root: slot001Dir });
  assert.deepEqual(storedBookmarks.map((b) => b.turn_index).sort(), [0, 1, 2, 3, 4]);

  // Orphan directories do not skew next generated slot ID.
  const { root: orphanRoot, mutableRoot: orphanMutable } = await makeIsolatedPlayRoot(t, 'starfall-orphan-');
  for (let n = 1; n <= 10; n += 1) {
    await fs.mkdir(path.join(orphanMutable, 'play/slots', `slot_${String(n).padStart(3, '0')}`), { recursive: true });
  }
  await initializeNewPlayArea({ root: orphanRoot, slotId: 'slot_011', ...ROUTING });
  await initializeNewPlayArea({ root: orphanRoot, slotId: 'slot_012', ...ROUTING });
  const nextInit = await initializeNewPlayArea({ root: orphanRoot, ...ROUTING });
  assert.equal(nextInit.slot.slot_id, 'slot_013');

  // withArenaWriteLock serializes concurrent RMW so updates are never lost.
  const lockDir = await createTempDir(t, 'starfall-arena-lock-');
  const counterFile = path.join(lockDir, 'counter.json');
  const rmw = (locked) => {
    const step = async () => {
      const current = JSON.parse(await fs.readFile(counterFile, 'utf8')).n;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await fs.writeFile(counterFile, JSON.stringify({ n: current + 1 }));
    };
    return locked ? withArenaWriteLock(lockDir, step) : step();
  };
  await fs.writeFile(counterFile, JSON.stringify({ n: 0 }));
  await Promise.all([rmw(true), rmw(true)]);
  assert.equal(JSON.parse(await fs.readFile(counterFile, 'utf8')).n, 2);
});

// ============================================================================
// 2. (a) ステージング原子昇格・中断昇格リカバリ・失敗後処理ジョブ非消失・
//        スロットロード時復旧連携・起動時 active_slot.json 非書き換え・スロット複製／復元
// ============================================================================

async function minimalStagingFixture(t) {
  const root = await createTempDir(t, 'starfall-staging-');
  const playRoot = path.join(root, 'play');
  const slotRoot = path.join(playRoot, 'slots', 'slot_001');
  const slotGameData = path.join(slotRoot, 'game_data');
  await fs.mkdir(slotGameData, { recursive: true });
  await writeJson(slotGameData, 'runtime_state.json', {
    version: 1,
    current_screen: 'academy-map',
    current_location_id: 'herbology_garden'
  });
  await writeRuntimePathsManifest({ root: slotRoot, sourceRoot: root, mutableRoot: slotGameData });
  await writeRuntimePathsManifest({ root: playRoot, sourceRoot: root, mutableRoot: slotGameData });
  await writeJson(playRoot, 'active_slot.json', { slot_id: 'slot_001' });
  return { root, playRoot, slotRoot, slotGameData };
}

async function stageRecoverablePromotion({ playRoot, slotGameData, conversationId, statePatch = {} }) {
  const stagingDir = resolveFinalizeStagingDir(playRoot, 'slot_001', conversationId);
  await fs.mkdir(path.join(stagingDir, 'workspace'), { recursive: true });
  await fs.cp(slotGameData, path.join(stagingDir, 'workspace/game_data'), { recursive: true });
  const stagedState = await readJson(path.join(stagingDir, 'workspace'), 'game_data/runtime_state.json');
  await writeJson(path.join(stagingDir, 'workspace'), 'game_data/runtime_state.json', { ...stagedState, ...statePatch });
  await fs.writeFile(path.join(stagingDir, 'promoting'), '1', 'utf8');
  return stagingDir;
}

test('(2) staging atomic promotion, crash recovery with deletion mirror, failed job retention, and load-entry recovery', async (t) => {
  const { playRoot, slotGameData } = await minimalStagingFixture(t);

  // Atomic promotion mirrors staged deletions.
  const liveAtomicStale = path.join(slotGameData, 'characters/lina/memory/stale_atomic_delete.json');
  await writeJson(slotGameData, 'characters/lina/memory/stale_atomic_delete.json', { id: 'stale_atomic_delete' });
  await runAtomicFinalizationWithStaging({
    root: playRoot,
    conversationId: 'conv_atomic_delete_001',
    finalizer: async ({ root: stagingRoot }) => {
      await fs.rm(path.join(stagingRoot, 'game_data/characters/lina/memory/stale_atomic_delete.json'), { force: true });
      return { state: await readJson(stagingRoot, 'game_data/runtime_state.json') };
    }
  });
  assert.equal(await exists(liveAtomicStale), false);

  // Crash recovery mirrors staged deletions and updates runtime_state.
  const liveRecoveryStale = path.join(slotGameData, 'characters/lina/memory/stale_recovery_delete.json');
  await writeJson(slotGameData, 'characters/lina/memory/stale_recovery_delete.json', { id: 'stale_recovery_delete' });
  const stagingDir = await stageRecoverablePromotion({
    playRoot,
    slotGameData,
    conversationId: 'conv_recovery_delete_001',
    statePatch: { current_location_id: 'delete_recovered_location' }
  });
  await fs.rm(path.join(stagingDir, 'workspace/game_data/characters/lina/memory/stale_recovery_delete.json'), { force: true });
  assert.deepEqual(await recoverPromotingFinalizations({ root: playRoot }), ['conv_recovery_delete_001']);
  assert.equal(await exists(liveRecoveryStale), false);
  assert.equal((await createStorageApi({ root: playRoot }).readJson('game_data/runtime_state.json')).current_location_id, 'delete_recovered_location');

  // Enqueueing a new finalization job retains an earlier failed job.
  const storage = createStorageApi({ root: playRoot });
  const state = await storage.readJson('game_data/runtime_state.json');
  const failedJob = {
    conversation_id: 'conv_failed_lina_001',
    character_id: 'lina',
    enqueued_at: '2026-05-05T06:00:00.000+09:00',
    status: 'failed',
    attempts: 1,
    error: { message: 'finalize failed' }
  };
  await storage.writeJson('game_data/runtime_state.json', { ...state, pending_finalizations: [failedJob] });
  const afterEnqueue = await enqueuePendingFinalization({
    root: playRoot,
    job: {
      conversation_id: 'conv_failed_yuki_002',
      character_id: 'character_002',
      enqueued_at: '2026-05-05T06:03:00.000+09:00'
    }
  });
  assert.deepEqual(afterEnqueue.pending_finalizations[0], failedJob);
  assert.deepEqual(afterEnqueue.pending_finalizations.map((j) => j.conversation_id), ['conv_failed_lina_001', 'conv_failed_yuki_002']);

  // handleSaveLoadApi (POST /api/slots/load) recovers staged promotion before loading the slot (in-process).
  const { root } = await makeIsolatedPlayRoot(t, 'starfall-load-recover-');
  const initialized = await initializeNewPlayArea({ root, slotId: 'slot_001', ...ROUTING });
  const slotPlayRoot = resolvePlayRoot(root);
  const loadStagingDir = await stageRecoverablePromotion({
    playRoot: slotPlayRoot,
    slotGameData: path.join(initialized.root, 'game_data'),
    conversationId: 'conv_load_recover_001',
    statePatch: { current_location_id: 'load_recovered_location' }
  });
  let apiPayload = null;
  let apiStatus = 200;
  const handled = await handleSaveLoadApi({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/slots/load'),
    context: { root, activeRoot: slotPlayRoot, playModeSettingsPath: path.join(root, 'app/config/play-mode.json') },
    sendJson: (_res, payload, status = 200) => { apiPayload = payload; apiStatus = status; },
    readBody: async () => ({ slot_id: 'slot_001' }),
    recoverRoutingFinalizations: ({ slotId }) => recoverPromotingFinalizations({ root, slotId })
  });
  assert.equal(handled, true);
  assert.equal(apiStatus, 200);
  assert.equal(apiPayload.state.current_location_id, 'load_recovered_location');
  assert.equal(await exists(loadStagingDir), false);
});

test('(2) startup active-slot restore preserves active_slot.json bytes; slot save/clone/load preserves progression, library collection and craft pins', async (t) => {
  const { root, mutableRoot } = await makeIsolatedPlayRoot(t, 'starfall-slot-restore-');

  // Seed canonical mutable surfaces before creating slot_001.
  await writeJson(mutableRoot, 'gathering_stock.json', {
    version: 1,
    stocks: { sanrin_trailhead_silverleaf_patch: 1, sanrin_conifer_forest_resin_cluster: 3 }
  });
  await writeJson(mutableRoot, 'mp_reserve.json', { version: 1, reserves: { character_007: 45 } });
  await writeJson(mutableRoot, 'craft_pins.json', { version: 1, pins: [{ kind: 'alchemy', recipe_id: 'alchemy_healing_elixir' }] });

  const saved = await createSaveSlot({ root, slotId: 'slot_001', playMode: 'loop', label: '薬草園の異常前', now: NOW });
  assert.equal(saved.slot_id, 'slot_001');
  assert.equal(saved.snapshot.logs_embedded, false);

  // Mutate parent canonical state and confirm loadSaveSlot restores slot_001 cleanly.
  const parentState = await readJson(mutableRoot, 'runtime_state.json');
  await writeJson(mutableRoot, 'runtime_state.json', { ...parentState, current_location_id: 'parent_should_not_be_read' });
  await writeJson(mutableRoot, 'gathering_stock.json', { version: 1, stocks: { sanrin_trailhead_silverleaf_patch: 0 } });

  const restored = await loadSaveSlot({ root, slotId: 'slot_001' });
  assert.notEqual(restored.runtime_state.current_location_id, 'parent_should_not_be_read');
  assert.equal((await readJson(resolveSlotProjectRoot(root, 'slot_001'), 'game_data/gathering_stock.json')).stocks.sanrin_trailhead_silverleaf_patch, 1);
  assert.deepEqual(await readJson(resolveSlotProjectRoot(root, 'slot_001'), 'game_data/mp_reserve.json'), { version: 1, reserves: { character_007: 45 } });
  assert.deepEqual((await listSaveSlots({ root })).slots.map((s) => s.slot_id), ['slot_001']);

  // Direct resolveValidActivePlayRoot must restore the active slot without rewriting active_slot.json bytes.
  const activeSlotPath = path.join(mutableRoot, 'play/active_slot.json');
  const activeBytesBefore = await fs.readFile(activeSlotPath, 'utf8');
  const slot001Root = resolveSlotProjectRoot(root, 'slot_001');
  const slotState = await readJson(slot001Root, 'game_data/runtime_state.json');
  await writeJson(slot001Root, 'game_data/runtime_state.json', { ...slotState, current_location_id: 'slot_state_location' });

  const resolvedPlayRoot = await resolveValidActivePlayRoot(root);
  assert.equal(await fs.readFile(activeSlotPath, 'utf8'), activeBytesBefore);
  assert.equal((await createStorageApi({ root: resolvedPlayRoot }).readJson('game_data/runtime_state.json')).current_location_id, 'slot_state_location');

  // Slot clone & load keep library_collection and craft_pins independently per slot.
  await setActiveSlot(root, 'slot_001');
  const markedBook = {
    entry_id: 'lib_read_0001',
    book_id: 'core_starfall_principle',
    title: '星降りの理',
    category: '世界の理',
    layer: 'core',
    text: '収蔵された正確な一節。',
    read_week: 11,
    favorite: true,
    style_id: null
  };
  await writeJson(slot001Root, 'game_data/library_collection.json', { version: 3, entries: [markedBook] });
  await addCraftPin({ root: slot001Root, kind: 'workshop', recipeId: 'craft_amulet_light_t3' });

  await createSaveSlot({ root, slotId: 'slot_002', ...ROUTING, now: NOW });
  await removeCraftPin({ root: slot001Root, kind: 'alchemy', recipeId: 'alchemy_healing_elixir' });

  await loadSaveSlot({ root, slotId: 'slot_002' });
  const slot002Root = resolveSlotProjectRoot(root, 'slot_002');
  assert.deepEqual((await loadLibraryCollection({ root: slot002Root })).entries, [markedBook]);
  assert.deepEqual((await loadCraftPins({ root: slot002Root })).pins, [
    { kind: 'alchemy', recipe_id: 'alchemy_healing_elixir' },
    { kind: 'workshop', recipe_id: 'craft_amulet_light_t3' }
  ]);
  await loadSaveSlot({ root, slotId: 'slot_001' });
  assert.deepEqual((await loadCraftPins({ root: slot001Root })).pins, [{ kind: 'workshop', recipe_id: 'craft_amulet_light_t3' }]);
});

// ============================================================================
// 3. (a) 複数永続ファイルを跨ぐ更新（装備売却・工房打ち直し）の途中書込失敗ロールバック原子性
// ============================================================================

test('(3) equipment sale and workshop reforge roll back atomically on mid-transaction write failure', async (t) => {
  const { root } = await makeIsolatedPlayRoot(t, 'starfall-atomic-equip-');
  const initialized = await initializeNewPlayArea({ root, slotId: 'slot_001', ...ROUTING });
  const slotRoot = initialized.root;

  const swordRecipe = getCraftRecipe('craft_weapon_sword_fire_t1');
  const sword = {
    instance_id: 'equip_hero_sword',
    kind: 'weapon',
    weapon_type: 'sword',
    element: 'fire',
    tier: 1,
    quality: 'fine',
    name: '紅蓮の剣',
    flavor: '柄に熾火の紋がめぐる。',
    base_effects: { ...swordRecipe.base_effects },
    bonus_effects: { attack: 2 }
  };
  const amulet = {
    instance_id: 'equip_amulet_1',
    kind: 'amulet',
    element: 'water',
    tier: 1,
    quality: 'common',
    name: '雫の護符',
    flavor: '触れると涼やかに湿る。',
    base_effects: { defense: 4, max_hp: 2 },
    bonus_effects: { defense: 1 }
  };

  const allMaterials = [];
  for (const element of MATERIAL_ELEMENTS) {
    for (const tier of MATERIAL_TIERS) allMaterials.push({ item_id: `material_${element}_t${tier}`, quantity: 50 });
  }
  await writeJson(slotRoot, 'game_data/player_equipment.json', { version: 1, instances: [sword, amulet] });
  await writeJson(slotRoot, 'game_data/player_inventory.json', { money: 100000, items: allMaterials });

  const readSurfacePair = async () => ({
    equipment: await fs.readFile(path.join(slotRoot, 'game_data/player_equipment.json'), 'utf8'),
    inventory: await fs.readFile(path.join(slotRoot, 'game_data/player_inventory.json'), 'utf8')
  });
  const beforeSale = await readSurfacePair();

  // Case A: sellEquipmentInstance fails on equipment surface write -> neither wallet nor equipment changes.
  const realApi = createStorageApi({ root: slotRoot });
  const failingEquipApi = {
    ...realApi,
    writeJson: async (relativePath, value) => {
      if (relativePath === 'game_data/player_equipment.json') throw new Error('injected surface write failure');
      return realApi.writeJson(relativePath, value);
    }
  };
  await assert.rejects(
    sellEquipmentInstance({ storage: failingEquipApi, instance_id: 'equip_hero_sword' }),
    /injected surface write failure/
  );
  assert.deepEqual(await readSurfacePair(), beforeSale);

  // Case B: sellEquipmentInstance fails on inventory write -> rollback restores removed equipment.
  const realRename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(to) === 'player_inventory.json') throw new Error('simulated sale inventory failure');
    return realRename(from, to);
  });
  await assert.rejects(
    sellEquipmentInstance({ root: slotRoot, instance_id: 'equip_hero_sword' }),
    /simulated sale inventory failure/
  );
  t.mock.restoreAll();
  assert.deepEqual(await readSurfacePair(), beforeSale);
  assert.deepEqual((await loadEquipmentSurface({ root: slotRoot })).instances.map((i) => i.instance_id), ['equip_hero_sword', 'equip_amulet_1']);

  // Case C: completeReforge fails on inventory write -> rollback restores original equipment and inventory.
  const state = await readJson(slotRoot, 'game_data/runtime_state.json');
  await writeJson(slotRoot, 'game_data/runtime_state.json', {
    ...state,
    elapsed_weeks: 6,
    equipment_slots: { weapon: sword.instance_id }
  });
  const beforeReforge = await readSurfacePair();
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(to) === 'player_inventory.json') throw new Error('simulated reforge inventory failure');
    return realRename(from, to);
  });
  await assert.rejects(
    completeReforge({ root: slotRoot, instance_id: sword.instance_id }),
    /simulated reforge inventory failure/
  );
  t.mock.restoreAll();
  assert.deepEqual(await readSurfacePair(), beforeReforge);
});

// ============================================================================
// 4. (a) データ形式マイグレーション（収蔵 v2→v3）の全項目保全・冪等性、
//        およびセーブ修復・掃除スクリプト群の dry-run 無書込・非対象データ非改変
// ============================================================================

test('(4) libraryCollection v2->v3 migration preserves all 8 fields, sets style_id null, and is idempotent on re-apply', async (t) => {
  const root = await createTempDir(t, 'starfall-lib-migrate-');
  const makeEntry = (i) => ({
    entry_id: `libentry_2026_${i}`,
    book_id: i % 3 === 0 ? null : `core_book_${i}`,
    title: `蔵書${i}`,
    category: i % 3 === 0 ? '生成写本' : '世界の理',
    layer: i % 3 === 0 ? 'generated' : 'core',
    text: `第${i}の一節。`,
    read_week: i,
    favorite: i % 2 === 0
  });
  const slots = {
    slot_001: { version: 2, entries: [1, 2, 3, 4].map(makeEntry) },
    slot_002: { version: 2, entries: [1, 2].map(makeEntry) }
  };
  const paths = new Map();
  for (const [slotId, surface] of Object.entries(slots)) {
    const fullPath = path.join(root, LIBRARY_COLLECTION_SCAN_ROOT, 'game_data/play/slots', slotId, 'game_data/library_collection.json');
    await writeJson(root, path.relative(root, fullPath), surface);
    paths.set(slotId, fullPath);
  }
  const shaAll = async () => {
    const out = {};
    for (const [slotId, fullPath] of paths) {
      out[slotId] = createHash('sha256').update(await fs.readFile(fullPath, 'utf8'), 'utf8').digest('hex');
    }
    return out;
  };

  // check (dry-run) writes nothing.
  const beforeCheck = await shaAll();
  const checked = await migrateLibraryCollectionV3({ root, mode: 'check' });
  assert.equal(checked.written_count, 0);
  assert.equal(checked.changed_count, 2);
  assert.deepEqual(await shaAll(), beforeCheck);

  // apply converts v2 -> v3 preserving all 8 fields + style_id: null.
  const applied = await migrateLibraryCollectionV3({ root, mode: 'apply' });
  assert.equal(applied.file_count, 2);
  assert.equal(applied.changed_count, 2);
  assert.equal(applied.written_count, 2);
  assert.deepEqual(PRESERVED_ENTRY_FIELDS, ['entry_id', 'book_id', 'title', 'category', 'layer', 'text', 'read_week', 'favorite']);
  for (const [slotId, surface] of Object.entries(slots)) {
    const migrated = JSON.parse(await fs.readFile(paths.get(slotId), 'utf8'));
    assert.equal(migrated.version, 3);
    assert.equal(preservedFieldsDigest(migrated.entries), preservedFieldsDigest(surface.entries));
    for (const [idx, entry] of migrated.entries.entries()) {
      for (const field of PRESERVED_ENTRY_FIELDS) assert.deepEqual(entry[field], surface.entries[idx][field]);
      assert.equal(entry.style_id, null);
    }
    assert.doesNotThrow(() => validateLibraryCollection(migrated));
  }

  // Second apply is a no-op (idempotent).
  const afterFirst = await shaAll();
  const second = await migrateLibraryCollectionV3({ root, mode: 'apply' });
  assert.equal(second.changed_count, 0);
  assert.equal(second.written_count, 0);
  assert.deepEqual(await shaAll(), afterFirst);
});

test('(4) save repair and cleanup scripts: dry-run writes nothing, apply preserves non-target data', async (t) => {
  // 4a: repairAtelierConversationScene
  {
    const { root } = await makeIsolatedPlayRoot(t, 'starfall-repair-atelier-');
    const initialized = await initializeNewPlayArea({ root, slotId: 'slot_001', ...ROUTING });
    const slotRoot = initialized.root;

    const convId = 'conv_atelier_broken_001';
    const convPath = `game_data/logs/conversations/${convId}.json`;
    const originalMessages = [{ role: 'assistant', content: '……おかえりなさい。' }];
    await writeJson(slotRoot, convPath, {
      id: convId,
      character_id: 'homunculus_001',
      source_type: HOMUNCULUS_SOURCE_TYPE,
      location_id: 'herbology_garden',
      time_slot: 'after_school',
      messages: originalMessages
    });
    const state = await readJson(slotRoot, 'game_data/runtime_state.json');
    await writeJson(slotRoot, 'game_data/runtime_state.json', {
      ...state,
      pending_finalizations: [{
        conversation_id: convId,
        character_id: 'homunculus_001',
        enqueued_at: NOW,
        status: 'failed',
        attempts: 1,
        failed_at: NOW,
        error: { message: 'homunculus conversation record must carry a non-empty location_name for finalization' }
      }]
    });

    const beforeDry = await snapshotTree(slotRoot);
    const plan = await repairAtelierConversationScene({ root, slotId: 'slot_001', apply: false });
    assert.deepEqual(plan.conversation_repairs.map((r) => r.conversation_id), [convId]);
    assert.equal(plan.finalization_repairs.length, 1);
    assert.deepEqual(await snapshotTree(slotRoot), beforeDry);

    await repairAtelierConversationScene({ root, slotId: 'slot_001', apply: true });
    const repaired = await readJson(slotRoot, convPath);
    assert.equal(repaired.location_name, ATELIER_LOCATION_NAME);
    assert.deepEqual(repaired.messages, originalMessages);
    const repairedState = await readJson(slotRoot, 'game_data/runtime_state.json');
    assert.deepEqual(repairedState.pending_finalizations.map((j) => [j.conversation_id, j.status]), [[convId, 'pending']]);

    // Already clean -> second apply rewrites nothing.
    const afterRepair = await snapshotTree(slotRoot);
    const cleanResult = await repairAtelierConversationScene({ root, slotId: 'slot_001', apply: true });
    assert.deepEqual(cleanResult.conversation_repairs, []);
    assert.deepEqual(cleanResult.finalization_repairs, []);
    assert.deepEqual(await snapshotTree(slotRoot), afterRepair);
  }

  // 4b: removeWeekEventSaveData
  {
    const { root } = await makeIsolatedPlayRoot(t, 'starfall-remove-week-event-');
    const initialized = await initializeNewPlayArea({ root, slotId: 'slot_001', ...ROUTING });
    const slotRoot = initialized.root;
    await writeJson(slotRoot, 'game_data/runtime_state.json', {
      elapsed_weeks: 9,
      current_screen: 'academy-week-event',
      current_buddy_character_id: null,
      routing_active_week_event: { conversation_id: 'conv_hub_001', event_id: 'exam_basic_practical' },
      last_routing_content_result: { kind: 'week_event', destination_id: 'week_event', week: 9, recorded_at: NOW, trigger: 'week_event_completed', detail: { event_id: 'exam_basic_practical' } }
    });
    await writeJson(slotRoot, 'game_data/characters/character_005/memory/mem_week_event_0030_starfall_festival.json', { id: 'mem_week_event_0030_starfall_festival', character_id: 'character_005', type: 'week_event' });
    await writeJson(slotRoot, 'game_data/characters/character_005/memory/mem_conv_normal_001.json', { id: 'mem_conv_normal_001', character_id: 'character_005', type: 'conversation' });
    await writeJson(slotRoot, 'game_data/logs/affinity_updates/week_event_0030_starfall_festival.json', { conversation_id: 'week_event_0030_starfall_festival' });
    await writeJson(slotRoot, 'game_data/characters/character_005/affinity.json', { character_id: 'character_005', affinity: 35, applied_affinity_conversation_ids: ['conv_other_001', 'week_event_0030_starfall_festival'] });
    await writeJson(slotRoot, 'game_data/player_inventory.json', { money: 1000, items: [], applied_money_delta_conversation_ids: ['conv_shop_001', 'week_event_0010_exam_basic_practical'] });

    const beforeDry = await snapshotTree(slotRoot);
    const plan = await removeWeekEventSaveData({ root, slotId: 'slot_001', apply: false });
    assert.equal(plan.applied, false);
    assert.equal(plan.runtime_state_changes.removed_marker, true);
    assert.deepEqual(await snapshotTree(slotRoot), beforeDry);

    const applied = await removeWeekEventSaveData({ root, slotId: 'slot_001', apply: true });
    assert.equal(applied.applied, true);
    const nextState = await readJson(slotRoot, 'game_data/runtime_state.json');
    assert.equal(nextState.current_screen, 'routing-hub');
    assert.equal(nextState.elapsed_weeks, 9);
    assert.equal(Object.hasOwn(nextState, 'routing_active_week_event'), false);
    assert.deepEqual(await fs.readdir(path.join(slotRoot, 'game_data/characters/character_005/memory')), ['mem_conv_normal_001.json']);
    assert.deepEqual((await readJson(slotRoot, 'game_data/player_inventory.json')).applied_money_delta_conversation_ids, ['conv_shop_001']);
    assert.equal((await readJson(slotRoot, 'game_data/player_inventory.json')).money, 1000);
  }

  // 4c: createCharacterDeletionPlan & deleteFlaggedCharacters
  {
    const root = await createTempDir(t, 'starfall-char-delete-');
    const count = 6;
    const pad = (i) => String(i).padStart(3, '0');
    await writeText(root, 'app/src/characterCatalog.mjs', `const characterCount = ${count};\nexport { characterCount };\n`);
    await writeJson(root, 'content/characters/delete-flags.json', { flagged: ['character_003'] });
    await writeJson(root, 'content/characters/manifest.json', [
      ...Array.from({ length: count }, (_, i) => ({ character_id: `character_${pad(i + 1)}`, copied_files: ['profile.json'] })),
      { character_id: 'lina', copied_files: ['profile.json'] }
    ]);
    await writeJson(root, 'data/seeds/game_data/runtime_state.json', { version: 1, active_character_ids: [], characters: {} });
    for (let i = 1; i <= count; i += 1) {
      const id = `character_${pad(i)}`;
      const vis = `visual_set_${pad(i)}`;
      await writeJson(root, `content/characters/${id}/profile.json`, {
        character_id: id,
        display_name: `Character ${pad(i)}`,
        visual_set_id: vis,
        source_image: `character_visual_sets/${vis}/face_emotions/neutral.jpg`,
        asset_state: { character_id: id, visual_set_id: vis }
      });
      await writeJson(root, `assets/canonical/character_visual_sets/${vis}/manifest.json`, {
        visual_set_id: vis,
        source_sheet: { path: `../../source_images/${vis}_emotion16_source_sheet.jpg`, width: 2000, height: 2000 }
      });
      await writeText(root, `assets/canonical/source_images/${vis}_emotion16_source_sheet.jpg`, `sheet-${pad(i)}\n`);
    }
    const creatureBefore = { creature_id: 'creature_001', character_id: 'character_006', note: 'untouched' };
    await writeJson(root, 'content/creatures/creature_001/profile.json', creatureBefore);
    await writeJson(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_001/flags.json', { character_id: 'character_001', flags: { keep: true } });
    await writeJson(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_006/skills.json', { character_id: 'character_006', skills: [{ owner: 'character_006' }] });

    const beforeDry = await snapshotTree(root);
    const plan = await createCharacterDeletionPlan({ root });
    assert.ok(plan.affected_files.includes('data/mutable/game_data/play/slots/slot_001/game_data/characters/character_006'));
    assert.deepEqual(await snapshotTree(root), beforeDry);

    await deleteFlaggedCharacters({ root, apply: true });
    assert.deepEqual(await readJson(root, 'content/creatures/creature_001/profile.json'), creatureBefore);
    assert.deepEqual(await readJson(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_001/flags.json'), { character_id: 'character_001', flags: { keep: true } });
    assert.deepEqual(await readJson(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_003/skills.json'), { character_id: 'character_003', skills: [{ owner: 'character_003' }] });
    assert.equal(await exists(path.join(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_006')), false);
  }

  // 4d: removeStaleAuctionBidderState (in-process via exported function)
  {
    const { root } = await makeIsolatedPlayRoot(t, 'starfall-auction-clean-');
    const initialized = await initializeNewPlayArea({ root, slotId: 'slot_001', ...ROUTING });
    const slotRoot = initialized.root;
    const catalog = await loadAuctionCatalog({ root: REPO_ROOT });
    const roster = Array.from({ length: 8 }, (_, i) => ({ character_id: `character_${String(i + 1).padStart(3, '0')}`, display_name: `キャラ${i + 1}` }));
    const healthySlot = buildAuctionSlot(drawWeeklyAuctionLots({ week: 2, roster, soldLedger: [], previousLotItemIds: [], catalog, atelierUnlocked: true }));
    const staleSlot = { ...healthySlot, bidders: healthySlot.bidders.slice(0, 2) };
    const state = await readJson(slotRoot, 'game_data/runtime_state.json');
    await writeJson(slotRoot, 'game_data/runtime_state.json', {
      ...state,
      [ROUTING_AUCTION_STATE_KEY]: staleSlot,
      [ROUTING_AUCTION_CONSIGNMENT_STATE_KEY]: { week: 2, status: 'listed', npc_budgets: { character_001: 100, character_002: 200 } },
      [AUCTION_SOLD_LEDGER_STATE_KEY]: ['auction_being_03']
    });

    const beforeDry = await snapshotTree(slotRoot);
    const dryResult = await removeStaleAuctionBidderState({ root, slotId: 'slot_001', apply: false });
    assert.equal(dryResult.applied, false);
    assert.deepEqual(dryResult.slots, [{ slot_id: 'slot_001', removed_keys: [ROUTING_AUCTION_STATE_KEY, ROUTING_AUCTION_CONSIGNMENT_STATE_KEY] }]);
    assert.deepEqual(await snapshotTree(slotRoot), beforeDry);

    const applied = await removeStaleAuctionBidderState({ root, slotId: 'slot_001', apply: true });
    assert.equal(applied.applied, true);
    const cleaned = await readJson(slotRoot, 'game_data/runtime_state.json');
    assert.equal(Object.hasOwn(cleaned, ROUTING_AUCTION_STATE_KEY), false);
    assert.equal(Object.hasOwn(cleaned, ROUTING_AUCTION_CONSIGNMENT_STATE_KEY), false);
    assert.deepEqual(cleaned[AUCTION_SOLD_LEDGER_STATE_KEY], ['auction_being_03']);

    // Idempotent second run changes nothing.
    const second = await removeStaleAuctionBidderState({ root, slotId: 'slot_001', apply: true });
    assert.deepEqual(second.slots, [{ slot_id: 'slot_001', removed_keys: [] }]);
  }
});

// ============================================================================
// 5. (b) 配布パッケージ設定の app/config/*.key 除外と設定保存時の API キー非混入
// ============================================================================

test('(5) package.json build.files excludes app/config/*.key and saving a Gemini key never writes it into lmstudio.json', async (t) => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const files = pkg.build?.files ?? [];
  const appGlobIndex = files.indexOf('app/**/*');
  const keyExcludeIndex = files.indexOf('!app/config/*.key');
  assert.notEqual(appGlobIndex, -1, 'build.files must contain app/**/*');
  assert.notEqual(keyExcludeIndex, -1, 'build.files must contain !app/config/*.key');
  assert.equal(keyExcludeIndex > appGlobIndex, true, '!app/config/*.key must appear after app/**/*');

  const dir = await createTempDir(t, 'starfall-gemini-secret-');
  const lmStudioConfigPath = path.join(dir, 'lmstudio.json');
  const geminiApiKeyPath = path.join(dir, 'gemini.key');
  const testSecret = 'AIzaSyTestSecretKey_DoNotLeak_9876543210';

  let statusCode = 200;
  let responsePayload = null;
  const handled = await handleLmStudioSettingsApi({
    req: { method: 'PATCH' },
    res: {},
    url: new URL('http://127.0.0.1/api/settings/lmstudio'),
    context: { root: dir, lmStudioConfig: null, lmStudioConfigPath, geminiApiKeyPath },
    sendJson: (_res, payload, status = 200) => { responsePayload = payload; statusCode = status; },
    readBody: async () => ({ provider: 'gemini', gemini_model: 'gemini-3.8-flash', gemini_api_key: testSecret })
  });

  assert.equal(handled, true);
  assert.equal(statusCode, 200);
  assert.equal(responsePayload.has_gemini_key, true);
  const savedConfigRaw = await fs.readFile(lmStudioConfigPath, 'utf8');
  assert.equal(savedConfigRaw.includes(testSecret), false);
  assert.equal(savedConfigRaw.includes('gemini_api_key'), false);
  assert.equal(await exists(geminiApiKeyPath), true);
});
