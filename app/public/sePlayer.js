// Sound effects (SE) player — DOM-independent, headless-testable.
//
// Plays the bundled one-shot SE clips (/canonical/se/<id>.ogg, Ogg Opus 48kHz mono) through Web Audio. The player
// owns no AudioContext and no settings: the caller injects getOutput(), which returns the SE master GainNode
// (seMasterGain, already carrying the SE on/off + volume) while SE can sound, or null while it cannot (SE disabled,
// SE volume 0, or the AudioContext not 'running'). fetch is injected too, so the unit tests drive the player with
// stubs and the browser shell with the real ones.
//
// play(seId):
//   - an id outside SE_TRACK_CATALOG throws immediately (checked before getOutput, so a typo never hides behind a
//     muted state);
//   - getOutput() === null returns at once — no fetch, no node, and nothing deferred to sound later;
//   - otherwise the decoded AudioBuffer (cached per id, one in-flight load shared by concurrent calls) is played on a
//     fresh AudioBufferSourceNode connected to the output.
//
// Fail-fast: a non-2xx fetch or a decode failure never enters the cache (the next play retries the load) and is
// surfaced through onError(error, seId) — there is no silent fallback sound.

export const SE_TRACK_CATALOG = Object.freeze({
  'ui-select': '/canonical/se/ui-select.ogg',
  'ui-confirm': '/canonical/se/ui-confirm.ogg',
  'ui-open': '/canonical/se/ui-open.ogg',
  'ui-close': '/canonical/se/ui-close.ogg',
  'ui-cancel': '/canonical/se/ui-cancel.ogg',
  'hub-depart': '/canonical/se/hub-depart.ogg',
  'cradle-open': '/canonical/se/cradle-open.ogg',
  'cradle-close': '/canonical/se/cradle-close.ogg'
});

export function createSePlayer({ getOutput, fetchImpl, onError }) {
  if (typeof getOutput !== 'function') throw new Error('SE: createSePlayer requires getOutput()');
  if (typeof fetchImpl !== 'function') throw new Error('SE: createSePlayer requires fetchImpl()');
  if (typeof onError !== 'function') throw new Error('SE: createSePlayer requires onError()');

  const buffers = new Map();
  const inFlight = new Map();

  async function fetchAndDecode(seId, audioContext) {
    const url = SE_TRACK_CATALOG[seId];
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`SE: fetch ${url} -> HTTP ${response.status}`);
    const encoded = await response.arrayBuffer();
    return audioContext.decodeAudioData(encoded);
  }

  function loadBuffer(seId, audioContext) {
    const pending = inFlight.get(seId);
    if (pending) return pending;
    const load = fetchAndDecode(seId, audioContext)
      .then((buffer) => {
        buffers.set(seId, buffer);
        return buffer;
      })
      .finally(() => {
        inFlight.delete(seId);
      });
    inFlight.set(seId, load);
    return load;
  }

  function start(buffer, output) {
    const source = output.context.createBufferSource();
    source.buffer = buffer;
    source.connect(output);
    source.start();
  }

  async function loadAndStart(seId, output) {
    let buffer;
    try {
      buffer = await loadBuffer(seId, output.context);
    } catch (error) {
      onError(error, seId);
      return;
    }
    const outputNow = getOutput();
    if (outputNow === null) return;
    start(buffer, outputNow);
  }

  // An unknown id throws synchronously. Otherwise play returns a promise that resolves once the clip has started
  // (or play was a no-op); a load failure is reported via onError and resolves too, so UI handlers can
  // fire-and-forget. A cached clip starts synchronously. After an async load the output is re-read so a clip whose
  // SE was muted meanwhile does not sound late.
  function play(seId) {
    if (!Object.hasOwn(SE_TRACK_CATALOG, seId)) {
      throw new Error(`SE: unknown se id ${seId}`);
    }
    const output = getOutput();
    if (output === null) return Promise.resolve();
    const cached = buffers.get(seId);
    if (cached) {
      start(cached, output);
      return Promise.resolve();
    }
    return loadAndStart(seId, output);
  }

  return { play };
}
