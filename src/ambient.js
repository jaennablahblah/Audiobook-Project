// Shared Web Audio mixer combining narration (<audio>) and seamless stereo ambient loops.

const LOOP_FADE_SEC = 0.25;
const FADE_IN_SEC = 0.12;
const FADE_OUT_SEC = 0.15;

export const AMBIENT_PRESETS = [
  { id: 'rain', label: 'Soft rain' },
  { id: 'fireplace', label: 'Fireplace' },
  { id: 'brown', label: 'Brown noise (deep hum)' },
  { id: 'pink', label: 'Pink noise (gentle wash)' },
  { id: 'wind', label: 'Evening wind' },
  { id: 'custom', label: 'Custom file (local CC0)' },
];

let ctx = null;
let masterGain = null;
let narrationGain = null;
let ambientGain = null;
let attachedElement = null;

let currentType = 'rain';
let currentVolume = 0.35; // 0..1 UI slider
let isSoundActive = false;
let stopCleanupTimer = null;
let stateToken = 0;

let activeNodes = []; // Nodes currently running for the active ambient preset
const generatedBuffers = new Map(); // presetId -> AudioBuffer
let customBlob = null;
let customBuffer = null;

function ensureContext() {
  if (ctx) return ctx;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;

  ctx = new AudioCtx();
  masterGain = ctx.createGain();
  masterGain.gain.value = 1;
  masterGain.connect(ctx.destination);

  narrationGain = ctx.createGain();
  narrationGain.gain.value = 1;
  narrationGain.connect(masterGain);

  ambientGain = ctx.createGain();
  ambientGain.gain.value = 0;
  ambientGain.connect(masterGain);

  return ctx;
}

// Perceptually comfortable gain curve so 35% sits softly under narration
function targetGainValue() {
  const clamped = Math.max(0, Math.min(1, currentVolume));
  const ceiling = currentType === 'custom' ? 0.85 : 0.72;
  return clamped * clamped * ceiling;
}

// Crossfades the tail of a stereo buffer into its start for click-free looping
function finalizeSeamlessStereoBuffer(audioCtx, leftRaw, rightRaw, sampleRate, loopLen) {
  const fadeLen = Math.min(Math.floor(LOOP_FADE_SEC * sampleRate), Math.floor(loopLen / 4));
  const buffer = audioCtx.createBuffer(2, loopLen, sampleRate);
  const outL = buffer.getChannelData(0);
  const outR = buffer.getChannelData(1);

  for (let i = 0; i < loopLen; i += 1) {
    outL[i] = leftRaw[i];
    outR[i] = rightRaw[i];
  }

  for (let i = 0; i < fadeLen; i += 1) {
    const t = i / fadeLen;
    const fadeIn = Math.sin(t * Math.PI * 0.5);
    const fadeOut = Math.cos(t * Math.PI * 0.5);
    outL[i] = leftRaw[i] * fadeIn + leftRaw[loopLen + i] * fadeOut;
    outR[i] = rightRaw[i] * fadeIn + rightRaw[loopLen + i] * fadeOut;
  }

  return buffer;
}

function makeNoiseBuffer(audioCtx, type) {
  const sampleRate = audioCtx.sampleRate;
  const durationSec = type === 'fireplace' ? 8 : 6;
  const loopLen = Math.floor(durationSec * sampleRate);
  const fadeLen = Math.floor(LOOP_FADE_SEC * sampleRate);
  const totalLen = loopLen + fadeLen;

  const left = new Float32Array(totalLen);
  const right = new Float32Array(totalLen);

  const fillChannel = (out) => {
    if (type === 'brown' || type === 'fireplace' || type === 'rain') {
      // Integrated random walk (brown noise)
      let lastOut = 0;
      const b0 = type === 'rain' ? { v: 0 } : null;
      const b1 = type === 'rain' ? { v: 0 } : null;
      const b2 = type === 'rain' ? { v: 0 } : null;
      const b3 = type === 'rain' ? { v: 0 } : null;
      const b4 = type === 'rain' ? { v: 0 } : null;
      const b5 = type === 'rain' ? { v: 0 } : null;
      const b6 = type === 'rain' ? { v: 0 } : null;

      for (let i = 0; i < totalLen; i += 1) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + 0.02 * white) / 1.02;
        const brown = lastOut * 3.2;

        if (type === 'brown') {
          out[i] = Math.max(-0.9, Math.min(0.9, brown * 0.6));
        } else if (type === 'fireplace') {
          // Warm hearth rumble bed
          out[i] = Math.max(-0.85, Math.min(0.85, brown * 0.42));
        } else {
          // Layered rain: smooth pink wash + soft low rumble
          b0.v = 0.99886 * b0.v + white * 0.0555179;
          b1.v = 0.99332 * b1.v + white * 0.0750759;
          b2.v = 0.96900 * b2.v + white * 0.1538520;
          b3.v = 0.86650 * b3.v + white * 0.3104856;
          b4.v = 0.55000 * b4.v + white * 0.5329522;
          b5.v = -0.7616 * b5.v - white * 0.0168980;
          const pink = (b0.v + b1.v + b2.v + b3.v + b4.v + b5.v + b6.v + white * 0.5362) * 0.05;
          b6.v = white * 0.115926;
          out[i] = Math.max(-0.9, Math.min(0.9, pink * 0.85 + brown * 0.25));
        }
      }

      if (type === 'fireplace') {
        // Sparse soft wood pops & crackles
        const numCrackles = Math.floor(durationSec * (1.2 + Math.random() * 1.4));
        for (let c = 0; c < numCrackles; c += 1) {
          const pos = Math.floor(Math.random() * (totalLen - 1200));
          const amp = 0.18 + Math.random() * 0.34;
          const decay = 0.0018 + Math.random() * 0.0038;
          const len = Math.min(Math.floor(sampleRate * decay * 6), totalLen - pos);
          for (let k = 0; k < len; k += 1) {
            const env = Math.exp(-k / (sampleRate * decay));
            const grain = (Math.random() * 2 - 1) * env * amp;
            out[pos + k] = Math.max(-0.92, Math.min(0.92, out[pos + k] + grain));
          }
        }
      }
      return;
    }

    // Pink noise (also base buffer for wind)
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < totalLen; i += 1) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.055;
      b6 = white * 0.115926;
      out[i] = Math.max(-0.9, Math.min(0.9, pink));
    }
  };

  fillChannel(left);
  fillChannel(right);
  return finalizeSeamlessStereoBuffer(audioCtx, left, right, sampleRate, loopLen);
}

function getPresetBuffer(audioCtx, type) {
  if (!generatedBuffers.has(type)) {
    generatedBuffers.set(type, makeNoiseBuffer(audioCtx, type));
  }
  return generatedBuffers.get(type);
}

function stopActiveNodes() {
  for (const node of activeNodes) {
    try {
      if (typeof node.stop === 'function') node.stop();
    } catch {
      // Ignore already-stopped nodes
    }
    try {
      node.disconnect();
    } catch {
      // Ignore disconnect errors
    }
  }
  activeNodes = [];
}

function buildSourceGraph(audioCtx, type, buffer) {
  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.loop = true;

  const nodes = [source];

  if (type === 'brown') {
    const lp = audioCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 380;
    source.connect(lp);
    lp.connect(ambientGain);
    nodes.push(lp);
  } else if (type === 'pink') {
    const lp = audioCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1150;
    source.connect(lp);
    lp.connect(ambientGain);
    nodes.push(lp);
  } else if (type === 'rain') {
    const lp = audioCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2100;
    const hp = audioCtx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 110;
    const breathGain = audioCtx.createGain();
    breathGain.gain.value = 0.92;
    const lfo = audioCtx.createOscillator();
    lfo.frequency.value = 0.08;
    const lfoDepth = audioCtx.createGain();
    lfoDepth.gain.value = 0.12;

    lfo.connect(lfoDepth);
    lfoDepth.connect(breathGain.gain);
    source.connect(hp);
    hp.connect(lp);
    lp.connect(breathGain);
    breathGain.connect(ambientGain);
    lfo.start();
    nodes.push(hp, lp, breathGain, lfo, lfoDepth);
  } else if (type === 'fireplace') {
    const lp = audioCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2600;
    const shelf = audioCtx.createBiquadFilter();
    shelf.type = 'lowshelf';
    shelf.frequency.value = 220;
    shelf.gain.value = 4;
    source.connect(lp);
    lp.connect(shelf);
    shelf.connect(ambientGain);
    nodes.push(lp, shelf);
  } else if (type === 'wind') {
    const bp = audioCtx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 340;
    bp.Q.value = 1.4;
    const lfo1 = audioCtx.createOscillator();
    lfo1.frequency.value = 0.07;
    const depth1 = audioCtx.createGain();
    depth1.gain.value = 140;
    const lfo2 = audioCtx.createOscillator();
    lfo2.frequency.value = 0.11;
    const depth2 = audioCtx.createGain();
    depth2.gain.value = 55;
    const boost = audioCtx.createGain();
    boost.gain.value = 2.0;

    lfo1.connect(depth1);
    depth1.connect(bp.frequency);
    lfo2.connect(depth2);
    depth2.connect(bp.frequency);

    source.connect(bp);
    bp.connect(boost);
    boost.connect(ambientGain);
    lfo1.start();
    lfo2.start();
    nodes.push(bp, lfo1, depth1, lfo2, depth2, boost);
  } else {
    // Custom local CC0 recording
    source.connect(ambientGain);
  }

  source.start();
  return nodes;
}

// Call synchronously inside a user tap/click so AudioContext unlocks cleanly
export function unlockAmbience() {
  const audioCtx = ensureContext();
  if (!audioCtx) return false;
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return true;
}

// Routes <audio> into the same Web Audio mix once (safe fallback if unsupported)
export function unlockAndAttachNarration(audioEl) {
  if (!unlockAmbience()) return;
  if (!audioEl || attachedElement === audioEl) return;

  try {
    const source = ctx.createMediaElementSource(audioEl);
    source.connect(narrationGain);
    attachedElement = audioEl;
  } catch (err) {
    // Non-fatal: narration still plays directly through <audio>
    console.warn('Could not route <audio> into shared Web Audio mix:', err);
  }
}

export function setAmbientVolume(volume) {
  currentVolume = Math.max(0, Math.min(1, Number(volume) || 0));
  if (ctx && ambientGain && isSoundActive) {
    ambientGain.gain.setTargetAtTime(targetGainValue(), ctx.currentTime, 0.04);
  }
}

export function setCustomSoundBlob(blob) {
  customBlob = blob ?? null;
  customBuffer = null;
}

export function hasCustomSoundLoaded() {
  return Boolean(customBlob);
}

export function setAmbientType(type) {
  if (currentType === type) return;
  currentType = type || 'rain';
  if (isSoundActive) {
    startAmbience();
  }
}

export async function startAmbience() {
  const audioCtx = ensureContext();
  if (!audioCtx) return { ok: false, reason: 'Web Audio API is unavailable in this browser.' };

  if (audioCtx.state === 'suspended') {
    try {
      await audioCtx.resume();
    } catch {
      // Continue; next gesture will resume
    }
  }

  clearTimeout(stopCleanupTimer);
  stopCleanupTimer = null;
  stateToken += 1;
  const myToken = stateToken;

  let buffer = null;
  if (currentType === 'custom') {
    if (!customBlob) {
      return { ok: false, reason: 'Choose a local CC0 sound file first (or pick a built-in sound).' };
    }
    if (!customBuffer) {
      try {
        const arr = await customBlob.arrayBuffer();
        if (myToken !== stateToken) return { ok: false, reason: '' };
        customBuffer = await audioCtx.decodeAudioData(arr.slice(0));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `Could not decode audio file: ${msg}` };
      }
    }
    buffer = customBuffer;
  } else {
    buffer = getPresetBuffer(audioCtx, currentType);
  }

  if (myToken !== stateToken) return { ok: false, reason: '' };

  stopActiveNodes();
  activeNodes = buildSourceGraph(audioCtx, currentType, buffer);
  isSoundActive = true;

  ambientGain.gain.cancelScheduledValues(audioCtx.currentTime);
  ambientGain.gain.setValueAtTime(ambientGain.gain.value, audioCtx.currentTime);
  ambientGain.gain.setTargetAtTime(targetGainValue(), audioCtx.currentTime, FADE_IN_SEC);

  return { ok: true };
}

export function pauseAmbience() {
  if (!ctx || !ambientGain || !isSoundActive) return;

  isSoundActive = false;
  stateToken += 1;
  const myToken = stateToken;

  ambientGain.gain.cancelScheduledValues(ctx.currentTime);
  ambientGain.gain.setValueAtTime(ambientGain.gain.value, ctx.currentTime);
  ambientGain.gain.setTargetAtTime(0, ctx.currentTime, FADE_OUT_SEC);

  clearTimeout(stopCleanupTimer);
  stopCleanupTimer = setTimeout(() => {
    if (myToken !== stateToken || isSoundActive) return;
    stopActiveNodes();
  }, 450);
}

export function stopAmbience() {
  pauseAmbience();
}

export function isAmbienceRunning() {
  return isSoundActive;
}