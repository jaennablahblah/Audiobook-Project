import './style.css';
import * as tts from '@mintplex-labs/piper-tts-web';

const VOICE_ID = 'en_US-hfc_female-medium';
const LOOKAHEAD = 3; // Number of upcoming sentences to keep prepared
const ONNX_WASM_URL =
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/';

const SENTENCES = [
  'Welcome to the background audio test.',
  'Sentence two checks that playback flows smoothly without gaps.',
  'If you hear this, the browser voice is running right on your device.',
  'Now try switching to another tab or a different app on your phone.',
  'Sentence five keeps talking while you look at something else.',
  'The app is preparing the next few sentences ahead of time.',
  'This prevents long pauses between lines of a real book.',
  'Sentence eight is a good moment to lock your phone screen.',
  'Put your phone down and just listen for a minute.',
  'Halfway done! You are now hearing sentence ten out of twenty.',
  'A rainstorm rolled across the harbor as the old clock struck midnight.',
  'If your phone is still reading aloud, background playback is surviving so far.',
  'Sentence thirteen confirms the audio queue has not stalled.',
  'Each clip is cleaned up after it plays to save phone memory.',
  'Sentence fifteen is testing whether the lock-screen controls stay connected.',
  'Only a few sentences remain before this risk test finishes.',
  'Seventeen checks that the browser has not put this page to sleep.',
  'Sentence eighteen keeps the pace steady near the finish line.',
  'One more line left after this one.',
  'Test complete! All twenty sentences played in a row.',
];

const testBtn = document.getElementById('test-btn');
const statusEl = document.getElementById('status');
const sentenceEl = document.getElementById('sentence');
const logEl = document.getElementById('log');
const audio = document.getElementById('player');

let isRunning = false;
let runId = 0;
let currentUrl = null;
let silentUrl = null;
let activeCancel = null;
let bufferSpaceWaiter = null;
let ttsSession = null;
let activeProgressHandler = null;

const clips = new Map(); // index -> { url }
const clipWaiters = new Map(); // index -> resolve function

function setStatus(text) {
  statusEl.textContent = text;
}

function log(message) {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  const line = document.createElement('div');
  line.textContent = `${time} — ${message}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

function getSession() {
  if (ttsSession) return ttsSession;

  const defaults = new tts.TtsSession({ voiceId: VOICE_ID }).wasmPaths ?? {};
  ttsSession = new tts.TtsSession({
    voiceId: VOICE_ID,
    progress: (progress) => {
      if (activeProgressHandler) activeProgressHandler(progress);
    },
    wasmPaths: {
      piperData:
        'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data',
      piperWasm:
        'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm',
      ...defaults,
      onnxWasm: ONNX_WASM_URL,
    },
  });

  return ttsSession;
}

// Builds a tiny 0.1-second silent WAV so we can unlock <audio> on the button tap
function createSilentWavUrl() {
  const sampleRate = 8000;
  const numSamples = 800;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

function wakeProducer() {
  if (bufferSpaceWaiter) {
    const resolve = bufferSpaceWaiter;
    bufferSpaceWaiter = null;
    resolve();
  }
}

function waitForBufferSpace() {
  return new Promise((resolve) => {
    bufferSpaceWaiter = resolve;
  });
}

function waitForClip(index, myRunId) {
  if (myRunId !== runId) return Promise.resolve(null);

  if (clips.has(index)) {
    const clip = clips.get(index);
    clips.delete(index);
    wakeProducer();
    return Promise.resolve(clip);
  }

  return new Promise((resolve) => {
    clipWaiters.set(index, resolve);
  });
}

function updateMediaSession(index) {
  if (!('mediaSession' in navigator)) return;

  navigator.mediaSession.metadata = new MediaMetadata({
    title: `Sentence ${index + 1} of ${SENTENCES.length}`,
    artist: 'PDF Audiobook Risk Test',
    album: 'Step 1',
  });
}

function playAudioClip(url, myRunId) {
  return new Promise((resolve, reject) => {
    let cancelled = false;

    if (myRunId !== runId) {
      resolve(false);
      return;
    }

    const cleanup = () => {
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      if (activeCancel === cancel) activeCancel = null;
    };

    const onEnded = () => {
      if (cancelled || myRunId !== runId) return;
      cleanup();
      resolve(true);
    };

    const onError = () => {
      if (cancelled || myRunId !== runId) return;
      cleanup();
      const code = audio.error ? audio.error.code : 'unknown';
      reject(new Error(`Audio playback error (code ${code})`));
    };

    const cancel = () => {
      cancelled = true;
      cleanup();
      resolve(false);
    };

    activeCancel = cancel;
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    audio.src = url;
    audio.play().catch((err) => {
      if (cancelled || myRunId !== runId) return;
      cleanup();
      reject(err);
    });
  });
}

async function generateAhead(myRunId) {
  let lastPercent = -1;

  activeProgressHandler = (progress) => {
    if (myRunId !== runId) return;
    if (progress && progress.total > 0) {
      const pct = Math.round((progress.loaded * 100) / progress.total);
      if (pct !== lastPercent) {
        lastPercent = pct;
        setStatus(`Downloading voice: ${pct}%`);
      }
    }
  };

  for (let i = 0; i < SENTENCES.length; i += 1) {
    while (clips.size >= LOOKAHEAD && isRunning && myRunId === runId) {
      await waitForBufferSpace();
    }
    if (!isRunning || myRunId !== runId) return;

    if (i === 0) {
      setStatus('Loading voice model (first time downloads ~63 MB)...');
      log('Generating sentence 1/20 (first run downloads the voice)...');
    }

    try {
      const session = getSession();
      const wavBlob = await session.predict(SENTENCES[i]);

      if (!isRunning || myRunId !== runId) return;

      const clip = { url: URL.createObjectURL(wavBlob) };

      if (clipWaiters.has(i)) {
        const resolve = clipWaiters.get(i);
        clipWaiters.delete(i);
        resolve(clip);
      } else {
        clips.set(i, clip);
      }

      if (i === 0) {
        log('Voice ready. Sentence 1 audio created.');
      }
    } catch (err) {
      if (ttsSession && !ttsSession.ready) {
        ttsSession = null;
      }
      if (!isRunning || myRunId !== runId) return;
      const msg = err instanceof Error ? err.message : String(err);
      log(`ERROR generating sentence ${i + 1}: ${msg}`);
      setStatus(`Stopped — error generating sentence ${i + 1}.`);
      stopTest({ keepStatus: true });
      return;
    }
  }
}

async function consumeAndPlay(myRunId) {
  for (let i = 0; i < SENTENCES.length; i += 1) {
    const clip = await waitForClip(i, myRunId);
    if (!clip || !isRunning || myRunId !== runId) return;

    if (currentUrl) {
      URL.revokeObjectURL(currentUrl);
      currentUrl = null;
    }
    if (silentUrl) {
      URL.revokeObjectURL(silentUrl);
      silentUrl = null;
    }

    currentUrl = clip.url;
    sentenceEl.textContent = SENTENCES[i];
    setStatus(`Playing ${i + 1} / ${SENTENCES.length}`);
    log(`Sentence ${i + 1}/${SENTENCES.length} playing`);
    updateMediaSession(i);

    try {
      const finished = await playAudioClip(clip.url, myRunId);
      if (!finished || !isRunning || myRunId !== runId) return;
    } catch (err) {
      if (!isRunning || myRunId !== runId) return;
      const msg = err instanceof Error ? err.message : String(err);
      log(`ERROR playing sentence ${i + 1}: ${msg}`);
      setStatus(`Stopped — error playing sentence ${i + 1}.`);
      stopTest({ keepStatus: true });
      return;
    }
  }

  if (myRunId === runId) {
    log('DONE! All 20 sentences played.');
    setStatus('Test complete — all 20 sentences played.');
    stopTest({ keepStatus: true });
  }
}

function startTest() {
  runId += 1;
  const myRunId = runId;
  isRunning = true;
  logEl.innerHTML = '';
  testBtn.textContent = 'Stop test';
  sentenceEl.textContent = 'Preparing the first sentence...';
  setStatus('Starting...');
  log('Started 20-sentence risk test.');

  // Unlock the single <audio> element synchronously inside the button tap
  silentUrl = createSilentWavUrl();
  audio.src = silentUrl;
  audio.play().catch(() => {});

  generateAhead(myRunId);
  consumeAndPlay(myRunId);
}

function stopTest({ keepStatus = false } = {}) {
  runId += 1;
  isRunning = false;
  activeProgressHandler = null;
  testBtn.textContent = 'Start 20-sentence test';

  if (activeCancel) {
    activeCancel();
  }
  audio.pause();
  audio.removeAttribute('src');
  audio.load();

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
  }

  for (const resolve of clipWaiters.values()) {
    resolve(null);
  }
  clipWaiters.clear();
  wakeProducer();

  if (currentUrl) {
    URL.revokeObjectURL(currentUrl);
    currentUrl = null;
  }
  if (silentUrl) {
    URL.revokeObjectURL(silentUrl);
    silentUrl = null;
  }
  for (const clip of clips.values()) {
    URL.revokeObjectURL(clip.url);
  }
  clips.clear();

  if (!keepStatus) {
    setStatus('Stopped.');
  }
}

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => {
    audio.play().catch(() => {});
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    audio.pause();
  });
}

audio.addEventListener('play', () => {
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
  }
});

audio.addEventListener('pause', () => {
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = isRunning ? 'paused' : 'none';
  }
});

document.addEventListener('visibilitychange', () => {
  if (!isRunning) return;
  log(
    document.hidden
      ? 'Page hidden (switched tab or screen locked)'
      : 'Page visible again'
  );
});

testBtn.addEventListener('click', () => {
  if (isRunning) {
    log('Test stopped by user.');
    stopTest();
  } else {
    startTest();
  }
});