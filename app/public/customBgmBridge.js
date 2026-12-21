// Custom BGM bridge: plays a stored 奏楽堂 piece in a loop through bgmController's shared
// AudioContext and destination (trackBus → trackVeil → masterGain → destination), so BGM
// on/off, volume, track veil, and autoplay unlock apply automatically without duplicating
// audio-settings state or creating a second AudioContext.

import { validateConcertHallPiece } from './concertHallClient.js';
import { createConcertHallPlayer } from './concertHallPlayer.js';

// Daily academy scenes eligible for custom BGM. Title, load, graduation road, dungeon,
// arena, auction, concert hall, and star cradle keep their dedicated tracks.
export const CUSTOM_BGM_TARGET_SCREENS = Object.freeze([
  'routing-hub',
  'academy-map',
  'academy-library',
  'conversation-day',
  'academy-room'
]);

const TEARDOWN_GRACE_MS = 80;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isCustomBgmTargetScreen(screenName) {
  return typeof screenName === 'string' && CUSTOM_BGM_TARGET_SCREENS.includes(screenName);
}

// Strict validator for GET/PATCH /api/concert-hall/bgm responses: exact keys
// { custom_bgm_piece_id, piece }, with piece null iff custom_bgm_piece_id is null.
export function validateCustomBgmPayload(payload) {
  if (!isObject(payload)) throw new Error('custom BGM payload must be an object');
  const keys = Object.keys(payload);
  const expected = ['custom_bgm_piece_id', 'piece'];
  if (keys.length !== expected.length || !expected.every((key) => Object.hasOwn(payload, key))) {
    throw new Error(`custom BGM payload keys must be exactly {${expected.join(', ')}}`);
  }
  const { custom_bgm_piece_id: pieceId, piece } = payload;
  if (pieceId === null) {
    if (piece !== null) throw new Error('custom BGM payload must carry piece: null when custom_bgm_piece_id is null');
    return { custom_bgm_piece_id: null, piece: null };
  }
  if (typeof pieceId !== 'string' || pieceId.trim() === '') {
    throw new Error('custom BGM payload custom_bgm_piece_id must be a non-empty string or null');
  }
  validateConcertHallPiece(piece);
  if (piece.entry_id !== pieceId) {
    throw new Error(`custom BGM payload piece.entry_id (${piece.entry_id}) must equal custom_bgm_piece_id (${pieceId})`);
  }
  return { custom_bgm_piece_id: pieceId, piece };
}

// Pure scene-to-BGM resolver shared by app.js syncBgmForUiState() and verification scripts.
// Dedicated overrides (graduation road, star cradle, place veil loading) always win over custom BGM.
export function resolveDesiredBgm({
  graduationRoadMusic,
  starCradleOpen,
  placeVeilWaiting,
  activeScreen,
  screenTracks,
  graduationTrack,
  starCradleTrack,
  customPiece
}) {
  if (typeof graduationRoadMusic !== 'boolean') throw new Error('resolveDesiredBgm: graduationRoadMusic must be a boolean');
  if (typeof starCradleOpen !== 'boolean') throw new Error('resolveDesiredBgm: starCradleOpen must be a boolean');
  if (typeof placeVeilWaiting !== 'boolean') throw new Error('resolveDesiredBgm: placeVeilWaiting must be a boolean');
  if (activeScreen !== null && typeof activeScreen !== 'string') throw new Error('resolveDesiredBgm: activeScreen must be a string or null');
  if (!isObject(screenTracks)) throw new Error('resolveDesiredBgm: screenTracks must be an object');
  if (typeof graduationTrack !== 'string' || graduationTrack === '') throw new Error('resolveDesiredBgm: graduationTrack must be a non-empty string');
  if (typeof starCradleTrack !== 'string' || starCradleTrack === '') throw new Error('resolveDesiredBgm: starCradleTrack must be a non-empty string');
  if (customPiece !== null && (!isObject(customPiece) || typeof customPiece.entry_id !== 'string' || customPiece.entry_id === '')) {
    throw new Error('resolveDesiredBgm: customPiece must be a piece object or null');
  }

  if (graduationRoadMusic) return { kind: 'track', trackId: graduationTrack };
  if (starCradleOpen) return { kind: 'track', trackId: starCradleTrack };
  if (placeVeilWaiting) return { kind: 'track', trackId: screenTracks['academy-loading'] };
  if (activeScreen !== null && isCustomBgmTargetScreen(activeScreen) && customPiece !== null) {
    return { kind: 'custom', piece: customPiece };
  }
  if (activeScreen !== null && Object.hasOwn(screenTracks, activeScreen)) {
    return { kind: 'track', trackId: screenTracks[activeScreen] };
  }
  return { kind: 'track', trackId: null };
}

export function createCustomBgmBridge({
  fetchImpl,
  getAudioOutput,
  sampleBaseUrl,
  crossfadeSeconds = 1,
  onError
}) {
  if (typeof fetchImpl !== 'function') throw new Error('custom BGM bridge: fetchImpl must be a function');
  if (typeof getAudioOutput !== 'function') throw new Error('custom BGM bridge: getAudioOutput must be a function');
  if (typeof sampleBaseUrl !== 'string' || !sampleBaseUrl.endsWith('/')) {
    throw new Error('custom BGM bridge: sampleBaseUrl must be a string ending with /');
  }
  if (typeof crossfadeSeconds !== 'number' || !Number.isFinite(crossfadeSeconds) || crossfadeSeconds < 0) {
    throw new Error(`custom BGM bridge: crossfadeSeconds must be a non-negative number, got ${crossfadeSeconds}`);
  }
  if (typeof onError !== 'function') throw new Error('custom BGM bridge: onError must be a function');

  let desiredPiece = null;
  let activePieceId = null;
  let player = null;
  let currentContext = null;
  let bridgeGain = null;
  let generation = 0;
  let teardownTimer = null;

  function clearTeardownTimer() {
    if (teardownTimer !== null) {
      clearTimeout(teardownTimer);
      teardownTimer = null;
    }
  }

  function stopImmediate() {
    clearTeardownTimer();
    if (player && player.state === 'playing') {
      player.stop();
    }
    if (bridgeGain) {
      bridgeGain.disconnect();
      bridgeGain = null;
    }
  }

  function fadeOutAndStop(gen) {
    clearTeardownTimer();
    if (!player || player.state !== 'playing' || !bridgeGain || !currentContext) {
      stopImmediate();
      return;
    }
    if (crossfadeSeconds === 0) {
      stopImmediate();
      return;
    }
    const now = currentContext.currentTime;
    const gain = bridgeGain.gain;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(0, now + crossfadeSeconds);
    teardownTimer = setTimeout(() => {
      teardownTimer = null;
      if (gen !== generation) return;
      stopImmediate();
    }, crossfadeSeconds * 1000 + TEARDOWN_GRACE_MS);
  }

  function ensurePlayer(context) {
    if (player && currentContext === context) return player;
    stopImmediate();
    currentContext = context;
    player = createConcertHallPlayer({
      fetchImpl,
      audioContextFactory: () => currentContext,
      sampleBaseUrl,
      getDestination: () => bridgeGain,
      ownsContext: false
    });
    return player;
  }

  function reconcile() {
    const output = getAudioOutput();
    if (!output) {
      if (activePieceId !== null) {
        generation += 1;
        stopImmediate();
        activePieceId = null;
      }
      return;
    }
    const { context, destination } = output;
    if (!context || !destination) {
      throw new Error('custom BGM bridge: getAudioOutput must return { context, destination } or null');
    }

    const targetId = desiredPiece ? desiredPiece.entry_id : null;
    if (targetId === activePieceId) return;

    const gen = (generation += 1);
    if (targetId === null) {
      activePieceId = null;
      fadeOutAndStop(gen);
      return;
    }

    stopImmediate();
    activePieceId = targetId;
    const targetPiece = desiredPiece;
    const activePlayer = ensurePlayer(context);

    activePlayer.load(targetPiece.score)
      .then(async () => {
        if (gen !== generation) return;
        const freshOutput = getAudioOutput();
        if (!freshOutput) {
          activePieceId = null;
          return;
        }
        const now = freshOutput.context.currentTime;
        bridgeGain = freshOutput.context.createGain();
        if (crossfadeSeconds > 0) {
          bridgeGain.gain.setValueAtTime(0, now);
          bridgeGain.gain.linearRampToValueAtTime(1, now + crossfadeSeconds);
        } else {
          bridgeGain.gain.value = 1;
        }
        bridgeGain.connect(freshOutput.destination);
        await activePlayer.play({ loop: true });
        if (gen !== generation) {
          stopImmediate();
        }
      })
      .catch((error) => {
        if (gen !== generation) return;
        stopImmediate();
        activePieceId = null;
        onError(error, targetId);
      });
  }

  function setDesiredPiece(piece) {
    if (piece !== null) {
      if (!isObject(piece) || typeof piece.entry_id !== 'string' || piece.entry_id.trim() === '' || !isObject(piece.score)) {
        throw new Error('custom BGM bridge: setDesiredPiece requires a piece with entry_id and score, or null');
      }
    }
    desiredPiece = piece;
    reconcile();
  }

  function stop() {
    desiredPiece = null;
    generation += 1;
    stopImmediate();
    activePieceId = null;
  }

  function tick() {
    return player ? player.tick() : null;
  }

  return {
    setDesiredPiece,
    reconcile,
    stop,
    tick,
    get desiredPieceId() { return desiredPiece ? desiredPiece.entry_id : null; },
    get activePieceId() { return activePieceId; },
    get isPlaying() { return Boolean(player && player.state === 'playing'); },
    get liveSourceCount() { return player ? player.liveSourceCount : 0; }
  };
}
