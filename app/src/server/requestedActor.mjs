import { isSelectableCharacterId } from '../characterCatalog.mjs';
import { isHomunculusIdFormat } from '../companionRoster.mjs';
import { isCreatureId } from '../creatureCatalog.mjs';
import { loadHomunculiSurface } from '../homunculusSurface.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from '../routingPersona.mjs';
import { captureSave } from './conversationTurnExclusion.mjs';
import { requestInputError } from './httpHelpers.mjs';

function unknownActorError(characterId) {
  return requestInputError(`unknown dialogue actor: ${JSON.stringify(characterId)}`, 'invalid_character_id');
}

function assertActorId(characterId) {
  const known = typeof characterId === 'string' && characterId === characterId.trim()
    && (characterId === ROUTING_PERSONA_CHARACTER_ID || isSelectableCharacterId(characterId) || isCreatureId(characterId)
      || isHomunculusIdFormat(characterId));
  if (!known) throw unknownActorError(characterId);
}

// The actor a request names; without one it is the guide. It reads no save: whether the save knows the actor is for
// assertSaveKnowsActor.
export function requestedActorId(value) {
  if (value === undefined || value === null) return ROUTING_PERSONA_CHARACTER_ID;
  assertActorId(value);
  return value;
}

// Refuses a character_id that names nobody the save knows. The caller says both of what differs between requests:
//   departed              whether a homunculus that has left counts. It still has its conversations and records, but no
//                         conversation is opened with it.
//   acceptsUnmetCreature  whether a creature the save has not met counts.
// The save is read through `storage`, or at `root` when the request holds none.
export async function assertSaveKnowsActor({ root, storage, characterId, departed, acceptsUnmetCreature }) {
  if (typeof departed !== 'boolean' || typeof acceptsUnmetCreature !== 'boolean') {
    throw new Error('assertSaveKnowsActor: departed and acceptsUnmetCreature are required');
  }
  assertActorId(characterId);
  if (isHomunculusIdFormat(characterId)) {
    const { active, nameplates } = await loadHomunculiSurface({ root, storage });
    const known = departed ? [...active, ...nameplates] : active;
    if (!known.some((entry) => entry.homunculus_id === characterId)) throw unknownActorError(characterId);
  } else if (isCreatureId(characterId) && !acceptsUnmetCreature) {
    if (!await hasMetCreature({ storage: storage ?? captureSave({ root }).storage, creatureId: characterId })) throw unknownActorError(characterId);
  }
}

// The first meeting with a creature writes its flags and skills together: a save that holds neither has not met it. One
// that has lost either of them has met it, and the loss is not the request's.
async function hasMetCreature({ storage, creatureId }) {
  return await storage.readJsonIfExists(`game_data/creatures/${creatureId}/flags.json`) !== null
    || await storage.readJsonIfExists(`game_data/creatures/${creatureId}/skills.json`) !== null;
}
