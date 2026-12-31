// FieldBridge background service worker.
// All traffic to the local server goes through here: extension pages and content scripts send
// messages, and this worker does the fetch (host permission for localhost, so no CORS issues).

importScripts('mapping.js');
const Lib = globalThis.FieldBridgeLib;

const DEFAULTS = {
  serverUrl: 'http://localhost:8765',
  captureEnabled: true,
  autoFill: false,
  pollSeconds: 2,
};

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  const missing = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (current[key] === undefined) missing[key] = value;
  }
  if (Object.keys(missing).length) await chrome.storage.local.set(missing);
  addPdfMenu();
});
chrome.runtime.onStartup.addListener(addPdfMenu);

// ---------------------------------------------------------------- FieldBridge PDF viewer

const VIEWER = chrome.runtime.getURL('viewer.html');
const PDF_LINKS = ['*://*/*.pdf', '*://*/*.pdf?*', '*://*/*.PDF', '*://*/*.PDF?*', 'file:///*.pdf', 'file:///*.PDF'];

// Right-click "Open PDF in FieldBridge" on links to PDFs and on PDFs shown in Chrome's own viewer.
function addPdfMenu() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'fb-pdf-link', title: 'Open PDF in FieldBridge', contexts: ['link'], targetUrlPatterns: PDF_LINKS });
    chrome.contextMenus.create({ id: 'fb-pdf-page', title: 'Open this PDF in FieldBridge', contexts: ['page', 'frame'], documentUrlPatterns: PDF_LINKS });
  });
}
if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    const url = info.menuItemId === 'fb-pdf-link' ? info.linkUrl : (info.frameUrl || info.pageUrl);
    if (!url) return;
    chrome.tabs.create({ url: VIEWER + '?url=' + encodeURIComponent(url), index: tab ? tab.index + 1 : undefined });
  });
}

async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

async function api(method, path, body) {
  const { serverUrl } = await getSettings();
  const base = String(serverUrl || DEFAULTS.serverUrl).replace(/\/+$/, '');
  // The server answers only requests with this header (web pages can't send it to localhost).
  const init = { method, cache: 'no-store', signal: AbortSignal.timeout(5000), headers: { 'X-FieldBridge': '1' } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(base + path, init);
  } catch (err) {
    throw new Error(`Server not reachable at ${base}. Is FieldBridgeServer running?`);
  }

  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { throw new Error(`Server returned invalid JSON for ${path}`); }
  }
  if (!res.ok) throw new Error((json && json.error) || `HTTP ${res.status}`);
  return json;
}

// ------------------------------------------------------------------ mapping

const normalizeMapping = Lib.normalizeMapping;

let mappingCache = null;
let mappingAt = 0;

async function getMapping(fresh) {
  if (!fresh && mappingCache && Date.now() - mappingAt < 3000) return mappingCache;
  const m = normalizeMapping(await api('GET', '/mapping'));
  mappingCache = m;
  mappingAt = Date.now();
  return m;
}

async function saveMapping(m) {
  m = normalizeMapping(m);
  await api('POST', '/mapping', JSON.stringify(m, null, 2));
  mappingCache = m;
  mappingAt = Date.now();
  broadcastMapping(m);
  return m;
}

async function broadcastMapping(m) {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id == null) continue;
    chrome.tabs.sendMessage(tab.id, { type: 'mappingChanged', mapping: m }).catch(() => {});
  }
}

// The picker sends either a label or a selector; the other one is dropped so the entry stays
// unambiguous. Options added by hand (allowEmpty, occurrence, transform) are kept.
function placeOf(entry) {
  if (entry.question) return { question: entry.question };
  if (entry.group) return { group: entry.group };
  if (entry.checkbox) return { checkbox: entry.checkbox };
  if (entry.after) return { after: entry.after, ...(entry.occurrence > 1 ? { occurrence: entry.occurrence } : {}) };
  if (entry.visit) return { visit: entry.visit };
  return entry.label ? { label: entry.label } : { selector: entry.selector };
}

async function upsertSource(name, source) {
  const m = await getMapping(true);
  const old = m.sources[name] || {};
  const { label, selector, after, question, group, checkbox, visit, ...extra } = old;
  if (source.after) delete extra.occurrence;   // the picker worked out which place the words are in
  delete extra.until;                          // the picker shows "Value ends before", so it decides it
  if (source.until) extra.until = source.until;
  if (source.visit) {                          // so does "leave out text in brackets" for a visit card
    delete extra.dropNotes;
    if (source.dropNotes) extra.dropNotes = true;
  }
  m.sources[name] = { url: source.url || '', ...placeOf(source), ...extra, url: source.url || '' };
  return saveMapping(m);
}

// A PDF template: create it or change its words (startsWith / contains), and add or replace one
// of its sources. Whatever else the template or that source holds is kept.
async function upsertPdfTemplate({ template, fits, sourceName, source }) {
  const m = await getMapping(true);
  const name = String(template || '').trim();
  if (!name) throw new Error('A PDF template needs a name.');
  const tpl = m.pdfTemplates[name] || { startsWith: '', contains: '', sources: {} };
  if (fits) {
    for (const k of ['startsWith', 'contains']) if (fits[k] !== undefined) tpl[k] = String(fits[k]).trim();
  }
  if (sourceName) {
    const old = tpl.sources[sourceName] || {};
    const { label, after, until, occurrence, ...extra } = old;
    tpl.sources[sourceName] = { ...(source.after ? { after: source.after } : { label: source.label || '' }),
      ...(source.until ? { until: source.until } : {}), ...(source.occurrence > 1 ? { occurrence: source.occurrence } : {}), ...extra };
  }
  m.pdfTemplates[name] = tpl;
  return saveMapping(m);
}

// ------------------------------------------------------------------ clipboard

// Reading a PDF preview that keeps its text out of the page (Outlook) goes through the clipboard:
// the page copies the text, and this reads it in an offscreen page (only extension pages may).
// It stays on this computer. 'write' puts back what was on the clipboard before.
async function clipboard(op, text) {
  if (!chrome.offscreen) throw new Error('This Chrome cannot read the clipboard for extensions.');
  const has = chrome.runtime.getContexts
    ? (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0
    : false;
  if (!has) {
    try {
      await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['CLIPBOARD'], justification: 'Read the PDF text the page copied' });
    } catch (e) {
      if (!/single offscreen/i.test(String(e && e.message))) throw e;
    }
  }
  const r = await chrome.runtime.sendMessage({ type: 'offscreenClipboard', op, text });
  if (!r || !r.ok) throw new Error((r && r.error) || 'Could not use the clipboard.');
  return r.text;
}

async function upsertTarget(target) {
  const m = await getMapping(true);
  const url = target.url || '';
  // The same field with the same rule ("when") is the same target; another rule is another target.
  const idx = Lib.targetIndex(m.targets, target);
  const when = Lib.cleanWhen(target.when);
  const kind = ['text', 'menu', 'suggest'].includes(target.kind) ? target.kind : null;
  const entry = { url, ...placeOf(target), value: target.value, ...(kind ? { kind } : {}), ...(when ? { when } : {}) };
  if (idx >= 0) {
    // value undefined = keep the current one (the picker's "Keep current value").
    const { label, selector, when: oldWhen, kind: oldKind, ...extra } = m.targets[idx];
    m.targets[idx] = { ...entry, ...extra, value: target.value !== undefined ? target.value : extra.value, url };
    if (target.kind === undefined && oldKind) m.targets[idx].kind = oldKind;
  } else {
    m.targets.push(entry);
  }
  return saveMapping(m);
}

async function upsertClick(click) {
  const m = await getMapping(true);
  const url = click.url || '';
  const idx = Lib.clickIndex(m.clicks, click);
  // Re-picking keeps what the picker doesn't set (such as "delay") unless the pick sets it.
  if (idx >= 0) m.clicks[idx] = { ...m.clicks[idx], ...click, url };
  else m.clicks.push({ ...click, url });
  return saveMapping(m);
}

// ------------------------------------------------------------------ shortcuts

// One shortcut action (Lib.SHORTCUT_ACTIONS) on a tab: from a page shortcut (the content script
// sends it) or from a Chrome shortcut (chrome://extensions/shortcuts). Says what it did on the page.
async function runAction(action, tab) {
  const tabId = tab && tab.id;
  const say = (text, bad = false) => (tabId == null ? Promise.resolve()
    : chrome.tabs.sendMessage(tabId, { type: 'toast', text, bad }, { frameId: 0 }).catch(() => {}));
  switch (action) {
    case 'toggleAutoFill':
    case 'toggleCapture': {
      const key = action === 'toggleAutoFill' ? 'autoFill' : 'captureEnabled';
      const s = await chrome.storage.local.get([key]);
      const was = key === 'autoFill' ? !!s.autoFill : s.captureEnabled !== false;
      await chrome.storage.local.set({ [key]: !was });
      await say(`${key === 'autoFill' ? 'Auto-fill' : 'Capturing'} is ${was ? 'off' : 'on'} in this browser.`);
      return !was;
    }
    case 'pickSource':
    case 'pickTarget':
    case 'pickClick': {
      if (tabId == null) return false;
      const mode = { pickSource: 'source', pickTarget: 'target', pickClick: 'click' }[action];
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'startPicker', mode });
        return true;
      } catch {
        return false;   // FieldBridge doesn't run on this page (e.g. a chrome:// page)
      }
    }
    case 'readPdf': {
      if ((await chrome.storage.local.get(['readPdfs'])).readPdfs === false) {
        await say('PDF reading is off. Tick "Read PDFs" in the FieldBridge popup to turn it on.', true);
        return true;
      }
      // The frame where the key was pressed had no PDF: ask every frame (the first with one reads it).
      if (tabId == null) return false;
      let frames = [{ frameId: 0 }];
      try { frames = (await chrome.webNavigation.getAllFrames({ tabId })) || frames; } catch { /* top frame only */ }
      const replies = await Promise.all(frames.map((f) =>
        chrome.tabs.sendMessage(tabId, { type: 'readPdf' }, { frameId: f.frameId }).catch(() => null)));
      if (!replies.some((r) => r && r.ok && r.result)) await say('Read PDF text: no PDF found on this page.', true);
      return true;
    }
    case 'fillNow': {
      if (tabId == null) return false;
      let frames = [{ frameId: 0 }];
      try { frames = (await chrome.webNavigation.getAllFrames({ tabId })) || frames; } catch { /* top frame only */ }
      const replies = await Promise.all(frames.map((f) =>
        chrome.tabs.sendMessage(tabId, { type: 'fillNow' }, { frameId: f.frameId }).catch(() => null)));
      const results = replies.filter((r) => r && r.ok && r.result).map((r) => r.result);
      const filled = new Set(results.flatMap((r) => r.filled || []));
      const clicked = new Set(results.flatMap((r) => r.clicked || []));
      const error = results.map((r) => r.error).find(Boolean);
      if (error) await say(error, true);
      else if (!filled.size && !clicked.size) await say('Fill now: nothing to fill or click on this page right now.');
      else await say(`Fill now: filled ${filled.size}${clicked.size ? `, clicked ${clicked.size}` : ''}.`);
      return true;
    }
    case 'openOptions':
      await chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
      return true;
    default:
      return false;
  }
}

// Chrome shortcuts: their names are the action ids (see "commands" in manifest.json).
chrome.commands.onCommand.addListener((command, tab) => {
  if (tab) { runAction(command, tab); return; }
  chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => runAction(command, t));
});

// ------------------------------------------------------------------ messages

// A recorded field's name as shown in the popup: "Location", "Phone (2nd)".
const recordFieldKey = (f) => f.label + (f.occurrence > 1 ? ` (${f.occurrence}${['', 'st', 'nd', 'rd'][f.occurrence] || 'th'})` : '');

// Diagnostics: steps announced by a page that have not ended yet. One that takes over 5 s is
// reported now, as a page that hangs can't report anything itself.
const diagRunning = new Map();   // id -> timer
const diagSave = (lines) => api('POST', '/diagnostics', { lines }).catch(() => {});
function diagStart({ id, line }) {
  clearTimeout(diagRunning.get(id));
  diagRunning.set(id, setTimeout(() => { diagRunning.delete(id); diagSave([line]); }, 5000));
}
function diagEnd({ id }) {
  clearTimeout(diagRunning.get(id));
  diagRunning.delete(id);
}

const handlers = {
  diagStart,
  diagEnd,
  diagLines: (msg) => diagSave(msg.lines),
  diagReport: () => api('GET', '/diagnostics'),
  diagClear: () => api('DELETE', '/diagnostics'),
  diagNote: (msg) => api('POST', '/diagnostics', { lines: [msg.line] }),
  health: () => api('GET', '/health'),
  getSettings: () => getSettings(),
  getMapping: (msg) => getMapping(!!msg.fresh),
  saveMapping: (msg) => saveMapping(msg.mapping),
  upsertSource: (msg) => upsertSource(msg.name, msg.source),
  upsertTarget: (msg) => upsertTarget(msg.target),
  upsertClick: (msg) => upsertClick(msg.click),
  upsertPdfTemplate: (msg) => upsertPdfTemplate(msg),
  clipboard: (msg) => clipboard(msg.op, msg.text),
  getData: () => api('GET', '/data'),
  pushData: (msg) => api('POST', '/data', { fields: msg.fields, source: msg.source || '' }),
  clearData: () => api('DELETE', '/data'),
  // Crash recovery: what was entered in the form, kept (encrypted) on the server for a while.
  listRecords: () => api('GET', '/recovery'),
  getRecord: (msg) => api('GET', '/recovery/' + encodeURIComponent(msg.id)),
  saveRecord: (msg) => api('PUT', '/recovery/' + encodeURIComponent(msg.id), msg.record),
  deleteRecord: (msg) => api('DELETE', '/recovery/' + encodeURIComponent(msg.id)),
  deleteAllRecords: () => api('DELETE', '/recovery'),
  // The popup restores a record into every frame of the active tab.
  restoreRecord: async (msg) => {
    const rec = await api('GET', '/recovery/' + encodeURIComponent(msg.id));
    let frames = [{ frameId: 0 }];
    try { frames = (await chrome.webNavigation.getAllFrames({ tabId: msg.tabId })) || frames; } catch { /* top frame only */ }
    const replies = await Promise.all(frames.map((f) =>
      chrome.tabs.sendMessage(msg.tabId, { type: 'restoreRecord', record: rec }, { frameId: f.frameId }).catch(() => null)));
    const done = new Set();
    for (const r of replies) for (const k of (r && r.ok && r.result && r.result.restored) || []) done.add(k);
    const fields = rec.fields || [];
    return { restored: done.size, total: fields.length, missing: fields.map(recordFieldKey).filter((k) => !done.has(k)), clicks: rec.clicks || [] };
  },
  // A page shortcut was pressed in a frame of this tab.
  shortcut: (msg, sender) => runAction(msg.action, sender && sender.tab),
  // Options page: open Chrome's own shortcut page (pages can't link to chrome:// themselves).
  openChromeShortcuts: () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }).then(() => true),
  // A frame relays a picker message to every frame of its own tab.
  pickerBroadcast: async (msg, sender) => {
    const tabId = sender && sender.tab && sender.tab.id;
    if (tabId == null) return false;
    await chrome.tabs.sendMessage(tabId, { type: 'pickerStop', except: msg.except ?? null }).catch(() => {});
    return true;
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && handlers[msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (result) => sendResponse({ ok: true, result }),
      (err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true; // keep the channel open for the async reply
});
