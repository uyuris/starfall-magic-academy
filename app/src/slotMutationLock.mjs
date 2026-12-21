import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

const tailsByRoot = new Map();
const heldRootsStorage = new AsyncLocalStorage();

function normalizeLockRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('withSlotMutationLock requires a non-empty string root');
  }
  return path.resolve(root);
}

// Serializes save-slot mutations per resolved root in FIFO order.
// - Reentrant calls for the same root inside the same async execution context pass through
//   without deadlocking (so HTTP routes and domain functions can both guard the same root).
// - Nested calls for a different root acquire that root's own queue.
// - Uncontested calls start immediately with zero wait, and the Map entry is deleted when
//   the last queued caller finishes (no key leak).
// - Errors from fn() always release the lock in finally and propagate unchanged.
export async function withSlotMutationLock(root, fn) {
  const key = normalizeLockRoot(root);
  if (typeof fn !== 'function') {
    throw new TypeError('withSlotMutationLock requires a function');
  }

  const heldRoots = heldRootsStorage.getStore();
  if (heldRoots?.has(key)) {
    return await fn();
  }

  const previous = tailsByRoot.get(key) ?? null;
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  tailsByRoot.set(key, current);

  if (previous) {
    await previous;
  }

  try {
    const nextHeld = new Set(heldRoots);
    nextHeld.add(key);
    return await heldRootsStorage.run(nextHeld, fn);
  } finally {
    if (tailsByRoot.get(key) === current) {
      tailsByRoot.delete(key);
    }
    release();
  }
}
