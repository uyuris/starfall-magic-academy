import { ROUTING_PERSONA_CHARACTER_ID } from './routingFinalizeClient.js';
import { validateAtelierParameters } from './atelierArrivalClient.js';

// The persisted current_screen an in-flight graduation phase 2 conversation holds on entry: the daytime event surface.
// Any other value is a data-integrity error (fail-fast), never coerced to a default.
export const GRADUATION_PHASE2_REENTRY_SCREEN = 'interaction';

const HOMUNCULUS_ID_PATTERN = /^homunculus_\d{3}$/;

function requiredString(value, label) {
  if (typeof value !== 'string' || value === '') throw new Error(`${label} must be a non-empty string: ${JSON.stringify(value)}`);
  return value;
}

// The atelier a graduation with one of its children is held in ({ homunculus: { homunculus_id, display_name, visual_set_id,
// face_url, parameters }, locationName, visibleSituation }), or null when the partner is anyone else. The server sends it
// iff the partner is a child: on the guide selection's graduation_ending and on the re-entry contract alike.
export function parseGraduationAtelier({ characterId, atelier, source }) {
  const isChild = HOMUNCULUS_ID_PATTERN.test(characterId);
  if (isChild !== (atelier !== undefined)) {
    throw new Error(`${source}: atelier must be present iff the graduation partner is a homunculus (partner ${JSON.stringify(characterId)}, atelier ${JSON.stringify(atelier)})`);
  }
  if (!isChild) return null;
  const child = atelier?.homunculus;
  if (child?.homunculus_id !== characterId) {
    throw new Error(`${source}: atelier.homunculus must be the graduation partner ${characterId}: ${JSON.stringify(atelier)}`);
  }
  return {
    homunculus: {
      homunculus_id: characterId,
      display_name: requiredString(child.display_name, `${source}: atelier.homunculus.display_name`),
      visual_set_id: requiredString(child.visual_set_id, `${source}: atelier.homunculus.visual_set_id`),
      face_url: requiredString(child.face_url, `${source}: atelier.homunculus.face_url`),
      parameters: validateAtelierParameters(child.parameters, `${source}: atelier.homunculus.parameters`)
    },
    locationName: requiredString(atelier.location_name, `${source}: atelier.location_name`),
    visibleSituation: requiredString(atelier.visible_situation, `${source}: atelier.visible_situation`)
  };
}

// Read + validate the in-flight graduation phase-2 re-entry contract carried on a POST /api/slots/load or
// GET /api/slots response (server/playModeRouting.mjs resolveGraduationPhase2Reentry). Returns null when the
// slot is not mid-phase-2 (the frontend then follows the ordinary hub / post-content landing). A present
// contract is fully shape-checked with no silent / default fallback: character_id (non-empty string), screen
// ('interaction'), last_conversation_id (non-empty string | null), is_guide_persona (boolean that must equal
// character_id === the routing persona id), and routing_persona_visual present iff the guide persona (the
// backend attaches the persona summary only for the 案内人 / lina phase 2), and atelier present iff the partner is a child
// of the atelier (parseGraduationAtelier; returned parsed, null for every other partner). A missing or malformed field is a real contract violation and throws — it is never read as non-phase-2.
export function parseGraduationPhase2Reentry(result, source) {
  const reentry = result?.graduation_phase2_reentry;
  if (reentry === null || reentry === undefined) return null;
  if (typeof reentry !== 'object') {
    throw new Error(`${source}: graduation_phase2_reentry must be an object or null: ${JSON.stringify(reentry)}`);
  }
  const { character_id, screen, last_conversation_id, is_guide_persona, routing_persona_visual } = reentry;
  if (typeof character_id !== 'string' || character_id === '') {
    throw new Error(`${source}: graduation_phase2_reentry.character_id must be a non-empty string: ${JSON.stringify(character_id)}`);
  }
  if (screen !== GRADUATION_PHASE2_REENTRY_SCREEN) {
    throw new Error(`${source}: graduation_phase2_reentry.screen must be ${JSON.stringify(GRADUATION_PHASE2_REENTRY_SCREEN)}: ${JSON.stringify(screen)}`);
  }
  if (last_conversation_id !== null && (typeof last_conversation_id !== 'string' || last_conversation_id === '')) {
    throw new Error(`${source}: graduation_phase2_reentry.last_conversation_id must be a non-empty string or null: ${JSON.stringify(last_conversation_id)}`);
  }
  if (typeof is_guide_persona !== 'boolean') {
    throw new Error(`${source}: graduation_phase2_reentry.is_guide_persona must be a boolean: ${JSON.stringify(is_guide_persona)}`);
  }
  if (is_guide_persona !== (character_id === ROUTING_PERSONA_CHARACTER_ID)) {
    throw new Error(`${source}: graduation_phase2_reentry.is_guide_persona must equal character_id === ${JSON.stringify(ROUTING_PERSONA_CHARACTER_ID)}: ${JSON.stringify(reentry)}`);
  }
  const hasVisual = routing_persona_visual !== undefined;
  if (is_guide_persona && !hasVisual) {
    throw new Error(`${source}: guide-persona graduation_phase2_reentry is missing routing_persona_visual: ${JSON.stringify(reentry)}`);
  }
  if (!is_guide_persona && hasVisual) {
    throw new Error(`${source}: non-guide graduation_phase2_reentry must not carry routing_persona_visual: ${JSON.stringify(reentry)}`);
  }
  return { ...reentry, atelier: parseGraduationAtelier({ characterId: character_id, atelier: reentry.atelier, source: `${source}: graduation_phase2_reentry` }) };
}
