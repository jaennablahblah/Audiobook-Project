import './style.css';
import { extractSentencesFromPdf } from './pdf.js';

const PAGE_BATCH_SIZE = 50;

const pdfInput = document.getElementById('pdf-input');
const clearBtn = document.getElementById('clear-btn');
const statusEl = document.getElementById('status');
const warningEl = document.getElementById('warning');
const summaryEl = document.getElementById('summary');
const fileNameEl = document.getElementById('file-name');
const statPagesEl = document.getElementById('stat-pages');
const statWordsEl = document.getElementById('stat-words');
const statSentencesEl = document.getElementById('stat-sentences');
const resultsEl = document.getElementById('results');
const shownCountEl = document.getElementById('shown-count');
const sentenceListEl = document.getElementById('sentence-list');
const loadMoreBtn = document.getElementById('load-more-btn');

let allSentences = [];
let renderedCount = 0;

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', isError);
}

function showWarning(text) {
  warningEl.textContent = text;
  warningEl.hidden = !text;
}

function resetView() {
  allSentences = [];
  renderedCount = 0;
  sentenceListEl.innerHTML = '';
  summaryEl.hidden = true;
  resultsEl.hidden = true;
  loadMoreBtn.hidden = true;
  clearBtn.hidden = true;
  showWarning('');
  pdfInput.value = '';
  setStatus('Ready. Choose a PDF to begin.');
}

function renderNextBatch() {
  const end = Math.min(renderedCount + PAGE_BATCH_SIZE, allSentences.length);
  const fragment = document.createDocumentFragment();

  for (let i = renderedCount; i < end; i += 1) {
    const item = allSentences[i];

    const li = document.createElement('li');
    li.className = 'sentence-item';

    const meta = document.createElement('div');
    meta.className = 'sentence-meta';

    const num = document.createElement('span');
    num.className = 'sentence-num';
    num.textContent = `#${item.index}`;

    const page = document.createElement('span');
    page.textContent = `p. ${item.page}`;

    meta.appendChild(num);
    meta.appendChild(page);

    const text = document.createElement('div');
    text.className = 'sentence-text';
    text.textContent = item.text;

    li.appendChild(meta);
    li.appendChild(text);
    fragment.appendChild(li);
  }

  sentenceListEl.appendChild(fragment);
  renderedCount = end;

  shownCountEl.textContent = `Showing ${renderedCount} of ${allSentences.length}`;
  const remaining = allSentences.length - renderedCount;
  if (remaining > 0) {
    loadMoreBtn.hidden = false;
    loadMoreBtn.textContent = `Show ${Math.min(PAGE_BATCH_SIZE, remaining)} more sentences`;
  } else {
    loadMoreBtn.hidden = true;
  }
}

async function handleFileSelect(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  allSentences = [];
  renderedCount = 0;
  sentenceListEl.innerHTML = '';
  summaryEl.hidden = true;
  resultsEl.hidden = true;
  loadMoreBtn.hidden = true;
  clearBtn.hidden = false;
  showWarning('');

  setStatus(`Reading "${file.name}"...`);

  try {
    const result = await extractSentencesFromPdf(file, ({ page, totalPages }) => {
      setStatus(`Reading page ${page} of ${totalPages}...`);
    });

    fileNameEl.textContent = result.fileName;
    statPagesEl.textContent = String(result.pageCount);
    statWordsEl.textContent = result.wordCount.toLocaleString();
    statSentencesEl.textContent = result.sentences.length.toLocaleString();
    summaryEl.hidden = false;

    if (result.likelyScanned) {
      showWarning(
        'Very little text was found. This PDF may be scanned images rather than selectable text (OCR is not included in Version 1).'
      );
      setStatus('Finished — almost no readable text found.');
      return;
    }

    allSentences = result.sentences;
    resultsEl.hidden = false;
    renderNextBatch();
    setStatus(`Done! Extracted ${result.sentences.length.toLocaleString()} sentences.`);
  } catch (err) {
    console.error('PDF read error:', err);
    const isPassword = err && err.name === 'PasswordException';
    if (isPassword) {
      setStatus('This PDF is password-protected and cannot be opened.', true);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(`Could not read PDF: ${msg}`, true);
    }
  } finally {
    // Allows selecting the same file again during testing
    pdfInput.value = '';
  }
}

pdfInput.addEventListener('change', handleFileSelect);
loadMoreBtn.addEventListener('click', renderNextBatch);
clearBtn.addEventListener('click', resetView);