import { newGameActivePlayMode, ROUTING_HUB_SCREEN } from '../playMode.mjs';
import { isDegradedSlotError, readSaveSlotActivePlayMode, readSaveSlotRuntimeState } from '../saveLoad.mjs';
import { isInFlightGraduationPhase2 } from '../graduationEnding.mjs';
import { buildRoutingPersonaVisualSummary } from '../routingPersonaVisual.mjs';
import { ROUTING_PERSONA_CHARACTER_ID } from '../routingPersona.mjs';
import { routingDestinationNames } from './routingHubApi.mjs';

// The persisted current_screen an in-flight graduation phase 2 holds on entry: the daytime event screen. Any other
// screen under the in-flight predicate is a data-integrity error (fail-fast), never silently coerced to a default.
const GRADUATION_PHASE2_ENTRY_SCREEN = 'interaction';

// The load/slots entry contract for re-entering an in-flight graduation phase 2 conversation. Null when the
// slot is not mid-phase-2. When present, the frontend branches into the phase-2 conversation (instead of the hub /
// post-content landing) from the preserved entry state. The 案内人 (lina) re-enters on the terrace without a hub start,
// so her contract carries what a hub start would have answered for it: the routing persona visual and the destination
// names (routing_destinations). A selectable roster partner (a character_### guide selection) resolves through
// the roster and carries neither.
async function resolveGraduationPhase2Reentry({ root, state, activePlayMode }) {
  if (!isInFlightGraduationPhase2(state)) return null;
  const characterId = String(state.current_interaction_character_id ?? '').trim();
  if (!characterId) {
    throw new Error('in-flight graduation phase 2 is missing current_interaction_character_id');
  }
  const screen = state.current_screen;
  if (screen !== GRADUATION_PHASE2_ENTRY_SCREEN) {
    throw new Error(`in-flight graduation phase 2 has an unexpected entry screen: ${screen}`);
  }
  const isGuidePersona = characterId === ROUTING_PERSONA_CHARACTER_ID;
  const reentry = {
    character_id: characterId,
    screen,
    last_conversation_id: state.last_conversation_id ?? null,
    is_guide_persona: isGuidePersona
  };
  if (isGuidePersona) {
    reentry.routing_persona_visual = await buildRoutingPersonaVisualSummary({
      root,
      personaVariant: activePlayMode.routing_persona_variant
    });
    reentry.routing_destinations = routingDestinationNames();
  }
  return reentry;
}

// The GET /api/slots top-level routing fields when there is no active save to resume: no active slot at all, or an
// INCOMPATIBLE one, which still lists in incompatible_slots and stays deletable. The play-mode-derived fields are
// explicitly null.
function unresumableActiveSlotRouting({ incompatible }) {
  return {
    active_slot_incompatible: incompatible,
    active_play_mode: null,
    post_content_screen: null,
    graduation_phase2_reentry: null
  };
}

// The screen routing for a new game: a uniformly-random persona variant. The returned active_play_mode carries that
// fresh variant so the caller persists exactly what it routed on; a new game never re-enters an in-flight graduation
// phase 2.
export function resolveNewGameScreenRouting({ random = Math.random } = {}) {
  return {
    active_play_mode: newGameActivePlayMode(random),
    post_content_screen: ROUTING_HUB_SCREEN,
    graduation_phase2_reentry: null
  };
}

export async function resolveSlotPlayModeScreenRouting({ root, slotId }) {
  const activePlayMode = await readSaveSlotActivePlayMode({ root, slotId });
  const state = await readSaveSlotRuntimeState({ root, slotId });
  return {
    active_play_mode: activePlayMode,
    post_content_screen: ROUTING_HUB_SCREEN,
    graduation_phase2_reentry: await resolveGraduationPhase2Reentry({ root, state, activePlayMode })
  };
}

// The GET /api/slots top-level active-slot routing contract. An absent active slot has
// nothing to resume. A present active slot is resolved from its persisted play mode; if that slot is
// degraded (one of the closed compatibility errors), it returns the incompatible contract with the routing
// fields null and resume disabled, instead of bricking the whole listing. Any non-degraded throw
// propagates unchanged (fail-fast preserved). The returned object always carries active_slot_incompatible.
export async function resolveActiveSlotPlayModeScreenRouting({ root, activeSlotId }) {
  if (!activeSlotId) return unresumableActiveSlotRouting({ incompatible: false });
  try {
    return {
      active_slot_incompatible: false,
      ...await resolveSlotPlayModeScreenRouting({ root, slotId: activeSlotId })
    };
  } catch (error) {
    if (!isDegradedSlotError(error)) throw error;
    return unresumableActiveSlotRouting({ incompatible: true });
  }
}
