// keep: (a) セーブスロット排他・後処理の適用の全部か無かと中断した適用の復元・書込失敗ロールバック原子性・設定の並行更新の非消失・壊れた接続設定の保存による復旧・接続の設定の保存の失敗時の不変・マイグレーション非対象ファイル保全・アプリを移した後の卒業済みセーブの『星の歩み』の不変・編集とデバッグの書き込みと開いているセーブの削除の直列化・要求の間違いの 400 と内部の異常の 500 の区別・セーブの読み取りと削除や切り替えの重なりおよび (b) 配布物 API キー非混入を守る
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, promises as fs, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { withSlotMutationLock } from '../src/slotMutationLock.mjs';
import {
  createSlotStorageApi,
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
  drainAllPendingFinalizations,
  enqueuePendingFinalization,
  resolveSlotFinalizeStagingRoot,
  restoreInterruptedCommits
} from '../src/routingFinalizeQueue.mjs';
import { ensureElectronRuntimeWorkspace } from '../src/electron/runtimeWorkspace.mjs';
import { buildStarJourneySummary, loadStarJourneyConcertPiece } from '../src/starJourneySummary.mjs';
import { captureSave } from '../src/server/conversationTurnExclusion.mjs';
import { handleSaveLoadApi } from '../src/server/saveLoadApi.mjs';
import { handleAuthoringApi } from '../src/server/authoringApi.mjs';
import { handleFlagDebugApi } from '../src/server/flagDebugApi.mjs';
import { handleInteractionContinuityApi } from '../src/server/interactionContinuityApi.mjs';
import { handlePlaySessionFieldApi } from '../src/server/playSessionFieldApi.mjs';
import { handleProgressionEconomyApi } from '../src/server/progressionEconomyApi.mjs';
import { serveStatic } from '../src/server/staticServing.mjs';
import { parseRequestUrl, readBody } from '../src/server/httpHelpers.mjs';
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
import { handleAudioSettingsApi } from '../src/server/audioSettingsApi.mjs';
import { handleConversationPopupSettingsApi } from '../src/server/conversationPopupSettingsApi.mjs';
import { shutdownServer, startServer } from '../src/server.mjs';
import { loadStartupLmStudioConfig } from '../src/llm/lmStudioClient.mjs';
import { ensureLmStudioConversationConfig, handleLmStudioSettingsApi } from '../src/server/lmStudioSettingsApi.mjs';
import { removeStaleAuctionBidderState } from '../../scripts/remove-stale-auction-bidder-state.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROUTING = { routingPersonaVariant: 'fallen_star' };
const NOW = '2026-07-10T00:00:00.000Z';
const MINIMAL_CHARACTER_IDS = ['lina', 'character_001', 'character_002', 'character_005'];

let sharedMinimalCharactersRoot = null;
// The slot of a new game, made once by the app. A test that only needs a save to work on takes a copy (installSlot).
let baselineSlotRoot = null;
let startingSharedServer = null;
const sharedDirs = [];

async function createSharedDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  sharedDirs.push(dir);
  return dir;
}

test.before(async () => {
  sharedMinimalCharactersRoot = await createSharedDir('starfall-perm-chars-');
  for (const id of MINIMAL_CHARACTER_IDS) {
    const src = path.join(REPO_ROOT, 'content/characters', id, 'profile.json');
    const dst = path.join(sharedMinimalCharactersRoot, id, 'profile.json');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
  const baselineRoot = await createSharedDir('starfall-perm-baseline-');
  await writePlayRootLayout(baselineRoot);
  await initializeNewPlayArea({ root: baselineRoot, slotId: 'slot_001', ...ROUTING, now: NOW });
  baselineSlotRoot = resolveSlotProjectRoot(baselineRoot, 'slot_001');
});

test.after(async () => {
  if (startingSharedServer) await (await startingSharedServer).stop();
  for (const dir of sharedDirs) rmSync(dir, { recursive: true, force: true });
});

async function createTempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

// Split-layout root: definitions/seeds/content point read-only at the repository, while mutableRoot lives exclusively
// inside the given temporary directory.
async function writePlayRootLayout(root) {
  const mutableRoot = path.join(root, 'data/mutable/game_data');
  await fs.mkdir(path.join(mutableRoot, 'runtime'), { recursive: true });
  await fs.copyFile(path.join(REPO_ROOT, 'data/seeds/game_data/runtime_state.json'), path.join(mutableRoot, 'runtime_state.json'));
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
  return mutableRoot;
}

async function makeIsolatedPlayRoot(t, prefix = 'starfall-perm-') {
  const root = await createTempDir(t, prefix);
  return { root, mutableRoot: await writePlayRootLayout(root) };
}

// Gives `root` a slot of its own, a copy of the slot at `from`, opens it and returns the play root.
async function installSlot({ root, slotId, from = baselineSlotRoot }) {
  const slotRoot = resolveSlotProjectRoot(root, slotId);
  cpSync(from, slotRoot, { recursive: true });
  await writeJson(slotRoot, 'meta.json', { ...await readJson(slotRoot, 'meta.json'), slot_id: slotId, label: slotId.replaceAll('_', ' ') });
  await setActiveSlot(root, slotId);
  return resolvePlayRoot(root);
}

// One server over one root for the tests that speak HTTP to a save, started by the first that asks. It starts on a root
// that holds an open save and what a deletion stopped after its rename leaves behind; `startup` is what it made of them.
// Each test opens saves of its own (openSaves) and sets what the model answers (onModelRequest).
function sharedServer() {
  startingSharedServer ??= startSharedServer();
  return startingSharedServer;
}

async function startSharedServer() {
  const root = await createSharedDir('starfall-perm-server-');
  await writePlayRootLayout(root);
  const playRoot = await installSlot({ root, slotId: 'slot_001' });
  const leftovers = ['deleted_slots/slot_009.stopped/meta.json', 'finalize_staging/slot_009/conv_left.json'];
  for (const leftover of leftovers) await writeJson(playRoot, leftover, {});

  const shared = { root, playRoot, onModelRequest: null };
  const model = http.createServer((req, res) => shared.onModelRequest(req, res));
  await new Promise((resolve) => { model.listen(0, '127.0.0.1', resolve); });
  const { server, url } = await startServer({
    root,
    port: 0,
    host: '127.0.0.1',
    silent: true,
    lmStudioConfigPath: path.join(root, 'app/config/lmstudio.json'),
    lmStudioConfig: { provider: 'lmstudio', base_url: `http://127.0.0.1:${model.address().port}/v1`, chat_model: 'm', reflection_model: 'm' }
  });
  shared.request = (method, pathname, body) => fetch(`${url}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', origin: url },
    body: body && JSON.stringify(body)
  });
  const restored = await shared.request('GET', '/api/state');
  await restored.arrayBuffer();
  shared.startup = {
    state_status: restored.status,
    deleted_slots: await exists(path.join(playRoot, 'deleted_slots')),
    left_staging: await exists(path.join(playRoot, 'finalize_staging/slot_009'))
  };
  // Replaces every save of the root with new ones and opens the last.
  shared.openSaves = async (slotIds) => {
    rmSync(playRoot, { recursive: true, force: true });
    await writePlayRootLayout(root);
    for (const slotId of slotIds) await installSlot({ root, slotId });
    const loaded = await shared.request('POST', '/api/slots/load', { slot_id: slotIds.at(-1) });
    await loaded.arrayBuffer();
    assert.equal(loaded.status, 200);
  };
  shared.stop = async () => {
    await shutdownServer(server);
    model.closeAllConnections();
    model.close();
  };
  return shared;
}

// What stands under `root`: every entry with its modification time and size, read without opening a file, and the bytes
// of the files named. Equal snapshots mean that no entry was added, removed or written.
function snapshotFiles(root, files) {
  const entries = readdirSync(root, { recursive: true }).sort().map((name) => {
    const { mtimeNs, size } = lstatSync(path.join(root, name), { bigint: true });
    return [name, `${mtimeNs}:${size}`];
  });
  return { entries, bytes: files.map((file) => [file, readFileSync(path.join(root, file), 'utf8')]) };
}

const SLOT_CORE_FILES = ['meta.json', 'game_data/runtime_state.json', 'game_data/player_inventory.json'];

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

  // Snapshot non-target slot_001 before mutating other slots.
  const slot001Dir = resolveSlotProjectRoot(root, 'slot_001');
  const slot001Before = snapshotFiles(slot001Dir, SLOT_CORE_FILES);

  // Concurrent new game x delete (different targets): the new slot takes an unused ID, no orphan dirs left behind.
  const createDeleteSettled = await Promise.allSettled([
    initializeNewPlayArea({ root, ...ROUTING }),
    deleteSaveSlot({ root, slotId: 'slot_002' })
  ]);
  assert.equal(createDeleteSettled[0].status, 'fulfilled');
  assert.equal(createDeleteSettled[1].status, 'fulfilled');
  assert.equal(createDeleteSettled[0].value.slot.slot_id, 'slot_005');
  assert.deepEqual(await listSlotIds(root), await listValidSlotIds(root));
  assert.equal(await isValidSlot(root, 'slot_005'), true);
  assert.equal(await isValidSlot(root, 'slot_002'), false);

  // Concurrent delete x delete (same target): 1 succeeds, 1 fails with 400.
  const deleteSettled = await Promise.allSettled([
    deleteSaveSlot({ root, slotId: 'slot_004' }),
    deleteSaveSlot({ root, slotId: 'slot_004' })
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
  assert.deepEqual(snapshotFiles(slot001Dir, SLOT_CORE_FILES), slot001Before);

  // Concurrent quote bookmark saves to one slot retain all bookmarks.
  await loadSaveSlot({ root, slotId: 'slot_001' });
  await Promise.all([0, 1, 2, 3, 4].map((turn) => saveQuoteBookmark({
    root: resolvePlayRoot(root),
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
  const storedBookmarks = await loadQuoteBookmarks({ storage: createSlotStorageApi({ root, slotId: 'slot_001' }) });
  assert.deepEqual(storedBookmarks.map((b) => b.turn_index).sort(), [0, 1, 2, 3, 4]);

  // Orphan directories do not skew next generated slot ID.
  const { root: orphanRoot, mutableRoot: orphanMutable } = await makeIsolatedPlayRoot(t, 'starfall-orphan-');
  for (let n = 1; n <= 10; n += 1) {
    await fs.mkdir(path.join(orphanMutable, 'play/slots', `slot_${String(n).padStart(3, '0')}`), { recursive: true });
  }
  await installSlot({ root: orphanRoot, slotId: 'slot_011' });
  await installSlot({ root: orphanRoot, slotId: 'slot_012' });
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
// 2. (a) 後処理の適用の全部か無か（途中の失敗と process の停止）・中断した適用の復元・失敗後処理ジョブ非消失・
//        起動時 active_slot.json 非書き換え・スロット作成／復元
// ============================================================================

async function minimalStagingFixture(t) {
  const root = await createTempDir(t, 'starfall-staging-');
  const playRoot = path.join(root, 'play');
  const slotGameData = path.join(playRoot, 'slots/slot_001/game_data');
  await fs.mkdir(slotGameData, { recursive: true });
  await writeJson(slotGameData, 'runtime_state.json', {
    version: 1,
    current_screen: 'academy-map',
    current_location_id: 'herbology_garden'
  });
  await writeRuntimePathsManifest({ root: playRoot, sourceRoot: root, mutableRoot: slotGameData });
  await writeJson(playRoot, 'active_slot.json', { slot_id: 'slot_001' });
  return { playRoot, slotGameData };
}

// Leaves the save as a process stopped in the middle of a journaled commit does: its journal stands, the state is written
// and the memory it prunes is gone. The journal is the one the commit itself wrote.
async function interruptCommit({ playRoot, slotGameData, conversationId, memoryName }) {
  const journalPath = path.join(resolveSlotFinalizeStagingRoot(playRoot, 'slot_001'), `${conversationId}.json`);
  const save = captureSave({ root: playRoot });
  let journal = null;
  await save.commit(async () => {
    journal = await fs.readFile(journalPath);
    const state = await save.storage.readJson('game_data/runtime_state.json');
    await save.storage.writeJson('game_data/runtime_state.json', { ...state, current_location_id: 'half_written' });
    await fs.rm(path.join(slotGameData, 'characters/lina/memory', memoryName));
    await writeJson(slotGameData, 'characters/lina/memory/half_written.json', { id: 'half_written' });
  }, { undo: ['game_data/runtime_state.json', 'game_data/characters/lina/memory'], journal: conversationId });
  assert.equal(await exists(journalPath), false);
  await fs.writeFile(journalPath, journal);
  return journalPath;
}

test('(2) journaled commit applies whole or not at all, interrupted commit put back on entry and before the next commit, failed job retention, and load-entry recovery', async (t) => {
  const { playRoot, slotGameData } = await minimalStagingFixture(t);
  const storage = createStorageApi({ root: playRoot });
  const save = captureSave({ root: playRoot });
  const keptMemory = path.join(slotGameData, 'characters/lina/memory/kept.json');
  const halfWritten = path.join(slotGameData, 'characters/lina/memory/half_written.json');
  await writeJson(slotGameData, 'characters/lina/memory/kept.json', { id: 'kept' });
  const stateBefore = await fs.readFile(path.join(slotGameData, 'runtime_state.json'), 'utf8');
  const assertPutBack = async () => {
    assert.equal(await fs.readFile(path.join(slotGameData, 'runtime_state.json'), 'utf8'), stateBefore);
    assert.equal(await exists(keptMemory), true);
    assert.equal(await exists(halfWritten), false);
  };

  // A commit that fails partway leaves the save, deletions included, as it was.
  await assert.rejects(save.commit(async () => {
    await save.storage.writeJson('game_data/runtime_state.json', { current_location_id: 'half_written' });
    await fs.rm(keptMemory);
    await writeJson(slotGameData, 'characters/lina/memory/half_written.json', { id: 'half_written' });
    throw new Error('write failed');
  }, { undo: ['game_data/runtime_state.json', 'game_data/characters/lina/memory'], journal: 'conv_failed_commit_001' }), /write failed/);
  await assertPutBack();

  // So does one whose process stopped partway, on the next entry to the save.
  const journalPath = await interruptCommit({ playRoot, slotGameData, conversationId: 'conv_interrupted_001', memoryName: 'kept.json' });
  assert.deepEqual(await restoreInterruptedCommits({ root: playRoot }), ['conv_interrupted_001']);
  await assertPutBack();
  assert.equal(await exists(journalPath), false);

  // A commit that comes before that entry works on the save as it was put back.
  await interruptCommit({ playRoot, slotGameData, conversationId: 'conv_interrupted_002', memoryName: 'kept.json' });
  await save.commit(async () => {});
  await assertPutBack();

  // Enqueueing a new finalization job retains an earlier failed job.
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

  // A job whose finalization fails stays queued as failed.
  await storage.writeJson('game_data/runtime_state.json', { ...state, pending_finalizations: [{ ...failedJob, status: 'pending', attempts: 0, error: undefined }] });
  await assert.rejects(drainAllPendingFinalizations({ root: playRoot, finalizeJob: async () => { throw new Error('model failed'); } }), /model failed/);
  const { pending_finalizations: [retained] } = await storage.readJson('game_data/runtime_state.json');
  assert.deepEqual([retained.conversation_id, retained.status, retained.attempts, retained.error.message], ['conv_failed_lina_001', 'failed', 1, 'model failed']);

  // handleSaveLoadApi (POST /api/slots/load) puts an interrupted commit back before loading the slot (in-process).
  const { root } = await makeIsolatedPlayRoot(t, 'starfall-load-recover-');
  const slotPlayRoot = await installSlot({ root, slotId: 'slot_001' });
  const loadedGameData = path.join(resolveSlotProjectRoot(root, 'slot_001'), 'game_data');
  await writeJson(loadedGameData, 'characters/lina/memory/kept.json', { id: 'kept' });
  const { current_location_id: locationBefore } = await readJson(loadedGameData, 'runtime_state.json');
  const loadJournalPath = await interruptCommit({ playRoot: slotPlayRoot, slotGameData: loadedGameData, conversationId: 'conv_load_recover_001', memoryName: 'kept.json' });
  let apiPayload = null;
  let apiStatus = 200;
  const handled = await handleSaveLoadApi({
    req: { method: 'POST' },
    res: {},
    url: new URL('http://127.0.0.1/api/slots/load'),
    context: { root, activeRoot: slotPlayRoot },
    sendJson: (_res, payload, status = 200) => { apiPayload = payload; apiStatus = status; },
    readBody: async () => ({ slot_id: 'slot_001' }),
    recoverRoutingFinalizations: ({ slotId }) => restoreInterruptedCommits({ root, slotId })
  });
  assert.equal(handled, true);
  assert.equal(apiStatus, 200);
  assert.equal(apiPayload.state.current_location_id, locationBefore);
  assert.equal(await exists(path.join(loadedGameData, 'characters/lina/memory/kept.json')), true);
  assert.equal(await exists(loadJournalPath), false);
});

test('(2) startup active-slot restore preserves active_slot.json bytes; slot creation and load preserve the progression, library collection and craft pins of each slot', async (t) => {
  const { root, mutableRoot } = await makeIsolatedPlayRoot(t, 'starfall-slot-restore-');

  const playRoot = await installSlot({ root, slotId: 'slot_001' });
  const slot001Root = resolveSlotProjectRoot(root, 'slot_001');

  // Progress slot_001.
  await writeJson(slot001Root, 'game_data/gathering_stock.json', {
    version: 1,
    stocks: { sanrin_trailhead_silverleaf_patch: 1, sanrin_conifer_forest_resin_cluster: 3 }
  });
  await writeJson(slot001Root, 'game_data/mp_reserve.json', { version: 1, reserves: { character_007: 45 } });
  await writeJson(slot001Root, 'game_data/craft_pins.json', { version: 1, pins: [{ kind: 'alchemy', recipe_id: 'alchemy_healing_elixir' }] });

  // Mutate parent canonical state and confirm loadSaveSlot restores slot_001 cleanly.
  const parentState = await readJson(mutableRoot, 'runtime_state.json');
  await writeJson(mutableRoot, 'runtime_state.json', { ...parentState, current_location_id: 'parent_should_not_be_read' });
  await writeJson(mutableRoot, 'gathering_stock.json', { version: 1, stocks: { sanrin_trailhead_silverleaf_patch: 0 } });

  const restored = await loadSaveSlot({ root, slotId: 'slot_001' });
  assert.notEqual(restored.runtime_state.current_location_id, 'parent_should_not_be_read');
  assert.equal((await readJson(slot001Root, 'game_data/gathering_stock.json')).stocks.sanrin_trailhead_silverleaf_patch, 1);
  assert.deepEqual(await readJson(slot001Root, 'game_data/mp_reserve.json'), { version: 1, reserves: { character_007: 45 } });
  assert.deepEqual((await listSaveSlots({ root })).slots.map((s) => s.slot_id), ['slot_001']);

  // Direct resolveValidActivePlayRoot must restore the active slot without rewriting active_slot.json bytes.
  const activeSlotPath = path.join(mutableRoot, 'play/active_slot.json');
  const activeBytesBefore = await fs.readFile(activeSlotPath, 'utf8');
  const slotState = await readJson(slot001Root, 'game_data/runtime_state.json');
  await writeJson(slot001Root, 'game_data/runtime_state.json', { ...slotState, current_location_id: 'slot_state_location' });

  const resolvedPlayRoot = await resolveValidActivePlayRoot(root);
  assert.equal(await fs.readFile(activeSlotPath, 'utf8'), activeBytesBefore);
  assert.equal((await createStorageApi({ root: resolvedPlayRoot }).readJson('game_data/runtime_state.json')).current_location_id, 'slot_state_location');

  // A save whose play_mode is not routing is refused by the startup restore and by the load, each with its reason and
  // with every file left as it was.
  const metaPath = path.join(slot001Root, 'meta.json');
  const routingMeta = await fs.readFile(metaPath, 'utf8');
  const loopMeta = `${JSON.stringify({ ...JSON.parse(routingMeta), play_mode: 'loop' }, null, 2)}\n`;
  await fs.writeFile(metaPath, loopMeta, 'utf8');
  const manifestPath = path.join(resolvedPlayRoot, runtimePathsManifestFilename);
  const watchedPaths = [metaPath, path.join(slot001Root, 'game_data/runtime_state.json'), activeSlotPath, manifestPath];
  const readWatched = () => Promise.all(watchedPaths.map((watchedPath) => fs.readFile(watchedPath, 'utf8')));
  const watchedBefore = await readWatched();
  const refusal = { errorCode: 'slot_play_mode_invalid', message: /slot slot_001 has unsupported play_mode "loop"/ };
  await assert.rejects(resolveValidActivePlayRoot(root), refusal);
  await assert.rejects(loadSaveSlot({ root, slotId: 'slot_001' }), refusal);
  assert.deepEqual(await readWatched(), watchedBefore);
  await fs.writeFile(metaPath, routingMeta, 'utf8');

  // Creating and loading another slot keep library_collection and craft_pins independently per slot.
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
  await addCraftPin({ root: playRoot, kind: 'workshop', recipeId: 'craft_amulet_light_t3' });

  const created = await initializeNewPlayArea({ root, slotId: 'slot_002', ...ROUTING, now: NOW });
  assert.equal(created.slot.slot_id, 'slot_002');
  assert.equal(created.root, playRoot);
  await addCraftPin({ root: playRoot, kind: 'alchemy', recipeId: 'alchemy_healing_elixir' });

  await loadSaveSlot({ root, slotId: 'slot_001' });
  assert.deepEqual((await loadLibraryCollection({ root: playRoot })).entries, [markedBook]);
  assert.deepEqual((await loadCraftPins({ root: playRoot })).pins, [
    { kind: 'alchemy', recipe_id: 'alchemy_healing_elixir' },
    { kind: 'workshop', recipe_id: 'craft_amulet_light_t3' }
  ]);
  await removeCraftPin({ root: playRoot, kind: 'alchemy', recipeId: 'alchemy_healing_elixir' });

  await loadSaveSlot({ root, slotId: 'slot_002' });
  assert.deepEqual((await loadLibraryCollection({ root: playRoot })).entries, []);
  assert.deepEqual((await loadCraftPins({ root: playRoot })).pins, [{ kind: 'alchemy', recipe_id: 'alchemy_healing_elixir' }]);
  await loadSaveSlot({ root, slotId: 'slot_001' });
  assert.deepEqual((await loadLibraryCollection({ root: playRoot })).entries, [markedBook]);
  assert.deepEqual((await loadCraftPins({ root: playRoot })).pins, [{ kind: 'workshop', recipe_id: 'craft_amulet_light_t3' }]);
});

// ============================================================================
// 3. (a) 複数永続ファイルを跨ぐ更新（装備売却・工房打ち直し）の途中書込失敗ロールバック原子性
// ============================================================================

test('(3) equipment sale and workshop reforge roll back atomically on mid-transaction write failure', async (t) => {
  const { root } = await makeIsolatedPlayRoot(t, 'starfall-atomic-equip-');
  const playRoot = await installSlot({ root, slotId: 'slot_001' });
  const slotRoot = resolveSlotProjectRoot(root, 'slot_001');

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
  const realApi = createStorageApi({ root: playRoot });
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
    sellEquipmentInstance({ root: playRoot, instance_id: 'equip_hero_sword' }),
    /simulated sale inventory failure/
  );
  t.mock.restoreAll();
  assert.deepEqual(await readSurfacePair(), beforeSale);
  assert.deepEqual((await loadEquipmentSurface({ root: playRoot })).instances.map((i) => i.instance_id), ['equip_hero_sword', 'equip_amulet_1']);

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
    completeReforge({ root: playRoot, instance_id: sword.instance_id }),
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
    category: i % 3 === 0 ? '随筆・紀行' : '世界の理',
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
    await installSlot({ root, slotId: 'slot_001' });
    const slotRoot = resolveSlotProjectRoot(root, 'slot_001');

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

    const watched = [...SLOT_CORE_FILES, convPath];
    const beforeDry = snapshotFiles(slotRoot, watched);
    const plan = await repairAtelierConversationScene({ root, slotId: 'slot_001', apply: false });
    assert.deepEqual(plan.conversation_repairs.map((r) => r.conversation_id), [convId]);
    assert.equal(plan.finalization_repairs.length, 1);
    assert.deepEqual(snapshotFiles(slotRoot, watched), beforeDry);

    await repairAtelierConversationScene({ root, slotId: 'slot_001', apply: true });
    const repaired = await readJson(slotRoot, convPath);
    assert.equal(repaired.location_name, ATELIER_LOCATION_NAME);
    assert.deepEqual(repaired.messages, originalMessages);
    const repairedState = await readJson(slotRoot, 'game_data/runtime_state.json');
    assert.deepEqual(repairedState.pending_finalizations.map((j) => [j.conversation_id, j.status]), [[convId, 'pending']]);

    // Already clean -> second apply rewrites nothing.
    const afterRepair = snapshotFiles(slotRoot, watched);
    const cleanResult = await repairAtelierConversationScene({ root, slotId: 'slot_001', apply: true });
    assert.deepEqual(cleanResult.conversation_repairs, []);
    assert.deepEqual(cleanResult.finalization_repairs, []);
    assert.deepEqual(snapshotFiles(slotRoot, watched), afterRepair);
  }

  // 4b: removeWeekEventSaveData
  {
    const { root } = await makeIsolatedPlayRoot(t, 'starfall-remove-week-event-');
    await installSlot({ root, slotId: 'slot_001' });
    const slotRoot = resolveSlotProjectRoot(root, 'slot_001');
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

    const watched = [
      ...SLOT_CORE_FILES,
      'game_data/characters/character_005/affinity.json',
      'game_data/characters/character_005/memory/mem_week_event_0030_starfall_festival.json',
      'game_data/characters/character_005/memory/mem_conv_normal_001.json',
      'game_data/logs/affinity_updates/week_event_0030_starfall_festival.json'
    ];
    const beforeDry = snapshotFiles(slotRoot, watched);
    const plan = await removeWeekEventSaveData({ root, slotId: 'slot_001', apply: false });
    assert.equal(plan.applied, false);
    assert.equal(plan.runtime_state_changes.removed_marker, true);
    assert.deepEqual(snapshotFiles(slotRoot, watched), beforeDry);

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

    const watched = [
      'app/src/characterCatalog.mjs',
      'content/characters/delete-flags.json',
      'content/characters/manifest.json',
      'content/creatures/creature_001/profile.json',
      'data/seeds/game_data/runtime_state.json',
      'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_001/flags.json',
      'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_006/skills.json'
    ];
    const beforeDry = snapshotFiles(root, watched);
    const plan = await createCharacterDeletionPlan({ root });
    assert.ok(plan.affected_files.includes('data/mutable/game_data/play/slots/slot_001/game_data/characters/character_006'));
    assert.deepEqual(snapshotFiles(root, watched), beforeDry);

    await deleteFlaggedCharacters({ root, apply: true });
    assert.deepEqual(await readJson(root, 'content/creatures/creature_001/profile.json'), creatureBefore);
    assert.deepEqual(await readJson(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_001/flags.json'), { character_id: 'character_001', flags: { keep: true } });
    assert.deepEqual(await readJson(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_003/skills.json'), { character_id: 'character_003', skills: [{ owner: 'character_003' }] });
    assert.equal(await exists(path.join(root, 'data/mutable/game_data/play/slots/slot_001/game_data/characters/character_006')), false);
  }

  // 4d: removeStaleAuctionBidderState (in-process via exported function)
  {
    const { root } = await makeIsolatedPlayRoot(t, 'starfall-auction-clean-');
    await installSlot({ root, slotId: 'slot_001' });
    const slotRoot = resolveSlotProjectRoot(root, 'slot_001');
    const catalog = await loadAuctionCatalog({ root: REPO_ROOT });
    const roster = Array.from({ length: 8 }, (_, i) => ({ character_id: `character_${String(i + 1).padStart(3, '0')}`, display_name: `キャラ${i + 1}` }));
    const healthySlot = buildAuctionSlot(drawWeeklyAuctionLots({ playSeed: '00000000000000000000000000000022', week: 2, roster, soldLedger: [], previousLotItemIds: [], catalog, atelierUnlocked: true }));
    const staleSlot = { ...healthySlot, bidders: healthySlot.bidders.slice(0, 2) };
    const state = await readJson(slotRoot, 'game_data/runtime_state.json');
    await writeJson(slotRoot, 'game_data/runtime_state.json', {
      ...state,
      [ROUTING_AUCTION_STATE_KEY]: staleSlot,
      [ROUTING_AUCTION_CONSIGNMENT_STATE_KEY]: { week: 2, status: 'listed', npc_budgets: { character_001: 100, character_002: 200 } },
      [AUCTION_SOLD_LEDGER_STATE_KEY]: ['auction_being_03']
    });

    const beforeDry = snapshotFiles(slotRoot, SLOT_CORE_FILES);
    const dryResult = await removeStaleAuctionBidderState({ root, slotId: 'slot_001', apply: false });
    assert.equal(dryResult.applied, false);
    assert.deepEqual(dryResult.slots, [{ slot_id: 'slot_001', removed_keys: [ROUTING_AUCTION_STATE_KEY, ROUTING_AUCTION_CONSIGNMENT_STATE_KEY] }]);
    assert.deepEqual(snapshotFiles(slotRoot, SLOT_CORE_FILES), beforeDry);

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

// ============================================================================
// 6. (a) 設定ファイルの並行部分更新における変更の非消失と JSON の非破損
// ============================================================================

test('(6) concurrent audio and conversation-popup updates all succeed, lose no change and leave whole JSON files', async (t) => {
  const dir = await createTempDir(t, 'starfall-settings-');
  const context = {
    audioSettingsPath: path.join(dir, 'audio.json'),
    conversationPopupSettingsPath: path.join(dir, 'conversation-popup.json')
  };
  const patchAll = (handler, pathname, bodies) => Promise.all(bodies.map(async (body) => {
    let answered = null;
    await handler({
      req: { method: 'PATCH' },
      res: {},
      url: new URL(pathname, 'http://127.0.0.1'),
      context,
      sendJson: (_res, payload, status = 200) => { answered = { status, payload }; },
      readBody: async () => body
    });
    return answered;
  }));

  const audio = { bgm_enabled: false, bgm_volume: 0.25, se_enabled: false, se_volume: 0.5 };
  const audioAnswers = await patchAll(handleAudioSettingsApi, '/api/settings/audio', Object.entries(audio).map(([key, value]) => ({ [key]: value })));
  assert.deepEqual(audioAnswers.map(({ status }) => status), [200, 200, 200, 200]);
  assert.deepEqual(await readJson(dir, 'audio.json'), audio);

  const cooldowns = [800, 500, 300, 120];
  const popupAnswers = await patchAll(handleConversationPopupSettingsApi, '/api/settings/conversation-popup', cooldowns.map((value) => ({ cooldown_ms: value })));
  assert.deepEqual(popupAnswers, cooldowns.map((value) => ({ status: 200, payload: { cooldown_ms: value } })));
  assert.deepEqual(await readJson(dir, 'conversation-popup.json'), { cooldown_ms: 120 });

  assert.deepEqual((await fs.readdir(dir)).sort(), ['audio.json', 'conversation-popup.json']);
});

// ============================================================================
// 7. (a) 壊れた接続設定ファイルでの起動・保存前の 503 とファイル不変・保存による復旧
// ============================================================================

test('(7) a broken lmstudio.json starts the server, answers 503 unchanged until a valid save replaces it', async (t) => {
  const newKey = 'AIzaSyTestNewKey_1234567890';
  const local = { provider: 'lmstudio', host: '127.0.0.1', port: 1234, model: 'local-model' };
  const gemini = { provider: 'gemini', gemini_model: 'gemini-test', gemini_api_key: newKey };
  const cases = [
    { broken: '{"provider":"lmstudio",', refused: { ...local, model: '' }, accepted: local },
    { broken: '{"chat_model":"no-provider"}', refused: { ...gemini, gemini_api_key: '' }, accepted: gemini }
  ];
  // The server is started once, on the first file. The second goes through what the start reads the file with and the
  // handler the server routes to, answered as its outer catch answers.
  const overServer = async (options) => {
    const { server, url } = await startServer({ ...options, host: '127.0.0.1', port: 0, silent: true });
    t.after(() => shutdownServer(server));
    return async (method, pathname, body) => {
      const response = await fetch(`${url}${pathname}`, { method, headers: { origin: url, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: response.status, payload: await response.json() };
    };
  };
  const inProcess = async (options) => {
    const { config, unavailableReason } = await loadStartupLmStudioConfig(options.lmStudioConfigPath);
    assert.equal(config, null);
    assert.match(unavailableReason, /is broken \(not a valid connection config\) and was left unchanged/);
    const context = { ...options, lmStudioConfig: config };
    return async (method, pathname, body) => {
      let answered = null;
      try {
        await handleLmStudioSettingsApi({
          req: { method },
          res: {},
          url: new URL(pathname, 'http://127.0.0.1'),
          context,
          sendJson: (_res, payload, status = 200) => { answered = { status, payload }; },
          readBody: async () => body
        });
      } catch (error) {
        return { status: error.statusCode ?? 500, payload: { error_code: error.errorCode } };
      }
      return answered;
    };
  };
  for (const [{ broken, refused, accepted }, connect] of [[cases[0], overServer], [cases[1], inProcess]]) {
    const dir = await createTempDir(t, 'starfall-broken-settings-');
    const lmStudioConfigPath = path.join(dir, 'lmstudio.json');
    const geminiApiKeyPath = path.join(dir, 'gemini.key');
    await fs.writeFile(lmStudioConfigPath, broken);
    await fs.writeFile(geminiApiKeyPath, 'broken key file');
    const request = await connect({
      root: dir,
      activeRoot: dir,
      lmStudioConfigPath,
      geminiApiKeyPath,
      geminiFetchImpl: async () => Response.json({ models: [{ name: 'models/gemini-test', supportedGenerationMethods: ['generateContent'] }] })
    });
    const conversationConfig = () => ensureLmStudioConversationConfig({ lmStudioConfig: null, lmStudioConfigPath });

    const before = await request('GET', '/api/settings/lmstudio');
    assert.deepEqual([before.status, before.payload.error_code], [503, 'LMSTUDIO_CONFIG_REQUIRED']);
    await assert.rejects(conversationConfig(), { statusCode: 503, errorCode: 'LMSTUDIO_CONFIG_REQUIRED' });
    const models = await request('POST', '/api/settings/gemini/models', { api_key: newKey });
    assert.deepEqual([models.status, models.payload.models.map(({ id }) => id)], [200, ['gemini-test']]);
    assert.equal((await request('PATCH', '/api/settings/lmstudio', refused)).status, 400);
    assert.equal(await fs.readFile(lmStudioConfigPath, 'utf8'), broken);

    assert.equal((await request('PATCH', '/api/settings/lmstudio', accepted)).status, 200);
    assert.equal((await readJson(dir, 'lmstudio.json')).provider, accepted.provider);
    const after = await request('GET', '/api/settings/lmstudio');
    assert.deepEqual([after.status, after.payload.provider], [200, accepted.provider]);
    assert.equal((await conversationConfig()).provider, accepted.provider);
  }
});

// ============================================================================
// 8. (a) 接続の設定の保存が失敗したときの設定ファイルとメモリの不変
// ============================================================================

test('(8) a local connection save answers 500 and changes neither lmstudio.json nor memory while gemini.key cannot be read', async (t) => {
  const saved = { provider: 'lmstudio', base_url: 'http://127.0.0.1:1111/v1', chat_model: 'old-model', reflection_model: 'old-model' };
  const testSecret = 'AIzaSyTestSecretKey_DoNotLeak_9876543210';
  for (const initial of [saved, null]) {
    const dir = await createTempDir(t, 'starfall-settings-save-');
    const lmStudioConfigPath = path.join(dir, 'lmstudio.json');
    const geminiApiKeyPath = path.join(dir, 'gemini.key');
    const context = { root: dir, lmStudioConfig: initial && { ...initial }, lmStudioConfigPath, geminiApiKeyPath };
    if (initial) await writeJson(dir, 'lmstudio.json', initial);
    await fs.mkdir(geminiApiKeyPath);
    const request = async (method, body) => {
      let answered = null;
      await handleLmStudioSettingsApi({
        req: { method },
        res: {},
        url: new URL('http://127.0.0.1/api/settings/lmstudio'),
        context,
        sendJson: (_res, payload, status = 200) => { answered = { status, payload }; },
        readBody: async () => body
      });
      return answered;
    };
    const save = (model) => request('PATCH', { provider: 'lmstudio', host: '127.0.0.1', port: 2222, model });

    const filesBefore = (await fs.readdir(dir)).sort();
    const bytesBefore = initial && await fs.readFile(lmStudioConfigPath, 'utf8');
    assert.equal((await save('refused-model')).status, 500);
    assert.deepEqual((await fs.readdir(dir)).sort(), filesBefore);
    if (initial) assert.equal(await fs.readFile(lmStudioConfigPath, 'utf8'), bytesBefore);
    assert.equal(context.lmStudioConfig?.chat_model, initial?.chat_model);
    assert.equal(context.lmStudioConfig?.base_url, initial?.base_url);

    await fs.rmdir(geminiApiKeyPath);
    for (const [model, keyText, hasKey] of [['key-missing', null, false], ['key-valid', testSecret, true], ['key-invalid', 'not a valid key', false]]) {
      if (keyText !== null) await fs.writeFile(geminiApiKeyPath, keyText);
      const answer = await save(model);
      assert.deepEqual([answer.status, answer.payload.model, answer.payload.has_gemini_key], [200, model, hasKey]);
      assert.equal((await readJson(dir, 'lmstudio.json')).chat_model, model);
      assert.deepEqual((await request('GET')).payload, answer.payload);
    }
  }
});

// ============================================================================
// 9. (a) アプリを別の場所へ移した後の、卒業済みのセーブの『星の歩み』の内容の不変
// ============================================================================

// A graduated save with content in every field of the 星の歩み: the files it writes whole, and what it sets in the
// runtime_state.json of a new game.
function graduatedSave() {
  const piece = (entryId, title, inspiration) => ({
    entry_id: entryId,
    title,
    direction_id: 'festive',
    subject_id: 'starry_sky',
    motif_category_id: 'ascending',
    materials: [],
    narration: { materials: '材料を選ぶ。', direction: '祝いの一曲に。', guidance: ['明るく。', '高らかに。'], skeleton: ['始まる。', '閉じる。'] },
    score: {
      version: 1,
      title,
      key: 'C',
      mode: 'major',
      tempo: 116,
      meter: '4/4',
      sections: ['始まり', '終わり'].map((name) => ({ name, bars: 4, chords: ['C', 'F', 'G', 'C'], character: '静かに。' })),
      tracks: [['melody', 'flute', 72], ['accompaniment', 'piano', 60], ['bass', 'strings', 36]].map(([role, instrument, midi]) => ({
        role, instrument, notes: [{ midi, start_beat: 0, duration_beats: 2, velocity: 80 }]
      }))
    },
    composed_week: 5,
    inspiration
  });
  const bookmarkId = (number) => `qb_${String(number).padStart(36, '0')}`;
  const bookmark = (number, characterId, characterName, text, week) => ({
    id: bookmarkId(number), character_id: characterId, character_name: characterName, text, location_name: '天文塔', week, conversation_id: `conv_talk_${number}`, turn_index: 2, created_at: NOW
  });
  const book = (number, bookId, title, favorite) => ({
    entry_id: `lib_${number}`, book_id: bookId, title, category: '博物誌', layer: 'core', text: `${title}の一節。`, read_week: number, favorite, style_id: null
  });
  const memories = [
    ['character_123', 'conv_talk_1', '月光草の苗を一緒に植えた。'],
    ['character_152', 'conv_talk_2', '流れ星を二人で見上げた。'],
    ['character_123', 'conv_event_1', '並んで望遠鏡を覗いた。'],
    ['character_001', 'conv_event_3', '親杭を結界の穴へ戻した。']
  ];
  // The counterpart of the second event keeps no memory of it.
  const events = [
    ['event.stargazing_promise', 'character_123', 'conv_event_1', '2026-07-01T00:00:00.000Z'],
    ['event.school_festival_promise', 'character_152', 'conv_event_2', '2026-07-02T00:00:00.000Z'],
    ['event.keepsake_unmelting_snow_crystal', 'character_001', 'conv_event_3', '2026-07-03T00:00:00.000Z']
  ];
  return {
    files: {
      'game_data/quote_bookmarks.json': [
        bookmark(2, 'character_152', 'リーゼル・グラスヴィジル', '星が近い夜は素直になれるの。', 3),
        bookmark(1, 'character_123', 'アヤナ・シルクテッセル', '糸はゆっくり紡ぐのが近道なんだよ。', 4)
      ],
      'game_data/concert_hall_pieces.json': {
        version: 1,
        entries: [
          piece('chpiece_1', '雨上がりの中庭', null),
          piece('chpiece_2', '星の近い夜', { kind: 'bookmark', character_id: 'character_152', character_name: 'リーゼル・グラスヴィジル', summary: '星が近い夜は素直になれるの。', week: 3, source_id: bookmarkId(2) }),
          piece('chpiece_3', '芽吹きの約束', { kind: 'memory', character_id: 'character_123', character_name: 'アヤナ・シルクテッセル', summary: '月光草の苗を一緒に植えた。', week: null, source_id: 'mem_conv_talk_1' })
        ],
        custom_bgm_piece_id: null
      },
      'game_data/player_equipment.json': {
        version: 1,
        instances: [
          { instance_id: 'equip_sword', kind: 'weapon', weapon_type: 'sword', element: 'fire', tier: 2, quality: 'fine', name: '紅蓮の細剣', flavor: '細身の刃。', base_effects: { attack: 7, max_hp: 6 }, bonus_effects: { attack: 2, max_hp: 1 } },
          { instance_id: 'equip_amulet', kind: 'amulet', element: 'water', tier: 1, quality: 'common', name: '汀の護符', flavor: '小さな護符。', base_effects: { defense: 3, max_hp: 7 }, bonus_effects: { defense: 1 } },
          { instance_id: 'equip_staff', kind: 'weapon', weapon_type: 'staff', element: 'light', tier: 3, quality: 'excellent', name: '暁星の杖', flavor: '星を宿した杖。', base_effects: { max_mp: 8, element_spell_power: 8 }, bonus_effects: { max_mp: 3, self_heal_bonus: 2 } }
        ]
      },
      'game_data/library_collection.json': {
        version: 3,
        entries: [
          book(1, 'core_starfall_principle', '星降りの理', false),
          book(2, 'core_wildwood', '山林誌', true),
          book(3, 'core_star_calendar', '星暦五十週と祭事考', false),
          book(4, 'core_cradle', '星の揺り籠考', false)
        ]
      },
      'game_data/homunculi.json': {
        version: 1,
        active: [{ homunculus_id: 'homunculus_001', display_name: 'ミルテ', face_id: 'hp_001', created_week: 18 }],
        nameplates: [{ homunculus_id: 'homunculus_002', display_name: 'ノクト', face_id: 'hp_004', epitaph: '雨の夜に歌っていた子。', farewell_week: 33 }]
      },
      'game_data/homunculi/homunculus_001/affinity.json': { homunculus_id: 'homunculus_001', affinity: 67, applied_affinity_conversation_ids: ['conv_talk_3'] },
      ...Object.fromEntries([['character_123', 92, ['conv_talk_1']], ['character_152', 71, ['conv_talk_2']], ['character_001', 48, []]].map(([id, affinity, conversationIds]) => [
        `game_data/characters/${id}/affinity.json`,
        { character_id: id, affinity, applied_affinity_conversation_ids: conversationIds }
      ])),
      ...Object.fromEntries(memories.map(([id, conversationId, text]) => [
        `game_data/characters/${id}/memory/mem_${conversationId}.json`,
        { id: `mem_${conversationId}`, character_id: id, text, source_conversation_id: conversationId, work_record_id: `wr_${conversationId}`, type: 'episode', visibility: 'character_known' }
      ]))
    },
    state: {
      equipment_slots: { weapon: 'equip_sword' },
      companion_equipment_slots: { character_001: { amulet: 'equip_amulet' } },
      elapsed_weeks: 50,
      ending_started: true,
      ending_completed: true,
      ending_character_id: 'character_123',
      current_buddy_character_id: 'homunculus_001'
    },
    stateRecords: {
      global_flags: Object.fromEntries(events.flatMap(([id]) => [[`${id}.ready`, true], [`${id}.completed`, true]])),
      event_flag_sources: Object.fromEntries(events.map(([id, characterId, conversationId, at]) => [
        `${id}.ready`, { character_id: characterId, conversation_id: conversationId, achieved_at: at }
      ])),
      event_completion_sources: Object.fromEntries(events.map(([id, characterId, conversationId, at]) => [
        `${id}.completed`,
        { event_flag_id: `${id}.ready`, character_id: characterId, conversation_id: conversationId, achieved_at: at, completed_on_conversation_end: true }
      ]))
    }
  };
}

test('(9) a graduated save made at one app location reads the same 星の歩み after the app moves, and its slot holds no app location', async (t) => {
  const graduated = graduatedSave();
  for (const config of ['repository', 'desktop']) {
    const dir = await createTempDir(t, `starfall-moved-${config}-`);
    const appA = path.join(dir, 'A');
    const appB = path.join(dir, 'B');
    for (const relativePath of [
      'data/definitions/game_data',
      'data/seeds/game_data',
      'app/config/lmstudio.example.json',
      ...['character_001', 'character_123', 'character_152'].map((id) => `content/characters/${id}/profile.json`)
    ]) cpSync(path.join(REPO_ROOT, relativePath), path.join(appA, relativePath), { recursive: true });
    // The root a launch from `app` works on: the repository itself, or the desktop app's workspace outside it.
    const launchRoot = async (app) => (config === 'repository'
      ? app
      : (await ensureElectronRuntimeWorkspace({ resourceRoot: app, userDataRoot: path.join(dir, 'user') })).projectRoot);
    const readJourney = async (root) => ({
      summary: await buildStarJourneySummary({ root, slotId: 'slot_001' }),
      piece: await loadStarJourneyConcertPiece({ root, slotId: 'slot_001', entryId: 'chpiece_2' })
    });

    const rootA = await launchRoot(appA);
    await initializeNewPlayArea({ root: rootA, slotId: 'slot_001', ...ROUTING, now: NOW });
    await installSlot({ root: rootA, slotId: 'slot_002', from: resolveSlotProjectRoot(rootA, 'slot_001') });
    const slotStorage = createSlotStorageApi({ root: rootA, slotId: 'slot_001' });
    for (const [file, value] of Object.entries(graduated.files)) await slotStorage.writeJson(file, value);
    const state = { ...await slotStorage.readJson('game_data/runtime_state.json'), ...graduated.state };
    for (const [key, records] of Object.entries(graduated.stateRecords)) state[key] = { ...state[key], ...records };
    await slotStorage.writeJson('game_data/runtime_state.json', state);
    const before = await readJourney(rootA);
    assert.equal(before.summary.star_journey.events.length, 3);
    assert.equal(before.summary.star_journey.concert_pieces.length, 3);
    const slotRootA = resolveSlotProjectRoot(rootA, 'slot_001');
    const watched = [...SLOT_CORE_FILES, ...Object.keys(graduated.files)];
    const slotBefore = snapshotFiles(slotRootA, watched);
    assert.deepEqual((await fs.readdir(slotRootA)).sort(), ['game_data', 'meta.json']);
    // No file of the graduated slot, whoever wrote it, names the place of the app.
    for (const entry of await fs.readdir(slotRootA, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      assert.equal((await fs.readFile(file, 'utf8')).includes(dir), false, file);
    }

    await fs.rename(appA, appB);
    const rootB = await launchRoot(appB);
    const playRoot = resolvePlayRoot(rootB);
    assert.equal(await resolveValidActivePlayRoot(rootB), playRoot);
    assert.deepEqual(await readJourney(rootB), before);

    // Without a valid active slot the play root keeps no location either.
    await fs.rm(resolveSlotProjectRoot(rootB, 'slot_002'), { recursive: true });
    assert.equal(await resolveValidActivePlayRoot(rootB), null);
    assert.equal(await exists(path.join(playRoot, runtimePathsManifestFilename)), false);
    assert.deepEqual(await readJourney(rootB), before);
    assert.deepEqual(snapshotFiles(resolveSlotProjectRoot(rootB, 'slot_001'), watched), slotBefore);
  }
});

// ============================================================================
// 10. (a) 編集・デバッグの書き込みと、開いているセーブの削除の直列化
// ============================================================================

test('(10) authoring and debug writes take turns with the deletion of the open save, and a deleted slot stays deleted', async (t) => {
  const { root, mutableRoot } = await makeIsolatedPlayRoot(t, 'starfall-debug-hold-');
  // The profile edit writes the authored side, so this root has authored characters of its own.
  const characterContentRoot = path.join(root, 'content/characters');
  cpSync(sharedMinimalCharactersRoot, characterContentRoot, { recursive: true });
  await writeJson(root, runtimePathsManifestFilename, { ...await readJson(root, runtimePathsManifestFilename), characterContentRoot });
  const context = { root, activeRoot: null, worldSettingsWriteTarget: 'config' };
  const request = async (handler, method, pathname, body) => {
    let answer = null;
    try {
      await handler({
        req: { method },
        res: {},
        url: new URL(`http://127.0.0.1${pathname}`),
        context,
        sendJson: (_res, _payload, status = 200) => { answer = status; },
        readBody: async () => await body
      });
    } catch (error) {
      return error.errorCode ?? error;
    }
    return answer;
  };
  const writes = (label, ready) => [
    [handleAuthoringApi, '/api/characters/profile', { character_id: 'character_001', prompt_description: `説明${label}`, speaking_basis: '静かに話す' }],
    [handleAuthoringApi, '/api/world', { world_description: `世界${label}`, player_parameters: {} }],
    [handleFlagDebugApi, '/api/debug/weeks', { elapsed_weeks: 3 }],
    [handleInteractionContinuityApi, '/api/records/reset', { character_id: 'character_001', target: 'all' }]
  ].map(([handler, pathname, body]) => request(handler, 'POST', pathname, ready.then(() => body)));
  const openSlot = async (slotId) => { context.activeRoot = await installSlot({ root, slotId }); };
  const playRoot = resolvePlayRoot(root);
  const assertDeletedAndEdited = async (label) => {
    assert.deepEqual(await listSlotIds(root), []);
    assert.deepEqual((await fs.readdir(playRoot)).filter((name) => name !== 'slots' && name !== 'finalize_staging'), []);
    assert.equal((await readJson(characterContentRoot, 'character_001/profile.json')).prompt_description, `説明${label}`);
    assert.equal((await readJson(root, 'app/config/world/settings.json')).world_description, `世界${label}`);
  };

  // The writes come first: none is answered while another save section runs, and the deletion follows them.
  await openSlot('slot_001');
  let leaveSection;
  const section = captureSave({ root: context.activeRoot }).commit(() => new Promise((resolve) => { leaveSection = resolve; }));
  const queued = writes('一', Promise.resolve());
  const waiting = new Promise((resolve) => { setTimeout(resolve, 40, 'waiting'); });
  assert.deepEqual(await Promise.all(queued.map((write) => Promise.race([write, waiting]))), Array(4).fill('waiting'));
  const deletion = request(handleSaveLoadApi, 'DELETE', '/api/slots/slot_001');
  leaveSection();
  await section;
  assert.deepEqual(await Promise.all([...queued, deletion]), [200, 200, 200, 200, 200]);
  await assertDeletedAndEdited('一');

  // The deletion comes first, after the writes were accepted: the edits are saved in the project, the rest is refused,
  // and neither the deleted slot nor the project's own state takes a write.
  await openSlot('slot_002');
  const projectState = await fs.readFile(path.join(mutableRoot, 'runtime_state.json'), 'utf8');
  let sendBodies;
  const accepted = writes('二', new Promise((resolve) => { sendBodies = resolve; }));
  assert.equal(await request(handleSaveLoadApi, 'DELETE', '/api/slots/slot_002'), 200);
  sendBodies();
  assert.deepEqual(await Promise.all(accepted), [200, 200, 'SAVE_SUPERSEDED', 'SAVE_SUPERSEDED']);
  await assertDeletedAndEdited('二');
  assert.equal(await fs.readFile(path.join(mutableRoot, 'runtime_state.json'), 'utf8'), projectState);
});

test('(11) a wrong request answers 400 and writes nothing, and a fault of the server stays 500', async (t) => {
  const { root } = await makeIsolatedPlayRoot(t, 'starfall-request-input-');
  const characterContentRoot = path.join(root, 'content/characters');
  cpSync(sharedMinimalCharactersRoot, characterContentRoot, { recursive: true });
  await writeJson(root, runtimePathsManifestFilename, { ...await readJson(root, runtimePathsManifestFilename), characterContentRoot });
  const context = { root, activeRoot: null, worldSettingsWriteTarget: 'config', publicRoot: root, canonicalAssetsRoot: root };
  context.activeRoot = await installSlot({ root, slotId: 'slot_001' });
  // The answer the server's outer catch gives: the status a handler sends, or the one its error carries.
  const request = async (handler, method, pathname, text = '') => {
    let status = null;
    try {
      const req = { method, url: pathname, headers: { host: '127.0.0.1' }, async *[Symbol.asyncIterator]() { if (text) yield Buffer.from(text); } };
      const url = parseRequestUrl(req);
      if (handler === serveStatic) await serveStatic(req, {}, url, context);
      else {
        await handler({ req, res: {}, url, context, readBody, activePlayMode: { mode: 'routing' }, sendJson: (_res, _payload, sent = 200) => { status = sent; } });
      }
    } catch (error) {
      return error.statusCode ?? 500;
    }
    return status;
  };
  const watched = [
    'content/characters/character_001/profile.json',
    'data/mutable/game_data/runtime_state.json',
    'data/mutable/game_data/play/active_slot.json',
    ...SLOT_CORE_FILES.map((file) => `data/mutable/game_data/play/slots/slot_001/${file}`)
  ];

  const profile = [handleAuthoringApi, 'POST', '/api/characters/profile'];
  const wrong = [
    ...['{', 'null', '[]'].flatMap((text) => [
      [...profile, text],
      [handleInteractionContinuityApi, 'POST', '/api/interaction/start', text],
      [handleProgressionEconomyApi, 'POST', '/api/shop/buy', text]
    ]),
    ...['/%', '/canonical/%', '//'].map((pathname) => [serveStatic, 'GET', pathname]),
    [handleSaveLoadApi, 'DELETE', '/api/slots/%'],
    [handleSaveLoadApi, 'DELETE', '/api/slots/%20slot_001'],
    ...[undefined, 'character_999', ' character_001 ', ['character_001']].map((id) => [...profile, JSON.stringify({ character_id: id, prompt_description: '説明' })]),
    [...profile, JSON.stringify({ character_id: 'character_001', prompt_description: 5 })],
    [handleInteractionContinuityApi, 'POST', '/api/interaction/start', '{"character_id":"homunculus_999"}'],
    [handleInteractionContinuityApi, 'POST', '/api/records/reset', '{"target":"zz"}'],
    [handlePlaySessionFieldApi, 'POST', '/api/field/move', '{"location_id":"zz"}'],
    [handleProgressionEconomyApi, 'POST', '/api/training/run', '{"training_id":"zz"}'],
    [handleProgressionEconomyApi, 'POST', '/api/shop/buy', '{"item_id":"zz","quantity":1}'],
    [handleFlagDebugApi, 'POST', '/api/debug/weeks', '{"elapsed_weeks":-1}']
  ];
  const before = snapshotFiles(root, watched);
  for (const [handler, method, pathname, text] of wrong) {
    assert.equal(await request(handler, method, pathname, text), 400, `${method} ${pathname} ${text}`);
  }
  assert.deepEqual(snapshotFiles(root, watched), before);
  assert.equal(await request(handleInteractionContinuityApi, 'POST', '/api/interaction/start'), 200);

  // The same requests in their right form meet a broken save.
  const slotRoot = resolveSlotProjectRoot(root, 'slot_001');
  const state = await readJson(slotRoot, 'game_data/runtime_state.json');
  await writeJson(slotRoot, 'game_data/runtime_state.json', { ...state, dungeon_run: { status: 'zz' } });
  assert.equal(await request(handleSaveLoadApi, 'POST', '/api/slots/load', '{"slot_id":"slot_001"}'), 500);
  await writeText(slotRoot, 'game_data/player_inventory.json', '{');
  assert.equal(await request(handleProgressionEconomyApi, 'POST', '/api/shop/buy', '{"item_id":"light_mastery_elixir","quantity":1}'), 500);
  await writeText(slotRoot, 'game_data/runtime_state.json', '{');
  assert.equal(await request(handleFlagDebugApi, 'POST', '/api/debug/weeks', '{"elapsed_weeks":1}'), 500);
});

test('(12) the reads of a save end before it is deleted or another one opens, beside each other and never waiting for a model', async (t) => {
  // The start restored the open save and removed what a stopped deletion had left.
  const shared = await sharedServer();
  assert.deepEqual(shared.startup, { state_status: 200, deleted_slots: false, left_staging: false });
  const { root, playRoot } = shared;

  // What the test holds back; the end of the test lets all of it go, so that the server can go on and shut down.
  const held = [];
  const { readFile } = fs;
  let answerModel;
  let modelAsked;
  const asked = new Promise((resolve) => { modelAsked = resolve; });
  shared.onModelRequest = (req, res) => {
    answerModel = () => res.end('{}');
    held.push(answerModel);
    modelAsked();
  };
  t.after(() => {
    fs.readFile = readFile;
    for (const letGo of held) letGo();
  });
  await shared.openSaves(['slot_002', 'slot_001']);
  const request = async (method, pathname, body) => {
    const response = await shared.request(method, pathname, body);
    const answer = await response.json();
    return answer.error_code ?? response.status;
  };
  const settledWithin = async (promise) => await Promise.race([promise, new Promise((resolve) => { setTimeout(resolve, 40, 'waiting'); })]);
  assert.equal(await request('GET', '/api/state'), 200);

  // Stops the next read of a file of the slot until the returned function is called.
  const stopNextRead = (suffix) => {
    let go;
    let reached;
    const stopped = new Promise((resolve) => { reached = resolve; });
    const gate = new Promise((resolve) => { go = resolve; });
    held.push(go);
    fs.readFile = async (file, ...rest) => {
      if (String(file).endsWith(suffix)) {
        fs.readFile = readFile;
        reached();
        await gate;
      }
      return await readFile(file, ...rest);
    };
    return { stopped, go };
  };

  // A listing stopped on the save beside the open one: other reads answer, the deletion waits, and the listing is whole.
  const listing = stopNextRead('slot_002/game_data/concert_hall_pieces.json');
  assert.equal(await request('GET', '/api/state'), 200);
  const listed = request('GET', '/api/slots');
  await listing.stopped;
  assert.equal(await request('GET', '/api/inventory'), 200);
  const besideDeletion = request('DELETE', '/api/slots/slot_002');
  assert.equal(await settledWithin(besideDeletion), 'waiting');
  listing.go();
  assert.deepEqual(await Promise.all([listed, besideDeletion]), [200, 200]);

  // The deletion of the open save does not wait for the model; what the model answers afterwards is refused.
  const search = request('POST', '/api/library/search', { theme: '星' });
  await asked;
  const reading = stopNextRead('slot_001/game_data/runtime_state.json');
  const state = request('GET', '/api/state');
  await reading.stopped;
  const deletion = request('DELETE', '/api/slots/slot_001');
  assert.equal(await settledWithin(deletion), 'waiting');
  const late = request('GET', '/api/state');
  reading.go();
  assert.deepEqual(await Promise.all([state, deletion, late]), [200, 200, 'NO_ACTIVE_SLOT']);
  answerModel();
  assert.equal(await search, 'SAVE_SUPERSEDED');
  assert.deepEqual((await fs.readdir(playRoot)).filter((name) => name !== 'finalize_staging'), ['slots']);
  assert.deepEqual(await listSlotIds(root), []);
});

test('(13) a request that names another conversation, another actor or a taken id is refused before the save, the model or a stream is touched', async (t) => {
  const shared = await sharedServer();
  const { root } = shared;
  let modelRequests = 0;
  shared.onModelRequest = (req, res) => {
    modelRequests += 1;
    res.end('{}');
  };
  await shared.openSaves(['slot_001']);
  const slotRoot = resolveSlotProjectRoot(root, 'slot_001');

  const record = (id, characterId, extra = {}) => writeJson(slotRoot, `game_data/logs/conversations/${id}.json`, {
    id, character_id: characterId, source_type: 'field', academy_elapsed_weeks_at_start: 1, messages: [{ role: 'assistant', content: '最初の言葉' }], ...extra
  });
  await record('conv_left', 'character_001');
  await record('conv_now', 'character_002');
  await record('conv_ended', 'character_001', { discarded_after_work_record_id: 'wr_conv_ended' });
  await record('conv_dungeon_dr_7', 'character_001', { source_type: 'dungeon' });
  const statePath = 'game_data/runtime_state.json';
  const state = { ...await readJson(slotRoot, statePath), current_screen: 'interaction', current_interaction_character_id: 'character_002', last_conversation_id: 'conv_now' };
  const watched = [...SLOT_CORE_FILES, ...['conv_left', 'conv_now', 'conv_ended', 'conv_dungeon_dr_7'].map((id) => `game_data/logs/conversations/${id}.json`)];
  const refuses = async (code, requests) => {
    const before = snapshotFiles(slotRoot, watched);
    for (const [pathname, body] of requests) {
      const label = `${pathname} ${JSON.stringify(body)}`;
      const response = await shared.request('POST', pathname, body);
      assert.match(response.headers.get('content-type'), /json/, label);
      assert.deepEqual([response.status, (await response.json()).error_code], [409, code], label);
    }
    assert.deepEqual(snapshotFiles(slotRoot, watched), before);
    assert.equal(modelRequests, 0);
  };
  const onBothRoutes = (pathname, bodies) => [pathname, `${pathname}/stream`].flatMap((route) => bodies.map((body) => [route, body]));

  const departed = (destination, week) => ({
    elapsed_weeks: 1,
    routing_week_progressions: [{
      idempotency_key: `conv_hub:${destination}`,
      conversation_id: 'conv_hub',
      destination_id: destination,
      phase: 'applied',
      route: `academy-${destination}`,
      applied_at: NOW,
      elapsed_weeks: week
    }]
  });

  await writeJson(slotRoot, statePath, { ...state, ...departed('dungeon', 1) });
  await refuses('ROUTING_TURN_CONTEXT_MISMATCH', onBothRoutes('/api/conversation', [
    { id: 'conv_left', character_id: 'character_001', expected_message_count: 1, player_input: 'やあ' },
    { id: 'conv_now', character_id: 'character_001', expected_message_count: 1, player_input: 'やあ' },
    { id: 'conv_now', expected_message_count: 1, player_input: 'やあ' }
  ]));
  await refuses('CONVERSATION_ALREADY_EXISTS', [
    ...onBothRoutes('/api/conversation/opening', ['conv_left', 'conv_now', 'conv_ended'].map((id) => ({ id, character_id: 'character_002' }))),
    ['/api/routing/hub/start', { id: 'conv_ended' }],
    ['/api/dungeon/enter', { seed: 7 }]
  ]);

  const exploredRun = { status: 'active', companion: { character_id: 'character_001', conversation_id: 'conv_dungeon_dr_7' } };
  await writeJson(slotRoot, statePath, { ...state, dungeon_run: exploredRun });
  await refuses('DUNGEON_RUN_ACTIVE', [
    ['/api/interaction/start', { character_id: 'character_002' }],
    ...onBothRoutes('/api/conversation/opening', [{ character_id: 'character_002' }]),
    ...onBothRoutes('/api/conversation', [{ id: 'conv_now', character_id: 'character_002', expected_message_count: 1, player_input: 'やあ' }]),
    ['/api/conversation/end', { conversation_id: 'conv_dungeon_dr_7' }]
  ]);

  // Nothing else starts and no other screen is entered while the run is explored; a run that only awaits its finalize
  // refuses no more than no run does.
  const parametersPath = 'game_data/runtime/player_parameters.json';
  const parameters = await readJson(slotRoot, parametersPath);
  parameters.magic.light.value = 80;
  await writeJson(slotRoot, parametersPath, parameters);
  const starts = [
    ['/api/event-flags/start', { flag_id: 'event.snow_topic_followup.ready' }],
    ['/api/errand/start', { errand_id: 'errand' }],
    ['/api/study-circle/start', { theme_id: 'theme' }],
    ['/api/atelier/conversation/start', { homunculus_id: 'homunculus_001' }],
    ['/api/lounge/enter', {}],
    ['/api/field/move', { location_id: state.current_location_id }],
    ['/api/training/run', { training_id: 'mana_control', random_seed: 1 }],
    ['/api/training/skip', {}],
    ['/api/arena/enter', { mode: 'pair' }],
    ['/api/auction/enter', {}],
    ['/api/routing/hub/start', { id: 'conv_ended' }]
  ];
  await refuses('DUNGEON_RUN_ACTIVE', starts);
  // The lounge and the auction draw from every student.
  const manifest = await readJson(root, runtimePathsManifestFilename);
  await writeJson(root, runtimePathsManifestFilename, { ...manifest, characterContentRoot: path.join(REPO_ROOT, 'content/characters') });
  const answers = async (stateOfRun) => {
    const given = [];
    for (const [pathname, body] of starts) {
      await writeJson(slotRoot, statePath, stateOfRun);
      const response = await shared.request('POST', pathname, body);
      given.push((await response.json()).error_code ?? response.status);
    }
    return given;
  };
  const past = [400, 'ERRAND_OFFERS_NOT_READY', 'STUDY_CIRCLE_OFFERS_NOT_READY', 'HOMUNCULUS_NOT_ACTIVE', 200, 200, 200, 200, 'no_buddy', 200, 'CONVERSATION_ALREADY_EXISTS'];
  assert.deepEqual(await answers(state), past);
  assert.deepEqual(await answers({ ...state, dungeon_run: { ...exploredRun, pending_finalize: { outcome: 'retreated' } } }), past);

  // The dungeon is entered on the week that departed there, and while no tournament is fought.
  const entries = [['/api/dungeon/enter', { seed: 8 }], ['/api/dungeon/enter', { seed: 8, with_companion: false }]];
  await writeJson(slotRoot, statePath, { ...state, ...departed('dungeon', 1) });
  const arena = await shared.request('POST', '/api/arena/enter', { mode: 'solo' });
  assert.equal(arena.status, 200);
  await refuses('DUNGEON_ENTRY_NOT_THIS_WEEK', entries);
  const strays = [departed('arena', 1), departed('dungeon', 0), { elapsed_weeks: 1, routing_week_progressions: [] }];
  for (const stray of strays) {
    await writeJson(slotRoot, statePath, { ...state, ...stray });
    await refuses('DUNGEON_ENTRY_NOT_THIS_WEEK', entries);
  }

  // A run left on such a week is gone on with from its board, and the week stays spent.
  for (const stray of strays) {
    for (const run of [exploredRun, { ...exploredRun, pending_finalize: { outcome: 'retreated' } }]) {
      await writeJson(slotRoot, statePath, { ...state, ...stray, dungeon_run: run });
      await refuses(stray === strays[0] ? 'PRE_ENTRY_RETURN_CONTENT_ENTERED' : 'PRE_ENTRY_RETURN_PROGRESSION_MISMATCH', [['/api/routing/pre-entry/return', {}]]);
      assert.equal((await (await shared.request('GET', '/api/slots')).json()).dungeon_resume, true);
      const loaded = await loadSaveSlot({ root, slotId: 'slot_001' });
      assert.deepEqual(
        [loaded.state.current_screen, loaded.state.elapsed_weeks, loaded.state.dungeon_run, loaded.routing_week_return],
        ['academy-dungeon', 1, run, { returned: false }]
      );
    }
  }

  // So does the week of an errand, study circle or atelier conversation started on a week that departed elsewhere: the load
  // breaks the conversation off and gives no week back.
  const talk = { conversation_id: 'conv_now', week: 1, started_at: NOW, type_id: 't', title: '題', situation: '机に本が積まれている。', prompt_tail_context: '文脈', condition_text: '条件', reward_money: 1 };
  const talks = {
    routing_active_errand: { ...talk, errand_id: 'errand', location_id: 'library_reading_room', client_character_id: 'character_002', client_display_name: '名' },
    routing_active_study_circle: {
      ...talk, study_circle_id: 't', theme_id: 'theme', theme_name: '題', host_character_id: 'character_002', host_display_name: '名', location_id: 'library_reading_room',
      reward_params: [{ group: 'magic', key: 'light', label: '光', amount: 1 }]
    },
    routing_atelier_active_conversation: { conversation_id: 'conv_now', homunculus_id: 'homunculus_001', display_name: '名', face_id: 'hp_001', week: 1 }
  };
  for (const [key, active] of Object.entries(talks)) {
    await writeJson(slotRoot, statePath, { ...state, ...strays[0], [key]: active });
    await refuses('PRE_ENTRY_RETURN_CONTENT_ENTERED', [['/api/routing/pre-entry/return', {}]]);
    const loaded = await loadSaveSlot({ root, slotId: 'slot_001' });
    assert.deepEqual([loaded.state.current_screen, loaded.state.elapsed_weeks, loaded.state[key], loaded.routing_week_return], ['interaction', 1, undefined, { returned: false }]);
  }
});
