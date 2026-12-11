// FieldBridge PDF viewer: shows a PDF with PDF.js (bundled in pdfjs/, nothing loaded from the
// internet) and lays its text over each page. content.js runs on this page like on any other, so
// sources, the picker and capturing work; it reads the text laid over the pages and the
// "Form fields in this PDF" list.
//
// Ways in: Open PDF… or drag a file here (read in memory, not uploaded); viewer.html?url=<address>
// (the popup's "Open PDF in FieldBridge" and the right-click menu on PDF links use this).
// The page address FieldBridge matches against is https://fieldbridge.pdf/<file name>.

import * as pdfjs from './pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdfjs/pdf.worker.min.mjs');
const LOAD = {
  cMapUrl: chrome.runtime.getURL('pdfjs/cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: chrome.runtime.getURL('pdfjs/standard_fonts/'),
  wasmUrl: chrome.runtime.getURL('pdfjs/wasm/'),
  isEvalSupported: false,
  enableXfa: false,
};

const $ = (id) => document.getElementById(id);
let doc = null;          // the open PDF
let loading = null;      // the PDF.js task that opened it (closing it frees the PDF)
let renderRun = 0;       // a newer render (zoom, new file) stops an older one
globalThis.__fieldbridgePage = 'https://fieldbridge.pdf/';

function status(text, bad = false) {
  $('status').textContent = text;
  $('status').className = 'status' + (bad ? ' bad' : '');
  $('status').hidden = !text;
}

// ---------------------------------------------------------------- opening

async function openBytes(bytes, name) {
  $('allow').hidden = true;
  $('pw').hidden = true;
  status(`Opening ${name}…`);
  renderRun++;
  if (loading) { Promise.resolve(loading.destroy()).catch(() => {}); loading = null; doc = null; }
  const task = pdfjs.getDocument({ ...LOAD, data: bytes });
  loading = task;
  task.onPassword = (answer, reason) => askPassword(answer, reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
  try {
    doc = await task.promise;
  } catch (e) {
    status(`Could not open ${name}: ${e && e.message ? e.message : e}`, true);
    return;
  }
  $('pw').hidden = true;
  $('name').textContent = name;
  document.title = `${name} - FieldBridge PDF`;
  globalThis.__fieldbridgePage = 'https://fieldbridge.pdf/' + encodeURIComponent(name);
  await showFields();
  await renderAll();
}

function askPassword(answer, wrong) {
  status('');
  $('pwText').textContent = wrong ? 'That password is not right. Try again:' : 'This PDF has a password:';
  $('pw').hidden = false;
  $('pwInput').value = '';
  $('pwInput').focus();
  $('pw').onsubmit = (e) => {
    e.preventDefault();
    $('pw').hidden = true;
    status('Opening…');
    answer($('pwInput').value);   // used only to open the file
    $('pwInput').value = '';
  };
}

async function openFile(file) {
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  await openBytes(bytes, file.name || 'document.pdf');
}

function nameFromUrl(url) {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
    return last || 'document.pdf';
  } catch { return 'document.pdf'; }
}

// A PDF at an address: FieldBridge needs your OK once per site to read files from it.
async function openUrl(url) {
  let origin = '';
  try { origin = new URL(url).origin; } catch { status('That is not a file address.', true); return; }
  const http = /^https?:$/.test(new URL(url).protocol);
  if (http) {
    const pattern = origin + '/*';
    const allowed = await chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
    if (!allowed) {
      status('');
      $('allowText').textContent = `To open this PDF, FieldBridge needs your OK to read files from ${new URL(url).host}. The file is read here and not sent anywhere.`;
      $('allow').hidden = false;
      $('allowBtn').onclick = async () => {
        const ok = await chrome.permissions.request({ origins: [pattern] }).catch(() => false);
        if (ok) openUrl(url); else status('Not allowed. Save the PDF and use Open PDF… instead.', true);
      };
      return;
    }
  }
  status('Reading the PDF…');
  try {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error(`the site answered ${r.status}`);
    await openBytes(new Uint8Array(await r.arrayBuffer()), nameFromUrl(r.url || url));
  } catch (e) {
    status(url.startsWith('file:')
      ? 'FieldBridge can\'t read files from your disk by address. Use Open PDF… (or turn on "Allow access to file URLs" for FieldBridge on the chrome://extensions page).'
      : `Could not read the PDF (${e && e.message ? e.message : e}). Save it and use Open PDF… instead.`, true);
  }
}

// ---------------------------------------------------------------- form fields

// Values typed into the PDF's form boxes, as "Field name: value" lines, so sources can read them.
async function showFields() {
  const list = $('fieldList');
  list.textContent = '';
  const rows = [];
  const seen = new Set();
  for (let n = 1; n <= doc.numPages; n++) {
    let annots = [];
    try { annots = await (await doc.getPage(n)).getAnnotations({ intent: 'display' }); } catch { annots = []; }
    for (const a of annots) {
      if (!a.fieldType || !a.fieldName || a.fieldType === 'Sig' || a.pushButton) continue;
      let value;
      if (a.checkBox) value = a.fieldValue && a.fieldValue !== 'Off' ? 'Yes' : 'No';
      else if (a.radioButton) {
        if (!(a.fieldValue && a.fieldValue !== 'Off' && a.fieldValue === a.buttonValue)) { if (!seen.has(a.fieldName)) { seen.add(a.fieldName + '?'); } continue; }
        value = a.buttonValue;
      } else value = Array.isArray(a.fieldValue) ? a.fieldValue.join(', ') : String(a.fieldValue ?? '');
      if (seen.has(a.fieldName)) continue;
      seen.add(a.fieldName);
      rows.push([a.fieldName, value]);
    }
  }
  // Radio groups with nothing chosen: listed empty.
  for (const k of seen) if (k.endsWith('?') && !seen.has(k.slice(0, -1))) rows.push([k.slice(0, -1), '']);
  for (const [name, value] of rows) {
    const div = document.createElement('div');
    div.className = 'field';
    div.textContent = `${name}: ${value}`;
    list.append(div);
  }
  $('fields').hidden = !rows.length;
}

// ---------------------------------------------------------------- pages

function chosenScale(page) {
  const z = $('zoom').value;
  if (z !== 'fit') return Number(z) || 1;
  const base = page.getViewport({ scale: 1 });
  return Math.max(0.5, Math.min(3, (Math.min(document.documentElement.clientWidth, 1400) - 48) / base.width));
}

async function renderAll() {
  const run = ++renderRun;
  const box = $('pages');
  box.textContent = '';
  let textPieces = 0;
  status(`Showing ${doc.numPages} page${doc.numPages === 1 ? '' : 's'}…`);
  for (let n = 1; n <= doc.numPages; n++) {
    if (run !== renderRun) return;
    const page = await doc.getPage(n);
    const scale = chosenScale(page);
    const viewport = page.getViewport({ scale });
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.page = n;
    div.style.width = Math.floor(viewport.width) + 'px';
    div.style.height = Math.floor(viewport.height) + 'px';
    div.style.setProperty('--scale-factor', scale);
    div.style.setProperty('--user-unit', 1);
    div.style.setProperty('--total-scale-factor', scale);
    const canvas = document.createElement('canvas');
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = Math.floor(viewport.width) + 'px';
    canvas.style.height = Math.floor(viewport.height) + 'px';
    const text = document.createElement('div');
    text.className = 'textLayer';
    div.append(canvas, text);
    box.append(div);
    try {
      await page.render({
        canvas,
        canvasContext: canvas.getContext('2d'),
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
        annotationMode: pdfjs.AnnotationMode.ENABLE,
      }).promise;
      const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true }), container: text, viewport });
      await layer.render();
      const pieces = [...text.querySelectorAll('span')].filter((s) => s.textContent.trim()).length;
      textPieces += pieces;
      if (!pieces) {
        const note = document.createElement('div');
        note.className = 'note';
        note.textContent = 'No text on this page (a scan or picture): FieldBridge can\'t read it.';
        div.append(note);
      }
    } catch (e) {
      if (run !== renderRun) return;
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = `This page could not be shown: ${e && e.message ? e.message : e}`;
      div.append(note);
    }
  }
  if (run !== renderRun) return;
  status(textPieces ? '' : 'There is no text in this PDF (a scan or pictures only): FieldBridge can\'t read it. Image recognition is not part of FieldBridge.', !textPieces);
  document.dispatchEvent(new CustomEvent('fieldbridge-pdf-shown'));
}

// ---------------------------------------------------------------- controls

$('file').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
$('zoom').addEventListener('change', () => { if (doc) renderAll(); });
let resizeTimer = null;
window.addEventListener('resize', () => {
  if (!doc || $('zoom').value !== 'fit') return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(renderAll, 300);
});

// Drag and drop a PDF anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('drop').hidden = false; });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  const file = [...e.dataTransfer.files].find((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) || e.dataTransfer.files[0];
  openFile(file);
});

const startUrl = new URLSearchParams(location.search).get('url');
if (startUrl) openUrl(startUrl);
