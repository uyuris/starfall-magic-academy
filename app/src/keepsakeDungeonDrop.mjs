// The keepsake (学園生ゆかりの品) dungeon acquisition seam: a routing kept run (踏破/撤退) that reached
// KEEPSAKE_DUNGEON_MIN_FLOOR or deeper may yield one keepsake. The roll is deterministic per run seed through its
// own namespace, so it never touches the generation / combat / material-drop / warm-egg streams. A hit picks one
// keepsake among those the player does not hold and whose event is not completed; at most one keepsake per run.
// The grant goes through the ordinary additive inventory grant.
//
// Each keepsake opens exactly one event: the event definition that is auto-ready and requires that keepsake in
// the inventory. That pairing is read from event_flags.json; a keepsake with no such event, or with more than
// one, is a broken definition set and throws.

import { createRng, deriveSeed } from './dungeon/dungeonRng.mjs';
import { grantInventoryRewards, loadInventory, loadKeepsakeItemDefinitions } from './economy.mjs';
import { loadEventFlags } from './eventFlags.mjs';
import { createStorageApi } from './storage.mjs';

export const KEEPSAKE_DUNGEON_MIN_FLOOR = 7;
export const KEEPSAKE_DUNGEON_CHANCE = 0.1;
// A distinct seed namespace so this roll never collides with the other per-run streams (the warm egg uses 820000).
const KEEPSAKE_DUNGEON_SEED_NAMESPACE = 830000;

function keepsakeEventFor(itemId, eventFlags) {
  const events = eventFlags.flags.filter((flag) => flag.auto_ready_when_prerequisites_met === true
    && flag.required_inventory_items.some((required) => required.item_id === itemId));
  if (events.length !== 1) {
    throw new Error(`keepsake must open exactly one auto-ready event: ${itemId} (found ${events.length})`);
  }
  const [event] = events;
  if (!event.completed_flag_id) throw new Error(`keepsake event must define completed_flag_id: ${event.id}`);
  return event;
}

// The keepsake definitions a hit may hand out: not held now, and whose event is not completed. File order.
async function eligibleKeepsakes({ root }) {
  if (!root) throw new Error('root is required');
  const [keepsakes, eventFlags, inventory, state] = await Promise.all([
    loadKeepsakeItemDefinitions({ root }),
    loadEventFlags({ root }),
    loadInventory({ root }),
    createStorageApi({ root }).readJson('game_data/runtime_state.json')
  ]);
  const globalFlags = state.global_flags ?? {};
  return keepsakes.filter((keepsake) => {
    const event = keepsakeEventFor(keepsake.item_id, eventFlags);
    const held = inventory.items.some((item) => item.item_id === keepsake.item_id);
    return !held && globalFlags[event.completed_flag_id] !== true;
  });
}

export async function eligibleKeepsakeItemIds({ root }) {
  return (await eligibleKeepsakes({ root })).map((keepsake) => keepsake.item_id);
}

// The depth gate and the chance, from the run seed and the floor reached alone. Returns { rolled, hit, rng } — the rng
// has drawn the chance and is the one a hit picks from. Reads and writes nothing.
function rollKeepsake({ runSeed, floorReached }) {
  if (!Number.isInteger(floorReached) || floorReached < 1) throw new Error(`floorReached must be a positive integer: ${floorReached}`);
  if (floorReached < KEEPSAKE_DUNGEON_MIN_FLOOR) return { rolled: false, hit: false, rng: null };
  const rng = createRng(deriveSeed(runSeed, KEEPSAKE_DUNGEON_SEED_NAMESPACE));
  return { rolled: true, hit: rng.next() < KEEPSAKE_DUNGEON_CHANCE, rng };
}

// Whether a kept routing run with this seed and depth will hit the keepsake roll — the same gate and chance
// awardDungeonKeepsake draws, computed purely so a held run end can foresee it before its finalize draws it.
// A hit may still hand nothing out when no keepsake is eligible at the draw.
export function dungeonKeepsakeRollHits({ runSeed, floorReached }) {
  return rollKeepsake({ runSeed, floorReached }).hit;
}

// Rolls and grants the keepsake for one kept routing run. The caller decides routing / kept; this function owns
// the depth gate, the chance, and the pick. Returns { rolled, hit, keepsake } — rolled=false below the depth gate,
// hit=false on a miss, keepsake=null when nothing was handed out (miss, or a hit with no eligible keepsake left), and
// otherwise the granted keepsake's { item_id, name, icon } exactly as its definition states them.
export async function awardDungeonKeepsake({ root, runSeed, floorReached }) {
  if (!root) throw new Error('root is required');
  const { rolled, hit, rng } = rollKeepsake({ runSeed, floorReached });
  if (!hit) return { rolled, hit, keepsake: null };
  const candidates = await eligibleKeepsakes({ root });
  if (candidates.length === 0) return { rolled, hit, keepsake: null };
  const { item_id, name, icon } = rng.pick(candidates);
  await grantInventoryRewards({ root, rewards: [{ item_id, quantity: 1 }] });
  return { rolled, hit, keepsake: { item_id, name, icon } };
}
