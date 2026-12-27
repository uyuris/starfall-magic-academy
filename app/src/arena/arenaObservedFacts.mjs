// What a watcher sees of an arena match: the strikes, as recorded facts, and the plain sentences that tell them.
//
// The record names only what the match itself holds — who struck whom, by which means, and whether it landed — read off
// the finished match's log and the events of its last turn:
//   - a fighter's `strike`: the means it used most over the exchanges the log still keeps (the latest ones), a landed
//     strike before a missed one; null when the log keeps no strike of it.
//   - the match's `deciding_blow`: the hit that felled the last fighter of the losing side; null when the round cap
//     settled the match by the remaining HP.
// The sentences are the single vocabulary every reader of the record shares (the result line, the guide, the footprint
// summary). They tell the light, heat, water, sand, wind and shadow that could be seen, with no simile, no meaning and
// no name of a magic element.

import { magicParameterDefinitions } from '../parameters.mjs';

const MELEE_MEANS = 'melee';

// `moves` is what goes out from the striker, `landed` what is seen where it strikes, `missed` where it goes instead.
const PHENOMENA = Object.freeze({
  light: Object.freeze({ moves: '白い閃光', landed: '床に濃い影が落ちた', missed: '奥の壁を白く照らした' }),
  dark: Object.freeze({ moves: '床を伝う黒い影', landed: 'まわりの明かりが暗くなった', missed: '床の上で薄れて消えた' }),
  fire: Object.freeze({ moves: '赤い炎', landed: '熱い空気が客席の近くまで届いた', missed: '床に黒い焦げ跡を残した' }),
  water: Object.freeze({ moves: '冷たい水の塊', landed: 'しぶきが散って床が濡れた', missed: '床に落ちて広がった' }),
  earth: Object.freeze({ moves: '石のつぶて', landed: '砂塵が上がった', missed: '床に当たって砕けた' }),
  wind: Object.freeze({ moves: '突風', landed: '床の砂が巻き上がった', missed: '壁ぎわの砂を吹き上げた' })
});
const MEANS = Object.freeze([...magicParameterDefinitions.map((definition) => definition.key), MELEE_MEANS]);
for (const means of MEANS) {
  if (means !== MELEE_MEANS && !PHENOMENA[means]) throw new Error(`arena observed facts have no phenomenon for ${means}`);
}

function assertKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${label} has unexpected key: ${key}`);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw new Error(`${label} is missing required key: ${key}`);
}

function assertSeat(value, size, label) {
  if (!Number.isInteger(value) || value < 0 || value >= size) throw new Error(`${label} must be a fighter's place 0..${size - 1}: ${value}`);
}

function assertMeans(value, label) {
  if (!MEANS.includes(value)) throw new Error(`${label} must be one of ${MEANS.join('/')}: ${value}`);
}

// ----- observation (from a finished match) -----

function teammates(match, team) {
  return match.actors.filter((actor) => actor.team === team);
}

// A fighter's place within its own side, in the order the report lists the side.
function seatOf(match, actorId) {
  const actor = match.actors.find((candidate) => candidate.actor_id === actorId);
  if (!actor) throw new Error(`arena observed facts: no fighter ${actorId}`);
  return teammates(match, actor.team).indexOf(actor);
}

export function observeFighterStrike(match, actor) {
  const strikes = match.log.filter((entry) => ['strike', 'critical', 'miss'].includes(entry.kind) && entry.actor_id === actor.actor_id);
  if (strikes.length === 0) return null;
  const landed = strikes.filter((entry) => entry.kind !== 'miss');
  const seen = landed.length > 0 ? landed : strikes;
  const meansOf = (entry) => entry.element ?? MELEE_MEANS;
  const count = (means) => seen.filter((entry) => meansOf(entry) === means).length;
  // The latest strike of the most used means: later entries win a tie.
  const told = seen.reduce((best, entry) => (count(meansOf(entry)) >= count(meansOf(best)) ? entry : best));
  return { means: meansOf(told), landed: landed.length > 0, target: seatOf(match, told.target_id) };
}

export function observeDecidingBlow(match) {
  const losers = teammates(match, match.winner === 'a' ? 'b' : 'a');
  if (losers.some((actor) => !actor.down)) return null;
  const fallen = actorOfLastFall(match);
  const blow = match.turn_events.findLast((event) => (
    (event.kind === 'melee' || event.kind === 'cast') && event.hit && event.to.x === fallen.x && event.to.y === fallen.y
  ));
  if (!blow) throw new Error(`arena match ${match.match_id} ended on a fall with no blow in its last turn`);
  const striker = match.actors.find((actor) => !actor.down && actor.x === blow.from.x && actor.y === blow.from.y);
  if (!striker || striker.team !== match.winner) throw new Error(`arena match ${match.match_id} has no standing winner behind its last blow`);
  return {
    by: seatOf(match, striker.actor_id),
    on: seatOf(match, fallen.actor_id),
    means: blow.element ?? MELEE_MEANS,
    // A thrown item logs its use as a sentence; a strike of the fighter's own logs the strike.
    thrown: match.log.findLast((entry) => entry.kind !== 'down').kind === 'text'
  };
}

function actorOfLastFall(match) {
  const fall = match.log.findLast((entry) => entry.kind === 'down');
  if (!fall) throw new Error(`arena match ${match.match_id} has a fallen side and no fall in its log`);
  return match.actors.find((actor) => actor.actor_id === fall.actor_id);
}

// ----- validation (of the persisted record) -----

export function assertFighterStrike(strike, { hits, targetCount }, label) {
  if (strike === null) return;
  assertKeys(strike, ['means', 'landed', 'target'], label);
  assertMeans(strike.means, `${label}.means`);
  if (typeof strike.landed !== 'boolean') throw new Error(`${label}.landed must be a boolean`);
  if (strike.landed && hits === 0) throw new Error(`${label} landed on a fighter's record with no hits`);
  assertSeat(strike.target, targetCount, `${label}.target`);
}

// `winners` / `losers` are the two sides' fighter records: a deciding blow stands exactly when the whole losing side fell.
export function assertDecidingBlow(blow, { winners, losers }, label) {
  const felled = losers.every((fighter) => fighter.hp === 0);
  if (blow === null) {
    if (felled) throw new Error(`${label} is required when the losing side fell`);
    return;
  }
  if (!felled) throw new Error(`${label} must be null when the losing side still stands`);
  assertKeys(blow, ['by', 'on', 'means', 'thrown'], label);
  assertSeat(blow.by, winners.length, `${label}.by`);
  assertSeat(blow.on, losers.length, `${label}.on`);
  assertMeans(blow.means, `${label}.means`);
  if (typeof blow.thrown !== 'boolean') throw new Error(`${label}.thrown must be a boolean`);
  if (blow.thrown && blow.means === MELEE_MEANS) throw new Error(`${label} thrown must carry the phenomenon of the thrown item`);
  if (winners[blow.by].hits === 0) throw new Error(`${label} is by a fighter with no hits`);
}

// ----- sentences -----

function strikeSentence({ means, landed }, striker, target) {
  if (means === MELEE_MEANS) {
    return landed ? `${striker}が間合いを詰めて打ち込み、${target}に当たった` : `${striker}が間合いを詰めて打ち込んだが、${target}はかわした`;
  }
  const { moves, landed: seen, missed } = PHENOMENA[means];
  return landed ? `${striker}の放った${moves}が${target}に当たり、${seen}` : `${striker}の放った${moves}は${target}に当たらず、${missed}`;
}

function decidingSentence({ means, thrown }, striker, target) {
  if (means === MELEE_MEANS) return `最後は${striker}が間合いを詰めて打ち込み、${target}が倒れた`;
  const { moves, landed } = PHENOMENA[means];
  return thrown
    ? `最後は${striker}の投げた品が弾けて${moves}が${target}に当たり、${landed}。${target}が倒れた`
    : `最後は${striker}の放った${moves}が${target}に当たり、${landed}。${target}が倒れた`;
}

// What was seen in the ring, one sentence a fact: each fighter's strike, then the deciding blow. `own` / `opponents` are
// the last match's fighters, each with the `label` the reader gives it. The strike the deciding blow already tells is
// not told twice.
export function renderArenaObservedFacts({ own, opponents, won, decidingBlow }) {
  const [winners, losers] = won ? [own, opponents] : [opponents, own];
  const told = (fighter) => decidingBlow !== null && winners[decidingBlow.by] === fighter
    && fighter.strike.landed && fighter.strike.means === decidingBlow.means && fighter.strike.target === decidingBlow.on;
  const strikes = [[own, opponents], [opponents, own]].flatMap(([side, facing]) => side
    .filter((fighter) => fighter.strike !== null && !told(fighter))
    .map((fighter) => strikeSentence(fighter.strike, fighter.label, facing[fighter.strike.target].label)));
  return decidingBlow === null
    ? strikes
    : [...strikes, decidingSentence(decidingBlow, winners[decidingBlow.by].label, losers[decidingBlow.on].label)];
}
