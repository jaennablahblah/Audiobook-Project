export const CHUNK_TARGET_CHARS = 1600; // ~250-300 words (~1.5-2 min per Part)
export const MAX_PARAGRAPH_CHARS = 450; // Split extra-long paragraphs at sentence breaks

export const GAPS = {
  withinParagraph: 0.2,
  ellipsisPause: 0.36,
  betweenParagraphs: 0.6,
  afterHeading: 1.05,
};

// Light cleanup applied ONLY to the text sent to Piper (display text stays untouched)
export function toSpeechText(text) {
  return text
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u2026/g, '...')
    .replace(/([A-Za-z0-9])-(?=["']?\s*$)/g, '$1 — ')
    .replace(/(^|["'\s])-(?=[A-Za-z])/g, '$1— ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatParagraphLabel(paragraph) {
  if (paragraph.sentenceStart === paragraph.sentenceEnd) {
    return `#${paragraph.sentenceStart}`;
  }
  return `#${paragraph.sentenceStart}–#${paragraph.sentenceEnd}`;
}

// Groups consecutive paragraphs into continuous ~2-minute Parts for background playback
export function chunkParagraphs(paragraphs, targetChars = CHUNK_TARGET_CHARS) {
  const parts = [];
  let bucket = [];
  let charCount = 0;
  let wordCount = 0;

  const flush = () => {
    if (bucket.length === 0) return;
    const first = bucket[0];
    const last = bucket[bucket.length - 1];
    const index = parts.length;
    const pageLabel =
      first.page === last.page ? `p. ${first.page}` : `p. ${first.page}–${last.page}`;

    parts.push({
      index,
      label: `Part ${index + 1} (${pageLabel}, ${formatParagraphLabel(first).split('–')[0]}–#${last.sentenceEnd})`,
      startPage: first.page,
      endPage: last.page,
      paragraphs: bucket,
      charCount,
      wordCount,
    });

    bucket = [];
    charCount = 0;
    wordCount = 0;
  };

  for (const p of paragraphs) {
    const pLen = p.text.length;
    const pWords = p.text.split(/\s+/).filter(Boolean).length;

    if (bucket.length > 0 && charCount + pLen > targetChars) {
      flush();
    }

    bucket.push(p);
    charCount += pLen;
    wordCount += pWords;
  }

  flush();
  return parts;
}

function splitOversizedParagraph(paragraph) {
  if (paragraph.text.length <= MAX_PARAGRAPH_CHARS) {
    return [paragraph.text];
  }

  const pieces = [];
  let current = '';

  for (const sentence of paragraph.sentences) {
    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= MAX_PARAGRAPH_CHARS) {
      current += ` ${sentence}`;
    } else {
      pieces.push(current);
      current = sentence;
    }
  }

  if (current) pieces.push(current);
  return pieces;
}

function expandEllipsis(text, ellipsisMode) {
  if (ellipsisMode === 'raw') {
    return [{ text, pauseAfter: null }];
  }

  if (ellipsisMode === 'comma') {
    const replaced = text.replace(/\.\.\.\s+(?=[A-Za-z"'“‘])/g, ', ');
    return [{ text: replaced, pauseAfter: null }];
  }

  // 'split-pause': split mid-sentence ellipses and insert a deliberate silent gap.
  // Ending the leading chunk with a comma avoids a falling full-stop pitch.
  const segments = text.split(/\.\.\.\s+(?=[A-Za-z"'“‘])/);
  if (segments.length === 1) {
    return [{ text, pauseAfter: null }];
  }

  return segments
    .map((segment, i) => {
      const trimmed = segment.trim();
      if (!trimmed) return null;
      const isLast = i === segments.length - 1;
      const adjusted =
        !isLast && !/[,;:!?—-]$/.test(trimmed) ? `${trimmed},` : trimmed;
      return {
        text: adjusted,
        pauseAfter: isLast ? null : GAPS.ellipsisPause,
      };
    })
    .filter(Boolean);
}

// Turns a list of paragraphs into ordered synthesis segments with natural pause gaps
export function buildSpeechPlan(paragraphs, ellipsisMode = 'comma') {
  const plan = [];

  for (const paragraph of paragraphs) {
    const pieces = splitOversizedParagraph(paragraph);

    for (let pieceIdx = 0; pieceIdx < pieces.length; pieceIdx += 1) {
      const speechPiece = toSpeechText(pieces[pieceIdx]);
      if (!speechPiece) continue;

      const subSegments = expandEllipsis(speechPiece, ellipsisMode);
      const isLastPiece = pieceIdx === pieces.length - 1;

      for (let subIdx = 0; subIdx < subSegments.length; subIdx += 1) {
        const sub = subSegments[subIdx];
        const isLastSub = subIdx === subSegments.length - 1;

        let gapAfterSec = GAPS.withinParagraph;
        if (!isLastSub && sub.pauseAfter !== null) {
          gapAfterSec = sub.pauseAfter;
        } else if (isLastPiece && isLastSub) {
          gapAfterSec = paragraph.isHeading
            ? GAPS.afterHeading
            : GAPS.betweenParagraphs;
        }

        plan.push({
          text: sub.text,
          gapAfterSec,
          paragraphId: paragraph.id,
          page: paragraph.page,
          label: `${formatParagraphLabel(paragraph)} · p. ${paragraph.page}`,
        });
      }
    }
  }

  if (plan.length > 0) {
    plan[plan.length - 1].gapAfterSec = 0;
  }

  return plan;
}