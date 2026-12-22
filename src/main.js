import './style.css';
import * as tts from '@mintplex-labs/piper-tts-web';

const VOICE_ID = 'en_US-hfc_female-medium';
const LOOKAHEAD = 6; // Prepare up to 6 upcoming sentences ahead
const GAP_SECONDS = 0.25; // Short silence between stitched sentences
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

// Add two buttons directly after the main button (no index.html changes needed)
const combinedBtn = document.createElement('button');
combinedBtn.type = 'button';
combinedBtn.textContent = 'Test as 1 combined audio file';
combinedBtn.style.marginTop = '10px';
combinedBtn.style.background = '#0f766e';
testBtn.insertAdjacentElement('afterend', combinedBtn);

const resumeBtn = document.createElement('button');
resumeBtn.type = 'button';
resumeBtn.textContent = 'Resume audio';
resumeBtn.hidden = true;
resumeBtn.style.marginTop = '10px';
resumeBtn.style.background = '#15803d';
combinedBtn.insertAdjacentElement('afterend', resumeBtn);

let isRunning = false;
let activeMode = null; // 'stream' | 'combined' | null
let runId = 0;
let currentUrl = null;
let silentUrl = null;
let activeCancel = null;
let bufferSpaceWaiter = null;
let ttsSession = null;
let activeProgressHandler = null;
let isSwappingSrc = false;
let wasPaused = false;
let sentenceOffsets = [];
let lastCombinedIdx = -1;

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

// Tiny 0.1-second silent WAV to unlock <audio> inside the user's button tap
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

function readAscii(view, offset, length) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

function parseWavBlob(buffer) {
  const view = new DataView(buffer);
  if (
    buffer.byteLength < 44 ||
    readAscii(view, 0, 4) !== 'RIFF' ||
    readAscii(view, 8, 4) !== 'WAVE'
  ) {
    throw new Error('Unexpected audio format (not a WAV file).');
  }

  let format = null;
  let pcmData = null;
  let offset = 12;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;

    if (dataStart + chunkSize > buffer.byteLength) {
      throw new Error(`Incomplete WAV chunk "${chunkId}".`);
    }

    if (chunkId === 'fmt ') {
      format = {
        audioFormat: view.getUint16(dataStart, true),
        numChannels: view.getUint16(dataStart + 2, true),
        sampleRate: view.getUint32(dataStart + 4, true),
        bitsPerSample: view.getUint16(dataStart + 14, true),
      };
    } else if (chunkId === 'data') {
      pcmData = new Uint8Array(buffer, dataStart, chunkSize);
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (!format || !pcmData) {
    throw new Error('Missing audio header or data chunk in WAV.');
  }
  if (format.audioFormat !== 1) {
    throw new Error('Unsupported non-PCM WAV format.');
  }

  return { format, pcmData };
}

async function buildCombinedWav(blobs) {
  const parsed = [];
  let baseFormat = null;

  for (const blob of blobs) {
    const buffer = await blob.arrayBuffer();
    const wav = parseWavBlob(buffer);

    if (!baseFormat) {
      baseFormat = wav.format;
    } else if (
      wav.format.sampleRate !== baseFormat.sampleRate ||
      wav.format.numChannels !== baseFormat.numChannels ||
      wav.format.bitsPerSample !== baseFormat.bitsPerSample
    ) {
      throw new Error('Voice clips had mismatched audio formats.');
    }

    parsed.push(wav.pcmData);
  }

  const blockAlign = baseFormat.numChannels * (baseFormat.bitsPerSample / 8);
  const byteRate = baseFormat.sampleRate * blockAlign;
  const silenceBytes = Math.round(baseFormat.sampleRate * GAP_SECONDS) * blockAlign;
  const totalDataBytes =
    parsed.reduce((sum, pcm) => sum + pcm.length, 0) +
    Math.max(0, parsed.length - 1) * silenceBytes;

  const outBuffer = new ArrayBuffer(44 + totalDataBytes);
  const view = new DataView(outBuffer);
  const outBytes = new Uint8Array(outBuffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalDataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, baseFormat.numChannels, true);
  view.setUint32(24, baseFormat.sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, baseFormat.bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, totalDataBytes, true);

  const offsets = [];
  let cursor = 0;
  for (let i = 0; i < parsed.length; i += 1) {
    offsets.push(cursor / byteRate);
    outBytes.set(parsed[i], 44 + cursor);
    cursor += parsed[i].length;
    if (i < parsed.length - 1) {
      cursor += silenceBytes; // ArrayBuffer initializes to zeros (silence)
    }
  }

  return {
    blob: new Blob([outBuffer], { type: 'audio/wav' }),
    offsets,
    duration: totalDataBytes / byteRate,
  };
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

  log(`Waiting for sentence ${index + 1} to finish generating...`);
  return new Promise((resolve) => {
    clipWaiters.set(index, resolve);
  });
}

function updateMediaSession(title) {
  if (!('mediaSession' in navigator)) return;

  navigator.mediaSession.metadata = new MediaMetadata({
    title,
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
      isSwappingSrc = false;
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
    isSwappingSrc = true;
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    audio.src = url;
    audio.play().catch((err) => {
      if (cancelled || myRunId !== runId) return;
      isSwappingSrc = false;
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
      setStatus('Loading voice model (first run downloads ~63 MB)...');
      log('Generating sentence 1/20...');
    }

    const startedAt = performance.now();

    try {
      const session = getSession();
      const wavBlob = await session.predict(SENTENCES[i]);
      if (!isRunning || myRunId !== runId) return;

      const secs = ((performance.now() - startedAt) / 1000).toFixed(1);
      const clip = { url: URL.createObjectURL(wavBlob) };

      if (clipWaiters.has(i)) {
        const resolve = clipWaiters.get(i);
        clipWaiters.delete(i);
        log(`Sentence ${i + 1}/20 ready in ${secs}s (delivered straight to player)`);
        resolve(clip);
      } else {
        clips.set(i, clip);
        log(`Sentence ${i + 1}/20 ready in ${secs}s (queued: ${clips.size})`);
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
    log(`Sentence ${i + 1}/${SENTENCES.length} playing (hidden=${document.hidden})`);
    updateMediaSession(`Sentence ${i + 1} of ${SENTENCES.length}`);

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

function beginRun(mode, title) {
  runId += 1;
  const myRunId = runId;
  isRunning = true;
  activeMode = mode;
  wasPaused = false;
  isSwappingSrc = false;
  sentenceOffsets = [];
  lastCombinedIdx = -1;
  resumeBtn.hidden = true;
  logEl.innerHTML = '';
  testBtn.textContent = 'Stop test';
  combinedBtn.disabled = true;
  combinedBtn.style.opacity = '0.5';
  setStatus('Starting...');
  log(title);

  // Unlock the single <audio> element synchronously inside the button tap
  silentUrl = createSilentWavUrl();
  audio.src = silentUrl;
  audio.play().catch(() => {});

  return myRunId;
}

function startStreamTest() {
  const myRunId = beginRun('stream', 'Started 20-sentence streaming test (lookahead=6).');
  sentenceEl.textContent = 'Preparing the first sentence...';
  generateAhead(myRunId);
  consumeAndPlay(myRunId);
}

async function startCombinedTest() {
  const myRunId = beginRun('combined', 'Started combined single-file test.');
  sentenceEl.textContent = 'Generating all 20 sentences first — keep screen on until audio starts.';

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

  try {
    const session = getSession();
    const blobs = [];

    for (let i = 0; i < SENTENCES.length; i += 1) {
      if (!isRunning || myRunId !== runId) return;
      setStatus(`Building combined file: ${i + 1} / ${SENTENCES.length}...`);
      const startedAt = performance.now();
      const wavBlob = await session.predict(SENTENCES[i]);
      if (!isRunning || myRunId !== runId) return;

      blobs.push(wavBlob);
      const secs = ((performance.now() - startedAt) / 1000).toFixed(1);
      log(`Built sentence ${i + 1}/${SENTENCES.length} in ${secs}s`);
    }

    setStatus('Stitching sentences into 1 audio file...');
    const combined = await buildCombinedWav(blobs);
    if (!isRunning || myRunId !== runId) return;

    if (silentUrl) {
      URL.revokeObjectURL(silentUrl);
      silentUrl = null;
    }

    sentenceOffsets = combined.offsets;
    currentUrl = URL.createObjectURL(combined.blob);
    log(`Combined file ready (${combined.duration.toFixed(1)}s). Playing — you can lock your phone now.`);
    setStatus(`Playing combined file (${combined.duration.toFixed(0)}s total)`);
    sentenceEl.textContent = SENTENCES[0];
    lastCombinedIdx = 0;
    updateMediaSession('20 Sentences (Combined)');

    const finished = await new Promise((resolve, reject) => {
      const cleanup = () => {
        audio.removeEventListener('ended', onEnded);
        audio.removeEventListener('error', onError);
        if (activeCancel === cancel) activeCancel = null;
      };
      const onEnded = () => {
        if (myRunId !== runId) return;
        cleanup();
        resolve(true);
      };
      const onError = () => {
        if (myRunId !== runId) return;
        isSwappingSrc = false;
        cleanup();
        const code = audio.error ? audio.error.code : 'unknown';
        reject(new Error(`Audio playback error (code ${code})`));
      };
      const cancel = () => {
        cleanup();
        resolve(false);
      };

      activeCancel = cancel;
      isSwappingSrc = true;
      audio.addEventListener('ended', onEnded);
      audio.addEventListener('error', onError);
      audio.src = currentUrl;
      audio.play().catch((err) => {
        if (myRunId !== runId) return;
        isSwappingSrc = false;
        wasPaused = true;
        resumeBtn.hidden = false;
        const msg = err instanceof Error ? err.message : String(err);
        setStatus('Audio ready — tap Resume audio to play.');
        log(`Browser blocked autoplay (${msg}) — tap Resume audio.`);
      });
    });

    if (finished && myRunId === runId) {
      log('DONE! Combined 20-sentence file finished.');
      setStatus('Test complete — combined file played all 20 sentences.');
      stopTest({ keepStatus: true });
    }
  } catch (err) {
    if (ttsSession && !ttsSession.ready) {
      ttsSession = null;
    }
    if (!isRunning || myRunId !== runId) return;
    const msg = err instanceof Error ? err.message : String(err);
    log(`ERROR in combined test: ${msg}`);
    setStatus('Stopped — error building or playing combined file.');
    stopTest({ keepStatus: true });
  }
}

function stopTest({ keepStatus = false } = {}) {
  runId += 1;
  isRunning = false;
  activeMode = null;
  isSwappingSrc = false;
  wasPaused = false;
  activeProgressHandler = null;
  sentenceOffsets = [];
  lastCombinedIdx = -1;

  testBtn.textContent = 'Start 20-sentence test';
  combinedBtn.disabled = false;
  combinedBtn.style.opacity = '1';
  resumeBtn.hidden = true;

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
    log('Media Session: play pressed');
    audio.play().catch((err) => {
      log(`Media Session play failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    log('Media Session: pause pressed');
    audio.pause();
  });
}

audio.addEventListener('playing', () => {
  isSwappingSrc = false;
  if (!isRunning) return;
  if (wasPaused) {
    wasPaused = false;
    log('Audio event: resumed playing');
  }
  resumeBtn.hidden = true;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
  }
});

audio.addEventListener('pause', () => {
  if (!isRunning || audio.ended || isSwappingSrc || !currentUrl) return;
  wasPaused = true;
  resumeBtn.hidden = false;
  const at = audio.currentTime.toFixed(1);
  const total = Number.isFinite(audio.duration) ? audio.duration.toFixed(1) : '?';
  log(`Audio event: PAUSED at ${at}s / ${total}s (hidden=${document.hidden})`);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'paused';
  }
});

audio.addEventListener('waiting', () => {
  if (!isRunning || isSwappingSrc || !currentUrl) return;
  log(`Audio event: waiting/buffering (hidden=${document.hidden})`);
});

audio.addEventListener('stalled', () => {
  if (!isRunning || isSwappingSrc || !currentUrl) return;
  log(`Audio event: stalled (hidden=${document.hidden})`);
});

audio.addEventListener('timeupdate', () => {
  if (!isRunning || activeMode !== 'combined' || sentenceOffsets.length === 0) return;
  const t = audio.currentTime;
  let idx = 0;
  for (let i = sentenceOffsets.length - 1; i >= 0; i -= 1) {
    if (t >= sentenceOffsets[i]) {
      idx = i;
      break;
    }
  }
  if (idx !== lastCombinedIdx) {
    lastCombinedIdx = idx;
    sentenceEl.textContent = SENTENCES[idx];
    setStatus(`Playing combined: ${idx + 1} / ${SENTENCES.length}`);
    log(`Combined sentence ${idx + 1}/${SENTENCES.length} (t=${t.toFixed(1)}s)`);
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

resumeBtn.addEventListener('click', () => {
  if (!isRunning) return;
  isSwappingSrc = false;
  audio.play().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Resume failed: ${msg}`);
  });
});

testBtn.addEventListener('click', () => {
  if (isRunning) {
    log('Test stopped by user.');
    stopTest();
  } else {
    startStreamTest();
  }
});

combinedBtn.addEventListener('click', () => {
  if (!isRunning) {
    startCombinedTest();
  }
});