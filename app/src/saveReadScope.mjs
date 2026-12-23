import { AsyncLocalStorage } from 'node:async_hooks';

// The shared reads of a play area's saves. A request reads the saves inside a scope; scopes run beside each other, and
// what takes a save away from under them (a slot load, a new game, a slot deletion) runs alone, once every scope open
// before it has let go. Scopes that arrive meanwhile wait for it, so later reads never keep it waiting.
//
// A scope lets go while its request waits for something other than the save: the request body, a model's answer, another
// request's generation (runOutsideSaveReads). A request that ends up holding a conversation is waited for by that hold,
// so it gives its scope up for good (leaveSaveReads).
//
// Opening, letting go and taking back are counter operations in this process's memory.

// The play areas being read or waiting to be, by play root: { reading, drained, opened }. `reading` counts the scopes
// holding the area, `drained` resolves the wait of the work that closed it, `opened` is the promise its arrivals wait on.
const areas = new Map();

// The scope of the current call chain: { areaRoot, assertCurrent, held, outside, left }. `outside` counts the branches
// of the request waiting outside it.
const scopes = new AsyncLocalStorage();

function areaOf(areaRoot) {
  let area = areas.get(areaRoot);
  if (!area) {
    area = { reading: 0, drained: null, opened: null };
    areas.set(areaRoot, area);
  }
  return area;
}

function forgetIdleArea(areaRoot, area) {
  if (area.reading === 0 && area.opened === null && areas.get(areaRoot) === area) areas.delete(areaRoot);
}

function letGo(scope) {
  if (!scope.held) return;
  scope.held = false;
  const area = areas.get(scope.areaRoot);
  area.reading -= 1;
  if (area.reading === 0) area.drained?.();
  forgetIdleArea(scope.areaRoot, area);
}

// Takes hold of the area once nothing closes it, unless the scope no longer wants it by then.
async function takeHold(scope) {
  while (areas.get(scope.areaRoot)?.opened) await areas.get(scope.areaRoot).opened;
  if (scope.left || scope.held || scope.outside > 0) return;
  areaOf(scope.areaRoot).reading += 1;
  scope.held = true;
}

// Runs `work` as a scope of the play area. `accept` is called once the scope holds the area and returns the check that
// throws when the save open at that moment was left.
export async function runSaveReads({ areaRoot, accept }, work) {
  const scope = { areaRoot, assertCurrent: null, held: false, outside: 0, left: false };
  await takeHold(scope);
  try {
    scope.assertCurrent = accept();
    return await scopes.run(scope, work);
  } finally {
    scope.left = true;
    letGo(scope);
  }
}

// From here on the scope refuses with `assertCurrent`, the check of the save handle its request works on.
export function refuseSaveReadsWith({ areaRoot, assertCurrent }) {
  const scope = scopes.getStore();
  if (scope && scope.areaRoot === areaRoot) scope.assertCurrent = assertCurrent;
}

// Gives the scope of the current request up for good.
export function leaveSaveReads() {
  const scope = scopes.getStore();
  if (!scope) return;
  scope.left = true;
  letGo(scope);
}

async function comeBack(scope) {
  scope.outside -= 1;
  if (scope.outside === 0 && !scope.left) await takeHold(scope);
}

// Runs `work`, which reads no save, with the scope of the current request let go, and takes it back afterwards. When the
// save was left meanwhile, its refusal is thrown in place of the result; a failure of `work` stays the failure. With
// several branches outside at once, the last one back takes the scope.
export async function runOutsideSaveReads(work) {
  const scope = scopes.getStore();
  if (!scope || scope.left) return await work();
  scope.outside += 1;
  letGo(scope);
  let result;
  try {
    result = await work();
  } catch (error) {
    await comeBack(scope);
    throw error;
  }
  await comeBack(scope);
  if (!scope.left) {
    try {
      scope.assertCurrent();
    } catch (error) {
      letGo(scope);
      throw error;
    }
  }
  return result;
}

// Runs `read`, one read of the save `assertCurrent` belongs to. While another branch of the request has let the scope go,
// the read is a scope of its own.
export async function runSaveRead({ assertCurrent }, read) {
  const scope = scopes.getStore();
  if (!scope || scope.left || scope.held) return await read();
  return await runSaveReads({
    areaRoot: scope.areaRoot,
    accept: () => {
      assertCurrent();
      return assertCurrent;
    }
  }, read);
}

// Waiting for the reads or the holds of a play area from inside one of its scopes would wait for itself.
export function assertOutsideSaveReads() {
  if (scopes.getStore()?.held) throw new Error('a request that reads the save cannot wait for the reads of the save to end');
}

// Runs `work` once every scope holding the area has let go, keeping new ones waiting until it settles.
export async function runAfterSaveReads({ areaRoot }, work) {
  assertOutsideSaveReads();
  while (areas.get(areaRoot)?.opened) await areas.get(areaRoot).opened;
  const area = areaOf(areaRoot);
  let open;
  area.opened = new Promise((resolve) => { open = resolve; });
  try {
    if (area.reading > 0) {
      await new Promise((resolve) => { area.drained = resolve; });
      area.drained = null;
    }
    return await work();
  } finally {
    area.opened = null;
    forgetIdleArea(areaRoot, area);
    open();
  }
}
