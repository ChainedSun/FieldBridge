const $ = (id) => document.getElementById(id);

function bg(msg) {
  return chrome.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: String(e) }));
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

const NOT_RUNNING = 'FieldBridge is not running on this page. Reload the page (it cannot run on browser pages such as chrome:// or the extension store).';

// The FieldBridge PDF viewer open in this tab (an extension page, reached directly), or null.
function viewerIn(tab) {
  if (!tab || !tab.url || !tab.url.startsWith(chrome.runtime.getURL('viewer.html'))) return null;
  const view = chrome.extension.getViews({ type: 'tab', tabId: tab.id })[0];
  return view && view.__fieldbridgeMessage ? view : null;
}

// Sends to every frame of the tab (the picker starts in all of them).
async function toTab(msg) {
  const tab = await activeTab();
  if (!tab || tab.id == null) return { ok: false, error: 'No active tab.' };
  const view = viewerIn(tab);
  if (view) return (await view.__fieldbridgeMessage(msg).catch(() => null)) || { ok: false, error: NOT_RUNNING };
  try {
    return await chrome.tabs.sendMessage(tab.id, msg);
  } catch {
    return { ok: false, error: NOT_RUNNING };
  }
}

// Sends to each frame separately and returns every frame's reply (the app may be in an iframe).
async function toEachFrame(msg) {
  const tab = await activeTab();
  if (!tab || tab.id == null) return [];
  // The FieldBridge PDF viewer is an extension page: talk to it directly.
  const view = viewerIn(tab);
  if (view) {
    const r = await view.__fieldbridgeMessage(msg).catch(() => null);
    return r && r.ok ? [r] : [];
  }
  let frames = [{ frameId: 0 }];
  try { frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })) || frames; } catch { /* keep top only */ }
  const replies = await Promise.all(frames.map((f) =>
    chrome.tabs.sendMessage(tab.id, msg, { frameId: f.frameId }).catch(() => null)));
  return replies.filter((r) => r && r.ok);
}

const union = (lists) => [...new Set(lists.flat())];

function setResult(text, cls = '') {
  const el = $('result');
  el.textContent = text;
  el.className = cls;
}

// ---------------------------------------------------------------- drawing

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderList(ul, countEl, items, render) {
  ul.textContent = '';
  countEl.textContent = items.length ? `· ${items.length}` : '';
  if (!items.length) { ul.appendChild(h('li', 'empty', 'None')); return; }
  for (const item of items) ul.appendChild(render(item));
}

const PILL = { ok: 'ok', wait: 'wait', bad: 'bad' };

// One card: name, a short state, the value, and extra lines.
function card(name, state, pill, value, valueTitle) {
  const li = h('li', 'item st-' + (PILL[state] || 'none'));
  const top = h('div', 'top');
  top.append(h('span', 'name', name), h('span', 'pill st-' + (PILL[state] || 'none'), pill));
  li.appendChild(top);
  if (value !== undefined) {
    const v = h('div', value === null || value === '' ? 'val none' : 'val', value === null ? 'no value' : value === '' ? 'empty' : value);
    v.title = valueTitle ?? (value || '');
    li.appendChild(v);
  }
  return li;
}

const line = (li, text, cls = '') => { if (text) li.appendChild(h('div', 'line ' + cls, text)); };
const mark = (ok) => h('span', 'mark ' + (ok ? 'ok' : 'bad'), ok ? '✓' : '✗');

// A rule with ✓ / ✗ on every part: { text, ok, items? } from the page.
function treeList(node, top = true) {
  const ul = h('ul', 'tree' + (top ? ' top' : ''));
  const li = h('li');
  li.append(mark(node.ok), h('span', node.items ? 'group-name' : '', node.text));
  if (node.items && node.items.length) {
    const inner = h('ul', 'tree');
    for (const x of node.items) inner.append(...treeList(x, false).children);
    li.appendChild(inner);
  }
  ul.appendChild(li);
  return ul;
}

// How rules show: 'none' = closed, 'false' = open where something is false, 'all' = all open.
// Kept for next time. A rule you open or close yourself stays that way until the choice changes.
const VIEW_KEY = 'fieldbridge.ruleView';
let ruleView = 'none';
try { ruleView = localStorage.getItem(VIEW_KEY) || 'none'; } catch { /* no storage: start closed */ }
const userFolds = new Map();   // key -> open (your own clicks, across refreshes)

// A folding section. key names it across refreshes; ok = false when its rule is false now.
function fold(key, summaryParts, body, ok = true) {
  const d = h('details');
  d.dataset.key = key;
  d.open = userFolds.has(key) ? userFolds.get(key) : ruleView === 'all' || (ruleView === 'false' && !ok);
  // Only clicks on the summary count as yours (setting .open above also fires "toggle").
  d.addEventListener('click', (e) => { if (e.target.closest('summary')) setTimeout(() => userFolds.set(key, d.open), 0); });
  const s = h('summary');
  s.append(...summaryParts);
  d.append(s, ...[].concat(body));
  return d;
}

function ruleFold(key, rule, words) {
  return fold(key, [mark(rule.ok), `Only when: ${words || rule.text}`], treeList(rule), rule.ok);
}

// ---------------------------------------------------------------- server and settings

async function checkServer() {
  const settings = (await bg({ type: 'getSettings' })).result || {};
  const r = await bg({ type: 'health' });
  $('dot').className = 'dot ' + (r.ok ? 'ok' : 'bad');
  $('server').textContent = r.ok ? `Server online: ${settings.serverUrl}` : r.error;
  $('server').className = 'server' + (r.ok ? '' : ' bad');
}

async function loadSettings() {
  const s = await chrome.storage.local.get(['captureEnabled', 'autoFill', 'readPdfs', 'diagnostics']);
  $('readPdfs').checked = s.readPdfs !== false;
  $('diagnostics').checked = !!s.diagnostics;
  $('captureEnabled').checked = s.captureEnabled !== false;
  $('autoFill').checked = !!s.autoFill;
}

// Merge per-name entries from several frames: found in any frame counts as found.
function mergeByName(lists) {
  const byName = new Map();
  for (const item of lists.flat()) {
    const prev = byName.get(item.name);
    if (!prev || (!prev.found && item.found)) byName.set(item.name, item);
  }
  return [...byName.values()];
}

// ---------------------------------------------------------------- what the page says

let loading = false;
async function loadStatus() {
  if (loading) return;
  loading = true;
  try {
    const replies = await toEachFrame({ type: 'status' });
    if (!replies.length) {
      setResult(NOT_RUNNING, 'bad');
      for (const id of ['sources', 'targets', 'clicks']) renderList($(id), $(id + 'Count'), [], null);
      await renderStored();   // the stored values can be changed from any page
      renderRecording([]);
      await renderRecords();
      return;
    }
    const error = replies.map((r) => r.mappingError || r.result.dataError).find(Boolean);
    // A page error stays shown until the page is fine again (not over a Fill now result).
    if (error) { setResult(error, 'bad'); $('result').dataset.from = 'status'; }
    else if ($('result').dataset.from === 'status') { setResult(''); delete $('result').dataset.from; }
    renderList($('sources'), $('sourcesCount'), mergeByName(replies.map((r) => r.result.sources)), renderSource);
    renderList($('targets'), $('targetsCount'), mergeByName(replies.map((r) => r.result.targets)), renderTarget);
    await renderStored();
    await renderClicks(replies);
    renderPdf(replies.map((r) => r.result.pdf).filter(Boolean));
    renderRecording(replies.map((r) => r.result.recording).filter(Boolean));
    await renderRecords();
    $('updated').textContent = `checked ${new Date().toLocaleTimeString()}`;
  } finally {
    loading = false;
  }
}

// PDFs on this tab: how many lines of text FieldBridge reads, or why it can't read them.
function renderPdf(reports) {
  const el = $('pdf');
  const lines = reports.reduce((n, r) => n + (r.lines || 0), 0);
  if (lines) { el.textContent = `PDF text: ${lines} line${lines === 1 ? '' : 's'} read on this page.`; el.className = 'ok'; }
  else if (reports.some((r) => r.why === 'chrome')) { el.textContent = 'This PDF is shown by Chrome\'s own PDF viewer, which extensions can\'t read.'; el.className = 'bad'; }
  else if (reports.some((r) => r.why === 'picture')) { el.textContent = 'This PDF is shown as pictures only: there is no text here to read.'; el.className = 'bad'; }
  else { el.textContent = ''; el.className = ''; }
  el.hidden = !el.textContent;
}

function renderSource(s) {
  const pill = s.state === 'ok' ? 'captured' : s.note;
  const li = card(s.name, s.state, pill, s.found ? s.value : undefined);
  if (s.state !== 'ok' && s.note && s.found) line(li, s.note);
  if (s.stored !== null && s.stored !== undefined && s.stored !== s.value) line(li, `Stored: ${s.stored}`);
  if (s.rule) li.appendChild(ruleFold('s:' + s.name, s.rule));
  return li;
}

function renderTarget(t) {
  const pill = !t.found ? 'not on page' : t.value === null ? (t.rows.some((r) => r.active) ? 'no data yet' : 'left empty') : 'will fill';
  const li = card(t.name, t.state, pill, t.found || t.value !== null ? t.value : undefined);
  line(li, t.note);
  if (t.found && t.current !== null && t.current !== undefined && t.value !== null && t.current !== t.value) {
    line(li, t.current ? `Now in the field: ${t.current}` : 'The field is empty now.');
  }
  // One rule row: just its rule. Several: which one applies, each with its checks.
  const ruled = t.rows.filter((r) => r.rule);
  if (t.rows.length === 1 && ruled.length) {
    li.appendChild(ruleFold('t:' + t.name, ruled[0].rule, ruled[0].words));
  } else if (t.rows.length > 1) {
    const active = t.rows.find((r) => r.active);
    const body = t.rows.map((r) => {
      const wrap = h('div');
      const head = h('div', 'rowhead' + (r.active ? ' active' : ''));
      head.append(r.rule ? mark(r.rule.ok) : mark(true), `Rule ${r.n}${r.active ? ' (applies)' : ''}: ${r.words || 'always (the default)'}`);
      wrap.appendChild(head);
      if (r.rule) wrap.appendChild(treeList(r.rule, false));
      return wrap;
    });
    // With several rules some are always false; it counts as "false" only when none applies.
    li.appendChild(fold('t:' + t.name, [mark(!!active), `${t.rows.length} rules: ${active ? `rule ${active.n} applies` : 'none applies'}`], body, !!active));
  }
  return li;
}

// ---------------------------------------------------------------- stored values (set or clear by hand)

let editingStored = null;   // the name being edited: the list is not redrawn meanwhile

// Every source in the mapping, plus anything else stored, with its stored value.
async function renderStored() {
  if (editingStored !== null) return;
  const [m, d] = await Promise.all([bg({ type: 'getMapping' }), bg({ type: 'getData' })]);
  const fields = (d.ok && d.result && d.result.fields) || {};
  const names = [...new Set([...(m.ok && m.result ? globalThis.FieldBridgeLib.allSourceNames(m.result) : []), ...Object.keys(fields)])];
  const valueOf = (n) => { const e = fields[n]; return e === undefined || e === null ? null : typeof e === 'object' ? e.value ?? '' : String(e); };
  renderList($('stored'), $('storedCount'), names, (n) => storedRow(n, valueOf(n), fields[n]));
}

function storedRow(name, value, entry) {
  const li = h('li', 'item');
  const row = h('div', 'stored-row');
  const v = h('span', value === null || value === '' ? 'val none' : 'val', value === null ? 'nothing stored' : value === '' ? 'empty' : value);
  v.title = value ?? '';
  if (entry && entry.updatedAt) v.title += `
Stored ${new Date(entry.updatedAt).toLocaleTimeString()}${entry.source ? ` from ${entry.source}` : ''}`;
  const edit = h('button', '', '✎');
  edit.title = `Type a new value for ${name}`;
  const clear = h('button', '', '✕');
  clear.title = `Forget the stored value of ${name} (targets then use their backup)`;
  clear.disabled = value === null;
  row.append(h('span', 'name', name), v, edit, clear);
  li.appendChild(row);

  clear.addEventListener('click', () => writeStored(name, null, `Cleared ${name}.`));
  edit.addEventListener('click', () => {
    editingStored = name;
    const box = h('div', 'stored-edit');
    const input = h('input');
    input.type = 'text';
    input.value = value ?? '';
    const save = h('button', 'primary', 'Save');
    const cancel = h('button', '', 'Cancel');
    const done = () => { editingStored = null; loadStatus(); };
    save.addEventListener('click', async () => { editingStored = null; await writeStored(name, input.value, `Stored "${input.value}" for ${name}.`); });
    cancel.addEventListener('click', done);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); if (e.key === 'Escape') { e.preventDefault(); done(); } });
    box.append(input, save, cancel);
    li.appendChild(box);
    edit.disabled = true;
    input.focus();
    input.select();
  });
  return li;
}

// Writes one stored value (null = remove it), then shows the page again with it.
async function writeStored(name, value, message) {
  const r = await bg({ type: 'pushData', fields: { [name]: value }, source: 'set by hand in the popup' });
  setResult(r.ok ? message : r.error, r.ok ? 'ok' : 'bad');
  if (r.ok) delete $('result').dataset.from;
  await loadStatus();
}

// Every click row in the mapping, with what the page (any of its frames) says about it.
async function renderClicks(replies) {
  const m = await bg({ type: 'getMapping' });
  const rows = m.ok && m.result && Array.isArray(m.result.clicks) ? m.result.clicks : [];
  const reports = new Map();
  for (const r of replies) {
    for (const c of r.result.clicks || []) {
      const prev = reports.get(c.index);
      if (!prev || (!prev.matches.length && c.matches.length) || (!prev.lastClicked && c.lastClicked)) reports.set(c.index, c);
    }
  }
  const lib = globalThis.FieldBridgeLib;
  // Rows for other pages are left out; they would only say "not checked here".
  const here = rows.map((c, i) => ({ c, i })).filter(({ c, i }) => lib.clickKind(c) && reports.has(i));
  renderList($('clicks'), $('clicksCount'), here, ({ c, i }) => {
    const rep = reports.get(i);
    const v = rep.verdict;
    const state = v.startsWith('Ready') || v.startsWith('Done') || v.startsWith('Nothing to do') ? 'ok'
      : v.startsWith('Auto-fill is off') ? 'bad' : 'wait';
    const pill = v.startsWith('Ready') ? 'ready' : v.startsWith('Done') ? 'done' : v.startsWith('Nothing to do') ? 'nothing to do'
      : v.startsWith('Auto-fill is off') ? 'auto-fill off' : 'waiting';
    const li = card(lib.describeClick(c), state, pill);
    line(li, v);
    line(li, rep.matches.length ? `Finds: ${rep.matches.join(' · ')}` : 'Finds: nothing');
    if (rep.lastClicked) line(li, `Last clicked: ${rep.lastClicked}`);
    if (rep.rule) li.appendChild(ruleFold('c:' + i, rep.rule, lib.describeWhen(c.when)));
    return li;
  });
}

async function startPicker(mode) {
  const r = await toTab({ type: 'startPicker', mode });
  if (r && r.ok) window.close();
  else setResult(r ? r.error : 'Could not start the picker.', 'bad');
}

$('captureEnabled').addEventListener('change', (e) => chrome.storage.local.set({ captureEnabled: e.target.checked }));
$('readPdfs').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ readPdfs: e.target.checked });
  setResult(e.target.checked ? 'PDFs are read again.' : 'PDFs are no longer read.');
  setTimeout(loadStatus, 300);
});
$('autoFill').addEventListener('change', (e) => chrome.storage.local.set({ autoFill: e.target.checked }));
$('pickSource').addEventListener('click', () => startPicker('source'));
$('pickTarget').addEventListener('click', () => startPicker('target'));
$('pickClick').addEventListener('click', () => startPicker('click'));
$('options').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

// FieldBridge PDF viewer: opens the PDF this tab shows (by its address), or an empty viewer to
// open a file in.
$('pdfViewer').addEventListener('click', async (e) => {
  e.preventDefault();
  const tab = await activeTab();
  const viewer = chrome.runtime.getURL('viewer.html');
  const url = tab && tab.url && /^(https?|file):/.test(tab.url) && /\.pdf([?#]|$)/i.test(tab.url) ? tab.url : null;
  await chrome.tabs.create({ url: url ? viewer + '?url=' + encodeURIComponent(url) : viewer, index: tab ? tab.index + 1 : undefined });
  window.close();
});

// PDF check: how this tab's frames are built (no page text in it), to share when PDF text can't be read.
$('pdfCheck').addEventListener('click', async (e) => {
  e.preventDefault();
  const tab = await activeTab();
  if (!tab || tab.id == null) return;
  let frames = [{ frameId: 0, parentFrameId: -1, url: tab.url }];
  try { frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })) || frames; } catch { /* top only */ }
  const site = (url) => { try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:' ? u.protocol + '//' + u.host : u.protocol; } catch { return '?'; } };
  const out = [`FieldBridge ${chrome.runtime.getManifest().version} PDF check: ${frames.length} frame(s) in this tab`];
  if (!$('readPdfs').checked) out.push('"Read PDFs" is OFF in the popup, so PDFs in web pages are not read.');
  for (const f of frames) {
    const view = viewerIn(tab);
    const r = view ? await view.__fieldbridgeMessage({ type: 'pdfCheck' }).catch(() => null)
      : await chrome.tabs.sendMessage(tab.id, { type: 'pdfCheck' }, { frameId: f.frameId }).catch(() => null);
    out.push('', `--- frame ${f.frameId} (inside ${f.parentFrameId}) ${site(f.url)}`);
    if (!r || !r.ok) { out.push('FieldBridge is NOT running in this frame (it cannot see inside it).'); continue; }
    for (const [k, v] of Object.entries(r.result)) {
      if (v === null || (Array.isArray(v) && !v.length)) continue;
      if (Array.isArray(v)) { out.push(`${k}:`); v.forEach((x) => out.push('   ' + x)); } else out.push(`${k}: ${v}`);
    }
  }
  const box = $('pdfReport');
  box.hidden = false;
  box.value = out.join('\n');
  box.select();
});

$('fillNow').addEventListener('click', async () => {
  setResult('Filling…');
  const replies = await toEachFrame({ type: 'fillNow' });
  if (!replies.length) { setResult(NOT_RUNNING, 'bad'); return; }
  const results = replies.map((r) => r.result).filter(Boolean);
  const errors = results.map((f) => f.error).filter(Boolean);
  if (errors.length) { setResult(errors[0], 'bad'); return; }

  // A field counts as filled if any frame filled it; it is only "missing" if no frame had it.
  const filled = union(results.map((f) => f.filled));
  const failed = union(results.map((f) => f.failed)).filter((n) => !filled.includes(n));
  const missingData = union(results.map((f) => f.missingData));
  const missingElement = union(results.map((f) => f.missingElement))
    .filter((n) => !filled.includes(n) && !failed.includes(n));
  const cleared = union(results.map((f) => f.cleared || []));
  const total = union([filled, failed, missingData, missingElement, cleared, ...results.map((f) => f.unchanged)]).length;
  const clicked = union(results.map((f) => f.clicked || []));
  if (!total && clicked.length) { setResult(`Clicked: ${clicked.join(', ')}.`, 'ok'); return; }
  if (!total) { setResult('No target fields or clicks are set up for this page.', 'bad'); return; }

  const parts = [`Filled ${filled.length} of ${total}.`];
  if (clicked.length) parts.push(`Clicked: ${clicked.join(', ')}.`);
  if (cleared.length) parts.push(`Cleared (no rule applies): ${cleared.join(', ')}.`);
  if (missingElement.length) parts.push(`Not on page: ${missingElement.join(', ')}.`);
  if (missingData.length) parts.push(`No data yet: ${missingData.join(', ')}.`);
  if (failed.length) parts.push(`Could not set: ${failed.join(', ')}.`);
  setResult(parts.join(' '), filled.length === total ? 'ok' : '');
  loadStatus();
});

$('refresh').addEventListener('click', () => { checkServer(); loadStatus(); });

// ---------------------------------------------------------------- crash recovery

const when = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
};

// Is this page being recorded, and when was it last saved?
function renderRecording(states) {
  const el = $('recording');
  if (!states.length) { el.textContent = 'This page is not recorded (only the target app\'s pages are; see Options).'; el.className = 'line'; return; }
  const err = states.map((s) => s.error).find(Boolean);
  const saved = states.map((s) => s.savedAt).filter(Boolean).sort().pop();
  const fields = states.reduce((n, s) => n + (s.fields || 0), 0);
  if (err) { el.textContent = `Recording this page, but the last save failed: ${err}`; el.className = 'line bad'; }
  else if (saved) { el.textContent = `Recording this page: saved ${when(saved)} (${fields} field${fields === 1 ? '' : 's'}).`; el.className = 'line ok'; }
  else { el.textContent = 'Recording this page: nothing entered yet.'; el.className = 'line'; }
}

let recordsShown = '';
async function renderRecords(force = false) {
  const r = await bg({ type: 'listRecords' });
  const list = r.ok && Array.isArray(r.result) ? r.result : [];
  const sig = JSON.stringify(list.map((x) => [x.id, x.updated]));
  if (!force && sig === recordsShown) return;   // unchanged: keep what is open
  recordsShown = sig;
  $('forgetAll').disabled = !list.length;
  renderList($('records'), $('recordsCount'), list, recordRow);
}

function recordRow(rec) {
  const names = Object.entries(rec.names || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
  const li = h('li', 'item');
  const top = h('div', 'top');
  top.append(h('span', 'name', `${when(rec.created)}${names ? ' · ' + names : ''}`));
  li.appendChild(top);
  line(li, `${rec.fields} field${rec.fields === 1 ? '' : 's'}, ${rec.clicks} click${rec.clicks === 1 ? '' : 's'} · last change ${when(rec.updated)} · deleted after ${when(rec.expires)}`);
  if (rec.title) line(li, rec.title);
  const clicks = h('details');
  clicks.appendChild(h('summary', '', 'Fields and clicks'));
  clicks.addEventListener('toggle', async () => {
    if (!clicks.open || clicks.dataset.loaded) return;
    clicks.dataset.loaded = '1';
    const full = await bg({ type: 'getRecord', id: rec.id });
    if (!full.ok) { clicks.appendChild(h('div', 'line bad', full.error)); return; }
    clicks.appendChild(recordDetail(full.result));
  });
  const buttons = h('div', 'rec-buttons');
  const restore = h('button', 'primary', 'Restore here');
  restore.title = 'Fill the fields on this page with what this record holds (buttons are not clicked)';
  const forget = h('button', '', 'Forget');
  forget.title = 'Delete this record now';
  restore.addEventListener('click', () => restoreRecord(rec, li));
  forget.addEventListener('click', async () => {
    if (!confirm('Delete this recovery record? It cannot be brought back.')) return;
    const d = await bg({ type: 'deleteRecord', id: rec.id });
    setResult(d.ok ? 'Recovery record deleted.' : d.error, d.ok ? 'line ok' : 'bad');
    renderRecords(true);
  });
  buttons.append(restore, forget);
  li.append(buttons, clicks);
  return li;
}

// The fields with their values, then the buttons clicked in order (to do again by hand).
function recordDetail(rec) {
  const box = h('div');
  const fl = h('ul', 'tree');
  for (const f of rec.fields || []) fl.appendChild(h('li', '', `${f.label}${f.occurrence > 1 ? ` (${f.occurrence})` : ''}: ${f.value}`));
  if (!(rec.fields || []).length) fl.appendChild(h('li', 'empty', 'No fields.'));
  box.appendChild(fl);
  box.appendChild(clickList(rec.clicks || []));
  return box;
}

function clickList(clicks) {
  const box = h('div');
  box.appendChild(h('div', 'line', clicks.length ? 'Buttons clicked, in order (not clicked again by Restore):' : 'No buttons clicked.'));
  const ol = h('ol', 'rec-clicks');
  for (const c of clicks) ol.appendChild(h('li', '', `${new Date(c.at).toLocaleTimeString()} — ${c.text}`));
  if (clicks.length) box.appendChild(ol);
  return box;
}

async function restoreRecord(rec, li) {
  const tab = await activeTab();
  if (!tab || tab.id == null) { setResult('No active tab.', 'bad'); return; }
  if (!confirm('Fill the fields on this page with this record? Fields it holds are overwritten; buttons are not clicked.')) return;
  setResult('Restoring…');
  const r = await bg({ type: 'restoreRecord', id: rec.id, tabId: tab.id });
  if (!r.ok) { setResult(r.error, 'bad'); return; }
  const { restored, total, missing, clicks } = r.result;
  setResult(`Restored ${restored} of ${total} field${total === 1 ? '' : 's'}.${missing.length ? ` Not found on this page: ${missing.join(', ')}.` : ''}`,
    restored === total ? 'line ok' : 'bad');
  const old = li.querySelector('.restore-clicks');
  if (old) old.remove();
  const c = clickList(clicks);
  c.className = 'restore-clicks';
  li.appendChild(c);
  loadStatus();
}

$('forgetAll').addEventListener('click', async () => {
  if (!confirm('Delete EVERY recovery record on this PC? They cannot be brought back.')) return;
  const d = await bg({ type: 'deleteAllRecords' });
  setResult(d.ok ? 'All recovery records deleted.' : d.error, d.ok ? 'line ok' : 'bad');
  renderRecords(true);
});

// ---- diagnostics: a report of what takes long, kept by the server

$('diagnostics').addEventListener('change', async (e) => {
  const on = e.target.checked;
  await chrome.storage.local.set({ diagnostics: on });
  const r = await bg({ type: 'diagNote', line: `---- timing turned ${on ? 'on' : 'off'}, FieldBridge ${chrome.runtime.getManifest().version}` });
  setResult(r.ok ? (on ? 'Timing is on. Use the slow page, then come back and click Copy report.' : 'Timing is off. The report is kept until you clear it.')
    : `The report can't be saved: ${r.error} (An older server needs the update and a restart.)`, r.ok ? 'line ok' : 'bad');
});
$('diagCopy').addEventListener('click', async () => {
  const r = await bg({ type: 'diagReport' });
  if (!r.ok) { setResult(r.error, 'bad'); return; }
  if (!r.result.text) { setResult('The report is empty.'); return; }
  try { await navigator.clipboard.writeText(r.result.text); } catch (e) { setResult(`Could not copy it (${e.message}). It is in ${r.result.path}`, 'bad'); return; }
  setResult(`Report copied. It is also in ${r.result.path}`, 'line ok');
});
$('diagClear').addEventListener('click', async () => {
  const r = await bg({ type: 'diagClear' });
  setResult(r.ok ? 'Report cleared.' : r.error, r.ok ? 'line ok' : 'bad');
});

$('ruleView').value = ruleView;
$('ruleView').addEventListener('change', () => {
  ruleView = $('ruleView').value;
  try { localStorage.setItem(VIEW_KEY, ruleView); } catch { /* not kept */ }
  userFolds.clear();
  loadStatus();
});

// Each button's hover text names its page shortcut, if one is set (Options -> Shortcuts).
async function showShortcuts() {
  const { shortcuts } = await chrome.storage.local.get(['shortcuts']);
  const map = shortcuts && typeof shortcuts === 'object' ? shortcuts : {};
  const where = { fillNow: 'fillNow', pickSource: 'pickSource', pickTarget: 'pickTarget', pickClick: 'pickClick',
    toggleAutoFill: 'autoFill', toggleCapture: 'captureEnabled', openOptions: 'options' };
  for (const [action, id] of Object.entries(where)) {
    const e = $(id);
    const target = e && (e.closest('label') || e);
    if (target && map[action]) target.title = `${target.title ? target.title + ' — ' : ''}shortcut: ${map[action]}`;
  }
}

loadSettings();
checkServer();
loadStatus();
showShortcuts();
// While the popup is open it follows the page (rules change as you click on it).
setInterval(loadStatus, 2500);
