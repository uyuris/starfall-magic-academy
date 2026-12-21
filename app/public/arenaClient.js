// Pure, headless-testable contract validators + label maps for the 闘技会 (arena) HTTP surface, shared by
// app.js and unit tests so the fail-fast paths — a malformed GET /api/arena/state, a POST /api/arena/enter
// tournament view, a POST /api/arena/match/start / action engine view, and a GET /api/arena/match/:id/replay
// envelope — are verified without a browser. The backend (app/src/arena/* + app/src/server/arenaApi.mjs) is
// the source of truth for these shapes; the frontend still refuses a malformed envelope BEFORE any DOM
// mutation so a broken response can never render an empty bracket, a headless board, or a phantom match
// (no silent fallback, no default-value fill).

// The three participate forms, mirroring the backend closed set (arenaTournament.mjs ARENA_MODES). The ids are the
// exact values POST /api/arena/enter accepts.
export const ARENA_MODES = Object.freeze(['solo', 'pair', 'spectate']);
// 選ぶ段の床の三つの紋の足元に常に出す二段の名: 主の名と、小さな字の補いの名（バディーの名か、いないこと）。読み上げの名も同じ字。
export const ARENA_MODE_LABELS = Object.freeze({ solo: '単独で出場', pair: 'バディーと出場', spectate: 'バディーの試合を観戦' });
export function arenaModeSubLabel(mode, buddyName) {
  if (buddyName !== null && (typeof buddyName !== 'string' || buddyName === '')) throw new Error(`arena mode sub label: buddy name must be a non-empty string or null (got ${JSON.stringify(buddyName)})`);
  if (mode === 'solo') return '主人公の1対1';
  if (mode === 'pair') return buddyName === null ? '2対2・バディー不在' : `${buddyName}と2対2`;
  if (mode === 'spectate') return buddyName === null ? '1対1・バディー不在' : `${buddyName}が1対1で出場`;
  throw new Error(`arena mode sub label: unknown mode ${JSON.stringify(mode)}`);
}

// 闘技会の描き込みのアイコン（透過 PNG）。参加形態の紋・対戦表の試合開始・結果の賞金と素材（選ぶ段の賞金と素材の図解は index.html の
// 静的な <img>）。賞金の金貨はハブの所持金と同じ絵。主人公の紋はダンジョンと同じ絵（dungeonMarks.js の crest）。名の集まりは閉じていて、外の名は投げる。
const ARENA_ICON_URLS = Object.freeze({
  'mode-solo': '/canonical/arena/icons/arena_mode_solo.png',
  'mode-pair': '/canonical/arena/icons/arena_mode_pair.png',
  'mode-spectate': '/canonical/arena/icons/arena_mode_spectate.png',
  'reward-material': '/canonical/arena/icons/arena_reward_material.png',
  fight: '/canonical/arena/icons/arena_fight.png',
  'prize-money': '/canonical/routing/icons/money.png'
});
export function arenaIconUrl(name) {
  if (!Object.prototype.hasOwnProperty.call(ARENA_ICON_URLS, name)) throw new Error(`arena icon: unknown name ${JSON.stringify(name)}`);
  return ARENA_ICON_URLS[name];
}

// The arena phases the state view can carry. selection = no tournament built this week; tournament = the
// bracket (with the player's live match attached when one is in progress).
export const ARENA_PHASES = Object.freeze(['selection', 'tournament']);

// The bracket shape constants, mirroring the backend (arenaTournament.mjs).
export const ARENA_BRACKET_UNIT_COUNT = 16;
export const ARENA_ROUND_COUNT = 4;

// 結果の段に出す回戦の名（一回戦から決勝まで、回戦の番号の順）。
export const ARENA_ROUND_NAMES = Object.freeze(['一回戦', '準々決勝', '準決勝', '決勝']);
if (ARENA_ROUND_NAMES.length !== ARENA_ROUND_COUNT) throw new Error('ARENA_ROUND_NAMES must have one name per round');

// The tournament outcomes and their headline labels (arenaTournament.mjs ARENA_OUTCOMES). A spectated outcome
// is the buddy's run seen from the stands. Unknown outcome throws (no default label).
export const ARENA_OUTCOMES = Object.freeze(['champion', 'eliminated', 'spectated_champion', 'spectated_eliminated']);
export const ARENA_OUTCOME_LABELS = Object.freeze({
  champion: '優勝',
  eliminated: '敗退',
  spectated_champion: 'バディー優勝',
  spectated_eliminated: 'バディー敗退'
});
export function arenaOutcomeLabel(outcome) {
  if (!Object.prototype.hasOwnProperty.call(ARENA_OUTCOME_LABELS, outcome)) {
    throw new Error(`unknown arena outcome: ${JSON.stringify(outcome)}`);
  }
  return ARENA_OUTCOME_LABELS[outcome];
}

// The reasons a mode can be unavailable. The only one is a missing buddy (the floor's sub label already says バディー不在);
// an unknown reason is a desync and throws.
export const ARENA_MODE_UNAVAILABLE_REASONS = Object.freeze(['no_buddy']);

// The closed set of arena action_error codes the engine can surface (move / cast / heal_spell /
// use_consumable), each mapped to a player-readable line. A code outside this set is a real engine⇄frontend
// desync, so it throws (fail-fast) rather than silently painting a generic message. The arena board is
// all-visible (no fog), so invalid_aim reads "床を狙ってください" without the dungeon's 探索済み qualifier.
export const ARENA_ACTION_ERROR_MESSAGES = Object.freeze({
  blocked: 'そちらへは進めません。',
  no_target: '射程内に対象がいません。',
  insufficient_mp: 'MP が足りません。',
  unknown_element: '使えない魔法です。',
  invalid_aim: 'そこには投げられません（床を狙ってください）。',
  invalid_target: 'その相手には使えません。',
  revive_used: 'この試合では、もう蘇生させられません。',
  no_item: 'そのアイテムを持っていません。',
  unknown_consumable: 'その消耗品は使えません。',
  invalid_consumable: 'その消耗品は使えません。'
});
export function arenaActionErrorText(code) {
  if (!Object.prototype.hasOwnProperty.call(ARENA_ACTION_ERROR_MESSAGES, code)) {
    throw new Error(`unknown arena action_error code: ${JSON.stringify(code)}`);
  }
  return ARENA_ACTION_ERROR_MESSAGES[code];
}

// ----- primitive assertions (fail-fast, no default fill) -----

function arenaString(value, label) {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`arena: ${label} must be a non-empty string (got ${JSON.stringify(value)})`);
  }
  return value;
}

function arenaInteger(value, label, { min = null } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value) || (min !== null && value < min)) {
    throw new Error(`arena: ${label} must be an integer${min !== null ? ` >= ${min}` : ''} (got ${JSON.stringify(value)})`);
  }
  return value;
}

function arenaBoolean(value, label) {
  if (typeof value !== 'boolean') throw new Error(`arena: ${label} must be a boolean (got ${JSON.stringify(value)})`);
  return value;
}

function arenaObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`arena: ${label} must be an object (got ${JSON.stringify(value)})`);
  }
  return value;
}

function arenaArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`arena: ${label} must be an array (got ${JSON.stringify(value)})`);
  return value;
}

// ----- engine match view -----

// Every arena actor (bracket identity / match-view row) carries its entry-snapshot parameters (the 11-value magic +
// ability meters) and equipment (a run-equipment {slots, effects} object, or null for a bare NPC entrant). The
// name-click detail reads THESE snapshot values (not a roster / current-world re-resolve), so they are a required
// part of the actor contract — a missing / malformed snapshot fails fast before any detail renders.
function validateArenaActorParameters(value, label) {
  const parameters = arenaObject(value, label);
  arenaObject(parameters.magic, `${label}.magic`);
  arenaObject(parameters.abilities, `${label}.abilities`);
  return parameters;
}

function validateArenaActorEquipment(value, label) {
  if (value === null) return null;
  const equipment = arenaObject(value, label);
  arenaObject(equipment.slots, `${label}.slots`);
  return equipment;
}

// One actor row in the all-visible match view: identity + team/controller + board position + vitals + the
// entry-snapshot parameters / equipment. The element is one of the 6 magic keys (its ring tint); down marks a
// fallen actor kept off the board.
function validateArenaActor(entry, label) {
  arenaObject(entry, label);
  return {
    actor_id: arenaString(entry.actor_id, `${label}.actor_id`),
    name: arenaString(entry.name, `${label}.name`),
    kind: arenaString(entry.kind, `${label}.kind`),
    team: entry.team === 'a' || entry.team === 'b' ? entry.team : (() => { throw new Error(`arena: ${label}.team must be 'a' or 'b' (got ${JSON.stringify(entry.team)})`); })(),
    controller: entry.controller === 'player' || entry.controller === 'ai' ? entry.controller : (() => { throw new Error(`arena: ${label}.controller must be 'player' or 'ai' (got ${JSON.stringify(entry.controller)})`); })(),
    x: arenaInteger(entry.x, `${label}.x`, { min: 0 }),
    y: arenaInteger(entry.y, `${label}.y`, { min: 0 }),
    hp: arenaInteger(entry.hp, `${label}.hp`, { min: 0 }),
    max_hp: arenaInteger(entry.max_hp, `${label}.max_hp`, { min: 0 }),
    mp: arenaInteger(entry.mp, `${label}.mp`, { min: 0 }),
    max_mp: arenaInteger(entry.max_mp, `${label}.max_mp`, { min: 0 }),
    element: arenaString(entry.element, `${label}.element`),
    down: arenaBoolean(entry.down, `${label}.down`),
    parameters: validateArenaActorParameters(entry.parameters, `${label}.parameters`),
    equipment: validateArenaActorEquipment(entry.equipment, `${label}.equipment`)
  };
}

// The combat events one action (or one replay turn) resolved, in resolution order. Every event carries its kind and its
// `from` / `to` tiles; the rest is per kind:
//   melee / cast  a strike — its element (null for melee), whether it hit, the HP it took (0 on a miss), whether it was a
//                 critical hit, and `whiff` (true only for an area throw that caught no one, which never hits)
//   heal          the restored resource ('hp' / 'mp'), its source ('spell' / 'item') and the amount actually restored
//   revive        the HP the ally stood up with (`to` is the tile it stood up on)
const ARENA_EVENT_KINDS = Object.freeze(['melee', 'cast', 'heal', 'revive']);
function validateArenaEventDetail(event, at) {
  if (event.kind === 'melee' || event.kind === 'cast') {
    if (event.element !== null) arenaString(event.element, `${at}.element`);
    arenaBoolean(event.hit, `${at}.hit`);
    arenaInteger(event.damage, `${at}.damage`, { min: 0 });
    arenaBoolean(event.crit, `${at}.crit`);
    if (arenaBoolean(event.whiff, `${at}.whiff`) && event.hit) throw new Error(`arena: ${at} is a whiff that hit`);
    return;
  }
  if (event.kind === 'heal') {
    if (event.resource !== 'hp' && event.resource !== 'mp') throw new Error(`arena: ${at}.resource must be hp / mp (got ${JSON.stringify(event.resource)})`);
    if (event.source !== 'spell' && event.source !== 'item') throw new Error(`arena: ${at}.source must be spell / item (got ${JSON.stringify(event.source)})`);
    arenaInteger(event.amount, `${at}.amount`, { min: 0 });
    return;
  }
  arenaInteger(event.amount, `${at}.amount`, { min: 1 });
}
export function validateArenaEvents(events, label) {
  arenaArray(events, label);
  events.forEach((event, index) => {
    const at = `${label}[${index}]`;
    arenaObject(event, at);
    if (!ARENA_EVENT_KINDS.includes(event.kind)) {
      throw new Error(`arena: ${at}.kind must be one of ${ARENA_EVENT_KINDS.join('/')} (got ${JSON.stringify(event.kind)})`);
    }
    for (const end of ['from', 'to']) {
      arenaObject(event[end], `${at}.${end}`);
      arenaInteger(event[end].x, `${at}.${end}.x`, { min: 0 });
      arenaInteger(event[end].y, `${at}.${end}.y`, { min: 0 });
    }
    validateArenaEventDetail(event, at);
  });
  return events;
}

// The all-visible spectator/player view of a single match: board dimensions + tiles, both teams' actors,
// round / status / winner, and log (the combat events travel beside the view). When a living player controller is present it
// also carries that fighter's castable elements, self-heal state, revive gate, and usable consumables — a
// present-but-malformed player block fails fast. A standalone (no-player / replay) view carries none.
const ARENA_MATCH_STATUSES = Object.freeze(['active', 'a_won', 'b_won']);
export function validateArenaMatchView(view, label = 'arena match view') {
  arenaObject(view, label);
  if (!ARENA_MATCH_STATUSES.includes(view.status)) {
    throw new Error(`arena: ${label}.status must be one of ${ARENA_MATCH_STATUSES.join('/')} (got ${JSON.stringify(view.status)})`);
  }
  if (view.winner !== null && view.winner !== 'a' && view.winner !== 'b') {
    throw new Error(`arena: ${label}.winner must be null / 'a' / 'b' (got ${JSON.stringify(view.winner)})`);
  }
  const width = arenaInteger(view.width, `${label}.width`, { min: 1 });
  const height = arenaInteger(view.height, `${label}.height`, { min: 1 });
  const tiles = arenaArray(view.tiles, `${label}.tiles`);
  if (tiles.length !== height) throw new Error(`arena: ${label}.tiles must have ${height} rows (got ${tiles.length})`);
  for (let y = 0; y < height; y += 1) {
    const row = arenaArray(tiles[y], `${label}.tiles[${y}]`);
    if (row.length !== width) throw new Error(`arena: ${label}.tiles[${y}] must have ${width} cells (got ${row.length})`);
  }
  arenaInteger(view.round, `${label}.round`, { min: 1 });
  arenaBoolean(view.active, `${label}.active`);
  const actors = arenaArray(view.actors, `${label}.actors`).map((actor, index) => validateArenaActor(actor, `${label}.actors[${index}]`));
  arenaArray(view.log, `${label}.log`);
  // The player block is present exactly when a living player controller is up (arenaMatchView attaches it).
  const hasPlayerBlock = Object.prototype.hasOwnProperty.call(view, 'player_actor_id');
  if (hasPlayerBlock) {
    arenaString(view.player_actor_id, `${label}.player_actor_id`);
    arenaInteger(view.spell_max_range, `${label}.spell_max_range`, { min: 1 });
    const castable = arenaArray(view.castable_elements, `${label}.castable_elements`);
    for (let index = 0; index < castable.length; index += 1) {
      const spell = arenaObject(castable[index], `${label}.castable_elements[${index}]`);
      arenaString(spell.element, `${label}.castable_elements[${index}].element`);
      arenaInteger(spell.mp_cost, `${label}.castable_elements[${index}].mp_cost`, { min: 0 });
    }
    const healing = arenaObject(view.healing_spell, `${label}.healing_spell`);
    if (healing.action_type !== 'heal_spell') throw new Error(`arena: ${label}.healing_spell.action_type must be 'heal_spell' (got ${JSON.stringify(healing.action_type)})`);
    arenaInteger(healing.mp_cost, `${label}.healing_spell.mp_cost`, { min: 0 });
    arenaInteger(healing.heal_amount, `${label}.healing_spell.heal_amount`, { min: 0 });
    arenaBoolean(healing.can_use, `${label}.healing_spell.can_use`);
    arenaArray(view.consumables, `${label}.consumables`);
    arenaBoolean(view.revive_used, `${label}.revive_used`);
  }
  return view;
}

// ----- tournament / selection state view -----

function validateArenaUnit(entry, index) {
  const label = `state.units[${index}]`;
  arenaObject(entry, label);
  arenaString(entry.unit_id, `${label}.unit_id`);
  arenaBoolean(entry.is_player_unit, `${label}.is_player_unit`);
  const actors = arenaArray(entry.actors, `${label}.actors`);
  if (actors.length === 0) throw new Error(`arena: ${label}.actors must not be empty`);
  for (let i = 0; i < actors.length; i += 1) {
    const actor = arenaObject(actors[i], `${label}.actors[${i}]`);
    arenaString(actor.actor_id, `${label}.actors[${i}].actor_id`);
    arenaString(actor.name, `${label}.actors[${i}].name`);
    arenaString(actor.kind, `${label}.actors[${i}].kind`);
    arenaString(actor.controller, `${label}.actors[${i}].controller`);
    validateArenaActorParameters(actor.parameters, `${label}.actors[${i}].parameters`);
    validateArenaActorEquipment(actor.equipment, `${label}.actors[${i}].equipment`);
  }
  return entry;
}

function validateArenaBracketMatch(entry, round, index) {
  const label = `state.bracket.rounds[${round}][${index}]`;
  arenaObject(entry, label);
  arenaString(entry.match_id, `${label}.match_id`);
  arenaInteger(entry.round, `${label}.round`, { min: 0 });
  arenaInteger(entry.index, `${label}.index`, { min: 0 });
  // Rounds 1-3 start with null participants (filled as winners resolve); round 0 is seeded. Both are valid.
  if (entry.team_a_unit_id !== null) arenaString(entry.team_a_unit_id, `${label}.team_a_unit_id`);
  if (entry.team_b_unit_id !== null) arenaString(entry.team_b_unit_id, `${label}.team_b_unit_id`);
  if (entry.winner_unit_id !== null) arenaString(entry.winner_unit_id, `${label}.winner_unit_id`);
  arenaBoolean(entry.is_player_match, `${label}.is_player_match`);
  arenaBoolean(entry.is_auto, `${label}.is_auto`);
  arenaBoolean(entry.resolved, `${label}.resolved`);
  return entry;
}

function validateArenaSelectionView(payload) {
  const modes = arenaArray(payload.modes, 'state.modes');
  if (modes.length !== ARENA_MODES.length) throw new Error(`arena: state.modes must list ${ARENA_MODES.length} modes (got ${modes.length})`);
  for (let index = 0; index < modes.length; index += 1) {
    const mode = arenaObject(modes[index], `state.modes[${index}]`);
    if (!ARENA_MODES.includes(mode.mode)) throw new Error(`arena: state.modes[${index}].mode must be one of ${ARENA_MODES.join('/')} (got ${JSON.stringify(mode.mode)})`);
    arenaBoolean(mode.available, `state.modes[${index}].available`);
    if (mode.reason !== null && !ARENA_MODE_UNAVAILABLE_REASONS.includes(mode.reason)) throw new Error(`unknown arena mode unavailable reason: ${JSON.stringify(mode.reason)}`);
  }
  if (payload.buddy !== null) {
    const buddy = arenaObject(payload.buddy, 'state.buddy');
    arenaString(buddy.character_id, 'state.buddy.character_id');
    arenaString(buddy.display_name, 'state.buddy.display_name');
    arenaString(buddy.kind, 'state.buddy.kind');
  }
  return {
    phase: 'selection',
    week: arenaInteger(payload.week, 'state.week', { min: 0 }),
    modes: payload.modes,
    buddy: payload.buddy
  };
}

function validateArenaTournamentStateView(payload) {
  if (!ARENA_MODES.includes(payload.mode)) throw new Error(`arena: state.mode must be one of ${ARENA_MODES.join('/')} (got ${JSON.stringify(payload.mode)})`);
  if (payload.status !== 'active' && payload.status !== 'concluded') {
    throw new Error(`arena: state.status must be 'active' / 'concluded' (got ${JSON.stringify(payload.status)})`);
  }
  arenaString(payload.player_unit_id, 'state.player_unit_id');
  arenaInteger(payload.wins, 'state.wins', { min: 0 });
  arenaBoolean(payload.terminal, 'state.terminal');
  if (payload.outcome !== null) arenaOutcomeLabel(payload.outcome);
  const units = arenaArray(payload.units, 'state.units');
  if (units.length !== ARENA_BRACKET_UNIT_COUNT) throw new Error(`arena: state.units must list ${ARENA_BRACKET_UNIT_COUNT} units (got ${units.length})`);
  units.forEach(validateArenaUnit);
  const bracket = arenaObject(payload.bracket, 'state.bracket');
  const rounds = arenaArray(bracket.rounds, 'state.bracket.rounds');
  if (rounds.length !== ARENA_ROUND_COUNT) throw new Error(`arena: state.bracket.rounds must have ${ARENA_ROUND_COUNT} rounds (got ${rounds.length})`);
  rounds.forEach((round, roundIndex) => {
    arenaArray(round, `state.bracket.rounds[${roundIndex}]`).forEach((match, index) => validateArenaBracketMatch(match, roundIndex, index));
  });
  if (payload.current_match_id !== null) arenaString(payload.current_match_id, 'state.current_match_id');
  if (payload.content_result !== null) arenaObject(payload.content_result, 'state.content_result');
  if (payload.current_match !== null) validateArenaMatchView(payload.current_match, 'state.current_match');
  return {
    phase: 'tournament',
    week: arenaInteger(payload.week, 'state.week', { min: 0 }),
    mode: payload.mode,
    status: payload.status,
    player_unit_id: payload.player_unit_id,
    wins: payload.wins,
    terminal: payload.terminal,
    outcome: payload.outcome,
    units: payload.units,
    bracket: payload.bracket,
    current_match_id: payload.current_match_id,
    content_result: payload.content_result,
    current_match: payload.current_match
  };
}

// Validate + normalize the whole GET /api/arena/state (or POST enter / action tournament) envelope. Fail-fast
// on any malformed field BEFORE the selection cards / bracket render, so a broken response never paints a
// partial arena.
export function validateArenaState(payload) {
  arenaObject(payload, 'arena state');
  if (!ARENA_PHASES.includes(payload.phase)) {
    throw new Error(`arena: state.phase must be one of ${ARENA_PHASES.join('/')} (got ${JSON.stringify(payload.phase)})`);
  }
  return payload.phase === 'selection'
    ? validateArenaSelectionView(payload)
    : validateArenaTournamentStateView(payload);
}

// Validate the arena content-result detail (the reward + outcome shown on the terminal result panel). A
// missing/mis-shaped detail is a broken contract and throws before the result panel renders.
export function validateArenaContentResult(detail) {
  arenaObject(detail, 'arena content_result');
  arenaOutcomeLabel(detail.outcome);
  if (!ARENA_MODES.includes(detail.mode)) throw new Error(`arena: content_result.mode must be one of ${ARENA_MODES.join('/')} (got ${JSON.stringify(detail.mode)})`);
  arenaInteger(detail.wins, 'content_result.wins', { min: 0 });
  arenaInteger(detail.prize_money, 'content_result.prize_money', { min: 0 });
  const materials = arenaArray(detail.materials, 'content_result.materials');
  const validatedMaterials = materials.map((item, index) => {
    arenaObject(item, `content_result.materials[${index}]`);
    return {
      item_id: arenaString(item.item_id, `content_result.materials[${index}].item_id`),
      display_name: arenaString(item.display_name, `content_result.materials[${index}].display_name`),
      quantity: arenaInteger(item.quantity, `content_result.materials[${index}].quantity`, { min: 1 })
    };
  });
  return { outcome: detail.outcome, mode: detail.mode, wins: detail.wins, prize_money: detail.prize_money, materials: validatedMaterials };
}

// The five voices one match carries (east = team a, west = team b), mirroring the backend closed set
// (arenaTournament.mjs ARENA_VOICE_KEYS).
const ARENA_VOICE_KEYS = Object.freeze(['opening', 'east_edge', 'west_edge', 'east_wins', 'west_wins']);

// Validate the POST /api/arena/match/voices envelope: the match id + exactly the five voices, each a non-empty
// string. A missing / empty / extra voice fails fast before any voice paints (no silent blank voice).
export function validateArenaVoicesResponse(payload) {
  arenaObject(payload, 'arena voices');
  arenaObject(payload.voices, 'voices.voices');
  const extra = Object.keys(payload.voices).filter((key) => !ARENA_VOICE_KEYS.includes(key));
  if (extra.length) throw new Error(`arena: voices.voices carries unknown keys ${extra.join('/')}`);
  return {
    match_id: arenaString(payload.match_id, 'voices.match_id'),
    voices: Object.fromEntries(ARENA_VOICE_KEYS.map((key) => [key, arenaString(payload.voices[key], `voices.voices.${key}`)]))
  };
}

// Validate the POST /api/arena/result-flavor envelope: the outcome + the generated 実況一文. Fail-fast on a
// malformed outcome / empty flavor before the result panel updates.
export function validateArenaResultFlavorResponse(payload) {
  arenaObject(payload, 'arena result flavor');
  arenaOutcomeLabel(payload.outcome);
  return {
    outcome: payload.outcome,
    flavor: arenaString(payload.flavor, 'result_flavor.flavor')
  };
}

// Validate the GET /api/arena/match/:id/replay envelope: the resolved auto match's identity + the full
// per-turn log (each turn a {view, events}) recomputed from the seed. A malformed turn / view fails fast
// before the replay plays.
export function validateArenaReplay(payload) {
  arenaObject(payload, 'arena replay');
  arenaString(payload.match_id, 'replay.match_id');
  arenaInteger(payload.round, 'replay.round', { min: 0 });
  arenaString(payload.winner_unit_id, 'replay.winner_unit_id');
  const turns = arenaArray(payload.turns, 'replay.turns');
  if (turns.length === 0) throw new Error('arena: replay.turns must not be empty');
  turns.forEach((turn, index) => {
    arenaObject(turn, `replay.turns[${index}]`);
    validateArenaMatchView(turn.view, `replay.turns[${index}].view`);
    validateArenaEvents(turn.events, `replay.turns[${index}].events`);
  });
  return payload;
}

// ----- pure board pathfinding & spell reach (matching arenaEngine / combatGeometry rules) -----

const ARENA_CARDINAL_DIRECTIONS = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1]]);

function arenaInBounds(view, x, y) {
  return x >= 0 && y >= 0 && x < view.width && y < view.height;
}

function arenaIsFloor(view, x, y) {
  return arenaInBounds(view, x, y) && view.tiles[y][x] === 'floor';
}

function arenaPathKey(x, y) {
  return `${x},${y}`;
}

// Wall line-of-sight check matching app/src/dungeon/combatGeometry.mjs hasLineOfSight.
export function hasArenaLineOfSight(view, from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  for (let step = 1; step < steps; step += 1) {
    const x = Math.round(from.x + (dx * step) / steps);
    const y = Math.round(from.y + (dy * step) / steps);
    if (!arenaIsFloor(view, x, y)) return false;
  }
  return true;
}

// Whether a player spell can reach target (Manhattan distance <= view.spell_max_range + clear wall LoS).
export function canArenaSpellReach(view, player, target) {
  arenaInteger(view.spell_max_range, 'arena match view.spell_max_range', { min: 1 });
  const dist = Math.abs(target.x - player.x) + Math.abs(target.y - player.y);
  return dist <= view.spell_max_range && hasArenaLineOfSight(view, player, target);
}

// Deterministic 4-neighbor BFS shortest path from the living player to a floor tile (empty or downed-only),
// avoiding walls and living actors. Returns [{x, y}, ...] (excluding start, including goal) or null.
export function findArenaPath(view, targetX, targetY) {
  if (!Number.isInteger(targetX) || !Number.isInteger(targetY) || !arenaInBounds(view, targetX, targetY)) {
    throw new Error(`arena path target must be an integer cell on the board: (${targetX}, ${targetY})`);
  }
  const player = view.actors.find((actor) => actor.actor_id === view.player_actor_id);
  if (!player || player.down) return null;
  if (targetX === player.x && targetY === player.y) return null;
  if (!arenaIsFloor(view, targetX, targetY)) return null;
  const occupied = new Set(
    view.actors
      .filter((actor) => !actor.down && actor.actor_id !== player.actor_id)
      .map((actor) => arenaPathKey(actor.x, actor.y))
  );
  const goalKey = arenaPathKey(targetX, targetY);
  if (occupied.has(goalKey)) return null;

  const startKey = arenaPathKey(player.x, player.y);
  const cameFrom = new Map([[startKey, null]]);
  const queue = [{ x: player.x, y: player.y }];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    for (const [dx, dy] of ARENA_CARDINAL_DIRECTIONS) {
      const nx = current.x + dx;
      const ny = current.y + dy;
      const key = arenaPathKey(nx, ny);
      if (cameFrom.has(key) || !arenaIsFloor(view, nx, ny) || occupied.has(key)) continue;
      cameFrom.set(key, current);
      if (key === goalKey) {
        const path = [{ x: nx, y: ny }];
        for (let step = current; arenaPathKey(step.x, step.y) !== startKey; step = cameFrom.get(arenaPathKey(step.x, step.y))) {
          path.unshift({ x: step.x, y: step.y });
        }
        return path;
      }
      queue.push({ x: nx, y: ny });
    }
  }
  return null;
}

// Whether arena click auto-move must stop after one resolved step.
export function shouldStopArenaAutoMove(prevView, nextView) {
  if (!nextView || !nextView.active) return true;
  if (nextView.action_error !== undefined) return true;
  if (!Object.prototype.hasOwnProperty.call(nextView, 'player_actor_id')) return true;
  const prevPlayer = prevView.actors.find((actor) => actor.actor_id === prevView.player_actor_id);
  const nextPlayer = nextView.actors.find((actor) => actor.actor_id === nextView.player_actor_id);
  if (!prevPlayer || !nextPlayer || nextPlayer.down) return true;
  if (nextPlayer.hp < prevPlayer.hp) return true;
  return false;
}
