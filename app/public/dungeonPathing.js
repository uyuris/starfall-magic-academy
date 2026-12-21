// ダンジョンの盤の経路と射線（FS-20261202-90）: server が毎手番返す dungeon view だけを読む純関数の集まり。DOM にも fetch にも
// 触れない。盤の升目を押したときの自動移動の経路（決定的な 4 近傍 BFS）、自動移動を止める合図、離れた敵へ向けた魔法の射線
// （貫通の魔法は壁か盤の端まで延びる線と巻き込む敵）を返す。
//
// 射線のラスタ規則は server の共有幾何（app/src/dungeon/combatGeometry.mjs の hasLineOfSight / pierceLineCells）と升目単位で
// 一致させる: 始点から終点へのチェビシェフ距離を steps とし、各 step の補間座標を Math.round で丸めた升目を辿る。

const TILE_FLOOR = 'floor';
// 4 近傍の向き。順序は server の CARDINAL_DIRECTIONS と同じ（右・左・下・上）で、BFS の同着をこの順で決める。
const CARDINAL_DIRECTIONS = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1]]);

export const DUNGEON_SPELL_LINE_KINDS = Object.freeze(['cast', 'pierce_spell']);

function requireBoard(view) {
  if (!view || typeof view !== 'object') throw new Error('dungeon view is required');
  if (!Number.isInteger(view.width) || !Number.isInteger(view.height) || view.width <= 0 || view.height <= 0) {
    throw new Error(`dungeon view needs positive integer width/height: ${view.width}x${view.height}`);
  }
  if (!Array.isArray(view.tiles) || view.tiles.length !== view.height) throw new Error('dungeon view tiles must have one row per height');
  if (!view.player || !Number.isInteger(view.player.x) || !Number.isInteger(view.player.y)) {
    throw new Error('dungeon view player needs integer x/y');
  }
  if (!Array.isArray(view.enemies)) throw new Error('dungeon view enemies must be an array');
  for (const layer of ['visible', 'explored']) {
    if (!Array.isArray(view[layer]) || view[layer].length !== view.height) throw new Error(`dungeon view ${layer} must have one row per height`);
  }
}

function inBounds(view, x, y) {
  return x >= 0 && y >= 0 && x < view.width && y < view.height;
}

function isFloor(view, x, y) {
  return inBounds(view, x, y) && view.tiles[y][x] === TILE_FLOOR;
}

// 視界範囲内か、一度でも見た升目。
function isKnown(view, x, y) {
  return view.visible[y][x] === true || view.explored[y][x] === true;
}

function livingCompanion(view) {
  return view.companion && !view.companion.down ? view.companion : null;
}

function pathKey(x, y) {
  return `${x},${y}`;
}

// 主人公からの、盤の升目 (targetX, targetY) へ歩いて着くまでの最短経路。返すのは升目の列 [{x, y}, ...]（始点を含まず終点を含む）。
// 通れる升目は、視界範囲内か一度見た床（階段・落ちている物の升目も床）と、生きている同行者の升目（踏み込むと入れ替わる）。見えている
// 生きた敵の升目は通れない。行き先に取れるのは、そうした床と、主人公に上下左右で隣り合う生きた同行者の升目。まだ見ていない升目・壁・
// 敵のいる升目・主人公自身の升目・着けない升目は null。座標が整数でないか盤の外なら throw。
export function findDungeonPath(view, targetX, targetY) {
  requireBoard(view);
  if (!Number.isInteger(targetX) || !Number.isInteger(targetY) || !inBounds(view, targetX, targetY)) {
    throw new Error(`dungeon path target must be an integer cell on the board: (${targetX}, ${targetY})`);
  }
  const start = view.player;
  if (targetX === start.x && targetY === start.y) return null;
  const enemyCells = new Set(view.enemies.map((enemy) => pathKey(enemy.x, enemy.y)));
  if (enemyCells.has(pathKey(targetX, targetY))) return null;
  const companion = livingCompanion(view);
  const companionKey = companion ? pathKey(companion.x, companion.y) : null;
  if (companionKey === pathKey(targetX, targetY)) {
    return Math.abs(targetX - start.x) + Math.abs(targetY - start.y) === 1 ? [{ x: targetX, y: targetY }] : null;
  }
  if (!isFloor(view, targetX, targetY) || !isKnown(view, targetX, targetY)) return null;

  const passable = (x, y) => isFloor(view, x, y) && isKnown(view, x, y) && !enemyCells.has(pathKey(x, y));
  const startKey = pathKey(start.x, start.y);
  const cameFrom = new Map([[startKey, null]]);
  const queue = [{ x: start.x, y: start.y }];
  const goalKey = pathKey(targetX, targetY);
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    for (const [dx, dy] of CARDINAL_DIRECTIONS) {
      const nx = current.x + dx;
      const ny = current.y + dy;
      const key = pathKey(nx, ny);
      if (cameFrom.has(key) || !passable(nx, ny)) continue;
      cameFrom.set(key, current);
      if (key === goalKey) {
        const path = [{ x: nx, y: ny }];
        for (let step = current; pathKey(step.x, step.y) !== startKey; step = cameFrom.get(pathKey(step.x, step.y))) {
          path.unshift({ x: step.x, y: step.y });
        }
        return path;
      }
      queue.push({ x: nx, y: ny });
    }
  }
  return null;
}

// 自動移動の一手ごとに、続けてよいかを決める。止める（true）のは次のどれか: 手番の応答が終わりの結果（run の終わり・同行 run の
// 確定待ち）か active でない／action_error が付いた／milestone_callout が発火した／階が変わった／前の view に居なかった敵が視界の
// 中に現れた／主人公か同行者の HP が減った。進行中の応答の milestone_callout が欠けていれば throw（dungeonDo と同じ契約）。
export function shouldStopDungeonAutoMove(prevView, nextView) {
  requireBoard(prevView);
  if (!nextView || typeof nextView !== 'object') throw new Error('next dungeon view is required');
  if (nextView.ended === true || nextView.active !== true) return true;
  requireBoard(nextView);
  if (nextView.milestone_callout === undefined) throw new Error('dungeon action view is missing milestone_callout');
  if (nextView.action_error !== undefined) return true;
  if (nextView.milestone_callout !== null) return true;
  if (nextView.floor !== prevView.floor) return true;
  const seen = new Set(prevView.enemies.map((enemy) => enemy.uid));
  if (nextView.enemies.some((enemy) => !seen.has(enemy.uid))) return true;
  if (nextView.player.hp < prevView.player.hp) return true;
  if (prevView.companion && nextView.companion && nextView.companion.hp < prevView.companion.hp) return true;
  return false;
}

// from から to までの直線が壁（と盤の外）に遮られないか。server の hasLineOfSight と同じ規則。
export function hasDungeonLineOfSight(view, from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  for (let step = 1; step < steps; step += 1) {
    const x = Math.round(from.x + (dx * step) / steps);
    const y = Math.round(from.y + (dy * step) / steps);
    if (!isFloor(view, x, y)) return false;
  }
  return true;
}

// from の一つ先から through を通り、壁か盤の端に当たるまで同じ補間で延びる床の升目の列。server の pierceLineCells と同じ規則。
export function dungeonPierceLineCells(view, from, through) {
  const dx = through.x - from.x;
  const dy = through.y - from.y;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  if (steps === 0) throw new Error('pierce line requires from and through to be distinct cells');
  const cells = [];
  for (let step = 1; ; step += 1) {
    const x = Math.round(from.x + (dx * step) / steps);
    const y = Math.round(from.y + (dy * step) / steps);
    if (!isFloor(view, x, y)) break;
    cells.push({ x, y });
  }
  return cells;
}

// 主人公から、視界内の敵 targetUid へ向けた魔法の線。
//   kind 'cast'         → cells は主人公の一つ先から敵の升目まで（敵の升目を含む）、hit_uids は [targetUid]。
//   kind 'pierce_spell' → cells は敵を通って壁か盤の端まで延びる床の全升目、hit_uids はその線の上に立つ視界内の敵の uid を
//                         主人公に近い順に（server が巻き込む順と同じ）。
// view.enemies は server が視界内の生きた敵だけを載せた列で、その中に targetUid が無ければ throw。kind が閉集合の外でも throw。
export function computeDungeonSpellLine(view, targetUid, { kind } = {}) {
  requireBoard(view);
  if (!DUNGEON_SPELL_LINE_KINDS.includes(kind)) {
    throw new Error(`dungeon spell line kind must be one of ${DUNGEON_SPELL_LINE_KINDS.join(', ')}: ${JSON.stringify(kind)}`);
  }
  if (typeof targetUid !== 'string' || targetUid.length === 0) throw new Error(`dungeon spell target uid must be a non-empty string: ${JSON.stringify(targetUid)}`);
  const target = view.enemies.find((enemy) => enemy.uid === targetUid);
  if (!target) throw new Error(`dungeon spell target is not a visible enemy: ${targetUid}`);
  if (kind === 'cast') {
    const dx = target.x - view.player.x;
    const dy = target.y - view.player.y;
    const steps = Math.max(Math.abs(dx), Math.abs(dy));
    const cells = [];
    for (let step = 1; step <= steps; step += 1) {
      cells.push({ x: Math.round(view.player.x + (dx * step) / steps), y: Math.round(view.player.y + (dy * step) / steps) });
    }
    return { kind, target_uid: targetUid, cells, hit_uids: [targetUid] };
  }
  const cells = dungeonPierceLineCells(view, view.player, target);
  const enemyByCell = new Map(view.enemies.map((enemy) => [pathKey(enemy.x, enemy.y), enemy.uid]));
  const hitUids = cells.map((cell) => enemyByCell.get(pathKey(cell.x, cell.y))).filter((uid) => uid !== undefined);
  return { kind, target_uid: targetUid, cells, hit_uids: hitUids };
}
