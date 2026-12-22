import './style.css';
import { extractSentencesFromPdf } from './pdf.js';
import {
  buildSpeechPlan,
  chunkParagraphs,
  formatParagraphLabel,
} from './speech.js';
import {
  buildCombinedWav,
  createSilentWavUrl,
  DEFAULT_VOICE_ID,
  loadEnglishVoices,
  synthesizeText,
} from './audio.js';

const LIST_BATCH_SIZE = 50;
const SINGLE_FILE_WARN_CHARS = 35000; // ~30+ minutes of audio

// File & stats elements
const pdfInput = document.getElementById('pdf-input');
const clearBtn = document.getElementById('clear-btn');
const statusEl = document.getElementById('status');
const warningEl = document.getElementById('warning');
const summaryEl = document.getElementById('summary');
const fileNameEl = document.getElementById('file-name');
const statPagesEl = document.getElementById('stat-pages');
const statWordsEl = document.getElementById('stat-words');
const statParagraphsEl = document.getElementById('stat-paragraphs');
const statPartsEl = document.getElementById('stat-parts');

// Player elements
const playerCardEl = document.getElementById('player-card');
const prevPartBtn = document.getElementById('prev-part-btn');
const nextPartBtn = document.getElementById('next-part-btn');
const partSelect = document.getElementById('part-select');
const playPartBtn = document.getElementById('play-part-btn');
const playAllBtn = document.getElementById('play-all-btn');
const stopBtn = document.getElementById('stop-btn');
const resumeBtn = document.getElementById('resume-btn');
const audioStatusEl = document.getElementById('audio-status');
const audio = document.getElementById('player');
const nowReadingEl = document.getElementById('now-reading');
const nowReadingMetaEl = document.getElementById('now-reading-meta');
const nowReadingTextEl = document.getElementById('now-reading-text');

// Settings elements
const voiceSelect = document.getElementById('voice-select');
const loadVoicesBtn = document.getElementById('load-voices-btn');
const voiceNoteEl = document.getElementById('voice-note');
const ellipsisSelect = document.getElementById('ellipsis-select');
const speedRange = document.getElementById('speed-range');
const speedValueEl = document.getElementById('speed-value');
const autoNextToggle = document.getElementById('auto-next-toggle');

// Text list elements
const resultsEl = document.getElementById('results');
const tabParagraphsBtn = document.getElementById('tab-paragraphs');
const tabSentencesBtn = document.getElementById('tab-sentences');
const shownCountEl = document.getElementById('shown-count');
const textListEl = document.getElementById('text-list');
const loadMoreBtn = document.getElementById('load-more-btn');

// Book state
let bookTitle = '';
let allParagraphs = [];
let allSentences = [];
let paragraphById = new Map();
let parts = [];
let viewMode = 'paragraphs'; // 'paragraphs' | 'sentences'
let renderedCount = 0;

// Playback state
let runId = 0;
let isPlayingActive = false;
let isUnlockingSilent = false;
let isSwappingSrc = false;
let playMode = null; // 'part' | 'all' | 'paragraph' | null
let currentPartIdx = 0;
let activeOffsets = [];
let lastHighlightedId = null;
let activeSingleUrl = null;
let silentUrl = null;

// Cache built WAVs and track active pre-builds so nothing gets cancelled mid-way
const partCache = new Map(); // partIdx -> { url, offsets, duration, voiceId, ellipsisMode }
const inFlightPrebuilds = new Map(); // partIdx -> { promise, voiceId, ellipsisMode, cancelled, onProgress }

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

function setAudioStatus(text, isError = false) {
  audioStatusEl.textContent = text;
  audioStatusEl.classList.toggle('error', isError);
}

function showWarning(text) {
  warningEl.textContent = text;
  warningEl.hidden = !text;
}

function applySpeed() {
  const rate = Number(speedRange.value) || 0.95;
  speedValueEl.textContent = `${rate.toFixed(2)}x`;
  audio.playbackRate = rate;
  if ('preservesPitch' in audio) {
    audio.preservesPitch = true;
  }
}

function clearPartCache(keepIndices = []) {
  const keepSet = new Set(keepIndices);
  for (const [idx, entry] of partCache.entries()) {
    if (!keepSet.has(idx)) {
      URL.revokeObjectURL(entry.url);
      partCache.delete(idx);
    }
  }
}

function cancelPrebuildsExcept(keepIndices = []) {
  const keepSet = new Set(keepIndices);
  for (const [idx, job] of inFlightPrebuilds.entries()) {
    if (!keepSet.has(idx)) {
      job.cancelled = true;
      inFlightPrebuilds.delete(idx);
    }
  }
}

function revokeSingleUrl() {
  if (activeSingleUrl) {
    URL.revokeObjectURL(activeSingleUrl);
    activeSingleUrl = null;
  }
}

function revokeSilentUrl() {
  if (silentUrl) {
    URL.revokeObjectURL(silentUrl);
    silentUrl = null;
  }
}

function unlockAudioOnTap() {
  revokeSilentUrl();
  silentUrl = createSilentWavUrl();
  isUnlockingSilent = true;
  isSwappingSrc = true;
  audio.src = silentUrl;
  audio.play().catch(() => {});
}

function updatePartNavButtons() {
  const idx = Number(partSelect.value) || 0;
  prevPartBtn.disabled = idx <= 0;
  nextPartBtn.disabled = idx >= parts.length - 1;
}

function highlightParagraph(paragraphId) {
  if (paragraphId === lastHighlightedId) return;
  if (lastHighlightedId !== null) {
    const prevEl = textListEl.querySelector(`[data-paragraph-id="${lastHighlightedId}"]`);
    if (prevEl) prevEl.classList.remove('is-playing');
  }
  lastHighlightedId = paragraphId;

  if (paragraphId === null) {
    nowReadingEl.hidden = true;
    return;
  }

  const paragraph = paragraphById.get(paragraphId);
  if (paragraph) {
    nowReadingMetaEl.textContent = `${formatParagraphLabel(paragraph)} · p. ${paragraph.page}`;
    nowReadingTextEl.textContent = paragraph.text;
    nowReadingEl.hidden = false;
  }

  const el = textListEl.querySelector(`[data-paragraph-id="${paragraphId}"]`);
  if (el) el.classList.add('is-playing');
}

function updateMediaSession(title, artist) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title,
    artist,
    album: bookTitle || 'PDF Audiobook',
  });
}

function stopPlayback({ resetStatus = true } = {}) {
  runId += 1;
  cancelPrebuildsExcept();
  isPlayingActive = false;
  isUnlockingSilent = false;
  isSwappingSrc = false;
  playMode = null;
  activeOffsets = [];
  stopBtn.disabled = true;
  resumeBtn.hidden = true;

  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  revokeSingleUrl();
  revokeSilentUrl();
  highlightParagraph(null);

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
  }
  if (resetStatus) {
    setAudioStatus('Stopped.');
  }
}

function resetView() {
  stopPlayback({ resetStatus: false });
  clearPartCache();
  bookTitle = '';
  allParagraphs = [];
  allSentences = [];
  paragraphById = new Map();
  parts = [];
  renderedCount = 0;

  textListEl.innerHTML = '';
  partSelect.innerHTML = '';
  summaryEl.hidden = true;
  playerCardEl.hidden = true;
  resultsEl.hidden = true;
  loadMoreBtn.hidden = true;
  clearBtn.hidden = true;
  showWarning('');
  pdfInput.value = '';
  setStatus('Ready. Choose a PDF to begin.');
  setAudioStatus('Tap Build & Play Part, Play all, or Play on any paragraph.');
}

function populateParts() {
  partSelect.innerHTML = '';
  for (const part of parts) {
    const opt = document.createElement('option');
    opt.value = String(part.index);
    opt.textContent = part.label;
    partSelect.appendChild(opt);
  }
  currentPartIdx = 0;
  partSelect.value = '0';
  updatePartNavButtons();
}

function renderListReset() {
  textListEl.innerHTML = '';
  renderedCount = 0;
  tabParagraphsBtn.classList.toggle('active', viewMode === 'paragraphs');
  tabSentencesBtn.classList.toggle('active', viewMode === 'sentences');
  renderNextBatch();
}

function renderNextBatch() {
  const source = viewMode === 'paragraphs' ? allParagraphs : allSentences;
  const end = Math.min(renderedCount + LIST_BATCH_SIZE, source.length);
  const fragment = document.createDocumentFragment();

  for (let i = renderedCount; i < end; i += 1) {
    const item = source[i];
    const li = document.createElement('li');
    li.className = 'text-item';

    if (viewMode === 'paragraphs') {
      li.dataset.paragraphId = String(item.id);
      if (item.isHeading) li.classList.add('is-heading');
      if (item.id === lastHighlightedId) li.classList.add('is-playing');

      const meta = document.createElement('div');
      meta.className = 'item-meta';

      const num = document.createElement('span');
      num.className = 'item-num';
      num.textContent = formatParagraphLabel(item);

      const page = document.createElement('span');
      page.textContent = `p. ${item.page}`;

      meta.appendChild(num);
      meta.appendChild(page);

      if (item.isHeading) {
        const badge = document.createElement('span');
        badge.className = 'item-badge';
        badge.textContent = 'Heading';
        meta.appendChild(badge);
      }

      const text = document.createElement('div');
      text.className = 'item-text';
      text.textContent = item.text;

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'item-play-btn';
      playBtn.textContent = 'Play';
      playBtn.addEventListener('click', () => playSingleParagraph(item));

      li.appendChild(meta);
      li.appendChild(text);
      li.appendChild(playBtn);
    } else {
      li.dataset.paragraphId = String(item.paragraphId);
      if (item.isHeading) li.classList.add('is-heading');

      const meta = document.createElement('div');
      meta.className = 'item-meta';

      const num = document.createElement('span');
      num.className = 'item-num';
      num.textContent = `#${item.index}`;

      const page = document.createElement('span');
      page.textContent = `p. ${item.page}`;

      meta.appendChild(num);
      meta.appendChild(page);

      const text = document.createElement('div');
      text.className = 'item-text';
      text.textContent = item.text;

      li.appendChild(meta);
      li.appendChild(text);
    }

    fragment.appendChild(li);
  }

  textListEl.appendChild(fragment);
  renderedCount = end;

  const unit = viewMode === 'paragraphs' ? 'paragraphs' : 'sentences';
  shownCountEl.textContent = `Showing ${renderedCount} of ${source.length} ${unit}`;
  const remaining = source.length - renderedCount;
  if (remaining > 0) {
    loadMoreBtn.hidden = false;
    loadMoreBtn.textContent = `Show ${Math.min(LIST_BATCH_SIZE, remaining)} more`;
  } else {
    loadMoreBtn.hidden = true;
  }
}

async function synthesizePlanToWav(plan, voiceId, onProgress, isCancelled) {
  const segments = [];
  let lastPercent = -1;

  for (let i = 0; i < plan.length; i += 1) {
    if (isCancelled()) return null;

    if (onProgress) {
      onProgress({ step: i + 1, total: plan.length });
    }

    const blob = await synthesizeText(voiceId, plan[i].text, (progress) => {
      if (isCancelled()) return;
      if (progress && progress.total > 0) {
        const pct = Math.round((progress.loaded * 100) / progress.total);
        if (pct !== lastPercent) {
          lastPercent = pct;
          setAudioStatus(`Downloading voice: ${pct}%`);
        }
      }
    });

    if (isCancelled()) return null;

    segments.push({
      blob,
      gapAfterSec: plan[i].gapAfterSec,
      paragraphId: plan[i].paragraphId,
      page: plan[i].page,
      label: plan[i].label,
    });
  }

  const combined = await buildCombinedWav(segments);
  if (isCancelled()) return null;

  return {
    url: URL.createObjectURL(combined.blob),
    offsets: combined.offsets,
    duration: combined.duration,
  };
}

function getCachedPart(partIdx) {
  const entry = partCache.get(partIdx);
  if (!entry) return null;
  if (
    entry.voiceId !== voiceSelect.value ||
    entry.ellipsisMode !== ellipsisSelect.value
  ) {
    clearPartCache();
    cancelPrebuildsExcept();
    return null;
  }
  return entry;
}

function getOrStartPartBuild(partIdx, onProgress) {
  const voiceId = voiceSelect.value;
  const ellipsisMode = ellipsisSelect.value;

  const existing = inFlightPrebuilds.get(partIdx);
  if (existing && !existing.cancelled) {
    if (
      existing.voiceId === voiceId &&
      existing.ellipsisMode === ellipsisMode
    ) {
      if (onProgress) existing.onProgress = onProgress;
      return existing.promise;
    }
    existing.cancelled = true;
    inFlightPrebuilds.delete(partIdx);
  }

  const plan = buildSpeechPlan(parts[partIdx].paragraphs, ellipsisMode);
  const job = {
    voiceId,
    ellipsisMode,
    cancelled: false,
    onProgress: onProgress ?? null,
    promise: null,
  };

  job.promise = synthesizePlanToWav(
    plan,
    voiceId,
    (info) => {
      if (job.cancelled) return;
      if (job.onProgress) job.onProgress(info);
    },
    () => job.cancelled
  )
    .then((built) => {
      if (inFlightPrebuilds.get(partIdx) === job) {
        inFlightPrebuilds.delete(partIdx);
      }
      if (!built || job.cancelled) {
        if (built) URL.revokeObjectURL(built.url);
        return null;
      }
      const entry = { ...built, voiceId, ellipsisMode };
      partCache.set(partIdx, entry);
      return entry;
    })
    .catch((err) => {
      if (inFlightPrebuilds.get(partIdx) === job) {
        inFlightPrebuilds.delete(partIdx);
      }
      throw err;
    });

  inFlightPrebuilds.set(partIdx, job);
  return job.promise;
}

function prebuildNextPart(partIdx) {
  if (!autoNextToggle.checked || partIdx >= parts.length) return;
  if (getCachedPart(partIdx)) return;

  getOrStartPartBuild(partIdx, ({ step, total }) => {
    if (isPlayingActive && playMode === 'part' && currentPartIdx === partIdx - 1) {
      setAudioStatus(
        `Playing Part ${partIdx} · pre-building Part ${partIdx + 1} (${step}/${total})...`
      );
    }
  })
    .then((entry) => {
      if (entry && isPlayingActive && playMode === 'part' && currentPartIdx === partIdx - 1) {
        setAudioStatus(`Playing Part ${partIdx} · Part ${partIdx + 1} ready.`);
      }
    })
    .catch(() => {
      // Pre-build failure will surface cleanly when the user advances
    });
}

function startAudioPlayback(url, offsets, myRunId, statusText) {
  isUnlockingSilent = false;
  isSwappingSrc = true;
  activeOffsets = offsets;
  resumeBtn.hidden = true;
  audio.src = url;
  revokeSilentUrl();
  applySpeed();

  if (offsets.length > 0) {
    highlightParagraph(offsets[0].paragraphId);
  }

  audio
    .play()
    .then(() => {
      if (myRunId !== runId) return;
      isSwappingSrc = false;
      setAudioStatus(statusText);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
    })
    .catch((err) => {
      if (myRunId !== runId) return;
      isSwappingSrc = false;
      resumeBtn.hidden = false;
      const msg = err instanceof Error ? err.message : String(err);
      setAudioStatus(`Audio ready — tap Resume audio to play (${msg}).`);
    });
}

async function playPart(partIdx, { fromUserTap = true } = {}) {
  if (partIdx < 0 || partIdx >= parts.length) return;

  runId += 1;
  const myRunId = runId;
  isPlayingActive = true;
  playMode = 'part';
  currentPartIdx = partIdx;
  partSelect.value = String(partIdx);
  updatePartNavButtons();
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  cancelPrebuildsExcept([partIdx, partIdx + 1]);
  revokeSingleUrl();

  const part = parts[partIdx];
  let entry = getCachedPart(partIdx);

  if (fromUserTap && !entry) {
    // Only play the silent unlock clip on a real tap when waiting for synthesis
    unlockAudioOnTap();
  }

  if (!entry) {
    setAudioStatus(`Preparing Part ${partIdx + 1} of ${parts.length}...`);
    try {
      entry = await getOrStartPartBuild(partIdx, ({ step, total }) => {
        if (myRunId !== runId) return;
        setAudioStatus(
          `Building Part ${partIdx + 1} of ${parts.length}: chunk ${step}/${total}...`
        );
      });
      if (!entry || myRunId !== runId) return;
    } catch (err) {
      if (myRunId !== runId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAudioStatus(`Error generating audio: ${msg}`, true);
      isPlayingActive = false;
      isUnlockingSilent = false;
      isSwappingSrc = false;
      stopBtn.disabled = true;
      return;
    }
  }

  clearPartCache([partIdx, partIdx + 1]);

  updateMediaSession(
    `Part ${partIdx + 1} of ${parts.length}`,
    `p. ${part.startPage}–${part.endPage}`
  );

  startAudioPlayback(
    entry.url,
    entry.offsets,
    myRunId,
    `Playing Part ${partIdx + 1} of ${parts.length} (${Math.round(entry.duration)}s).`
  );

  prebuildNextPart(partIdx + 1);
}

async function playAllAsOneFile() {
  if (allParagraphs.length === 0) return;

  const totalChars = allParagraphs.reduce((sum, p) => sum + p.text.length, 0);
  if (totalChars > SINGLE_FILE_WARN_CHARS) {
    const ok = window.confirm(
      'This PDF is quite long (~30+ minutes of audio). Building it as one giant file may take a while and use a lot of phone memory. Continue anyway?'
    );
    if (!ok) return;
  }

  runId += 1;
  const myRunId = runId;
  cancelPrebuildsExcept();
  clearPartCache();
  revokeSingleUrl();

  isPlayingActive = true;
  playMode = 'all';
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  unlockAudioOnTap();

  const voiceId = voiceSelect.value;
  const ellipsisMode = ellipsisSelect.value;
  const plan = buildSpeechPlan(allParagraphs, ellipsisMode);
  setAudioStatus(`Building full PDF (1 file): 0/${plan.length} chunks...`);

  try {
    const built = await synthesizePlanToWav(
      plan,
      voiceId,
      ({ step, total }) => {
        if (myRunId !== runId) return;
        setAudioStatus(`Building full PDF (1 file): chunk ${step}/${total}...`);
      },
      () => myRunId !== runId
    );

    if (!built || myRunId !== runId) {
      if (built) URL.revokeObjectURL(built.url);
      return;
    }

    activeSingleUrl = built.url;
    updateMediaSession(bookTitle || 'PDF Audiobook', 'Full PDF (continuous)');

    startAudioPlayback(
      built.url,
      built.offsets,
      myRunId,
      `Playing full PDF (${Math.round(built.duration / 60)} min ${Math.round(built.duration % 60)}s).`
    );
  } catch (err) {
    if (myRunId !== runId) return;
    const msg = err instanceof Error ? err.message : String(err);
    setAudioStatus(`Error building full PDF: ${msg}`, true);
    isPlayingActive = false;
    isUnlockingSilent = false;
    isSwappingSrc = false;
    stopBtn.disabled = true;
  }
}

async function playSingleParagraph(paragraph) {
  runId += 1;
  const myRunId = runId;
  cancelPrebuildsExcept();
  isPlayingActive = true;
  playMode = 'paragraph';
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  unlockAudioOnTap();
  revokeSingleUrl();

  const voiceId = voiceSelect.value;
  const ellipsisMode = ellipsisSelect.value;
  setAudioStatus(`Building preview for ${formatParagraphLabel(paragraph)}...`);

  try {
    const plan = buildSpeechPlan([paragraph], ellipsisMode);
    const built = await synthesizePlanToWav(
      plan,
      voiceId,
      ({ step, total }) => {
        if (myRunId !== runId) return;
        if (total > 1) {
          setAudioStatus(
            `Building preview for ${formatParagraphLabel(paragraph)} (${step}/${total})...`
          );
        }
      },
      () => myRunId !== runId
    );

    if (!built || myRunId !== runId) {
      if (built) URL.revokeObjectURL(built.url);
      return;
    }

    activeSingleUrl = built.url;
    updateMediaSession(
      `${formatParagraphLabel(paragraph)} (Preview)`,
      `p. ${paragraph.page}`
    );

    startAudioPlayback(
      built.url,
      built.offsets,
      myRunId,
      `Previewing ${formatParagraphLabel(paragraph)} (${built.duration.toFixed(1)}s). Use Build & Play Part or Play all for continuous playback.`
    );
  } catch (err) {
    if (myRunId !== runId) return;
    const msg = err instanceof Error ? err.message : String(err);
    setAudioStatus(`Error generating paragraph: ${msg}`, true);
    isPlayingActive = false;
    isUnlockingSilent = false;
    isSwappingSrc = false;
    stopBtn.disabled = true;
  }
}

async function handleFileSelect(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  stopPlayback({ resetStatus: false });
  clearPartCache();
  allParagraphs = [];
  allSentences = [];
  paragraphById = new Map();
  parts = [];
  textListEl.innerHTML = '';
  summaryEl.hidden = true;
  playerCardEl.hidden = true;
  resultsEl.hidden = true;
  loadMoreBtn.hidden = true;
  clearBtn.hidden = false;
  showWarning('');

  setStatus(`Reading "${file.name}"...`);

  try {
    const result = await extractSentencesFromPdf(file, ({ page, totalPages }) => {
      setStatus(`Reading page ${page} of ${totalPages}...`);
    });

    bookTitle = result.fileName.replace(/\.pdf$/i, '');
    fileNameEl.textContent = result.fileName;
    statPagesEl.textContent = String(result.pageCount);
    statWordsEl.textContent = result.wordCount.toLocaleString();
    statParagraphsEl.textContent = result.paragraphs.length.toLocaleString();

    if (result.likelyScanned) {
      statPartsEl.textContent = '0';
      summaryEl.hidden = false;
      showWarning(
        'Very little text was found. This PDF may be scanned images rather than selectable text (OCR is not included in Version 1).'
      );
      setStatus('Finished — almost no readable text found.');
      return;
    }

    allParagraphs = result.paragraphs;
    allSentences = result.sentences;
    paragraphById = new Map(allParagraphs.map((p) => [p.id, p]));
    parts = chunkParagraphs(allParagraphs);

    statPartsEl.textContent = String(parts.length);
    summaryEl.hidden = false;

    populateParts();
    playerCardEl.hidden = false;
    resultsEl.hidden = false;
    setAudioStatus(
      `Ready — ${parts.length} Part${parts.length === 1 ? '' : 's'} queued. Tap Build & Play Part or Play all as 1 file.`
    );
    renderListReset();
    setStatus(
      `Done! ${result.paragraphs.length.toLocaleString()} paragraphs (${result.sentences.length.toLocaleString()} sentences).`
    );
  } catch (err) {
    console.error('PDF read error:', err);
    if (err && err.name === 'PasswordException') {
      setStatus('This PDF is password-protected and cannot be opened.', true);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(`Could not read PDF: ${msg}`, true);
    }
  } finally {
    pdfInput.value = '';
  }
}

async function handleLoadVoices() {
  loadVoicesBtn.disabled = true;
  loadVoicesBtn.textContent = 'Loading...';
  try {
    const voices = await loadEnglishVoices();
    if (voices.length === 0) {
      voiceNoteEl.textContent = 'No extra English voices found.';
      return;
    }

    const current = voiceSelect.value || DEFAULT_VOICE_ID;
    voiceSelect.innerHTML = '';

    for (const v of voices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.label;
      voiceSelect.appendChild(opt);
    }

    if (voices.some((v) => v.id === current)) {
      voiceSelect.value = current;
    }
    voiceNoteEl.textContent = `Loaded ${voices.length} English voices. Picking a new voice downloads it once.`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    voiceNoteEl.textContent = `Could not load voice list: ${msg}`;
  } finally {
    loadVoicesBtn.disabled = false;
    loadVoicesBtn.textContent = 'More voices';
  }
}

// Audio element events
audio.addEventListener('timeupdate', () => {
  if (isUnlockingSilent || !isPlayingActive || activeOffsets.length === 0) return;
  const t = audio.currentTime;
  let active = activeOffsets[0];
  for (let i = activeOffsets.length - 1; i >= 0; i -= 1) {
    if (t >= activeOffsets[i].time) {
      active = activeOffsets[i];
      break;
    }
  }
  if (active) {
    highlightParagraph(active.paragraphId);
  }
});

audio.addEventListener('playing', () => {
  if (isUnlockingSilent) return;
  isSwappingSrc = false;
  if (!isPlayingActive) return;
  resumeBtn.hidden = true;
  applySpeed();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
  }
});

audio.addEventListener('pause', () => {
  if (isUnlockingSilent || !isPlayingActive || audio.ended || isSwappingSrc) return;
  resumeBtn.hidden = false;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'paused';
  }
});

audio.addEventListener('ended', () => {
  if (isUnlockingSilent || !isPlayingActive || isSwappingSrc) return;

  if (playMode === 'part' && autoNextToggle.checked && currentPartIdx + 1 < parts.length) {
    playPart(currentPartIdx + 1, { fromUserTap: false });
    return;
  }

  if (playMode === 'part') {
    setAudioStatus(`Finished Part ${currentPartIdx + 1} of ${parts.length}.`);
  } else if (playMode === 'all') {
    setAudioStatus('Finished reading the full PDF.');
  } else {
    setAudioStatus('Finished paragraph preview.');
  }
  isPlayingActive = false;
  stopBtn.disabled = true;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
  }
});

// Lock-screen Media Session handlers
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => {
    audio.play().catch(() => {});
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    audio.pause();
  });
  navigator.mediaSession.setActionHandler('previoustrack', () => {
    if (parts.length > 0 && currentPartIdx > 0) {
      playPart(currentPartIdx - 1, { fromUserTap: false });
    }
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => {
    if (parts.length > 0 && currentPartIdx + 1 < parts.length) {
      playPart(currentPartIdx + 1, { fromUserTap: false });
    }
  });
}

// UI listeners
pdfInput.addEventListener('change', handleFileSelect);
clearBtn.addEventListener('click', resetView);
loadMoreBtn.addEventListener('click', renderNextBatch);

tabParagraphsBtn.addEventListener('click', () => {
  if (viewMode === 'paragraphs') return;
  viewMode = 'paragraphs';
  renderListReset();
});

tabSentencesBtn.addEventListener('click', () => {
  if (viewMode === 'sentences') return;
  viewMode = 'sentences';
  renderListReset();
});

partSelect.addEventListener('change', () => {
  currentPartIdx = Number(partSelect.value) || 0;
  updatePartNavButtons();
});

prevPartBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  const target = Math.max(0, (Number(partSelect.value) || 0) - 1);
  partSelect.value = String(target);
  updatePartNavButtons();
  playPart(target, { fromUserTap: true });
});

nextPartBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  const target = Math.min(parts.length - 1, (Number(partSelect.value) || 0) + 1);
  partSelect.value = String(target);
  updatePartNavButtons();
  playPart(target, { fromUserTap: true });
});

playPartBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  playPart(Number(partSelect.value) || 0, { fromUserTap: true });
});

if (playAllBtn) {
  playAllBtn.addEventListener('click', playAllAsOneFile);
}

stopBtn.addEventListener('click', () => stopPlayback());

resumeBtn.addEventListener('click', () => {
  isSwappingSrc = false;
  audio.play().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    setAudioStatus(`Resume failed: ${msg}`, true);
  });
});

speedRange.addEventListener('input', applySpeed);

voiceSelect.addEventListener('change', () => {
  clearPartCache();
  cancelPrebuildsExcept();
  setAudioStatus('Voice changed — tap Build & Play Part or Play all to regenerate.');
});

ellipsisSelect.addEventListener('change', () => {
  clearPartCache();
  cancelPrebuildsExcept();
  setAudioStatus('Ellipsis pacing changed — tap Build & Play Part or Play to compare.');
});

loadVoicesBtn.addEventListener('click', handleLoadVoices);

applySpeed();