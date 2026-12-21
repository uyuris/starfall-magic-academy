// 撮影・試運転ツール（scripts/ 配下）が共通で使う補助モジュール。
// 各ツールは自分の筋書きと固定応答 LM の応答集合だけを持ち、次の手順をここから読み込む:
//
//   製品の起こし方        startProduct — 製品（createServer・initializeNewPlayArea・runtimePaths）を、OS の一時ディレクトリに作った
//                         新しいプレイの上で、ツールの process の中に起こす。
//   固定応答の LM の骨組み fixtureLm — 応答の集合はツールが answer として渡す。answer が throw した要求（閉じた集合の外）は 500 と
//                         `fixture-lm 500:` の log になり、failures に積まれる（product.guard() が撮影ごと止める）。
//   CDP の操作            openPage — 非表示ウィンドウを CDP で操作する（待機・クリック・入力・撮影・要求の一時停止・フレーム受信）。
//   待機判定式            motionSettled・IMAGES_LOADED・LOADING_ACTIVE・VEIL_UP・HUB_READY・arrived・settled。
//   ハブまでの手順        walkToSlot・awaitHub・sayOnHub。
//
// electron は openPage の中で読み込む（node で動かすツールがこの部品のほかの口だけを使えるように）。
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

const HOST = '127.0.0.1';
export const FIXTURE_CHAT_MODEL = 'capture-chat';
export const FIXTURE_REFLECTION_MODEL = 'capture-reflection';
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => resolve(server.address().port));
  });
}

// まだ開いている接続（閉じたウィンドウの要求が残した socket など）を待たずに切ってから閉じる。
function closeServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

export async function writeJson(root, relativePath, value) {
  const full = path.join(root, relativePath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function findFiles(dir, name) {
  const found = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await findFiles(full, name));
    else if (entry.name === name) found.push(full);
  }
  return found;
}

// ── 固定応答の LM の骨組み ───────────────────────────────────────────────────────────────────────────────────
// answer(body, req) はツールの応答の集合で、{ kind, content } を返す（Promise でもよい）。throw した要求は集合の外で、500 と
// `fixture-lm 500:` の log になり failures に積まれる。答えた要求の kind は log に積まれる。答えに添えられるもの:
//   delayMs  答える前に待つ ms。
//   status   500 のとき、ツールの筋書きが決めた失敗として content を error に 500 を返す（failures には積まない）。
export function fixtureLm(answer) {
  const failures = [];
  const log = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let reply;
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      reply = await answer(body, req);
    } catch (error) {
      failures.push(error.message);
      console.log(`fixture-lm 500: ${error.message}`);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error.message) }));
      return;
    }
    log.push(reply.kind);
    if (reply.delayMs) await sleep(reply.delayMs);
    if (reply.status === 500) {
      console.log(`fixture-lm 500 (scripted): ${reply.content}`);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: reply.content }));
      return;
    }
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: reply.content } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    const characters = [...reply.content];
    for (let index = 0; index < characters.length; index += 3) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: characters.slice(index, index + 3).join('') } }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  return { server, failures, log };
}

// ── 製品の起こし方 ───────────────────────────────────────────────────────────────────────────────────────────
// repoRoot の製品（app/src・app/public・data・content・assets）を、OS の一時ディレクトリ（tmpPrefix）に作った新しいプレイの上で
// この process の中に起こす。リポの data/mutable は読み書きしない。
//   lm({ hubLines, product })  LM のサーバー { server, failures, log } を返す。固定応答なら fixtureLm(ツールの answer)。config(lmBase)
//                              を添えると、それを製品の lmstudio.json に書く（添えなければ固定応答の LM 向けの設定）。
//   playArea                   initializeNewPlayArea に渡す遊び方（既定は routing・案内人 fallen_star）。
//   stage({ root, product })   runtime-paths の宣言を書く前に一時ディレクトリへ手を入れ、宣言の差し替え分を返す（省略可）。
//   prepare({ root, play, product, hubLines })  新しいプレイへの仕込み。返したものは prepared で受け取る（省略可）。
// 返すもの: base・root・play・hubLines（行き先 id → ハブで言う一行）・lmFailures・lmLog・prepared・product（app/src の読み込み）・
// guard()（LM の failures が 1 件でもあれば throw）・stop()。
export async function startProduct({ repoRoot, tmpPrefix, lm, playArea = { playMode: 'routing', routingPersonaVariant: 'fallen_star' }, stage = null, prepare = null }) {
  const product = (relative) => import(path.join(repoRoot, 'app/src', relative));
  const { createServer } = await product('server.mjs');
  const { runtimePathsManifestFilename } = await product('runtimePaths.mjs');
  const { initializeNewPlayArea } = await product('playSession.mjs');
  const { routingDestinations } = await product('routingDestinations.mjs');
  const hubLines = Object.fromEntries(routingDestinations.map((destination) => [destination.id, `今週は${destination.label}に行きたい。`]));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), tmpPrefix));
  const closers = [];
  const stop = async () => {
    for (const close of closers.reverse()) await close();
    await fs.rm(root, { recursive: true, force: true });
  };
  try {
    await fs.cp(path.join(repoRoot, 'data/definitions'), path.join(root, 'data/definitions'), { recursive: true });
    await fs.cp(path.join(repoRoot, 'data/seeds'), path.join(root, 'data/seeds'), { recursive: true });
    await fs.cp(path.join(repoRoot, 'data/seeds/game_data'), path.join(root, 'data/mutable/game_data'), { recursive: true });
    const staged = stage === null ? {} : await stage({ root, product });
    await writeJson(root, runtimePathsManifestFilename, {
      configRoot: path.join(root, 'app/config'),
      definitionsRoot: path.join(root, 'data/definitions/game_data'),
      seedsRoot: path.join(root, 'data/seeds/game_data'),
      mutableRoot: path.join(root, 'data/mutable/game_data'),
      characterContentRoot: path.join(repoRoot, 'content/characters'),
      creatureContentRoot: path.join(repoRoot, 'content/creatures'),
      canonicalAssetsRoot: path.join(repoRoot, 'assets/canonical'),
      publicRoot: path.join(repoRoot, 'app/public'),
      resourceRoot: root,
      ...staged
    });
    const play = await initializeNewPlayArea({ root, ...playArea });
    const prepared = prepare === null ? null : await prepare({ root, play, product, hubLines });
    const model = await lm({ hubLines, product });
    const lmPort = await listen(model.server);
    closers.push(() => closeServer(model.server));
    const lmBase = `http://${HOST}:${lmPort}/v1`;
    await writeJson(root, 'app/config/lmstudio.json', model.config ? model.config(lmBase) : {
      provider: 'lmstudio',
      base_url: lmBase,
      chat_model: FIXTURE_CHAT_MODEL,
      reflection_model: FIXTURE_REFLECTION_MODEL,
      timeout_ms: 120000,
      stream: true,
      thinking_effort: null,
      mock_provider_enabled: false
    });
    const server = createServer({
      root,
      publicRoot: path.join(repoRoot, 'app/public'),
      canonicalAssetsRoot: path.join(repoRoot, 'assets/canonical'),
      playModeSettingsPath: path.join(root, 'app/config/play-mode.json'),
      conversationPopupSettingsPath: path.join(root, 'app/config/conversation-popup.json'),
      audioSettingsPath: path.join(root, 'app/config/audio.json'),
      lmStudioConfigPath: path.join(root, 'app/config/lmstudio.json')
    });
    const port = await listen(server);
    closers.push(() => closeServer(server));
    return {
      base: `http://${HOST}:${port}`,
      root,
      play,
      hubLines,
      lmFailures: model.failures,
      lmLog: model.log,
      prepared,
      product,
      guard() {
        if (model.failures.length > 0) throw new Error(`LM failed: ${model.failures.join(' | ')}`);
      },
      stop
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

// ── CDP の手回し ─────────────────────────────────────────────────────────────────────────────────────────────
// 非表示ウィンドウを viewport の大きさ・DPR 1 で開き、CDP をつなぐ。CDP は実の頁（about:blank）を load してから送る。
//   guard        waitFor が待つたびに呼ぶ関所（LM の 500 で待機を止める）。
//   diagnose     waitFor が時間切れのとき、エラーの文に添える頁の姿を返す式（省略可）。
//   pollMs       waitFor が predicate を再確認する間隔。
//   typeCharMs   type が一字ごとに置く間。null なら一度に入れる。
//   motion       prefers-reduced-motion の emulation（'no-preference'・'reduce'）。null なら emulation しない。
// 返す page は win・cdp・send・js を持つので、ツール独自の操作はツール側で page に足す。
export async function openPage({ viewport, guard, diagnose = null, pollMs = 30, typeCharMs = 20, motion = 'no-preference' }) {
  const { BrowserWindow } = await import('electron');
  const win = new BrowserWindow({ width: viewport.width, height: viewport.height, useContentSize: true, show: false, webPreferences: { backgroundThrottling: false } });
  const pageErrors = [];
  win.webContents.on('console-message', (event, level, message) => {
    if (level === 3) {
      pageErrors.push(message);
      console.log(`renderer-error: ${message}`);
    }
  });
  await win.loadURL('about:blank');
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  const send = (method, params = {}) => cdp.sendCommand(method, params);
  await send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  if (motion !== null) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
  const js = (expr) => win.webContents.executeJavaScript(expr);
  // CDP Fetch: 止める要求の規則。paused の要求は規則の decide が 'hold' なら保持し、'fail' なら失敗させ、'pass' ならそのまま進める。
  // リスナーは最初の hold で付ける（Fetch を自分のリスナーで裁くツールの邪魔をしない）。
  const rules = [];
  const holds = [];
  let fetchListening = false;
  const onFetchPaused = (event, method, params) => {
    if (method !== 'Fetch.requestPaused') return;
    const rule = rules.find((entry) => !entry.done && params.request.url.includes(entry.fragment) && (!entry.method || entry.method === params.request.method));
    if (!rule) {
      send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      return;
    }
    rule.decide(params).then((verdict) => {
      if (verdict === 'pass') return send('Fetch.continueRequest', { requestId: params.requestId });
      rule.done = true;
      if (verdict === 'fail') return send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'ConnectionRefused' }).then(() => rule.resolve(params));
      rule.requestId = params.requestId;
      rule.heldAt = Date.now();
      rule.resolve(params);
      return null;
    }).catch((error) => console.log(`fetch rule error: ${error.message}`));
  };
  async function syncFetch() {
    const active = rules.filter((entry) => !entry.done || entry.requestId);
    if (active.length === 0) await send('Fetch.disable');
    else await send('Fetch.enable', { patterns: active.map((entry) => ({ urlPattern: `*${entry.fragment}*`, requestStage: 'Request' })) });
  }
  // 画面のフレーム（CDP の screencast）: 画面が再描画されるたびに届くフレームを、描画時刻（ms）と一緒に受ける。
  let cast = null;
  let castListening = false;
  const onCastFrame = (event, method, params) => {
    if (method !== 'Page.screencastFrame') return;
    if (cast !== null) {
      if (params.metadata.timestamp === undefined) throw new Error('a screencast frame came without its timestamp');
      cast.push({ at: params.metadata.timestamp * 1000, receivedAt: Date.now(), png: Buffer.from(params.data, 'base64') });
    }
    send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch((error) => console.log(`screencast ack: ${error.message}`));
  };
  const page = {
    win,
    cdp,
    send,
    js,
    viewport,
    pageErrors,
    holds,
    async load(url) {
      await win.loadURL(url);
      const measured = await js('({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })');
      if (measured.w !== viewport.width || measured.h !== viewport.height || measured.dpr !== 1) throw new Error(`viewport ${JSON.stringify(measured)}`);
    },
    async waitFor(predicate, label, timeoutMs = 30000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        guard();
        const ok = await js(`(() => { try { return !!(${predicate}); } catch (error) { return false; } })()`);
        if (ok) return;
        await sleep(pollMs);
      }
      const where = diagnose === null ? '' : ` (page: ${JSON.stringify(await js(diagnose).catch(() => null))})`;
      throw new Error(`timed out waiting for ${label}${where}`);
    },
    // selectorExpr の要素の真ん中へポインタを運び、その点を返す。
    async point(selectorExpr, label) {
      const box = await js(`(() => { const el = ${selectorExpr}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
      if (!box || box.w === 0 || box.h === 0) throw new Error(`${label} is not on screen`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
      return box;
    },
    async click(selectorExpr, label) {
      const box = await page.point(selectorExpr, label);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    },
    async clickAt(x, y) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    },
    async type(selectorExpr, label, text) {
      await page.click(selectorExpr, label);
      if (typeCharMs === null) {
        await send('Input.insertText', { text });
        return;
      }
      for (const character of text) {
        await send('Input.insertText', { text: character });
        await sleep(typeCharMs);
      }
    },
    // キーを一度押して離す（vk は windowsVirtualKeyCode）。
    async press(key, code, vk) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
    },
    async moveAway() {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4 });
    },
    // fragment を含む要求（method 指定可）を decide(params) の答えで保持・失敗・続行する。保持した区間は holds に積む。
    async hold(fragment, { method = null, decide = async () => 'hold' } = {}) {
      if (!fetchListening) {
        cdp.on('message', onFetchPaused);
        fetchListening = true;
      }
      let resolve;
      const paused = new Promise((r) => { resolve = r; });
      const rule = { fragment, method, decide, resolve, done: false, requestId: null, heldAt: null };
      rules.push(rule);
      await syncFetch();
      return {
        fragment,
        paused,
        async release() {
          await paused;
          if (rule.requestId) {
            holds.push({ fragment, from: rule.heldAt, to: Date.now() });
            await send('Fetch.continueRequest', { requestId: rule.requestId });
          }
          rule.requestId = null;
          rules.splice(rules.indexOf(rule), 1);
          await syncFetch();
        }
      };
    },
    // 画面のコマを viewport の scale 倍の大きさで受け始める（受けたコマは castFrames が返す）。
    async startCast(scale) {
      if (cast !== null) throw new Error('the screencast is already running');
      if (!castListening) {
        cdp.on('message', onCastFrame);
        castListening = true;
      }
      cast = [];
      await send('Page.startScreencast', { format: 'png', maxWidth: Math.round(viewport.width * scale), maxHeight: Math.round(viewport.height * scale), everyNthFrame: 1 });
    },
    castFrames() {
      if (cast === null) throw new Error('the screencast is not running');
      return cast;
    },
    async stopCast() {
      await send('Page.stopScreencast');
      cast = null;
    },
    async png(clip = null) {
      const { data } = await send('Page.captureScreenshot', clip ? { format: 'png', captureBeyondViewport: false, clip: { ...clip, scale: 1 } } : { format: 'png', captureBeyondViewport: false });
      return Buffer.from(data, 'base64');
    },
    // 非表示ウィンドウは直前の合成フレームを返すことがある: 2 フレーム待機・invalidate・事前撮影を挟む。settle: false は遷移途中を
    // 撮影するときで、事前撮影を挟まない。
    async freshPng({ settle = true } = {}) {
      await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      win.webContents.invalidate();
      if (settle) {
        await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        await sleep(400);
      }
      return page.png();
    },
    async jpeg(quality) {
      const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality, captureBeyondViewport: false });
      return Buffer.from(data, 'base64');
    },
    close() {
      win.destroy();
    }
  };
  return page;
}

// ── 待機判定式（頁の中で評価する） ─────────────────────────────────────────────────────────────────────────────
// selector の下の動きが落ち着いた（終わらない動きは対象外）。
export const motionSettled = (selector) => `[...document.querySelectorAll(${JSON.stringify(selector)})].every((el) => el.getAnimations({ subtree: true }).every((a) => a.playState !== 'running' || a.effect.getComputedTiming().iterations === Infinity))`;
export const IMAGES_LOADED = (selector) => `[...document.querySelectorAll(${JSON.stringify(`${selector} img`)})].every((img) => !img.getAttribute('src') || img.complete)`;
export const LOADING_ACTIVE = "document.body.classList.contains('academy-loading-screen-active')";
// 行き先の幕（#place-veil）が上がっている。
export const VEIL_UP = "(document.querySelector('#place-veil') && !document.querySelector('#place-veil').hidden)";
export const HUB_READY = `document.querySelector('#routing-hub-screen.active') && !${VEIL_UP} && !document.querySelector('#routing-hub-input').disabled && document.querySelector('#journey').dataset.journeyReady === 'true'`;
// 画面 id に着いた（読み込みの画面も幕も無い）／着いて動きと絵が落ち着いた。
export const arrived = (id) => `document.querySelector('#${id}.active') && !${LOADING_ACTIVE} && !${VEIL_UP}`;
export const settled = (id) => `${arrived(id)} && ${motionSettled(`#${id}`)} && ${IMAGES_LOADED(`#${id}`)}`;

// ── ハブまでの手順 ─────────────────────────────────────────────────────────────────────────────────────────────
// 門（タイトル）→ ロード → 足あとの広間 → slot の灯を押すところまで。onGate は門が出た直後に挟む手（省略可）。
export async function walkToSlot(page, base, { settleMs, onGate = null }) {
  await page.load(`${base}/`);
  await page.waitFor("document.querySelector('#journey')?.dataset.journeyReady === 'true' && document.querySelector('#journey').dataset.scene === 'gate'", 'title gate');
  if (onGate !== null) await onGate();
  await sleep(settleMs);
  await page.click("document.querySelector('[data-journey-action=\"load\"]')", 'ロード');
  await page.waitFor("document.querySelector('#journey').dataset.scene === 'hall' && document.querySelector('.journey-footprint-light:not(:disabled)')", 'footprint hall');
  await sleep(settleMs);
  await page.click("document.querySelector('.journey-footprint-light:not(:disabled)')", 'slot footprint');
}

// ハブ（ルーティングハブ）が開いて、動きと絵が落ち着くまで。
export async function awaitHub(page, { lmWaitMs, settleMs }) {
  await page.waitFor(HUB_READY, 'the terrace', lmWaitMs);
  await page.waitFor(`${motionSettled('#routing-hub-screen')} && ${IMAGES_LOADED('#routing-hub-screen')}`, 'the terrace settled', 30000);
  await sleep(settleMs);
}

// ハブで一行を言う（打って、送って、入力欄が空になるまで）。
export async function sayOnHub(page, line) {
  await page.type("document.querySelector('#routing-hub-input')", 'terrace input', line);
  await sleep(300);
  await page.click("document.querySelector('#routing-hub-send')", 'terrace send');
  await page.waitFor("document.querySelector('#routing-hub-input').value === ''", 'the terrace send to fire');
}
