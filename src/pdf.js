import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// Bundle the PDF.js worker locally with Vite so it works on localhost and GitHub Pages
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const LIGATURES = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
};

function cleanCharacters(text) {
  return text
    .replace(/\u00AD/g, '') // Hidden soft hyphens
    .replace(/\u00A0/g, ' ') // Non-breaking spaces
    .replace(/[\uFB00-\uFB04]/g, (ch) => LIGATURES[ch] ?? ch)
    .replace(/[ \t]+/g, ' ');
}

// Turns PDF.js positioned text items into an array of lines (null = paragraph break)
function itemsToLines(items) {
  const lines = [];
  let currentLine = '';
  let lastY = null;
  let lastHeight = 12;

  const flushLine = () => {
    const cleaned = currentLine.trim();
    if (cleaned) lines.push(cleaned);
    currentLine = '';
  };

  for (const item of items) {
    if (!('str' in item)) continue;

    const rawText = cleanCharacters(item.str);
    const hasVisibleText = rawText.trim().length > 0;
    const y = Array.isArray(item.transform) ? item.transform[5] : null;
    const height =
      typeof item.height === 'number' && item.height > 0 ? item.height : lastHeight;

    if (hasVisibleText && lastY !== null && y !== null) {
      const verticalGap = Math.abs(y - lastY);

      if (verticalGap > Math.max(12, lastHeight * 1.5)) {
        flushLine();
        if (lines.length > 0 && lines[lines.length - 1] !== null) {
          lines.push(null);
        }
      } else if (verticalGap > 5 && currentLine.trim()) {
        flushLine();
      }
    }

    if (rawText) {
      if (
        currentLine &&
        !currentLine.endsWith(' ') &&
        !currentLine.endsWith('-') &&
        !rawText.startsWith(' ') &&
        !/^[,.;:!?)}\]]/.test(rawText)
      ) {
        currentLine += ' ';
      }
      currentLine += rawText;
    }

    if (hasVisibleText && y !== null) {
      lastY = y;
      lastHeight = height;
    }

    if (item.hasEOL) {
      flushLine();
    }
  }

  flushLine();
  return lines;
}

// Rejoins wrapped lines into clean paragraphs while preserving compound hyphens
function linesToParagraphs(lines) {
  const paragraphs = [];
  let current = '';

  const flushParagraph = () => {
    const cleaned = current.replace(/\s+/g, ' ').trim();
    if (cleaned) paragraphs.push(cleaned);
    current = '';
  };

  for (const line of lines) {
    if (line === null) {
      flushParagraph();
      continue;
    }

    if (!current) {
      current = line;
    } else if (/[a-zA-Z]+-[a-zA-Z]+-$/.test(current) && /^[a-z]/.test(line)) {
      // Keep hyphen in compound words broken across lines: "black-and-" + "white"
      current += line;
    } else if (/[a-zA-Z]-$/.test(current) && /^[a-z]/.test(line)) {
      // Rejoin normal wrapped words: "sen-" + "tence" -> "sentence"
      current = current.slice(0, -1) + line;
    } else {
      current += ` ${line}`;
    }
  }

  flushParagraph();
  return paragraphs;
}

const sentenceSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('en', { granularity: 'sentence' })
    : null;

function splitParagraphIntoSentences(paragraph) {
  if (sentenceSegmenter) {
    const results = [];
    for (const part of sentenceSegmenter.segment(paragraph)) {
      const text = part.segment.trim();
      if (text) results.push(text);
    }
    return results;
  }

  const matches = paragraph.match(/[^.!?]+[.!?]+["”’)\]]*|[^.!?]+$/g) ?? [paragraph];
  return matches.map((s) => s.trim()).filter(Boolean);
}

function looksLikeHeading(text, sentences) {
  if (sentences.length !== 1) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 80) return false;
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  if (words > 10) return false;
  if (/^["'“‘]/.test(trimmed)) return false;
  if (/^summary\s*:/i.test(trimmed)) return false;
  if (/[.!?…"'”’\-—:;,]$/.test(trimmed)) return false;
  return true;
}

export async function extractSentencesFromPdf(file, onProgress) {
  const arrayBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  let pdf = null;

  const paragraphs = [];
  const sentences = [];
  let wordCount = 0;

  try {
    pdf = await loadingTask.promise;

    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
      if (onProgress) {
        onProgress({ page: pageNum, totalPages: pdf.numPages });
      }

      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();
      const lines = itemsToLines(textContent.items);
      const rawParagraphs = linesToParagraphs(lines);

      for (const paragraphText of rawParagraphs) {
        const pageSentences = splitParagraphIntoSentences(paragraphText);
        if (pageSentences.length === 0) continue;

        const paragraphId = paragraphs.length + 1;
        const isHeading = looksLikeHeading(paragraphText, pageSentences);
        const sentenceStart = sentences.length + 1;

        for (const text of pageSentences) {
          sentences.push({
            index: sentences.length + 1,
            page: pageNum,
            paragraphId,
            isHeading,
            text,
          });
          wordCount += text.split(/\s+/).filter(Boolean).length;
        }

        const sentenceEnd = sentences.length;

        paragraphs.push({
          id: paragraphId,
          page: pageNum,
          isHeading,
          text: paragraphText,
          sentences: pageSentences,
          sentenceStart,
          sentenceEnd,
        });
      }

      page.cleanup();
    }

    return {
      fileName: file.name,
      pageCount: pdf.numPages,
      wordCount,
      paragraphs,
      sentences,
      likelyScanned: pdf.numPages > 0 && wordCount < 10,
    };
  } finally {
    try {
      if (typeof loadingTask?.destroy === 'function') {
        await loadingTask.destroy();
      } else if (typeof pdf?.destroy === 'function') {
        await pdf.destroy();
      }
    } catch {
      // Ignore cleanup errors so extracted text still displays
    }
  }
}