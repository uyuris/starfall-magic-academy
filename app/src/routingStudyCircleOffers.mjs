// Weekly study circle offers: the build-or-load orchestration for the routing "研究会"
// destination's three offers.
//
// GET /api/study-circle reads the runtime_state slot `routing_weekly_study_circle_offers`.
// When it is present AND its week matches the current elapsed_weeks, the persisted three
// offers are returned as-is with no LLM call. Otherwise the offers are (re)generated:
//   1. drawWeeklyStudyCircleSkeletons fixes the deterministic skeleton — three distinct
//      themes, a type drawn from each theme, a unique host each, and a band-rolled per-
//      parameter reward (no LLM).
//   2. per offer, the host's memory materials are read and the offer text
//      (title / situation / motivation) is generated and gated. The three offers are
//      mutually independent, so they run as one bundle through `runIndependentBundle`
//      (bundle concurrency bound in llm/llmConcurrency.mjs); retry stays inside each
//      offer's generation, and the results are assembled in skeleton order regardless of completion order.
//   3. only once ALL three pass the gate is the slot written in one commit.
//
// Any generation or gate failure throws with NOTHING persisted — no partial slot, no
// authored-text fallback, and a stage that exhausts its retries fails the whole set. This is
// the study circle analogue of the errand offer 2-stage gate.

import { validateStudyCircleOfferText } from './llm/studyCircleOffer.mjs';
import { runIndependentBundle } from './llm/llmConcurrency.mjs';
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

// Reads the persisted weekly offers when fresh, otherwise generates, gates, and persists a
// new set on `save` (the save the request was accepted on, captureSave). `memoriesFor(hostCharacterId)` returns the host's raw memory records (or []);
// `personaFor(hostCharacterId)` returns the host persona (name / standing / character
// description / speaking basis) that both the character-fit skeleton and the own-voice appeal
// need; `generateOfferText({ type, hostDisplayName, persona, memories })` returns the offer
// text candidate (mock or real) — its output is re-gated here so the persisted set is always
// validator-clean regardless of provider. Returns { week, offers, generated }.
export async function buildOrLoadWeeklyStudyCircleOffers({
  save,
  catalog,
  definitions,
  memoriesFor,
  personaFor,
  generateOfferText
} = {}) {
  if (typeof memoriesFor !== 'function') throw new Error('memoriesFor is required');
  if (typeof personaFor !== 'function') throw new Error('personaFor is required');
  if (typeof generateOfferText !== 'function') throw new Error('generateOfferText is required');
  const api = save.storage;

  const state = await api.readJson(RUNTIME_STATE_PATH);
  const week = currentWeek(state);
  const existing = readWeeklyStudyCircleOffers(state);
  if (existing && existing.week === week) {
    return { week: existing.week, offers: existing.offers, generated: false };
  }

  const { skeletons } = drawWeeklyStudyCircleSkeletons({ state, catalog, definitions });

  // Every host's memories and persona are read before any generation starts: nothing is read once it has begun. The
  // persona (name / standing / character description / speaking basis) drives both the character-fit skeleton and the
  // own-voice appeal. The offer/appeal prompt builders are the gate on their required fields, so it is passed through as
  // resolved.
  const resolvedSkeletons = await Promise.all(skeletons.map(async (skeleton) => ({
    skeleton,
    memories: await memoriesFor(skeleton.host_character_id),
    persona: await personaFor(skeleton.host_character_id)
  })));

  // One bundle item = one offer (structured → chat, each stage retried on its own); results land in skeleton order.
  const offers = await runIndependentBundle(resolvedSkeletons, { run: async ({ skeleton, memories, persona }) => {
    // Gate violations are retried per stage inside generateStudyCircleOfferText; whatever it
    // throws ends this fetch.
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
      appeal: text.appeal,
      condition_text: skeleton.condition_text,
      reward_params: skeleton.reward_params,
      reward_money: skeleton.reward_money,
      venue: skeleton.venue,
      host_character_id: skeleton.host_character_id,
      host_display_name: skeleton.host_display_name
    };
  } });

  const persisted = validateWeeklyStudyCircleOffers({ week, offers });

  // Atomic commit: in one save section, re-read the freshest state and write the whole slot once, only after all three
  // offers passed the gate above. Offers the save already holds for the week stand (the same week can be generated again
  // after it was given back and spent anew), and a save that is no longer on the week keeps what it has.
  return await save.commit(async () => {
    const latest = await api.readJson(RUNTIME_STATE_PATH);
    if (currentWeek(latest) !== week) throw save.supersededError(`the save left week ${week} while its study circle offers were being generated`);
    const standing = readWeeklyStudyCircleOffers(latest);
    if (standing && standing.week === week) return { week: standing.week, offers: standing.offers, generated: false };
    await api.writeJson(RUNTIME_STATE_PATH, {
      ...latest,
      [ROUTING_WEEKLY_STUDY_CIRCLE_OFFERS_STATE_KEY]: persisted
    });
    return { week: persisted.week, offers: persisted.offers, generated: true };
  });
}
