import * as tts from '@mintplex-labs/piper-tts-web';

export const DEFAULT_VOICE_ID = 'en_US-hfc_female-medium';

const ONNX_WASM_URL =
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/';

let activeVoiceId = null;
let ttsSession = null;
let activeProgressHandler = null;
let synthesisQueue = Promise.resolve();

function getOrCreateSession(voiceId) {
  if (ttsSession && activeVoiceId === voiceId) {
    return ttsSession;
  }

  const defaults = new tts.TtsSession({ voiceId }).wasmPaths ?? {};
  ttsSession = new tts.TtsSession({
    voiceId,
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
  activeVoiceId = voiceId;
  return ttsSession;
}

// Serializes Piper calls so single-threaded WASM never runs two predict() calls at once
export function synthesizeText(voiceId, text, onProgress) {
  const job = synthesisQueue.then(async () => {
    activeProgressHandler = onProgress ?? null;
    try {
      const session = getOrCreateSession(voiceId);
      return await session.predict(text);
    } catch (err) {
      if (ttsSession && !ttsSession.ready) {
        ttsSession = null;
        activeVoiceId = null;
      }
      throw err;
    } finally {
      if (activeProgressHandler === onProgress) {
        activeProgressHandler = null;
      }
    }
  });

  // Keep the queue alive even if one call throws
  synthesisQueue = job.catch(() => {});
  return job;
}

export async function loadEnglishVoices() {
  if (typeof tts.voices !== 'function') {
    throw new Error('This version of piper-tts-web does not expose a voice list.');
  }

  const raw = await tts.voices();
  const list = Array.isArray(raw) ? raw : Object.values(raw ?? {});

  const voices = list
    .map((v) => {
      const id = v?.key || v?.voiceId || v?.id || '';
      if (!id) return null;
      const langCode = v?.language?.code || v?.language?.family || '';
      const isEnglish =
        id.startsWith('en_') || String(langCode).toLowerCase().startsWith('en');
      if (!isEnglish) return null;

      const name = v?.name || id;
      const region = id.startsWith('en_GB') ? 'UK' : id.startsWith('en_US') ? 'US' : 'EN';
      const quality = v?.quality ? `, ${v.quality}` : '';
      return {
        id,
        label: `${name} (${region}${quality})`,
      };
    })
    .filter(Boolean);

  voices.sort((a, b) => a.label.localeCompare(b.label));
  return voices;
}

// Tiny 0.1-second silent WAV to unlock <audio> inside the user's tap gesture
export function createSilentWavUrl() {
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

// Stitches [{ blob, gapAfterSec, paragraphId, page, label }] into one continuous WAV
export async function buildCombinedWav(segments) {
  if (!segments || segments.length === 0) {
    throw new Error('No audio segments to stitch.');
  }

  const parsed = [];
  let baseFormat = null;

  for (const seg of segments) {
    const buffer = await seg.blob.arrayBuffer();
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

    parsed.push({
      pcmData: wav.pcmData,
      gapAfterSec: seg.gapAfterSec ?? 0,
      paragraphId: seg.paragraphId,
      page: seg.page,
      label: seg.label,
    });
  }

  const blockAlign = baseFormat.numChannels * (baseFormat.bitsPerSample / 8);
  const byteRate = baseFormat.sampleRate * blockAlign;

  const silenceBytesList = parsed.map((item, idx) => {
    if (idx === parsed.length - 1) return 0;
    return Math.round(baseFormat.sampleRate * Math.max(0, item.gapAfterSec)) * blockAlign;
  });

  const totalDataBytes =
    parsed.reduce((sum, item) => sum + item.pcmData.length, 0) +
    silenceBytesList.reduce((sum, bytes) => sum + bytes, 0);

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
    offsets.push({
      time: cursor / byteRate,
      paragraphId: parsed[i].paragraphId,
      page: parsed[i].page,
      label: parsed[i].label,
    });
    outBytes.set(parsed[i].pcmData, 44 + cursor);
    cursor += parsed[i].pcmData.length;
    cursor += silenceBytesList[i]; // ArrayBuffer starts zero-filled (silence)
  }

  return {
    blob: new Blob([outBuffer], { type: 'audio/wav' }),
    offsets,
    duration: totalDataBytes / byteRate,
  };
}