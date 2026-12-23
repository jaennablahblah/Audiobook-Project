import Dexie from 'dexie';
import { DEFAULT_VOICE_ID } from './audio.js';

export const MAX_CACHED_PARTS = 12; // Sliding window (~60 MB typical across Parts)

export const DEFAULT_SETTINGS = {
  voiceId: DEFAULT_VOICE_ID,
  engine: 'piper', // 'piper' | 'browser'
  browserVoiceUri: '',
  ellipsisMode: 'comma',
  speed: 0.95,
  autoNext: true,
  soundsOn: false,
  soundVolume: 0.35,
  soundType: 'rain', // 'rain' | 'fireplace' | 'brown' | 'pink' | 'wind' | 'custom'
};

const db = new Dexie('AudiobookWebAppDB');

db.version(1).stores({
  books: '++id, fileName, lastOpenedAt',
  audioCache: '++id, &[bookId+partIdx+voiceId+ellipsisMode], bookId, lastUsedAt',
  settings: 'key',
});

// ---------- Settings ----------

export async function getSettings() {
  try {
    const rows = await db.settings.toArray();
    const merged = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      if (row.key in DEFAULT_SETTINGS) {
        merged[row.key] = row.value;
      }
    }
    return merged;
  } catch (err) {
    console.warn('Could not load settings:', err);
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(partial) {
  try {
    const entries = Object.entries(partial).map(([key, value]) => ({
      key,
      value,
    }));
    await db.settings.bulkPut(entries);
  } catch (err) {
    console.warn('Could not save settings:', err);
  }
}

// ---------- Books ----------

export async function listBooks() {
  const books = await db.books.orderBy('lastOpenedAt').reverse().toArray();
  return books.map((b) => ({
    id: b.id,
    title: b.title,
    fileName: b.fileName,
    pageCount: b.pageCount,
    wordCount: b.wordCount,
    partCount: b.partCount,
    lastPartIdx: b.lastPartIdx ?? 0,
    lastTime: b.lastTime ?? 0,
    lastParagraphId: b.lastParagraphId ?? null,
    isFinished: Boolean(b.isFinished),
    lastOpenedAt: b.lastOpenedAt,
  }));
}

export async function getBookById(bookId) {
  return db.books.get(bookId);
}

export async function findExistingBook(fileName, wordCount, pageCount) {
  const matches = await db.books.where('fileName').equals(fileName).toArray();
  return (
    matches.find(
      (b) => b.wordCount === wordCount && b.pageCount === pageCount
    ) ?? null
  );
}

export async function saveBook(extracted, partCount) {
  const now = Date.now();
  const record = {
    title: extracted.fileName.replace(/\.pdf$/i, ''),
    fileName: extracted.fileName,
    pageCount: extracted.pageCount,
    wordCount: extracted.wordCount,
    partCount,
    paragraphs: extracted.paragraphs,
    sentences: extracted.sentences,
    lastPartIdx: 0,
    lastTime: 0,
    lastParagraphId: null,
    isFinished: false,
    createdAt: now,
    lastOpenedAt: now,
  };
  const id = await db.books.add(record);
  return { ...record, id };
}

export async function touchBookOpened(bookId) {
  try {
    await db.books.update(bookId, { lastOpenedAt: Date.now() });
  } catch (err) {
    console.warn('Could not update lastOpenedAt:', err);
  }
}

export async function updateBookProgress(bookId, progress) {
  try {
    await db.books.update(bookId, {
      ...progress,
      lastOpenedAt: Date.now(),
    });
  } catch (err) {
    console.warn('Could not save book progress:', err);
  }
}

export async function deleteBook(bookId) {
  await db.transaction('rw', db.books, db.audioCache, async () => {
    await db.audioCache.where('bookId').equals(bookId).delete();
    await db.books.delete(bookId);
  });
}

// ---------- Audio Cache (sliding window) ----------

async function pruneAudioCache(maxEntries = MAX_CACHED_PARTS) {
  const count = await db.audioCache.count();
  if (count <= maxEntries) return;

  const excess = count - maxEntries;
  const oldest = await db.audioCache
    .orderBy('lastUsedAt')
    .limit(excess)
    .toArray();
  const idsToDelete = oldest.map((row) => row.id);
  if (idsToDelete.length > 0) {
    await db.audioCache.bulkDelete(idsToDelete);
  }
}

export async function getCachedPartAudio(bookId, partIdx, voiceId, ellipsisMode) {
  try {
    const row = await db.audioCache
      .where('[bookId+partIdx+voiceId+ellipsisMode]')
      .equals([bookId, partIdx, voiceId, ellipsisMode])
      .first();

    if (!row) return null;

    await db.audioCache.update(row.id, { lastUsedAt: Date.now() });
    return {
      blob: row.blob,
      offsets: row.offsets,
      duration: row.duration,
      voiceId: row.voiceId,
      ellipsisMode: row.ellipsisMode,
    };
  } catch (err) {
    console.warn('Could not read cached Part audio:', err);
    return null;
  }
}

export async function saveCachedPart(
  bookId,
  partIdx,
  voiceId,
  ellipsisMode,
  data
) {
  try {
    const existing = await db.audioCache
      .where('[bookId+partIdx+voiceId+ellipsisMode]')
      .equals([bookId, partIdx, voiceId, ellipsisMode])
      .first();

    const payload = {
      bookId,
      partIdx,
      voiceId,
      ellipsisMode,
      blob: data.blob,
      offsets: data.offsets,
      duration: data.duration,
      byteSize: data.blob.size,
      lastUsedAt: Date.now(),
    };

    if (existing) {
      await db.audioCache.update(existing.id, payload);
    } else {
      await db.audioCache.add(payload);
    }

    await pruneAudioCache(MAX_CACHED_PARTS);
  } catch (err) {
    // Non-fatal: playback still works from memory if quota is full
    console.warn('Could not cache Part audio:', err);
  }
}

export async function getCachedPartIndicesForBook(
  bookId,
  voiceId,
  ellipsisMode
) {
  try {
    const rows = await db.audioCache.where('bookId').equals(bookId).toArray();
    const indices = new Set();
    for (const row of rows) {
      if (row.voiceId === voiceId && row.ellipsisMode === ellipsisMode) {
        indices.add(row.partIdx);
      }
    }
    return indices;
  } catch {
    return new Set();
  }
}

export async function clearAllAudioCache() {
  await db.audioCache.clear();
}

export async function getCacheStats() {
  try {
    const rows = await db.audioCache.toArray();
    const cachedParts = rows.length;
    const cachedBytes = rows.reduce(
      (sum, row) => sum + (row.byteSize || row.blob?.size || 0),
      0
    );

    let browserUsageBytes = null;
    try {
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        if (typeof estimate.usage === 'number') {
          browserUsageBytes = estimate.usage;
        }
      }
    } catch {
      // Optional API
    }

    return { cachedParts, cachedBytes, browserUsageBytes };
  } catch {
    return { cachedParts: 0, cachedBytes: 0, browserUsageBytes: null };
  }
}

// ---------- Custom Ambient Sound File (stored in settings table) ----------

const CUSTOM_SOUND_KEY = 'customSoundFile';

export async function saveCustomSoundFile(file) {
  const payload = {
    name: file.name,
    type: file.type || 'audio/mpeg',
    blob: file,
    size: file.size,
  };
  await db.settings.put({ key: CUSTOM_SOUND_KEY, value: payload });
  return { name: payload.name, type: payload.type, size: payload.size };
}

export async function getCustomSoundFile() {
  try {
    const row = await db.settings.get(CUSTOM_SOUND_KEY);
    return row?.value ?? null;
  } catch (err) {
    console.warn('Could not load custom sound file:', err);
    return null;
  }
}

export async function clearCustomSoundFile() {
  try {
    await db.settings.delete(CUSTOM_SOUND_KEY);
  } catch (err) {
    console.warn('Could not remove custom sound file:', err);
  }
}