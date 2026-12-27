// Weekly study circle offers: how the three offers of the routing "研究会" destination are drawn, written and saved.
//
// GET /api/study-circle follows them through server/weeklyOfferProgress.mjs, which drives the steps given here:
//   1. open reads the runtime_state slot `routing_weekly_study_circle_offers`. Offers of the current week stand as they
//      are, with no LLM call. Otherwise drawWeeklyStudyCircleSkeletons fixes the deterministic skeleton — three distinct
//      themes, a type drawn from each theme, a unique host each, and a band-rolled per-parameter reward (no LLM) — and
//      each host's materials are read.
//   2. generate writes one offer's text (title / situation / motivation / location_id / appeal) and gates it. The offers are made one
//      after the other in skeleton order; retry stays inside each stage of an offer's generation.
//   3. persist writes the slot in one commit, only once ALL three passed the gate.
//
// Any generation or gate failure throws with NOTHING persisted — no partial slot and no authored-text fallback. This is
// the study circle analogue of the errand offer 2-stage gate.

import { validateStudyCircleOfferText } from './llm/studyCircleOffer.mjs';
import { runIndependentBundle } from './llm/llmConcurrency.mjs';
import { readSpeechSamples } from './llm/speechSamples.mjs';
import {
  ROUTING_WEEKLY_STUDY_CIRCLE_OFFERS_STATE_KEY,
  drawWeeklyStudyCircleSkeletons,
  readWeeklyStudyCircleOffers,
  validateWeeklyStudyCircleOffers
} from './routingStudyCircle.mjs';

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

function currentWeek(state) {
  const week = state?.elapsed_weeks;
  if (!Number.isInteger(week) || week < 0) {
    throw new Error('runtime_state.elapsed_weeks must be a non-negative integer');
  }
  return week;
}

// The steps of the offers of `week` on `save` (the save the request was accepted on, captureSave).
// `memoriesFor(hostCharacterId)` returns the host's raw memory records (or []); `personaFor(hostCharacterId)` returns the
// host persona (name / standing / character description / speaking basis) that both the character-fit skeleton and the
// own-voice appeal need; `generateOfferText({ type, hostDisplayName, persona, memories })` returns the offer text candidate
// (mock or real) — its output is re-gated here so the persisted set is always validator-clean regardless of provider.
export function weeklyStudyCircleOfferSteps({ save, week, catalog, definitions, memoriesFor, personaFor, generateOfferText } = {}) {
  if (typeof memoriesFor !== 'function') throw new Error('memoriesFor is required');
  if (typeof personaFor !== 'function') throw new Error('personaFor is required');
  if (typeof generateOfferText !== 'function') throw new Error('generateOfferText is required');
  return {
    open: () => openWeek({ save, week, catalog, definitions, memoriesFor, personaFor }),
    generate: (item) => generateOffer({ item, generateOfferText }),
    persist: (offers) => persistOffers({ save, week, offers })
  };
}

async function openWeek({ save, week, catalog, definitions, memoriesFor, personaFor }) {
  const api = save.storage;
  const state = await api.readJson(RUNTIME_STATE_PATH);
  if (currentWeek(state) !== week) throw save.supersededError(`the save left week ${week} before its study circle offers were read`);
  const existing = readWeeklyStudyCircleOffers(state);
  if (existing && existing.week === week) return { standing: existing.offers };

  const { skeletons } = drawWeeklyStudyCircleSkeletons({ state, catalog, definitions });

  // Every host's memories and persona are read before any generation starts: nothing is read once it has begun. The
  // persona (name / standing / character description / speaking basis) drives both the character-fit skeleton and the
  // own-voice appeal. The offer/appeal prompt builders are the gate on their required fields, so it is passed through as
  // resolved.
  const items = await Promise.all(skeletons.map(async (skeleton) => ({
    skeleton,
    memories: await memoriesFor(skeleton.host_character_id),
    persona: {
      ...await personaFor(skeleton.host_character_id),
      speech_samples: await readSpeechSamples({ storage: api, actorId: skeleton.host_character_id })
    }
  })));

  return { standing: null, items };
}

async function generateOffer({ item, generateOfferText }) {
  const { skeleton, memories, persona } = item;
  // A bundle of one: the offer takes a bundle slot, so a request slot stays free of it for the conversation main line.
  const [offer] = await runIndependentBundle([item], { run: async () => {
    // Gate violations are retried per stage inside generateStudyCircleOfferText; whatever it
    // throws ends the run.
    const text = validateStudyCircleOfferText(await generateOfferText({
      type: { id: skeleton.type_id, name: skeleton.name, scene_brief: skeleton.scene_brief, condition_text: skeleton.condition_text },
      hostDisplayName: skeleton.host_display_name,
      persona,
      memories
    }));
    return {
      study_circle_id: skeleton.study_circle_id,
      type_id: skeleton.type_id,
      theme_id: skeleton.theme_id,
      theme_name: skeleton.theme_name,
      title: text.title,
      situation: text.situation,
      motivation: text.motivation,
      location_id: text.location_id,
      appeal: text.appeal,
      condition_text: skeleton.condition_text,
      reward_params: skeleton.reward_params,
      reward_money: skeleton.reward_money,
      host_character_id: skeleton.host_character_id,
      host_display_name: skeleton.host_display_name
    };
  } });
  return offer;
}

async function persistOffers({ save, week, offers }) {
  const api = save.storage;
  const persisted = validateWeeklyStudyCircleOffers({ week, offers });

  // Atomic commit: in one save section, re-read the freshest state and write the whole slot once, only after all three
  // offers passed the gate above. Offers the save already holds for the week stand (the same week can be generated again
  // after it was given back and spent anew), and a save that is no longer on the week keeps what it has.
  await save.commit(async () => {
    const latest = await api.readJson(RUNTIME_STATE_PATH);
    if (currentWeek(latest) !== week) throw save.supersededError(`the save left week ${week} while its study circle offers were being generated`);
    const standing = readWeeklyStudyCircleOffers(latest);
    if (standing && standing.week === week) return;
    await api.writeJson(RUNTIME_STATE_PATH, {
      ...latest,
      [ROUTING_WEEKLY_STUDY_CIRCLE_OFFERS_STATE_KEY]: persisted
    });
  });
}
