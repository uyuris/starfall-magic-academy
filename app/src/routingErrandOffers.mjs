// Weekly errand offers: how the three offers of the routing "依頼" destination are drawn, written and saved.
//
// GET /api/errand follows them through server/weeklyOfferProgress.mjs, which drives the steps given here:
//   1. open reads the runtime_state slot `routing_weekly_errand_offers`. Offers of the current week stand as they are, with
//      no LLM call. Otherwise drawWeeklyErrandSkeletons fixes the deterministic skeleton — three distinct types, a
//      band-bounded reward each, and a unique client each (no LLM) — and each client's materials are read.
//   2. generate writes one offer's text (title / situation / motivation / location_id / appeal) and gates it. The offers are made one
//      after the other in skeleton order; retry stays inside each stage of an offer's generation.
//   3. persist writes the slot in one commit, only once ALL three passed the gate.
//
// Any generation or gate failure throws with NOTHING persisted — no partial slot and no authored-text fallback. This is
// the errand analogue of the craft naming 2-stage gate.

import { validateErrandOfferText } from './llm/errandOffer.mjs';
import { runIndependentBundle } from './llm/llmConcurrency.mjs';
import { readSpeechSamples } from './llm/speechSamples.mjs';
import {
  ROUTING_WEEKLY_ERRAND_OFFERS_STATE_KEY,
  drawWeeklyErrandSkeletons,
  readWeeklyErrandOffers,
  validateWeeklyErrandOffers
} from './routingErrands.mjs';

const RUNTIME_STATE_PATH = 'game_data/runtime_state.json';

function currentWeek(state) {
  const week = state?.elapsed_weeks;
  if (!Number.isInteger(week) || week < 0) {
    throw new Error('runtime_state.elapsed_weeks must be a non-negative integer');
  }
  return week;
}

function charactersById(characters) {
  if (!Array.isArray(characters)) throw new Error('selectable characters must be an array');
  const byId = new Map();
  for (const character of characters) {
    const id = String(character?.character_id ?? '').trim();
    if (id) byId.set(id, character);
  }
  return byId;
}

// The steps of the offers of `week` on `save` (the save the request was accepted on, captureSave).
// `memoriesFor(clientCharacterId)` returns the client's raw memory records (or []); the client persona (name / standing /
// character description / speaking basis / first person / second person) is read from the passed-in `characters`
// summaries; `generateOfferText({ type, clientDisplayName, persona, memories })` returns the offer text candidate (mock or
// real) — its output is re-gated here so the persisted set is always validator-clean regardless of provider.
export function weeklyErrandOfferSteps({ save, week, catalog, characters, memoriesFor, generateOfferText } = {}) {
  if (typeof memoriesFor !== 'function') throw new Error('memoriesFor is required');
  if (typeof generateOfferText !== 'function') throw new Error('generateOfferText is required');
  return {
    open: () => openWeek({ save, week, catalog, characters, memoriesFor }),
    generate: (item) => generateOffer({ item, generateOfferText }),
    persist: (offers) => persistOffers({ save, week, offers })
  };
}

async function openWeek({ save, week, catalog, characters, memoriesFor }) {
  const api = save.storage;
  const state = await api.readJson(RUNTIME_STATE_PATH);
  if (currentWeek(state) !== week) throw save.supersededError(`the save left week ${week} before its errand offers were read`);
  const existing = readWeeklyErrandOffers(state);
  if (existing && existing.week === week) return { standing: existing.offers };

  const { skeletons } = drawWeeklyErrandSkeletons({ state, catalog, characters });
  const characterById = charactersById(characters);

  // Every skeleton is resolved to its client and the client's memories before any generation starts, so a skeleton
  // naming an unknown client fails before a single LM request is spent, and nothing is read once generation has begun.
  const items = await Promise.all(skeletons.map(async (skeleton) => {
    const character = characterById.get(skeleton.client_character_id);
    if (!character) throw new Error(`errand client is not a selectable character: ${skeleton.client_character_id}`);
    const clientDisplayName = String(character.display_name ?? '').trim();
    if (!clientDisplayName) throw new Error(`errand client has no display name: ${skeleton.client_character_id}`);
    return { skeleton, character, clientDisplayName, memories: await memoriesFor(skeleton.client_character_id), speechSamples: await readSpeechSamples({ storage: api, actorId: skeleton.client_character_id }) };
  }));

  return { standing: null, items };
}

async function generateOffer({ item, generateOfferText }) {
  const { skeleton, character, clientDisplayName, memories, speechSamples } = item;
  // A bundle of one: the offer takes a bundle slot, so a request slot stays free of it for the conversation main line.
  const [offer] = await runIndependentBundle([item], { run: async () => {
    // The persona (name / standing / character description / speaking basis / first person /
    // second person) drives both the character-fit skeleton and the own-voice appeal. The character
    // summary from listSelectableCharacters already carries all seven conversation-persona fields (including
    // the sanitized prompt_description), so this builds the persona from it directly; the
    // offer/appeal prompt builders are the gate on their required fields. Gate violations are
    // retried per stage inside generateErrandOfferText; whatever it throws ends the run.
    const text = validateErrandOfferText(await generateOfferText({
      type: { id: skeleton.type_id, category: skeleton.category, name: skeleton.name, condition_text: skeleton.condition_text },
      clientDisplayName,
      persona: {
        display_name: clientDisplayName,
        school_year: character.school_year,
        identity: character.identity,
        prompt_description: character.prompt_description,
        speaking_basis: character.speaking_basis,
        first_person: character.first_person,
        second_person: character.second_person,
        speech_samples: speechSamples
      },
      memories
    }));
    return {
      errand_id: skeleton.type_id,
      type_id: skeleton.type_id,
      title: text.title,
      situation: text.situation,
      motivation: text.motivation,
      location_id: text.location_id,
      appeal: text.appeal,
      condition_text: skeleton.condition_text,
      reward_money: skeleton.reward_money,
      client_character_id: skeleton.client_character_id
    };
  } });
  return offer;
}

async function persistOffers({ save, week, offers }) {
  const api = save.storage;
  const persisted = validateWeeklyErrandOffers({ week, offers });

  // Atomic commit: in one save section, re-read the freshest state and write the whole slot once, only after all three
  // offers passed the gate above. Offers the save already holds for the week stand (the same week can be generated again
  // after it was given back and spent anew), and a save that is no longer on the week keeps what it has.
  await save.commit(async () => {
    const latest = await api.readJson(RUNTIME_STATE_PATH);
    if (currentWeek(latest) !== week) throw save.supersededError(`the save left week ${week} while its errand offers were being generated`);
    const standing = readWeeklyErrandOffers(latest);
    if (standing && standing.week === week) return;
    await api.writeJson(RUNTIME_STATE_PATH, {
      ...latest,
      [ROUTING_WEEKLY_ERRAND_OFFERS_STATE_KEY]: persisted
    });
  });
}
