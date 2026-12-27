// The save's own random seed (runtime_state.play_seed): made once when the save is created and never changed after. Every
// week-fixed draw (errands, study circles, auction, arena, lounge, material rotation, shop bargain, forest thanks,
// workshop) derives from it, so two saves meet different weeks while one save's week always comes out the same.

import { createHash, randomBytes } from 'node:crypto';

export const PLAY_SEED_STATE_KEY = 'play_seed';
export const PLAY_SEED_INVALID_ERROR_CODE = 'slot_play_seed_invalid';

const PLAY_SEED_BYTES = 16;
// The seeds createRng tells apart: 1..2147483646.
const DRAW_SEED_COUNT = 2147483646;
const PLAY_SEED_PATTERN = /^[0-9a-f]{32}$/;

export function createPlaySeed() {
  return randomBytes(PLAY_SEED_BYTES).toString('hex');
}

// A missing or malformed seed makes the save a degraded slot (saveLoad.mjs DEGRADED_SLOT_ERROR_CODES).
export function assertPlaySeed(value) {
  if (typeof value !== 'string' || !PLAY_SEED_PATTERN.test(value)) {
    const error = new Error(`play seed must be ${PLAY_SEED_BYTES * 2} lowercase hex characters: ${JSON.stringify(value)}`);
    error.statusCode = 400;
    error.errorCode = PLAY_SEED_INVALID_ERROR_CODE;
    throw error;
  }
  return value;
}

export function readPlaySeed(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('runtime state is required to read the play seed');
  return assertPlaySeed(state[PLAY_SEED_STATE_KEY]);
}

// The numeric seed (for createRng / deriveSeed) of one draw: `salt` names the draw, `index` its week or cycle. The three
// are hashed together, so neighbouring weeks and different draws of one save are independent of each other.
export function playDrawSeed({ playSeed, salt, index }) {
  assertPlaySeed(playSeed);
  if (typeof salt !== 'string' || !salt) throw new Error('play draw salt must be a non-empty string');
  if (!Number.isInteger(index) || index < 0) throw new Error(`play draw index must be a non-negative integer: ${index}`);
  return 1 + (createHash('sha256').update(`${playSeed}|${salt}|${index}`).digest().readUIntBE(0, 6) % DRAW_SEED_COUNT);
}
