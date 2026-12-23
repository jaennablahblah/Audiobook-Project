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
import {
  clearAllAudioCache,
  clearCustomSoundFile,
  deleteBook,
  findExistingBook,
  getBookById,
  getCachedPartAudio,
  getCachedPartIndicesForBook,
  getCacheStats,
  getCustomSoundFile,
  getSettings,
  listBooks,
  MAX_CACHED_PARTS,
  saveBook,
  saveCachedPart,
  saveCustomSoundFile,
  saveSettings,
  touchBookOpened,
  updateBookProgress,
} from './db.js';
import {
  hasCustomSoundLoaded,
  pauseAmbience,
  setAmbientType,
  setAmbientVolume,
  setCustomSoundBlob,
  startAmbience,
  stopAmbience,
  unlockAmbience,
  unlockAndAttachNarration,
} from './ambience.js';

const LIST_BATCH_SIZE = 50;
const SINGLE_FILE_WARN_CHARS = 35000;
const PROGRESS_SAVE_INTERVAL_MS = 5000;
const STREAM_LOOKAHEAD = 4;
const MAX_CUSTOM_SOUND_BYTES = 15 * 1024 * 1024; // 15 MB safety limit

// Library & file elements
const pdfInput = document.getElementById('pdf-input');
const closeBookBtn = document.getElementById('close-book-btn');
const statusEl = document.getElementById('status');
const warningEl = document.getElementById('warning');
const storageInfoEl = document.getElementById('storage-info');
const clearCacheBtn = document.getElementById('clear-cache-btn');
const libraryEmptyEl = document.getElementById('library-empty');
const libraryListEl = document.getElementById('library-list');

// Summary elements
const summaryEl = document.getElementById('summary');
const fileNameEl = document.getElementById('file-name');
const savedProgressNoteEl = document.getElementById('saved-progress-note');
const statPagesEl = document.getElementById('stat-pages');
const statWordsEl = document.getElementById('stat-words');
const statParagraphsEl = document.getElementById('stat-paragraphs');
const statPartsEl = document.getElementById('stat-parts');

// Player elements
const playerCardEl = document.getElementById('player-card');
const prevPartBtn = document.getElementById('prev-part-btn');
const nextPartBtn = document.getElementById('next-part-btn');
const partSelect = document.getElementById('part-select');
const streamBtn = document.getElementById('stream-btn');
const playPartBtn = document.getElementById('play-part-btn');
const playAllBtn = document.getElementById('play-all-btn');
const stopBtn = document.getElementById('stop-btn');
const resumeBtn = document.getElementById('resume-btn');
const audioStatusEl = document.getElementById('audio-status');
const audio = document.getElementById('player');
const nowReadingEl = document.getElementById('now-reading');
const nowReadingMetaEl = document.getElementById('now-reading-meta');
const nowReadingTextEl = document.getElementById('now-reading-text');

// Always-visible Quick Controls & Pacing elements
const enginePiperBtn = document.getElementById('engine-piper-btn');
const engineBrowserBtn = document.getElementById('engine-browser-btn');
const piperVoiceRow = document.getElementById('piper-voice-row');
const browserVoiceRow = document.getElementById('browser-voice-row');
const voiceSelect = document.getElementById('voice-select');
const browserVoiceSelect = document.getElementById('browser-voice-select');
const loadVoicesBtn = document.getElementById('load-voices-btn');
const voiceNoteEl = document.getElementById('voice-note');
const speedRange = document.getElementById('speed-range');
const speedValueEl = document.getElementById('speed-value');
const speedPills = Array.from(document.querySelectorAll('.speed-pill'));
const ellipsisSelect = document.getElementById('ellipsis-select');
const autoNextToggle = document.getElementById('auto-next-toggle');

// Step 5: Background Ambience elements
const soundsToggle = document.getElementById('sounds-toggle');
const soundPreviewBtn = document.getElementById('sound-preview-btn');
const soundTypeSelect = document.getElementById('sound-type-select');
const soundVolumeRange = document.getElementById('sound-volume-range');
const soundVolumeValueEl = document.getElementById('sound-volume-value');
const customSoundRow = document.getElementById('custom-sound-row');
const customSoundInput = document.getElementById('custom-sound-input');
const customSoundNameEl = document.getElementById('custom-sound-name');
const customSoundClearBtn = document.getElementById('custom-sound-clear-btn');
const soundNoteEl = document.getElementById('sound-note');

// Text list elements
const resultsEl = document.getElementById('results');
const tabParagraphsBtn = document.getElementById('tab-paragraphs');
const tabSentencesBtn = document.getElementById('tab-sentences');
const shownCountEl = document.getElementById('shown-count');
const textListEl = document.getElementById('text-list');
const loadMoreBtn = document.getElementById('load-more-btn');

// Book state
let currentBookId = null;
let bookTitle = '';
let allParagraphs = [];
let allSentences = [];
let paragraphById = new Map();
let paragraphToPartIdx = new Map();
let parts = [];
let cachedPartIndices = new Set();
let savedProgress = {
  lastPartIdx: 0,
  lastTime: 0,
  lastParagraphId: null,
  isFinished: false,
};
let viewMode = 'paragraphs';
let renderedCount = 0;

// Engine & playback state
let activeEngine = 'piper'; // 'piper' | 'browser'
let browserVoices = [];
let savedBrowserVoiceUri = '';
let runId = 0;
let isPlayingActive = false;
let isUnlockingSilent = false;
let isSwappingSrc = false;
let isSeekingResume = false;
let isPreviewingAmbience = false;
let playMode = null; // 'stream' | 'part' | 'all' | 'browser' | null
let currentPartIdx = 0;
let currentBrowserParagraphIdx = 0;
let activeOffsets = [];
let lastHighlightedId = null;
let activeSingleUrl = null;
let silentUrl = null;
let lastProgressSavedAt = 0;
let metadataSeekCleanup = null;
let speedSaveTimer = null;
let soundVolumeSaveTimer = null;

// Streaming queue state
const streamClips = new Map();
const streamWaiters = new Map();
let streamSpaceWaiter = null;
let activeStreamCancel = null;
let currentStreamUrl = null;

// Part WAV caches
const partCache = new Map();
const inFlightPrebuilds = new Map();

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb < 1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${mb.toFixed(1)} MB`;
}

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

function getSpeedRate() {
  return Number(speedRange.value) || 0.95;
}

function updateSpeedPillHighlight(rate) {
  for (const pill of speedPills) {
    const val = Number(pill.dataset.speed);
    pill.classList.toggle('active', Math.abs(val - rate) < 0.01);
  }
}

function applySpeed() {
  const rate = getSpeedRate();
  speedValueEl.textContent = `${rate.toFixed(2)}x`;
  updateSpeedPillHighlight(rate);
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
  if ('preservesPitch' in audio) {
    audio.preservesPitch = true;
  }
}

function scheduleSaveSpeed(rate) {
  clearTimeout(speedSaveTimer);
  speedSaveTimer = setTimeout(() => {
    saveSettings({ speed: rate });
  }, 250);
}

// ---------- Ambience helpers ----------

function setSoundNote(text) {
  soundNoteEl.textContent = text;
}

function updatePreviewButtonUI() {
  soundPreviewBtn.textContent = isPreviewingAmbience ? 'Stop preview' : 'Preview';
  soundPreviewBtn.classList.toggle('is-active', isPreviewingAmbience);
}

function updateCustomSoundUI(meta = null) {
  const isCustom = soundTypeSelect.value === 'custom';
  customSoundRow.hidden = !isCustom;
  if (meta && meta.name) {
    customSoundNameEl.textContent = `${meta.name} (${formatBytes(meta.size)})`;
    customSoundClearBtn.hidden = false;
  } else if (!hasCustomSoundLoaded()) {
    customSoundNameEl.textContent = 'No file selected';
    customSoundClearBtn.hidden = true;
  }
}

async function syncAmbienceToPlayback() {
  if (!soundsToggle.checked) {
    if (!isPreviewingAmbience) pauseAmbience();
    return;
  }

  isPreviewingAmbience = false;
  updatePreviewButtonUI();
  const res = await startAmbience();
  if (!res.ok && res.reason) {
    setSoundNote(res.reason);
  }
}

function clearMetadataSeek() {
  if (metadataSeekCleanup) {
    metadataSeekCleanup();
    metadataSeekCleanup = null;
  }
  isSeekingResume = false;
}

function wakeStreamProducer() {
  if (streamSpaceWaiter) {
    const resolve = streamSpaceWaiter;
    streamSpaceWaiter = null;
    resolve();
  }
}

function waitForStreamSpace() {
  return new Promise((resolve) => {
    streamSpaceWaiter = resolve;
  });
}

function clearStreamQueue() {
  if (activeStreamCancel) {
    activeStreamCancel();
    activeStreamCancel = null;
  }
  for (const resolve of streamWaiters.values()) {
    resolve(null);
  }
  streamWaiters.clear();
  wakeStreamProducer();
  for (const item of streamClips.values()) {
    URL.revokeObjectURL(item.url);
  }
  streamClips.clear();
  if (currentStreamUrl) {
    URL.revokeObjectURL(currentStreamUrl);
    currentStreamUrl = null;
  }
}

function takeStreamClip(index, myRunId) {
  if (myRunId !== runId) return Promise.resolve(null);
  if (streamClips.has(index)) {
    const clip = streamClips.get(index);
    streamClips.delete(index);
    wakeStreamProducer();
    return Promise.resolve(clip);
  }
  return new Promise((resolve) => {
    streamWaiters.set(index, resolve);
  });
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

function cancelPrebuildsExcept(keepKeys = []) {
  const keepSet = new Set(keepKeys);
  for (const [key, job] of inFlightPrebuilds.entries()) {
    if (!keepSet.has(key)) {
      job.cancelled = true;
      inFlightPrebuilds.delete(key);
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
  // Attach <audio> to shared Web Audio mix & resume AudioContext on user gesture
  unlockAndAttachNarration(audio);
  revokeSilentUrl();
  silentUrl = createSilentWavUrl();
  isUnlockingSilent = true;
  isSwappingSrc = true;
  audio.src = silentUrl;
  applySpeed();
  audio.play().catch(() => {});
}

function cancelBrowserSpeech() {
  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

function refreshBrowserVoices() {
  if (!('speechSynthesis' in window)) {
    browserVoiceSelect.innerHTML = '<option value="">Browser voices unavailable</option>';
    browserVoices = [];
    return;
  }

  const all = window.speechSynthesis.getVoices();
  if (!all || all.length === 0) return;

  const english = all.filter((v) => /^en/i.test(v.lang));
  browserVoices = english.length > 0 ? english : all;
  browserVoices.sort((a, b) => a.name.localeCompare(b.name));

  const currentVal = browserVoiceSelect.value || savedBrowserVoiceUri;
  browserVoiceSelect.innerHTML = '';

  for (const v of browserVoices) {
    const opt = document.createElement('option');
    opt.value = v.voiceURI;
    opt.textContent = `${v.name} (${v.lang}${v.localService ? '' : ', cloud'})`;
    browserVoiceSelect.appendChild(opt);
  }

  if (currentVal && browserVoices.some((v) => v.voiceURI === currentVal)) {
    browserVoiceSelect.value = currentVal;
  }
}

function updateEngineUI() {
  const isBrowser = activeEngine === 'browser';
  enginePiperBtn.classList.toggle('active', !isBrowser);
  engineBrowserBtn.classList.toggle('active', isBrowser);
  piperVoiceRow.hidden = isBrowser;
  browserVoiceRow.hidden = !isBrowser;

  if (isBrowser) {
    voiceNoteEl.textContent =
      'Instant mode: 0s wait & instant speaker/speed switches. On Android, keep the screen on while listening.';
    streamBtn.textContent = 'Play instantly (Browser voice)';
  } else {
    voiceNoteEl.textContent =
      'Piper AI starts streaming on chunk 1 (~2–3s). Switching speaker hot-swaps from your current paragraph. Tip: "low" voices build fastest.';
    updatePartButtons();
  }
}

function updateSavedProgressNote() {
  if (!currentBookId || parts.length === 0) {
    savedProgressNoteEl.hidden = true;
    return;
  }
  if (savedProgress.isFinished) {
    savedProgressNoteEl.textContent = 'Progress: Finished reading.';
    savedProgressNoteEl.hidden = false;
    return;
  }
  const hasProgress =
    savedProgress.lastPartIdx > 0 ||
    savedProgress.lastTime >= 2 ||
    savedProgress.lastParagraphId !== null;
  if (hasProgress) {
    const pNum = Math.min(savedProgress.lastPartIdx, parts.length - 1) + 1;
    const pObj =
      savedProgress.lastParagraphId !== null
        ? paragraphById.get(savedProgress.lastParagraphId)
        : null;
    const detail =
      savedProgress.lastTime >= 2
        ? formatTime(savedProgress.lastTime)
        : pObj
          ? formatParagraphLabel(pObj)
          : '';
    savedProgressNoteEl.textContent = `Saved spot: Part ${pNum} of ${parts.length}${detail ? ` · ${detail}` : ''}`;
    savedProgressNoteEl.hidden = false;
  } else {
    savedProgressNoteEl.hidden = true;
  }
}

function updatePartButtons() {
  const idx = Number(partSelect.value) || 0;
  prevPartBtn.disabled = idx <= 0;
  nextPartBtn.disabled = idx >= parts.length - 1;

  const isCached = cachedPartIndices.has(idx) || Boolean(getInMemoryPart(idx));
  const matchesSaved =
    !savedProgress.isFinished &&
    idx === savedProgress.lastPartIdx &&
    (savedProgress.lastTime >= 2 || savedProgress.lastParagraphId !== null);

  if (activeEngine === 'browser') {
    streamBtn.textContent = matchesSaved
      ? `Resume instantly (Part ${idx + 1})`
      : `Play Part ${idx + 1} instantly`;
  } else {
    streamBtn.textContent = matchesSaved
      ? `Resume stream (Part ${idx + 1})`
      : `Play now (fast start)`;
  }

  if (!savedProgress.isFinished && idx === savedProgress.lastPartIdx && savedProgress.lastTime >= 2) {
    const timeLabel = formatTime(savedProgress.lastTime);
    playPartBtn.textContent = isCached
      ? `Resume Part ${idx + 1} WAV (${timeLabel})`
      : `Part ${idx + 1} WAV (${timeLabel})`;
  } else {
    playPartBtn.textContent = isCached
      ? `Part ${idx + 1} WAV (cached)`
      : `Build Part ${idx + 1} WAV`;
  }
}

function refreshPartSelectLabels() {
  const currentVal = partSelect.value;
  partSelect.innerHTML = '';
  for (const part of parts) {
    const opt = document.createElement('option');
    opt.value = String(part.index);
    const isCached =
      cachedPartIndices.has(part.index) || Boolean(getInMemoryPart(part.index));
    opt.textContent = isCached ? `✓ ${part.label}` : part.label;
    partSelect.appendChild(opt);
  }
  if (parts.length > 0) {
    const safeIdx = Math.min(
      Math.max(0, Number(currentVal) || 0),
      parts.length - 1
    );
    partSelect.value = String(safeIdx);
    currentPartIdx = safeIdx;
  }
  updatePartButtons();
}

async function refreshCachedPartIndicators() {
  if (!currentBookId) {
    cachedPartIndices = new Set();
    return;
  }
  cachedPartIndices = await getCachedPartIndicesForBook(
    currentBookId,
    voiceSelect.value,
    ellipsisSelect.value
  );
  refreshPartSelectLabels();
}

async function refreshLibrary() {
  const [books, cacheStats] = await Promise.all([listBooks(), getCacheStats()]);

  const cacheText =
    cacheStats.cachedParts === 0
      ? 'No cached audio yet'
      : `${cacheStats.cachedParts}/${MAX_CACHED_PARTS} cached Parts (${formatBytes(cacheStats.cachedBytes)})`;

  const totalText =
    cacheStats.browserUsageBytes !== null
      ? ` · ${formatBytes(cacheStats.browserUsageBytes)} browser storage`
      : '';

  storageInfoEl.textContent = `${cacheText}${totalText}`;
  clearCacheBtn.hidden = cacheStats.cachedParts === 0;

  libraryListEl.innerHTML = '';
  libraryEmptyEl.hidden = books.length > 0;

  for (const book of books) {
    const li = document.createElement('li');
    li.className = 'library-card';
    if (book.id === currentBookId) li.classList.add('is-active');

    const info = document.createElement('div');
    info.className = 'library-card-info';

    const title = document.createElement('p');
    title.className = 'library-card-title';
    title.textContent = book.title;

    const meta = document.createElement('p');
    meta.className = 'library-card-meta';
    meta.textContent = `${book.pageCount}p · ${book.wordCount.toLocaleString()} words · ${book.partCount} Part${book.partCount === 1 ? '' : 's'}`;

    const badge = document.createElement('span');
    badge.className = 'library-progress-badge';
    if (book.isFinished) {
      badge.classList.add('finished');
      badge.textContent = 'Finished';
    } else if (book.lastPartIdx > 0 || book.lastTime >= 2 || book.lastParagraphId !== null) {
      badge.classList.add('in-progress');
      badge.textContent =
        book.lastTime >= 2
          ? `Part ${book.lastPartIdx + 1}/${book.partCount} · ${formatTime(book.lastTime)}`
          : `Part ${book.lastPartIdx + 1}/${book.partCount}`;
    } else {
      badge.textContent = 'Not started';
    }

    info.appendChild(title);
    info.appendChild(meta);
    info.appendChild(badge);

    const actions = document.createElement('div');
    actions.className = 'library-card-actions';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'open-btn';
    openBtn.textContent =
      book.id === currentBookId
        ? 'Active'
        : book.lastPartIdx > 0 || book.lastTime >= 2 || book.lastParagraphId !== null
          ? 'Resume'
          : 'Open';
    openBtn.addEventListener('click', () => handleOpenBook(book.id));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'delete-btn';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => handleDeleteBook(book));

    actions.appendChild(openBtn);
    actions.appendChild(delBtn);

    li.appendChild(info);
    li.appendChild(actions);
    libraryListEl.appendChild(li);
  }
}

function highlightParagraph(paragraphId) {
  if (paragraphId === lastHighlightedId) return;
  if (lastHighlightedId !== null) {
    const prevEl = textListEl.querySelector(
      `[data-paragraph-id="${lastHighlightedId}"]`
    );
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

function persistProgress(force = false, overrides = null) {
  if (!currentBookId) return;

  if (overrides) {
    savedProgress = { ...savedProgress, ...overrides };
    lastProgressSavedAt = Date.now();
    updateSavedProgressNote();
    updatePartButtons();
    updateBookProgress(currentBookId, savedProgress).then(() => refreshLibrary());
    return;
  }

  if (isUnlockingSilent || isSwappingSrc || isSeekingResume) return;

  const now = Date.now();
  if (!force && now - lastProgressSavedAt < PROGRESS_SAVE_INTERVAL_MS) return;

  if (playMode === 'part') {
    savedProgress = {
      lastPartIdx: currentPartIdx,
      lastTime: Math.max(0, audio.currentTime || 0),
      lastParagraphId: lastHighlightedId,
      isFinished: false,
    };
  } else if (
    (playMode === 'all' || playMode === 'stream' || playMode === 'browser') &&
    lastHighlightedId !== null
  ) {
    const mappedPart = paragraphToPartIdx.get(lastHighlightedId) ?? 0;
    savedProgress = {
      lastPartIdx: mappedPart,
      lastTime: 0,
      lastParagraphId: lastHighlightedId,
      isFinished: false,
    };
  } else {
    return;
  }

  lastProgressSavedAt = now;
  updateSavedProgressNote();
  updateBookProgress(currentBookId, savedProgress).then(() => {
    if (force) refreshLibrary();
  });
}

function stopPlayback({ resetStatus = true, saveFirst = true, keepAmbience = false } = {}) {
  if (saveFirst && isPlayingActive) {
    persistProgress(true);
  }
  runId += 1;
  cancelPrebuildsExcept();
  clearStreamQueue();
  clearMetadataSeek();
  cancelBrowserSpeech();

  if (!keepAmbience && !isPreviewingAmbience) {
    stopAmbience();
  }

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
  highlightParagraph(savedProgress.lastParagraphId);

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
  }
  if (resetStatus) {
    setAudioStatus('Stopped. Position saved.');
  }
  updatePartButtons();
}

function closeBook() {
  isPreviewingAmbience = false;
  updatePreviewButtonUI();
  stopPlayback({ resetStatus: false, saveFirst: true, keepAmbience: false });
  clearPartCache();
  currentBookId = null;
  bookTitle = '';
  allParagraphs = [];
  allSentences = [];
  paragraphById = new Map();
  paragraphToPartIdx = new Map();
  parts = [];
  cachedPartIndices = new Set();
  savedProgress = {
    lastPartIdx: 0,
    lastTime: 0,
    lastParagraphId: null,
    isFinished: false,
  };
  renderedCount = 0;

  textListEl.innerHTML = '';
  partSelect.innerHTML = '';
  summaryEl.hidden = true;
  playerCardEl.hidden = true;
  resultsEl.hidden = true;
  loadMoreBtn.hidden = true;
  closeBookBtn.hidden = true;
  savedProgressNoteEl.hidden = true;
  showWarning('');
  pdfInput.value = '';
  setStatus('Ready. Add a PDF or open one from your library.');
  setAudioStatus('Tap Play now to start speaking right away while chunks convert ahead.');
  refreshLibrary();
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
      playBtn.addEventListener('click', () => startFromParagraph(item.id));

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

async function openBookRecord(book, { statusMessage = null, scrollToBook = false } = {}) {
  stopPlayback({ resetStatus: false, saveFirst: Boolean(currentBookId), keepAmbience: isPreviewingAmbience });
  clearPartCache();
  cancelPrebuildsExcept();
  showWarning('');

  currentBookId = book.id;
  bookTitle = book.title;
  allParagraphs = book.paragraphs;
  allSentences = book.sentences;
  paragraphById = new Map(allParagraphs.map((p) => [p.id, p]));
  parts = chunkParagraphs(allParagraphs);

  paragraphToPartIdx = new Map();
  for (const part of parts) {
    for (const p of part.paragraphs) {
      paragraphToPartIdx.set(p.id, part.index);
    }
  }

  const clampedPartIdx = Math.min(
    Math.max(0, book.lastPartIdx ?? 0),
    Math.max(0, parts.length - 1)
  );
  savedProgress = {
    lastPartIdx: clampedPartIdx,
    lastTime: clampedPartIdx === (book.lastPartIdx ?? 0) ? (book.lastTime ?? 0) : 0,
    lastParagraphId: book.lastParagraphId ?? null,
    isFinished: Boolean(book.isFinished),
  };

  fileNameEl.textContent = book.fileName;
  statPagesEl.textContent = String(book.pageCount);
  statWordsEl.textContent = book.wordCount.toLocaleString();
  statParagraphsEl.textContent = allParagraphs.length.toLocaleString();
  statPartsEl.textContent = String(parts.length);

  summaryEl.hidden = false;
  playerCardEl.hidden = false;
  resultsEl.hidden = false;
  closeBookBtn.hidden = false;

  currentPartIdx = clampedPartIdx;
  partSelect.value = String(clampedPartIdx);
  cachedPartIndices = await getCachedPartIndicesForBook(
    currentBookId,
    voiceSelect.value,
    ellipsisSelect.value
  );
  refreshPartSelectLabels();
  partSelect.value = String(clampedPartIdx);
  updatePartButtons();
  updateSavedProgressNote();

  renderListReset();
  highlightParagraph(savedProgress.lastParagraphId);

  await touchBookOpened(currentBookId);
  await refreshLibrary();

  setStatus(
    statusMessage ??
      `Opened "${book.title}" — ${allParagraphs.length.toLocaleString()} paragraphs.`
  );
  setAudioStatus(
    `Ready — tap ${streamBtn.textContent} for immediate playback, or Build Part WAV for locked-screen Android.`
  );

  if (scrollToBook) {
    summaryEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ---------- Instant Browser Voice Mode ----------

function startBrowserSpeechFromParagraph(paragraphId = null, { keepAmbience = false } = {}) {
  if (!('speechSynthesis' in window)) {
    setAudioStatus('Built-in browser speech is not available here — switch to Piper AI.', true);
    return;
  }
  if (allParagraphs.length === 0) return;

  unlockAmbience();
  stopPlayback({ resetStatus: false, saveFirst: false, keepAmbience });

  let startIdx = 0;
  if (paragraphId !== null) {
    const found = allParagraphs.findIndex((p) => p.id === paragraphId);
    if (found >= 0) startIdx = found;
  }

  runId += 1;
  const myRunId = runId;
  isPlayingActive = true;
  playMode = 'browser';
  currentBrowserParagraphIdx = startIdx;
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  if (soundsToggle.checked) {
    syncAmbienceToPlayback();
  }

  speakBrowserParagraph(startIdx, myRunId);
}

function speakBrowserParagraph(idx, myRunId) {
  if (!isPlayingActive || myRunId !== runId) return;
  if (idx >= allParagraphs.length) {
    const lastP = allParagraphs[allParagraphs.length - 1];
    persistProgress(true, {
      lastPartIdx: Math.max(0, parts.length - 1),
      lastTime: 0,
      lastParagraphId: lastP ? lastP.id : null,
      isFinished: true,
    });
    stopAmbience();
    setAudioStatus('Finished reading the full PDF.');
    isPlayingActive = false;
    stopBtn.disabled = true;
    return;
  }

  currentBrowserParagraphIdx = idx;
  const p = allParagraphs[idx];
  const partIdx = paragraphToPartIdx.get(p.id) ?? 0;
  currentPartIdx = partIdx;
  partSelect.value = String(partIdx);
  highlightParagraph(p.id);
  persistProgress(true, {
    lastPartIdx: partIdx,
    lastTime: 0,
    lastParagraphId: p.id,
    isFinished: false,
  });

  const utterance = new SpeechSynthesisUtterance(p.text);
  utterance.rate = getSpeedRate();
  const chosenVoice = browserVoices.find(
    (v) => v.voiceURI === browserVoiceSelect.value
  );
  if (chosenVoice) utterance.voice = chosenVoice;

  utterance.onend = () => {
    if (!isPlayingActive || myRunId !== runId) return;
    speakBrowserParagraph(idx + 1, myRunId);
  };
  utterance.onerror = (event) => {
    if (!isPlayingActive || myRunId !== runId) return;
    if (event.error === 'canceled' || event.error === 'interrupted') return;
    stopAmbience();
    setAudioStatus(`Browser speech error: ${event.error}`, true);
    isPlayingActive = false;
    stopBtn.disabled = true;
  };

  setAudioStatus(
    `Speaking (instant) ${formatParagraphLabel(p)} · ${getSpeedRate().toFixed(2)}x`
  );
  window.speechSynthesis.speak(utterance);
}

// ---------- Fast-Start Piper Streaming ----------

function playStreamBlob(url, myRunId) {
  return new Promise((resolve, reject) => {
    let cancelled = false;
    if (myRunId !== runId) {
      resolve(false);
      return;
    }

    const cleanup = () => {
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.removeEventListener('loadedmetadata', onMeta);
      if (activeStreamCancel === cancel) activeStreamCancel = null;
    };

    const onMeta = () => applySpeed();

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

    activeStreamCancel = cancel;
    isUnlockingSilent = false;
    isSwappingSrc = true;
    audio.addEventListener('loadedmetadata', onMeta);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    audio.src = url;
    revokeSilentUrl();
    applySpeed();

    audio.play().catch((err) => {
      if (cancelled || myRunId !== runId) return;
      isSwappingSrc = false;
      resumeBtn.hidden = false;
      const msg = err instanceof Error ? err.message : String(err);
      setAudioStatus(`Chunk ready — tap Resume audio (${msg}).`);
    });
  });
}

async function produceStreamAhead(plan, startIdx, myRunId, voiceId) {
  let lastPercent = -1;

  for (let i = startIdx; i < plan.length; i += 1) {
    while (streamClips.size >= STREAM_LOOKAHEAD && isPlayingActive && myRunId === runId) {
      await waitForStreamSpace();
    }
    if (!isPlayingActive || myRunId !== runId) return;

    if (i === startIdx) {
      setAudioStatus(`Preparing first chunk (${plan[i].label})...`);
    }

    try {
      const blob = await synthesizeText(voiceId, plan[i].text, (progress) => {
        if (myRunId !== runId) return;
        if (progress && progress.total > 0) {
          const pct = Math.round((progress.loaded * 100) / progress.total);
          if (pct !== lastPercent) {
            lastPercent = pct;
            setAudioStatus(`Downloading voice: ${pct}%`);
          }
        }
      });

      if (!isPlayingActive || myRunId !== runId) return;

      const clip = { url: URL.createObjectURL(blob), planItem: plan[i] };

      if (streamWaiters.has(i)) {
        const resolve = streamWaiters.get(i);
        streamWaiters.delete(i);
        resolve(clip);
      } else {
        streamClips.set(i, clip);
      }
    } catch (err) {
      if (!isPlayingActive || myRunId !== runId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAudioStatus(`Error generating chunk: ${msg}`, true);
      stopPlayback({ resetStatus: false, saveFirst: true });
      return;
    }
  }
}

async function consumeStream(plan, startIdx, myRunId) {
  for (let i = startIdx; i < plan.length; i += 1) {
    const clip = await takeStreamClip(i, myRunId);
    if (!clip || !isPlayingActive || myRunId !== runId) return;

    const prevUrl = currentStreamUrl;
    currentStreamUrl = clip.url;

    const pId = clip.planItem.paragraphId;
    const partIdx = paragraphToPartIdx.get(pId) ?? 0;
    currentPartIdx = partIdx;
    partSelect.value = String(partIdx);
    highlightParagraph(pId);
    updateMediaSession(clip.planItem.label, `Streaming · Part ${partIdx + 1}`);
    persistProgress(true, {
      lastPartIdx: partIdx,
      lastTime: 0,
      lastParagraphId: pId,
      isFinished: false,
    });

    const ahead = streamClips.size;
    setAudioStatus(
      `Streaming ${clip.planItem.label} · ${i + 1}/${plan.length} (${ahead} queued ahead)`
    );

    try {
      const finished = await playStreamBlob(clip.url, myRunId);
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      if (!finished || !isPlayingActive || myRunId !== runId) return;
    } catch (err) {
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      if (!isPlayingActive || myRunId !== runId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAudioStatus(`Playback error: ${msg}`, true);
      stopPlayback({ resetStatus: false, saveFirst: true });
      return;
    }
  }

  if (myRunId === runId) {
    const lastP = allParagraphs[allParagraphs.length - 1];
    persistProgress(true, {
      lastPartIdx: Math.max(0, parts.length - 1),
      lastTime: 0,
      lastParagraphId: lastP ? lastP.id : null,
      isFinished: true,
    });
    setAudioStatus('Finished streaming the full PDF.');
    stopPlayback({ resetStatus: false, saveFirst: false });
  }
}

function startPiperStream(startParagraphId = null, { fromUserTap = true, keepAmbience = false } = {}) {
  if (allParagraphs.length === 0) return;

  stopPlayback({ resetStatus: false, saveFirst: false, keepAmbience });

  const plan = buildSpeechPlan(allParagraphs, ellipsisSelect.value);
  if (plan.length === 0) return;

  let startIdx = 0;
  if (startParagraphId !== null) {
    const found = plan.findIndex((item) => item.paragraphId === startParagraphId);
    if (found >= 0) startIdx = found;
  }

  runId += 1;
  const myRunId = runId;
  isPlayingActive = true;
  playMode = 'stream';
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  if (fromUserTap) {
    unlockAudioOnTap();
  }

  produceStreamAhead(plan, startIdx, myRunId, voiceSelect.value);
  consumeStream(plan, startIdx, myRunId);
}

function startFromParagraph(paragraphId, { keepAmbience = false } = {}) {
  const preserveSound = keepAmbience || (soundsToggle.checked && (isPlayingActive || isPreviewingAmbience));
  if (activeEngine === 'browser') {
    startBrowserSpeechFromParagraph(paragraphId, { keepAmbience: preserveSound });
  } else {
    startPiperStream(paragraphId, { fromUserTap: true, keepAmbience: preserveSound });
  }
}

// ---------- Combined WAV Builders ----------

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
    blob: combined.blob,
    url: URL.createObjectURL(combined.blob),
    offsets: combined.offsets,
    duration: combined.duration,
  };
}

function getInMemoryPart(partIdx) {
  const entry = partCache.get(partIdx);
  if (!entry) return null;
  if (
    entry.bookId !== currentBookId ||
    entry.voiceId !== voiceSelect.value ||
    entry.ellipsisMode !== ellipsisSelect.value
  ) {
    clearPartCache();
    return null;
  }
  return entry;
}

async function resolveCachedPart(partIdx) {
  const mem = getInMemoryPart(partIdx);
  if (mem) return { entry: mem, source: 'memory' };

  if (!currentBookId) return null;
  const dbHit = await getCachedPartAudio(
    currentBookId,
    partIdx,
    voiceSelect.value,
    ellipsisSelect.value
  );
  if (!dbHit) return null;

  const entry = {
    bookId: currentBookId,
    url: URL.createObjectURL(dbHit.blob),
    offsets: dbHit.offsets,
    duration: dbHit.duration,
    voiceId: dbHit.voiceId,
    ellipsisMode: dbHit.ellipsisMode,
  };
  partCache.set(partIdx, entry);
  cachedPartIndices.add(partIdx);
  return { entry, source: 'disk' };
}

function getOrStartPartBuild(partIdx, onProgress) {
  const targetBookId = currentBookId;
  const voiceId = voiceSelect.value;
  const ellipsisMode = ellipsisSelect.value;
  const key = `${targetBookId}:${partIdx}`;

  const existing = inFlightPrebuilds.get(key);
  if (existing && !existing.cancelled) {
    if (
      existing.bookId === targetBookId &&
      existing.voiceId === voiceId &&
      existing.ellipsisMode === ellipsisMode
    ) {
      if (onProgress) existing.onProgress = onProgress;
      return existing.promise;
    }
    existing.cancelled = true;
    inFlightPrebuilds.delete(key);
  }

  const plan = buildSpeechPlan(parts[partIdx].paragraphs, ellipsisMode);
  const job = {
    bookId: targetBookId,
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
    .then(async (built) => {
      if (inFlightPrebuilds.get(key) === job) {
        inFlightPrebuilds.delete(key);
      }
      if (!built || job.cancelled || targetBookId !== currentBookId) {
        if (built) URL.revokeObjectURL(built.url);
        return null;
      }

      await saveCachedPart(targetBookId, partIdx, voiceId, ellipsisMode, {
        blob: built.blob,
        offsets: built.offsets,
        duration: built.duration,
      });

      const entry = {
        bookId: targetBookId,
        url: built.url,
        offsets: built.offsets,
        duration: built.duration,
        voiceId,
        ellipsisMode,
      };
      partCache.set(partIdx, entry);
      cachedPartIndices.add(partIdx);
      refreshPartSelectLabels();
      refreshLibrary();
      return entry;
    })
    .catch((err) => {
      if (inFlightPrebuilds.get(key) === job) {
        inFlightPrebuilds.delete(key);
      }
      throw err;
    });

  inFlightPrebuilds.set(key, job);
  return job.promise;
}

function prebuildNextPart(partIdx) {
  if (!autoNextToggle.checked || !currentBookId || partIdx >= parts.length) return;
  if (getInMemoryPart(partIdx) || cachedPartIndices.has(partIdx)) return;

  getOrStartPartBuild(partIdx, ({ step, total }) => {
    if (isPlayingActive && playMode === 'part' && currentPartIdx === partIdx - 1) {
      setAudioStatus(
        `Playing Part ${partIdx} WAV · pre-building Part ${partIdx + 1} (${step}/${total})...`
      );
    }
  })
    .then((entry) => {
      if (
        entry &&
        isPlayingActive &&
        playMode === 'part' &&
        currentPartIdx === partIdx - 1
      ) {
        setAudioStatus(`Playing Part ${partIdx} WAV · Part ${partIdx + 1} cached & ready.`);
      }
    })
    .catch(() => {});
}

function findOffsetAtTime(offsets, timeSec) {
  if (!offsets || offsets.length === 0) return null;
  let active = offsets[0];
  for (let i = offsets.length - 1; i >= 0; i -= 1) {
    if (timeSec >= offsets[i].time) {
      active = offsets[i];
      break;
    }
  }
  return active;
}

function startAudioPlayback(url, offsets, myRunId, statusText, startAtSec = 0) {
  clearMetadataSeek();
  isUnlockingSilent = false;
  isSwappingSrc = true;
  activeOffsets = offsets;
  resumeBtn.hidden = true;
  audio.src = url;
  revokeSilentUrl();
  applySpeed();

  const initialOffset = findOffsetAtTime(offsets, startAtSec);
  if (initialOffset) {
    highlightParagraph(initialOffset.paragraphId);
  }

  const shouldSeek = startAtSec >= 1;
  if (shouldSeek) {
    isSeekingResume = true;
    const applyResumeSeek = () => {
      if (myRunId !== runId) return;
      applySpeed();
      const maxTime =
        Number.isFinite(audio.duration) && audio.duration > 1
          ? audio.duration - 0.5
          : startAtSec;
      audio.currentTime = Math.max(0, Math.min(startAtSec, maxTime));
      isSeekingResume = false;
    };

    if (audio.readyState >= 1) {
      applyResumeSeek();
    } else {
      const onLoaded = () => {
        clearMetadataSeek();
        applyResumeSeek();
      };
      audio.addEventListener('loadedmetadata', onLoaded, { once: true });
      metadataSeekCleanup = () =>
        audio.removeEventListener('loadedmetadata', onLoaded);
    }
  }

  audio
    .play()
    .then(() => {
      if (myRunId !== runId) return;
      isSwappingSrc = false;
      applySpeed();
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

async function playPart(partIdx, { fromUserTap = true, startAtSec = 0, keepAmbience = false } = {}) {
  if (!currentBookId || partIdx < 0 || partIdx >= parts.length) return;

  if (fromUserTap) {
    unlockAndAttachNarration(audio);
  }

  stopPlayback({ resetStatus: false, saveFirst: false, keepAmbience });

  runId += 1;
  const myRunId = runId;
  isPlayingActive = true;
  playMode = 'part';
  currentPartIdx = partIdx;
  partSelect.value = String(partIdx);
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  cancelPrebuildsExcept([
    `${currentBookId}:${partIdx}`,
    `${currentBookId}:${partIdx + 1}`,
  ]);

  const part = parts[partIdx];
  let entry = getInMemoryPart(partIdx);
  let playedFromCache = Boolean(entry);

  if (fromUserTap && !entry) {
    unlockAudioOnTap();
  }

  if (!entry) {
    const dbResult = await resolveCachedPart(partIdx);
    if (myRunId !== runId) return;
    if (dbResult) {
      entry = dbResult.entry;
      playedFromCache = true;
      refreshPartSelectLabels();
    }
  }

  if (!entry) {
    setAudioStatus(`Building Part ${partIdx + 1} WAV (for lock-screen playback)...`);
    try {
      entry = await getOrStartPartBuild(partIdx, ({ step, total }) => {
        if (myRunId !== runId) return;
        setAudioStatus(
          `Building Part ${partIdx + 1} WAV: chunk ${step}/${total}...`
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
  updatePartButtons();

  updateMediaSession(
    `Part ${partIdx + 1} of ${parts.length}`,
    `p. ${part.startPage}–${part.endPage}`
  );

  const safeStart =
    startAtSec >= 1 && startAtSec < entry.duration - 1 ? startAtSec : 0;

  const statusLabel = safeStart > 0
    ? `Resuming Part ${partIdx + 1} WAV at ${formatTime(safeStart)}${playedFromCache ? ' (cached)' : ''}.`
    : `Playing Part ${partIdx + 1} WAV (${Math.round(entry.duration)}s${playedFromCache ? ', cached' : ''}).`;

  startAudioPlayback(entry.url, entry.offsets, myRunId, statusLabel, safeStart);

  persistProgress(true, {
    lastPartIdx: partIdx,
    lastTime: safeStart,
    lastParagraphId: findOffsetAtTime(entry.offsets, safeStart)?.paragraphId ?? null,
    isFinished: false,
  });

  prebuildNextPart(partIdx + 1);
}

async function playAllAsOneFile() {
  if (allParagraphs.length === 0) return;

  const totalChars = allParagraphs.reduce((sum, p) => sum + p.text.length, 0);
  if (totalChars > SINGLE_FILE_WARN_CHARS) {
    const ok = window.confirm(
      'This PDF is quite long (~30+ minutes of audio). Building it as one giant file takes a while. Use "Play now (fast start)" to hear audio right away, or continue anyway?'
    );
    if (!ok) return;
  }

  stopPlayback({ resetStatus: false, saveFirst: false, keepAmbience: isPreviewingAmbience });

  runId += 1;
  const myRunId = runId;
  clearPartCache();
  isPlayingActive = true;
  playMode = 'all';
  stopBtn.disabled = false;
  resumeBtn.hidden = true;

  unlockAudioOnTap();

  const plan = buildSpeechPlan(allParagraphs, ellipsisSelect.value);
  setAudioStatus(`Building full PDF (1 file): 0/${plan.length} chunks...`);

  try {
    const built = await synthesizePlanToWav(
      plan,
      voiceSelect.value,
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

// ---------- Library & Settings Handlers ----------

async function handleOpenBook(bookId) {
  if (bookId === currentBookId) {
    summaryEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const book = await getBookById(bookId);
  if (!book) {
    setStatus('Could not find that book in local storage.', true);
    await refreshLibrary();
    return;
  }
  await openBookRecord(book, { scrollToBook: true });
}

async function handleDeleteBook(book) {
  const ok = window.confirm(
    `Remove "${book.title}" and its cached audio from this browser? Your original PDF file is not affected.`
  );
  if (!ok) return;

  if (book.id === currentBookId) {
    closeBook();
  }
  await deleteBook(book.id);
  setStatus(`Removed "${book.title}" from your library.`);
  await refreshLibrary();
}

async function handleClearCache() {
  const ok = window.confirm(
    'Delete all cached Part WAV files to free space? Your saved books, progress, and custom ambient sound will be kept.'
  );
  if (!ok) return;

  stopPlayback({ resetStatus: false, saveFirst: true });
  clearPartCache();
  await clearAllAudioCache();
  cachedPartIndices = new Set();
  refreshPartSelectLabels();
  await refreshLibrary();
  setAudioStatus('Audio cache cleared.');
}

async function handleFileSelect(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  stopPlayback({ resetStatus: false, saveFirst: Boolean(currentBookId), keepAmbience: isPreviewingAmbience });
  showWarning('');
  setStatus(`Reading "${file.name}"...`);

  try {
    const result = await extractSentencesFromPdf(file, ({ page, totalPages }) => {
      setStatus(`Reading page ${page} of ${totalPages}...`);
    });

    if (result.likelyScanned) {
      showWarning(
        'Very little text was found. This PDF may be scanned images rather than selectable text (OCR is not included in Version 1). It was not saved to your library.'
      );
      setStatus('Finished — almost no readable text found.');
      return;
    }

    const existing = await findExistingBook(
      result.fileName,
      result.wordCount,
      result.pageCount
    );

    if (existing) {
      await openBookRecord(existing, {
        statusMessage: `Already in your library — reopened "${existing.title}" with your saved spot.`,
        scrollToBook: true,
      });
      return;
    }

    const generatedParts = chunkParagraphs(result.paragraphs);
    const saved = await saveBook(result, generatedParts.length);
    await openBookRecord(saved, {
      statusMessage: `Saved "${saved.title}" to your library (${result.paragraphs.length.toLocaleString()} paragraphs).`,
      scrollToBook: true,
    });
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
    voiceNoteEl.textContent = `Loaded ${voices.length} English voices. Tip: "low" voices build fastest; picking a new voice downloads it once.`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    voiceNoteEl.textContent = `Could not load voice list: ${msg}`;
  } finally {
    loadVoicesBtn.disabled = false;
    loadVoicesBtn.textContent = 'More voices';
  }
}

async function switchEngine(nextEngine) {
  if (activeEngine === nextEngine) return;
  const wasPlaying = isPlayingActive;
  const currentParagraphId = lastHighlightedId ?? savedProgress.lastParagraphId;

  activeEngine = nextEngine;
  await saveSettings({ engine: nextEngine });
  updateEngineUI();

  if (wasPlaying && allParagraphs.length > 0) {
    startFromParagraph(currentParagraphId, { keepAmbience: soundsToggle.checked });
  } else {
    stopPlayback({ resetStatus: false, saveFirst: false, keepAmbience: isPreviewingAmbience });
    setAudioStatus(
      nextEngine === 'browser'
        ? 'Switched to Browser (instant) — tap Play for 0-second start.'
        : 'Switched to Piper AI — tap Play now to stream chunk 1 right away.'
    );
  }
}

async function initApp() {
  const [settings, savedCustom] = await Promise.all([
    getSettings(),
    getCustomSoundFile(),
  ]);

  if (
    settings.voiceId &&
    !Array.from(voiceSelect.options).some((opt) => opt.value === settings.voiceId)
  ) {
    const opt = document.createElement('option');
    opt.value = settings.voiceId;
    opt.textContent = `${settings.voiceId} (saved)`;
    voiceSelect.appendChild(opt);
  }
  voiceSelect.value = settings.voiceId || DEFAULT_VOICE_ID;
  savedBrowserVoiceUri = settings.browserVoiceUri || '';
  activeEngine = settings.engine === 'browser' ? 'browser' : 'piper';
  ellipsisSelect.value = settings.ellipsisMode || 'comma';
  speedRange.value = String(settings.speed ?? 0.95);
  autoNextToggle.checked = Boolean(settings.autoNext);

  // Hydrate Step 5 ambience settings
  soundsToggle.checked = Boolean(settings.soundsOn);
  const vol = typeof settings.soundVolume === 'number' ? settings.soundVolume : 0.35;
  soundVolumeRange.value = String(vol);
  soundVolumeValueEl.textContent = `${Math.round(vol * 100)}%`;
  soundTypeSelect.value = settings.soundType || 'rain';
  setAmbientVolume(vol);
  if (savedCustom?.blob) {
    setCustomSoundBlob(savedCustom.blob);
    updateCustomSoundUI(savedCustom);
  } else {
    updateCustomSoundUI(null);
  }
  setAmbientType(soundTypeSelect.value);

  refreshBrowserVoices();
  if ('speechSynthesis' in window) {
    window.speechSynthesis.addEventListener('voiceschanged', refreshBrowserVoices);
  }

  applySpeed();
  updateEngineUI();
  updatePreviewButtonUI();
  await refreshLibrary();
}

// Audio element events
audio.addEventListener('timeupdate', () => {
  if (isUnlockingSilent || !isPlayingActive || playMode === 'stream' || activeOffsets.length === 0) {
    return;
  }
  const active = findOffsetAtTime(activeOffsets, audio.currentTime);
  if (active) {
    highlightParagraph(active.paragraphId);
  }
  persistProgress(false);
});

audio.addEventListener('playing', () => {
  if (isUnlockingSilent) return;
  isSwappingSrc = false;
  if (!isPlayingActive) return;
  resumeBtn.hidden = true;
  applySpeed();
  if (soundsToggle.checked) {
    syncAmbienceToPlayback();
  }
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
  }
});

audio.addEventListener('pause', () => {
  if (isUnlockingSilent || !isPlayingActive || audio.ended || isSwappingSrc) return;
  resumeBtn.hidden = false;
  persistProgress(true);
  if (!isPreviewingAmbience) {
    pauseAmbience();
  }
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'paused';
  }
});

audio.addEventListener('ended', () => {
  if (isUnlockingSilent || !isPlayingActive || isSwappingSrc || playMode === 'stream') {
    return;
  }

  if (
    playMode === 'part' &&
    autoNextToggle.checked &&
    currentPartIdx + 1 < parts.length
  ) {
    playPart(currentPartIdx + 1, {
      fromUserTap: false,
      startAtSec: 0,
      keepAmbience: soundsToggle.checked,
    });
    return;
  }

  if (playMode === 'part' || playMode === 'all') {
    const lastPart = Math.max(0, parts.length - 1);
    const lastP = allParagraphs[allParagraphs.length - 1];
    persistProgress(true, {
      lastPartIdx: playMode === 'all' ? lastPart : currentPartIdx,
      lastTime: 0,
      lastParagraphId: lastP ? lastP.id : null,
      isFinished: playMode === 'all' || currentPartIdx >= lastPart,
    });
  }

  if (!isPreviewingAmbience) {
    stopAmbience();
  }

  if (playMode === 'part') {
    setAudioStatus(`Finished Part ${currentPartIdx + 1} WAV.`);
  } else if (playMode === 'all') {
    setAudioStatus('Finished reading the full PDF.');
  }
  isPlayingActive = false;
  stopBtn.disabled = true;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && isPlayingActive) {
    persistProgress(true);
  }
});

window.addEventListener('pagehide', () => {
  if (isPlayingActive) {
    persistProgress(true);
  }
});

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => {
    unlockAmbience();
    audio.play().catch(() => {});
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    audio.pause();
  });
  navigator.mediaSession.setActionHandler('previoustrack', () => {
    if (parts.length > 0 && currentPartIdx > 0) {
      const target = currentPartIdx - 1;
      if (playMode === 'stream' || playMode === 'browser') {
        startFromParagraph(parts[target].paragraphs[0].id, {
          keepAmbience: soundsToggle.checked,
        });
      } else {
        playPart(target, {
          fromUserTap: false,
          startAtSec: 0,
          keepAmbience: soundsToggle.checked,
        });
      }
    }
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => {
    if (parts.length > 0 && currentPartIdx + 1 < parts.length) {
      const target = currentPartIdx + 1;
      if (playMode === 'stream' || playMode === 'browser') {
        startFromParagraph(parts[target].paragraphs[0].id, {
          keepAmbience: soundsToggle.checked,
        });
      } else {
        playPart(target, {
          fromUserTap: false,
          startAtSec: 0,
          keepAmbience: soundsToggle.checked,
        });
      }
    }
  });
}

// UI listeners
pdfInput.addEventListener('change', handleFileSelect);
closeBookBtn.addEventListener('click', closeBook);
clearCacheBtn.addEventListener('click', handleClearCache);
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
  updatePartButtons();
});

prevPartBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  const target = Math.max(0, (Number(partSelect.value) || 0) - 1);
  partSelect.value = String(target);
  updatePartButtons();
  startFromParagraph(parts[target].paragraphs[0].id);
});

nextPartBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  const target = Math.min(parts.length - 1, (Number(partSelect.value) || 0) + 1);
  partSelect.value = String(target);
  updatePartButtons();
  startFromParagraph(parts[target].paragraphs[0].id);
});

streamBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  const idx = Number(partSelect.value) || 0;
  const startP =
    !savedProgress.isFinished &&
    idx === savedProgress.lastPartIdx &&
    savedProgress.lastParagraphId !== null
      ? savedProgress.lastParagraphId
      : parts[idx].paragraphs[0].id;
  startFromParagraph(startP);
});

playPartBtn.addEventListener('click', () => {
  if (parts.length === 0) return;
  const idx = Number(partSelect.value) || 0;
  const resumeSec =
    !savedProgress.isFinished &&
    idx === savedProgress.lastPartIdx &&
    savedProgress.lastTime >= 2
      ? savedProgress.lastTime
      : 0;
  playPart(idx, {
    fromUserTap: true,
    startAtSec: resumeSec,
    keepAmbience: soundsToggle.checked && (isPlayingActive || isPreviewingAmbience),
  });
});

playAllBtn.addEventListener('click', playAllAsOneFile);

stopBtn.addEventListener('click', () => stopPlayback());

resumeBtn.addEventListener('click', () => {
  unlockAndAttachNarration(audio);
  isSwappingSrc = false;
  audio.play().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    setAudioStatus(`Resume failed: ${msg}`, true);
  });
});

function handleSpeedChange(rate) {
  speedRange.value = String(rate);
  applySpeed();
  scheduleSaveSpeed(rate);
  if (isPlayingActive && playMode === 'browser') {
    runId += 1;
    const myRunId = runId;
    cancelBrowserSpeech();
    speakBrowserParagraph(currentBrowserParagraphIdx, myRunId);
  }
}

speedRange.addEventListener('input', () => handleSpeedChange(getSpeedRate()));

for (const pill of speedPills) {
  pill.addEventListener('click', () => {
    handleSpeedChange(Number(pill.dataset.speed) || 1);
  });
}

enginePiperBtn.addEventListener('click', () => switchEngine('piper'));
engineBrowserBtn.addEventListener('click', () => switchEngine('browser'));

autoNextToggle.addEventListener('change', () => {
  saveSettings({ autoNext: autoNextToggle.checked });
});

voiceSelect.addEventListener('change', async () => {
  const wasPlaying = isPlayingActive && activeEngine === 'piper';
  const currentParagraphId = lastHighlightedId ?? savedProgress.lastParagraphId;

  clearPartCache();
  cancelPrebuildsExcept();
  await saveSettings({ voiceId: voiceSelect.value });
  await refreshCachedPartIndicators();

  if (wasPlaying && allParagraphs.length > 0) {
    setAudioStatus('Switching Piper speaker on current paragraph...');
    startPiperStream(currentParagraphId, {
      fromUserTap: true,
      keepAmbience: soundsToggle.checked,
    });
  } else {
    setAudioStatus('Piper speaker updated — tap Play now to stream.');
  }
});

browserVoiceSelect.addEventListener('change', async () => {
  savedBrowserVoiceUri = browserVoiceSelect.value;
  await saveSettings({ browserVoiceUri: savedBrowserVoiceUri });

  if (isPlayingActive && playMode === 'browser') {
    runId += 1;
    const myRunId = runId;
    cancelBrowserSpeech();
    speakBrowserParagraph(currentBrowserParagraphIdx, myRunId);
  }
});

ellipsisSelect.addEventListener('change', async () => {
  clearPartCache();
  cancelPrebuildsExcept();
  await saveSettings({ ellipsisMode: ellipsisSelect.value });
  await refreshCachedPartIndicators();
  if (isPlayingActive && playMode === 'stream') {
    startPiperStream(lastHighlightedId ?? savedProgress.lastParagraphId, {
      fromUserTap: true,
      keepAmbience: soundsToggle.checked,
    });
  } else {
    setAudioStatus('Ellipsis pacing updated.');
  }
});

loadVoicesBtn.addEventListener('click', handleLoadVoices);

// Step 5: Background Ambience UI listeners
soundsToggle.addEventListener('change', async () => {
  unlockAmbience();
  const enabled = soundsToggle.checked;
  await saveSettings({ soundsOn: enabled });

  if (enabled) {
    const narrationRunning = isPlayingActive && (!audio.paused || playMode === 'browser');
    if (narrationRunning) {
      const res = await startAmbience();
      if (!res.ok && res.reason) setSoundNote(res.reason);
      else setSoundNote('Background ambience active — mixed with narration.');
    } else {
      setSoundNote('Ambience enabled — starts automatically with playback (or tap Preview).');
    }
  } else {
    isPreviewingAmbience = false;
    updatePreviewButtonUI();
    pauseAmbience();
    setSoundNote('Background ambience off.');
  }
});

soundTypeSelect.addEventListener('change', async () => {
  unlockAmbience();
  const nextType = soundTypeSelect.value;
  await saveSettings({ soundType: nextType });
  updateCustomSoundUI();
  setAmbientType(nextType);

  if (nextType === 'custom' && !hasCustomSoundLoaded()) {
    setSoundNote('Pick a local CC0 audio file (MP3, WAV, or OGG, up to 15 MB).');
  } else {
    setSoundNote('Built-in sounds are generated locally (0 MB, offline-ready). For custom loops, filter Freesound by CC0 (zero).');
  }
});

soundVolumeRange.addEventListener('input', () => {
  const vol = Number(soundVolumeRange.value) || 0;
  soundVolumeValueEl.textContent = `${Math.round(vol * 100)}%`;
  setAmbientVolume(vol);

  clearTimeout(soundVolumeSaveTimer);
  soundVolumeSaveTimer = setTimeout(() => {
    saveSettings({ soundVolume: vol });
  }, 150);
});

soundPreviewBtn.addEventListener('click', async () => {
  unlockAmbience();
  if (isPreviewingAmbience) {
    isPreviewingAmbience = false;
    updatePreviewButtonUI();
    pauseAmbience();
    setSoundNote('Preview stopped.');
    return;
  }

  const res = await startAmbience();
  if (!res.ok) {
    if (res.reason) setSoundNote(res.reason);
    return;
  }
  isPreviewingAmbience = true;
  updatePreviewButtonUI();
  setSoundNote('Previewing ambience — adjust volume or switch sounds live.');
});

customSoundInput.addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  customSoundInput.value = '';
  if (!file) return;

  if (file.size > MAX_CUSTOM_SOUND_BYTES) {
    setSoundNote(`File is ${formatBytes(file.size)} — please pick a shorter loop under 15 MB.`);
    return;
  }

  try {
    const savedMeta = await saveCustomSoundFile(file);
    setCustomSoundBlob(file);
    updateCustomSoundUI(savedMeta);
    soundTypeSelect.value = 'custom';
    await saveSettings({ soundType: 'custom' });
    setAmbientType('custom');
    setSoundNote(`Saved "${savedMeta.name}" locally in this browser.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setSoundNote(`Could not save sound file: ${msg}`);
  }
});

customSoundClearBtn.addEventListener('click', async () => {
  await clearCustomSoundFile();
  setCustomSoundBlob(null);
  updateCustomSoundUI(null);
  if (soundTypeSelect.value === 'custom') {
    soundTypeSelect.value = 'rain';
    await saveSettings({ soundType: 'rain' });
    setAmbientType('rain');
  }
  setSoundNote('Custom sound removed — switched back to Soft rain.');
});

initApp();