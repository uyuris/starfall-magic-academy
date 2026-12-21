// ダンジョンの効果音（FS-20261202-90）: 盤の上の 8 つの出来事を、音の file を持たず Web Audio の発振器と雑音の合成で鳴らす。DOM に触れず、
// AudioContext も設定も持たない。呼ぶ側が getOutput() で SE の出口（seMasterGain の GainNode。SE の入切と音量を既に負う）を渡し、
// 鳴らせない間（SE 無効・音量 0・context が未 unlock）は null を返す。時計 nowImpl()（ミリ秒）も呼ぶ側が渡し、歩く音の間引きに使う。
//
// play(seId, options?):
//   - 閉集合の外の seId と、形の違う options は getOutput() を呼ぶ前に同期で throw する（ミュート中でも書き損じを隠さない）。
//   - getOutput() === null なら node を一つも作らずに戻る。後で鳴らすための溜めも持たない。
//   - step は最後に鳴らしてから DUNGEON_SE_STEP_MIN_INTERVAL_MS 未満なら鳴らさない（自動移動の連続した歩みが耳に障らないように）。
//     音は低く短い石畳の足音で、一歩ごとに決まった小さな音程の変動を順に掛ける（乱数を使わない）。
//   - cast は options.element（6 属性のどれか）が要り、属性ごとに控えめに音程を変える。ほかの seId は options を取らない。
//
// 一つの音は自分の GainNode（声）を出口へつなぎ、部品の発振器と雑音をその声へ集める。部品がすべて鳴り終えたら声を出口から外す。

export const DUNGEON_SE_IDS = Object.freeze(['step', 'melee', 'cast', 'impact', 'evade', 'hurt', 'descend', 'pickup']);
export const DUNGEON_SE_STEP_MIN_INTERVAL_MS = 120;

// 唱える音の基の高さに掛ける比。光と風を高く、土と闇を低く、差は 1 全音前後に収める。
const CAST_ELEMENT_RATIOS = Object.freeze({ light: 1.26, wind: 1.19, water: 1.12, fire: 1.06, earth: 0.94, dark: 0.89 });
// 歩く音の音程の変動（セント）。この配列を一歩ごとに順に回す。
const STEP_DETUNE_CENTS = Object.freeze([0, 22, -15, 9, -24, 14, -6]);
const NOISE_SECONDS = 1;

function requireOptions(seId, options) {
  if (options === undefined) {
    if (seId === 'cast') throw new Error('dungeon SE: cast requires options.element');
    return {};
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error(`dungeon SE: options must be an object: ${JSON.stringify(options)}`);
  const keys = Object.keys(options);
  if (seId !== 'cast') {
    if (keys.length > 0) throw new Error(`dungeon SE: ${seId} takes no options: ${keys.join(', ')}`);
    return {};
  }
  if (keys.length !== 1 || keys[0] !== 'element') throw new Error(`dungeon SE: cast options must be exactly { element }: ${keys.join(', ')}`);
  if (!Object.hasOwn(CAST_ELEMENT_RATIOS, options.element)) throw new Error(`dungeon SE: unknown cast element ${JSON.stringify(options.element)}`);
  return { element: options.element };
}

export function createDungeonSePlayer({ getOutput, nowImpl } = {}) {
  if (typeof getOutput !== 'function') throw new Error('dungeon SE: createDungeonSePlayer requires getOutput()');
  if (typeof nowImpl !== 'function') throw new Error('dungeon SE: createDungeonSePlayer requires nowImpl()');

  // 雑音の buffer は context ごとに一度だけ作る。中身は決まった線形合同の列（鳴らすたびに同じ肌理）。
  const noiseBuffers = new WeakMap();
  let lastStepAt = null;
  let stepIndex = 0;

  function noiseBuffer(context) {
    const cached = noiseBuffers.get(context);
    if (cached) return cached;
    const length = Math.round(context.sampleRate * NOISE_SECONDS);
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const data = buffer.getChannelData(0);
    let state = 0x2545f491;
    for (let i = 0; i < length; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      data[i] = state / 0x80000000 - 1;
    }
    noiseBuffers.set(context, buffer);
    return buffer;
  }

  // 一つの音の声。部品を鳴らす関数を渡し、部品の数だけ鳴り終わりを計測して、すべて終えたら声を出口から外す。
  function voice(output, level, build) {
    const context = output.context;
    const gain = context.createGain();
    gain.gain.value = level;
    gain.connect(output);
    let pending = 0;
    const track = (source) => {
      pending += 1;
      source.onended = () => {
        source.disconnect();
        pending -= 1;
        if (pending === 0) gain.disconnect();
      };
    };
    const t0 = context.currentTime;
    build({
      context,
      t0,
      // 発振器一つ: type・始めと終わりの高さ（指数で滑る）・立ち上がり・長さ・山の高さ・detune（セント）・低域通過（Hz・任意）。
      tone({ type, from, to = from, at = 0, attack = 0.005, duration, peak, detune = 0, lowpass = null }) {
        const start = t0 + at;
        const end = start + duration;
        const osc = context.createOscillator();
        osc.type = type;
        osc.frequency.setValueAtTime(from, start);
        if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, end);
        osc.detune.setValueAtTime(detune, start);
        const env = context.createGain();
        env.gain.setValueAtTime(0.0001, start);
        env.gain.linearRampToValueAtTime(peak, start + attack);
        env.gain.exponentialRampToValueAtTime(0.0001, end);
        let tail = osc;
        if (lowpass !== null) {
          const filter = context.createBiquadFilter();
          filter.type = 'lowpass';
          filter.frequency.setValueAtTime(lowpass, start);
          osc.connect(filter);
          tail = filter;
        }
        tail.connect(env);
        env.connect(gain);
        track(osc);
        osc.start(start);
        osc.stop(end + 0.02);
      },
      // 雑音一つ: 帯域の型と中心・Q・立ち上がり・長さ・山の高さ・detune（セント・再生速度で掛ける）。
      noise({ filter: filterType, frequency, q = 1, at = 0, attack = 0.003, duration, peak, detune = 0 }) {
        const start = t0 + at;
        const end = start + duration;
        const source = context.createBufferSource();
        source.buffer = noiseBuffer(context);
        source.detune.setValueAtTime(detune, start);
        const filter = context.createBiquadFilter();
        filter.type = filterType;
        filter.frequency.setValueAtTime(frequency, start);
        filter.Q.setValueAtTime(q, start);
        const env = context.createGain();
        env.gain.setValueAtTime(0.0001, start);
        env.gain.linearRampToValueAtTime(peak, start + attack);
        env.gain.exponentialRampToValueAtTime(0.0001, end);
        source.connect(filter);
        filter.connect(env);
        env.connect(gain);
        track(source);
        source.start(start);
        source.stop(end + 0.02);
      }
    });
  }

  const RECIPES = {
    // 石畳の足音: 低い鈍い衝撃音と、乾いた擦れの短い雑音。
    step(output) {
      const detune = STEP_DETUNE_CENTS[stepIndex % STEP_DETUNE_CENTS.length];
      stepIndex += 1;
      voice(output, 0.22, ({ tone, noise }) => {
        tone({ type: 'sine', from: 118, to: 82, duration: 0.07, peak: 0.55, detune });
        noise({ filter: 'bandpass', frequency: 1400, q: 1.4, duration: 0.05, peak: 0.35, detune });
      });
    },
    // 打ちかかる: 風を切る高い擦れと、落ちていく鈍い一打。
    melee(output) {
      voice(output, 0.3, ({ tone, noise }) => {
        noise({ filter: 'highpass', frequency: 2200, q: 0.7, duration: 0.09, peak: 0.4 });
        tone({ type: 'triangle', from: 320, to: 120, at: 0.03, duration: 0.12, peak: 0.6, lowpass: 1600 });
      });
    },
    // 唱える: 下から寄って響く柔らかい音に、五度上の淡い倍音。属性ごとに基の高さを変える。
    cast(output, { element }) {
      const base = 520 * CAST_ELEMENT_RATIOS[element];
      voice(output, 0.2, ({ tone }) => {
        tone({ type: 'sine', from: base * 0.84, to: base, attack: 0.03, duration: 0.24, peak: 0.6 });
        tone({ type: 'triangle', from: base * 1.5, at: 0.05, attack: 0.04, duration: 0.2, peak: 0.18, lowpass: 3000 });
      });
    },
    // 着弾: 低く沈む胴鳴りと、籠った破裂の雑音。
    impact(output) {
      voice(output, 0.3, ({ tone, noise }) => {
        tone({ type: 'sine', from: 140, to: 58, duration: 0.18, peak: 0.7 });
        noise({ filter: 'lowpass', frequency: 900, q: 0.8, duration: 0.14, peak: 0.45 });
      });
    },
    // 身をかわす: 上へ抜ける細い滑りと、軽い風の擦れ。
    evade(output) {
      voice(output, 0.18, ({ tone, noise }) => {
        tone({ type: 'sine', from: 560, to: 1180, duration: 0.11, peak: 0.45 });
        noise({ filter: 'bandpass', frequency: 3200, q: 0.9, duration: 0.12, peak: 0.25 });
      });
    },
    // 傷を負う: 低い二つの声がずれて沈む、籠った鈍い音。
    hurt(output) {
      voice(output, 0.26, ({ tone }) => {
        tone({ type: 'triangle', from: 230, to: 150, duration: 0.2, peak: 0.55, lowpass: 1100 });
        tone({ type: 'triangle', from: 230, to: 150, duration: 0.2, peak: 0.4, detune: -38, lowpass: 1100 });
      });
    },
    // 階を下りる: 三つの音が下へ降りていき、最後の音を長く残す。
    descend(output) {
      voice(output, 0.2, ({ tone }) => {
        tone({ type: 'sine', from: 660, at: 0, attack: 0.01, duration: 0.22, peak: 0.5 });
        tone({ type: 'sine', from: 523.25, at: 0.13, attack: 0.01, duration: 0.24, peak: 0.5 });
        tone({ type: 'sine', from: 392, at: 0.26, attack: 0.01, duration: 0.6, peak: 0.55 });
      });
    },
    // 拾う: 上へ跳ねる二つの小さな鈴。
    pickup(output) {
      voice(output, 0.18, ({ tone }) => {
        tone({ type: 'sine', from: 784, attack: 0.004, duration: 0.1, peak: 0.5 });
        tone({ type: 'sine', from: 1174.66, at: 0.07, attack: 0.004, duration: 0.18, peak: 0.5 });
      });
    }
  };

  function play(seId, options) {
    if (!DUNGEON_SE_IDS.includes(seId)) throw new Error(`dungeon SE: unknown se id ${JSON.stringify(seId)}`);
    const resolved = requireOptions(seId, options);
    const output = getOutput();
    if (output === null) return;
    if (seId === 'step') {
      const now = nowImpl();
      if (!Number.isFinite(now)) throw new Error(`dungeon SE: nowImpl() must return a finite number: ${now}`);
      if (lastStepAt !== null && now - lastStepAt < DUNGEON_SE_STEP_MIN_INTERVAL_MS) return;
      lastStepAt = now;
    }
    RECIPES[seId](output, resolved);
  }

  return { play };
}
