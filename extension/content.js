// FieldBridge content script (runs in every frame; mapping.js is loaded before it).
//  - Capture: watches the "sources" in the mapping and sends their raw text to the server
//    whenever it changes.
//  - Fill: builds each target's value from its template + transforms and puts it in the field
//    (on "Fill now", or automatically when auto-fill is on).
//  - Picker: click an element to add it to the mapping.
(() => {
  'use strict';
  if (window.__fieldBridgeLoaded) return;
  window.__fieldBridgeLoaded = true;

  const Lib = globalThis.FieldBridgeLib;
  const { normLabel } = Lib;
  // shortcuts: action id -> key combo, e.g. { "fillNow": "Ctrl+Shift+F" } (set in Options -> Shortcuts).
  // readPdfs: read PDFs shown in web pages at all (popup).
  // pdfButton: show "Read PDF text" over PDF previews that keep their text out of the page (Outlook);
  // pdfReadOnClick: read such a preview the first time it is clicked.
  // recordForms: keep a crash-recovery record of the form on target pages (or on recordPages);
  // recordHours: how long the server keeps it; recordNames: what names a record (besides the time).
  const DEFAULTS = { captureEnabled: true, autoFill: false, pollSeconds: 2, shortcuts: {}, readPdfs: true, pdfButton: true, pdfReadOnClick: false,
    recordForms: true, recordHours: 72, recordNames: ['Agent', 'MRN'], recordPages: '',
    diagnostics: false };   // diagnostics: note how long each step takes in a report on the server (popup)

  let settings = { ...DEFAULTS };
  let mapping = Lib.normalizeMapping({});
  let lastSent = Object.create(null);   // source name -> last value sent to the server
  let lastFilled = new WeakMap();       // element -> last value we put into it
  const lastRule = new WeakMap();       // element -> which rule filled (or cleared) it last
  // element -> { key, why, tries, at, retry }: a fill that failed. When no menu entry fits it is not
  // tried again until the value or the rule changes (or with Fill now); a menu that did not open or
  // could not be read (it may still be loading) gets a few more tries, further apart, then stops.
  const failedFill = new WeakMap();
  const FILL_RETRY_MS = [2000, 5000, 15000];
  let fillProblem = '';                 // why the last setFieldValue failed, in plain words
  let fillRetry = false;                // ... and whether trying again later may help
  let cachedData = null;                // last data.json fetched for filling
  let observer = null;
  let attrObserver = null;              // sees looks change (shown, hidden, chosen), for auto-fill only
  let captureTimer = null;
  let captureBusy = false;
  let captureAgain = false;
  let fillTimer = null;
  let pollTimer = null;
  let lastHref = pageHref();
  let dead = false;                     // extension was reloaded; this copy is orphaned

  // The script runs in every frame (the app may live in an iframe). Each copy has its own token so
  // the frames can tell each other apart when coordinating the picker.
  const FRAME_TOKEN = Math.random().toString(36).slice(2);
  const IS_TOP = (() => { try { return window.top === window; } catch { return false; } })();

  // ---------------------------------------------------------------- messaging

  function send(msg) {
    if (dead) return Promise.resolve({ ok: false, error: 'Extension was reloaded. Reload this page.' });
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message });
          else resolve(res || { ok: false, error: 'No response' });
        });
      } catch (e) {
        if (String(e).includes('Extension context invalidated')) shutDown();
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function shutDown() {
    dead = true;
    if (observer) observer.disconnect();
    if (attrObserver) attrObserver.disconnect();
    keptText = null;
    clearInterval(pollTimer);
    clearTimeout(captureTimer);
    clearTimeout(fillTimer);
  }

  // ---------------------------------------------------------------- diagnostics (popup: "Find out what is slow")

  // How often and how long each of FieldBridge's steps runs, and when the page froze, for a report
  // on the server. It holds times, counts, the site's host and the names in the mapping; never
  // text or values from the page, nor its full address (which could name a patient).
  const diag = { steps: new Map(), spans: [], depth: 0, changes: 0, frozen: 0, longest: 0, freezes: 0, observer: null, timer: null, since: 0 };
  const diagHost = () => { try { return new URL(pageHref()).host || 'blank page'; } catch { return 'blank page'; } };
  const diagWhere = () => `${diagHost()}${IS_TOP ? '' : ' (inner frame)'}`;
  const sec = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

  // Runs one step and notes its time. A step that is new here, or was slow before, is announced
  // first: if it never comes back, the background worker still reports where it is stuck.
  function step(name, fn) {
    if (!settings.diagnostics || dead) return fn();
    let s = diag.steps.get(name);
    if (!s) diag.steps.set(name, s = { n: 0, total: 0, max: 0, top: false, ever: 0, worst: 0 });
    const id = !s.ever || s.worst > 100 ? `${FRAME_TOKEN}/${name}` : null;
    if (id) send({ type: 'diagStart', id, line: `${diagWhere()} | still busy after 5 s with: ${name}` });
    const start = performance.now();
    diag.depth++;
    try { return fn(); } finally {
      diag.depth--;
      const end = performance.now();
      const ms = end - start;
      s.n++; s.ever++; s.total += ms; s.max = Math.max(s.max, ms); s.worst = Math.max(s.worst, ms); s.top = diag.depth === 0;
      diag.spans.push({ name, start, end, depth: diag.depth });
      if (diag.spans.length > 1000) diag.spans.splice(0, 500);
      if (id) send({ type: 'diagEnd', id });
    }
  }

  // Tasks that kept the page from reacting (any script's, not only ours), and our part in them.
  function noteFreezes(entries) {
    const lines = [];
    for (const e of entries) {
      if (e.name !== 'self') continue;   // another frame's: reported there
      const from = e.startTime;
      const to = e.startTime + e.duration;
      diag.freezes++;
      diag.frozen += e.duration;
      diag.longest = Math.max(diag.longest, e.duration);
      if (e.duration < 500) continue;
      const mine = diag.spans.filter((s) => s.end > from && s.start < to).map((s) => ({ ...s, ms: Math.min(s.end, to) - Math.max(s.start, from) }));
      const ours = mine.filter((s) => s.depth === 0).reduce((sum, s) => sum + s.ms, 0);
      const names = mine.sort((a, b) => b.ms - a.ms).slice(0, 4).map((s) => `${s.name} ${sec(s.ms)}`);
      lines.push(`${diagWhere()} | FROZE for ${sec(e.duration)}, FieldBridge's part: ${sec(ours)}${names.length ? ` (${names.join(', ')})` : ''}`);
    }
    if (lines.length) send({ type: 'diagLines', lines });
  }

  function reportSteps() {
    const steps = [...diag.steps].filter(([, s]) => s.n);
    const ours = steps.filter(([, s]) => s.top).reduce((sum, [, s]) => sum + s.total, 0);
    if (ours >= 5 || diag.frozen >= 200) {
      const top = steps.sort((a, b) => b[1].total - a[1].total).slice(0, 8)
        .map(([name, s]) => `${name}: ${s.n}x, ${sec(s.total)}, longest ${sec(s.max)}`);
      send({ type: 'diagLines', lines: [`${diagWhere()} | last ${Math.round((performance.now() - diag.since) / 1000)} s: page changed ${diag.changes}x, `
        + `frozen ${sec(diag.frozen)} in ${diag.freezes} freezes (longest ${sec(diag.longest)}), FieldBridge worked ${sec(ours)}`
        + ` | ${document.getElementsByTagName('*').length} elements${document.hidden ? ', tab not shown' : ''} | ${top.join('; ') || 'no steps'}`] });
    }
    for (const [, s] of diag.steps) { s.n = 0; s.total = 0; s.max = 0; }
    Object.assign(diag, { changes: 0, frozen: 0, longest: 0, freezes: 0, since: performance.now() });
  }

  // Follows the setting: starts or stops watching.
  function updateDiagnostics() {
    const on = !!settings.diagnostics && !dead;
    if (on === !!diag.timer) return;
    if (!on) {
      clearInterval(diag.timer);
      diag.timer = null;
      if (diag.observer) diag.observer.disconnect();
      diag.observer = null;
      return;
    }
    diag.since = performance.now();
    diag.timer = setInterval(() => { if (dead) updateDiagnostics(); else reportSteps(); }, 20000);
    try {
      diag.observer = new PerformanceObserver((list) => noteFreezes(list.getEntries()));
      diag.observer.observe({ type: 'longtask', buffered: true });
    } catch { /* no such entries here: the steps are still timed */ }
  }

  // ---------------------------------------------------------------- helpers

  // The page's address for matching. The FieldBridge PDF viewer sets its own:
  // https://fieldbridge.pdf/<file name>, so a Page of "fieldbridge.pdf" matches every PDF opened there.
  // Off = PDFs in web pages are left alone. FieldBridge's own PDF viewer always reads its PDF.
  const readsPdfs = () => settings.readPdfs !== false || !!globalThis.__fieldbridgePage;
  function pageHref() { return globalThis.__fieldbridgePage || location.href; }

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // URL patterns in the mapping:
  //   "app.example.com"               host (any path)
  //   "localhost:3000/orders"         host + path prefix
  //   "app.example.com/orders/*/edit" * matches anything
  //   "https://app.example.com/x?y=*" full-URL pattern (anything containing "://")
  //   "" or "*"                       any page
  function urlMatches(pattern, href = pageHref()) {
    if (pattern == null) return true;
    pattern = String(pattern).trim();
    if (pattern === '' || pattern === '*') return true;
    const glob = pattern.split('*').map(escapeRe).join('.*');
    try {
      if (pattern.includes('://')) return new RegExp('^' + glob + '$', 'i').test(href);
      const u = new URL(href);
      return new RegExp('^' + glob + '([/?#].*)?$', 'i').test(u.host + u.pathname);
    } catch {
      return false;
    }
  }

  function safeQuery(selector) {
    try { return document.querySelector(selector); } catch { return null; }
  }

  function safeQueryAll(selector) {
    try { return document.querySelectorAll(selector); } catch { return null; }
  }

  function safeMatches(el, selector) {
    try { return el.matches(selector); } catch { return false; }
  }

  const normalize = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

  // Shown on the page. Besides display:none, Ext JS hides windows by making them invisible or by
  // moving them about 10,000 px off the page while keeping them in it; both count as hidden.
  const isVisible = (el) => {
    if (!el || !(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.bottom + window.scrollY < -1000 || r.right + window.scrollX < -1000) return false;
    return true;
  };

  function isFormField(el) {
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
  }

  // Text with its line breaks kept (one line per line shown), extra spaces dropped in each line.
  const normalizeLines = (s) => String(s ?? '').split(/\r?\n/).map(normalize).filter(Boolean).join('\n');
  const readText = (el) => normalizeLines(el.innerText ?? el.textContent);

  // dropNotes: leave out notes, i.e. text in italics (<i>, <em>) and text in brackets "( … )".
  function readElement(el, dropNotes = false) {
    if (isFormField(el)) return normalize(el.value);
    let text;
    if (dropNotes) {
      const copy = el.cloneNode(true);
      copy.querySelectorAll('i, em').forEach((n) => n.remove());
      text = withoutBrackets(copy.textContent);
    } else {
      text = readText(el);
    }
    if (text) return text;
    const inner = el.querySelector('input:not([type=hidden]),textarea,select');
    return inner ? normalize(inner.value) : '';
  }

  const withoutBrackets = (s) => normalize(String(s ?? '').replace(/\([^()]*\)/g, ' ').replace(/\[[^\[\]]*\]/g, ' '));

  // What a found source element holds: for a line found by the source's label, the text after
  // that label; otherwise the element's own text (or value). Worked out from the source itself,
  // so a selector source reads its element's whole text even when a label source shares it.
  // With "until", the value runs on from where it starts (over several lines if needed) up to
  // those words; while they are not found, it stops at the end of its line as usual.
  function sourceText(el, src = {}) {
    valueStart = null;
    let v = null;
    if (src.label) {
      for (const one of labelChoices(src.label)) {
        v = lineValue(el, normLabel(one), !!src.dropNotes);
        if (v !== null) break;
      }
    }
    if (v === null) {
      v = readElement(el, !!src.dropNotes);
      valueStart = { node: el, offset: 0 };
    }
    if (src.until) {
      const longer = readUntil(valueStart || { node: el, offset: 0 }, src.until, !!src.dropNotes);
      if (longer !== null) return longer;
    }
    return v;
  }

  // ---------------------------------------------------------------- PDF text shown on a page

  // A PDF shown in a web page (Outlook's attachment preview, PDF.js viewers) is drawn as a picture,
  // with its text laid over it as invisible pieces, each placed at its spot on the page (that is
  // what lets you select it). Those pieces carry no line breaks, so FieldBridge adds them: a piece
  // that sits lower than the one before starts a new line, and a gap between two pieces on one
  // line becomes a space. Nothing visible changes. Each such layer gets data-fb-pdf, and the
  // pieces inside it count as parts of lines, not as lines of their own.
  const PDF_LAYER = '.textLayer, .textlayer, [class*="textLayer"], [class*="text-layer"], [class*="TextLayer"]';
  const PDF_MARK = '[data-fb-pdf]';
  const pdfLines = new WeakMap();   // layer -> { runs, lines } when it was last tidied
  const notLayer = new WeakMap();   // element -> its child count when it was found not to be PDF text

  // Text pieces placed one by one: an element whose children are mostly absolutely placed text.
  function looksLikeTextLayer(el) {
    const kids = [...el.children].filter((k) => !k.hasAttribute('data-fb') && k.localName !== 'br');
    if (kids.length < 4) return false;
    let placed = 0;
    for (const k of kids.slice(0, 30)) {
      if (!k.textContent.trim() || k.querySelector('input, textarea, select, img, button')) continue;
      if (k.matches('[tabindex], [role=row], [role=gridcell], [role=option], [role=listitem], [role=button]')) continue;   // a list, grid or calendar
      const cs = getComputedStyle(k);
      if (cs.position === 'absolute') placed++;
    }
    return placed >= Math.min(kids.length, 30) * 0.7;
  }

  function findTextLayers() {
    if (!document.body) return [];
    const out = new Set(document.querySelectorAll(PDF_LAYER + ', ' + PDF_MARK));
    // Other viewers: look at the parents of absolutely placed text (a few hundred at most).
    let checked = 0;
    const parents = new Set();
    for (const el of document.querySelectorAll('span[style*="left"], div[style*="left"]')) {
      if (++checked > 3000) break;
      if (el.parentElement && !el.children.length) parents.add(el.parentElement);
    }
    for (const p of parents) {
      if (out.has(p) || p.closest(PDF_MARK) || notLayer.get(p) === p.childElementCount) continue;
      if (looksLikeTextLayer(p)) out.add(p); else notLayer.set(p, p.childElementCount);   // asked again only when it changes
    }
    return [...out].filter((l) => !l.parentElement || !l.parentElement.closest(PDF_MARK) || l.hasAttribute('data-fb-pdf'));
  }

  // The text pieces of a layer in order: its innermost elements that hold text.
  function layerRuns(layer) {
    const runs = [];
    const walk = (el) => {
      for (const k of el.children) {
        if (k.hasAttribute('data-fb') || k.localName === 'br' || SKIP_TAGS.has(k.localName)) continue;
        if ([...k.children].some((c) => c.textContent.trim() && c.localName !== 'br')) walk(k);
        else if (k.textContent.trim()) runs.push(k);
      }
    };
    walk(layer);
    return runs;
  }

  // Add the line breaks and spaces to every PDF text layer that changed since last time.
  // Returns how many lines of PDF text the page has (0 = none).
  function tidyPdfText() {
    if (!readsPdfs()) return 0;
    let total = 0;
    for (const layer of findTextLayers()) {
      const runs = layerRuns(layer);
      const known = pdfLines.get(layer);
      if (known && known.runs === runs.length && known.first === runs[0]) { total += known.lines; continue; }
      layer.setAttribute('data-fb-pdf', '');
      layer.querySelectorAll('[data-fb]').forEach((n) => n.remove());
      let lines = runs.length ? 1 : 0;
      let prev = null;
      // Measured all at once before anything is added: measuring after each addition makes the
      // browser lay out the whole page again every time (minutes on a page with thousands of pieces).
      const rects = runs.map((run) => run.getBoundingClientRect());
      for (const [i, run] of runs.entries()) {
        const r = rects[i];
        if (prev && r.height && prev.r.height) {
          const h = Math.min(r.height, prev.r.height);
          let sameLine = Math.abs((r.top + r.bottom) / 2 - (prev.r.top + prev.r.bottom) / 2) < h * 0.5;
          // Two columns side by side: a wide gap, then another "Label: value", starts a new line.
          // (A table row "Visit Date      12/01/2026" stays one line: its right side is no label.)
          if (sameLine && r.left - prev.r.right > h * 2 && /^[^:]{1,40}:\s*\S/.test(run.textContent.trim())) sameLine = false;
          if (!sameLine) {
            if (prev.run.nextSibling?.nodeName !== 'BR') {
              const br = document.createElement('br');
              br.setAttribute('data-fb', '');
              prev.run.after(br);
            }
            lines++;
          } else if (r.left - prev.r.right > h * 0.15 && !/\s$/.test(prev.run.textContent) && !/^\s/.test(run.textContent)) {
            const gap = document.createElement('span');
            gap.setAttribute('data-fb', '');
            gap.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;';
            gap.textContent = ' ';
            prev.run.after(gap);
          }
        }
        prev = { run, r };
      }
      pdfLines.set(layer, { runs: runs.length, first: runs[0], lines });
      total += lines;
    }
    return total;
  }

  // What the popup says about PDFs here: lines read, or why none could be.
  function pdfReport() {
    if (!readsPdfs()) return null;
    const lines = tidyPdfText();
    const embedded = document.querySelector('embed[type="application/pdf"], object[type="application/pdf"], embed[src*=".pdf" i], iframe[src*=".pdf" i]');
    if (lines) return { lines };
    if (document.contentType === 'application/pdf' || embedded) return { lines: 0, why: 'chrome' };
    const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.width > 300 && c.height > 300 && isVisible(c));
    if (canvases.length && /pdf/i.test(document.title + ' ' + location.href + ' ' + (document.body?.className || ''))) return { lines: 0, why: 'picture' };
    return null;
  }

  // ---------------------------------------------------------------- PDF check (popup)

  // How this frame is built, to find out why PDF text can't be read or picked. It never holds the
  // page's text: only element names, counts, sizes and the frame's site (no path), so the report
  // can be shared safely.
  function pdfCheck() {
    const short = (v, n = 24) => String(v || '').slice(0, n);
    const nameOf = (el) => {
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return el ? `#${el.nodeName}` : '-';
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).map((c) => short(c, 30)) : [];
      return el.localName + (el.id ? '#' + short(el.id) : '') + (cls.length ? '.' + cls.join('.') : '');
    };
    const pathOf = (el) => {
      const parts = [];
      for (let e = el, i = 0; e && i < 7; i++) {
        parts.unshift(nameOf(e));
        if (e.parentElement) e = e.parentElement;
        else { const root = e.getRootNode && e.getRootNode(); if (root && root.host) { parts.unshift('(shadow)'); e = root.host; } else break; }
      }
      return parts.join(' > ');
    };
    const site = (url) => { try { const u = new URL(url, location.href); return u.protocol === 'http:' || u.protocol === 'https:' ? u.protocol + '//' + u.host : u.protocol; } catch { return '?'; } };
    const all = document.querySelectorAll('*');

    // Shadow roots: open ones the page can see, closed ones only the extension can.
    let open = 0, closed = 0;
    const shadowHosts = [];
    for (const el of all) {
      if (el.shadowRoot) { open++; if (shadowHosts.length < 5) shadowHosts.push(nameOf(el) + ' (open)'); continue; }
      let root = null;
      try { root = chrome.dom && chrome.dom.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(el) : null; } catch { root = null; }
      if (root) { closed++; if (shadowHosts.length < 5) shadowHosts.push(nameOf(el) + ' (closed)'); }
    }

    // Text placed by position.
    let placed = 0;
    const placedParents = new Map();
    let n = 0;
    for (const el of all) {
      if (++n > 20000) break;
      if (el.children.length || !el.textContent.trim()) continue;
      const pos = getComputedStyle(el).position;
      if (pos !== 'absolute' && pos !== 'fixed') continue;
      placed++;
      const par = el.parentElement;
      if (par) placedParents.set(par, (placedParents.get(par) || 0) + 1);
    }
    const busiest = [...placedParents].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([el, c]) => `${c} pieces in ${pathOf(el)} (pointer-events: ${getComputedStyle(el).pointerEvents})`);

    // What is under the middle of the biggest picture (canvas / img / svg) and of the window.
    const pics = [...document.querySelectorAll('canvas, img, svg')].map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter((p) => p.r.width > 200 && p.r.height > 200).sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
    const stackAt = (x, y) => { try { return document.elementsFromPoint(x, y).slice(0, 6).map((el) => `${nameOf(el)} [pe:${getComputedStyle(el).pointerEvents}${el.textContent.trim() ? ', text' : ''}]`); } catch { return []; } };
    const big = pics[0];

    // The text you selected before running the check: where it sits (no text).
    const sel = window.getSelection();
    let selection = 'nothing selected in this frame';
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      const r = sel.getRangeAt(0);
      const at = r.commonAncestorContainer.nodeType === Node.ELEMENT_NODE ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
      const box = r.getBoundingClientRect();
      selection = `${sel.toString().length} characters, in ${pathOf(at)}; position ${getComputedStyle(at).position}; box ${Math.round(box.width)}x${Math.round(box.height)}`
        + (at.closest && at.closest(PDF_MARK) ? '; inside text FieldBridge reads as PDF' : '');
    }
    // A selection inside a shadow root does not show in getSelection() of the page.
    let shadowSel = '';
    for (const el of all) {
      const root = el.shadowRoot || (chrome.dom && chrome.dom.openOrClosedShadowRoot ? (() => { try { return chrome.dom.openOrClosedShadowRoot(el); } catch { return null; } })() : null);
      if (root && typeof root.getSelection === 'function') {
        const s2 = root.getSelection();
        if (s2 && !s2.isCollapsed) { shadowSel = `${s2.toString().length} characters selected inside the shadow root of ${nameOf(el)}`; break; }
      }
    }

    // The element on top of the picture, looked at closely: what it holds (no text, only lengths).
    const describe = (el) => {
      if (!el) return [];
      const kids = [...el.children];
      const attrs = (e) => [...e.attributes].map((x) => x.name).filter((n) => n !== 'class' && n !== 'id').slice(0, 8).join(',');
      const out = [`${nameOf(el)}: ${kids.length} children, ${el.querySelectorAll('*').length} inside, text ${el.textContent.trim().length} chars, attributes [${attrs(el)}]`];
      for (const k of kids.slice(0, 6)) {
        const cs = getComputedStyle(k);
        out.push(`  child ${nameOf(k)}: ${k.children.length} children, text ${k.textContent.trim().length} chars, ${cs.position}, ${Math.round(k.getBoundingClientRect().width)}x${Math.round(k.getBoundingClientRect().height)}, attributes [${attrs(k)}]`
          + (k.getAttribute('aria-label') ? `, aria-label ${k.getAttribute('aria-label').length} chars` : ''));
      }
      return out;
    };
    const topEl = big ? (() => { try { return document.elementsFromPoint(big.r.left + big.r.width / 2, big.r.top + big.r.height / 2)[0]; } catch { return null; } })() : null;
    const pageTextLike = [...document.querySelectorAll('[class*="pageText" i], [class*="textLayer" i], [class*="text-layer" i]')].slice(0, 3);
    // Where the keyboard is: viewers often put the selected text into a hidden box to copy it.
    const act = document.activeElement;
    let focused = act && act !== document.body ? nameOf(act) : 'the page itself';
    if (act && (act.localName === 'textarea' || act.localName === 'input')) {
      const r2 = act.getBoundingClientRect();
      focused += `: holds ${String(act.value).length} chars, ${act.selectionEnd - act.selectionStart} selected, ${Math.round(r2.width)}x${Math.round(r2.height)}, opacity ${getComputedStyle(act).opacity}`;
    } else if (act && act.isContentEditable) focused += `: editable, ${act.textContent.length} chars`;
    const hiddenBoxes = [...document.querySelectorAll('textarea, [contenteditable="true"]')]
      .filter((t) => (t.value || t.textContent || '').length > 0)
      .slice(0, 5).map((t) => `${pathOf(t)}: ${(t.value || t.textContent).length} chars`);

    const lines = tidyPdfText();
    return {
      focused,
      boxesHoldingText: hiddenBoxes,
      topOfPicture: describe(topEl),
      pageTextLayers: pageTextLike.flatMap(describe),
      frame: (IS_TOP ? 'top page' : 'frame') + ' ' + site(location.href) + (document.contentType && document.contentType !== 'text/html' ? ` (${document.contentType})` : ''),
      size: `${innerWidth}x${innerHeight}`,
      elements: all.length,
      selection,
      shadowSelection: shadowSel || null,
      pdfTextRead: `${lines} lines in ${document.querySelectorAll(PDF_MARK).length} layer(s)`,
      textLayerClasses: document.querySelectorAll(PDF_LAYER).length,
      placedTextPieces: placed,
      busiestPlacedText: busiest,
      svgText: document.querySelectorAll('svg text, svg tspan').length,
      canvases: [...document.querySelectorAll('canvas')].slice(0, 6).map((c) => `${c.width}x${c.height}`),
      bigPicture: big ? `${nameOf(big.el)} ${Math.round(big.r.width)}x${Math.round(big.r.height)}` : null,
      underBigPicture: big ? stackAt(big.r.left + big.r.width / 2, big.r.top + big.r.height / 2) : [],
      underWindowMiddle: stackAt(innerWidth / 2, innerHeight / 2),
      embeds: [...document.querySelectorAll('embed, object')].map((e) => `${e.localName} type=${short(e.type, 40)} ${site(e.src || e.data)}`),
      iframes: [...document.querySelectorAll('iframe, frame')].slice(0, 12).map((f) => {
        const r = f.getBoundingClientRect();
        return `${nameOf(f)} ${site(f.src || 'about:blank')}${f.hasAttribute('srcdoc') ? ' (srcdoc)' : ''}${f.hasAttribute('sandbox') ? ` sandbox="${short(f.getAttribute('sandbox'), 80)}"` : ''} ${Math.round(r.width)}x${Math.round(r.height)}`;
      }),
      shadowRoots: `${open} open, ${closed} closed` + (shadowHosts.length ? ': ' + shadowHosts.join(', ') : ''),
    };
  }

  // The element that counts as a "line" for a piece of text: a whole PDF text layer, else the
  // nearest list line, paragraph, cell or block.
  const lineOf = (el) => (el && (el.closest(PDF_MARK) || el.closest(LINE))) || null;

  // The PDF text piece under a point, found by where the pieces sit. Viewers often keep the mouse
  // off their text (a layer on top, or pieces that ignore the mouse), so asking the browser what
  // is under the mouse gives the whole page instead.
  function pdfRunAt(x, y) {
    for (const layer of document.querySelectorAll(PDF_MARK)) {
      const box = layer.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
      let near = null;
      for (const run of layerRuns(layer)) {
        const r = run.getBoundingClientRect();
        if (y < r.top - 1 || y > r.bottom + 1) continue;
        if (x >= r.left - 1 && x <= r.right + 1) return run;
        const d = x < r.left ? r.left - x : x - r.right;   // on that line, the closest piece
        if (d < r.height && (!near || d < near.d)) near = { run, d };
      }
      if (near) return near.run;
    }
    return null;
  }

  // The text spot under a point ({ node, offset }), like the browser's caret position; inside PDF
  // text it is worked out from the piece's position.
  function caretAt(pt) {
    if (!pt) return null;
    const run = document.querySelector(PDF_MARK) && pdfRunAt(pt.x, pt.y);
    let r = null;
    try { r = typeof document.caretRangeFromPoint === 'function' ? document.caretRangeFromPoint(pt.x, pt.y) : null; } catch { r = null; }
    if (run && !(r && run.contains(r.startContainer) && r.startContainer.nodeType === Node.TEXT_NODE)) {
      const walker = document.createTreeWalker(run, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      if (!node) return null;
      const b = run.getBoundingClientRect();
      const share = b.width ? Math.min(1, Math.max(0, (pt.x - b.left) / b.width)) : 0;
      return { node, offset: Math.min(node.nodeValue.length, Math.round(share * node.nodeValue.length)) };
    }
    return r ? { node: r.startContainer, offset: r.startOffset } : null;
  }

  // ---------------------------------------------------------------- PDF templates

  // A PDF template reads values from a PDF's text (mapping.pdfTemplates; see the guide). The text
  // comes from the page's PDF text layers (PDF.js pages, FieldBridge's own viewer) or, for previews
  // that keep it out of the page (Outlook draws pictures of the pages), by selecting all and
  // copying, the way Ctrl+A, Ctrl+C would. That needs a click or a key press: the "Read PDF text"
  // button over the preview, its shortcut, or clicking the PDF in Pick source.
  const PDF_PREVIEW = '[class*="pdfviewer" i], [class*="pdfcontent" i], [class*="pdf-viewer" i], [class*="pdfpreview" i], [class*="pdf-preview" i]';
  // text: the PDF text read in this frame; preview / key: the preview it was copied from and what
  // it showed then (null for text layers); chosen: a template picked by hand for that text.
  const pdf = { text: '', preview: null, key: '', chosen: null, busy: false, tried: null };
  const pdfTemplateNames = () => Object.keys(mapping.pdfTemplates || {});

  // A text layer's text with the line breaks FieldBridge added (innerText would put every placed piece on a line of its own).
  function layerText(layer) {
    let out = '';
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) out += n.nodeValue;
      else if (n.localName === 'br') out += '\n';
    }
    return out;
  }

  // The PDF text this page shows as text: its form fields (FieldBridge's viewer lists them), then each page.
  function layersText() {
    if (!document.body || !tidyPdfText()) return '';
    const fields = document.querySelector('[data-fb-pdf-fields]');
    const parts = fields && isVisible(fields) ? [fields.innerText] : [];
    for (const l of document.querySelectorAll(PDF_MARK)) {
      if (!l.parentElement || !l.parentElement.closest(PDF_MARK)) parts.push(layerText(l));
    }
    return parts.join('\n').trim() ? parts.join('\n') : '';
  }

  // A shown PDF preview that keeps its text out of the page: a PDF viewer box with big pictures and no text.
  function findPdfPreview() {
    if (!document.body || !readsPdfs()) return null;
    for (const box of document.querySelectorAll(PDF_PREVIEW)) {
      if (box.parentElement && box.parentElement.closest(PDF_PREVIEW)) continue;   // the outermost one
      if (!isVisible(box)) continue;
      const big = [...box.querySelectorAll('canvas, img')].some((p) => { const r = p.getBoundingClientRect(); return r.width > 150 && r.height > 150; });
      if (!big) continue;
      const layer = box.querySelector(PDF_MARK + ', ' + PDF_LAYER);
      if (layer && /[\p{L}\p{N}]/u.test(layer.textContent)) continue;   // its text is in the page: read directly
      return box;
    }
    return null;
  }

  // What the preview shows, to notice another PDF in the same box.
  function previewKey(box) {
    const img = box.querySelector('img[src]');
    const pages = box.querySelectorAll('canvas, img').length;
    return (img ? img.getAttribute('src').slice(0, 200) : '') + '|' + pages;
  }

  const pdfInFrame = () => !!(findPdfPreview() || layersText());

  // Is the point on a PDF (its text layer or a preview)?
  function pdfAtPoint(x, y) {
    const inside = (el) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };
    if (tidyPdfText() && [...document.querySelectorAll(PDF_MARK)].some(inside)) return true;
    const box = findPdfPreview();
    return !!box && inside(box);
  }

  // The PDF text to read templates from right now: the text layers, or text copied from the
  // preview while that preview still shows the same PDF.
  function currentPdfText() {
    if (!readsPdfs()) return '';
    const fromLayers = layersText();
    if (fromLayers) return fromLayers;
    if (!pdf.text) return '';
    if (pdf.preview && (!pdf.preview.isConnected || previewKey(pdf.preview) !== pdf.key)) { pdf.text = ''; return ''; }
    return pdf.text;
  }

  // The template that reads this text: one chosen by hand for it, else the first whose words fit.
  function pdfTemplateOf(text) {
    if (pdf.chosen && pdf.chosen.text === text && mapping.pdfTemplates[pdf.chosen.template]) return pdf.chosen.template;
    return Lib.pdfTemplateFor(mapping, text);
  }

  function pdfValuesNow() {
    if (!settings.captureEnabled || !pdfTemplateNames().length) return {};
    const text = currentPdfText();
    const name = text && pdfTemplateOf(text);
    return name ? Lib.readPdfTemplate(mapping.pdfTemplates[name], text) : {};
  }

  // A key press with Ctrl, as the page's own handlers see it.
  function sendCtrlKey(el, key, code, keyCode) {
    for (const type of ['keydown', 'keyup']) {
      const e = new KeyboardEvent(type, { key, code, ctrlKey: true, bubbles: true, cancelable: true, composed: true, view: window });
      for (const k of ['keyCode', 'which']) { try { Object.defineProperty(e, k, { get: () => keyCode }); } catch { /* read-only */ } }
      el.dispatchEvent(e);
    }
  }

  async function clipboardText() {
    const r = await send({ type: 'clipboard', op: 'read' });
    return r.ok ? String(r.result ?? '') : null;
  }

  // Copies the preview's text the way Ctrl+A, Ctrl+C on it would, and catches it: from the copy
  // event, from a selection in the page, or from the clipboard (only if it changed). What was on
  // the clipboard before is put back. '' when nothing came.
  async function copyPdfText(box) {
    const before = await clipboardText();
    let caught = '';
    const onCopy = (e) => {
      try { const t = e.clipboardData && e.clipboardData.getData('text/plain'); if (t && t.trim()) caught = t; } catch { /* not readable */ }
    };
    window.addEventListener('copy', onCopy);   // on window: after the page's own copy handler
    const had = document.activeElement;
    const spot = box.querySelector('[class*="pagetext" i][tabindex]') || box.querySelector('[tabindex]:not([tabindex="-1"])')
      || box.querySelector('[tabindex]') || box;
    try {
      try { spot.focus({ preventScroll: true }); } catch { /* not focusable */ }
      const at = box.contains(document.activeElement) ? document.activeElement : spot;
      sendCtrlKey(at, 'a', 'KeyA', 65);
      await pause(150);
      const sel = window.getSelection();
      if (sel && sel.rangeCount && box.contains(sel.anchorNode) && String(sel).trim().length > 10) caught = String(sel);
      if (!caught) { sendCtrlKey(at, 'c', 'KeyC', 67); await pause(250); }
      if (!caught) { try { document.execCommand('copy'); } catch { /* not allowed */ } await pause(150); }
      if (!caught && before !== null) {
        const after = await clipboardText();
        if (after && after.trim() && after !== before) caught = after;
      }
    } finally {
      window.removeEventListener('copy', onCopy);
      try { if (box.contains(window.getSelection()?.anchorNode)) window.getSelection().removeAllRanges(); } catch { /* none */ }
      try { if (had && had !== document.activeElement && had.focus) had.focus({ preventScroll: true }); } catch { /* gone */ }
      try { if (document.activeElement === spot && had !== spot) spot.blur(); } catch { /* gone */ }
    }
    if (caught && before !== null) {
      const now = await clipboardText();
      if (now !== before) await send({ type: 'clipboard', op: 'write', text: before });
    }
    return caught.replace(/\r\n?/g, '\n');
  }

  // Reads the PDF in this frame. panel: always show the PDF panel (else only when no template fits).
  // clipboard: take what is on the clipboard (the user copied it). Returns false when there is no PDF here.
  async function readPdfHere({ panel = false, clipboard = false } = {}) {
    if (pdf.busy) return true;
    const fromLayers = clipboard ? '' : layersText();
    if (fromLayers) {
      pdf.text = fromLayers; pdf.preview = null; pdf.key = '';
      afterPdfRead(panel);
      return true;
    }
    const box = findPdfPreview();
    if (!box && !clipboard) return false;
    pdf.busy = true;
    showPdfPanel('wait');
    try {
      let text = '';
      if (clipboard) { const t = await clipboardText(); text = t && t.trim() ? t.replace(/\r\n?/g, '\n') : ''; }
      else text = await copyPdfText(box);
      pdf.tried = box;
      if (!text.trim()) { showPdfPanel('fail'); return true; }
      pdf.text = text;
      pdf.preview = box;
      pdf.key = box ? previewKey(box) : '';
      afterPdfRead(panel);
    } catch (e) {
      showPdfPanel('fail');
      $('.pp-err').textContent = String((e && e.message) || e);
    } finally {
      pdf.busy = false;
    }
    return true;
  }

  // Text read: send the template's values, and show the panel (or just say what was read).
  function afterPdfRead(panel) {
    const name = pdfTemplateOf(pdf.text);
    if (settings.captureEnabled) { updateActivity(); scheduleCapture(); }
    if (panel || !name) { showPdfPanel('main'); return; }
    hidePdfPanel();
    const got = Object.values(Lib.readPdfTemplate(mapping.pdfTemplates[name], pdf.text)).filter((v) => v !== null).length;
    toast(`PDF read with the template "${name}": ${got} value${got === 1 ? '' : 's'}${settings.captureEnabled ? ' sent' : ' (capturing is off)'}.`);
    watchPdfPreview();
  }

  // Every second: the "Read PDF text" button over a preview that keeps its text out of the page.
  // On a page where looking takes long, less often (at most 2% of the time, at least every 10 s).
  let pdfLookNext = 0;
  function watchPdfPreview() {
    if (dead || document.hidden) return;
    const start = performance.now();
    if (settings.pdfButton !== false && !picker.active && start < pdfLookNext) return;
    const box = settings.pdfButton === false || picker.active ? null : findPdfPreview();
    const end = performance.now();
    pdfLookNext = end + Math.min(10000, (end - start) * 50) - 100;   // (it is asked once a second)
    if (!box) { if (ui.root) $('.pdfbtn').style.display = 'none'; return; }
    ensureUi();
    const btn = $('.pdfbtn');
    const r = box.getBoundingClientRect();
    const read = pdf.preview === box && pdf.text && previewKey(box) === pdf.key;
    const name = read && pdfTemplateOf(pdf.text);
    btn.textContent = read ? (name ? `PDF: ${name} ✓` : 'PDF read: choose a template') : 'Read PDF text';
    btn.classList.toggle('done', !!name);
    const keys = settings.shortcuts && settings.shortcuts.readPdf;
    btn.title = (read ? 'Show what FieldBridge read from this PDF' : 'Read this PDF\'s text with FieldBridge (it selects all and copies; nothing leaves this computer)')
      + (keys ? ` — shortcut: ${keys}` : '');
    btn.style.display = 'block';
    btn.style.top = Math.max(4, Math.min(window.innerHeight - 40, r.top + 8)) + 'px';
    btn.style.right = Math.max(4, window.innerWidth - Math.min(window.innerWidth, r.right) + 8) + 'px';
  }

  // "Read the preview the first time I click on it" (Options): the click allows the copy.
  document.addEventListener('click', (e) => {
    if (dead || picker.active || !settings.pdfReadOnClick || isOurs(e)) return;
    const box = findPdfPreview();
    if (!box || !box.contains(e.target) || pdf.busy) return;
    if ((pdf.preview === box && pdf.key === previewKey(box) && pdf.text) || pdf.tried === box) return;
    readPdfHere({});
  }, true);

  // ---- the PDF panel

  const pp = { rows: [], pick: null, occurrence: 1, making: false };   // making: "New template…" is chosen

  function setupPdfPanel() {
    $('.pdfbtn').addEventListener('click', () => {
      const box = findPdfPreview();
      if (box && pdf.preview === box && pdf.text && previewKey(box) === pdf.key) showPdfPanel('main');
      else readPdfHere({});
    });
    $('.pp-close').addEventListener('click', hidePdfPanel);
    $('.pdfpanel').addEventListener('keydown', (e) => { if (e.key === 'Escape') hidePdfPanel(); });
    $('.pp-retry').addEventListener('click', () => readPdfHere({ panel: true }));
    $('.pp-clip').addEventListener('click', () => readPdfHere({ panel: true, clipboard: true }));
    $('.pp-tpl').addEventListener('change', () => {
      const v = $('.pp-tpl').value;
      pp.making = v === '__new__';
      if (!pp.making) pdf.chosen = { text: pdf.text, template: v };
      pp.pick = null;
      renderPdfPanel();
      scheduleCapture();
    });
    $('.pp-create').addEventListener('click', createPdfTemplate);
    $('.pp-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') createPdfTemplate(); });
    $('.pp-makefit').addEventListener('click', makeTemplateFit);
    $('.pp-lines').addEventListener('click', onPdfWordClick);
    for (const sel of ['.pp-label', '.pp-until']) $(sel).addEventListener('input', () => { pp.occurrence = 1; updatePdfPreview(); });
    $('.pp-anywhere').addEventListener('change', () => { pp.occurrence = 1; updatePdfPreview(); });
    for (const sel of ['.pp-sname', '.pp-label', '.pp-until']) {
      $(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); savePdfSource(); } });
    }
    $('.pp-cancel').addEventListener('click', () => { pp.pick = null; renderPdfPanel(); });
    $('.pp-save').addEventListener('click', savePdfSource);
  }

  // what: 'wait' (reading), 'fail' (nothing came), 'main' (the text and its template).
  function showPdfPanel(what) {
    ensureUi();
    raiseUi();
    $('.pdfpanel').hidden = false;
    $('.pp-wait').hidden = what !== 'wait';
    $('.pp-fail').hidden = what !== 'fail';
    $('.pp-main').hidden = what !== 'main';
    $('.pp-err').textContent = '';
    if (what === 'main') { pp.pick = null; pp.making = false; renderPdfPanel(); } else $('.pp-count').textContent = '';
  }

  function hidePdfPanel() {
    if (ui.root) $('.pdfpanel').hidden = true;
    pp.pick = null;
  }

  // The template the panel shows: chosen in its list ('' = none, '__new__' = making one).
  function panelTemplate() {
    if (pdf.chosen && pdf.chosen.text === pdf.text) {
      return pdf.chosen.template === '' || mapping.pdfTemplates[pdf.chosen.template] ? pdf.chosen.template : '';
    }
    return Lib.pdfTemplateFor(mapping, pdf.text) || (pdfTemplateNames().length ? '' : '__new__');
  }

  // The first words of the PDF, as a suggestion for "starts with".
  const firstWords = (text, max = 60) => {
    const t = normalize(String(text).split('\n').map(normalize).filter(Boolean).slice(0, 2).join(' '));
    return t.length > max ? t.slice(0, max).replace(/\s+\S*$/, '') : t;
  };

  function renderPdfPanel() {
    const text = pdf.text;
    pp.rows = Lib.pdfRows(text);
    $('.pp-count').textContent = `(${pp.rows.length} line${pp.rows.length === 1 ? '' : 's'})`;
    const names = pdfTemplateNames();
    const current = pp.making ? '__new__' : panelTemplate();
    const sel = $('.pp-tpl');
    sel.textContent = '';
    const add = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; sel.append(o); };
    add('', names.length ? '— choose a template —' : '— no templates yet —');
    for (const n of names) add(n, n + (Lib.pdfTemplateFits(mapping.pdfTemplates[n], text) ? '  ✓ fits this PDF' : ''));
    add('__new__', 'New template…');
    sel.value = current;

    const fit = $('.pp-fit');
    const tpl = current && current !== '__new__' ? mapping.pdfTemplates[current] : null;
    const fits = tpl && Lib.pdfTemplateFits(tpl, text);
    $('.pp-fitrow').hidden = !tpl || fits;
    if (current === '__new__') {
      fit.textContent = 'Name the new template and say which PDFs it is for.';
      fit.className = 'lookup pp-fit';
    } else if (!tpl) {
      fit.textContent = names.length ? 'No template fits this PDF. Choose one to read it with, or make a new one.' : 'There are no PDF templates yet: make one with "New template…".';
      fit.className = 'lookup pp-fit warn';
    } else if (fits) {
      fit.textContent = `This template fits this PDF${tpl.startsWith ? ` (it starts with "${tpl.startsWith}")` : ''}${tpl.contains ? `${tpl.startsWith ? ' and' : ' (it'} contains "${tpl.contains}")` : ''}.`;
      fit.className = 'lookup pp-fit good';
    } else {
      fit.textContent = 'Chosen by hand: its words don\'t fit this PDF, so it reads only this one.';
      fit.className = 'lookup pp-fit warn';
    }
    const box = $('.pp-new');
    box.hidden = current !== '__new__';
    if (!box.hidden && !$('.pp-starts').value) $('.pp-starts').value = firstWords(text);

    // The values the template reads, and where they are in the text.
    const vals = $('.pp-values');
    vals.textContent = '';
    const hits = [];
    if (tpl) {
      const entries = Object.entries(tpl.sources || {});
      if (!entries.length) vals.append(Object.assign(document.createElement('div'), { className: 'help', textContent: 'This template has no values yet.' }));
      for (const [name, src] of entries) {
        const hit = Lib.readPdfSource(pp.rows, src);
        if (hit) hits.push(hit);
        const row = document.createElement('div');
        row.className = 'pp-val';
        const b = document.createElement('b');
        b.textContent = name;
        const v = document.createElement('span');
        if (!hit) { v.textContent = 'not in this PDF'; v.className = 'miss'; } else v.textContent = hit.value === '' ? '(empty)' : hit.value;
        row.append(b, v);
        vals.append(row);
      }
    }
    $('.pp-linehelp').hidden = !tpl;
    $('.pp-sent').textContent = !tpl ? '' : settings.captureEnabled ? 'Its values are sent to FieldBridge as they are read.' : 'Capturing is off in this browser: values are not sent.';

    // The text, word by word (click one to add it).
    const lines = $('.pp-lines');
    lines.textContent = '';
    pp.rows.forEach((cells, r) => {
      const line = document.createElement('div');
      line.className = 'pp-line';
      cells.forEach((cell, c) => {
        const span = document.createElement('span');
        span.className = 'pp-cell';
        let at = 0;
        for (const part of cell.split(/(\s+)/)) {
          if (!part) continue;
          if (/^\s+$/.test(part)) { span.append(part); at += part.length; continue; }
          const w = document.createElement('span');
          w.className = 'pp-w';
          w.dataset.r = r; w.dataset.c = c; w.dataset.at = at;
          if (hits.some((h) => h.row === r && h.cell === c && at >= h.at)) w.classList.add('hit');
          if (pp.pick && pp.pick.row === r && pp.pick.cell === c && at >= pp.pick.at) w.classList.add('chosen');
          w.textContent = part;
          span.append(w);
          at += part.length;
        }
        line.append(span);
      });
      lines.append(line);
    });
    $('.pp-add').hidden = !pp.pick || !tpl;
    if (pp.pick && tpl) updatePdfPreview();
  }

  const LABEL_TAIL = /[\s\-–—:?=>|#№*.]+$/;
  const PDF_MARKER_RE = /^\s*(?:\(?(?:\d{1,3}|[a-zA-Z]|[ivxlcdmIVXLCDM]{1,6})[.)]|[•·◦▪▫‣⁃●○■□*§–—-])\s+/;
  const camelName = (s) => {
    const words = String(s).normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 4);
    return words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join('') || 'value';
  };

  // A word in the panel's text was clicked: work out its label (the words before it), and offer to add it.
  function onPdfWordClick(e) {
    const w = e.target.closest && e.target.closest('.pp-w');
    if (!w) return;
    const tplName = pp.making ? '' : panelTemplate();
    if (!tplName || tplName === '__new__') {
      $('.pp-err').textContent = 'Choose a template first (or make one), then click the value again.';
      return;
    }
    $('.pp-err').textContent = '';
    const r = +w.dataset.r, c = +w.dataset.c, at = +w.dataset.at;
    const cell = pp.rows[r][c];
    const before = cell.slice(0, at);
    let label = before.replace(PDF_MARKER_RE, '').replace(LABEL_TAIL, '').trim();
    let anywhere = false;
    if (!label) {
      // The label stands alone before the value: the piece before it, or the line before.
      const prev = c > 0 ? pp.rows[r][c - 1] : r > 0 ? pp.rows[r - 1][pp.rows[r - 1].length - 1] : '';
      label = prev.replace(PDF_MARKER_RE, '').replace(LABEL_TAIL, '').trim();
    } else if (!/[-–—:?=>|#№]\s*$/.test(before) || label.length > 40) {
      // No separator after the words (a sentence): the words anywhere in a line, the last few before the value.
      anywhere = true;
      label = label.split(/\s+/).slice(-3).join(' ');
    }
    pp.pick = { row: r, cell: c, at };
    const tpl = mapping.pdfTemplates[tplName];
    const same = Object.entries(tpl.sources || {}).find(([, s]) => Lib.normLabel(s.label || s.after || '') === Lib.normLabel(label));
    $('.pp-sname').value = same ? same[0] : camelName(label);
    $('.pp-label').value = label;
    $('.pp-anywhere').checked = anywhere;
    $('.pp-until').value = same && same[1].until ? same[1].until : '';
    const names = $('#pp-names') || ui.root.getElementById('pp-names');
    names.textContent = '';
    for (const n of Lib.allSourceNames(mapping)) { const o = document.createElement('option'); o.value = n; names.append(o); }
    // The same words earlier in the text: say which time they appear.
    pp.occurrence = 1;
    const src = pdfDraft();
    for (let k = 1; k <= 9; k++) {
      const hit = Lib.readPdfSource(pp.rows, { ...src, occurrence: k });
      if (!hit) break;
      if (hit.row === r && hit.cell === c) { pp.occurrence = k; break; }
      if (hit.row > r) break;
    }
    renderPdfPanel();
    $('.pp-sname').focus();
    $('.pp-sname').select();
  }

  // The source the add form describes now.
  function pdfDraft() {
    const words = $('.pp-label').value.trim();
    const src = $('.pp-anywhere').checked ? { after: words } : { label: words };
    const until = $('.pp-until').value.trim();
    if (until) src.until = until;
    if (pp.occurrence > 1) src.occurrence = pp.occurrence;
    return src;
  }

  function updatePdfPreview() {
    const prev = $('.pp-preview');
    const src = pdfDraft();
    const hit = (src.label || src.after) ? Lib.readPdfSource(pp.rows, src) : null;
    prev.textContent = !hit ? 'Not found with these words.' : hit.value === '' ? '(empty)' : hit.value;
    prev.classList.toggle('dim', !hit);
  }

  async function savePdfSource() {
    const tplName = panelTemplate();
    const name = $('.pp-sname').value.trim();
    const src = pdfDraft();
    if (!name || /[{}]/.test(name)) { $('.pp-err').textContent = 'Give the value a name (without { or }).'; return; }
    if (!src.label && !src.after) { $('.pp-err').textContent = 'Enter the label text (the words before the value).'; return; }
    const r = await send({ type: 'upsertPdfTemplate', template: tplName, sourceName: name, source: src });
    if (!r.ok) { $('.pp-err').textContent = r.error; return; }
    applyMapping(r.result);
    pp.pick = null;
    renderPdfPanel();
    scheduleCapture();
    toast(`Saved "${name}" in the PDF template "${tplName}".`);
  }

  async function createPdfTemplate() {
    const name = $('.pp-name').value.trim();
    const fits = { startsWith: $('.pp-starts').value.trim(), contains: $('.pp-contains').value.trim() };
    if (!name) { $('.pp-err').textContent = 'Give the template a name.'; return; }
    if (mapping.pdfTemplates[name]) { $('.pp-err').textContent = `There is already a template named "${name}".`; return; }
    const r = await send({ type: 'upsertPdfTemplate', template: name, fits });
    if (!r.ok) { $('.pp-err').textContent = r.error; return; }
    applyMapping(r.result);
    $('.pp-err').textContent = '';
    $('.pp-name').value = '';
    $('.pp-starts').value = '';
    $('.pp-contains').value = '';
    pdf.chosen = { text: pdf.text, template: name };
    pp.making = false;
    renderPdfPanel();
    scheduleCapture();
  }

  // "Use this template for PDFs that start like this one": add this PDF's first words to its "starts with".
  async function makeTemplateFit() {
    const name = panelTemplate();
    const tpl = mapping.pdfTemplates[name];
    if (!tpl) return;
    const words = firstWords(pdf.text);
    const startsWith = tpl.startsWith ? `${tpl.startsWith} | ${words}` : words;
    const r = await send({ type: 'upsertPdfTemplate', template: name, fits: { startsWith } });
    if (!r.ok) { $('.pp-err').textContent = r.error; return; }
    applyMapping(r.result);
    renderPdfPanel();
  }

  // ---------------------------------------------------------------- where a value ends ("until")

  // Where the value just read starts on the page ({ node, offset }); set while reading a line.
  let valueStart = null;
  const BLOCK_SELECTOR = 'div, p, li, tr, td, th, dd, dt, h1, h2, h3, h4, h5, h6, blockquote, pre, section, article, header, footer, table';

  // The page's text from a point on, in reading order, up to the first of the "until" words
  // (several with |; the earliest one on the page wins). Line breaks are kept. null when none of
  // them comes within a few thousand characters (then the value stops at the end of its line).
  function readUntil(start, until, dropNotes, max = 5000) {
    if (!start || !start.node || !document.body) return null;
    const hidden = (n) => n.nodeType === Node.ELEMENT_NODE && (SKIP_TAGS.has(n.localName)
      || (typeof n.checkVisibility === 'function' && !n.checkVisibility({ visibilityProperty: true })));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      { acceptNode: (n) => (hidden(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    let out = '';
    let lastBlock = null;
    const addText = (n, from) => {
      const parent = n.parentElement;
      if (!parent) return;
      const block = parent.closest(PDF_MARK) || parent.closest(BLOCK_SELECTOR);
      if (lastBlock && block !== lastBlock && !out.endsWith('\n')) out += '\n';
      lastBlock = block;
      if (dropNotes && parent.closest('i, em')) return;
      const t = n.nodeValue.slice(from);
      out += keepsNewlines(parent) ? t : t.replace(/\s+/g, ' ');
    };
    walker.currentNode = start.node;
    if (start.node.nodeType === Node.TEXT_NODE) addText(start.node, start.offset || 0);
    let n;
    while (out.length < max && (n = walker.nextNode())) {
      if (n.nodeType === Node.TEXT_NODE) addText(n, 0);
      else if (n.localName === 'br') out += '\n';
    }
    let cut = -1;
    for (const one of labelChoices(until)) {
      const re = phrasePattern(one);
      let at = -1;
      if (re) { re.lastIndex = 0; const m = re.exec(out); if (m) at = m.index; }
      // Typed exactly (with its dashes or stars, "--- end of notes"), it also counts from its first character.
      const exact = out.toLowerCase().indexOf(one.toLowerCase());
      if (exact >= 0 && (at < 0 || exact < at)) at = exact;
      if (at >= 0 && (cut < 0 || at < cut)) cut = at;
    }
    if (cut < 0) return null;
    // Lines without a letter or digit (a row of dashes) are left out.
    return out.slice(0, cut).split('\n').map((line) => (dropNotes ? withoutBrackets(line) : normalize(line)))
      .filter((line) => /[\p{L}\p{N}]/u.test(line)).join('\n').replace(/^[\s\-–—:?.,=>#№]+/, '').trim();
  }

  // Raw value of a source element. null = nothing to send.
  function readSource(el, src) {
    const v = sourceText(el, src);
    if (v === '' && !src.allowEmpty) return null;
    return v;
  }

  const FILLABLE = 'input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]),textarea,select,[contenteditable=""],[contenteditable="true"]';
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'option', 'select', 'textarea', 'title']);

  // ---------------------------------------------------------------- the page's text, read once

  // Every text on the page in order, normalized, so that many sources can be looked up in one go:
  //   texts: [{ node, t, at }], t = its letters and digits, at = where t starts in "all"
  //   all:   all of it as one string. Words that are not in it are not on the page.
  //   lines: line element -> its lines of text (worked out when asked for)
  //   byText: t -> its texts
  // "keptText" is kept until something on the page changes (the observer says so), and shared by
  // the sources, clicks, rules and fields. "lines" depend on how the page is laid out, which can
  // change unseen, so they are kept only for one pass over the sources (withPageText).
  let pageText = null;
  let keptText = null;

  function currentPageText() {
    // Changes the observer has seen but not reported yet.
    if (observer && observer.takeRecords().length) onMutations();
    const kept = keptText || step('collect the text', readPageText);
    keptText = observer ? kept : null;    // nobody watches the page: read it again next time
    return { ...kept, lines: new Map() };
  }

  function readPageText() {
    const texts = [];
    const byText = new Map();
    let all = '';
    if (document.body) {
      // With PDF reading off, the text of a PDF shown in the page doesn't count as page text.
      const skip = readsPdfs() ? [] : [...document.querySelectorAll(PDF_LAYER + ', ' + PDF_MARK)];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const t = normLabel(node.nodeValue);
        if (!t || !node.parentElement || SKIP_TAGS.has(node.parentElement.localName)) continue;
        if (skip.length && skip.some((l) => l.contains(node))) continue;
        const entry = { node, t, at: all.length };
        texts.push(entry);
        const same = byText.get(t);
        if (same) same.push(entry); else byText.set(t, [entry]);
        all += t;
      }
    }
    return { texts, all, byText };
  }

  function withPageText(fn) {
    if (pageText) return fn();
    pageText = currentPageText();
    try { return fn(); } finally { pageText = null; }
  }

  // The texts in which these words start, in page order.
  function textsHolding(page, want) {
    const out = [];
    for (let pos = page.all.indexOf(want); pos >= 0; pos = page.all.indexOf(want, pos + 1)) {
      let lo = 0;
      let hi = page.texts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (page.texts[mid].at <= pos) lo = mid; else hi = mid - 1; }
      if (out[out.length - 1] !== page.texts[lo]) out.push(page.texts[lo]);
    }
    return out;
  }

  function linesOf(line, page = pageText) {
    if (!page) return lineSegments(line);
    if (!page.lines.has(line)) page.lines.set(line, lineSegments(line));
    return page.lines.get(line);
  }

  // ---------------------------------------------------------------- locating by label

  // Elements whose whole text normalizes to `want` (e.g. "First and<br>Last Name:"). Walks text
  // nodes, which is cheap, and only checks elements whose text could still be the label.
  function* textLabelElements(want) {
    if (!want || !document.body) return;
    const page = pageText || currentPageText();
    if (!page.all.includes(want)) return;
    const seen = new Set();
    const starts = [];   // the texts the label can begin with, in page order
    for (let n = 1; n <= want.length; n++) starts.push(...(page.byText.get(want.slice(0, n)) || []));
    starts.sort((a, b) => a.at - b.at);
    for (const { node } of starts) {
      let el = node.parentElement;
      for (let depth = 0; el && el !== document.body && depth < 4; depth++, el = el.parentElement) {
        if (seen.has(el)) break;
        seen.add(el);
        if (SKIP_TAGS.has(el.localName)) break;
        const full = normLabel(el.textContent);
        if (full === want) { yield el; break; }
        if (!want.startsWith(full)) break;   // grew past the label; a parent can't match either
      }
    }
  }

  // First visible fillable field after `el`, looking in the next few ancestors.
  function fieldAfter(el) {
    let box = el.parentElement;
    for (let i = 0; box && i < 4; i++, box = box.parentElement) {
      for (const f of box.querySelectorAll(TARGETABLE)) {
        if ((el.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING) && isVisible(f)) return f;
      }
    }
    return null;
  }

  function controlOfLabel(lab) {
    if (lab.control) return lab.control;
    if (lab.htmlFor) {
      // <label for> can name the field's box rather than the field (PrimeNG: <p-select id="Location">)
      const byId = document.getElementById(lab.htmlFor);
      const inner = byId && controlIn(byId);
      if (inner) return inner;
    }
    return fieldBeside(lab) || fieldAfter(lab);
  }

  // A dropdown that is not a form field: an element with role="combobox" (PrimeNG's p-select,
  // and others) that opens a list of options to click.
  const COMBO = '[role="combobox"]:not(input):not(textarea):not(select)';
  const TARGETABLE = FILLABLE + ', ' + COMBO;
  const isCombo = (el) => el instanceof Element && safeMatches(el, COMBO);

  // The element itself when it can be filled, else the first field inside it.
  function controlIn(el) {
    if (safeMatches(el, TARGETABLE)) return el;
    return [...el.querySelectorAll(TARGETABLE)].find(isVisible) || null;
  }

  // The one field in a small box that holds just this label and that field, in either order
  // (a "float label" comes after its field). null when the box holds more labels or fields.
  function fieldBeside(lab) {
    let box = lab.parentElement;
    for (let i = 0; box && i < 2; i++, box = box.parentElement) {
      if (box.querySelectorAll('label').length > 1) return null;
      const inside = [...box.querySelectorAll(TARGETABLE)].filter(isVisible);
      if (inside.length === 1) return inside[0];
      if (inside.length > 1) return null;
    }
    return null;
  }

  // The label of a field the same way, from the field's side: one <label> in a small box with it.
  function labelBeside(el) {
    let box = el.parentElement;
    for (let i = 0; box && i < 3; i++, box = box.parentElement) {
      const labels = box.querySelectorAll('label');
      if (labels.length > 1) return null;
      if (labels.length === 1) {
        const fields = [...box.querySelectorAll(TARGETABLE)].filter(isVisible);
        return fields.length === 1 ? labels[0] : null;
      }
    }
    return null;
  }

  // Target field by label text: <label> elements first, then aria-label / placeholder / title /
  // aria-labelledby on the fields, then any text right before a field. Only visible fields count.
  function findTargetByLabel(label, occurrence = 1) {
    const choices = String(label ?? '').split('|').map((x) => x.trim()).filter(Boolean);
    if (choices.length > 1) {   // several labels: the first one found is used, in the order written
      for (const one of choices) {
        const found = findTargetByLabel(one, occurrence);
        if (found) return found;
      }
      return null;
    }
    const want = normLabel(label);
    if (!want) return null;
    const nth = Math.max(1, parseInt(occurrence, 10) || 1);
    const used = new Set();
    let count = 0;
    const take = (el) => {
      if (!el || used.has(el) || !isVisible(el)) return false;
      used.add(el);
      return ++count >= nth;
    };

    // Labels with exactly this text first, then labels that start with it and go on after a
    // separator: "Chief Complaint - 23/32" (a live character count) for "Chief Complaint".
    const labels = [...document.querySelectorAll('label')];
    const exact = labels.filter((lab) => normLabel(labelText(lab)) === want);
    const longer = labels.filter((lab) => !exact.includes(lab) && labelEndIn(labelText(lab), want) >= 0);
    for (const lab of [...exact, ...longer]) {
      const ctl = controlOfLabel(lab);
      if (take(ctl)) return ctl;
    }
    for (const el of document.querySelectorAll(FILLABLE)) {
      const names = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('title')];
      const ids = el.getAttribute('aria-labelledby');
      if (ids) names.push(ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '));
      if (names.some((n) => n && normLabel(n) === want) && take(el)) return el;
    }
    for (const el of textLabelElements(want)) {
      if (el.localName === 'label') continue;   // already handled above
      const f = fieldAfter(el);
      if (take(f)) return f;
    }
    return null;
  }

  // The value that belongs to a label element: its control, or the next element with content
  // (looking at following siblings, then the parents' following siblings).
  function valueAfterLabel(lab) {
    if (lab.localName === 'label' && lab.control) return lab.control;
    if (lab.localName === 'label' && lab.htmlFor) {
      // <label for> naming a menu's box (PrimeNG: <p-select id="Location">): the menu in it.
      const byId = document.getElementById(lab.htmlFor);
      const inner = byId && controlIn(byId);
      if (inner) return inner;
    }
    if (textFollowsOnLine(lab)) return null;   // the value is plain text on the same line: read the line
    let el = lab;
    for (let i = 0; el && el !== document.body && i < 4; i++, el = el.parentElement) {
      for (let sib = el.nextElementSibling; sib; sib = sib.nextElementSibling) {
        if (!isVisible(sib)) continue;
        if (isFormField(sib)) return sib;
        if (readElement(sib)) return sib;
      }
    }
    return null;
  }

  // A label element on its own (a cell, a <label>, a <span>) comes first; failing that, a label at
  // the start of a line of a list or text block: "Callback Number- 555-0100".
  // Several labels can be given, separated by "|" (Phone | Callback number): the first one found
  // on the page is used, in the order written.
  const labelChoices = (label) => String(label ?? '').split('|').map((s) => s.trim()).filter(Boolean);

  function findSourceByLabel(label, occurrence = 1) {
    const choices = labelChoices(label);
    if (choices.length > 1) {
      for (const one of choices) {
        const found = findSourceByLabel(one, occurrence);
        if (found) return found;
      }
      return null;
    }
    const want = normLabel(label);
    if (!want) return null;
    const nth = Math.max(1, parseInt(occurrence, 10) || 1);
    let count = 0;
    let spare = null;   // an empty form field with this label: used only when nothing else has it
    for (const el of textLabelElements(want)) {
      if (!isVisible(el) || el.closest(PDF_MARK)) continue;   // in PDF text, the line decides (below)
      const v = valueAfterLabel(el);
      if (!v) continue;
      if (isWaitingField(v)) { spare = spare || v; continue; }
      if (++count >= nth) return v;
    }
    count = 0;
    for (const line of linesStartingWith(want)) {
      // A form row ("Location:" and its empty box) has no text value of its own: skip it too.
      const field = lineValue(line, want, false) === '' && [...line.querySelectorAll(FILLABLE)].find(isWaitingField);
      if (field) { spare = spare || field; continue; }
      if (++count >= nth) { lineLabels.set(line, want); return line; }
    }
    return spare;
  }

  // A form field with nothing of its own to capture: empty, or holding what FieldBridge filled in.
  // The same label is often also in instructions on that page ("Location: Maple Ridge" in a list
  // beside the form's own Location field); a source reads those instead.
  function isWaitingField(el) {
    if (!(isFormField(el) || el.isContentEditable)) return false;
    const now = currentValueOf(el);
    return String(now).trim() === '' || (lastFilled.has(el) && lastFilled.get(el) === now);
  }

  // ---------------------------------------------------------------- labels inside list lines

  // A line holds its label and its value together, e.g. <li>Callback Number- <b>555-0100</b></li>
  // or <li>Upcoming appointment?<ul><li><b>No</b></li></ul></li>. A line found this way remembers
  // its label here, so reading it gives the text after the label, not the whole line.
  const LINE = 'li, p, dd, dt, td, th, div';
  const NESTED_LIST = 'ul, ol, table';
  const lineLabels = new WeakMap();   // line element -> the label (normalized) it was found by

  // Elements that start a new line of text (an email body is often one <div> of <br> lines, or
  // one <div> / <p> per line).
  const BLOCK_TAGS = new Set(['div', 'p', 'li', 'tr', 'td', 'th', 'dd', 'dt', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'blockquote', 'pre', 'section', 'article', 'header', 'footer', 'hr', 'table', 'tbody']);
  const keepsNewlines = (el) => {
    try { return /^pre/.test(getComputedStyle(el).whiteSpace); } catch { return false; }
  };

  // The text of a line in order, without its nested lists: [{ text, note }] with { brk: true }
  // where a new line starts (<br>, a block element, or a newline in preformatted text);
  // note = inside <i>/<em>.
  function linePieces(line) {
    const out = [];
    const walk = (node, note, pre) => {
      for (const ch of node.childNodes) {
        if (ch.nodeType === Node.TEXT_NODE) {
          if (!pre || !ch.nodeValue.includes('\n')) { out.push({ text: ch.nodeValue, note, node: ch, at: 0 }); continue; }
          let at = 0;
          ch.nodeValue.split('\n').forEach((part, k) => {
            if (k) out.push({ brk: true });
            out.push({ text: part, note, node: ch, at });
            at += part.length + 1;
          });
          continue;
        }
        if (ch.nodeType !== Node.ELEMENT_NODE) continue;
        const tag = ch.localName;
        if (SKIP_TAGS.has(tag) || ch.matches(NESTED_LIST)) continue;
        if (tag === 'br') { out.push({ brk: true }); continue; }
        const block = BLOCK_TAGS.has(tag) && !ch.closest(PDF_MARK);   // PDF pieces are parts of lines
        if (block) out.push({ brk: true });
        walk(ch, note || tag === 'i' || tag === 'em', pre || keepsNewlines(ch));
        if (block) out.push({ brk: true });
      }
    };
    walk(line, false, keepsNewlines(line));
    return out;
  }

  // A list number or bullet typed as text at the start of a line ("1.", "2)", "a)", "iv.", "•", "-"),
  // as in lists pasted from Word into an email. It is skipped when looking for the label.
  const LIST_MARKER = /^\s*(?:\(?(?:\d{1,3}|[a-zA-Z]|[ivxlcdmIVXLCDM]{1,6})[.)]|[•·◦▪▫‣⁃●○■□*§–—-]|o(?=\s))\s+/;
  const markerLength = (text) => { const m = String(text).match(LIST_MARKER); return m ? m[0].length : 0; };

  // The line's pieces split into its lines of text (empty lines left out).
  function lineSegments(line) {
    const segs = [[]];
    for (const p of linePieces(line)) {
      if (p.brk) { if (segs[segs.length - 1].length) segs.push([]); } else segs[segs.length - 1].push(p);
    }
    return segs.filter((seg) => seg.some((p) => p.text.trim()));
  }

  // Is there text right after this element on its own line ("<b>Phone:</b> 555-0100<br>")?
  function textFollowsOnLine(el) {
    for (let n = el.nextSibling; n; n = n.nextSibling) {
      if (n.nodeType === Node.TEXT_NODE) {
        if (n.nodeValue.trim()) return !/^[\s\-–—:?=>|]*$/.test(n.nodeValue);
        continue;
      }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      return false;   // the next element: the usual label-then-value-element case
    }
    return false;
  }

  // Where the label ends in a text that starts with it (ignoring case, spaces and punctuation, like
  // every label), or -1. After the label must come a separator ("-", ":", "?"…), the end, or the
  // end of that piece of text (the value is in the next element, as in "Form Name <b>…</b>"):
  // so "Patient" does not match the line "Patient Name- …". bounds = where each piece ends.
  function labelEndIn(text, want, bounds = []) { return Lib.labelEndIn(text, want, bounds); }

  // The value of a line: the text after its label (without nested lists); if that is empty, the
  // first line of its nested list. null when the line does not start with the label.
  // The text after the label when this line of text starts with it, else null. The value stops
  // at the end of that line of text.
  function segmentValue(pieces, want, dropNotes) {
    const bounds = [];
    pieces.reduce((at, p) => { bounds.push(at + p.text.length); return at + p.text.length; }, 0);
    const text = pieces.map((p) => p.text).join('');
    const skip = markerLength(text);
    const found = labelEndIn(text.slice(skip), want, bounds.map((b) => b - skip));
    if (found < 0) return null;
    return valueFrom(pieces, found + skip, dropNotes);
  }

  // The text of a line of text from a position on (notes left out when asked), tidied.
  function valueFrom(pieces, end, dropNotes) {
    let pos = 0;
    let value = '';
    valueStart = null;
    for (const p of pieces) {
      const start = pos;
      pos += p.text.length;
      if (!valueStart && pos > end && p.node) valueStart = { node: p.node, offset: p.at + Math.max(0, end - start) };
      if (pos <= end || (dropNotes && p.note)) continue;
      value += p.text.slice(Math.max(0, end - start));
    }
    if (!valueStart && pieces.length) {
      const last = pieces[pieces.length - 1];
      if (last.node) valueStart = { node: last.node, offset: last.at + last.text.length };
    }
    return cleanLineValue(value, dropNotes);
  }

  // Where a line of text (or a list line) starts, for "until".
  const startOf = (pieces) => { const p = pieces.find((x) => x.node); return p ? { node: p.node, offset: p.at } : null; };

  // ---------------------------------------------------------------- text after a phrase

  // A phrase as a pattern that, like labels, ignores case, spaces and punctuation: "call back at"
  // also finds "Call-back at" and "callback at". It must not start or end inside a word.
  function phrasePattern(phrase) {
    const chars = [...normLabel(phrase)];
    if (!chars.length) return null;
    return new RegExp('(?<![\\p{L}\\p{N}])' + chars.map(escapeRe).join('[^\\p{L}\\p{N}]*') + '(?![\\p{L}\\p{N}])', 'giu');
  }

  // A source { "after": "call back at" }: the words anywhere in a line of text, and the text after
  // them to the end of that line (or the next line, when they end their line). Several phrases
  // can be given with |, tried in order. Returns { line, value } or null when not on the page.
  function findAfter(phrase, occurrence = 1, dropNotes = false) {
    const nth = Math.max(1, parseInt(occurrence, 10) || 1);
    let count = 0;
    for (const hit of afterMatches(phrase, dropNotes)) if (++count >= nth) return hit;
    return null;
  }

  // Every place the words appear, in page order (for the first phrase of a "|" list that is on
  // the page): { line, seg, value }, seg = the line of text they are in.
  function* afterMatches(phrase, dropNotes = false) {
    const page = pageText || currentPageText();
    let spares = null;   // places that are only a form's own empty field label (used when nothing else is found)
    for (const one of labelChoices(phrase)) {
      const waiting = [];
      let any = false;
      const re = phrasePattern(one);
      if (!re || !document.body) continue;
      const want = normLabel(one);
      const done = new Set();    // lines of text already looked at
      // Only the lines where the words can be, instead of every line of the page.
      const places = textsHolding(page, want).flatMap(({ node }) => {
        const line = lineOf(node.parentElement) || node.parentElement;
        if (!line || !isVisible(line)) return [];
        const segs = linesOf(line, page);
        // Preformatted text holds several lines in one piece: look at each of them.
        return segs.map((seg, k) => ({ line, segs, k })).filter(({ k }) => segs[k].some((p) => p.node === node));
      });
      for (const { line, segs, k } of places) {
        if (done.has(segs[k])) continue;
        done.add(segs[k]);
        const text = segs[k].map((p) => p.text).join('');
        if (!normLabel(text).includes(want)) continue;
        for (const m of text.matchAll(re)) {
          let value = valueFrom(segs[k], m.index + m[0].length, dropNotes).replace(/^[#№]\s*/, '');
          const next = segs[k + 1];
          if (!value && next && !looksLikeLabelLine(next)) {
            value = cleanLineValue(next.filter((p) => !(dropNotes && p.note)).map((p) => p.text).join(''), dropNotes);
            valueStart = startOf(next);
          }
          const hit = { line, seg: segs[k], value, start: valueStart };
          if (!value && [...line.querySelectorAll(FILLABLE)].some(isWaitingField)) { waiting.push(hit); continue; }
          any = true;
          yield hit;
        }
      }
      if (any) return;
      if (!spares && waiting.length) spares = waiting;
    }
    if (spares) yield* spares;
  }

  // A line of text that looks like another "Label: value" line (not a value of its own).
  const looksLikeLabelLine = (seg) => /^[^:]{1,40}:(\s|$)/.test(normalize(seg.map((p) => p.text).join('')));

  function lineValue(line, want, dropNotes) {
    const segs = linesOf(line);
    const k = segs.findIndex((seg) => segmentValue(seg, want, dropNotes) !== null);
    if (k < 0) return null;
    const value = segmentValue(segs[k], want, dropNotes);
    if (value) return value;
    // The label alone on its line of text, the value on the next one ("Pharmacy:" then "Main St").
    const next = segs[k + 1];
    if (next && !looksLikeLabelLine(next)) {
      valueStart = startOf(next);
      return cleanLineValue(next.filter((p) => !(dropNotes && p.note)).map((p) => p.text).join(''), dropNotes);
    }
    const inner = [...line.querySelectorAll(NESTED_LIST)].find((l) => l.closest(LINE) === line || l.parentElement === line);
    const first = inner && inner.querySelector('li, td');
    if (!first) return '';
    valueStart = { node: first, offset: 0 };
    return cleanLineValue(linePieces(first).filter((p) => !(dropNotes && p.note)).map((p) => p.text).join(''), dropNotes);
  }

  // Drops the separator after the label ("- ", ": ", "? ") and extra spaces; notes in brackets too.
  function cleanLineValue(s, dropNotes) {
    let v = dropNotes ? withoutBrackets(s) : normalize(s);
    return v.replace(/^[\s\-–—:?.=>]+/, '').trim();
  }

  // Visible lines that start with the label, in page order (the innermost line for each).
  function linesStartingWith(want) {
    const out = [];
    if (!want || !document.body) return out;
    const page = pageText || currentPageText();
    if (!page.all.includes(want)) return out;
    const seen = new Set();
    for (const entry of page.texts) {
      const { node } = entry;
      // The label can only begin a line of this text (preformatted text holds several lines).
      if (!entry.starts) entry.starts = node.nodeValue.split('\n').map((part) => normLabel(part.slice(markerLength(part)))).filter(Boolean);
      if (!entry.starts.some((t) => want.startsWith(t) || t.startsWith(want))) continue;
      const parent = node.parentElement;
      if (!parent || SKIP_TAGS.has(parent.localName)) continue;
      const line = lineOf(parent);
      if (!line || seen.has(line)) continue;
      seen.add(line);
      if (isVisible(line) && lineValue(line, want, false) !== null) out.push(line);
    }
    return out;
  }

  // Label wins; the selector is only used when there is no label.
  function locateSource(src) {
    if (src.label) return findSourceByLabel(src.label, src.occurrence);
    return src.selector ? safeQuery(src.selector) : null;
  }

  function locateTarget(t) {
    if (t.label) return findTargetByLabel(t.label, t.occurrence);
    return t.selector ? safeQuery(t.selector) : null;
  }

  const targetName = (t) => t.label || t.selector || '(unnamed target)';

  // Picker helpers: guess the label of an element the user clicked.

  // The label on the line of text that was clicked, from the exact spot (an email body is often
  // one element holding many lines): "Phone" for a click on 555-0100 in "Phone: 555-0100", or
  // "Pharmacy" for a click on the line under "Pharmacy:". null = no guess.
  function labelAtPoint(pt) {
    const c = caretAt(pt);
    const r = c && { startContainer: c.node, startOffset: c.offset };
    const node = r && r.startContainer;
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.parentElement) return null;
    const line = lineOf(node.parentElement);
    if (!line) return null;
    const segs = lineSegments(line);
    const k = segs.findIndex((seg) => seg.some((p) => p.node === node && r.startOffset >= p.at && r.startOffset <= p.at + p.text.length));
    if (k < 0) return null;
    const textOf = (seg) => normalize(seg.map((p) => p.text).join(''));
    const full = textOf(segs[k]);
    const text = full.slice(markerLength(full));
    const m = text.match(/^(.{1,60}?)\s*:\s*\S/) || text.match(/^(.{1,60}?)\s+[-–—]+\s*\S/) || text.match(/^(.{1,60}?)-\s+\S/)
      || text.match(/^(.{1,60}?\?)\s*\S/);
    if (m) return m[1];
    const prev = k > 0 ? textOf(segs[k - 1]) : '';
    if (prev && prev.length <= 60 && /[:?\-–—]$/.test(prev)) return prev.replace(/[\s:\-–—=>]+$/, '');
    return null;
  }

  // For a click in the middle of a sentence ("Please call back at 555-0100"): the last few words
  // before the clicked word ("call back at"), to use as the words a source captures the text after.
  function phraseBeforePoint(pt) {
    const c = caretAt(pt);
    const r = c && { startContainer: c.node, startOffset: c.offset };
    const node = r && r.startContainer;
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.parentElement) return null;
    const line = lineOf(node.parentElement) || node.parentElement;
    const inPiece = (p) => p.node === node && r.startOffset >= p.at && r.startOffset <= p.at + p.text.length;
    const seg = lineSegments(line).find((sg) => sg.some(inPiece));
    if (!seg) return null;
    let before = '';
    for (const p of seg) {
      if (inPiece(p)) { before += p.text.slice(0, r.startOffset - p.at); break; }
      before += p.text;
    }
    const words = before.replace(/\S+$/, '').match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu);
    return words ? words.slice(-3).join(' ') : null;
  }

  // Words-anywhere sources in the picker: the place the words appear in the line that was clicked
  // (else the first place), with its count ("occurrence") when it is not the first.
  function pickedAfter(phrase) {
    const node = picker.clickNode;
    let n = 0;
    let first = null;
    for (const hit of afterMatches(phrase)) {
      n++;
      if (!first) first = { ...hit, occurrence: 1 };
      if (node && hit.seg.some((p) => p.node === node || (p.node && node.contains && node.contains(p.node)))) return { ...hit, occurrence: n };
      if (n >= 200) break;
    }
    return first;
  }

  // Picker: do the "until" words come after the value found (so the value ends there)?
  function shownEndsAt(found, how, label, until) {
    if (how === 'phrase') { const hit = pickedAfter(label); return !!hit && readUntil(hit.start, until, false) !== null; }
    sourceText(found, how === 'label' ? { label } : {});
    return readUntil(valueStart || { node: found, offset: 0 }, until, false) !== null;
  }

  function labelBefore(el) {
    const inLine = labelInLine(el);
    if (inLine) return inLine;
    let cur = el;
    for (let i = 0; cur && cur !== document.body && i < 4; i++, cur = cur.parentElement) {
      for (let sib = cur.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (!isVisible(sib)) continue;
        const t = readText(sib);
        if (t) return t.length <= 60 ? t : null;   // long text is content, not a label
      }
    }
    return null;
  }

  // In a list line, the text before the clicked value: "Callback Number-" for the bold number in
  // <li>Callback Number- <b>…</b></li>. For a value in a nested list (the first line under a
  // question), the question in the line above. Short text only (a label, not a sentence).
  function labelInLine(el) {
    let target = el;
    for (let up = 0; up < 2; up++) {
      const line = target.parentElement && lineOf(target.parentElement);
      if (!line || line === document.body) return null;
      const range = document.createRange();
      range.setStart(line, 0);
      range.setEndBefore(target);
      const frag = range.cloneContents();
      frag.querySelectorAll(NESTED_LIST).forEach((n) => n.remove());
      // Only the line of text the value is on (an email body is often one block of <br> lines).
      frag.querySelectorAll('br').forEach((n) => n.replaceWith('\n'));
      frag.querySelectorAll([...BLOCK_TAGS].join(',')).forEach((n) => n.append('\n'));
      const raw = frag.textContent;
      const before = normalize(raw.slice(raw.lastIndexOf('\n') + 1));
      if (before) return before.length <= 80 ? before.replace(/[\s\-–—:=>]+$/, '') : null;
      // Nothing before it in its line: a value on the first line of a nested list belongs to the
      // line around that list.
      const list = line.parentElement && line.parentElement.closest(NESTED_LIST);
      if (!list || list.querySelector('li, td') !== line) return null;
      target = list;
    }
    return null;
  }

  // A label's own text, without the field it may hold (<label>Status <select>…</select></label>).
  function labelText(lab) {
    if (!lab.querySelector('select, textarea, input')) return readText(lab);
    const c = lab.cloneNode(true);
    for (const f of c.querySelectorAll('select, textarea, input')) f.remove();
    return normalize(c.textContent);
  }

  function labelOfField(el) {
    if (el.labels && el.labels.length) return labelText(el.labels[0]);
    // A <label for> naming the field's box (PrimeNG: <label for="Pathway"> on <p-autocomplete id="Pathway">)
    for (let a = el, i = 0; a && a !== document.body && i < 4; i++, a = a.parentElement) {
      const l = a.id && document.querySelector(`label[for="${CSS.escape(a.id)}"]`);
      if (l && readText(l)) return readText(l);
    }
    const beside = labelBeside(el);
    if (beside && readText(beside)) return readText(beside);
    const ids = el.getAttribute('aria-labelledby');
    const byIds = ids && normalize(ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '));
    if (byIds) return byIds;
    // On a dropdown that is not a form field, aria-label is often the option shown, not its name.
    const aria = (isCombo(el) ? null : el.getAttribute('aria-label')) || el.getAttribute('placeholder') || el.getAttribute('title');
    if (aria) return normalize(aria);
    return labelBefore(el);
  }

  // A label as typed into the panel: without a trailing ":" or a live character count ("- 23/32").
  const tidyLabel = (s) => normalize(s).replace(/\s*[-–—(]?\s*\d+\s*\/\s*\d+\s*\)?\s*$/, '').replace(/\s*[:：]\s*$/, '');

  // ---------------------------------------------------------------- radio groups (rules)

  // Radio options: real radios, ARIA radios, and Ext JS radios (an <input type="button"> drawn
  // as a radio, whose selection is a class on its wrapper).
  const RADIO = 'input[type=radio], [role=radio], input.x-form-radio';
  const GROUP_BOX = '[role=radiogroup], .x-form-radio-group, .x-form-checkboxgroup, fieldset';

  function groupOf(opt) {
    if (opt instanceof HTMLInputElement && opt.type === 'radio' && opt.name) {
      const scope = opt.form || document;
      return Array.from(scope.querySelectorAll('input[type=radio]')).filter((r) => r.name === opt.name);
    }
    const box = opt.closest(GROUP_BOX);
    return box ? Array.from(box.querySelectorAll(RADIO)) : [opt];
  }

  function optionLabel(opt) {
    if (opt.labels && opt.labels.length) {
      const t = Array.from(opt.labels).map(readText).find(Boolean);
      if (t) return t;
    }
    if (opt.id) {
      const lab = document.querySelector(`label[for="${CSS.escape(opt.id)}"]`);
      if (lab && readText(lab)) return readText(lab);
    }
    const aria = opt.getAttribute('aria-label');
    if (aria) return normalize(aria);
    if (!(opt instanceof HTMLInputElement)) return readText(opt);
    const next = opt.nextElementSibling;
    return next ? readText(next) : '';
  }

  // Selected = a real checked radio, aria-checked, or a "…checked" class on the option or on its
  // wrapper (up to the group box). Ext JS puts x-form-cb-checked on the option's table.
  const CHECKED_CLASS = /(^|\s)(?![\w-]*unchecked)[\w-]*(checked|selected)(\s|$)/i;
  function isSelected(opt) {
    if (opt instanceof HTMLInputElement && (opt.type === 'radio' || opt.type === 'checkbox')) return opt.checked;
    if (opt.getAttribute('aria-checked') === 'true') return true;
    const stop = opt.closest(GROUP_BOX);
    let depth = 0;
    for (let el = opt; el && el !== stop && el !== document.body && depth < 6; el = el.parentElement, depth++) {
      if (CHECKED_CLASS.test(el.getAttribute('class') || '')) return true;
    }
    return false;
  }

  // The group a rule talks about: the first radio group after the question text, or the group
  // that has an option with the given label.
  function findGroup(c) {
    if (c.question) {
      for (const q of textLabelElements(normLabel(c.question))) {
        if (!isVisible(q)) continue;
        for (const opt of document.querySelectorAll(RADIO)) {
          if ((q.compareDocumentPosition(opt) & Node.DOCUMENT_POSITION_FOLLOWING) && isVisible(opt)) return groupOf(opt);
        }
      }
      return null;
    }
    if (c.group) {
      const want = normLabel(c.group);
      for (const opt of document.querySelectorAll(RADIO)) {
        if (isVisible(opt) && normLabel(optionLabel(opt)) === want) return groupOf(opt);
      }
    }
    return null;
  }

  const optionIn = (group, label) => group.find((o) => normLabel(optionLabel(o)) === normLabel(label)) || null;
  const selectedIn = (group) => group.find(isSelected) || null;

  // true / false for a "when" rule; no rule = true. ctx: { lookup (captured values), cache, text }.
  // Groups nest ("all" / "any" / "none"), and shared rules come from mapping.rules.
  function ruleHolds(when, ctx = {}) {
    return Lib.whenHolds(when, (c) => condHolds(c, ctx), mapping.rules);
  }

  // The same, with ✓ / ✗ for every part (for the popup). null = no rule.
  function ruleExplained(when, ctx = {}) {
    return Lib.explainWhen(when, (c) => condHolds(c, ctx), mapping.rules);
  }

  // Has text / is empty / equals / contains, for a source or field value (ignoring case).
  function testValue(raw, c) {
    const v = raw === undefined || raw === null ? '' : String(raw).trim();
    if (c.equals !== undefined) {
      const is = v.toLowerCase() === String(c.equals).trim().toLowerCase();
      return c.not ? !is : is;
    }
    if (c.contains !== undefined) {
      const is = v.toLowerCase().includes(String(c.contains).trim().toLowerCase());
      return c.not ? !is : is;
    }
    if (Array.isArray(c.oneOf)) {
      const is = c.oneOf.some((o) => Lib.sameText(o, v));
      return c.not ? !is : is;
    }
    if (c.matches !== undefined) {
      let is = false;
      try { is = new RegExp(String(c.matches), 'i').test(v); } catch { /* a broken regex never matches */ }
      return c.not ? !is : is;
    }
    return c.has === 'nothing' ? v === '' : v !== '';
  }

  // The first visible checkbox with this label.
  function findCheckbox(label) {
    const want = normLabel(label);
    return want ? Array.from(document.querySelectorAll(CHECKBOXES)).find((el) => normLabel(optionLabel(el)) === want && isVisible(el)) || null : null;
  }

  // One condition. A radio group, checkbox or field that isn't on the page makes it false.
  function condHolds(c, ctx) {
    if (!ctx.cache) ctx.cache = new Map();
    const key = JSON.stringify(c);
    if (ctx.cache.has(key)) return ctx.cache.get(key);
    let holds = false;
    switch (Lib.condKind(c)) {
      case 'radio': {
        const group = findGroup(c);
        if (group) {
          const sel = selectedIn(group);
          const is = !!sel && normLabel(optionLabel(sel)) === normLabel(c.selected);
          holds = c.not ? !is : is;
        }
        break;
      }
      case 'checkbox': {
        const box = findCheckbox(c.checkbox);
        holds = !!box && isSelected(box) === (c.ticked !== false);
        break;
      }
      case 'source':
        holds = testValue(ctx.lookup ? ctx.lookup(c.source) : undefined, c);
        break;
      case 'field': {
        const el = findTargetByLabel(c.field);
        if (!el) break;
        if (c.inList) {
          const is = fieldInList(el, c, ctx);
          holds = is === null ? false : c.not ? !is : is;   // list not read yet: false either way
        } else {
          holds = testValue(fieldText(el), c);
        }
        break;
      }
      case 'pageText': {
        if (ctx.text === undefined) ctx.text = String((document.body && document.body.innerText) || '').toLowerCase();
        const is = ctx.text.includes(String(c.pageText).toLowerCase());
        holds = c.not ? !is : is;
        break;
      }
      case 'pageUrl': {
        const is = pageHref().toLowerCase().includes(String(c.pageUrl).toLowerCase());
        holds = c.not ? !is : is;
        break;
      }
      case 'element': {
        const all = safeQueryAll(c.element);
        const is = !!all && Array.from(all).some(isVisible);
        holds = c.not ? !is : is;
        break;
      }
      default: break;
    }
    ctx.cache.set(key, holds);
    return holds;
  }

  // The text a field shows: a <select>'s chosen option, otherwise its value.
  function fieldText(el) {
    if (el instanceof HTMLSelectElement) return el.selectedOptions[0] ? normalize(el.selectedOptions[0].textContent) : '';
    return currentValueOf(el);
  }

  // Is the field's text exactly one of its own dropdown options (picked, not just typed)?
  // true / false, or null while the list isn't read yet. Reading it opens the dropdown once, like
  // the "use the field's list option" step, but never while you are in that field, and never for
  // the popup's report (ctx.noOpen). When the read finishes, the rules are checked again.
  function fieldInList(el, c, ctx) {
    const text = fieldText(el);
    if (String(text).trim() === '') return false;   // empty is never an option: no need to open the list
    let options = knownListOptions(el);
    if (!options && el instanceof HTMLSelectElement) options = [...el.options].map((o) => normalize(o.textContent)).filter(Boolean);
    if (!options) {
      if (!ctx.noOpen && document.activeElement !== el) {
        const entry = listCache.get(el);
        if (!(entry && entry.pending)) {
          listOptionsFor(el, { label: c.field }, true).then((read) => {
            if (read) { if (settings.autoFill) scheduleFill(); scheduleCapture(); }
          });
        }
      }
      return null;
    }
    return options.some((o) => Lib.sameText(o, text));
  }

  // Text shown just before a group: the question, for the picker's suggestion.
  // texts: the page's texts (shownTexts), when asking for many groups.
  function questionBefore(group, texts = shownTexts()) {
    const first = group[0];
    if (!first) return '';
    const box = first.closest(GROUP_BOX);
    let lo = 0;                 // how many texts come before the group
    let hi = texts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (first.compareDocumentPosition(texts[mid]) & Node.DOCUMENT_POSITION_PRECEDING) lo = mid + 1; else hi = mid;
    }
    let found = '';
    while (!found && --lo >= 0) {   // from the group backwards: the nearest visible one
      if (!(box && box.contains(texts[lo])) && isVisible(texts[lo].parentElement)) found = texts[lo].parentElement;
    }
    return found ? tidyLabel(readText(found)).replace(/^["'“”]+|["'“”?]+$/g, '').trim() + (readText(found).includes('?') ? '?' : '') : '';
  }

  // The page's texts in order, without empty ones and those in scripts, lists of options and the like.
  function shownTexts() {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue.trim() && node.parentElement && !SKIP_TAGS.has(node.parentElement.localName)) out.push(node);
    }
    return out;
  }

  // Click like a person: Ext JS listens to mouse-down as well as click.
  function realClick(el) {
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', o));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  }

  // ---------------------------------------------------------------- visit cards (scheduler pages)
  // One table per visit: date, time and location in its head, then a row per order. The page marks
  // the card(s) of the chosen date; only those are read. The status and provider are not shown as
  // text, only when hovering an order's calendar icon (its aria-label).
  const VISIT_CARD = '.visit-card-container';
  const VISIT_CHOSEN = '[class*="visit-card-currently-selected"]';

  const chosenVisits = () => Array.from(document.querySelectorAll(VISIT_CARD)).filter((c) => c.matches(VISIT_CHOSEN) && isVisible(c) && visitPart(c, 'date')[0]);   // no date yet = still loading

  // What a card says for one part: a list, as a card can hold several orders.
  function visitPart(card, part) {
    const head = (kind) => {
      const el = card.querySelector(`.visit-card-header-${kind}-text, [id^="visit-card-header-"][id$="-${kind}"]`);
      return [el ? readText(el) : ''];
    };
    if (part === 'date') return head(part).map((v) => v.replace(/^[A-Za-z]+\.?,\s*(?=\d)/, ''));   // without "Mon, ": date fields and formats want the date alone
    if (part === 'time') return head(part);
    if (part === 'location') return head(part).map((v) => v.replace(/^\*\s*/, ''));
    const rows = Array.from(card.querySelectorAll('.orders-to-cancel-row'));
    if (part === 'order') {
      return rows.map((row) => {
        const link = row.querySelector('.orders-to-cancel-order-cell .fh-btn-link, .orders-to-cancel-order-cell [data-test="atrium-link-button"]');
        return link ? readText(link) : optionLabel(row.querySelector('input[type=checkbox]') || row);
      });
    }
    if (part !== 'status' && part !== 'provider') return [];
    return rows.map((row) => {
      const tips = Array.from(row.querySelectorAll('.visit-list-indicators [aria-label]')).map((b) => normalize(b.getAttribute('aria-label'))).filter(Boolean);
      return Lib.parseVisitTip(tips.find((t) => t.includes(',')) || tips[0])[part];
    });
  }

  // One part of the highlighted card(s), each different text on its own line. undefined = no
  // highlighted card here; "" = the card doesn't have it (stored, so an old visit's value goes).
  function readVisit(part, dropNotes) {
    const cards = chosenVisits();
    if (!cards.length) return undefined;
    const seen = new Set();
    return cards.flatMap((c) => visitPart(c, part)).map((v) => (dropNotes ? withoutBrackets(v) : normalize(v)))
      .filter((v) => v && !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase())).join('\n');
  }

  // Choosing another visit may only move the highlight (a class), which the main observer doesn't see.
  let visitObserver = null;
  function watchVisits(on) {
    if (on && !visitObserver) {
      visitObserver = new MutationObserver((list) => { if (list.some((m) => m.target.closest(VISIT_CARD))) scheduleCapture(); });
      visitObserver.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'aria-label'] });
    } else if (!on && visitObserver) {
      visitObserver.disconnect();
      visitObserver = null;
    }
  }

  // ---------------------------------------------------------------- mapping / activity

  function pageSources() {
    return Object.entries(mapping.sources)
      .filter(([, s]) => s && Lib.sourcePlace(s) && urlMatches(s.url))
      .map(([name, src]) => ({ name, src }));
  }

  function pageTargets() {
    return mapping.targets.filter((t) => t && (t.label || t.selector) && urlMatches(t.url));
  }

  function pageClicks() {
    return pageClickEntries().map((e) => e.c);
  }

  // Click rows for this page with their place in the list (the popup matches them up by it).
  function pageClickEntries() {
    return mapping.clicks.map((c, i) => ({ c, i })).filter(({ c }) => Lib.clickKind(c) && urlMatches(c.url));
  }

  // Targets on this page grouped per field, with the rule that applies right now:
  // the first target whose "when" holds; a target without "when" is the default.
  function fieldsOnPage(lookup) {
    const cache = { lookup };
    const byField = new Map();
    for (const t of pageTargets()) {
      const key = Lib.fieldKey(t);
      if (!byField.has(key)) byField.set(key, { key, name: targetName(t), rules: [] });
      byField.get(key).rules.push(t);
    }
    for (const f of byField.values()) {
      f.active = f.rules.find((t) => Lib.cleanWhen(t.when) && ruleHolds(t.when, cache))
        || f.rules.find((t) => !Lib.cleanWhen(t.when))
        || null;
    }
    return Array.from(byField.values());
  }

  function applyMapping(m) {
    step('apply the mapping', () => {
      const text = JSON.stringify(m);
      if (text !== mappingText) { mappingText = text; fillNeeded = true; }
      mapping = Lib.normalizeMapping(m);
      updateActivity();
    });
  }

  async function refreshMapping(fresh = false) {
    const r = await send({ type: 'getMapping', fresh });
    if (r.ok) applyMapping(r.result);
    return r;
  }

  // Start/stop the observer and poll timer depending on what this page needs.
  function updateActivity() {
    if (dead) return;
    const hasSources = settings.captureEnabled && (pageSources().length > 0 || (readsPdfs() && pdfTemplateNames().length > 0));
    const autoFill = settings.autoFill && (pageTargets().length > 0 || pageClicks().length > 0);

    watchVisits(hasSources && pageSources().some(({ src }) => Lib.sourceKind(src) === 'visit'));
    const needObserver = hasSources || autoFill;
    if (needObserver && !observer) {
      observer = new MutationObserver(onMutations);
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } else if (!needObserver && observer) {
      observer.disconnect();
      observer = null;
      keptText = null;
    }
    if (autoFill && !attrObserver) {
      attrObserver = new MutationObserver(() => { fillNeeded = true; });
      attrObserver.observe(document.documentElement, { attributes: true, subtree: true });
    } else if (!autoFill && attrObserver) {
      attrObserver.disconnect();
      attrObserver = null;
    }

    if (autoFill && !pollTimer) {
      const ms = Math.max(1, Number(settings.pollSeconds) || DEFAULTS.pollSeconds) * 1000;
      pollTimer = setInterval(() => runFill({ force: false, fetch: true, poll: true }), ms);
      runFill({ force: false, fetch: true });
    } else if (!autoFill && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    if (hasSources) scheduleCapture();
  }

  function onMutations() {
    diag.changes++;
    keptText = null;
    fillNeeded = true;
    scheduleCapture();
    if (settings.autoFill) scheduleFill();
  }

  // Inputs used as sources change without DOM mutations.
  document.addEventListener('input', () => scheduleCapture(), true);
  document.addEventListener('change', () => scheduleCapture(), true);

  // Choosing a radio option only changes a class, so look again after clicks and key presses
  // (this is what refills fields when you switch the option).
  const onUserChoice = () => {
    if (picker.active) return;
    fillNeeded = true;
    // A source's rule, or a radio / checkbox source, may have changed (that only changes a class).
    if (pageSources().some(({ src }) => Lib.cleanWhen(src.when) || Lib.sourceKind(src) !== 'text')) setTimeout(scheduleCapture, 120);
    if (!settings.autoFill) return;
    if (!mapping.targets.some((t) => Lib.cleanWhen(t.when)) && !mapping.clicks.some((c) => Lib.cleanWhen(c.when))) return;
    setTimeout(() => scheduleFill(true), 120);
  };
  document.addEventListener('click', onUserChoice, true);
  document.addEventListener('input', onUserChoice, true);   // rules can depend on what is typed in a field
  // Chrome's autofill sends key events without a key name, so e.key can be undefined.
  document.addEventListener('keyup', (e) => {
    const key = typeof e.key === 'string' ? e.key : '';
    if (key === ' ' || key === 'Enter' || key.startsWith('Arrow')) onUserChoice();
  }, true);

  // ---------------------------------------------------------------- capture

  // How long to wait before looking at the page again: 0.3 s, longer when looking took long (so it
  // never keeps a slow page busy), and at least 5 s in a tab that isn't shown.
  let captureCost = 0;   // ms the last look took
  const captureWait = () => Math.max(300, captureCost > 133 ? Math.min(10000, Math.max(2000, captureCost * 8)) : captureCost * 15, document.hidden ? 5000 : 0);

  function scheduleCapture() {
    if (dead || !settings.captureEnabled || captureTimer) return;
    captureTimer = setTimeout(() => { captureTimer = null; runCapture(); }, captureWait());
  }

  // Leaving the tab: capture what just changed right away. Coming back: catch up.
  document.addEventListener('visibilitychange', () => {
    if (!captureTimer) return;
    clearTimeout(captureTimer);
    captureTimer = null;
    if (document.hidden) runCapture(); else scheduleCapture();
  });

  async function runCapture() {
    if (!settings.captureEnabled) return;
    if (captureBusy) { captureAgain = true; return; }

    const changed = {};
    let any = false;
    const now = step('read the page', readSourcesNow);
    const ctx = sourceRuleContext(now);
    for (const { name, src } of pageSources()) {
      const v = now[name];
      if (v === undefined) continue;                                          // not on screen yet: keep the last stored value
      let send = v;
      if (Lib.cleanWhen(src.when) && !ruleHolds(src.when, ctx)) {
        send = Lib.sourceOtherwise(src);                                      // its rule isn't true: keep, clear or set
        if (send === null) continue;
      }
      if (send === null || lastSent[name] === send) continue;
      changed[name] = send;
      any = true;
    }
    // Values a PDF template reads from the PDF on this page (a page source of the same name wins).
    for (const [name, v] of Object.entries(step('PDF templates', pdfValuesNow))) {
      if (v === null || now[name] !== undefined || lastSent[name] === v) continue;
      changed[name] = v;
      any = true;
    }
    if (!any) return;

    captureBusy = true;
    try {
      const r = await send({ type: 'pushData', fields: changed, source: pageHref() });
      if (r.ok) Object.assign(lastSent, changed);
    } finally {
      captureBusy = false;
      if (captureAgain) { captureAgain = false; scheduleCapture(); }
    }
  }

  // Every source on this page as it reads right now: name -> text (null = empty and skipped).
  // Sources not on screen are left out.
  function readSourcesNow() {
    const start = performance.now();
    step('PDF text', tidyPdfText);
    const now = {};
    const sources = pageSources();
    if (sources.length) {
      withPageText(() => {
        for (const { name, src } of sources) {
          const v = step(`source "${name}"`, () => readSourceNow(src));
          if (v !== undefined) now[name] = v;
        }
      });
    }
    captureCost = performance.now() - start;
    return now;
  }

  // One source as it reads now: undefined = not on the page, null = empty (skipped), else the text.
  //   text source:     the text after its label (or in its selector)
  //   radio source:    the label of the selected option ("" while none is selected)
  //   checkbox source: "ticked" or "unticked"
  function readSourceNow(src) {
    switch (Lib.sourceKind(src)) {
      case 'radio': {
        const group = findGroup({ question: src.question, group: src.group });
        if (!group) return undefined;
        const sel = selectedIn(group);
        const v = sel ? normalize(optionLabel(sel)) : '';
        return v === '' && !src.allowEmpty ? null : v;
      }
      case 'checkbox': {
        const box = findCheckbox(src.checkbox);
        return box ? (isSelected(box) ? 'ticked' : 'unticked') : undefined;
      }
      case 'after': {
        const found = findAfter(src.after, src.occurrence, !!src.dropNotes);
        if (!found) return undefined;
        const longer = src.until ? readUntil(found.start, src.until, !!src.dropNotes) : null;
        const v = longer !== null ? longer : found.value;
        return v === '' && !src.allowEmpty ? null : v;
      }
      case 'visit': return readVisit(src.visit, !!src.dropNotes);
      default: {
        const el = locateSource(src);
        return el ? readSource(el, src) : undefined;
      }
    }
  }

  // Rules on sources are checked on the source page. A source condition there means the value on
  // this page now, or else the last one this page captured.
  function sourceRuleContext(now) {
    return { lookup: (n) => (now[n] !== undefined && now[n] !== null ? now[n] : lastSent[n]) };
  }

  // ---------------------------------------------------------------- fill

  let fillNeeded = true;      // something changed since the last pass, or it left something to do
  let fillCost = 0;           // ms the last pass took
  let fillAt = -Infinity;     // when it started
  let fillData = null;        // the captured values it saw
  let mappingText = '';

  // How long after a page change to fill: 0.5 s, longer when a pass takes long.
  const fillWait = () => Math.max(500, fillCost > 133 ? Math.min(10000, Math.max(2000, fillCost * 8)) : fillCost * 15);
  // How often to look anyway when nothing seems to have changed (a script can change a field without
  // a trace): at most 1% of the time, and at least every 10 s.
  const fillCheckWait = () => Math.min(10000, fillCost * 100);

  // soon: after your own click or key press, which shouldn't wait for a slow page.
  function scheduleFill(soon = false) {
    if (dead || (fillTimer && !soon)) return;
    clearTimeout(fillTimer);
    fillTimer = setTimeout(() => { fillTimer = null; runFill({ force: false, fetch: false }); }, soon ? 500 : fillWait());
  }

  function nativeSetValue(proto, el, value) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  // How a field takes its value when its target doesn't say ("kind"): what the picker shows as
  // the kind it sees. 'menu' = a dropdown to pick from, 'suggest' = type and pick a suggestion.
  function detectTargetKind(el) {
    if (!(el instanceof Element)) return 'text';
    if (el instanceof HTMLSelectElement || isCombo(el)) return 'menu';
    if (el instanceof HTMLInputElement && !/^(checkbox|radio)$/i.test(el.type || '')) {
      if (isSuggestBox(el) || el.getAttribute('list')) return 'suggest';
      const box = el.closest('.x-field, .x-form-item') || el.parentElement;
      if (el.getAttribute('role') === 'combobox' || /combo/i.test(`${el.id} ${el.getAttribute('name') || ''}`)
        || (box && box.matches('[class*="combo"], [id*="combo"]')) || (box && box.querySelector('.x-form-arrow-trigger'))) return 'menu';
    }
    return 'text';
  }

  // A <select>: the option with this value, else the entry that fits the text (see Lib.bestOption).
  function chooseInSelect(el, value) {
    const opts = Array.from(el.options);
    let opt = opts.find((o) => o.value === value);
    if (!opt) {
      const k = Lib.bestOption(opts.map((o) => o.text), value);
      opt = k >= 0 ? opts[k] : null;
    }
    if (!opt) { fillProblem = 'no entry in its menu fits the value'; return false; }
    nativeSetValue(HTMLSelectElement.prototype, el, opt.value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // Sets a value so that the page's framework notices it: use the native setter, then fire the
  // events a real user would cause. kind: the target's "kind" ('auto' = decided by the field).
  function setFieldValue(el, value, kind = 'auto', target = {}) {
    value = String(value ?? '');
    const box = el instanceof HTMLInputElement && /^(checkbox|radio)$/i.test(el.type || '');

    if (el instanceof HTMLSelectElement) return chooseInSelect(el, value);
    if (isCombo(el) || (kind === 'menu' && !isFormField(el) && !el.isContentEditable)) return chooseInCombo(el, value);
    if (kind === 'menu' && el instanceof HTMLInputElement && !box && value.trim()) return chooseInList(el, value, target);

    if (el instanceof HTMLInputElement) {
      if (box) {
        const want = /^(true|1|yes|on|checked|x)$/i.test(value.trim());
        if (el.checked !== want) el.click();
        return true;
      }
      nativeSetValue(HTMLInputElement.prototype, el, asFilled(el, value));
      if (kind === 'suggest' || (kind === 'auto' && isSuggestBox(el))) return typeAndChoose(el, value);
    } else if (el instanceof HTMLTextAreaElement) {
      nativeSetValue(HTMLTextAreaElement.prototype, el, value);
    } else if (el.isContentEditable) {
      return setEditableText(el, value);
    } else {
      // Plain element (span, div...): just show the text.
      el.textContent = value;
      return true;
    }

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // ---------------------------------------------------------------- dropdowns that are not <select>

  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, ms = 1500) {
    const until = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > until) return null;
      await pause(60);
    }
  }

  // A press the way a mouse does it (some widgets open on mousedown, others on click).
  function press(el) {
    const r = el.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + Math.min(10, r.width / 2), clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', at));
    el.dispatchEvent(new MouseEvent('mousedown', at));
    el.dispatchEvent(new PointerEvent('pointerup', at));
    el.dispatchEvent(new MouseEvent('mouseup', at));
    el.dispatchEvent(new MouseEvent('click', at));
  }

  // The options of the list this field opened: its aria-controls list, else the options shown now.
  function shownOptions(el) {
    const ids = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const box = document.getElementById(id);
      const opts = box && [...box.querySelectorAll('[role="option"]')].filter(isVisible);
      if (opts && opts.length) return opts;
    }
    const opts = [...document.querySelectorAll('[role="option"]')].filter((o) => isVisible(o) && !el.contains(o));
    return opts.length ? opts : null;
  }

  // The option for a value: the same text (ignoring case, spaces and punctuation), else the only
  // one that starts with it, else the only one that contains it.
  function optionFor(opts, value) {
    const want = normLabel(value);
    const name = (o) => normLabel(o.getAttribute('aria-label') || o.textContent);
    const exact = opts.find((o) => name(o) === want);
    if (exact) return exact;
    for (const test of [(n) => n.startsWith(want), (n) => n.includes(want)]) {
      const some = opts.filter((o) => test(name(o)));
      if (some.length === 1) return some[0];
    }
    return null;
  }

  function closeList(el) {
    for (const t of [document.activeElement, el]) {
      if (t) t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
  }

  const optionName = (o) => normalize(o.getAttribute('aria-label') || o.textContent);

  // The options of an open list once they stop coming in (a list may fill in bit by bit).
  async function settledOptions(el) {
    let opts = await waitFor(() => shownOptions(el));
    for (let i = 0; opts && i < 8; i++) {
      await pause(80);
      const again = shownOptions(el);
      if (!again) break;
      if (again.length === opts.length) return again;
      opts = again;
    }
    return opts;
  }

  // A dropdown that is not a <select> (role="combobox" on a span or div, e.g. PrimeNG's p-select):
  // open it, read its entries, click the one that fits the value (Lib.bestOption: the same text,
  // else the only one that starts with it, contains it or holds all its words). Nothing is typed
  // into it. Clearing is left alone.
  async function chooseInCombo(el, value) {
    if (!normLabel(value)) return false;
    if (normLabel(currentValueOf(el)) === normLabel(value)) return true;
    if (el.getAttribute('aria-disabled') === 'true' || el.closest('[disabled], .p-disabled')) { fillProblem = 'its menu is switched off'; return false; }
    const prevFocus = document.activeElement;
    press(el);
    const opts = await settledOptions(el);
    if (!opts) { closeList(el); fillProblem = 'its menu did not open'; fillRetry = true; return false; }
    const k = Lib.bestOption(opts.map(optionName), value);
    if (k < 0) {
      console.warn(`[FieldBridge] no entry of this menu (${opts.length} entries) fits the value; it is tried again once the value changes.`, el);
      fillProblem = `none of its ${opts.length} menu entries fits the value`;
      closeList(el);
      return false;
    }
    const opt = opts[k];
    const want = normLabel(optionName(opt));
    if (normLabel(currentValueOf(el)) === want) { closeList(el); return true; }   // already chosen
    opt.scrollIntoView({ block: 'nearest' });
    press(opt);
    await pause(80);
    if (prevFocus && prevFocus !== document.activeElement && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
    return normLabel(currentValueOf(el)) === want || !shownOptions(el);
  }

  // A text box with a dropdown list (Ext's combo, an input with role="combobox"), filled as a menu:
  // read its entries, then open it and click the entry that fits the value. If the entry can't be
  // clicked, its exact text is put in the box instead.
  async function chooseInList(el, value, target) {
    if (normLabel(currentValueOf(el)) === normLabel(value)) return true;   // already chosen
    const known = knownListOptions(el);
    if (known) {
      const k = Lib.bestOption(known, value);
      if (k >= 0 && normLabel(currentValueOf(el)) === normLabel(known[k])) return true;
      if (k < 0) { fillProblem = `none of its ${known.length} menu entries fits the value`; return false; }   // box left as it is
    }
    // A box that suggests as you type (PrimeNG's p-autocomplete) shows only the entries that fit
    // its text when the arrow is clicked: empty it first so the whole list shows.
    const suggests = isSuggestBox(el);
    if (suggests && el.value) {
      nativeSetValue(HTMLInputElement.prototype, el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await pause(150);
      closeList(el);
    }
    const options = await listOptionsFor(el, target, true);
    if (!options) { fillProblem = 'its menu could not be read'; fillRetry = true; return false; }
    const k = Lib.bestOption(options, value);
    if (k < 0) {
      fillProblem = `none of its ${options.length} menu entries fits the value`;
      return false;
    }
    const want = options[k];
    if (normLabel(currentValueOf(el)) === normLabel(want)) return true;
    if (await clickListEntry(el, want)) return true;
    // Typed text alone is not a choice in a suggest box: type the entry, then click its suggestion.
    if (suggests) { nativeSetValue(HTMLInputElement.prototype, el, want); return typeAndChoose(el, want); }
    nativeSetValue(HTMLInputElement.prototype, el, want);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // Opens a text box's list and clicks the entry showing exactly this text. true = it now shows it.
  async function clickListEntry(el, text) {
    const before = new Set([...document.querySelectorAll(LIST_BOXES)].filter(isVisible));
    const hadFocus = document.activeElement;
    const trigger = listTrigger(el);
    if (trigger) realClick(trigger);
    else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, bubbles: true }));
    const want = normLabel(text);
    const item = await waitFor(() => {
      const box = ownedList(el) || [...document.querySelectorAll(LIST_BOXES)].find((b) => isVisible(b) && !before.has(b))
        || [...document.querySelectorAll(LIST_BOXES)].find(isVisible);
      return box && [...box.querySelectorAll(LIST_ITEMS)].find((i) => normLabel(i.textContent) === want && isVisible(i));
    }, LIST_WAIT_MS);
    if (item) {
      item.scrollIntoView({ block: 'nearest' });
      realClick(item);
      await pause(80);
    } else {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
    if (document.activeElement === el && hadFocus !== el) {
      el.blur();
      if (hadFocus && hadFocus !== document.body && typeof hadFocus.focus === 'function') hadFocus.focus();
    }
    return normLabel(currentValueOf(el)) === want;
  }

  // A text box that suggests choices while typing (aria-autocomplete, e.g. PrimeNG's p-autocomplete).
  const isSuggestBox = (el) => /^(list|both)$/i.test(el.getAttribute('aria-autocomplete') || '');

  // Type the value, then click the suggestion that matches it (typed text alone is often not
  // taken as a choice). When no suggestion matches, the typed text stays.
  async function typeAndChoose(el, value) {
    if (!String(value).trim()) return true;   // cleared: nothing to choose
    const prevFocus = document.activeElement;
    el.focus({ preventScroll: true });
    el.dispatchEvent(new Event('input', { bubbles: true }));
    const opts = await waitFor(() => shownOptions(el), 1200);
    const opt = opts && optionFor(opts, value);
    if (opt) { opt.scrollIntoView({ block: 'nearest' }); press(opt); await pause(80); } else if (opts) closeList(el);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (prevFocus && prevFocus !== el && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
    else el.blur();
    return true;
  }

  // The value as the field will hold it. A one-line box drops line breaks (joining the lines with
  // nothing), so they become spaces there; text boxes and editable boxes keep them.
  function asFilled(el, value) {
    const oneLine = el instanceof HTMLInputElement && !/^(checkbox|radio)$/i.test(el.type || '');
    return oneLine ? String(value ?? '').replace(/[ \t]*\r?\n[ \t]*/g, ' ') : value;
  }

  function currentValueOf(el) {
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return String(el.checked);
    if (isFormField(el)) return el.value;
    if (el.isContentEditable) return editableText(el);
    if (isCombo(el)) return normalize(el.textContent);
    return el.textContent;
  }

  // The text of an editable box (an email body, the To line) with its line breaks, as typed.
  const editableText = (el) => String(el.innerText ?? '').replace(/\r/g, '').replace(/\n+$/, '');

  // Editors such as Outlook's keep their own copy of the text and ignore text set directly, so
  // the text is put in the way typing or pasting does (select all, then insert), with line
  // breaks kept. Where the user was typing (focus and cursor) is put back afterwards.
  function setEditableText(el, value) {
    const prevFocus = document.activeElement;
    const sel = window.getSelection();
    const prevRanges = [];
    for (let i = 0; sel && i < sel.rangeCount; i++) prevRanges.push(sel.getRangeAt(i).cloneRange());
    const caret = prevFocus && isFormField(prevFocus) && typeof prevFocus.selectionStart === 'number'
      ? [prevFocus.selectionStart, prevFocus.selectionEnd, prevFocus.selectionDirection] : null;
    let ok = false;
    try {
      el.focus({ preventScroll: true });
      const all = document.createRange();
      all.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(all);
      ok = value === '' ? document.execCommand('delete', false) : document.execCommand('insertText', false, value);
    } catch { ok = false; }
    if (!ok || editableText(el) !== value.replace(/\r/g, '').replace(/\n+$/, '')) {
      // The page refused: fall back to setting the text (shown, though some editors won't keep it).
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }
    try {
      if (prevFocus && prevFocus !== el && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
      else if (prevFocus !== el) el.blur();
      if (caret) prevFocus.setSelectionRange(...caret);
      else if (sel && prevRanges.length) { sel.removeAllRanges(); for (const r of prevRanges) sel.addRange(r); }
    } catch { /* the old spot is gone */ }
    return true;
  }

  function storedLookup(data) {
    const fields = (data && data.fields) || {};
    return (name) => {
      const entry = fields[name];
      if (entry === undefined || entry === null) return undefined;
      return typeof entry === 'object' ? (entry.value ?? undefined) : String(entry);
    };
  }

  // The value a target would get right now: template, then transforms. null = data missing.
  // env.listOptions: the field's dropdown list, for list tests in the transforms.
  function targetValue(target, lookup, env = {}) {
    const r = Lib.renderTemplate(target.value, lookup);
    if (r.value === null) return { value: null, missing: r.missing };
    return { value: Lib.applyTransforms(r.value, target.transform, mapping.formats, 0, env) };
  }

  // ---------------------------------------------------------------- the target field's dropdown list

  // Field -> { options, listEl, at, pending }. A field's list is read once and kept (a new case
  // builds a new field). Read after Ext filtered it by what was typed, it would be incomplete.
  const listCache = new WeakMap();
  const LIST_ITEMS = '.x-boundlist-item, [role="option"], option, li';
  const LIST_BOXES = '.x-boundlist, [role="listbox"], .x-combo-list, ul.dropdown-menu';
  // A list that couldn't be read is tried again: soon at first (it may still be loading), then less often.
  const LIST_RETRY_MS = [2000, 5000, 15000];
  const listRetryMs = (tries) => LIST_RETRY_MS[Math.min(tries, LIST_RETRY_MS.length) - 1];
  const LIST_WAIT_MS = 2500;        // how long an opened list may take to show its options

  const textsIn = (root, sel) => [...root.querySelectorAll(sel)]
    .map((e) => normalize(e.textContent))
    .filter((t, k, all) => t && all.indexOf(t) === k);

  // The list box that belongs to the field, if the page says so (Ext sets aria-owns once it built it).
  function ownedList(el) {
    const holders = [el, el.closest('[role="combobox"]')].filter(Boolean);
    for (const h of holders) {
      for (const attr of ['aria-owns', 'aria-controls']) {
        for (const id of (h.getAttribute(attr) || '').split(/\s+/).filter(Boolean)) {
          const box = document.getElementById(id);
          if (box) return box;
        }
      }
    }
    return null;
  }

  // The field's arrow button (Ext: .x-form-trigger next to the input; PrimeNG: the
  // p-autocomplete-dropdown button). Looks in the field's surroundings, nearest first, up to the
  // whole form row. The most specific kind wins: an Ext arrow, then any Ext trigger, then a PrimeNG
  // arrow, then anything with "trigger" in its class. Never the field itself or a box around it:
  // Ext 4 puts the text box in a cell called "x-form-trigger-input-cell", which comes before the
  // arrow and must not be clicked instead.
  function listTrigger(el) {
    const TRIGGERS = ['.x-form-arrow-trigger', '.x-form-trigger', 'button.p-autocomplete-dropdown, .p-select-dropdown, .p-dropdown-trigger',
      '[class*="trigger"]'];
    const usable = (t) => t !== el && !t.contains(el) && isVisible(t);
    for (let box = el.parentElement, up = 0; box && up < 5; box = box.parentElement, up++) {
      for (const sel of TRIGGERS) {
        const t = [...box.querySelectorAll(sel)].find(usable);
        if (t) return t;
      }
      if (box.matches('.x-field, .x-form-item, tr')) break;
    }
    return null;
  }

  function readOptions(el, target, box) {
    if (target.list) return textsIn(document, target.list);   // your own selector for the list's items
    if (el instanceof HTMLSelectElement) return [...el.options].map((o) => normalize(o.textContent)).filter(Boolean);
    return box ? textsIn(box, LIST_ITEMS) : [];
  }

  // Opens the dropdown, waits for its options, reads them and closes it again.
  async function openAndRead(el, target) {
    const before = new Set([...document.querySelectorAll(LIST_BOXES)].filter(isVisible));
    const hadFocus = document.activeElement;
    const trigger = listTrigger(el);
    if (trigger) realClick(trigger);
    else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, bubbles: true }));

    let box = null;
    let options = [];
    let lastCount = -1;
    for (let waited = 0; waited < LIST_WAIT_MS; waited += 100) {
      await new Promise((r) => setTimeout(r, 100));
      box = ownedList(el) || [...document.querySelectorAll(LIST_BOXES)].find((b) => isVisible(b) && !before.has(b)) || box;
      options = readOptions(el, target, box);
      if (options.length && options.length === lastCount) break;   // loaded and no longer growing
      lastCount = options.length;
    }

    // Close it: Escape, then the arrow again if it is still open; give focus back.
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
    if (box && isVisible(box) && trigger) realClick(trigger);
    if (document.activeElement === el && hadFocus !== el) {
      el.blur();
      if (hadFocus && hadFocus !== document.body && typeof hadFocus.focus === 'function') hadFocus.focus();
    }
    return { options, box, why: options.length ? null : whyNoOptions(trigger, box, target) };
  }

  // Why a dropdown read found no options, step by step, for the console. Counts and class names
  // only (no option text), so it can be shared.
  function whyNoOptions(trigger, box, target) {
    const tag = (e) => `<${e.localName}${e.id ? ' id="' + e.id + '"' : ''}${e.className && typeof e.className === 'string' ? ' class="' + e.className.trim().slice(0, 120) + '"' : ''}>`;
    const count = (root, sel) => { try { return root.querySelectorAll(sel).length; } catch { return 'bad selector'; } };
    const lines = [];
    lines.push(trigger ? `1. arrow found and clicked: ${tag(trigger)}` : '1. NO arrow found next to the field (pressed the Down key instead)');
    if (target.list) {
      lines.push(`2. your "list" selector ${target.list} matches ${count(document, target.list)} element(s) on the page`);
    } else if (box) {
      lines.push(`2. list found: ${tag(box)}, shown: ${isVisible(box)}`);
      lines.push(`3. inside it: ${count(box, '.x-boundlist-item')} .x-boundlist-item, ${count(box, '[role="option"]')} [role=option], `
        + `${count(box, 'li')} li, ${count(box, '*')} elements in all; "Loading" shown: ${/loading/i.test(box.textContent || '')}`);
      const first = box.querySelector('li, [role="option"], .x-boundlist-item, tr, div div');
      if (first) lines.push(`4. first item-like element: ${tag(first)}`);
    } else {
      const shown = [...document.querySelectorAll(LIST_BOXES)].filter(isVisible);
      lines.push(`2. NO new list appeared. Lists shown on the page now: ${shown.length}${shown.length ? ' (' + shown.slice(0, 3).map(tag).join(', ') + ')' : ''}; `
        + `.x-boundlist elements anywhere: ${count(document, '.x-boundlist')}; .x-boundlist-item anywhere: ${count(document, '.x-boundlist-item')}`);
    }
    return lines.join('\n');
  }

  // The field's list options, or null when it has none or they couldn't be read.
  // open = false: only what is already known (the popup's report never opens anything).
  async function listOptionsFor(el, target, open) {
    let entry = listCache.get(el);
    if (entry && entry.pending) return entry.pending;
    if (entry && entry.options.length) return entry.options;

    // Already in the page (a <select>, your selector, or a list Ext built earlier and hid)?
    const known = readOptions(el, target, ownedList(el) || (entry && entry.listEl));
    if (known.length) {
      listCache.set(el, { options: known, at: Date.now() });
      return known;
    }
    if (!open || el instanceof HTMLSelectElement) return null;
    const tries = entry ? entry.tries || 0 : 0;   // failed reads so far
    if (tries && Date.now() - entry.at < listRetryMs(tries)) return null;

    const failed = (box, why) => {
      const n = tries + 1;
      listCache.set(el, { options: [], listEl: box, at: Date.now(), tries: n });
      console.warn(`[FieldBridge] could not read the dropdown list of "${targetName(target)}" (try ${n}); trying again in ${listRetryMs(n) / 1000} s.`
        + (n >= LIST_RETRY_MS.length ? ' If this keeps happening, set "list" on the target to a CSS selector for its items.' : '')
        + (why ? '\n' + why : ''), el);
      return null;
    };
    const pending = openAndRead(el, target).then(({ options, box, why }) => {
      if (!options.length) return failed(box, why);
      listCache.set(el, { options, listEl: box, at: Date.now() });
      return options;
    }).catch((e) => failed(null, `error while reading: ${e && e.message}`));
    listCache.set(el, { options: [], at: Date.now(), tries, pending });
    return pending;
  }

  // Already-read options only (no opening).
  const knownListOptions = (el) => {
    const entry = el && listCache.get(el);
    return entry && entry.options.length ? entry.options : null;
  };

  // ---------------------------------------------------------------- click when it appears

  // Elements already handled. A new case builds new elements, so it happens again; an element
  // FieldBridge has handled is never touched twice (your own changes stand).
  const clickSeen = new WeakSet();

  const BUTTONS = 'button, [role=button], a.x-btn, input[type=submit], input[type=button]:not(.x-form-cb):not(.x-form-radio)';
  const CHECKBOXES = 'input[type=checkbox], [role=checkbox], input.x-form-checkbox';
  const CLICKABLE = 'a, button, [role=button], [role=tab], [role=menuitem], [role=link], [role=option], [onclick], label, li';

  const buttonText = (el) => (el instanceof HTMLInputElement ? el.value : readText(el));

  // Every visible element a click row points at, in page order (empty when none is on the page).
  function findClickElements(c) {
    const out = [];
    switch (Lib.clickKind(c)) {
      case 'button': {
        const want = normLabel(c.button);
        if (!want) break;
        for (const el of document.querySelectorAll(BUTTONS)) {
          if (normLabel(buttonText(el)).startsWith(want) && isVisible(el)) out.push(el);
        }
        break;
      }
      case 'checkbox': {
        const want = normLabel(c.checkbox);
        if (!want) break;
        for (const el of document.querySelectorAll(CHECKBOXES)) {
          if (normLabel(optionLabel(el)) === want && isVisible(el)) out.push(el);
        }
        break;
      }
      case 'option': {
        const group = findGroup(Lib.cleanWhen({ question: c.question, group: c.group, selected: c.option }) || {});
        const opt = group && group.length ? optionIn(group, c.option) : null;
        if (opt) out.push(opt);
        break;
      }
      case 'text': {
        for (const el of textLabelElements(normLabel(c.text))) {
          if (isVisible(el)) {
            const target = el.closest(CLICKABLE) || el;
            if (!out.includes(target)) out.push(target);
          }
        }
        break;
      }
      case 'selector': {
        for (const el of safeQueryAll(c.selector || '') || []) if (isVisible(el)) out.push(el);
        break;
      }
      default: break;
    }
    return out;
  }

  // The first one (used by the picker to check what a row finds).
  const findClickElement = (c) => findClickElements(c)[0] || null;

  // Buttons, texts and selectors that were clicked: once one is hidden or gone, it is forgotten,
  // so it is clicked again when it shows up again (Ext JS often reuses a hidden window).
  const clickedShown = new Set();

  function forgetHiddenClicks() {
    for (const el of clickedShown) {
      if (!el.isConnected || !isVisible(el)) {
        clickedShown.delete(el);
        clickSeen.delete(el);
      }
    }
  }

  // Runs every click row on this page. Returns the rows that clicked something.
  function runClicks(lookup) {
    forgetHiddenClicks();
    const clicked = [];
    const cache = { lookup };
    for (const { c, i } of pageClickEntries()) {
      if (pendingClicks.has(i)) continue;                                 // a delayed click is still waiting
      if (Lib.cleanWhen(c.when) && !ruleHolds(c.when, cache)) continue;   // its rule isn't true (yet)
      const kind = Lib.clickKind(c);
      const delay = clickDelay(c);
      const log = (el) => clickLog.set(i, { at: Date.now(), el: describeEl(el) });
      // Clicks now, or after the row's delay. At that time it clicks only if the element is still
      // showing and stillWanted() says so; otherwise it is let go (handled = false) to be tried again.
      const act = (el, handledKey, stillWanted = () => true) => {
        if (!delay) {
          realClick(el);
          log(el);
          clicked.push(Lib.describeClick(c));
          return;
        }
        clicked.push(`${Lib.describeClick(c)} (in ${delay / 1000} s)`);
        const timer = setTimeout(() => {
          pendingClicks.delete(i);
          if (el.isConnected && isVisible(el) && stillWanted()) {
            realClick(el);
            log(el);
          } else {
            fillNeeded = true;
            clickSeen.delete(handledKey);
            clickedShown.delete(handledKey);
          }
        }, delay);
        pendingClicks.set(i, { el, due: Date.now() + delay, timer });
      };
      const candidates = findClickElements(c);

      if (kind === 'option') {
        const el = candidates[0];
        if (!el) continue;
        // Radio: only when nothing in the group is chosen; the whole group counts as handled.
        const group = groupOf(el);
        const box = group[0].closest(GROUP_BOX) || group[0];
        if (clickSeen.has(box)) continue;
        clickSeen.add(box);
        if (selectedIn(group)) continue;
        act(el, box, () => !selectedIn(groupOf(el)));   // you chose something meanwhile: leave it
        continue;
      }

      // The first match not handled yet (an earlier one may still be on the page).
      const onlyIf = c.onlyIfText ? String(c.onlyIfText).toLowerCase() : '';
      const el = candidates.find((e) => !clickSeen.has(e)
        && (!onlyIf || String(e.textContent || '').toLowerCase().includes(onlyIf)));
      if (!el) continue;

      if (kind === 'checkbox') {
        clickSeen.add(el);                            // once: your own tick or untick stands
        const want = c.state !== 'unticked';
        if (isSelected(el) === want) continue;       // already as wanted
        act(el, el, () => isSelected(el) !== want);
        continue;
      }

      clickSeen.add(el);
      clickedShown.add(el);                           // clicked again if it is hidden and shown again
      act(el, el);
    }
    return clicked;
  }

  // Row index -> { el, due, timer }: clicks waiting for their row's "delay".
  const pendingClicks = new Map();

  // The row's "delay" in milliseconds (0 = click at once).
  function clickDelay(c) {
    const ms = Math.round(Number(c.delay));
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  // ---------------------------------------------------------------- click report (for the popup)

  const clickLog = new Map();   // row index -> { at, el }: the last thing that row clicked

  // '#button-6109 "Complete"' — enough to tell two elements apart.
  function describeEl(el) {
    const text = normalize(el instanceof HTMLInputElement && !el.matches(RADIO) && !el.matches(CHECKBOXES)
      ? el.value
      : (el.matches(RADIO) || el.matches(CHECKBOXES) ? optionLabel(el) : (el.innerText ?? el.textContent))).slice(0, 40);
    return `${el.id ? '#' + el.id + ' ' : ''}"${text}"`;
  }

  // What a click row would do right now, and why — without clicking anything.
  function explainClick(c, i, ctx) {
    const kind = Lib.clickKind(c);
    const matches = findClickElements(c);
    const boxOf = (e) => { const g = groupOf(e); return g[0].closest(GROUP_BOX) || g[0]; };
    const handled = (e) => (kind === 'option' ? clickSeen.has(boxOf(e)) : clickSeen.has(e));
    const onlyIf = c.onlyIfText ? String(c.onlyIfText).toLowerCase() : '';
    const fits = (e) => !onlyIf || String(e.textContent || '').toLowerCase().includes(onlyIf);

    let verdict;
    const pending = pendingClicks.get(i);
    if (pending) {
      const left = Math.max(0, (pending.due - Date.now()) / 1000).toFixed(1);
      verdict = `Ready: will click ${describeEl(pending.el)} in ${left} s (its delay), if it is still showing then.`;
    } else if (!settings.autoFill) {
      verdict = 'Auto-fill is off in this browser, so nothing is clicked by itself (Fill now still clicks).';
    } else if (Lib.cleanWhen(c.when) && !ruleHolds(c.when, ctx)) {
      verdict = 'Waiting: its rule isn\'t true.';
    } else if (!matches.length) {
      verdict = 'Waiting: nothing visible on this page matches.';
    } else if (kind === 'option') {
      const group = groupOf(matches[0]);
      verdict = handled(matches[0])
        ? 'Done for this group (it is selected again only if the group is rebuilt).'
        : selectedIn(group) ? 'Nothing to do: the group already has a selection.' : 'Ready: will be selected on the next check.';
    } else {
      const fresh = matches.filter((e) => !handled(e));
      if (!fresh.length) {
        verdict = kind === 'checkbox'
          ? 'Done: handled once for this checkbox (your own tick stands).'
          : 'Done: already clicked. It is clicked again only after it is hidden or removed and then shown again.';
      } else if (!fresh.some(fits)) {
        verdict = `Waiting: its text doesn't contain "${c.onlyIfText}".`;
      } else if (kind === 'checkbox' && isSelected(fresh.find(fits)) === (c.state !== 'unticked')) {
        verdict = `Nothing to do: already ${c.state === 'unticked' ? 'unticked' : 'ticked'}.`;
      } else {
        verdict = `Ready: will click ${describeEl(fresh.find(fits))} on the next check`
          + (clickDelay(c) ? `, ${clickDelay(c) / 1000} s after it is found.` : '.');
      }
    }
    const log = clickLog.get(i);
    return {
      index: i,
      rule: ruleExplained(c.when, ctx),
      name: Lib.describeClick(c),
      matches: matches.map((e) => describeEl(e) + (handled(e) ? ' — already handled' : '')),
      verdict,
      lastClicked: log ? `${log.el} at ${new Date(log.at).toLocaleTimeString()}` : '',
    };
  }

  async function getData(fetch) {
    if (fetch || !cachedData) {
      const r = await send({ type: 'getData' });
      if (!r.ok) return { error: r.error };
      cachedData = r.result || {};
    }
    return { data: cachedData };
  }

  // force: overwrite even if we filled this element with the same value before, or it has focus.
  // fetch: get fresh data from the server (otherwise reuse the last fetch).
  // poll: the regular look every few seconds; it stops here when nothing changed since the last one.
  async function runFill({ force, fetch, poll = false }) {
    // Captured values first: rules can depend on them ("callNumber has text").
    const d = (pageTargets().length || pageClicks().length) ? await getData(fetch) : { data: null };
    const data = d.error ? 'error' : JSON.stringify(d.data);
    if (poll && data === fillData
      && (fillTimer || performance.now() - fillAt < (fillNeeded ? fillWait() : fillCheckWait()))) return null;
    fillData = data;
    fillAt = performance.now();
    fillNeeded = false;
    let cost = 0;
    const timed = (name, fn) => {
      const start = performance.now();
      try { return step(name, fn); } finally { cost += performance.now() - start; }
    };
    try { return await fillPass(d, force, timed); } finally { fillCost = cost; }
  }

  async function fillPass(d, force, timed) {
    const lookup = storedLookup(d.data);

    // Clicks next (e.g. pre-selecting "Yes"), so the rules below already see the result.
    const clicked = timed('auto-fill: clicks', () => runClicks(lookup));
    if (clicked.length) fillNeeded = true;
    if (clicked.length) await new Promise((r) => setTimeout(r, 150));

    const fields = timed('auto-fill: rules', () => fieldsOnPage(lookup));
    // Lists hold field names so the popup can merge results from several frames.
    const result = { total: fields.length, filled: [], unchanged: [], cleared: [], missingElement: [], missingData: [], failed: [], clicked };
    if (!fields.length) return result;
    if (d.error) return { ...result, error: d.error };

    for (const field of fields) {
      const name = field.name;
      const target = field.active;

      if (!target) {
        // No rule applies right now: clear the field, but only if it still holds what we put in.
        const el = timed(`auto-fill: find "${name}"`, () => locateTarget(field.rules[0]));
        if (el && lastFilled.has(el) && currentValueOf(el) === lastFilled.get(el) && currentValueOf(el) !== '') {
          setFieldValue(el, '');
          lastFilled.delete(el);
          result.cleared.push(name);
        } else {
          result.unchanged.push(name);
        }
        if (el) lastRule.set(el, '(none)');
        continue;
      }
      // Switching the option to another rule refills the field, even if it was edited.
      const ruleId = Lib.whenKey(target.when) + '|' + JSON.stringify(target.value ?? '');

      // Transforms that look at the field's dropdown list need it read first (opening it once if needed).
      let env = {};
      if (Lib.usesList(target.transform, mapping.formats)) {
        const field = timed(`auto-fill: find "${name}"`, () => locateTarget(target));
        if (field && Lib.renderTemplate(target.value, lookup).value !== null) {
          if (force || document.activeElement !== field) env = { listOptions: await listOptionsFor(field, target, true) };
          if (!env.listOptions || !env.listOptions.length) fillNeeded = true;   // not read yet: try again
        }
      }
      const tv = targetValue(target, lookup, env);
      if (tv.value === null) { result.missingData.push(`${name} (needs ${tv.missing.join(', ')})`); continue; }
      let value = tv.value;

      const el = timed(`auto-fill: find "${name}"`, () => locateTarget(target));
      if (!el) { result.missingElement.push(name); continue; }
      value = asFilled(el, value);

      const ruleChanged = lastRule.has(el) && lastRule.get(el) !== ruleId;
      const failKey = ruleId + '|' + value;
      if (!force) {
        if (document.activeElement === el) {   // don't fight someone typing in it
          if (ruleChanged || lastFilled.get(el) !== value) fillNeeded = true;
          continue;
        }
        if (!ruleChanged && lastFilled.get(el) === value) { result.unchanged.push(name); continue; }
        if (currentValueOf(el) === value) { lastFilled.set(el, value); lastRule.set(el, ruleId); result.unchanged.push(name); continue; }
        // Failed before with this same value: not again every few seconds (it would open the menu each time).
        const old = failedFill.get(el);
        const wait = old && old.retry && old.tries <= FILL_RETRY_MS.length ? FILL_RETRY_MS[old.tries - 1] : Infinity;
        if (old && old.key === failKey && Date.now() - old.at < wait) { if (wait !== Infinity) fillNeeded = true; result.failed.push(old.why ? `${name} (${old.why})` : name); continue; }
      }

      const before = failedFill.get(el);
      fillNeeded = true;   // look once more after filling: other rules may depend on this field
      fillProblem = '';
      fillRetry = false;
      if (await setFieldValue(el, value, Lib.targetKind(target), target)) {
        lastFilled.set(el, value);
        lastRule.set(el, ruleId);
        failedFill.delete(el);
        result.filled.push(name);
      } else {
        const tries = before && before.key === failKey ? before.tries + 1 : 1;
        failedFill.set(el, { key: failKey, why: fillProblem, tries, at: Date.now(), retry: fillRetry });
        result.failed.push(fillProblem ? `${name} (${fillProblem})` : name);
      }
    }
    return result;
  }

  // ---------------------------------------------------------------- status (for the popup)

  async function pageStatus() {
    const d = await getData(true);
    const lookup = storedLookup(d.data);
    forgetHiddenClicks();
    const ctx = { lookup, noOpen: true };   // the report never opens a dropdown
    const now = readSourcesNow();
    const srcCtx = { ...sourceRuleContext(now), noOpen: true };
    return {
      url: pageHref(),
      recording: recordingHere() ? { fields: recorder.lastFields, savedAt: recorder.savedAt, error: recorder.error } : null,
      pdf: pdfReport(),
      autoFill: !!settings.autoFill,
      captureEnabled: !!settings.captureEnabled,
      dataError: d.error || null,
      clicks: pageClickEntries().map(({ c, i }) => explainClick(c, i, ctx)),
      sources: pageSources().map(({ name, src }) => {
        const found = now[name] !== undefined;
        const rule = ruleExplained(src.when, srcCtx);
        const stored = lookup(name);
        let state = 'ok';
        let note = '';
        if (!found) { state = 'bad'; note = 'not on this page'; }
        else if (rule && !rule.ok) {
          const other = Lib.sourceOtherwise(src);
          state = 'wait';
          note = other === null ? 'rule not true: kept' : other === '' ? 'rule not true: cleared' : `rule not true: set to "${other}"`;
        }
        else if (now[name] === null) { state = 'wait'; note = 'empty: skipped'; }
        else note = 'captured';
        return {
          name, found, value: found ? now[name] : null, stored: stored ?? null, state, note, rule,
        };
      }),
      targets: fieldsOnPage(lookup).map((f) => {
        const t = f.active;
        const rows = f.rules.map((r, k) => ({
          n: k + 1,
          words: Lib.describeWhen(r.when),
          rule: ruleExplained(r.when, ctx),
          active: r === t,
        }));
        const base = { name: f.name, rows, ruleCount: f.rules.length };
        if (!t) return { ...base, found: !!locateTarget(f.rules[0]), value: null, state: 'wait', note: 'no rule applies' };
        const field = locateTarget(t);
        const usesList = Lib.usesList(t.transform, mapping.formats);
        const options = usesList ? knownListOptions(field) : null;
        const tv = targetValue(t, lookup, { listOptions: options });
        const notes = [];
        if (f.rules.length > 1) notes.push(`rule ${f.rules.indexOf(t) + 1} of ${f.rules.length} applies`);
        if (usesList) notes.push(options ? `its list: ${options.length} options` : 'its list is not read yet');
        return {
          ...base,
          found: !!field,
          value: tv.value,
          state: !field ? 'bad' : tv.value === null ? 'wait' : 'ok',
          note: [tv.value === null ? `needs ${tv.missing.join(', ')}` : '', ...notes].filter(Boolean).join(' · '),
          current: field ? currentValueOf(field) : null,
        };
      }),
    };
  }

  // ---------------------------------------------------------------- selector building (fallback)

  const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa', 'data-field', 'data-name'];

  // Filters out generated class names / ids (CSS-in-JS hashes, React useId, numeric ids...).
  function isStableToken(s) {
    if (!s || s.length > 40) return false;
    if (/^(css|sc|jsx|emotion|styled|svelte|tw)-/i.test(s)) return false;
    if (/[:]/.test(s) || /^[_-]/.test(s)) return false;
    if (/\d{3,}/.test(s)) return false;
    if (/^[A-Za-z0-9]{5,}$/.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s)) return false;
    if (/^[A-Za-z]{5,8}$/.test(s) && /[a-z][A-Z]/.test(s) && /[A-Z].*[A-Z]/.test(s)) return false;
    return true;
  }

  // CSS-modules classes look like "Card_title__3xYz1": keep the stable prefix.
  function cssModulePrefix(s) {
    const m = s.match(/^([A-Za-z][\w-]*?__)([\w-]{5,10})$/);
    if (!m) return null;
    const suffix = m[2];
    return /\d/.test(suffix) || /[a-z][A-Z]|[A-Z][a-z]/.test(suffix) ? m[1] : null;
  }

  const cssAttr = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  function describeNode(node) {
    const tag = node.localName;

    if (node.id && isStableToken(node.id) && !/^\d/.test(node.id)) {
      return { part: '#' + CSS.escape(node.id), anchor: true };
    }
    for (const a of TEST_ATTRS) {
      const v = node.getAttribute(a);
      if (v && v.length <= 60) return { part: `${tag}[${a}="${cssAttr(v)}"]`, anchor: true };
    }
    const nameAttr = node.getAttribute('name');
    if (nameAttr && isStableToken(nameAttr) && /^(input|textarea|select|button|form)$/.test(tag)) {
      return { part: `${tag}[name="${cssAttr(nameAttr)}"]`, anchor: true };
    }

    let part = CSS.escape(tag);
    const stable = [];
    const modules = [];
    for (const c of Array.from(node.classList)) {
      const prefix = cssModulePrefix(c);
      if (prefix) modules.push(`[class*="${cssAttr(prefix)}"]`);
      else if (isStableToken(c)) stable.push('.' + CSS.escape(c));
    }
    part += stable.slice(0, 2).join('') + modules.slice(0, 1).join('');

    const parent = node.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children);
      const same = siblings.filter((ch) => safeMatches(ch, part));
      if (same.length > 1) {
        const idx = siblings.filter((ch) => ch.localName === tag).indexOf(node) + 1;
        part += `:nth-of-type(${idx})`;
      }
    }
    return { part, anchor: false };
  }

  function isUniqueFor(selector, el) {
    const all = safeQueryAll(selector);
    return !!all && all.length === 1 && all[0] === el;
  }

  function buildSelector(el) {
    const parts = [];
    let node = el;
    let anchored = false;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      const d = describeNode(node);
      parts.unshift(d.part);
      anchored = anchored || d.anchor;
      const sel = parts.join(' > ');
      if ((anchored || parts.length >= 2) && isUniqueFor(sel, el)) return sel;
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function resolveFillable(el) {
    if (safeMatches(el, TARGETABLE)) return el;
    const up = el.closest(TARGETABLE);
    if (up) return up;
    const inside = el.querySelectorAll(TARGETABLE);
    if (inside.length === 1) return inside[0];
    const label = el.closest('label');
    if (label) { const ctl = controlOfLabel(label); if (ctl) return ctl; }
    // A dropdown's arrow or another part of a field's box: the one field in that box.
    for (let box = el.parentElement, i = 0; box && i < 2; i++, box = box.parentElement) {
      const fields = [...box.querySelectorAll(TARGETABLE)].filter(isVisible);
      if (fields.length === 1) return fields[0];
      if (fields.length > 1) break;
    }
    return el;
  }

  // ---------------------------------------------------------------- picker UI

  const UI_CSS = `
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    .box { position: fixed; pointer-events: none; border: 2px solid #2f7cf6; background: rgba(47,124,246,.12);
           border-radius: 3px; display: none; z-index: 1; }
    .box.picked { border-color: #18a058; background: rgba(24,160,88,.14); }
    .box.other { border-color: #d98a00; background: rgba(217,138,0,.14); }
    .hint { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); background: #1d2433; color: #fff;
            padding: 8px 14px; border-radius: 8px; font-size: 13px; box-shadow: 0 4px 16px rgba(0,0,0,.3);
            pointer-events: none; display: none; z-index: 2; }
    .panel { position: fixed; right: 16px; bottom: 16px; width: 390px; max-width: calc(100vw - 32px);
             max-height: calc(100vh - 32px); overflow: auto; pointer-events: auto;
             background: #fff; color: #1d2433; border-radius: 10px; padding: 14px;
             box-shadow: 0 8px 32px rgba(0,0,0,.35); font-size: 13px; z-index: 3; }
    .panel[hidden], [hidden] { display: none !important; }
    .title { font-weight: 600; font-size: 14px; margin-bottom: 10px; }
    label { display: block; margin-bottom: 8px; font-weight: 500; }
    .help { font-weight: 400; color: #5b6475; font-size: 12px; }
    input, textarea, select { display: block; width: 100%; margin-top: 3px; padding: 6px 8px; font-size: 13px;
                      border: 1px solid #c5ccd8; border-radius: 6px; background: #fff; color: #1d2433; }
    select:disabled { opacity: .55; }
    textarea { font-family: Consolas, monospace; font-size: 12px; resize: vertical; }
    .dim { opacity: .55; }
    .when-box { border-top: 1px solid #e3e7ee; padding-top: 8px; margin-top: 4px; }
    .ck-row-option { margin-bottom: 8px; }
    .when-row { display: flex; gap: 6px; align-items: center; margin-top: 4px; }
    .when-row input { margin-top: 0; }
    .tick-row { display: flex; gap: 6px; align-items: baseline; }
    .tick-row input { display: inline-block; width: auto; margin: 0; }
    .when-state.good { color: #18794e; }
    .when-state.bad { color: #c62828; }
    .visit-row { display: flex; gap: 6px; align-items: center; margin-top: 6px; }
    .visit-row input { margin: 0; flex: none; }
    .visit-row input[type=checkbox] { width: auto; }
    .visit-row .vname { width: 120px; }
    .visit-row b { width: 62px; flex: none; font-weight: 500; }
    .visit-row span { flex: 1; min-width: 0; white-space: pre-wrap; word-break: break-word; }
    .visit-box .tick-row { margin: 10px 0 8px; }
    .lookup { margin: 2px 0 8px; font-size: 12px; }
    .lookup.good { color: #18794e; }
    .lookup.warn { color: #a15c00; }
    .lookup.bad { color: #c62828; }
    .plabel { font-weight: 500; margin-bottom: 3px; }
    .preview { background: #f2f4f8; border-radius: 6px; padding: 6px 8px; max-height: 70px; overflow: auto;
               white-space: pre-wrap; word-break: break-word; color: #333; min-height: 28px; }
    .note { color: #a15c00; margin: 6px 0 0; }
    .err { color: #c62828; margin-top: 6px; }
    .row { display: flex; gap: 6px; margin-top: 12px; align-items: center; flex-wrap: wrap; }
    .panel.editing { width: min(760px, calc(100vw - 32px)); height: calc(100vh - 32px); display: flex;
                     flex-direction: column; overflow: hidden; }
    .editor { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .ed-frame { flex: 1; width: 100%; min-height: 0; margin-top: 8px; border: 1px solid #c5ccd8; border-radius: 6px;
                background: #fff; color-scheme: normal; }
    .sp { flex: 1; }
    button { font-size: 13px; padding: 6px 10px; border-radius: 6px; border: 1px solid #c5ccd8; background: #f7f8fa;
             color: #1d2433; cursor: pointer; }
    button:hover { background: #eceff4; }
    button.primary { background: #2f7cf6; border-color: #2f7cf6; color: #fff; }
    button.primary:hover { background: #1f68da; }
    .pdfbtn { position: fixed; display: none; pointer-events: auto; z-index: 2; font-size: 12px; padding: 5px 10px;
              border-radius: 14px; background: #2f7cf6; border-color: #2f7cf6; color: #fff; box-shadow: 0 2px 10px rgba(0,0,0,.3); }
    .pdfbtn:hover { background: #1f68da; }
    .pdfbtn.done { background: #18a058; border-color: #18a058; }
    .pdfpanel { position: fixed; right: 16px; top: 16px; width: 540px; max-width: calc(100vw - 32px);
                max-height: calc(100vh - 32px); overflow: auto; pointer-events: auto; background: #fff; color: #1d2433;
                border-radius: 10px; padding: 14px; box-shadow: 0 8px 32px rgba(0,0,0,.35); font-size: 13px; z-index: 3; }
    .pp-lines { border: 1px solid #c5ccd8; border-radius: 6px; padding: 6px 8px; max-height: 34vh; overflow: auto;
                font-size: 12px; line-height: 1.55; margin-bottom: 8px; }
    .pp-line { white-space: pre-wrap; word-break: break-word; }
    .pp-cell + .pp-cell { margin-left: 2.2em; }
    .pp-w { cursor: pointer; border-radius: 3px; }
    .pp-w:hover { background: rgba(47,124,246,.2); }
    .pp-w.hit { background: rgba(24,160,88,.18); }
    .pp-w.chosen { background: rgba(47,124,246,.35); }
    .pp-values { margin: 6px 0 10px; }
    .pp-val { display: flex; gap: 8px; padding: 2px 0; border-bottom: 1px solid #e3e7ee; }
    .pp-val b { min-width: 120px; font-weight: 600; }
    .pp-val .miss { color: #a15c00; }
    .pp-val span { white-space: pre-wrap; word-break: break-word; flex: 1; }
    .toasts { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); display: flex;
              flex-direction: column; gap: 6px; align-items: center; pointer-events: none; z-index: 4; }
    .toast { background: #1d2433; color: #fff; padding: 8px 14px; border-radius: 8px; font-size: 13px;
             box-shadow: 0 4px 16px rgba(0,0,0,.3); }
    .toast.error { background: #c62828; }
    @media (prefers-color-scheme: dark) {
      .panel, .pdfpanel { background: #1f2430; color: #e6e9ef; }
      .pp-lines { border-color: #3a4152; }
      .pp-val { border-color: #3a4152; }
      input, textarea, select { background: #151922; color: #e6e9ef; border-color: #3a4152; }
      .preview { background: #151922; color: #d5d9e0; }
      .help { color: #9aa3b5; }
      .lookup.good { color: #4cc38a; }
      button { background: #2a3040; color: #e6e9ef; border-color: #3a4152; }
      button:hover { background: #343b4e; }
    }
  `;

  const UI_HTML = `
    <div class="box"></div>
    <div class="hint"></div>
    <div class="panel" hidden>
      <div class="form">
      <div class="title"></div>
      <div class="for-click">
        <label>Kind
          <select class="ck-kind">
            <option value="button">Button (found by the start of its text)</option>
            <option value="checkbox">Checkbox (found by its label)</option>
            <option value="option">Radio option (question + option)</option>
            <option value="text">Text (any element showing exactly this)</option>
            <option value="selector">Selector (CSS, last resort)</option>
          </select>
        </label>
        <label class="ck-row-find"><span class="ck-find-label">Text</span>
          <input class="ck-find" autocomplete="off" spellcheck="false">
        </label>
        <label class="ck-row-state">When it appears
          <select class="ck-state">
            <option value="ticked">make sure it is ticked</option>
            <option value="unticked">make sure it is unticked</option>
          </select>
        </label>
        <div class="ck-row-option">
          <div class="plabel">Group and option to select</div>
          <div class="when-row">
            <input class="ck-q" autocomplete="off" spellcheck="false" placeholder="Question, or one option of the group">
            <input class="ck-opt" autocomplete="off" spellcheck="false" placeholder="Option to select">
          </div>
        </div>
        <label class="ck-row-only">Only if its text contains <span class="help">(empty = always; e.g. ✗ stops once the status changes)</span>
          <input class="ck-only" autocomplete="off" spellcheck="false">
        </label>
      </div>
      <label class="for-source src-name">Source name <span class="help">(used in target templates as {name})</span>
        <input class="name" autocomplete="off" spellcheck="false" placeholder="e.g. patientName">
      </label>
      <label class="for-source">What it captures <span class="help src-seen"></span>
        <select class="src-kind">
          <option value="text">Text after a label (or a field's value)</option>
          <option value="after">Text after words anywhere in a line</option>
          <option value="radio">The selected option of a radio group</option>
          <option value="checkbox">Whether a checkbox is ticked</option>
          <option value="visit">The highlighted visit card</option>
        </select>
      </label>
      <div class="visit-box" hidden>
        <div class="plabel">Values to capture <span class="help">(tick them; the names are used in targets as {name})</span></div>
        <div class="visit-rows"></div>
        <label class="tick-row"><input type="checkbox" class="visit-notes"> Leave out text in brackets <span class="help">(e.g. the provider code after the order)</span></label>
      </div>
      <label class="for-label"><span class="label-cap">Label text</span> <span class="help label-help"></span>
        <input class="label" autocomplete="off" spellcheck="false" placeholder="e.g. First and Last Name">
      </label>
      <label class="for-source src-until">Value ends before <span class="help">(optional: words where the value stops, e.g. Thanks; it may then run over several lines. Empty = the end of the line)</span>
        <input class="until" autocomplete="off" spellcheck="false" placeholder="end of the line">
      </label>
      <div class="lookup"></div>
      <label class="for-target">Kind <span class="help tg-seen"></span>
        <select class="tg-kind"></select>
      </label>
      <label class="for-target">Fill with
        <select class="fill"></select>
      </label>
      <label class="for-target custom-row">Template <span class="help">({name} inserts a source, e.g. {patientFirst} {patientLast}; Enter = new line, Ctrl+Enter saves; piece by piece: Save + more settings…)</span>
        <textarea class="value" rows="2" autocomplete="off" spellcheck="false" placeholder="{patientFirst} {patientLast}"></textarea>
      </label>
      <label class="for-target">Backup <span class="help">(used when the above has no data yet)</span>
        <select class="backup"></select>
      </label>
      <div class="for-rule when-box">
        <div class="plabel">Only when <span class="help when-help">(optional; leave empty for the default rule)</span></div>
        <div class="when-row">
          <input class="when-q" autocomplete="off" spellcheck="false" placeholder="Question, or one option of the group">
          <input class="when-sel" autocomplete="off" spellcheck="false" placeholder="Selected option">
        </div>
        <div class="when-row">
          <button class="pick-option" title="Click a radio option on the page">Pick option</button>
          <button class="clear-when" title="No rule: this is the default">Clear</button>
          <span class="when-state help"></span>
        </div>
      </div>
      <label class="for-selector">Selector <span class="help">(only used when Label text is empty)</span>
        <textarea class="selector" rows="2" spellcheck="false"></textarea>
      </label>
      <label>Page (URL pattern)
        <input class="url" autocomplete="off" spellcheck="false">
      </label>
      <div class="plabel"></div>
      <div class="preview"></div>
      <div class="note"></div>
      <div class="err"></div>
      <div class="row">
        <button class="parent" title="Select the parent element instead">&#9650; Parent</button>
        <button class="repick">Re-pick</button>
        <span class="sp"></span>
        <button class="cancel">Cancel</button>
        <button class="more" title="Save, then show every setting of this row (the same as on the Options page)">Save + more settings…</button>
        <button class="save primary">Save</button>
      </div>
      </div>
      <div class="editor" hidden>
        <div class="title ed-title"></div>
        <div class="help">Every setting of this row, as on the Options page. Changes save as you make them.</div>
        <iframe class="ed-frame"></iframe>
        <div class="row">
          <button class="ed-tab" title="Open these settings in a browser tab">Open in a tab</button>
          <span class="sp"></span>
          <button class="ed-done primary">Done</button>
        </div>
      </div>
    </div>
    <button class="pdfbtn" title="Read this PDF's text with FieldBridge">Read PDF text</button>
    <div class="pdfpanel" hidden>
      <div class="title">PDF text <span class="help pp-count"></span></div>
      <div class="pp-wait help" hidden>Reading the PDF…</div>
      <div class="pp-fail" hidden>
        <div class="note">FieldBridge could not copy this PDF's text by itself. Click on the PDF, press Ctrl+A and then Ctrl+C,
          then press <b>Use what I copied</b>. (The text stays on this computer.)</div>
        <div class="row"><button class="pp-retry">Try again</button><button class="pp-clip primary">Use what I copied</button></div>
      </div>
      <div class="pp-main" hidden>
        <label>Read with <span class="help">(a PDF template: which values to take from PDFs of one kind)</span>
          <select class="pp-tpl"></select>
        </label>
        <div class="lookup pp-fit"></div>
        <div class="row pp-fitrow" hidden><button class="pp-makefit">Use this template for PDFs that start like this one</button></div>
        <div class="pp-new when-box" hidden>
          <label>Template name <input class="pp-name" autocomplete="off" spellcheck="false" placeholder="e.g. Referral"></label>
          <label>Use it for PDFs that start with <span class="help">(the first words of the PDF, as many as you like; ignoring case, spaces and punctuation)</span>
            <input class="pp-starts" autocomplete="off" spellcheck="false"></label>
          <label>… or that contain <span class="help">(optional: words anywhere in the PDF; several with |. Both filled = both must fit)</span>
            <input class="pp-contains" autocomplete="off" spellcheck="false"></label>
          <div class="row"><span class="sp"></span><button class="pp-create primary">Create template</button></div>
        </div>
        <div class="pp-values"></div>
        <div class="plabel pp-linehelp">Click a value in the text below to add it to this template.</div>
        <div class="pp-lines"></div>
        <div class="pp-add when-box" hidden>
          <div class="plabel">Add to the template</div>
          <label>Source name <span class="help">(targets fill it as {name}, the same as a page source of that name)</span>
            <input class="pp-sname" list="pp-names" autocomplete="off" spellcheck="false" placeholder="e.g. patientName"></label>
          <datalist id="pp-names"></datalist>
          <label>Label text <span class="help">(the words right before the value; several: Phone | Callback)</span>
            <input class="pp-label" autocomplete="off" spellcheck="false"></label>
          <label class="tick-row"><input type="checkbox" class="pp-anywhere"> The words can be anywhere in a line <span class="help">(the value is the text after them)</span></label>
          <label>Value ends before <span class="help">(optional: words where the value stops; it may then run over several lines. Empty = the end of the line)</span>
            <input class="pp-until" autocomplete="off" spellcheck="false" placeholder="end of the line"></label>
          <div class="plabel">Reads</div>
          <div class="preview pp-preview"></div>
          <div class="row"><span class="sp"></span><button class="pp-cancel">Cancel</button><button class="pp-save primary">Save</button></div>
        </div>
      </div>
      <div class="err pp-err"></div>
      <div class="row"><span class="help pp-sent"></span><span class="sp"></span><button class="pp-close">Close</button></div>
    </div>
    <div class="toasts"></div>
  `;

  const ui = { host: null, root: null };
  const $ = (sel) => ui.root.querySelector(sel);

  // The UI host covers the viewport but lets clicks through (pointer-events: none); only the panel
  // takes clicks. Where supported it is put in the browser's top layer as a popover, so it is drawn
  // above everything, including native <dialog>s and other popovers, whatever their z-index.
  const HOST_STYLE = [
    'all: initial', 'position: fixed', 'inset: 0', 'width: 100vw', 'height: 100vh', 'max-width: none',
    'max-height: none', 'margin: 0', 'padding: 0', 'border: 0', 'background: transparent',
    'overflow: visible', 'pointer-events: none', 'display: block', 'z-index: 2147483647',
  ].map((d) => d + ' !important').join('; ');

  function raiseUi() {
    const host = ui.host;
    if (!host || typeof host.showPopover !== 'function') return;
    try {
      // Re-showing moves it to the top of the top layer (above anything opened since).
      if (host.matches(':popover-open')) host.hidePopover();
      host.showPopover();
    } catch { /* not supported or not connected; the z-index still applies */ }
  }

  function ensureUi() {
    if (ui.host && ui.host.isConnected) return;
    const host = document.createElement('fieldbridge-ui');
    host.setAttribute('style', HOST_STYLE);
    if (typeof host.showPopover === 'function') host.setAttribute('popover', 'manual');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${UI_CSS}</style>${UI_HTML}`;
    // Keep the page's own keyboard shortcuts from reacting to typing in our panel.
    for (const t of ['keydown', 'keyup', 'keypress']) {
      host.addEventListener(t, (e) => { if (e.key !== 'Escape') e.stopPropagation(); });
    }
    (document.body || document.documentElement).appendChild(host);
    ui.host = host;
    ui.root = root;
    raiseUi();

    $('.selector').addEventListener('input', updateLookup);
    $('.label').addEventListener('input', updateLookup);
    $('.src-kind').addEventListener('change', () => { onSrcKindChanged(); updateLookup(); });
    for (const k of Lib.TARGET_KINDS) {
      const o = document.createElement('option');
      o.value = k.id;
      o.textContent = k.name;
      $('.tg-kind').appendChild(o);
    }
    $('.tg-kind').addEventListener('change', updateNote);
    $('.until').addEventListener('input', updateLookup);
    $('.visit-notes').addEventListener('change', updateLookup);
    $('.name').addEventListener('input', updateNote);
    $('.value').addEventListener('input', updateNote);
    $('.fill').addEventListener('change', onFillChanged);
    $('.backup').addEventListener('change', updateNote);
    $('.ck-kind').addEventListener('change', onClickKindChanged);
    $('.ck-state').addEventListener('change', updateLookup);
    for (const sel of ['.ck-find', '.ck-q', '.ck-opt', '.ck-only']) {
      $(sel).addEventListener('input', updateLookup);
      $(sel).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); savePick(); } });
    }
    $('.when-q').addEventListener('input', onWhenEdited);
    $('.when-sel').addEventListener('input', onWhenEdited);
    $('.pick-option').addEventListener('click', () => {
      picker.subPick = !picker.subPick;
      $('.pick-option').textContent = picker.subPick ? 'Click an option on the page…' : 'Pick option';
      if (!picker.subPick) placeBox(picker.selected);
    });
    $('.clear-when').addEventListener('click', () => {
      $('.when-q').value = '';
      $('.when-sel').value = '';
      onWhenEdited();
    });
    for (const sel of ['.name', '.label', '.value', '.url']) {
      // Enter saves; in the template (which may hold new lines) Ctrl+Enter does.
      $(sel).addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || (sel === '.value' && !e.ctrlKey)) return;
        e.preventDefault();
        savePick();
      });
    }
    $('.parent').addEventListener('click', () => {
      const p = picker.selected && picker.selected.parentElement;
      if (p && p !== document.documentElement && p !== document.body) selectElement(p);
    });
    $('.repick').addEventListener('click', () => {
      picker.selected = null;
      $('.panel').hidden = true;
      $('.box').classList.remove('picked', 'other');
      showHint();
    });
    $('.cancel').addEventListener('click', () => stopPicker());
    $('.save').addEventListener('click', () => savePick());
    $('.more').addEventListener('click', () => savePick({ more: true }));
    $('.ed-done').addEventListener('click', closeEditor);
    $('.ed-tab').addEventListener('click', () => { if (picker.editing) window.open(picker.editing.url, '_blank'); });
    setupPdfPanel();
  }

  function toast(text, isError = false) {
    ensureUi();
    const div = document.createElement('div');
    div.className = 'toast' + (isError ? ' error' : '');
    div.textContent = text;
    raiseUi();
    $('.toasts').appendChild(div);
    setTimeout(() => div.remove(), isError ? 5000 : 2500);
  }

  function placeBox(el, cls = null) {
    const box = $('.box');
    box.classList.remove('other');
    if (cls) box.classList.add(cls);
    if (!el) { box.style.display = 'none'; return; }
    const r = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = r.left - 2 + 'px';
    box.style.top = r.top - 2 + 'px';
    box.style.width = r.width + 4 + 'px';
    box.style.height = r.height + 4 + 'px';
  }

  const picker = { active: false, mode: null, hovered: null, selected: null, shown: null, subPick: false };
  const BLOCKED = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'auxclick', 'touchstart', 'touchend'];

  const isOurs = (e) => !!ui.host && e.composedPath().includes(ui.host);

  const MEDIA = 'img,svg,canvas,video,picture,input,textarea,select,button,[contenteditable=""],[contenteditable="true"]';

  // Something with visible content of its own, as opposed to an empty overlay / wrapper.
  function hasContent(el) {
    if (safeMatches(el, MEDIA)) return true;
    for (const n of el.childNodes) {
      if (n.nodeType === Node.TEXT_NODE && n.nodeValue.trim()) return true;
    }
    return normalize(el.textContent) !== '' && el.children.length > 0;
  }

  // Ask the browser what is under the point (like DevTools does) instead of trusting the event
  // target, so transparent overlays on top of the content are looked through.
  function elementAt(x, y, fallback) {
    const run = document.querySelector(PDF_MARK) && pdfRunAt(x, y);
    if (run) return run;
    let stack = [];
    try { stack = document.elementsFromPoint(x, y); } catch { /* old browser */ }
    stack = stack.filter((el) => el !== ui.host && el !== document.documentElement && el !== document.body);
    const deepen = (el) => {
      let cur = el;
      while (cur && cur.shadowRoot) {
        let inner = null;
        try { inner = cur.shadowRoot.elementFromPoint(x, y); } catch { break; }
        if (!inner || inner === cur) break;
        cur = inner;
      }
      return cur;
    };
    const chosen = stack.find(hasContent) || stack[0] || fallback;
    return chosen ? deepen(chosen) : null;
  }

  function pickTargetFromEvent(e) {
    let fallback = e.composedPath()[0];
    if (!(fallback instanceof Element)) fallback = e.target instanceof Element ? e.target : null;
    const el = elementAt(e.clientX, e.clientY, fallback);
    if (!el) return null;
    if (picker.mode === 'click') return clickableFromEvent(e, el);
    return picker.mode === 'target' ? resolveFillable(el) : el;
  }

  // Click mode: the radio option, checkbox or button under the mouse (clicking a label counts),
  // or else the element itself.
  function clickableFromEvent(e, el) {
    const radio = radioFromEvent(e);
    if (radio) return radio;
    const label = el.closest('label');
    if (label && label.control && label.control.matches(CHECKBOXES)) return label.control;
    const box = el.closest(CHECKBOXES) || el.closest('.x-form-type-checkbox, .x-form-cb-wrap')?.querySelector(CHECKBOXES);
    if (box) return box;
    return el.closest(BUTTONS) || el;
  }

  // The stable start of a button's text: "Check Account Alerts     Status: ✗" -> "Check Account Alerts".
  function buttonStartText(el) {
    const raw = el instanceof HTMLInputElement ? el.value : String(el.textContent || '');
    const first = raw.split(/[\s ]{2,}|[✗✓✔✘☐☑•|]/).map(normalize).find(Boolean) || normalize(raw);
    return first.replace(/\s*[:：]\s*$/, '');
  }

  // Click mode: what kind of element was picked, and how to find it again.
  function detectClick(el) {
    if (el.matches(RADIO)) {
      const group = groupOf(el);
      const question = questionBefore(group);
      const names = group.map(optionLabel).filter(Boolean);
      return question
        ? { kind: 'option', question, option: optionLabel(el) }
        : { kind: 'option', group: names.slice().sort((a, b) => b.length - a.length)[0] || '', option: optionLabel(el) };
    }
    if (el.matches(CHECKBOXES)) return { kind: 'checkbox', checkbox: optionLabel(el), state: 'ticked' };
    if (el.matches(BUTTONS)) {
      const raw = el instanceof HTMLInputElement ? el.value : String(el.textContent || '');
      const mark = (raw.match(/[✗✘☐]/) || [])[0];
      return { kind: 'button', button: buttonStartText(el), ...(mark ? { onlyIfText: mark } : {}) };
    }
    const text = readText(el);
    if (text && text.length <= 60) return { kind: 'text', text };
    return { kind: 'selector', selector: buildSelector(el) };
  }

  // Fills the click part of the panel from a detected row.
  function setClickPanel(d) {
    $('.ck-kind').value = d.kind;
    $('.ck-find').value = d.button ?? d.checkbox ?? d.text ?? '';
    $('.ck-state').value = d.state === 'unticked' ? 'unticked' : 'ticked';
    $('.ck-q').value = d.question || d.group || '';
    $('.ck-opt').value = d.option || '';
    $('.ck-only').value = d.onlyIfText || '';
    if (d.kind === 'selector') $('.selector').value = d.selector;
    onClickKindChanged();
  }

  function onClickKindChanged() {
    const kind = $('.ck-kind').value;
    $('.ck-row-find').hidden = !['button', 'checkbox', 'text'].includes(kind);
    $('.ck-find-label').textContent = kind === 'button' ? 'Start of the button text' : kind === 'checkbox' ? 'Checkbox label' : 'Exact text shown';
    $('.ck-row-state').hidden = kind !== 'checkbox';
    $('.ck-row-option').hidden = kind !== 'option';
    $('.ck-row-only').hidden = !['button', 'text', 'selector'].includes(kind);
    $('.for-selector').hidden = kind !== 'selector';
    updateLookup();
  }

  // The click row the panel describes.
  function panelClick() {
    const kind = $('.ck-kind').value;
    const row = { url: $('.url').value.trim() };
    if (kind === 'button') row.button = $('.ck-find').value.trim();
    if (kind === 'checkbox') { row.checkbox = $('.ck-find').value.trim(); row.state = $('.ck-state').value; }
    if (kind === 'text') row.text = $('.ck-find').value.trim();
    if (kind === 'selector') row.selector = $('.selector').value.trim();
    if (kind === 'option') {
      const t = $('.ck-q').value.trim();
      const isOption = Array.from(document.querySelectorAll(RADIO)).some((o) => normLabel(optionLabel(o)) === normLabel(t));
      row[isOption ? 'group' : 'question'] = t;
      row.option = $('.ck-opt').value.trim();
    }
    const only = $('.ck-only').value.trim();
    if (only && ['button', 'text', 'selector'].includes(kind)) row.onlyIfText = only;
    const when = panelWhen();
    if (when) row.when = when;
    return row;
  }

  // Same element? (A picked radio/checkbox and its wrapper, or a button and its inner text, count.)
  const sameClickTarget = (found, picked) => !!found && !!picked && (found === picked || found.contains(picked) || picked.contains(found));

  // Tell the picker in every other frame of this tab to stop (except = this frame keeps going).
  function broadcastPickerStop(keepThisFrame) {
    send({ type: 'pickerBroadcast', except: keepThisFrame ? FRAME_TOKEN : null });
  }

  function showHint() {
    // One banner per tab: the top page shows it (its top layer is above any iframe).
    if (!IS_TOP) return;
    const h = $('.hint');
    h.textContent = picker.mode === 'source'
      ? 'FieldBridge: click the value to capture  ·  Esc to cancel'
      : picker.mode === 'click'
        ? 'FieldBridge: click what should be clicked for you (button, checkbox, option, tab…)  ·  Esc to cancel'
        : 'FieldBridge: click the field to fill  ·  Esc to cancel';
    h.style.display = 'block';
  }

  function startPicker(mode) {
    stopPicker();
    tidyPdfText();
    ensureUi();
    picker.active = true;
    picker.mode = mode === 'target' || mode === 'click' ? mode : 'source';
    picker.selected = null;
    raiseUi();
    showHint();
    window.addEventListener('mousemove', onPickMove, true);
    window.addEventListener('mouseout', onPickLeave, true);
    window.addEventListener('click', onPickClick, true);
    window.addEventListener('keydown', onPickKey, true);
    window.addEventListener('scroll', onPickScroll, true);
    for (const t of BLOCKED) window.addEventListener(t, onPickBlock, true);
  }

  function stopPicker() {
    if (!picker.active) return;
    picker.active = false;
    picker.selected = null;
    picker.hovered = null;
    picker.shown = null;
    window.removeEventListener('mousemove', onPickMove, true);
    window.removeEventListener('mouseout', onPickLeave, true);
    window.removeEventListener('click', onPickClick, true);
    window.removeEventListener('keydown', onPickKey, true);
    window.removeEventListener('scroll', onPickScroll, true);
    for (const t of BLOCKED) window.removeEventListener(t, onPickBlock, true);
    picker.editing = null;
    if (ui.root) {
      $('.hint').style.display = 'none';
      $('.editor').hidden = true;
      $('.form').hidden = false;
      $('.panel').classList.remove('editing');
      $('.ed-frame').src = 'about:blank';
      $('.panel').hidden = true;
      $('.box').classList.remove('picked', 'other');
      placeBox(null);
    }
  }

  // While "Pick option" is on: the radio option under the mouse (clicking its label counts too).
  function radioFromEvent(e) {
    let el = e.composedPath()[0];
    if (!(el instanceof Element)) return null;
    el = elementAt(e.clientX, e.clientY, el) || el;
    const direct = el.closest(RADIO);
    if (direct) return direct;
    const label = el.closest('label');
    if (label && label.control && label.control.matches(RADIO)) return label.control;
    const wrap = el.closest('.x-form-type-radio, .x-form-cb-wrap, label, li, td');
    return wrap ? wrap.querySelector(RADIO) : null;
  }

  function onPickMove(e) {
    if (picker.selected && picker.subPick && !isOurs(e)) {
      const opt = radioFromEvent(e);
      placeBox(opt ? (opt.closest('.x-form-type-radio') || opt) : null, 'other');
      return;
    }
    if (picker.selected || isOurs(e)) return;
    const el = pickTargetFromEvent(e);
    if (el === picker.hovered) return;
    picker.hovered = el;
    placeBox(el);
  }

  // The mouse left this frame (e.g. moved into an iframe): drop this frame's highlight.
  function onPickLeave(e) {
    if (picker.selected || e.relatedTarget) return;
    picker.hovered = null;
    placeBox(null);
  }

  function onPickScroll() {
    if (picker.selected) placeBox(picker.shown || picker.selected, picker.shown && picker.shown !== picker.selected ? 'other' : null);
    else placeBox(picker.hovered);
  }

  function onPickBlock(e) {
    if (isOurs(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onPickClick(e) {
    if (isOurs(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (picker.selected && picker.subPick) { pickOption(e); return; }
    if (picker.selected) return; // panel is open; ignore clicks on the page
    if (picker.mode === 'source' && pdfAtPoint(e.clientX, e.clientY)) {
      // A PDF: read its text and pick values in the PDF panel, for a PDF template.
      broadcastPickerStop(false);
      stopPicker();
      readPdfHere({ panel: true });
      return;
    }
    const el = pickTargetFromEvent(e);
    if (el) { picker.clickPoint = { x: e.clientX, y: e.clientY }; openPanel(el); }
  }

  // "Pick option": fill the rule from a clicked radio option (its question, or else one of the
  // group's options to name the group, plus the clicked option as the one that must be selected).
  function pickOption(e) {
    const opt = radioFromEvent(e);
    picker.subPick = false;
    $('.pick-option').textContent = 'Pick option';
    if (!opt) {
      $('.when-state').textContent = 'That is not a radio option; try clicking the option or its text.';
      $('.when-state').className = 'when-state help bad';
      placeBox(picker.selected);
      return;
    }
    const group = groupOf(opt);
    const question = questionBefore(group);
    const optionNames = group.map(optionLabel).filter(Boolean);
    // Without a question, name the group by its longest option (the most distinctive one).
    $('.when-q').value = question || optionNames.slice().sort((a, b) => b.length - a.length)[0] || '';
    $('.when-sel').value = optionLabel(opt);
    placeBox(picker.selected);
    onWhenEdited();
  }

  // The panel's rule, as saved: a question unless the text is one of the group's options.
  function panelWhen() {
    const text = $('.when-q').value.trim();
    const selected = $('.when-sel').value.trim();
    if (!text && !selected) return null;
    const isOption = Array.from(document.querySelectorAll(RADIO)).some((o) => normLabel(optionLabel(o)) === normLabel(text));
    return Lib.cleanWhen(isOption ? { group: text, selected } : { question: text, selected });
  }

  function onWhenEdited() {
    const state = $('.when-state');
    const w = panelWhen();
    if (!w) {
      state.textContent = 'No rule: this is the default for the field.';
      state.className = 'when-state help';
    } else {
      const group = findGroup(w);
      if (!group) {
        state.textContent = w.question ? 'No radio group found after this question.' : 'No radio group has this option.';
        state.className = 'when-state help bad';
      } else if (!w.selected || !optionIn(group, w.selected)) {
        state.textContent = `Options: ${group.map(optionLabel).join(', ')}.`;
        state.className = 'when-state help bad';
      } else {
        const sel = selectedIn(group);
        state.textContent = `Found. Selected now: ${sel ? optionLabel(sel) : 'nothing'}.`;
        state.className = 'when-state help good';
      }
    }
    if (picker.mode === 'target' && $('.fill').value === '') setupValueControls();
    else updateNote();
  }

  function onPickKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      stopPicker();
      broadcastPickerStop(false);
    }
  }

  function openPanel(el) {
    // This frame got the click: the pickers in the other frames (and the top banner) stop.
    broadcastPickerStop(true);
    raiseUi();
    const isSource = picker.mode === 'source';
    const isClick = picker.mode === 'click';
    $('.hint').style.display = 'none';
    $('.title').textContent = isSource ? 'Capture this value as a source' : isClick ? 'Click this for me when it appears' : 'Fill this field';
    $('.preview').previousElementSibling.textContent = isSource ? 'Current value' : isClick ? 'Its text' : 'Current value of the field';
    for (const n of ui.root.querySelectorAll('.for-source')) n.hidden = !isSource;
    for (const n of ui.root.querySelectorAll('.for-target')) n.hidden = picker.mode !== 'target';
    for (const n of ui.root.querySelectorAll('.for-click')) n.hidden = !isClick;
    for (const n of ui.root.querySelectorAll('.for-label')) n.hidden = isClick;
    for (const n of ui.root.querySelectorAll('.for-rule')) n.hidden = isSource;
    $('.for-selector').hidden = false;
    showVisitBox(false);
    $('.when-help').textContent = (isClick ? '(optional; empty = always.' : '(optional; empty = the default rule.')
      + ' Checkboxes, sources, fields, page text and several conditions: Save + more settings…)';

    $('.name').value = '';
    $('.until').value = '';
    $('.value').value = '';
    $('.when-q').value = '';
    $('.when-sel').value = '';
    $('.when-state').textContent = '';
    picker.subPick = false;
    $('.pick-option').textContent = 'Pick option';
    $('.url').value = (() => { try { return new URL(pageHref()).host; } catch { return location.host; } })();
    $('.err').textContent = '';
    $('.panel').hidden = false;
    selectElement(el);
    (isSource ? $('.name') : isClick ? $('.ck-kind') : $('.fill')).focus();
  }

  function selectElement(el) {
    picker.selected = el;
    $('.box').classList.add('picked');
    $('.selector').value = buildSelector(el);
    if (picker.mode === 'click') {
      setClickPanel(detectClick(el));
      return;
    }
    const point = picker.clickPoint;
    picker.clickPoint = null;   // only the first selection (not "Parent") uses the clicked spot
    if (point) {
      const c = caretAt(point);
      picker.clickNode = c ? c.node : null;
    }
    if (picker.mode === 'source' && el.closest(VISIT_CARD)) {
      picker.choice = null;
      $('.label').value = '';
      $('.src-kind').value = 'visit';
      $('.src-seen').textContent = `(FieldBridge sees ${SOURCE_SEEN.visit}; change it if that's wrong)`;
      setupVisitRows(el);
      onSrcKindChanged();
      updateLookup();
      return;
    }
    const choice = picker.mode === 'source' ? choiceOf(el) : null;
    picker.choice = choice;
    let guess = null;
    let kind = 'text';
    if (choice && choice.kind === 'radio') {
      // A radio option: its group's question (or, without one, the group's longest option).
      const group = groupOf(choice.el);
      guess = questionBefore(group) || group.map(optionLabel).filter(Boolean).sort((a, b) => b.length - a.length)[0] || '';
      kind = 'radio';
    } else if (choice) {
      guess = optionLabel(choice.el);
      kind = 'checkbox';
    } else {
      guess = picker.mode === 'source' ? labelAtPoint(point) || (isFormField(el) || isCombo(el) ? labelOfField(el) : null) : labelOfField(el);
      if (!guess && picker.mode === 'source') {
        // Mid-sentence: the words before the click, found anywhere in a line.
        guess = phraseBeforePoint(point);
        if (guess) kind = 'after';
        else guess = labelBefore(el);
      }
    }
    $('.label').value = guess ? tidyLabel(guess) : '';
    if (picker.mode === 'source') {
      $('.src-kind').value = kind;
      $('.src-seen').textContent = `(FieldBridge sees ${SOURCE_SEEN[kind]}; change it if that's wrong)`;
      onSrcKindChanged();
    } else {
      $('.label-cap').textContent = 'Label text';
      $('.label-help').textContent = '(matched ignoring case, spaces and punctuation)';
    }
    if (picker.mode === 'target') {
      setupValueControls();
      const seen = detectTargetKind(el);
      const existing = findExistingTarget($('.label').value.trim(), $('.url').value.trim());
      $('.tg-kind').value = existing && existing.kind ? Lib.targetKind(existing) : seen;
      $('.tg-seen').textContent = `(FieldBridge sees ${TARGET_SEEN[seen]}; change it if that's wrong)`;
    }
    updateLookup();
  }

  const SOURCE_SEEN = { text: 'text or a field', after: 'words in a sentence', radio: 'a radio option', checkbox: 'a checkbox', visit: 'a visit card' };
  const TARGET_SEEN = { text: 'a text box', menu: 'a menu', suggest: 'a box with suggestions' };

  // The radio option or checkbox a picked element is or belongs to (its label counts): { kind, el } or null.
  function choiceOf(el) {
    const lab = el.closest('label');
    const ctl = lab && lab.control;
    for (const [sel, kind, wrap] of [[RADIO, 'radio', '.x-form-type-radio'], [CHECKBOXES, 'checkbox', '.x-form-type-checkbox']]) {
      const hit = el.closest(sel) || (ctl && ctl.matches(sel) ? ctl : null) || (el.closest(wrap) && el.closest(wrap).querySelector(sel))
        || (el.children.length <= 2 && [...el.querySelectorAll(sel)].length === 1 && normLabel(el.textContent).length <= 60 ? el.querySelector(sel) : null);
      if (hit) return { kind, el: hit };
    }
    return null;
  }

  // The source's kind as chosen in the panel.
  const srcKind = () => $('.src-kind').value;

  // Source kind changed: the label box asks for what that kind is found by.
  function onSrcKindChanged() {
    const k = srcKind();
    showVisitBox(k === 'visit');
    if (k === 'visit') {
      if (!$('.visit-rows').children.length) setupVisitRows(picker.selected);
      return;
    }
    const caps = {
      text: ['Label text', '(the text right before the value; matched ignoring case, spaces and punctuation; several: Phone | Callback)'],
      after: ['Words before the value', '(found anywhere in a line, e.g. "call back at" in "Please call back at 555-0100"; the text after them is captured)'],
      radio: ['Question', '(the text shown just before the radio group; or one of its options when it has no question)'],
      checkbox: ['Checkbox label', '(the text of the checkbox; captures "ticked" or "unticked")'],
    }[k];
    $('.label-cap').textContent = caps[0];
    $('.label-help').textContent = caps[1];
    const choice = k === 'radio' || k === 'checkbox';
    $('.src-until').hidden = choice;
    $('.for-selector').hidden = choice;
  }

  // A visit card: its own list of values replaces the name, label, selector and preview boxes.
  function showVisitBox(on) {
    $('.visit-box').hidden = !on;
    if (!on) $('.visit-rows').textContent = '';
    if (picker.mode !== 'source') { $('.preview').hidden = $('.preview').previousElementSibling.hidden = $('.more').hidden = false; return; }
    for (const sel of ['.src-name', '.for-label', '.src-until', '.for-selector', '.preview', '.more']) $(sel).hidden = on;
    $('.preview').previousElementSibling.hidden = on;
  }

  // One row per value of the card: tick, value, source name. The value that was clicked is ticked,
  // and so are the ones already captured (under the name they have).
  function setupVisitRows(el) {
    const box = $('.visit-rows');
    box.textContent = '';
    const saved = {};
    for (const [name, s] of Object.entries(mapping.sources)) {
      if (Lib.sourceKind(s) === 'visit' && !saved[s.visit] && urlMatches(s.url)) saved[s.visit] = { name, notes: !!s.dropNotes };
    }
    $('.visit-notes').checked = Object.values(saved).some((s) => s.notes);
    const clicked = clickedVisitPart(el);
    for (const p of Lib.VISIT_PARTS) {
      const row = document.createElement('div');
      row.className = 'visit-row';
      row.dataset.part = p.id;
      const tick = Object.assign(document.createElement('input'), { type: 'checkbox', className: 'vtick', checked: p.id === clicked || !!saved[p.id] });
      const cap = Object.assign(document.createElement('b'), { textContent: p.name });
      const name = Object.assign(document.createElement('input'), { className: 'vname', value: saved[p.id] ? saved[p.id].name : p.source, spellcheck: false, autocomplete: 'off' });
      name.setAttribute('aria-label', `Source name for ${p.name}`);
      tick.setAttribute('aria-label', `Capture ${p.name}`);
      tick.addEventListener('change', updateNote);
      name.addEventListener('input', () => { tick.checked = true; updateNote(); });
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); savePick(); } });
      row.append(tick, cap, document.createElement('span'), name);
      box.appendChild(row);
    }
  }

  function clickedVisitPart(el) {
    if (!el || !el.closest(VISIT_CARD)) return null;
    if (el.closest('.visit-list-indicators')) return 'status';
    if (el.closest('.orders-to-cancel-row')) return 'order';
    const item = el.closest('.visit-card-header-item') || el;
    const text = item.matches('[id^="visit-card-header-"]') ? item : item.querySelector('[id^="visit-card-header-"]');
    const part = text && item.querySelectorAll('[id^="visit-card-header-"]').length <= 1 ? text.id.split('-').pop() : '';
    return ['date', 'time', 'location'].includes(part) ? part : null;
  }

  const visitRows = () => Array.from($('.visit-rows').children).map((row) => ({
    part: row.dataset.part, ticked: row.querySelector('.vtick').checked, name: row.querySelector('.vname').value.trim(), shown: row.querySelector('span'),
  }));

  // The values as they would be captured now, from the highlighted card (which may not be the clicked one).
  function updateVisitLookup() {
    const cards = chosenVisits();
    for (const r of visitRows()) r.shown.textContent = cards.length ? readVisit(r.part, $('.visit-notes').checked) || '(none)' : '';
    const lookup = $('.lookup');
    const mine = picker.selected && picker.selected.closest(VISIT_CARD);
    const hit = !!mine && cards.includes(mine);
    if (!cards.length) { lookup.textContent = 'No visit is highlighted on this page now. The values are captured once one is.'; lookup.className = 'lookup warn'; }
    else if (hit || !mine) { lookup.textContent = cards.length > 1 ? `${cards.length} visits are highlighted: each different value gets its own line.` : 'These are read from the highlighted visit, whichever one that is.'; lookup.className = 'lookup good'; }
    else { lookup.textContent = 'You clicked a visit that is not highlighted. The values come from the highlighted one (shown in orange).'; lookup.className = 'lookup warn'; }
    picker.shown = hit ? mine : cards[0] || mine || picker.selected;
    placeBox(picker.shown, cards.length && mine && !hit ? 'other' : null);
    $('.box').classList.add('picked');
    updateNote();
  }

  async function saveVisitPick() {
    const err = $('.err');
    const rows = visitRows().filter((r) => r.ticked);
    if (!rows.length) { err.textContent = 'Tick at least one value.'; return; }
    if (rows.some((r) => !r.name)) { err.textContent = 'Give every ticked value a name.'; return; }
    if (rows.some((r) => /[{}]/.test(r.name))) { err.textContent = 'A name cannot contain { or }.'; return; }
    if (new Set(rows.map((r) => r.name)).size < rows.length) { err.textContent = 'Two ticked values have the same name.'; return; }
    err.textContent = '';
    const url = $('.url').value.trim();
    const dropNotes = $('.visit-notes').checked;
    for (const r of rows) {
      const reply = await send({ type: 'upsertSource', name: r.name, source: { url, visit: r.part, ...(dropNotes ? { dropNotes: true } : {}) } });
      if (!reply.ok) { err.textContent = `${r.name}: ${reply.error}`; return; }
      applyMapping(reply.result);
      delete lastSent[r.name];
    }
    stopPicker();
    scheduleCapture();
    toast(`Capturing ${rows.map((r) => `"${r.name}"`).join(', ')}`);
  }

  // A radio / checkbox source as the panel describes it.
  function panelChoiceSource() {
    const text = $('.label').value.trim();
    if (srcKind() === 'checkbox') return { checkbox: text };
    const isOption = Array.from(document.querySelectorAll(RADIO)).some((o) => normLabel(optionLabel(o)) === normLabel(text));
    return isOption ? { group: text } : { question: text };
  }

  // Source picker, radio or checkbox: does the text find the picked one, and what does it read now?
  function updateChoiceLookup() {
    const lookup = $('.lookup');
    const src = panelChoiceSource();
    const text = $('.label').value.trim();
    const picked = picker.choice && picker.choice.el;
    let found = null;
    let hits = false;
    if (text && src.checkbox !== undefined) {
      found = findCheckbox(text);
      hits = !!found && found === picked;
    } else if (text) {
      const group = findGroup(src);
      found = group ? (selectedIn(group) || group[0]) : null;
      hits = !!group && (!picked || group.includes(picked));
    }
    if (!text) { lookup.textContent = srcKind() === 'checkbox' ? 'Enter the checkbox label.' : 'Enter the question (or one of the options).'; lookup.className = 'lookup bad'; }
    else if (!found) { lookup.textContent = srcKind() === 'checkbox' ? 'No checkbox with this label.' : 'No radio group found for this text.'; lookup.className = 'lookup bad'; }
    else if (hits) { lookup.textContent = srcKind() === 'checkbox' ? 'This finds the checkbox you clicked.' : 'This finds the radio group you clicked.'; lookup.className = 'lookup good'; }
    else { lookup.textContent = 'This finds a different one (shown in orange).'; lookup.className = 'lookup warn'; }
    const now = found ? readSourceNow(src) : undefined;
    $('.preview').textContent = now === undefined ? '' : now === null || now === '' ? '(nothing selected)' : now;
    const shown = found || picker.selected;
    picker.shown = shown;
    placeBox(shown && (shown.closest('.x-form-type-radio, .x-form-type-checkbox, label') || shown), found && !hits ? 'other' : null);
    $('.box').classList.add('picked');
    updateNote();
  }

  const KEEP = '__keep__';
  const CUSTOM = '__custom__';

  // An existing target for this label: one saved with exactly this page pattern, otherwise one
  // whose page pattern matches the current page.
  function findExistingTarget(label, url) {
    if (!label) return null;
    const rule = ui.root ? Lib.whenKey(panelWhen()) : '';
    const same = (t) => t && t.label && normLabel(t.label) === normLabel(label) && Lib.whenKey(t.when) === rule;
    return mapping.targets.find((t) => same(t) && (t.url || '') === url)
      || mapping.targets.find((t) => same(t) && urlMatches(t.url))
      || null;
  }

  // Fills the "Fill with" / "Backup" dropdowns and pre-selects the current choice when this
  // field already has a target.
  function setupValueControls() {
    const names = Lib.allSourceNames(mapping);
    const fill = $('.fill');
    const backup = $('.backup');
    const existing = findExistingTarget($('.label').value.trim(), $('.url').value.trim());
    const parsed = existing ? Lib.parseSimpleValue(existing.value) : { fill: '', backup: '' };
    // Keep the existing target's page pattern so saving updates it instead of adding a second one.
    if (existing) $('.url').value = existing.url || '';

    const add = (sel, value, text) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      sel.appendChild(o);
    };
    const ensure = (sel, name) => {
      if (name && !Array.from(sel.options).some((o) => o.value === name)) add(sel, name, `${name} (not defined yet)`);
    };

    fill.textContent = '';
    backup.textContent = '';
    add(fill, '', names.length ? '— choose a source —' : '— no sources yet —');
    if (!parsed) add(fill, KEEP, 'Keep current value (complex; edit in Options)');
    for (const n of names) add(fill, n, n);
    add(fill, CUSTOM, 'Combine / custom…');
    add(backup, '', '— none —');
    for (const n of names) add(backup, n, n);

    $('.value').value = '';
    if (!parsed) {
      fill.value = KEEP;
      backup.value = '';
    } else {
      if (parsed.custom !== undefined) {
        fill.value = CUSTOM;
        $('.value').value = parsed.custom;
      } else {
        ensure(fill, parsed.fill);
        fill.value = parsed.fill;
      }
      ensure(backup, parsed.backup);
      backup.value = parsed.backup || '';
    }
    onFillChanged();
  }

  function onFillChanged() {
    const v = $('.fill').value;
    $('.custom-row').hidden = picker.mode !== 'target' || v !== CUSTOM;
    $('.backup').disabled = v === KEEP;
    updateNote();
  }

  // Re-runs the lookup with the label (or the selector, when there is no label) and shows whether
  // it finds the element that was clicked.
  function updateLookup() {
    if (picker.mode === 'click') { updateClickLookup(); return; }
    const isSource = picker.mode === 'source';
    if (isSource && srcKind() === 'visit') { updateVisitLookup(); return; }
    if (isSource && (srcKind() === 'radio' || srcKind() === 'checkbox')) { updateChoiceLookup(); return; }
    const label = $('.label').value.trim();
    const sel = $('.selector').value.trim();
    const lookup = $('.lookup');
    $('.for-selector').classList.toggle('dim', !!label);

    let found = null;
    let how = '';
    const anywhere = isSource && srcKind() === 'after';
    let afterValue = null;
    let afterStart = null;
    if (label && anywhere) {
      const hit = pickedAfter(label);
      found = hit ? hit.line : null;
      afterValue = hit ? hit.value : null;
      afterStart = hit ? hit.start : null;
      how = 'phrase';
    } else if (label) {
      found = isSource ? findSourceByLabel(label) : findTargetByLabel(label);
      how = 'label';
    } else if (sel) {
      const all = safeQueryAll(sel);
      if (!all) { lookup.textContent = 'The selector is not valid CSS.'; lookup.className = 'lookup bad'; }
      found = all && all[0] ? all[0] : null;
      how = 'selector';
    }

    if (!label && !sel) {
      lookup.textContent = 'Enter label text (or a selector).';
      lookup.className = 'lookup bad';
    } else if (!found) {
      if (how === 'label' || how === 'phrase' || safeQueryAll(sel)) {
        lookup.textContent = how === 'phrase' ? 'These words are not in any line of this page.'
          : how === 'label' ? `No visible ${isSource ? 'value' : 'field'} found for this label.`
          : 'The selector matches nothing.';
        lookup.className = 'lookup bad';
      }
    } else if (found === picker.selected || ((lineLabels.has(found) || how === 'phrase') && found.contains(picker.selected))) {
      lookup.textContent = how === 'phrase' ? 'These words find this line.' : `The ${how} finds this element.`;
      lookup.className = 'lookup good';
    } else {
      lookup.textContent = `The ${how} finds a different element (shown in orange).`;
      lookup.className = 'lookup warn';
    }

    picker.shown = found || picker.selected;
    const sameLine = found && (lineLabels.has(found) || how === 'phrase') && found.contains(picker.selected);
    const shownEl = found || picker.selected;
    const until = isSource ? $('.until').value.trim() : '';
    let shown = '';
    if (shownEl) {
      if (how === 'phrase' && found) {
        const longer = until ? readUntil(afterStart, until, false) : null;
        shown = longer !== null ? longer : afterValue;
      } else if (found && how === 'label') shown = sourceText(shownEl, { label, until });
      else shown = isSource && until ? sourceText(shownEl, { until }) : readElement(shownEl);
    }
    $('.preview').textContent = shownEl ? (shown || '(empty)') : '';
    // In PDF text the "line" is the whole page: frame the piece where the value starts instead.
    const start = how === 'phrase' ? afterStart : valueStart;
    if (picker.shown && picker.shown.matches(PDF_MARK) && start && start.node) {
      const runs = layerRuns(picker.shown);
      const pos = (run) => start.node.compareDocumentPosition(run);
      // the first piece from the value's start on that holds a letter or digit of it
      const piece = runs.find((run) => {
        if (run.contains(start.node)) return /[\p{L}\p{N}]/u.test(String(start.node.nodeValue || '').slice(start.offset || 0));
        return (pos(run) & Node.DOCUMENT_POSITION_FOLLOWING) && /[\p{L}\p{N}]/u.test(run.textContent);
      });
      if (piece) picker.shown = piece;
    }
    placeBox(picker.shown, found && found !== picker.selected && !sameLine ? 'other' : null);
    $('.box').classList.add('picked');
    if (until && found && isSource && !shownEndsAt(found, how, label, until)) {
      lookup.textContent += ` "${until}" does not come after the value: it stops at the end of its line.`;
    }
    updateNote();
  }

  // Click mode: does the row as entered find the element that was picked?
  function updateClickLookup() {
    const lookup = $('.lookup');
    const row = panelClick();
    const kind = Lib.clickKind(row);
    const missing = kind === 'option' ? !(row.question || row.group) || !row.option
      : !(row.button || row.checkbox || row.text || row.selector);
    let found = null;
    if (missing) {
      lookup.textContent = 'Fill in what to find.';
      lookup.className = 'lookup bad';
    } else {
      found = findClickElement(row);
      if (!found) {
        lookup.textContent = 'Nothing visible on the page matches this.';
        lookup.className = 'lookup bad';
      } else if (sameClickTarget(found, picker.selected)) {
        lookup.textContent = 'This finds the element you clicked.';
        lookup.className = 'lookup good';
      } else {
        lookup.textContent = 'This finds a different element (shown in orange); make the text more specific.';
        lookup.className = 'lookup warn';
      }
    }
    const shown = found || picker.selected;
    picker.shown = shown;
    placeBox(shown && shown.closest('.x-form-type-radio, .x-form-type-checkbox') || shown, found && !sameClickTarget(found, picker.selected) ? 'other' : null);
    $('.box').classList.add('picked');
    const textEl = shown && (shown.matches(RADIO) || shown.matches(CHECKBOXES)) ? null : shown;
    $('.preview').textContent = textEl ? (readText(textEl) || '(no text)') : (shown ? optionLabel(shown) : '');
    if (kind === 'checkbox' && shown) $('.preview').textContent += isSelected(shown) ? '  (ticked now)' : '  (not ticked now)';
    updateNote();
  }

  function updateNote() {
    let note = '';
    if (picker.mode === 'click') {
      const row = panelClick();
      const n = Lib.normLabel;
      const same = mapping.clicks.find((c) => (c.url || '') === row.url && Lib.clickKind(c) === Lib.clickKind(row)
        && n(Lib.describeClick(c)) === n(Lib.describeClick(row)));
      if (same) note = 'This is already in the list; saving updates it.';
      if (Lib.clickKind(row) === 'button' && !row.onlyIfText) {
        note += (note ? ' ' : '') + 'Tip: if clicking it reloads the page, set "Only if its text contains" so it isn\'t clicked again and again.';
      }
    } else if (picker.mode === 'source' && srcKind() === 'visit') {
      const taken = visitRows().filter((r) => r.ticked && mapping.sources[r.name] && mapping.sources[r.name].visit !== r.part).map((r) => `"${r.name}"`);
      if (taken.length) note = `${taken.join(', ')} already exist${taken.length > 1 ? '' : 's'} and capture${taken.length > 1 ? '' : 's'} something else; saving replaces it.`;
    } else if (picker.mode === 'source') {
      const name = $('.name').value.trim();
      if (name && mapping.sources[name]) note = `"${name}" already exists; saving replaces it.`;
    } else {
      const existing = findExistingTarget($('.label').value.trim(), $('.url').value.trim());
      const fill = $('.fill').value;
      const used = fill === CUSTOM ? Lib.templateNames($('.value').value) : (fill && fill !== KEEP ? [fill] : []);
      if ($('.backup').value && fill !== KEEP) used.push($('.backup').value);
      const unknown = [...new Set(used)].filter((n) => !mapping.sources[n]);
      if (existing) note = panelWhen()
        ? 'This field already has a rule for this option; saving updates it (transforms are kept).'
        : 'This field already has a default target; saving updates it (transforms are kept).';
      if (unknown.length) note += (note ? ' ' : '') + `No source named ${unknown.map((n) => `"${n}"`).join(', ')} yet.`;
    }
    $('.note').textContent = note;
  }

  // "Save + more settings…": after saving, the panel shows the Options page's own settings for
  // that one row (options.html?focus=...). The page is no longer picked from meanwhile.
  function openEditor(table, key, title, after) {
    for (const [t, fn] of [['mousemove', onPickMove], ['mouseout', onPickLeave], ['click', onPickClick],
      ['keydown', onPickKey], ['scroll', onPickScroll]]) window.removeEventListener(t, fn, true);
    for (const t of BLOCKED) window.removeEventListener(t, onPickBlock, true);
    const url = chrome.runtime.getURL(`options.html?focus=${table}&key=${encodeURIComponent(key)}`);
    picker.editing = { after, url };
    placeBox(null);
    $('.form').hidden = true;
    $('.editor').hidden = false;
    $('.panel').classList.add('editing');
    $('.ed-title').textContent = title;
    $('.ed-frame').src = url;
  }

  async function closeEditor() {
    const after = picker.editing && picker.editing.after;
    stopPicker();
    await refreshMapping(true);
    if (after) after(true);
  }

  async function saveClickPick(opts = {}) {
    const err = $('.err');
    const row = panelClick();
    const kind = Lib.clickKind(row);
    if (kind === 'option' ? !(row.question || row.group) || !row.option : !(row.button || row.checkbox || row.text || row.selector)) {
      err.textContent = 'Fill in what to find.';
      return;
    }
    if (!findClickElement(row)) { err.textContent = 'Nothing visible on the page matches this.'; return; }
    if (row.when && !row.when.selected) { err.textContent = 'Enter the option that must be selected (or Clear the rule).'; return; }
    err.textContent = '';
    const r = await send({ type: 'upsertClick', click: row });
    if (!r.ok) { err.textContent = r.error; return; }
    applyMapping(r.result);
    const after = () => toast(`Will click ${Lib.describeClick(row)} when it appears (while auto-fill is on)`);
    const index = Lib.clickIndex(r.result.clicks, row);
    if (opts.more && index >= 0) { openEditor('click', String(index), `Clicking ${Lib.describeClick(row)}`, after); return; }
    stopPicker();
    after();
  }

  async function savePick(opts = {}) {
    if (picker.mode === 'click') { saveClickPick(opts); return; }
    const isSource = picker.mode === 'source';
    if (isSource && srcKind() === 'visit') { saveVisitPick(); return; }
    const label = tidyLabel($('.label').value);
    const selector = $('.selector').value.trim();
    const url = $('.url').value.trim();
    const err = $('.err');

    if (isSource && (srcKind() === 'radio' || srcKind() === 'checkbox')) {
      const name = $('.name').value.trim();
      const src = panelChoiceSource();
      if (!label) { err.textContent = srcKind() === 'checkbox' ? 'Enter the checkbox label.' : 'Enter the question (or one of the options).'; return; }
      if (src.checkbox !== undefined ? !findCheckbox(label) : !findGroup(src)) { err.textContent = 'This finds nothing on this page.'; return; }
      if (!name) { err.textContent = 'Give the source a name.'; $('.name').focus(); return; }
      if (/[{}]/.test(name)) { err.textContent = 'The name cannot contain { or }.'; return; }
      return saveSourceMsg({ type: 'upsertSource', name, source: { url, ...src } }, opts);
    }
    const anywhere = isSource && srcKind() === 'after';
    const picked = anywhere && label ? pickedAfter(label) : null;
    const located = label
      ? (anywhere ? picked : isSource ? findSourceByLabel(label) : findTargetByLabel(label))
      : (selector ? safeQuery(selector) : null);
    if (!label && !selector) { err.textContent = 'Enter label text or a selector.'; return; }
    if (anywhere && !label) { err.textContent = 'Enter the words that come before the value.'; return; }
    if (!located) { err.textContent = anywhere ? 'These words are not in any line of this page.' : `The ${label ? 'label' : 'selector'} finds nothing on this page.`; return; }

    const place = anywhere ? { url, after: label, ...(picked.occurrence > 1 ? { occurrence: picked.occurrence } : {}) } : label ? { url, label } : { url, selector };
    const until = isSource ? $('.until').value.trim() : '';
    if (until) place.until = until;
    let msg;
    if (isSource) {
      const name = $('.name').value.trim();
      if (!name) { err.textContent = 'Give the source a name.'; $('.name').focus(); return; }
      if (/[{}]/.test(name)) { err.textContent = 'The name cannot contain { or }.'; return; }
      msg = { type: 'upsertSource', name, source: place };
    } else {
      const fill = $('.fill').value;
      const target = { ...place, kind: $('.tg-kind').value };
      if (fill !== KEEP) {
        if (!fill) { err.textContent = 'Choose a source to fill this field with.'; $('.fill').focus(); return; }
        const custom = fill === CUSTOM ? $('.value').value.replace(/^\s+|\s+$/g, '') : null;
        if (fill === CUSTOM && !custom) { err.textContent = 'Enter the template, e.g. {patientFirst} {patientLast}.'; $('.value').focus(); return; }
        target.value = Lib.buildSimpleValue({ fill: fill === CUSTOM ? '' : fill, custom, backup: $('.backup').value });
      }
      const when = panelWhen();
      if (when) {
        if (!when.selected) { err.textContent = 'Enter the option that must be selected (or Clear the rule).'; return; }
        target.when = when;
      }
      msg = { type: 'upsertTarget', target };
    }

    return saveSourceMsg(msg, opts);
  }

  // Sends a picked source or target to be saved, then captures or fills it.
  async function saveSourceMsg(msg, opts) {
    const isSource = msg.type === 'upsertSource';
    const err = $('.err');
    err.textContent = '';
    const r = await send(msg);
    if (!r.ok) { err.textContent = r.error; return; }

    applyMapping(r.result);
    const after = async (edited) => {
      if (isSource) {
        delete lastSent[msg.name];
        scheduleCapture();
        toast(edited ? 'Saved: capturing it now' : `Capturing "${msg.name}"`);
      } else {
        const fr = await runFill({ force: true, fetch: true });
        const name = targetName(msg.target);
        toast(fr.filled.includes(name) ? `Filled "${name}"` : `"${name}" will fill once its data is captured`);
      }
    };
    if (opts.more) {
      if (isSource) { openEditor('source', msg.name, `Source "${msg.name}"`, after); return; }
      const index = Lib.targetIndex(r.result.targets, msg.target);
      if (index >= 0) { openEditor('target', String(index), `Field "${targetName(msg.target)}"`, after); return; }
    }
    stopPicker();
    after();
  }

  // ---------------------------------------------------------------- messages from popup / background

  chrome.runtime.onMessage.addListener(onMessage);
  // In the FieldBridge PDF viewer (an extension page) the popup can also call this directly.
  if (location.protocol === 'chrome-extension:') {
    globalThis.__fieldbridgeMessage = (msg) => new Promise((resolve) => { if (onMessage(msg, {}, resolve) !== true) setTimeout(() => resolve(undefined), 0); });
  }
  function onMessage(msg, sender, sendResponse) {
    if (!msg || dead) return false;
    switch (msg.type) {
      case 'ping':
        sendResponse({ ok: true });
        return false;
      case 'startPicker':
        refreshMapping(true).finally(() => startPicker(msg.mode));
        sendResponse({ ok: true });
        return false;
      case 'fillNow':
        runFill({ force: true, fetch: true }).then((result) => sendResponse({ ok: true, result }));
        return true;
      case 'restoreRecord':
        restoreRecord(msg.record).then((result) => sendResponse({ ok: true, result }), (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      case 'status':
        refreshMapping(true)
          .then((r) => pageStatus().then((result) => sendResponse({ ok: true, result, mappingError: r.ok ? null : r.error })));
        return true;
      case 'readPdf':                     // the shortcut, from a frame without a PDF or a Chrome shortcut
        sendResponse({ ok: true, result: pdfInFrame() });
        if (pdfInFrame()) readPdfHere({});
        return false;
      case 'pdfCheck':
        try { sendResponse({ ok: true, result: pdfCheck() }); } catch (e) { sendResponse({ ok: true, result: { frame: location.protocol, error: String(e && e.message) } }); }
        return false;
      case 'mappingChanged':
        if (msg.mapping) applyMapping(msg.mapping);
        return false;
      case 'pickerStop':
        if (msg.except !== FRAME_TOKEN) stopPicker();
        return false;
      case 'toast':                       // the result of a shortcut, from the background worker
        if (IS_TOP) toast(msg.text, !!msg.bad);
        return false;
      default:
        return false;
    }
  }

  // ---------------------------------------------------------------- shortcuts

  // Page shortcuts (Options -> Shortcuts): work in every frame where FieldBridge runs. The key press
  // is kept from the page, and the background worker does the action for the whole tab.
  document.addEventListener('keydown', (e) => {
    if (dead || e.repeat) return;
    const map = settings.shortcuts;
    if (!map || typeof map !== 'object') return;
    const combo = Lib.keyCombo(e);
    if (!combo) return;
    const action = Object.keys(map).find((a) => map[a] === combo);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action === 'readPdf' && pdfInFrame()) { readPdfHere({}); return; }
    send({ type: 'shortcut', action });
  }, true);

  // ---------------------------------------------------------------- crash recovery (form records)

  // On the target app's pages (or the pages in Options -> "Record on pages"), what is in the form
  // is kept on the server as a record: every field by its label, the radio and checkbox choices,
  // and the buttons clicked, with the time. It is saved a moment after each change. The server
  // keeps it encrypted, for "recordHours" (72 by default). After a crash the popup's Restore puts
  // the fields back; the clicks are only listed (pressing Save again on its own could do harm).
  // A record is named by the date and time plus the "recordNames" values (Agent, MRN, ...): a
  // captured value with that name, else a field on the page with that label.
  const RECORD_SAVE_MS = 1500;
  const RECORD_MAX_CLICKS = 200;
  const LIST_PARTS = '[role="listbox"], .p-select-overlay, .p-autocomplete-overlay, .x-boundlist, fieldbridge-ui';
  const recorder = {
    id: null, key: null,   // this page's record and the names it was started with
    clicks: [],            // buttons clicked on this page, oldest first
    timer: null, busy: false, again: false,
    lastSent: '', lastFields: 0, savedAt: null, error: null,
  };

  function recordingHere() {
    if (!settings.recordForms || dead) return false;
    const pages = String(settings.recordPages || '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
    return pages.length ? pages.some((p) => urlMatches(p)) : pageTargets().length > 0;
  }

  const newRecordId = () => `${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}_${Math.random().toString(36).slice(2, 10)}`;

  // A field's value as seen on screen ('' = nothing in it).
  function recordValue(el) {
    if (el instanceof HTMLSelectElement) {
      const o = el.selectedOptions[0];
      return o && o.value !== '' ? normalize(o.text) : '';
    }
    if (isCombo(el)) {
      if (el.matches('.p-placeholder') || el.querySelector('.p-placeholder')) return '';
      return normalize(el.textContent);
    }
    if (el.isContentEditable) return editableText(el);
    return String(el.value ?? '');
  }

  // Everything in the form now: [{label, occurrence?, kind, value}] in page order.
  function recordFields() {
    const out = [];
    const seen = new Map();   // label -> how many fields so far had it
    const add = (label, entry) => {
      const k = normLabel(label);
      const n = (seen.get(k) || 0) + 1;
      seen.set(k, n);
      out.push({ label, ...(n > 1 ? { occurrence: n } : {}), ...entry });
    };
    for (const el of document.querySelectorAll(TARGETABLE)) {
      if (el.closest(LIST_PARTS) || !isVisible(el)) continue;
      if (el instanceof HTMLInputElement && /^(password|file|radio|checkbox|hidden|button|submit|reset|image)$/i.test(el.type || '')) continue;
      if (el.disabled || safeMatches(el, RADIO) || safeMatches(el, CHECKBOXES)) continue;
      const label = tidyLabel(labelOfField(el) || '');
      if (!label) continue;
      const value = recordValue(el);
      // Every labelled field counts for the numbering, so "Phone (2nd)" finds the same box again.
      if (!value.trim()) { seen.set(normLabel(label), (seen.get(normLabel(label)) || 0) + 1); continue; }
      add(label, { kind: detectTargetKind(el), value });
    }
    // Radio groups: the chosen option, under the question (or, without one, the group's options).
    const groups = new Set();
    let texts = null;       // read once, for the questions of all groups
    let fieldLabels = null;
    for (const opt of document.querySelectorAll(RADIO)) {
      if (!isVisible(opt) || opt.closest(LIST_PARTS)) continue;
      const group = groupOf(opt);
      const id = group[0];
      if (groups.has(id)) continue;
      groups.add(id);
      const sel = selectedIn(group);
      if (!sel) continue;
      if (!texts) {
        texts = shownTexts();
        fieldLabels = [...document.querySelectorAll('label')].filter((l) => l.htmlFor || l.control).map((l) => ({ l, t: normLabel(tidyLabel(labelText(l))) }));
      }
      let question = tidyLabel(questionBefore(group, texts) || '');
      // The text just before the group may be another field's label (no question of its own).
      if (question && fieldLabels.some(({ l, t }) => t === normLabel(question) && !group.some((o) => o.labels && [...o.labels].includes(l)))) question = '';
      out.push({ label: question || group.map(optionLabel).join(' / '), kind: 'radio', ...(question ? { question } : { group: optionLabel(group[0]) }), value: optionLabel(sel) });
    }
    for (const box of document.querySelectorAll(CHECKBOXES)) {
      if (!isVisible(box) || box.closest(LIST_PARTS)) continue;
      const label = optionLabel(box);
      if (label) out.push({ label, kind: 'checkbox', value: isSelected(box) ? 'ticked' : 'unticked' });
    }
    return out;
  }

  // The record's names: {Agent: "...", MRN: "..."}; a name with no value is left out.
  async function recordNames() {
    const names = Array.isArray(settings.recordNames) ? settings.recordNames : String(settings.recordNames || '').split(',');
    const wanted = names.map((n) => String(n).trim()).filter(Boolean);
    const out = {};
    if (!wanted.length) return out;
    const d = await getData(true);
    const lookup = storedLookup(d.data);
    const stored = d.data && d.data.fields ? Object.keys(d.data.fields) : [];
    for (const n of wanted) {
      const key = stored.find((k) => normLabel(k) === normLabel(n));
      let v = key ? lookup(key) : null;
      if (v === null || v === undefined || !String(v).trim()) {
        const el = findTargetByLabel(n);
        v = el ? recordValue(el) : '';
      }
      if (String(v ?? '').trim()) out[n] = normalize(String(v));
    }
    return out;
  }

  function scheduleRecord(ms = RECORD_SAVE_MS) {
    if (!recordingHere()) return;
    clearTimeout(recorder.timer);
    recorder.timer = setTimeout(saveRecordNow, ms);
  }

  async function saveRecordNow() {
    if (recorder.busy) { recorder.again = true; return; }
    if (!recordingHere()) return;
    recorder.busy = true;
    try {
      const fields = step('crash recovery record', recordFields);
      if (!fields.length && !recorder.clicks.length) return;
      const names = await recordNames();
      const key = Object.values(names).map(normLabel).join('|');
      // Another case (other names) is another record; names that only now appeared (the MRN got
      // filled in) still belong to the record this page started.
      if (!recorder.id || (recorder.key && key && key !== recorder.key)) {
        if (recorder.id) recorder.clicks = recorder.clicks.slice(-1);   // the click that switched cases
        recorder.id = newRecordId();
        recorder.lastSent = '';
      }
      if (key) recorder.key = key;
      const record = {
        keepHours: Math.max(1, Number(settings.recordHours) || DEFAULTS.recordHours),
        url: pageHref(), title: document.title || '', names, fields, clicks: recorder.clicks,
      };
      const body = JSON.stringify(record);
      if (body === recorder.lastSent) return;
      const r = await send({ type: 'saveRecord', id: recorder.id, record });
      if (r.ok) { recorder.lastSent = body; recorder.lastFields = fields.length; recorder.savedAt = new Date().toISOString(); recorder.error = null; }
      else recorder.error = r.error;   // server off: tried again at the next change
    } finally {
      recorder.busy = false;
      if (recorder.again) { recorder.again = false; scheduleRecord(); }
    }
  }

  function onRecordInput(e) {
    if (!recordingHere() || (e.target instanceof Element && e.target.closest('fieldbridge-ui'))) return;
    scheduleRecord();
  }

  // A button (or tab, menu item, link) clicked: logged with the time.
  function onRecordClick(e) {
    if (!recordingHere() || !(e.target instanceof Element) || e.target.closest('fieldbridge-ui')) return;
    const b = e.target.closest(`${BUTTONS}, [role=tab], [role=menuitem], a[href]`);
    // A menu's own arrow or clear button is not worth listing (the choice is in the fields).
    const menuPart = b && (b.matches('[class*="trigger"], [class*="dropdown"], [class*="clear"]') || b.closest('.p-select, .p-autocomplete, .p-dropdown, .x-form-trigger-wrap'));
    if (b && !menuPart && !b.closest(LIST_PARTS)) {
      const text = normalize(buttonText(b) || b.getAttribute('aria-label') || b.getAttribute('title') || '');
      if (/[\p{L}\p{N}]/u.test(text)) {
        recorder.clicks.push({ text: text.slice(0, 80), at: new Date().toISOString() });
        if (recorder.clicks.length > RECORD_MAX_CLICKS) recorder.clicks.splice(0, recorder.clicks.length - RECORD_MAX_CLICKS);
      }
    }
    scheduleRecord();   // a menu entry or radio clicked changes the form too
  }

  document.addEventListener('input', onRecordInput, true);
  document.addEventListener('change', onRecordInput, true);
  document.addEventListener('click', onRecordClick, true);

  // Puts a record's fields back on this page (each frame does the fields it has). The page then
  // carries on with the same record. Returns {restored: ["Location", "Phone (2nd)", ...]}.
  async function restoreRecord(rec) {
    const restored = [];
    const keyOf = (f) => f.label + (f.occurrence > 1 ? ` (${f.occurrence}${['', 'st', 'nd', 'rd'][f.occurrence] || 'th'})` : '');
    for (const f of (rec && rec.fields) || []) {
      try {
        if (f.kind === 'radio') {
          const group = findGroup(f.question ? { question: f.question } : { group: f.group });
          const opt = group && optionIn(group, f.value);
          if (!opt) continue;
          if (!isSelected(opt)) realClick(opt);
          restored.push(keyOf(f));
        } else if (f.kind === 'checkbox') {
          const box = findCheckbox(f.label);
          if (!box) continue;
          if (isSelected(box) !== (f.value === 'ticked')) box.click();
          restored.push(keyOf(f));
        } else {
          const el = findTargetByLabel(f.label, f.occurrence || 1);
          if (!el) continue;
          if (normLabel(recordValue(el)) === normLabel(f.value)) { restored.push(keyOf(f)); continue; }
          const kind = ['menu', 'suggest'].includes(f.kind) ? f.kind : 'auto';
          if (await setFieldValue(el, f.value, kind, {})) restored.push(keyOf(f));
        }
      } catch (e) {
        console.warn('[FieldBridge] restoring a field failed:', e && e.message);
      }
    }
    if (restored.length && rec.id) {
      recorder.id = rec.id;
      recorder.key = Object.values(rec.names || {}).map(normLabel).join('|') || null;
      recorder.clicks = Array.isArray(rec.clicks) ? rec.clicks.slice() : [];
      recorder.lastSent = '';
      scheduleRecord();
    }
    return { restored };
  }

  // ---------------------------------------------------------------- start

  async function init() {
    try {
      settings = { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
    } catch { /* keep defaults */ }

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || dead) return;
      let changed = false;
      for (const key of Object.keys(DEFAULTS)) {
        if (changes[key]) { settings[key] = changes[key].newValue; changed = true; }
      }
      if (!changed) return;
      if (changes.readPdfs) { keptText = null; pdfLookNext = 0; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } // restart with the new interval
      updateDiagnostics();
      updateActivity();
    });

    updateDiagnostics();
    await refreshMapping();

    // Single-page apps change the URL without reloading.
    setInterval(() => {
      if (dead) return;
      if (pageHref() !== lastHref) {
        lastHref = pageHref();
        updateActivity();
      }
    }, 1000);

    setInterval(() => step('look for a PDF preview', watchPdfPreview), 1000);

    // Pick up mapping edits made from the other browser.
    setInterval(() => { if (!dead) refreshMapping(); }, 15000);
  }

  init();
})();
