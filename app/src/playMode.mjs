// The one play mode of the game: the player starts each week at the 案内人's hub and is routed to a destination. A save
// records it as play_mode, and a save that records anything else is not loadable.
export const ROUTING_PLAY_MODE = 'routing';
export const ROUTING_PERSONA_VARIANTS = Object.freeze(['fallen_star', 'bureau_apprentice', 'dethroned_constellation', 'scale_arbiter', 'pool_cat', 'far_side_sister', 'eclipse_shadow', 'hourglass_grain', 'star_egg_keeper', 'stardust_sweeper']);
// The screen every content returns to: the 案内人's hub.
export const ROUTING_HUB_SCREEN = 'interaction';

export function validateRoutingPersonaVariant(value) {
  if (!ROUTING_PERSONA_VARIANTS.includes(value)) {
    throw new Error(`routing persona variant must be one of: ${ROUTING_PERSONA_VARIANTS.join(', ')}`);
  }
  return value;
}

// Picks one routing persona variant uniformly at random from the closed set. `random` returns a float in
// [0, 1) (Math.random by default); the index is floored and clamped to the last variant so a random() of
// exactly 1 (out of contract) still maps in-range rather than reading past the end. Injectable for
// deterministic tests.
export function chooseRandomRoutingPersonaVariant(random = Math.random) {
  const index = Math.min(ROUTING_PERSONA_VARIANTS.length - 1, Math.floor(random() * ROUTING_PERSONA_VARIANTS.length));
  return ROUTING_PERSONA_VARIANTS[index];
}

// The active play mode of a new game: routing with a persona variant drawn uniformly at random.
export function newGameActivePlayMode(random = Math.random) {
  return { mode: ROUTING_PLAY_MODE, routing_persona_variant: chooseRandomRoutingPersonaVariant(random) };
}

// A request that plays the game needs a loadable save to be active. The server resolves a request without one to a mode
// of null, which is refused here before anything is read or written.
export function assertRoutingPlayMode(activePlayMode, label) {
  if (!activePlayMode || typeof activePlayMode !== 'object') throw new Error('activePlayMode is required');
  if (activePlayMode.mode === ROUTING_PLAY_MODE) return activePlayMode;
  const error = new Error(`${label} requires a loadable active save. Start a new game or load a valid save slot.`);
  error.statusCode = 409;
  error.errorCode = 'ROUTING_MODE_REQUIRED';
  throw error;
}
