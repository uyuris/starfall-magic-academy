import path from 'node:path';

import { runOutsideSaveReads } from '../saveReadScope.mjs';
import { errorResponsePayload } from './lmStudioSettingsApi.mjs';

// The week's offers of a card room (the errands, the study circles) while they are being made: one offer after the other
// in slot order, each handed to every request that follows them as soon as it is finished, and all of them saved once,
// after the last.
//
// A progress belongs to one room of one save on one week, and lives in this process's memory only. It keeps the drawn
// skeletons and every finished offer until they are saved, so whatever comes after a failure, or after everyone left,
// makes the missing offers only. It is dropped when the offers are saved, and when a request finds the save on another week
// or another save open.
//
// A request brings its `source`, the room's own part:
//   open()           reads the save: { standing } when it already holds the week's offers, else { standing: null, items }
//                    with one item per slot.
//   generate(item)   makes one offer.
//   present(offer)   the offer as the client reads it.
//   persist(offers)  writes the whole set in one commit.
// The source of the request that came last is the one used, so a setting changed after a failure counts at once.

// Each { root, room, week, save, source, items, offers, cards, followers, run }: `run` is the promise of the run at work,
// null when none is.
const progresses = new Set();

function progressOf({ save, room, week, source }) {
  save.assertCurrent();
  const root = path.resolve(save.root);
  for (const progress of progresses) {
    if (progress.root === root && (progress.week !== week || !progress.save.isCurrent())) progresses.delete(progress);
  }
  let progress = [...progresses].find((other) => other.root === root && other.room === room);
  if (!progress) {
    progress = { root, room, week, save, source, items: null, offers: [], cards: [], followers: new Set(), run: null };
    progresses.add(progress);
  }
  progress.source = source;
  return progress;
}

function finishCard(progress, card) {
  const slot = progress.cards.push(card) - 1;
  for (const follower of progress.followers) follower(slot, card);
}

// Read inside a save section: the request's own read fence would refuse a read made this long after its first.
async function assertStillOnWeek({ save, week }) {
  const state = await save.commit(() => save.storage.readJson('game_data/runtime_state.json'));
  if (state.elapsed_weeks !== week) throw save.supersededError(`the save left week ${week} while its offers were being generated`);
}

// Makes what is missing and saves the set. With no follower left it stops before the next offer. `run` is given up in the
// same step as the last look at the followers, so a request that arrives later starts a run of its own.
async function completeOffers(progress) {
  try {
    if (progress.items === null) {
      const { standing, items } = await progress.source.open();
      if (standing) {
        const cards = [];
        for (const offer of standing) cards.push(await progress.source.present(offer));
        for (const card of cards) finishCard(progress, card);
        progresses.delete(progress);
        return;
      }
      progress.items = items;
    }
    while (progress.cards.length < progress.items.length) {
      await assertStillOnWeek(progress);
      if (progress.followers.size === 0) return;
      const offer = await progress.source.generate(progress.items[progress.cards.length]);
      const card = await progress.source.present(offer);
      progress.save.assertCurrent();
      progress.offers.push(offer);
      finishCard(progress, card);
    }
    await progress.source.persist(progress.offers);
    progresses.delete(progress);
  } finally {
    progress.run = null;
  }
}

// Follows the offers of `week` until they are saved: `onCard(slot, card)` gets the finished ones at once and the others as
// they are finished. A request that arrives during a run shares it, its failure included. Once `signal` aborts nothing
// more is handed over; the request still lasts as long as the run, so a server that is stopping waits for its writes.
async function followWeeklyOffers({ save, room, week, source, signal, onCard }) {
  const progress = progressOf({ save, room, week, source });
  if (signal.aborted) return;
  signal.addEventListener('abort', () => progress.followers.delete(onCard), { once: true });
  progress.cards.forEach((card, slot) => onCard(slot, card));
  progress.followers.add(onCard);
  progress.run ??= Promise.resolve().then(() => completeOffers(progress));
  const { run } = progress;
  try {
    await runOutsideSaveReads(() => run);
  } finally {
    progress.followers.delete(onCard);
  }
}

// Answers a request for the week's offers as an event stream: `card` { week, slot, card } for each offer, then `saved`
// { week }, or `error` in its place, the body a JSON answer of the failure would have with its HTTP status as `status`. The
// stream opens with the first card: a failure before it is thrown, and answered with its own status.
export async function streamWeeklyOffers({ res, openSse, sendSseEvent, save, room, week, source }) {
  const gone = new AbortController();
  if (res.destroyed) gone.abort();
  res.once('close', () => gone.abort());
  let opened = false;
  const send = (event, data) => {
    if (!opened) openSse(res);
    opened = true;
    sendSseEvent(res, event, data);
  };
  try {
    await followWeeklyOffers({ save, room, week, source, signal: gone.signal, onCard: (slot, card) => send('card', { week, slot, card }) });
    if (!gone.signal.aborted) send('saved', { week });
  } catch (error) {
    if (!opened) throw error;
    const status = error?.statusCode ?? 500;
    if (status >= 500) console.error(`weekly offers (${room}, week ${week})`, error);
    if (!gone.signal.aborted) send('error', { status, ...errorResponsePayload(error) });
  } finally {
    if (opened) res.end();
  }
}
