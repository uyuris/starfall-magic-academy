// Whether the save stands on a dungeon run being explored. This is the one definition: every request that starts, goes on
// with or ends something else asks here.

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

// While a dungeon run is explored, the save stands on the run: no other conversation starts, goes on or ends and no other
// screen is entered until the run does. A run that has ended and only awaits its finalize refuses nothing, since the
// player is back at the hub by then.
export function assertNoDungeonExploration(state) {
  const run = state.dungeon_run ?? null;
  if (run === null || run.pending_finalize) return;
  const error = new Error('a dungeon run is being explored');
  error.statusCode = 409;
  error.errorCode = 'DUNGEON_RUN_ACTIVE';
  throw error;
}

// `storage` for work that reads the runtime state itself: `judge` is given every state it reads and throws to refuse it,
// so the work gets no further than that read, and nothing is read twice.
export function storageJudgingRuntimeState(storage, judge) {
  return {
    ...storage,
    async readJson(relativePath) {
      const value = await storage.readJson(relativePath);
      if (relativePath === RUNTIME_STATE_PATH) judge(value);
      return value;
    }
  };
}

export function storageRefusingDungeonExploration(storage) {
  return storageJudgingRuntimeState(storage, assertNoDungeonExploration);
}
