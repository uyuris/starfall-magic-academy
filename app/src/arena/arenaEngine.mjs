// Arena combat engine (C-26): a pure,探索なしの純戦闘 resolved on a fixed small board
// with two symmetric teams (1v1 or 2v2), driven by the shared grid-combat core. It is a
// pure API over a JSON-serializable match object — it reads and returns matches and never
// touches runtime_state (the tournament layer B2 owns persistence and rewards). Combat
// numbers, AI discipline, geometry, and the carried-consumable machinery are the same
// shared modules the practical-training dungeon (C-23) uses; nothing here re-defines a
// formula or an AI 規律. No reward accrual, material drop, or parameter/inventory write
// ever happens — a defeat only decides the match (consumable spend is the one exception).

import { abilityParameterDefinitions, magicParameterDefinitions, normalizeParameters } from '../parameters.mjs';
import { deriveCombatStats } from '../dungeon/dungeonStats.mjs';
import { applyEquipmentToCombatStats } from '../equipment.mjs';
import { createRng, deriveSeed } from '../dungeon/dungeonRng.mjs';
import {
  applyRestore, castSelfHealingSpell, combatDefender, combatMaxHp, equippedHealingSpellState, equippedSpellManaCost,
  meleeOutcome, recoverActorVitals, spellOutcome, spendMeleeMana
} from '../dungeon/combatResolution.mjs';
import { hasLineOfSight, isWalkable, manhattan, nearestFreeTile } from '../dungeon/combatGeometry.mjs';
import { runActorAiTurn } from '../dungeon/combatAi.mjs';
import { applyConsumableAttack, areaWhiffEvent, consumableHealAmount, consumableMpAmount, loadRunConsumables, loadDungeonConsumableDefinitions } from '../dungeon/combatConsumables.mjs';
import { MP_RESERVE_MAX, MP_RESERVE_MIN } from '../mpReserve.mjs';
import { consumeInventoryItems } from '../economy.mjs';
import { arenaSpawnPositions, createArenaBoard } from './arenaBoard.mjs';
import { observeDecidingBlow, observeFighterStrike } from './arenaObservedFacts.mjs';

// Combat balance (HP ×3, healing ×2) is defined once in the shared combat core
// (combatResolution: COMBAT_HP_MULTIPLIER / COMBAT_HEAL_MULTIPLIER, combatMaxHp, and the
// scaled equippedHealingSpellState / consumable amount helpers). The arena applies it through
// those shared seams, identically to the practical-training dungeon (C-23), so neither
// subsystem re-defines or double-applies the scaling.

// The无限戦闘 guard: an AI-vs-AI match undecided after this many rounds is settled by
// team HP ratio (deterministic coin on an exact tie). Scaled with the HP multiplier so a
// tripled HP pool still resolves by an actual KO rather than hitting the cap. Tunable.
export const ARENA_MAX_ROUNDS = 300;
// Player spell range cap in Manhattan tiles — unified with the shared AI spell max range (combatAi.mjs SPELL_MAX_RANGE).
export const ARENA_PLAYER_SPELL_MAX_RANGE = 4;
const ARENA_LOG_LIMIT = 40;
const ARENA_ACTOR_KINDS = ['protagonist', 'character', 'homunculus'];
const ARENA_CONTROLLERS = ['player', 'ai'];
const EQUIPMENT_EFFECT_NUMBER_KEYS = ['attack', 'defense', 'max_hp', 'max_mp', 'spell_mp_discount', 'self_heal_bonus'];
const MOVE_VECTORS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

// ----- descriptor validation (fail-fast, no default-value normalization) -----

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`arena ${label} must be a non-empty string`);
  return value;
}

function readParamValue(entry) {
  const raw = typeof entry === 'object' && entry !== null && 'value' in entry ? entry.value : entry;
  return Number(raw);
}

function assertActorParameters(raw, actorId) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`arena actor ${actorId} parameters must be an object with magic + abilities`);
  }
  for (const definition of magicParameterDefinitions) {
    const value = readParamValue(raw.magic?.[definition.key]);
    if (!Number.isFinite(value)) throw new Error(`arena actor ${actorId} is missing magic.${definition.key}`);
  }
  for (const definition of abilityParameterDefinitions) {
    const value = readParamValue(raw.abilities?.[definition.key]);
    if (!Number.isFinite(value)) throw new Error(`arena actor ${actorId} is missing abilities.${definition.key}`);
  }
}

function assertActorEquipment(equipment, actorId) {
  if (equipment === null || equipment === undefined) return null;
  if (typeof equipment !== 'object' || Array.isArray(equipment)) {
    throw new Error(`arena actor ${actorId} equipment must be a run-equipment object or null`);
  }
  const effects = equipment.effects;
  if (effects === null || typeof effects !== 'object' || Array.isArray(effects)) {
    throw new Error(`arena actor ${actorId} equipment.effects must be an object`);
  }
  for (const key of EQUIPMENT_EFFECT_NUMBER_KEYS) {
    if (!Number.isFinite(Number(effects[key]))) throw new Error(`arena actor ${actorId} equipment.effects.${key} must be a number`);
  }
  if (effects.element_spell_power === null || typeof effects.element_spell_power !== 'object' || Array.isArray(effects.element_spell_power)) {
    throw new Error(`arena actor ${actorId} equipment.effects.element_spell_power must be an object`);
  }
  return equipment;
}

function assertMpReservePercent(value, actorId) {
  if (!Number.isInteger(value) || value < MP_RESERVE_MIN || value > MP_RESERVE_MAX) {
    throw new Error(`arena actor ${actorId} mp_reserve_percent must be an integer from ${MP_RESERVE_MIN} to ${MP_RESERVE_MAX}: ${value}`);
  }
  return value;
}

function validateActorDescriptor(descriptor, seenIds) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new Error('arena actor descriptor must be an object');
  }
  const actorId = assertNonEmptyString(descriptor.actor_id, 'actor descriptor actor_id');
  if (seenIds.has(actorId)) throw new Error(`arena actor_id is not unique: ${actorId}`);
  seenIds.add(actorId);
  assertNonEmptyString(descriptor.name, `actor ${actorId} name`);
  if (!ARENA_ACTOR_KINDS.includes(descriptor.kind)) throw new Error(`arena actor ${actorId} kind must be one of ${ARENA_ACTOR_KINDS.join('/')}: ${descriptor.kind}`);
  if (!ARENA_CONTROLLERS.includes(descriptor.controller)) throw new Error(`arena actor ${actorId} controller must be 'player' or 'ai': ${descriptor.controller}`);
  assertActorParameters(descriptor.parameters, actorId);
  assertActorEquipment(descriptor.equipment ?? null, actorId);
  assertMpReservePercent(descriptor.mp_reserve_percent, actorId);
  return descriptor;
}

// ----- actor construction -----

function strongestElement(parameters) {
  return magicParameterDefinitions
    .map((definition) => ({ key: definition.key, value: Number(parameters.magic[definition.key].value) }))
    .reduce((best, candidate) => (candidate.value > best.value ? candidate : best)).key;
}

function buildArenaActor(descriptor, team, spawn) {
  const parameters = normalizeParameters(descriptor.parameters);
  const equipment = descriptor.equipment ?? null;
  const stats = applyEquipmentToCombatStats(deriveCombatStats(parameters), equipment);
  // The combat HP pool: the equipment-folded max scaled by the shared HP multiplier. The `stats`
  // block (attack, defense, speed, spell power) is untouched, so only the HP pool scales.
  const maxHp = combatMaxHp(stats.max_hp);
  return {
    actor_id: descriptor.actor_id,
    uid: descriptor.actor_id,
    name: descriptor.name,
    kind: descriptor.kind,
    team,
    controller: descriptor.controller,
    parameters,
    equipment,
    stats,
    element: strongestElement(parameters),
    mp_reserve_percent: descriptor.mp_reserve_percent,
    x: spawn.x,
    y: spawn.y,
    hp: maxHp,
    max_hp: maxHp,
    mp: stats.max_mp,
    max_mp: stats.max_mp,
    down: false,
    // Attacks this fighter has landed over the whole match (the log keeps only its latest entries).
    hits: 0,
    // Caster kiting re-close guard, mutated by the shared AI (null or {target_uid, score}).
    caster_reposition_baseline: null
  };
}

function buildTeamActors(team, descriptors) {
  const spawns = arenaSpawnPositions(team, descriptors.length);
  return descriptors.map((descriptor, index) => buildArenaActor(descriptor, team, spawns[index]));
}

// ----- match creation -----

function assertTeam(team, label) {
  if (!Array.isArray(team) || team.length < 1 || team.length > 2) {
    throw new Error(`arena ${label} must have 1 or 2 actors`);
  }
}

export function createArenaMatch({ seed, teamA, teamB } = {}) {
  if (!Number.isInteger(seed)) throw new Error(`arena seed must be an integer: ${seed}`);
  assertTeam(teamA, 'teamA');
  assertTeam(teamB, 'teamB');
  if (teamA.length !== teamB.length) throw new Error(`arena teams must be the same size: ${teamA.length} vs ${teamB.length}`);

  const seenIds = new Set();
  for (const descriptor of [...teamA, ...teamB]) validateActorDescriptor(descriptor, seenIds);
  const playerCount = [...teamA, ...teamB].filter((descriptor) => descriptor.controller === 'player').length;
  if (playerCount > 1) throw new Error(`arena match allows at most one player controller: got ${playerCount}`);

  const actors = [...buildTeamActors('a', teamA), ...buildTeamActors('b', teamB)];
  const match = {
    match_id: `am_${seed}`,
    seed,
    round: 1,
    status: 'active',
    winner: null,
    board: createArenaBoard(),
    actors,
    turn_order: [],
    turn_index: 0,
    // The single once-per-match revive gate (consumables are player-only, at most one player).
    revive_used: false,
    log: [],
    // The resolving turn's combat events, reset at each resolved turn; arenaStep / runArenaMatchAuto hand them out beside
    // the view, they are not gameplay state. Kinds: melee / cast — a strike { element, hit, damage, crit, whiff } (whiff
    // true only for an area throw that caught no one); heal — { resource 'hp'|'mp', source 'spell'|'item', amount };
    // revive — { amount }, `to` the tile the ally stood up on. Every event carries its `from` / `to` tiles.
    turn_events: []
  };
  startRound(match);
  return match;
}

function assertArenaMatch(match) {
  if (match === null || typeof match !== 'object' || Array.isArray(match)) throw new Error('arena match must be an object');
  if (typeof match.status !== 'string') throw new Error('arena match status is required');
  if (!Array.isArray(match.actors) || match.actors.length === 0) throw new Error('arena match actors are required');
  for (const actor of match.actors) {
    if (!Number.isInteger(actor.hits) || actor.hits < 0) throw new Error(`arena match actor ${actor.actor_id} hits must be a non-negative integer: ${actor.hits}`);
  }
  if (!match.board || !Number.isInteger(match.board.width) || !Number.isInteger(match.board.height) || !Array.isArray(match.board.tiles)) {
    throw new Error('arena match board is required');
  }
  if (!Array.isArray(match.turn_order)) throw new Error('arena match turn_order is required');
  if (!Number.isInteger(match.turn_index)) throw new Error('arena match turn_index is required');
  if (!Number.isInteger(match.round)) throw new Error('arena match round is required');
  if (typeof match.revive_used !== 'boolean') throw new Error('arena match revive_used is required');
  if (!Array.isArray(match.log)) throw new Error('arena match log is required');
  match.log.forEach((entry, index) => assertArenaLogEntry(match, entry, index));
  return match;
}

// ----- actor / team queries -----

function actorById(match, actorId) {
  return match.actors.find((actor) => actor.actor_id === actorId) ?? null;
}

function isOnBoard(actor) {
  return !actor.down && actor.hp > 0;
}

function livingActors(match) {
  return match.actors.filter(isOnBoard);
}

function teamAliveCount(match, team) {
  return match.actors.filter((actor) => actor.team === team && isOnBoard(actor)).length;
}

function teamHpRatio(match, team) {
  let hp = 0;
  let maxHp = 0;
  for (const actor of match.actors) {
    if (actor.team !== team) continue;
    hp += Math.max(0, actor.hp);
    maxHp += actor.max_hp;
  }
  return maxHp === 0 ? 0 : hp / maxHp;
}

function occupiedByLiving(match, x, y) {
  return match.actors.some((actor) => isOnBoard(actor) && actor.x === x && actor.y === y);
}

function occupiedByOtherLiving(match, self, x, y) {
  return match.actors.some((actor) => actor !== self && isOnBoard(actor) && actor.x === x && actor.y === y);
}

function livingEnemyAt(match, self, x, y) {
  return match.actors.find((actor) => actor.team !== self.team && isOnBoard(actor) && actor.x === x && actor.y === y) ?? null;
}

// Nearest opposing living actor with a clear line of sight (the board is all-visible, so
// vision is bounded only by walls) — used by the attack_single consumable auto-target.
function nearestVisibleEnemy(match, self) {
  let best = null;
  let bestDist = Infinity;
  for (const actor of match.actors) {
    if (actor.team === self.team || !isOnBoard(actor)) continue;
    if (!hasLineOfSight(match.board, self, actor)) continue;
    const dist = manhattan(self.x, self.y, actor.x, actor.y);
    if (dist < bestDist) {
      best = actor;
      bestDist = dist;
    }
  }
  return best;
}

function isWithinArenaPlayerSpellRange(board, self, target) {
  return manhattan(self.x, self.y, target.x, target.y) <= ARENA_PLAYER_SPELL_MAX_RANGE
    && hasLineOfSight(board, self, target);
}

// Validates the optional target_actor_id on a player cast action (fail-fast 400 on invalid type/empty string).
function assertArenaCastTargetActorId(targetActorId) {
  if (targetActorId === undefined) return;
  if (typeof targetActorId !== 'string' || targetActorId.length === 0) {
    const error = new Error(`arena cast action.target_actor_id must be a non-empty string: ${JSON.stringify(targetActorId)}`);
    error.statusCode = 400;
    error.errorCode = 'invalid_target_actor_id';
    throw error;
  }
}

// Resolves a player cast target: when targetActorId is supplied, verifies it is a living opposing actor within
// ARENA_PLAYER_SPELL_MAX_RANGE with clear wall LoS; when omitted, picks the nearest such opposing actor.
function arenaPlayerSpellTarget(match, self, targetActorId) {
  if (targetActorId !== undefined) {
    const candidate = match.actors.find((actor) => actor.actor_id === targetActorId);
    if (!candidate || candidate.team === self.team || !isOnBoard(candidate)) return null;
    return isWithinArenaPlayerSpellRange(match.board, self, candidate) ? candidate : null;
  }
  let best = null;
  let bestDist = Infinity;
  for (const actor of match.actors) {
    if (actor.team === self.team || !isOnBoard(actor)) continue;
    if (!isWithinArenaPlayerSpellRange(match.board, self, actor)) continue;
    const dist = manhattan(self.x, self.y, actor.x, actor.y);
    if (dist < bestDist) {
      best = actor;
      bestDist = dist;
    }
  }
  return best;
}

// ----- log / events / defeat -----

// The match log is a list of records, not sentences. A strike / heal / fall is recorded from the combat event at the moment
// it is made, with its maker's and receiver's actor_id read off the live board (both stand on their tiles then, and two
// living fighters never share a tile):
//   { kind: 'strike',   actor_id, target_id, element, amount }   a hit (element null for a melee bump)
//   { kind: 'critical', actor_id, target_id, element, amount }   a critical melee hit
//   { kind: 'miss',     actor_id, target_id, element }           a strike that missed
//   { kind: 'heal',     actor_id, target_id, amount }            a self-heal spell (the HP actually restored)
//   { kind: 'down',     actor_id }                               a fighter fell
//   { kind: 'text',     text }                                   a consumable use, kept as its sentence
const ARENA_LOG_KINDS = Object.freeze(['strike', 'critical', 'miss', 'heal', 'down', 'text']);

function pushArenaLog(match, entry) {
  match.log.push(entry);
  if (match.log.length > ARENA_LOG_LIMIT) match.log.splice(0, match.log.length - ARENA_LOG_LIMIT);
}

function livingActorAt(match, tile, role) {
  const actor = match.actors.find((candidate) => isOnBoard(candidate) && candidate.x === tile.x && candidate.y === tile.y);
  if (!actor) throw new Error(`arena log: no living fighter stands on the ${role} tile ${tile.x},${tile.y}`);
  return actor;
}

// Appends a strike / self-heal event to the turn's events and records its log entry. Consumable events do not come here:
// a consumable use is logged as its sentence (pushArenaLog with a text record) and only pushes its events.
function arenaRecordEvent(match, event) {
  const actorId = livingActorAt(match, event.from, 'maker').actor_id;
  const targetId = livingActorAt(match, event.to, 'receiver').actor_id;
  if (event.kind === 'heal') {
    if (event.source !== 'spell' || event.resource !== 'hp') throw new Error(`arena log: a recorded heal must be a self-heal spell (got ${event.source} ${event.resource})`);
    pushArenaLog(match, { kind: 'heal', actor_id: actorId, target_id: targetId, amount: event.amount });
  } else if (event.kind === 'melee' || event.kind === 'cast') {
    if (!event.hit) pushArenaLog(match, { kind: 'miss', actor_id: actorId, target_id: targetId, element: event.element });
    else pushArenaLog(match, { kind: event.crit ? 'critical' : 'strike', actor_id: actorId, target_id: targetId, element: event.element, amount: event.damage });
  } else {
    throw new Error(`arena log: event kind ${event.kind} is not recorded from its event`);
  }
  match.turn_events.push(event);
}

function arenaDefeat(match, target) {
  target.down = true;
  pushArenaLog(match, { kind: 'down', actor_id: target.actor_id });
}

function assertArenaLogEntry(match, entry, index) {
  const at = `arena match log[${index}]`;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${at} must be a record (got ${JSON.stringify(entry)})`);
  if (!ARENA_LOG_KINDS.includes(entry.kind)) throw new Error(`${at}.kind must be one of ${ARENA_LOG_KINDS.join('/')} (got ${JSON.stringify(entry.kind)})`);
  if (entry.kind === 'text') {
    if (typeof entry.text !== 'string' || entry.text === '') throw new Error(`${at}.text is required`);
    return;
  }
  const fighter = (id, key) => {
    if (!actorById(match, id)) throw new Error(`${at}.${key} ${JSON.stringify(id)} is not a fighter of this match`);
  };
  fighter(entry.actor_id, 'actor_id');
  if (entry.kind === 'down') return;
  fighter(entry.target_id, 'target_id');
  if (entry.kind !== 'heal' && entry.element !== null && typeof entry.element !== 'string') throw new Error(`${at}.element must be null or an element`);
  if (entry.kind !== 'miss' && !(Number.isInteger(entry.amount) && entry.amount >= 0)) throw new Error(`${at}.amount must be a non-negative integer`);
}

// ----- round / turn scheduling -----

function charSum(text) {
  let sum = 0;
  for (const char of text) sum += char.charCodeAt(0);
  return sum;
}

// Per-(round, actor) deterministic RNG: same seed + same round + same actor always
// reproduces the same rolls, which is what makes the whole match replay deterministic.
function turnRng(match, actor) {
  return createRng(deriveSeed(deriveSeed(match.seed, match.round), charSum(actor.actor_id)));
}

// Deterministic tie-break value for equal-speed ordering, varied per round so a stalemate
// does not lock the same actor first every round.
function orderTieBreak(match, actor) {
  return deriveSeed(deriveSeed(match.seed, match.round + 1), charSum(actor.actor_id));
}

function startRound(match) {
  match.turn_order = livingActors(match)
    .slice()
    .sort((a, b) => (
      b.stats.speed - a.stats.speed
      || orderTieBreak(match, a) - orderTieBreak(match, b)
      || (a.actor_id < b.actor_id ? -1 : a.actor_id > b.actor_id ? 1 : 0)
    ))
    .map((actor) => actor.actor_id);
  match.turn_index = 0;
}

function recoverAllLiving(match) {
  for (const actor of match.actors) {
    if (!isOnBoard(actor)) continue;
    recoverActorVitals(actor);
  }
}

function decideByHpRatio(match) {
  const aRatio = teamHpRatio(match, 'a');
  const bRatio = teamHpRatio(match, 'b');
  let winner;
  if (aRatio > bRatio) winner = 'a';
  else if (bRatio > aRatio) winner = 'b';
  else winner = createRng(deriveSeed(match.seed, 7)).int(0, 1) === 0 ? 'a' : 'b';
  finishMatch(match, winner);
}

function endOfRound(match) {
  recoverAllLiving(match);
  // Having played the round cap with no winner, settle by HP ratio (round stays at the cap).
  if (match.round >= ARENA_MAX_ROUNDS) {
    decideByHpRatio(match);
    return;
  }
  match.round += 1;
  startRound(match);
}

// The actor id whose turn is next, advancing round bookkeeping and skipping downed actors.
// Returns null once the match is decided.
function currentTurnActorId(match) {
  while (true) {
    if (match.status !== 'active') return null;
    if (match.turn_index >= match.turn_order.length) {
      endOfRound(match);
      if (match.status !== 'active') return null;
      continue;
    }
    const actorId = match.turn_order[match.turn_index];
    const actor = actorById(match, actorId);
    if (!actor || !isOnBoard(actor)) {
      match.turn_index += 1;
      continue;
    }
    return actorId;
  }
}

function finishMatch(match, winner) {
  match.winner = winner;
  match.status = winner === 'a' ? 'a_won' : 'b_won';
}

function checkVictory(match) {
  if (match.status !== 'active') return;
  if (teamAliveCount(match, 'b') === 0) finishMatch(match, 'a');
  else if (teamAliveCount(match, 'a') === 0) finishMatch(match, 'b');
}

// ----- AI battlefield adapter -----

function arenaAiField(match, actor, rng) {
  return {
    board: match.board,
    rng,
    // All opposing actors (the shared AI filters out the downed ones itself).
    opposingActors: match.actors.filter((candidate) => candidate.team !== actor.team),
    // No regroup anchor: a lone survivor's team has already won, so the match ends first.
    regroupTarget: null,
    // All cells are visible; only walls block sight.
    visionRadius: () => Infinity,
    occupiedTile: (x, y) => occupiedByLiving(match, x, y),
    canStand: (self, x, y) => isWalkable(match.board, x, y) && !occupiedByOtherLiving(match, self, x, y),
    spellManaCost: (self, element) => equippedSpellManaCost(element, self.parameters, self.equipment),
    healingSpellState: (self) => equippedHealingSpellState(self, self.parameters, self.equipment),
    // Single-match arena fights restore full vitals between matches, so AI never holds attack MP below its reserve line.
    enforceMpReserve: false,
    // The shared AI writes a sentence beside every event it makes (cast, melee hit, self-heal); the arena records its log
    // from the event instead (arenaRecordEvent), so the sentence is not kept.
    pushLog: () => {},
    pushEvent: (event) => arenaRecordEvent(match, event),
    onDefeat: (target) => arenaDefeat(match, target)
  };
}

// ----- player actions -----

function arenaPlayerMove(match, actor, rng, direction) {
  const vector = MOVE_VECTORS[direction];
  if (!vector) throw new Error(`invalid direction: ${direction}`);
  const nx = actor.x + vector[0];
  const ny = actor.y + vector[1];
  const enemy = livingEnemyAt(match, actor, nx, ny);
  if (enemy) {
    const payment = spendMeleeMana(actor, actor.parameters, 'arena player');
    const outcome = meleeOutcome(
      rng,
      { ...actor.stats, attack: actor.stats.melee_attack, element: null },
      combatDefender(enemy),
      { damageMultiplier: payment.damageMultiplier }
    );
    arenaRecordEvent(match, { kind: 'melee', from: { x: actor.x, y: actor.y }, to: { x: enemy.x, y: enemy.y }, element: null, hit: outcome.hit, damage: outcome.damage, crit: outcome.crit, whiff: false });
    if (outcome.hit) {
      enemy.hp = Math.max(0, enemy.hp - outcome.damage);
      if (enemy.hp <= 0) arenaDefeat(match, enemy);
    }
    return { acted: true };
  }
  if (!isWalkable(match.board, nx, ny) || occupiedByOtherLiving(match, actor, nx, ny)) return { acted: false, error: 'blocked' };
  actor.x = nx;
  actor.y = ny;
  return { acted: true };
}

function arenaPlayerCast(match, actor, rng, element, targetActorId) {
  assertArenaCastTargetActorId(targetActorId);
  if (!magicParameterDefinitions.some((definition) => definition.key === element)) return { acted: false, error: 'unknown_element' };
  const cost = equippedSpellManaCost(element, actor.parameters, actor.equipment);
  if (actor.mp < cost) return { acted: false, error: 'insufficient_mp' };
  const target = arenaPlayerSpellTarget(match, actor, targetActorId);
  if (!target) return { acted: false, error: 'no_target' };
  actor.mp -= cost;
  const outcome = spellOutcome(rng, actor.stats.spell_power[element], element, combatDefender(target));
  arenaRecordEvent(match, { kind: 'cast', from: { x: actor.x, y: actor.y }, to: { x: target.x, y: target.y }, element, hit: outcome.hit, damage: outcome.damage, crit: false, whiff: false });
  target.hp = Math.max(0, target.hp - outcome.damage);
  if (target.hp <= 0) arenaDefeat(match, target);
  return { acted: true };
}

function arenaPlayerHeal(match, actor) {
  const spell = equippedHealingSpellState(actor, actor.parameters, actor.equipment);
  return castSelfHealingSpell(actor, spell, actor.name, {
    pushLog: () => {},
    pushEvent: (event) => arenaRecordEvent(match, event)
  });
}

// The heal/MP ally target for an actor_id selector: a living (not downed) teammate — the
// player themselves included. A downed teammate is not a valid heal/MP target (revive is
// its own effect). Generalized from the dungeon's player/companion vocabulary to actor_id.
function arenaAllyTarget(match, actor, targetActorId) {
  const ally = match.actors.find((candidate) => candidate.actor_id === targetActorId && candidate.team === actor.team && isOnBoard(candidate));
  return ally ? { actor: ally, name: ally.name } : null;
}

function arenaConsumableAttack(match, actor, target, power, element) {
  applyConsumableAttack({
    target,
    power,
    element,
    from: { x: actor.x, y: actor.y },
    pushEvent: (event) => match.turn_events.push(event),
    onDefeat: (defeated) => arenaDefeat(match, defeated)
  });
}

// Validates a consumable use against the match WITHOUT mutating it, returning { error }
// (a turn-non-consuming action_error) or an { execute } closure applied after the item is
// consumed. Mirrors the dungeon discipline, generalized to actor_id targets over the
// all-visible arena board (no fog gate on an aim tile).
function planArenaConsumable(match, actor, item, action) {
  const kind = item.effect_kind;
  if (kind === 'attack_single') {
    const target = nearestVisibleEnemy(match, actor);
    if (!target) return { error: 'no_target' };
    return {
      execute: () => {
        pushArenaLog(match, { kind: 'text', text: `${actor.name}が${item.name}を投げつけた。${target.name}に${item.power}ダメージ。` });
        arenaConsumableAttack(match, actor, target, item.power, item.element);
      }
    };
  }
  if (kind === 'attack_area') {
    const aim = action.aim;
    if (!aim || !Number.isInteger(aim.x) || !Number.isInteger(aim.y) || !isWalkable(match.board, aim.x, aim.y)) {
      return { error: 'invalid_aim' };
    }
    if (!hasLineOfSight(match.board, actor, aim)) return { error: 'blocked' };
    return {
      execute: () => {
        const targets = match.actors.filter((candidate) => candidate.team !== actor.team && isOnBoard(candidate) && manhattan(candidate.x, candidate.y, aim.x, aim.y) <= item.radius);
        pushArenaLog(match, {
          kind: 'text',
          text: targets.length > 0
            ? `${actor.name}が${item.name}を投げつけ、${targets.length}体を巻き込んだ。`
            : `${actor.name}が${item.name}を投げたが、巻き込む相手はいなかった。`
        });
        for (const target of targets) arenaConsumableAttack(match, actor, target, item.power, item.element);
        if (targets.length === 0) {
          match.turn_events.push(areaWhiffEvent({ x: actor.x, y: actor.y }, aim, item.element));
        }
      }
    };
  }
  if (kind === 'heal' || kind === 'heal_full') {
    const ally = arenaAllyTarget(match, actor, action.target);
    if (!ally) return { error: 'invalid_target' };
    return {
      execute: () => {
        match.turn_events.push(applyRestore({ x: actor.x, y: actor.y }, ally.actor, 'hp', 'item', consumableHealAmount(item, ally.actor)));
        pushArenaLog(match, { kind: 'text', text: `${actor.name}が${item.name}を使い、${ally.name}のHPを回復した。` });
      }
    };
  }
  if (kind === 'mp_restore' || kind === 'mp_restore_full') {
    const ally = arenaAllyTarget(match, actor, action.target);
    if (!ally) return { error: 'invalid_target' };
    return {
      execute: () => {
        match.turn_events.push(applyRestore({ x: actor.x, y: actor.y }, ally.actor, 'mp', 'item', consumableMpAmount(item, ally.actor)));
        pushArenaLog(match, { kind: 'text', text: `${actor.name}が${item.name}を使い、${ally.name}の魔力を回復した。` });
      }
    };
  }
  // revive: a downed teammate, once per match.
  if (match.revive_used) return { error: 'revive_used' };
  const downed = match.actors.find((candidate) => candidate.actor_id === action.target && candidate.team === actor.team && candidate.down);
  if (!downed) return { error: 'invalid_target' };
  const tile = nearestFreeTile(match.board, { x: actor.x, y: actor.y }, (x, y) => !occupiedByLiving(match, x, y));
  if (!tile) throw new Error('arena revive found no free tile to stand the ally on');
  return {
    execute: () => {
      downed.down = false;
      downed.x = tile.x;
      downed.y = tile.y;
      downed.hp = Math.max(1, Math.round(downed.max_hp * item.revive_hp_ratio));
      downed.caster_reposition_baseline = null;
      match.revive_used = true;
      match.turn_events.push({ kind: 'revive', from: { x: actor.x, y: actor.y }, to: { x: tile.x, y: tile.y }, amount: downed.hp });
      pushArenaLog(match, { kind: 'text', text: `${actor.name}が${item.name}を使い、${downed.name}が復帰した。` });
    }
  };
}

async function arenaPlayerUseConsumable({ root, match, actor, action }) {
  const itemId = action.item_id;
  if (typeof itemId !== 'string' || !itemId) return { acted: false, error: 'invalid_consumable' };
  const definitions = await loadDungeonConsumableDefinitions(root);
  const item = definitions.find((candidate) => candidate.item_id === itemId);
  if (!item) return { acted: false, error: 'unknown_consumable' };
  const plan = planArenaConsumable(match, actor, item, action);
  if (plan.error) return { acted: false, error: plan.error };
  try {
    await consumeInventoryItems({ root, itemCosts: [{ item_id: itemId, quantity: 1 }], moneyCost: 0, rewards: [] });
  } catch (error) {
    if (error?.message === 'insufficient_item_quantity') return { acted: false, error: 'no_item' };
    throw error;
  }
  plan.execute();
  return { acted: true };
}

async function resolvePlayerAction({ root, match, actor, rng, action }) {
  if (!action || typeof action.type !== 'string') throw new Error('arena action.type is required');
  const type = action.type;
  if (type === 'move') return arenaPlayerMove(match, actor, rng, action.direction);
  if (type === 'cast') return arenaPlayerCast(match, actor, rng, action.element, action.target_actor_id);
  if (type === 'heal_spell') return arenaPlayerHeal(match, actor);
  if (type === 'use_consumable') return arenaPlayerUseConsumable({ root, match, actor, action });
  if (type === 'wait') return { acted: true };
  throw new Error(`unknown arena action type: ${type}`);
}

// ----- turn resolution -----

// Adds the resolved turn's landed attacks (melee, spell, or thrown consumable; one per fighter struck) to the fighter
// who took the turn — every event of a turn is made by that fighter.
function countTurnHits(match, actor) {
  actor.hits += match.turn_events.filter((event) => (event.kind === 'melee' || event.kind === 'cast') && event.hit).length;
}

function resolveAiTurn(match, actorId) {
  const actor = actorById(match, actorId);
  match.turn_events = [];
  runActorAiTurn(arenaAiField(match, actor, turnRng(match, actor)), actor);
  countTurnHits(match, actor);
  match.turn_index += 1;
  checkVictory(match);
  return [...match.turn_events];
}

async function resolvePlayerTurn({ root, match, actorId, action }) {
  const actor = actorById(match, actorId);
  match.turn_events = [];
  const result = await resolvePlayerAction({ root, match, actor, rng: turnRng(match, actor), action });
  if (!result.acted) {
    // An invalid action (blocked, no target, no MP) does not pass a turn.
    return { acted: false, error: result.error, events: [...match.turn_events] };
  }
  countTurnHits(match, actor);
  match.turn_index += 1;
  checkVictory(match);
  return { acted: true, events: [...match.turn_events] };
}

// Runs AI turns until the next living player controller is up, or the match ends. Sync:
// AI turns never touch storage. Accumulates each turn's events into `events`.
function runAiUntilPlayerOrEnd(match, events, hasPlayer) {
  while (match.status === 'active') {
    const actorId = currentTurnActorId(match);
    if (!actorId) break;
    const actor = actorById(match, actorId);
    if (hasPlayer && actor.controller === 'player') break;
    events.push(...resolveAiTurn(match, actorId));
  }
}

// ----- view -----

function actorView(actor) {
  const view = {
    actor_id: actor.actor_id,
    name: actor.name,
    kind: actor.kind,
    team: actor.team,
    controller: actor.controller,
    x: actor.x,
    y: actor.y,
    hp: actor.hp,
    max_hp: actor.max_hp,
    mp: actor.mp,
    max_mp: actor.max_mp,
    element: actor.element,
    down: !isOnBoard(actor)
  };
  // Every actor carries its entry-snapshot parameters + equipment so the name-click detail reads THESE snapshot
  // values (not a roster / current-world re-resolve — snapshot strict). buildArenaActor keeps both on the match
  // actor; an NPC entrant's equipment is null.
  view.parameters = actor.parameters;
  view.equipment = actor.equipment ?? null;
  return view;
}

// The all-visible spectator view of a match. Board, both teams' actors, round, status,
// winner, and log (the combat events travel beside the view: arenaStep's `events`, a replay
// turn's `events`). When a living player controller is present it also carries that fighter's
// castable elements, self-heal state, revive-gate flag, and — when `consumables` is supplied by
// arenaStep (which has the root) — the usable consumables list. A standalone view (no root)
// passes consumables through as null.
export function arenaMatchView(match, { consumables = null } = {}) {
  assertArenaMatch(match);
  const player = match.actors.find((actor) => actor.controller === 'player' && isOnBoard(actor));
  const view = {
    match_id: match.match_id,
    seed: match.seed,
    round: match.round,
    status: match.status,
    winner: match.winner,
    active: match.status === 'active',
    width: match.board.width,
    height: match.board.height,
    tiles: match.board.tiles,
    actors: match.actors.map(actorView),
    log: [...match.log]
  };
  if (player) {
    view.player_actor_id = player.actor_id;
    view.spell_max_range = ARENA_PLAYER_SPELL_MAX_RANGE;
    view.castable_elements = magicParameterDefinitions.map((definition) => ({
      element: definition.key,
      label: definition.label,
      mp_cost: equippedSpellManaCost(definition.key, player.parameters, player.equipment),
      power: player.stats.spell_power[definition.key]
    }));
    view.healing_spell = equippedHealingSpellState(player, player.parameters, player.equipment);
    view.consumables = consumables;
    view.revive_used = match.revive_used;
  }
  return view;
}

// ----- finished-match report -----

function fighterReport(match, actor) {
  return { actor_id: actor.actor_id, name: actor.name, hits: actor.hits, hp: actor.hp, max_hp: actor.max_hp, strike: observeFighterStrike(match, actor) };
}

// How a finished match was fought: the rounds it took, whether the once-per-match revive was spent, the blow that decided
// it, and each side's fighters with the attacks they landed, the HP they ended on and the strike seen of them
// (arenaObservedFacts). An undecided match throws.
export function arenaMatchReport(match) {
  assertArenaMatch(match);
  if (match.status === 'active') throw new Error(`arena match ${match.match_id} is not finished`);
  const side = (team) => match.actors.filter((actor) => actor.team === team).map((actor) => fighterReport(match, actor));
  return { rounds: match.round, revive_used: match.revive_used, deciding_blow: observeDecidingBlow(match), team_a: side('a'), team_b: side('b') };
}

// ----- public step API -----

// Advances a player-controlled match by one player action, resolving any AI turns that
// come before and after the player's turn in the same call (so the frontend animates the
// full exchange). `action` is required while a living player controller is up; an invalid
// action returns an `action_error` view without consuming the turn. A finished match
// fails fast (409). For an all-AI match this resolves to completion (use runArenaMatchAuto
// for the per-turn spectator replay).
export async function arenaStep({ root, match, action } = {}) {
  if (!root) throw new Error('root is required');
  assertArenaMatch(match);
  if (match.status !== 'active') {
    const error = new Error('arena match is already finished');
    error.statusCode = 409;
    throw error;
  }
  const hasPlayer = match.actors.some((actor) => actor.controller === 'player');
  const events = [];

  runAiUntilPlayerOrEnd(match, events, hasPlayer);

  if (match.status === 'active') {
    const currentId = currentTurnActorId(match);
    const current = currentId ? actorById(match, currentId) : null;
    if (current && current.controller === 'player') {
      if (!action || typeof action.type !== 'string') throw new Error('arena action is required while a player controller is alive');
      const result = await resolvePlayerTurn({ root, match, actorId: currentId, action });
      events.push(...result.events);
      if (!result.acted) {
        const consumables = await loadRunConsumables(root);
        return { match, view: { ...arenaMatchView(match, { consumables }), action_error: result.error }, events };
      }
      runAiUntilPlayerOrEnd(match, events, hasPlayer);
    }
  }

  const consumables = hasPlayer ? await loadRunConsumables(root) : null;
  return { match, view: arenaMatchView(match, { consumables }), events };
}

// Resolves an all-AI match to completion, deterministically. Returns the winner, the finished
// match's report, and the per-turn spectator replay (each entry is the view + that turn's
// events). Same input → identical output. Fails fast if any actor is player-controlled.
export async function runArenaMatchAuto({ root, seed, teamA, teamB } = {}) {
  const match = createArenaMatch({ seed, teamA, teamB });
  if (match.actors.some((actor) => actor.controller === 'player')) {
    throw new Error('runArenaMatchAuto requires an all-AI match (no player controller)');
  }
  // Prepend the true starting placement (spawn positions before any AI turn) so the
  // spectator replay's first frame is the board at match creation, not after the first
  // actor has moved. This frame carries no events and is not a round step.
  const turns = [{ view: arenaMatchView(match), events: [] }];
  while (match.status === 'active') {
    const actorId = currentTurnActorId(match);
    if (!actorId) break;
    const events = resolveAiTurn(match, actorId);
    turns.push({ view: arenaMatchView(match), events });
  }
  return { winner: match.winner, report: arenaMatchReport(match), turns };
}
