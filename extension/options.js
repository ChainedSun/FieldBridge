const $ = (id) => document.getElementById(id);

function bg(msg) {
  return chrome.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: String(e) }));
}

function status(id, text, ok) {
  const el = $(id);
  el.textContent = text;
  el.className = 'status ' + (ok === true ? 'ok' : ok === false ? 'bad' : '');
}

// ---------------------------------------------------------------- settings

async function loadSettings() {
  const s = await chrome.storage.local.get(['serverUrl', 'pollSeconds']);
  $('serverUrl').value = s.serverUrl || 'http://localhost:8765';
  $('pollSeconds').value = s.pollSeconds || 2;
}

$('saveSettings').addEventListener('click', async () => {
  let url = $('serverUrl').value.trim() || 'http://localhost:8765';
  url = url.replace(/\/+$/, '');
  if (!/^http:\/\/localhost(:\d+)?$/i.test(url)) {
    status('settingsStatus', 'Use http://localhost:<port> (the extension only has permission for localhost).', false);
    return;
  }
  const poll = Math.min(60, Math.max(1, parseInt($('pollSeconds').value, 10) || 2));
  await chrome.storage.local.set({ serverUrl: url, pollSeconds: poll });
  $('serverUrl').value = url;
  $('pollSeconds').value = poll;
  status('settingsStatus', 'Saved.', true);
  loadMapping();
  loadData();
});

// ---------------------------------------------------------------- crash recovery

const RECORD_DEFAULTS = { recordForms: true, recordHours: 72, recordNames: ['Agent', 'MRN'], recordPages: '' };

function recordNameRow(value = '') {
  const row = document.createElement('div');
  row.className = 'rn';
  const input = Object.assign(document.createElement('input'), { type: 'text', value, placeholder: 'e.g. MRN' });
  const del = Object.assign(document.createElement('button'), { type: 'button', textContent: '✕', title: 'Remove this field' });
  del.addEventListener('click', () => row.remove());
  row.append(input, del);
  $('recordNames').appendChild(row);
  return input;
}

async function loadRecording() {
  const s = { ...RECORD_DEFAULTS, ...(await chrome.storage.local.get(Object.keys(RECORD_DEFAULTS))) };
  $('recordForms').checked = s.recordForms !== false;
  $('recordHours').value = s.recordHours;
  $('recordPages').value = s.recordPages || '';
  $('recordNames').textContent = '';
  for (const n of Array.isArray(s.recordNames) ? s.recordNames : []) recordNameRow(n);
}

$('addRecordName').addEventListener('click', () => recordNameRow().focus());

$('saveRecording').addEventListener('click', async () => {
  const hours = Math.min(720, Math.max(1, parseInt($('recordHours').value, 10) || 72));
  const names = [...$('recordNames').querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
  await chrome.storage.local.set({ recordForms: $('recordForms').checked, recordHours: hours, recordNames: names, recordPages: $('recordPages').value.trim() });
  await loadRecording();
  status('recordingStatus', 'Saved.', true);
});

loadRecording();

$('testServer').addEventListener('click', async () => {
  status('settingsStatus', 'Testing…');
  const r = await bg({ type: 'health' });
  status('settingsStatus', r.ok ? 'Server is online.' : r.error, r.ok);
});

// ---------------------------------------------------------------- mapping

async function loadMapping() {
  const r = await bg({ type: 'getMapping', fresh: true });
  if (!r.ok) { status('mappingStatus', r.error, false); renderTables(); return; }
  $('mapping').value = JSON.stringify(r.result, null, 2);
  status('mappingStatus', 'Loaded.');
  renderTables();
}

function parseMappingText() {
  try {
    const m = JSON.parse($('mapping').value);
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('The mapping must be a JSON object.');
    if (m.sources !== undefined && (typeof m.sources !== 'object' || Array.isArray(m.sources))) {
      throw new Error('"sources" must be an object of named sources.');
    }
    if (m.targets !== undefined && !Array.isArray(m.targets)) {
      throw new Error('"targets" must be a list.');
    }
    return m;
  } catch (e) {
    status('mappingStatus', 'Invalid JSON: ' + e.message, false);
    return null;
  }
}

$('reloadMapping').addEventListener('click', loadMapping);

$('formatMapping').addEventListener('click', () => {
  const m = parseMappingText();
  if (m) { $('mapping').value = JSON.stringify(m, null, 2); status('mappingStatus', 'Formatted.'); renderTables(); }
});

$('saveMapping').addEventListener('click', async () => {
  const m = parseMappingText();
  if (!m) return;
  const r = await bg({ type: 'saveMapping', mapping: m });
  if (!r.ok) { status('mappingStatus', r.error, false); return; }
  $('mapping').value = JSON.stringify(r.result, null, 2);
  status('mappingStatus', 'Saved.', true);
  renderTables();
});

// Keep the table in step with hand edits in the JSON box (no saving).
let jsonTimer = null;
$('mapping').addEventListener('input', () => {
  clearTimeout(jsonTimer);
  jsonTimer = setTimeout(renderTables, 400);
});

// ---------------------------------------------------------------- one-row mode
// options.html?focus=source&key=<name> | focus=target&key=<index> | focus=click&key=<index>
// shows only that row's settings, top to bottom. The on-page picker opens it in its panel after
// saving, so every setting of this page is there too. Rows are tagged with data-key when drawn.

const FOCUS = (() => {
  const q = new URLSearchParams(location.search);
  const table = q.get('focus');
  return ['source', 'target', 'click'].includes(table) ? { table, key: q.get('key') || '' } : null;
})();
const FOCUS_TABLE = { source: 'sources', target: 'targets', click: 'clicks' };

function applyFocus(table, tbody) {
  if (!FOCUS || FOCUS.table !== table) return;
  const heads = Array.from(tbody.closest('table').querySelectorAll('thead th')).map((th) => th.textContent.trim());
  let any = false;
  for (const tr of tbody.children) {
    const mine = tr.dataset.key === FOCUS.key;
    tr.hidden = !mine;
    if (!mine) continue;
    any = true;
    // Each cell gets its column name, shown above it (see body.focus in options.html).
    Array.from(tr.children).forEach((td, i) => { if (td.colSpan === 1 && heads[i]) td.dataset.label = heads[i]; });
  }
  const gone = document.getElementById('focusGone');
  if (gone) gone.hidden = any;
}

if (FOCUS) {
  document.body.classList.add('focus');
  const keep = document.getElementById(FOCUS_TABLE[FOCUS.table]).closest('section');
  for (const sec of document.querySelectorAll('body > section')) sec.hidden = sec !== keep;
  keep.prepend(el('p', { id: 'focusGone', class: 'help', hidden: true,
    textContent: 'This row is not in the mapping any more (it was removed or renamed elsewhere).' }));
}

// ---------------------------------------------------------------- targets table

const Lib = globalThis.FieldBridgeLib;
const CUSTOM = '__custom__';

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) node.append(c);
  return node;
}

function currentMapping() {
  try {
    const m = JSON.parse($('mapping').value);
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    return Lib.normalizeMapping(m);
  } catch {
    return null;
  }
}

// Applies a change to the mapping in the JSON box, saves it, and redraws the table.
async function commit(change, message = 'Saved.', statusId = 'targetsStatus') {
  const parsed = parseMappingText();
  if (!parsed) { status(statusId, 'Fix the mapping JSON below first.', false); return false; }
  const m = Lib.normalizeMapping(parsed);
  change(m);
  $('mapping').value = JSON.stringify(m, null, 2);
  const r = await bg({ type: 'saveMapping', mapping: m });
  if (!r.ok) { status(statusId, r.error, false); renderTables(); return false; }
  $('mapping').value = JSON.stringify(r.result, null, 2);
  status(statusId, message, true);
  status('mappingStatus', 'Saved.', true);
  renderTables();
  return true;
}

function sourceSelect(names, selected, { emptyText, withCustom }) {
  const sel = el('select');
  sel.append(el('option', { value: '', textContent: emptyText }));
  for (const n of names) sel.append(el('option', { value: n, textContent: n }));
  if (selected && !names.includes(selected)) sel.append(el('option', { value: selected, textContent: `${selected} (not defined yet)` }));
  if (withCustom) sel.append(el('option', { value: CUSTOM, textContent: 'Combine / custom…' }));
  sel.value = selected || '';
  return sel;
}

function targetRow(t, i, names) {
  const name = t.label || t.selector || 'this target';

  const label = el('input', { type: 'text', value: t.label || '', placeholder: t.selector ? 'Label text (selector in use)' : 'Label text' });
  if (t.selector && !t.label) label.title = `Selector: ${t.selector}`;
  label.addEventListener('change', () => commit((m) => {
    const v = label.value.trim();
    if (v) m.targets[i].label = v; else delete m.targets[i].label;
  }));

  // How the field takes the value (the picker sets it from what it sees).
  const kind = el('select', { class: 'kind-sel', title: 'How this field takes the value' });
  for (const k of Lib.TARGET_KINDS) kind.append(el('option', { value: k.id, textContent: k.name }));
  kind.value = Lib.targetKind(t);
  kind.addEventListener('change', () => commit((m) => {
    if (kind.value === 'auto') delete m.targets[i].kind; else m.targets[i].kind = kind.value;
  }));
  const labelCell = () => el('td', {}, [label, kind]);

  const page = el('input', { type: 'text', value: t.url || '', placeholder: 'any page' });
  page.addEventListener('change', () => commit((m) => { m.targets[i].url = page.value.trim(); }));

  const remove = el('button', { class: 'danger', textContent: 'Remove', title: `Remove ${name}` });
  remove.addEventListener('click', () => {
    const rule = Lib.describeWhen(t.when);
    if (confirm(`Remove the target "${name}"${rule ? ` (when ${rule})` : ''}?`)) {
      txOpen = null;
      ruleOpen = null;
      commit((m) => { m.targets.splice(i, 1); }, 'Removed.');
    }
  });

  // Adds another rule for the same field, right below this row, and opens its rule editor.
  const addRule = el('button', { textContent: '+ Rule', title: 'Fill this field differently under other conditions' });
  addRule.addEventListener('click', async () => {
    txOpen = null;
    // Start from the same radio group as this row's first radio condition, if it has one.
    const first = Lib.whenLeaves(t.when).find((c) => Lib.condKind(c) === 'radio');
    const start = first ? [{ kind: 'radio', by: first.group && !first.question ? 'group' : 'question', text: first.question || first.group, selected: '', test: 'is' }] : [];
    ruleOpen = { table: 'target', index: i + 1, root: blankGroup('all', start) };
    await commit((m) => {
      m.targets.splice(i + 1, 0, { url: t.url || '', ...(t.label ? { label: t.label } : { selector: t.selector }), value: '' });
    }, 'Rule added: set its conditions below, then choose what to fill.');
  });
  const actions = el('td', { class: 'actions' }, [addRule, ' ', remove]);

  const parsed = Lib.parseSimpleValue(t.value);
  const ways = Lib.valueToWays(t.value);
  if (ways && (!parsed || parsed.custom !== undefined)) {
    const isOpen = !!valOpen && valOpen.index === i;
    const btn = el('button', { class: 'tx-btn' + (isOpen ? ' open' : ''), textContent: summarizeValue(t.value), title: 'Edit the combined value' });
    btn.addEventListener('click', () => { valOpen = isOpen ? null : openValue(t.value, i); renderTables(); });
    const toSource = el('select');
    toSource.append(el('option', { value: '', textContent: 'Fill with one source instead…' }));
    for (const n of names) toSource.append(el('option', { value: n, textContent: n }));
    toSource.addEventListener('change', () => {
      if (!toSource.value) return;
      if (!confirm(`Replace the combined value with just {${toSource.value}}?`)) { toSource.value = ''; return; }
      if (valOpen && valOpen.index === i) valOpen = null;
      commit((m) => { m.targets[i].value = `{${toSource.value}}`; });
    });
    const fallbacks = ways.length - 1;
    return el('tr', {}, [
      labelCell(), el('td', {}, page),
      el('td', {}, [btn, el('div', { class: 'combine-switch' }, toSource)]),
      el('td', { class: 'help', textContent: fallbacks ? `${fallbacks} fallback${fallbacks > 1 ? 's' : ''} (in Combine)` : '—' }),
      whenCell(t, i), transformCell(t, i), actions,
    ]);
  }
  if (!parsed) {
    const cell = el('td', { class: 'complex', colSpan: 2 }, [
      el('code', { textContent: JSON.stringify(t.value) }),
      el('div', { class: 'help', textContent: 'Combined value with several fallbacks: edit it in the JSON below.' }),
    ]);
    return el('tr', {}, [labelCell(), el('td', {}, page), cell, whenCell(t, i), transformCell(t, i), actions]);
  }

  const fill = sourceSelect(names, parsed.fill, { emptyText: '— choose —', withCustom: true });
  const backup = sourceSelect(names, parsed.backup, { emptyText: '— none —', withCustom: false });

  const save = () => commit((m) => {
    m.targets[i].value = Lib.buildSimpleValue({ fill: fill.value, backup: backup.value });
  });
  fill.addEventListener('change', () => {
    if (fill.value !== CUSTOM) { save(); return; }
    // Combine: open the editor, starting from what is chosen now (saved only with its Save).
    fill.value = parsed.fill || '';
    valOpen = openValue(t.value, i);
    if (!valOpen.ways[0].length) valOpen.ways[0].push({ id: ++partId, source: '' });
    renderTables();
  });
  backup.addEventListener('change', save);

  return el('tr', {}, [
    labelCell(),
    el('td', {}, page),
    el('td', {}, fill),
    el('td', {}, backup),
    whenCell(t, i),
    transformCell(t, i),
    actions,
  ]);
}

// ---------------------------------------------------------------- combine (a value built from pieces)

// The open Combine editor: { index, ways: [[part]] }. A part is { id, source } (a source's
// value), { id, text } (your own text, line breaks allowed) or { id, newline: true }.
// Ways are tried top to bottom; the first whose sources all have data is filled in.
let valOpen = null;
let partId = 0;

function openValue(value, index) {
  const ways = (Lib.valueToWays(value) || [[]]).map((parts) => parts.map((p) => ({ id: ++partId, ...p })));
  if (!ways.length) ways.push([]);
  return { index, ways };
}

// A short view of a value for its button: the first way, with ↵ for new lines.
function summarizeValue(value) {
  const ways = Lib.valueToWays(value) || [];
  if (!ways.length) return 'Combine…';
  const first = ways[0].map((p) => (p.source !== undefined ? `{${p.source}}` : p.newline ? '↵' : `"${p.text}"`)).join(' + ');
  return (first || '(empty)') + (ways.length > 1 ? ` (+${ways.length - 1} fallback)` : '');
}

// Stored data as a template lookup (undefined = no data for that source yet).
function storedLookup(n) {
  const e = ((lastData && lastData.fields) || {})[n];
  if (e === undefined || e === null) return undefined;
  return typeof e === 'object' ? (e.value ?? undefined) : String(e);
}

// A text box that grows with its lines (Enter makes a new line).
function growingBox(value, placeholder, onInput) {
  const box = el('textarea', { rows: 1, placeholder, class: 'grow' });
  box.value = value;
  const fit = () => { box.style.height = 'auto'; box.style.height = box.scrollHeight + 2 + 'px'; };
  box.addEventListener('input', () => { fit(); onInput(box.value); });
  requestAnimationFrame(fit);
  return box;
}

function valueEditorRow(t, i, names) {
  const st = valOpen;
  const waysBox = el('div');
  const output = el('div', { class: 'tx-out' });
  const used = el('div', { class: 'help' });
  const problemsBox = el('div', { class: 'status bad' });
  const sourceNames = names;

  const update = () => {
    const value = Lib.waysToValue(st.ways.map((parts) => parts.filter((p) => p.source !== '')));
    const r = Lib.renderTemplate(value, storedLookup);
    problemsBox.textContent = '';
    if (r.value === null) {
      output.textContent = value === '' ? '(nothing chosen)' : '(not filled yet)';
      output.classList.add('empty');
      used.textContent = value === '' ? '' : `Waiting for data from: ${r.missing.join(', ')}.`;
      return;
    }
    output.textContent = r.value === '' ? '(empty)' : r.value;
    output.classList.toggle('empty', r.value === '');
    const list = Array.isArray(value) ? value : [value];
    const k = list.indexOf(r.template);
    used.textContent = list.length > 1 ? `Uses way ${k + 1} with the data stored now.` : 'With the data stored now.';
  };

  const partRow = (parts, p, k) => {
    const row = el('div', { class: 'tx-step val-part' });
    row.append(el('span', { class: 'tx-num', textContent: `${k + 1}.` }));
    const kind = el('select');
    for (const [v, n] of [['source', 'Source'], ['text', 'Your text'], ['newline', 'New line']]) kind.append(el('option', { value: v, textContent: n }));
    kind.value = p.source !== undefined ? 'source' : p.newline ? 'newline' : 'text';
    kind.addEventListener('change', () => {
      parts[k] = kind.value === 'source' ? { id: p.id, source: '' } : kind.value === 'newline' ? { id: p.id, newline: true } : { id: p.id, text: '' };
      renderWays();
    });
    row.append(kind);
    if (p.source !== undefined) {
      const pick = sourceSelect(sourceNames, p.source, { emptyText: '— choose a source —', withCustom: false });
      pick.addEventListener('change', () => { p.source = pick.value; update(); });
      const now = storedLookup(p.source);
      row.append(pick, el('span', { class: 'help val-now', textContent: p.source ? (now === undefined ? 'no data yet' : `now: ${now.replace(/\n/g, ' ↵ ')}`) : '' }));
    } else if (p.newline) {
      row.append(el('span', { class: 'help', textContent: '↵ the value continues on a new line' }));
    } else {
      const spaces = el('span', { class: 'help' });
      const showSpaces = () => { spaces.textContent = p.text !== '' && !p.text.trim() ? (p.text === ' ' ? '(a space)' : `(${p.text.length} spaces)`) : ''; };
      showSpaces();
      row.append(growingBox(p.text, 'e.g. " at " or "Call back:" (Enter = new line)', (v) => { p.text = v; showSpaces(); update(); }), spaces);
    }
    const up = el('button', { textContent: '↑', title: 'Move up', disabled: k === 0 });
    up.addEventListener('click', () => { [parts[k - 1], parts[k]] = [parts[k], parts[k - 1]]; renderWays(); });
    const down = el('button', { textContent: '↓', title: 'Move down', disabled: k === parts.length - 1 });
    down.addEventListener('click', () => { [parts[k + 1], parts[k]] = [parts[k], parts[k + 1]]; renderWays(); });
    const del = el('button', { class: 'danger', textContent: '✕', title: 'Remove this piece' });
    del.addEventListener('click', () => { parts.splice(k, 1); renderWays(); });
    row.append(el('span', { class: 'tx-tools' }, [up, down, del]));
    return row;
  };

  const wayBox = (parts, w) => {
    const box = el('div', { class: w ? 'val-way tx-branch' : 'val-way' });
    box.append(el('b', { textContent: w === 0 ? (st.ways.length > 1 ? 'Way 1: fill with' : 'Fill with') : `Way ${w + 1}: otherwise, while a source above has no data yet` }));
    if (!parts.length) box.append(el('div', { class: 'help', textContent: 'No pieces yet: add a source or your own text.' }));
    parts.forEach((p, k) => box.append(partRow(parts, p, k)));
    const add = (text, make) => {
      const b = el('button', { textContent: text });
      b.addEventListener('click', () => { parts.push({ id: ++partId, ...make() }); renderWays(); });
      return b;
    };
    const tools = el('div', { class: 'tx-add' }, [add('+ Source', () => ({ source: '' })), ' ', add('+ Your text', () => ({ text: '' })), ' ', add('+ New line', () => ({ newline: true }))]);
    if (w > 0) {
      const drop = el('button', { class: 'danger', textContent: 'Remove this way' });
      drop.addEventListener('click', () => { st.ways.splice(w, 1); renderWays(); });
      tools.append(' ', drop);
    }
    box.append(tools);
    return box;
  };

  const renderWays = () => {
    waysBox.textContent = '';
    st.ways.forEach((parts, w) => waysBox.append(wayBox(parts, w)));
    update();
  };

  const addWay = el('button', { textContent: '+ Add a fallback way' });
  addWay.addEventListener('click', () => { st.ways.push([{ id: ++partId, source: '' }]); renderWays(); });

  const save = el('button', { class: 'primary', textContent: 'Save value' });
  save.addEventListener('click', async () => {
    const problems = [];
    st.ways.forEach((parts, w) => {
      const where = st.ways.length > 1 ? `way ${w + 1}: ` : '';
      if (!parts.length) problems.push(`${where}it has no pieces`);
      if (parts.some((p) => p.source === '')) problems.push(`${where}choose a source for every Source piece`);
      if (parts.some((p) => p.text !== undefined && /[{}]/.test(p.text))) problems.push(`${where}your text can't hold { or } (they mark a source)`);
    });
    if (problems.length) { problemsBox.textContent = 'Fix first: ' + problems.join('; ') + '.'; return; }
    const value = Lib.waysToValue(st.ways.map((parts) => parts.filter((p) => p.text !== ''))) ;
    const saved = valOpen;
    valOpen = null;
    const ok = await commit((m) => { m.targets[i].value = value; }, 'Value saved.');
    if (!ok) { valOpen = saved; renderTables(); }
  });
  const cancel = el('button', { textContent: 'Cancel' });
  cancel.addEventListener('click', () => { valOpen = null; renderTables(); });

  renderWays();
  const editor = el('div', { class: 'tx-editor' }, [
    el('h3', { textContent: `Combine: the value for "${t.label || t.selector || 'target'}"` }),
    el('div', { class: 'help', textContent: 'Put the value together from pieces, top to bottom: sources (what was captured) and your own text. '
      + 'New lines are kept in a text box or an email body; a one-line box gets a space instead. '
      + 'A fallback way is used while a source of the way above it has no data yet. The Transform runs on the result.' }),
    waysBox,
    el('div', { class: 'tx-add' }, addWay),
    el('div', { class: 'tx-test' }, [el('span', { textContent: 'Result:' }), output]),
    used,
    el('div', { class: 'row' }, [save, cancel, problemsBox]),
  ]);
  return el('tr', { class: 'tx-row' }, el('td', { colSpan: 7 }, editor));
}

// ---------------------------------------------------------------- rules ("only when")

// The open rule editor: { table: 'target' | 'click' | 'source' | 'rule', index, root }.
// index = the row number for targets and clicks, the name for sources and shared rules.
// root = the rule as an editable group: { group: true, mode: 'all' | 'any' | 'none', items: [conditions and groups] }.
let ruleOpen = null;

const COND_KINDS = [
  { kind: 'radio', name: 'Radio option' },
  { kind: 'checkbox', name: 'Checkbox' },
  { kind: 'source', name: 'Source (captured value)' },
  { kind: 'field', name: 'Field on the page' },
  { kind: 'pageText', name: 'Text on the page' },
  { kind: 'pageUrl', name: 'Page address' },
  { kind: 'element', name: 'Element on the page (CSS)' },
  { kind: 'rule', name: 'Shared rule' },
];
const VALUE_TESTS = [['text', 'has text'], ['nothing', 'is empty'], ['equals', 'equals'], ['notEquals', 'does not equal'],
  ['contains', 'contains'], ['notContains', 'does not contain'], ['matches', 'matches regex'], ['notMatches', 'does not match regex'],
  ['oneOf', 'is one of these'], ['notOneOf', 'is not one of these']];
// Only for fields: true only when an option was picked from the field's own dropdown (typed text alone is not enough).
const LIST_TESTS = [['inList', 'is one of its list options'], ['notInList', 'is not one of its list options']];
const KIND_TESTS = {
  radio: [['is', 'is selected'], ['isNot', 'is not selected']],
  checkbox: [['ticked', 'is ticked'], ['unticked', 'is not ticked']],
  source: VALUE_TESTS,
  field: [...VALUE_TESTS, ...LIST_TESTS],
  pageText: [['shown', 'is shown'], ['notShown', 'is not shown']],
  pageUrl: [['contains', 'contains'], ['notContains', 'does not contain']],
  element: [['shown', 'is shown'], ['notShown', 'is not shown']],
  rule: [['true', 'is true'], ['false', 'is not true']],
};
const MODE_CHOICES = [['all', 'All of these must be true'], ['any', 'Any one of these is enough'], ['none', 'None of these may be true']];
const needsValue = (d) => (d.kind === 'source' || d.kind === 'field') && /quals|ontains|atches|neOf/.test(d.test);

// Saved condition -> editable draft, and back.
function toCondDraft(c) {
  const kind = Lib.condKind(c);
  switch (kind) {
    case 'radio': return { kind, by: c.group && !c.question ? 'group' : 'question', text: c.question || c.group || '', selected: c.selected || '', test: c.not ? 'isNot' : 'is' };
    case 'checkbox': return { kind, text: c.checkbox, test: c.ticked === false ? 'unticked' : 'ticked' };
    case 'source': case 'field': return {
      kind,
      text: kind === 'source' ? c.source : c.field,
      test: c.equals !== undefined ? (c.not ? 'notEquals' : 'equals')
        : c.contains !== undefined ? (c.not ? 'notContains' : 'contains')
          : c.matches !== undefined ? (c.not ? 'notMatches' : 'matches')
            : Array.isArray(c.oneOf) ? (c.not ? 'notOneOf' : 'oneOf')
              : c.inList ? (c.not ? 'notInList' : 'inList')
                : (c.has === 'nothing' ? 'nothing' : 'text'),
      value: Array.isArray(c.oneOf) ? c.oneOf.join('\n') : c.equals ?? c.contains ?? c.matches ?? '',
    };
    case 'pageText': return { kind, text: c.pageText, test: c.not ? 'notShown' : 'shown' };
    case 'pageUrl': return { kind, text: c.pageUrl, test: c.not ? 'notContains' : 'contains' };
    case 'element': return { kind, text: c.element, test: c.not ? 'notShown' : 'shown' };
    case 'rule': return { kind, text: c.rule, test: c.not ? 'false' : 'true' };
    default: return { kind: 'radio', by: 'question', text: '', selected: '', test: 'is' };
  }
}

function fromCondDraft(d) {
  const text = String(d.text || '').trim();
  switch (d.kind) {
    case 'radio': return { [d.by]: text, selected: d.selected.trim(), ...(d.test === 'isNot' ? { not: true } : {}) };
    case 'checkbox': return { checkbox: text, ticked: d.test !== 'unticked' };
    case 'source': case 'field': {
      const out = { [d.kind]: text };
      if (d.test === 'text' || d.test === 'nothing') out.has = d.test;
      else if (d.test.endsWith('quals')) out.equals = d.value.trim();
      else if (d.test.endsWith('atches')) out.matches = d.value.trim();
      else if (d.test.endsWith('neOf')) out.oneOf = d.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      else if (d.test.endsWith('nList')) out.inList = true;
      else out.contains = d.value.trim();
      if (d.test.startsWith('not') && out.has === undefined) out.not = true;
      return out;
    }
    case 'pageUrl': return { pageUrl: text, ...(d.test === 'notContains' ? { not: true } : {}) };
    case 'element': return { element: text, ...(d.test === 'notShown' ? { not: true } : {}) };
    case 'rule': return { rule: text, ...(d.test === 'false' ? { not: true } : {}) };
    default: return { pageText: text, ...(d.test === 'notShown' ? { not: true } : {}) };
  }
}

function blankCond(kind) {
  const start = { checkbox: { checkbox: '' }, source: { source: '' }, field: { field: '' }, pageText: { pageText: '' },
    pageUrl: { pageUrl: '' }, element: { element: '' }, rule: { rule: '' } }[kind] || { question: '' };
  return toCondDraft(start);
}

const blankGroup = (mode = 'all', items = []) => ({ group: true, mode, items });

// Saved rule -> editable group (the top is always a group, so its mode can be changed), and back.
function toRuleDraft(when) {
  const toNode = (n) => (Lib.isGroup(n) ? blankGroup(n.mode, n.items.map(toNode)) : toCondDraft(n));
  const t = Lib.whenTree(when);
  if (!t) return blankGroup();
  return Lib.isGroup(t) ? toNode(t) : blankGroup('all', [toCondDraft(t)]);
}

function fromRuleDraft(d) {
  return d.group ? { [d.mode]: d.items.map(fromRuleDraft) } : fromCondDraft(d);
}

// What still has to be filled in, e.g. "condition 2.1: fill in the option". ruleNames: the shared rules there are.
function ruleProblems(root, ruleNames) {
  const problems = [];
  const walk = (g, prefix) => g.items.forEach((d, k) => {
    const path = prefix + (k + 1);
    if (d.group) { walk(d, path + '.'); return; }
    const n = `condition ${path}`;
    if (!String(d.text || '').trim()) {
      problems.push(`${n}: ${d.kind === 'source' ? 'choose the source' : d.kind === 'rule' ? 'choose the shared rule'
        : d.kind === 'radio' ? 'fill in the question or option' : d.kind === 'element' ? 'fill in the CSS selector' : 'fill in the text'}`);
    } else if (d.kind === 'rule' && !ruleNames.includes(d.text.trim())) {
      problems.push(`${n}: there is no shared rule "${d.text.trim()}"`);
    }
    if (d.kind === 'radio' && !d.selected.trim()) problems.push(`${n}: fill in the option`);
    if (needsValue(d) && !d.value.trim()) problems.push(`${n}: fill in the text to compare with`);
    if (needsValue(d) && /atches/.test(d.test) && !validRegex(d.value)) problems.push(`${n}: the regex is not valid`);
  });
  walk(root, '');
  return problems;
}

// Every rule in the mapping: on targets, clicks, sources, and the shared rules themselves.
// fn(when, place) -> new when (or the same). place: { kind: 'target'|'click'|'source'|'rule', key }.
function eachRule(mm, fn) {
  mm.targets.forEach((t, i) => { if (t && t.when) t.when = fn(t.when, { kind: 'target', key: i }); });
  mm.clicks.forEach((c, i) => { if (c && c.when) c.when = fn(c.when, { kind: 'click', key: i }); });
  for (const [k, s] of Object.entries(mm.sources)) if (s && s.when) s.when = fn(s.when, { kind: 'source', key: k });
  for (const k of Object.keys(mm.rules)) mm.rules[k] = fn(mm.rules[k], { kind: 'rule', key: k });
}

// How many places use the shared rule `name` (not counting the rule itself).
function ruleUsers(m, name) {
  let count = 0;
  const mm = Lib.normalizeMapping(JSON.parse(JSON.stringify(m)));
  eachRule(mm, (w, place) => {
    if (!(place.kind === 'rule' && place.key === name) && Lib.whenLeaves(w).some((c) => Lib.condKind(c) === 'rule' && c.rule === name)) count++;
    return w;
  });
  return count;
}

// Changes every condition that fn picks out, everywhere (renaming a source or a shared rule).
function renameInRules(mm, fn) {
  eachRule(mm, (w) => Lib.mapLeaves(w, fn));
}

// The "Only when" cell: the rule in words; clicking opens the rule editor below the row.
function ruleCell(when, table, key, emptyText) {
  const isOpen = !!ruleOpen && ruleOpen.table === table && ruleOpen.index === key;
  const words = Lib.describeWhen(when);
  const btn = el('button', { class: 'tx-btn' + (isOpen ? ' open' : ''), textContent: words || emptyText, title: words || emptyText });
  btn.addEventListener('click', () => {
    ruleOpen = isOpen ? null : { table, index: key, root: toRuleDraft(when) };
    txOpen = null;
    renderTables();
  });
  return el('td', { class: 'tx' }, btn);
}

function whenCell(t, i) {
  return ruleCell(t.when, 'target', i, 'Always (default)');
}

// The rule editor.
//   onSave(when or null) -> Promise<boolean>
//   onShare(name, when) -> Promise<boolean>: saves it as a shared rule and uses that here (left out = no button)
//   exclude: a shared rule's own name (it can't use itself)
function ruleEditorRow({ title, colSpan, onSave, onShare, m, exclude, help }) {
  const st = ruleOpen;
  const sourceNames = Lib.allSourceNames(m);
  const ruleNames = Object.keys(m.rules).filter((n) => n !== exclude);
  const tree = el('div');
  const words = el('div', { class: 'rule-words' });
  const problemsBox = el('div', { class: 'status bad' });

  const selectOf = (pairs, value) => {
    const s = el('select');
    for (const [v, t] of pairs) s.append(el('option', { value: v, textContent: t }));
    s.value = value;
    return s;
  };

  const refreshWords = () => {
    const w = Lib.describeWhen(fromRuleDraft(st.root));
    words.textContent = w ? `Reads: ${w}` : 'No conditions: always applies.';
  };

  // ↑ ↓ ✕ for an item inside a group.
  const tools = (list, k, what) => {
    const up = el('button', { textContent: '↑', title: `Move this ${what} up`, disabled: k === 0 });
    up.addEventListener('click', () => { [list[k - 1], list[k]] = [list[k], list[k - 1]]; render(); });
    const down = el('button', { textContent: '↓', title: `Move this ${what} down`, disabled: k === list.length - 1 });
    down.addEventListener('click', () => { [list[k + 1], list[k]] = [list[k], list[k + 1]]; render(); });
    const del = el('button', { class: 'danger', textContent: '✕', title: `Remove this ${what}` });
    del.addEventListener('click', () => { list.splice(k, 1); render(); });
    return el('span', { class: 'tx-tools' }, [up, down, del]);
  };

  const condRow = (d, list, k, path) => {
    const row = el('div', { class: 'tx-step' });
    row.append(el('span', { class: 'tx-num', textContent: `${path}.` }));
    const kindSel = selectOf(COND_KINDS.map((x) => [x.kind, x.name]), d.kind);
    kindSel.addEventListener('change', () => { list[k] = blankCond(kindSel.value); render(); });
    row.append(kindSel);

    const field = (label, input) => row.append(el('label', { class: 'tx-field' }, [el('span', { textContent: label }), input]));
    const textInput = (key, placeholder) => {
      const input = el('input', { type: 'text', value: d[key] || '', placeholder });
      input.addEventListener('input', () => { d[key] = input.value; });
      return input;
    };
    const nameSelect = (names, label) => {
      const list2 = names.includes(d.text) || !d.text ? names : [...names, d.text];
      const sel = selectOf([['', '— choose —'], ...list2.map((n) => [n, n])], d.text);
      sel.addEventListener('change', () => { d.text = sel.value; });
      field(label, sel);
    };

    if (d.kind === 'radio') {
      const by = selectOf([['question', 'Question'], ['group', 'Group with option']], d.by);
      by.addEventListener('change', () => { d.by = by.value; });
      field('Group by', by);
      field(d.by === 'group' ? 'One of its options' : 'Question', textInput('text', 'Are you the patient?'));
    } else if (d.kind === 'source') {
      nameSelect(sourceNames, 'Source');
    } else if (d.kind === 'rule') {
      if (!ruleNames.length && !d.text) row.append(el('span', { class: 'help', textContent: 'No shared rules yet: add one under Shared rules.' }));
      else nameSelect(ruleNames, 'Shared rule');
    } else {
      const ph = { checkbox: 'Interpreter Needed', field: 'Phone', pageText: 'Status: ✗', pageUrl: '/orders', element: '#alerts .x-mask' }[d.kind];
      field({ checkbox: 'Checkbox label', field: 'Field label', pageText: 'Text', pageUrl: 'Text in the address', element: 'CSS selector' }[d.kind], textInput('text', ph));
    }

    const test = selectOf(KIND_TESTS[d.kind], d.test);
    field('Test', test);
    const valueBox = el('label', { class: 'tx-field' });
    const refreshValue = () => {
      valueBox.textContent = '';
      if (d.kind === 'radio') {
        valueBox.append(el('span', { textContent: 'Option' }), textInput('selected', 'No'));
        valueBox.hidden = false;
      } else if (needsValue(d) && /neOf/.test(d.test)) {
        const area = el('textarea', { value: d.value || '', rows: 3, placeholder: 'One option per line, e.g.\nMother\nFather\nSpouse' });
        area.addEventListener('input', () => { d.value = area.value; });
        valueBox.append(el('span', { textContent: 'Options (one per line)' }), area);
        valueBox.hidden = false;
      } else if (needsValue(d)) {
        const re = /atches/.test(d.test);
        const input = textInput('value', re ? '^\\d{6}$' : 'Midtown');
        const check = () => input.classList.toggle('invalid', re && !validRegex(input.value));
        input.addEventListener('input', check);
        check();
        valueBox.append(el('span', { textContent: re ? 'Regex' : 'Text' }), input);
        valueBox.hidden = false;
      } else {
        valueBox.hidden = true;
      }
    };
    test.addEventListener('change', () => { d.test = test.value; refreshValue(); refreshWords(); });
    refreshValue();
    row.append(valueBox, tools(list, k, 'condition'));
    return row;
  };

  // A group: its mode, its items (conditions and inner groups), and a menu to add more.
  const groupBox = (g, parentList, k, path) => {
    const box = el('div', { class: 'rule-group' + (parentList ? '' : ' root') });
    const mode = selectOf(MODE_CHOICES, g.mode);
    mode.addEventListener('change', () => { g.mode = mode.value; refreshWords(); });
    const head = el('div', { class: 'rule-head' }, [
      parentList ? el('span', { class: 'tx-num', textContent: `${path}.` }) : '',
      mode,
    ]);
    if (parentList) head.append(tools(parentList, k, 'group'));
    box.append(head);

    if (!g.items.length && parentList) {   // an empty top is already said above ("No conditions")
      box.append(el('div', { class: 'help', textContent: 'Empty group: it is left out until it has a condition.' }));
    }
    g.items.forEach((d, j) => {
      const p = parentList ? `${path}.${j + 1}` : `${j + 1}`;
      box.append(d.group ? groupBox(d, g.items, j, p) : condRow(d, g.items, j, p));
    });

    const add = el('select', { class: 'rule-add' });
    add.append(el('option', { value: '', textContent: parentList ? '+ Add to this group…' : '+ Add a condition…' }));
    const conds = el('optgroup', { label: 'A condition' });
    for (const x of COND_KINDS) conds.append(el('option', { value: x.kind, textContent: x.name }));
    const groups = el('optgroup', { label: 'A group (brackets)' });
    for (const [v, t] of MODE_CHOICES) groups.append(el('option', { value: 'group:' + v, textContent: `( ${t.replace(/ (must|is|may).*$/, '')} … )` }));
    add.append(conds, groups);
    add.addEventListener('change', () => {
      const v = add.value;
      if (!v) return;
      g.items.push(v.startsWith('group:') ? blankGroup(v.slice(6), [blankCond('radio')]) : blankCond(v));
      render();
    });
    box.append(el('div', { class: 'tx-add' }, add));
    return box;
  };

  const render = () => {
    tree.textContent = '';
    tree.append(groupBox(st.root, null, 0, ''));
    refreshWords();
  };

  const currentWhen = () => {
    const problems = ruleProblems(st.root, ruleNames);
    if (problems.length) { problemsBox.textContent = 'Fix first: ' + problems.join('; ') + '.'; return undefined; }
    problemsBox.textContent = '';
    return Lib.cleanWhen(fromRuleDraft(st.root));
  };

  const save = el('button', { class: 'primary', textContent: 'Save rule' });
  save.addEventListener('click', async () => {
    const when = currentWhen();
    if (when === undefined) return;
    const saved = ruleOpen;
    ruleOpen = null;
    const ok = await onSave(when);
    if (!ok) { ruleOpen = saved; renderTables(); }
  });
  const cancel = el('button', { textContent: 'Cancel' });
  cancel.addEventListener('click', () => { ruleOpen = null; renderTables(); });

  const buttons = [save, cancel];
  if (onShare) {
    const share = el('button', { textContent: 'Save as a shared rule…', title: 'Give this rule a name so other rows can use it too' });
    share.addEventListener('click', async () => {
      const when = currentWhen();
      if (when === undefined) return;
      if (!when) { problemsBox.textContent = 'Add a condition first.'; return; }
      const name = (prompt('Name for this shared rule, e.g. "Caller is not the patient":') || '').trim();
      if (!name) return;
      if (Object.prototype.hasOwnProperty.call(m.rules, name)) { problemsBox.textContent = `There is already a shared rule named "${name}".`; return; }
      const saved = ruleOpen;
      ruleOpen = null;
      const ok = await onShare(name, when);
      if (!ok) { ruleOpen = saved; renderTables(); }
    });
    buttons.push(share);
  }
  buttons.push(problemsBox);

  // Typing changes the drafts in place; keep the words in step.
  const editor = el('div', { class: 'tx-editor' }, [
    el('h3', { textContent: title }),
    el('div', { class: 'help', textContent: help || 'A radio group, checkbox, field or element that is not on the page makes its condition false. Sources are compared with the captured value, ignoring case. Each group is one kind (all / any / none); put a group inside a group to mix them, like brackets.' }),
    words,
    tree,
    el('div', { class: 'row' }, buttons),
  ]);
  editor.addEventListener('input', refreshWords);
  editor.addEventListener('change', refreshWords);
  render();
  return el('tr', { class: 'tx-row' }, el('td', { colSpan }, editor));
}

// Saves a rule as a shared rule and makes the row use it. setWhen(mm, when) puts the reference on the row.
function shareRule(setWhen, statusId) {
  return (name, when) => commit((mm) => {
    mm.rules[name] = when;
    setWhen(mm, { rule: name });
  }, `Saved as the shared rule "${name}"; this row now uses it.`, statusId);
}

// ---------------------------------------------------------------- transform editor

// Each step type: how it is shown and which boxes it needs. The saved form is the same
// "transform" list the JSON uses (see mapping.js).
const STEP_TYPES = [
  { kind: 'trim', name: 'Trim spaces', short: 'Trim' },
  { kind: 'upper', name: 'UPPERCASE', short: 'Upper' },
  { kind: 'lower', name: 'lowercase', short: 'Lower' },
  { kind: 'title', name: 'Title Case', short: 'Title case' },
  { kind: 'digits', name: 'Digits only', short: 'Digits' },
  { kind: 'between', name: 'Text between', short: 'Between',
    fields: [{ key: 'after', label: 'After (empty = from the start)', ph: 'Order #' }, { key: 'before', label: 'Before (empty = to the end)', ph: ' ' }] },
  { kind: 'format', name: 'Use a format', short: 'Format', formatPick: true },
  { kind: 'extract', name: 'Extract (regex)', short: 'Extract',
    fields: [{ key: 'pattern', label: 'Pattern (group 1 is kept)', ph: '#(\\d+)', regex: true }] },
  { kind: 'replace', name: 'Replace (regex)', short: 'Replace',
    fields: [{ key: 'pattern', label: 'Find', ph: '-', regex: true }, { key: 'replacement', label: 'Replace with', ph: '(empty = remove)', lines: true },
      { key: 'flags', label: 'Flags', ph: 'g', small: true }] },
  { kind: 'split', name: 'Take one part', short: 'Part',
    fields: [{ key: 'sep', label: 'Separator', ph: '(space)', small: true }, { key: 'index', label: 'Part: 0 = first, -1 = last', ph: '0', small: true }] },
  { kind: 'date', name: 'Date format', short: 'Date',
    fields: [{ key: 'from', label: 'From', ph: 'MM/DD/YYYY' }, { key: 'to', label: 'To', ph: 'DD.MM.YYYY' }] },
  { kind: 'map', name: 'Map values', short: 'Map', map: true },
  { kind: 'default', name: 'Default if empty', short: 'Default', fields: [{ key: 'text', label: 'Text', lines: true }] },
  { kind: 'prefix', name: 'Add text before', short: 'Prefix', fields: [{ key: 'text', label: 'Text', lines: true }] },
  { kind: 'suffix', name: 'Add text after', short: 'Suffix', fields: [{ key: 'text', label: 'Text', lines: true }] },
  { kind: 'if', name: 'If… then… else', short: 'If', ifStep: true },
  { kind: 'listOption', name: "Use the field's list option that fits", short: 'List option', listMatch: true },
];

// Tests an "If" step can make, on the value as it is at that step.
const TEST_TYPES = [
  { kind: 'has', name: 'the value has text' },
  { kind: 'nothing', name: 'the value is empty' },
  { kind: 'equals', name: 'the value is', text: true },
  { kind: 'contains', name: 'the value contains', text: true },
  { kind: 'matches', name: 'the value matches (regex)', text: true, regex: true },
  { kind: 'list', name: "the field's list has…", list: true },
];
const LIST_COUNT_NAMES = { several: 'several options (2+)', one: 'exactly one option', none: 'no option', any: 'at least one option' };
const LIST_MATCH_NAMES = { word: 'with all its words', start: 'starting with it', contains: 'containing it', exact: 'equal to it' };

function testToDraft(c) {
  const kind = Lib.testKind(c);
  if (!kind || kind === 'all' || kind === 'any') return { kind: 'raw', raw: c };
  const d = { kind: kind === 'has' && c.has === 'nothing' ? 'nothing' : kind, not: !!c.not, text: '', list: 'several', match: 'word', of: [] };
  if (kind === 'equals' || kind === 'contains' || kind === 'matches') d.text = String(c[kind] ?? '');
  if (kind === 'list') {
    d.list = Lib.LIST_COUNTS.includes(c.list) ? c.list : 'several';
    d.match = Lib.LIST_MATCHES.includes(c.match) ? c.match : 'word';
    d.of = c.of === undefined ? [] : (Array.isArray(c.of) ? c.of : [c.of]).map(toDraft);
  }
  return d;
}

function testFromDraft(d) {
  let c;
  switch (d.kind) {
    case 'raw': return d.raw;
    case 'nothing': c = { has: 'nothing' }; break;
    case 'equals': case 'contains': case 'matches': c = { [d.kind]: d.text }; break;
    case 'list':
      c = { list: d.list };
      if (d.of.length) c.of = d.of.map(fromDraft);
      if (d.match !== 'word') c.match = d.match;
      break;
    default: c = { has: 'text' };
  }
  if (d.not) c.not = true;
  return c;
}
const stepType = (kind) => STEP_TYPES.find((s) => s.kind === kind);

// Open editor: { index, steps: [drafts], sample }. Kept across table redraws.
let txOpen = null;
let lastData = null;

function transformList(t) {
  if (t.transform === undefined || t.transform === null) return [];
  return Array.isArray(t.transform) ? t.transform : [t.transform];
}

// Saved step -> editable draft.
function toDraft(step) {
  if (typeof step === 'string') {
    const kind = step.toLowerCase();
    const ty = stepType(kind);
    return ty && !ty.fields && !ty.map && !ty.formatPick ? { kind } : { kind: 'unknown', raw: step };
  }
  if (!step || typeof step !== 'object' || Array.isArray(step)) return { kind: 'unknown', raw: step };
  if (step.if !== undefined) {
    const branch = (b) => (b === undefined ? [] : (Array.isArray(b) ? b : [b]).map(toDraft));
    return { kind: 'if', test: testToDraft(step.if), then: branch(step.then), else: branch(step.else) };
  }
  const [kind] = Object.keys(step);
  const arg = step[kind];
  switch (kind) {
    case 'between': {
      const [after = '', before = ''] = Array.isArray(arg) ? arg : [arg];
      return { kind, after: String(after), before: String(before) };
    }
    case 'format': return { kind, name: String(arg ?? '') };
    case 'extract': return { kind, pattern: String(arg ?? '') };
    case 'replace': {
      const [pattern = '', replacement = '', flags = 'g'] = Array.isArray(arg) ? arg : [arg];
      return { kind, pattern: String(pattern), replacement: String(replacement), flags: String(flags) };
    }
    case 'split': {
      const [sep = ' ', index = 0] = Array.isArray(arg) ? arg : [arg];
      return { kind, sep: sep === ' ' ? '' : String(sep), index: String(index) };
    }
    case 'date': return { kind, from: String(arg?.from ?? ''), to: String(arg?.to ?? '') };
    case 'map': return { kind, pairs: Object.entries(arg && typeof arg === 'object' ? arg : {}).map(([k, v]) => [k, String(v)]) };
    case 'default': case 'prefix': case 'suffix': return { kind, text: String(arg ?? '') };
    case 'listOption': return { kind, match: Lib.LIST_MATCHES.includes(arg) ? arg : 'word' };
    default: return { kind: 'unknown', raw: step };
  }
}

// Editable draft -> saved step.
function fromDraft(d) {
  switch (d.kind) {
    case 'trim': case 'upper': case 'lower': case 'title': case 'digits': return d.kind;
    case 'between': return { between: [d.after, d.before] };
    case 'format': return { format: d.name };
    case 'extract': return { extract: d.pattern };
    case 'replace': return { replace: d.flags && d.flags !== 'g' ? [d.pattern, d.replacement, d.flags] : [d.pattern, d.replacement] };
    case 'split': return { split: [d.sep === '' ? ' ' : d.sep, parseInt(d.index, 10) || 0] };
    case 'date': return { date: { from: d.from, to: d.to } };
    case 'map': return { map: Object.fromEntries(d.pairs.filter(([k]) => k !== '')) };
    case 'default': case 'prefix': case 'suffix': return { [d.kind]: d.text };
    case 'if': {
      const s = { if: testFromDraft(d.test) };
      if (d.then.length) s.then = d.then.map(fromDraft);
      if (d.else.length) s.else = d.else.map(fromDraft);
      return s;
    }
    case 'listOption': return { listOption: d.match || 'word' };
    default: return d.raw;
  }
}

function blankDraft(kind) {
  switch (kind) {
    case 'between': return { kind, after: '', before: '' };
    case 'format': return { kind, name: '' };
    case 'extract': return { kind, pattern: '' };
    case 'replace': return { kind, pattern: '', replacement: '', flags: 'g' };
    case 'split': return { kind, sep: '', index: '0' };
    case 'date': return { kind, from: '', to: '' };
    case 'map': return { kind, pairs: [['', '']] };
    case 'default': case 'prefix': case 'suffix': return { kind, text: '' };
    case 'if': return { kind, test: testToDraft({ list: 'several' }), then: [], else: [] };
    case 'listOption': return { kind, match: 'word' };
    default: return { kind };
  }
}

function validRegex(s) {
  if (!s) return false;
  try { new RegExp(s); return true; } catch { return false; }
}

// Regex boxes that are empty or invalid, as readable text (blocks saving).
function draftProblems(steps, where = 'step ') {
  const problems = [];
  steps.forEach((d, k) => {
    const at = `${where}${k + 1}`;
    const type = stepType(d.kind);
    for (const f of (type && type.fields) || []) {
      if (f.regex && !validRegex(d[f.key])) problems.push(`${at} (${type.name}): "${f.label}" is not a valid pattern`);
    }
    if (d.kind === 'date' && (!d.from || !d.to)) problems.push(`${at} (Date format): fill in both From and To`);
    if (d.kind === 'between' && !d.after && !d.before) problems.push(`${at} (Text between): fill in After, Before, or both`);
    if (d.kind === 'format' && !d.name) problems.push(`${at} (Use a format): choose a format`);
    if (d.kind === 'if') {
      if (d.test.kind === 'matches' && !validRegex(d.test.text)) problems.push(`${at} (If): the regex is not a valid pattern`);
      if (d.test.kind === 'list') problems.push(...draftProblems(d.test.of, `${at} (If, list test) step `));
      problems.push(...draftProblems(d.then, `${at} (Then) step `), ...draftProblems(d.else, `${at} (Else) step `));
    }
  });
  return problems;
}

function summarize(steps) {
  return steps.map((s) => {
    const d = toDraft(s);
    if (d.kind === 'unknown') return 'Custom';
    if (d.kind === 'if') return `If ${Lib.describeTest(s.if)}`;
    if (d.kind === 'date') return `Date → ${d.to}`;
    if (d.kind === 'split') return `Part ${d.index}`;
    if (d.kind === 'map') return `Map (${d.pairs.length})`;
    if (d.kind === 'format') return `Format "${d.name}"`;
    return stepType(d.kind).short;
  }).join(' → ');
}

// The value this target would get from the current data, before transforms (test box default).
function sampleFor(t) {
  const fields = (lastData && lastData.fields) || {};
  const r = Lib.renderTemplate(t.value, (n) => {
    const e = fields[n];
    if (e === undefined || e === null) return undefined;
    return typeof e === 'object' ? (e.value ?? undefined) : String(e);
  });
  return r.value ?? '';
}

function transformCell(t, i) {
  const steps = transformList(t);
  const isOpen = !!txOpen && txOpen.kind === 'target' && txOpen.index === i;
  const btn = el('button', { class: 'tx-btn' + (isOpen ? ' open' : ''), textContent: steps.length ? summarize(steps) : 'None', title: 'Edit how the value is changed before filling' });
  btn.addEventListener('click', () => {
    txOpen = isOpen ? null : { kind: 'target', index: i, steps: steps.map(toDraft), sample: sampleFor(t) };
    renderTables();
  });
  return el('td', { class: 'tx' }, btn);
}

function transformEditorRow(t, i) {
  return stepEditor({
    state: txOpen,
    colSpan: 7,
    title: `Transform for "${t.label || t.selector || 'target'}"${Lib.describeWhen(t.when) ? ` (when ${Lib.describeWhen(t.when)})` : ''}`,
    help: 'Steps run top to bottom on the value just before it is filled in. data.json keeps the original.',
    saveText: 'Save transforms',
    listSelector: t.list || '',
    onSave: (list, extra) => commit((m) => {
      if (list.length) m.targets[i].transform = list; else delete m.targets[i].transform;
      if (extra.listSelector) m.targets[i].list = extra.listSelector; else delete m.targets[i].list;
    }, list.length ? 'Transforms saved.' : 'Transforms removed.'),
  });
}

// The step editor used by targets and by named formats. opts: state ({ steps, sample }),
// colSpan, title, help, saveText, onSave(list) -> Promise<boolean>, exclude (a format's own name).
function stepEditor(opts) {
  const st = opts.state;
  const stepsBox = el('div');
  const sample = growingBox(st.sample, 'Type a sample value (Enter = new line)', () => update());
  const output = el('div', { class: 'tx-out' });
  const problemsBox = el('div', { class: 'status bad' });
  const formats = (currentMapping() || {}).formats || {};
  const formatNames = Object.keys(formats).filter((n) => n !== opts.exclude);

  // A made-up dropdown list for testing list steps here (the real one is only on the page).
  if (st.listSample === undefined) st.listSample = '';
  const listSample = el('textarea', { rows: 3, value: st.listSample, placeholder: 'Smith, John\nSmith, Jane\nLane, Alex' });
  listSample.value = st.listSample;
  const listOptions = () => (st.listSample.trim() ? st.listSample.split('\n').map((s) => s.trim()).filter(Boolean) : null);

  const update = () => {
    st.sample = sample.value;
    const out = Lib.applyTransforms(sample.value, st.steps.map(fromDraft), formats, 0, { listOptions: listOptions() });
    output.textContent = out === '' ? '(empty)' : out;
    output.classList.toggle('empty', out === '');
    problemsBox.textContent = '';
  };

  const mapEditor = (d) => {
    const box = el('div', { class: 'tx-map' });
    d.pairs.forEach((pair, j) => {
      const from = el('input', { type: 'text', value: pair[0], placeholder: 'captured value' });
      const to = el('input', { type: 'text', value: pair[1], placeholder: 'fill with' });
      from.addEventListener('input', () => { pair[0] = from.value; update(); });
      to.addEventListener('input', () => { pair[1] = to.value; update(); });
      const del = el('button', { textContent: '✕', title: 'Remove this pair' });
      del.addEventListener('click', () => { d.pairs.splice(j, 1); renderSteps(); });
      box.append(el('div', { class: 'tx-pair' }, [from, el('span', { textContent: '→' }), to, del]));
    });
    const add = el('button', { textContent: '+ Pair' });
    add.addEventListener('click', () => { d.pairs.push(['', '']); renderSteps(); });
    box.append(el('div', {}, add), el('div', { class: 'help', textContent: 'Matched exactly first, then ignoring case, spaces and punctuation. Unmatched values pass through.' }));
    return box;
  };

  const selectOf = (choices, value, onChange) => {
    const s = el('select');
    for (const [v, name] of Object.entries(choices)) s.append(el('option', { value: v, textContent: name }));
    s.value = value;
    s.addEventListener('change', () => onChange(s.value));
    return s;
  };

  // The "If" step: its test, then the Then and Else step lists (each a full step list).
  const ifEditor = (d) => {
    const box = el('div', { class: 'tx-if' });
    const t = d.test;
    const testRow = el('div', { class: 'tx-if-test' }, el('b', { textContent: 'If' }));
    if (t.kind === 'raw') {
      testRow.append(el('code', { textContent: JSON.stringify(t.raw) }), el('span', { class: 'help', textContent: 'kept as is (edit in the JSON)' }));
    } else {
      const notBox = el('input', { type: 'checkbox', checked: t.not });
      notBox.addEventListener('change', () => { t.not = notBox.checked; update(); });
      testRow.append(el('label', { class: 'tx-not' }, [notBox, el('span', { textContent: 'not' })]));
      testRow.append(selectOf(Object.fromEntries(TEST_TYPES.map((x) => [x.kind, x.name])), t.kind, (v) => { t.kind = v; renderSteps(); }));
      const type = TEST_TYPES.find((x) => x.kind === t.kind);
      if (type.text) {
        const input = el('input', { type: 'text', value: t.text, placeholder: type.regex ? '^Smith' : 'text' });
        const check = () => type.regex && input.classList.toggle('invalid', !validRegex(input.value));
        check();
        input.addEventListener('input', () => { t.text = input.value; check(); update(); });
        testRow.append(input);
      }
      if (type.list) {
        testRow.append(selectOf(LIST_COUNT_NAMES, t.list, (v) => { t.list = v; update(); }));
        testRow.append(selectOf(LIST_MATCH_NAMES, t.match, (v) => { t.match = v; update(); }));
      }
    }
    box.append(testRow);
    if (t.kind === 'list') {
      box.append(el('div', { class: 'tx-branch' }, [
        el('div', { class: 'help', textContent: '"it" = the value after these steps (none = the value itself), e.g. Extract ^[^,]+ for the last name:' }),
        buildSteps(t.of, 'it'),
      ]));
    }
    box.append(el('div', { class: 'tx-branch' }, [el('b', { textContent: 'Then' }), buildSteps(d.then, 'then')]));
    box.append(el('div', { class: 'tx-branch' }, [el('b', { textContent: 'Else' }), buildSteps(d.else, 'else')]));
    return box;
  };

  // One list of steps (the main one, or one inside an If), with its own "+ Add a step".
  const buildSteps = (arr, where) => {
    const box = el('div', { class: where === 'main' ? 'tx-steps' : 'tx-steps nested' });
    if (!arr.length) {
      box.append(el('div', { class: 'help', textContent: where === 'main' ? 'No steps: the value is filled in as it is.'
        : where === 'it' ? 'No steps: the value itself is looked for.' : 'No steps: the value is left as it is.' }));
    }
    arr.forEach((d, k) => box.append(stepRow(arr, d, k)));
    if (where !== 'main') {
      const add = el('select');
      add.append(el('option', { value: '', textContent: '+ Add a step here…' }));
      for (const ty of STEP_TYPES) add.append(el('option', { value: ty.kind, textContent: ty.name }));
      add.addEventListener('change', () => { if (add.value) { arr.push(blankDraft(add.value)); renderSteps(); } });
      box.append(el('div', { class: 'tx-add' }, add));
    }
    return box;
  };

  const stepRow = (arr, d, k) => {
    const row = el('div', { class: 'tx-step' });
    row.append(el('span', { class: 'tx-num', textContent: `${k + 1}.` }));
    if (d.kind === 'unknown') {
      row.append(el('code', { textContent: JSON.stringify(d.raw) }), el('span', { class: 'help', textContent: 'kept as is (edit in the JSON)' }));
    } else {
      const sel = el('select');
      for (const ty of STEP_TYPES) sel.append(el('option', { value: ty.kind, textContent: ty.name }));
      sel.value = d.kind;
      sel.addEventListener('change', () => { arr[k] = blankDraft(sel.value); renderSteps(); });
      row.append(sel);
      const type = stepType(d.kind);
      for (const f of type.fields || []) {
        if (f.lines) {   // text that may hold line breaks
          const box = growingBox(d[f.key] ?? '', f.ph || 'Enter = new line', (v) => { d[f.key] = v; update(); });
          row.append(el('label', { class: 'tx-field' }, [el('span', { textContent: f.label }), box]));
          continue;
        }
        const input = el('input', { type: 'text', value: d[f.key] ?? '', placeholder: f.ph || '', class: f.small ? 'small' : '' });
        if (f.regex) input.classList.toggle('invalid', !validRegex(input.value));
        input.addEventListener('input', () => {
          d[f.key] = input.value;
          if (f.regex) input.classList.toggle('invalid', !validRegex(input.value));
          update();
        });
        row.append(el('label', { class: 'tx-field' }, [el('span', { textContent: f.label }), input]));
      }
      if (type.map) row.append(mapEditor(d));
      if (type.formatPick) {
        const pick = el('select');
        pick.append(el('option', { value: '', textContent: formatNames.length ? '— choose a format —' : '— no formats yet (add them under Formats) —' }));
        for (const n of formatNames) pick.append(el('option', { value: n, textContent: n }));
        if (d.name && !formatNames.includes(d.name)) pick.append(el('option', { value: d.name, textContent: `${d.name} (not defined)` }));
        pick.value = d.name;
        pick.addEventListener('change', () => { d.name = pick.value; update(); });
        row.append(el('label', { class: 'tx-field' }, [el('span', { textContent: 'Format' }), pick]));
      }
      if (type.listMatch) {
        row.append(el('label', { class: 'tx-field' }, [el('span', { textContent: 'The one option' }),
          selectOf(LIST_MATCH_NAMES, d.match, (v) => { d.match = v; update(); })]));
        row.append(el('span', { class: 'help', textContent: 'none or several fit: the value is left alone' }));
      }
    }
    const up = el('button', { textContent: '↑', title: 'Move up', disabled: k === 0 });
    up.addEventListener('click', () => { [arr[k - 1], arr[k]] = [arr[k], arr[k - 1]]; renderSteps(); });
    const down = el('button', { textContent: '↓', title: 'Move down', disabled: k === arr.length - 1 });
    down.addEventListener('click', () => { [arr[k + 1], arr[k]] = [arr[k], arr[k + 1]]; renderSteps(); });
    const del = el('button', { class: 'danger', textContent: '✕', title: 'Remove this step' });
    del.addEventListener('click', () => { arr.splice(k, 1); renderSteps(); });
    row.append(el('span', { class: 'tx-tools' }, [up, down, del]));
    if (d.kind === 'if') return el('div', { class: 'tx-step-wrap' }, [row, ifEditor(d)]);
    return row;
  };

  const renderSteps = () => {
    stepsBox.textContent = '';
    stepsBox.append(buildSteps(st.steps, 'main'));
    update();
  };

  const addSel = el('select');
  addSel.append(el('option', { value: '', textContent: '+ Add a step…' }));
  for (const ty of STEP_TYPES) addSel.append(el('option', { value: ty.kind, textContent: ty.name }));
  addSel.addEventListener('change', () => {
    if (!addSel.value) return;
    st.steps.push(blankDraft(addSel.value));
    addSel.value = '';
    renderSteps();
  });

  listSample.addEventListener('input', () => { st.listSample = listSample.value; update(); });

  // Targets only: where the field's list items are, when FieldBridge can't find them by itself.
  if (st.listSelector === undefined) st.listSelector = opts.listSelector || '';
  const listSel = el('input', { type: 'text', value: st.listSelector, placeholder: 'empty = find it by itself, e.g. .x-boundlist-item' });
  listSel.addEventListener('input', () => { st.listSelector = listSel.value.trim(); });

  const save = el('button', { class: 'primary', textContent: opts.saveText });
  save.addEventListener('click', async () => {
    const problems = draftProblems(st.steps);
    if (problems.length) { problemsBox.textContent = 'Fix first: ' + problems.join('; ') + '.'; return; }
    const list = st.steps.map(fromDraft);
    const saved = txOpen;
    txOpen = null;
    const ok = await opts.onSave(list, { listSelector: st.listSelector });
    if (!ok) { txOpen = saved; renderTables(); }
  });
  const cancel = el('button', { textContent: 'Cancel' });
  cancel.addEventListener('click', () => { txOpen = null; renderTables(); });

  renderSteps();

  const editor = el('div', { class: 'tx-editor' }, [
    el('h3', { textContent: opts.title }),
    el('div', { class: 'help', textContent: opts.help }),
    stepsBox,
    el('div', { class: 'tx-add' }, addSel),
    el('div', { class: 'tx-test' }, [el('span', { textContent: 'Test:' }), sample, el('span', { textContent: '→' }), output]),
    el('details', { class: 'tx-list', open: !!st.listSample || !!st.listSelector }, [
      el('summary', { textContent: "The field's dropdown list (for If list tests and \"list option\" steps)" }),
      el('label', { class: 'tx-field' }, [el('span', { textContent: 'Options for the test above, one per line (empty = no list)' }), listSample]),
      'listSelector' in opts ? el('label', { class: 'tx-field' }, [el('span', { textContent: 'Where its items are on the page (CSS, optional)' }), listSel]) : '',
      el('div', { class: 'help', textContent: 'On the page, FieldBridge reads the field\'s list by itself: a normal dropdown directly; an Ext JS one by opening it once with its arrow, reading the options and closing it again. While the list can\'t be read, list tests are false (so "Else" runs) and "list option" steps leave the value alone.' }),
    ]),
    el('div', { class: 'row' }, [save, cancel, problemsBox]),
  ]);
  return el('tr', { class: 'tx-row' }, el('td', { colSpan: opts.colSpan }, editor));
}

function renderTables() {
  renderSourcesTable();
  renderPdfTemplates();
  renderTargetsTable();
  renderClicksTable();
  renderFormatsTable();
  renderRulesTable();
}

function renderTargetsTable() {
  const tbody = document.querySelector('#targets tbody');
  tbody.textContent = '';
  const m = currentMapping();
  if (!m) {
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 7, textContent: 'The mapping JSON below is not valid; fix it to edit targets here.' })));
    return;
  }
  const names = Lib.allSourceNames(m);
  if (!m.targets.length) {
    if (txOpen && txOpen.kind === 'target') txOpen = null;
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 7, textContent: 'No targets yet. Add one here, or use "Pick target field" in the popup.' })));
    return;
  }
  if (txOpen && txOpen.kind === 'target' && !m.targets[txOpen.index]) txOpen = null;
  if (valOpen && !m.targets[valOpen.index]) valOpen = null;
  if (ruleOpen && ruleOpen.table === 'target' && !m.targets[ruleOpen.index]) ruleOpen = null;
  m.targets.forEach((t, i) => {
    const add = (row) => { row.dataset.key = String(i); tbody.append(row); };
    add(targetRow(t, i, names));
    if (valOpen && valOpen.index === i) add(valueEditorRow(t, i, names));
    if (ruleOpen && ruleOpen.table === 'target' && ruleOpen.index === i) {
      add(ruleEditorRow({
        title: `Only when, for "${t.label || t.selector || 'target'}"`,
        colSpan: 7,
        m,
        onSave: (when) => commit((mm) => { if (when) mm.targets[i].when = when; else delete mm.targets[i].when; },
          when ? 'Rule saved.' : 'Rule removed: this row is the default.'),
        onShare: shareRule((mm, w) => { mm.targets[i].when = w; }, 'targetsStatus'),
      }));
    }
    if (txOpen && txOpen.kind === 'target' && txOpen.index === i) add(transformEditorRow(t, i));
  });
  applyFocus('target', tbody);
}

// ---------------------------------------------------------------- click when it appears

const CLICK_KINDS = [
  { kind: 'button', name: 'Button' },
  { kind: 'checkbox', name: 'Checkbox' },
  { kind: 'option', name: 'Radio option' },
  { kind: 'text', name: 'Text' },
  { kind: 'selector', name: 'Selector' },
];

// A fresh row of another kind, keeping its page, rule and "only if" text.
function convertClick(c, kind) {
  const keep = { url: c.url || '' };
  if (c.when) keep.when = c.when;
  if (c.onlyIfText) keep.onlyIfText = c.onlyIfText;
  if (c.delay) keep.delay = c.delay;
  switch (kind) {
    case 'button': return { ...keep, button: '' };
    case 'checkbox': return { ...keep, checkbox: '', state: 'ticked' };
    case 'option': return { ...keep, question: '', option: '' };
    case 'text': return { ...keep, text: '' };
    default: return { ...keep, selector: '' };
  }
}

function clickRow(c, i) {
  const kind = Lib.clickKind(c) || 'button';
  const save = (change, msg = 'Saved.') => commit((mm) => { change(mm.clicks[i]); }, msg, 'clicksStatus');
  const text = (value, placeholder, onChange) => {
    const input = el('input', { type: 'text', value: value || '', placeholder });
    input.addEventListener('change', () => onChange(input.value.trim()));
    return input;
  };

  const kindSel = el('select');
  for (const k of CLICK_KINDS) kindSel.append(el('option', { value: k.kind, textContent: k.name }));
  kindSel.value = kind;
  kindSel.addEventListener('change', () => commit((mm) => { mm.clicks[i] = convertClick(mm.clicks[i], kindSel.value); }, 'Kind changed: fill in what to find.', 'clicksStatus'));

  const find = [];
  if (kind === 'button') {
    find.push(text(c.button, 'start of the button text, e.g. Check Account Alerts', (v) => save((r) => { r.button = v; })));
  } else if (kind === 'checkbox') {
    find.push(text(c.checkbox, 'label, e.g. None of the above', (v) => save((r) => { r.checkbox = v; })));
    const state = el('select');
    state.append(el('option', { value: 'ticked', textContent: 'make sure it is ticked' }), el('option', { value: 'unticked', textContent: 'make sure it is unticked' }));
    state.value = c.state === 'unticked' ? 'unticked' : 'ticked';
    state.addEventListener('change', () => save((r) => { r.state = state.value; }));
    find.push(state);
  } else if (kind === 'option') {
    const gk = el('select', { class: 'when-kind' });
    gk.append(el('option', { value: 'question', textContent: 'Question' }), el('option', { value: 'group', textContent: 'Group with option' }));
    gk.value = c.group && !c.question ? 'group' : 'question';
    const gt = text(c.question || c.group, 'Are you the patient?', () => {});
    const opt = text(c.option, 'option to select, e.g. Yes', () => {});
    const saveGroup = () => save((r) => {
      delete r.question; delete r.group;
      r[gk.value] = gt.value.trim();
      r.option = opt.value.trim();
    });
    for (const x of [gk, gt, opt]) x.addEventListener('change', saveGroup);
    find.push(gk, gt, el('div', { class: 'when-eq', textContent: 'select:' }), opt);
  } else if (kind === 'text') {
    find.push(text(c.text, 'exact text shown, e.g. Insurance', (v) => save((r) => { r.text = v; })));
  } else {
    find.push(text(c.selector, 'CSS selector', (v) => save((r) => { r.selector = v; })));
  }

  const onlyIf = kind === 'option' || kind === 'checkbox'
    ? el('span', { class: 'used', textContent: kind === 'option' ? '(only if nothing is selected)' : '(only if not already so)' })
    : text(c.onlyIfText, 'e.g. ✗ (empty = always)', (v) => save((r) => { if (v) r.onlyIfText = v; else delete r.onlyIfText; }));

  // Seconds in the table, milliseconds in mapping.json ("delay": 1500).
  const delay = el('input', { type: 'number', min: '0', step: '0.1', class: 'delay', placeholder: '0',
    value: Number(c.delay) > 0 ? String(Number(c.delay) / 1000) : '',
    title: 'Seconds to wait after it appears before clicking (empty or 0 = at once)' });
  delay.style.width = '5.5em';
  delay.addEventListener('change', () => {
    const ms = Math.round(Number(delay.value) * 1000);
    save((r) => { if (ms > 0) r.delay = ms; else delete r.delay; }, ms > 0 ? `Saved: clicks ${ms / 1000} s after it appears.` : 'Saved: clicks at once.');
  });

  const page = text(c.url, 'any page', (v) => save((r) => { r.url = v; }));
  const remove = el('button', { class: 'danger', textContent: 'Remove' });
  remove.addEventListener('click', () => { ruleOpen = null; commit((mm) => { mm.clicks.splice(i, 1); }, 'Removed.', 'clicksStatus'); });

  return el('tr', {}, [
    el('td', { class: 'narrow' }, kindSel),
    el('td', { class: 'when' }, find),
    el('td', {}, onlyIf),
    ruleCell(c.when, 'click', i, 'Always'),
    el('td', { class: 'narrow' }, delay),
    el('td', {}, page),
    el('td', { class: 'actions' }, remove),
  ]);
}

function renderClicksTable() {
  const tbody = document.querySelector('#clicks tbody');
  tbody.textContent = '';
  const m = currentMapping();
  if (!m) return;
  if (!m.clicks.length) {
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 7, textContent: 'Nothing is clicked for you yet. Add a row, e.g. a Radio option "Yes" for "Are you the patient?".' })));
    return;
  }
  if (ruleOpen && ruleOpen.table === 'click' && !m.clicks[ruleOpen.index]) ruleOpen = null;
  m.clicks.forEach((c, i) => {
    const add = (row) => { row.dataset.key = String(i); tbody.append(row); };
    add(clickRow(c, i));
    if (ruleOpen && ruleOpen.table === 'click' && ruleOpen.index === i) {
      add(ruleEditorRow({
        title: `Only when, for clicking ${Lib.describeClick(c)}`,
        colSpan: 7,
        m,
        onSave: (when) => commit((mm) => { if (when) mm.clicks[i].when = when; else delete mm.clicks[i].when; },
          when ? 'Rule saved.' : 'Rule removed: always clicked.', 'clicksStatus'),
        onShare: shareRule((mm, w) => { mm.clicks[i].when = w; }, 'clicksStatus'),
      }));
    }
  });
  applyFocus('click', tbody);
}

$('addClick').addEventListener('click', async () => {
  const m = currentMapping();
  if (!m) { status('clicksStatus', 'Fix the mapping JSON below first.', false); return; }
  const url = mostCommon(m.targets.map((t) => t.url || ''));
  const ok = await commit((mm) => { mm.clicks.push({ url, button: '' }); }, 'Added: choose the kind and fill in what to find.', 'clicksStatus');
  if (ok) {
    const sel = document.querySelector('#clicks tbody tr:last-child select');
    if (sel) sel.focus();
  }
});

// ---------------------------------------------------------------- formats table

function stepsUsingFormat(list, name) {
  return (Array.isArray(list) ? list : list ? [list] : []).some((s) => s && typeof s === 'object' && s.format === name);
}

function renameFormatIn(list, oldName, newName) {
  if (!list) return list;
  const arr = Array.isArray(list) ? list : [list];
  return arr.map((s) => (s && typeof s === 'object' && s.format === oldName ? { format: newName } : s));
}

function renderFormatsTable() {
  const tbody = document.querySelector('#formats tbody');
  tbody.textContent = '';
  const m = currentMapping();
  if (!m) return;
  const entries = Object.entries(m.formats);
  if (txOpen && txOpen.kind === 'format' && !m.formats[txOpen.name]) txOpen = null;
  if (!entries.length) {
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 4, textContent: 'No formats yet. A format is a list of steps you set up once and use in any field\'s Transform.' })));
    return;
  }
  for (const [name, steps] of entries) {
    const list = Array.isArray(steps) ? steps : [steps];
    const users = m.targets.filter((t) => stepsUsingFormat(t.transform, name)).length
      + Object.entries(m.formats).filter(([n, s]) => n !== name && stepsUsingFormat(s, name)).length;

    const nameInput = el('input', { type: 'text', value: name, spellcheck: false });
    nameInput.addEventListener('change', () => {
      const newName = nameInput.value.trim();
      const fail = (text) => { status('formatsStatus', text, false); nameInput.value = name; };
      if (newName === name) return;
      if (!newName) return fail('A format needs a name.');
      if (Object.prototype.hasOwnProperty.call(currentMapping().formats, newName)) return fail(`There is already a format named "${newName}".`);
      txOpen = null;
      commit((mm) => {
        const renamed = {};
        for (const [k, v] of Object.entries(mm.formats)) renamed[k === name ? newName : k] = renameFormatIn(v, name, newName);
        mm.formats = renamed;
        for (const t of mm.targets) if (t.transform) t.transform = renameFormatIn(t.transform, name, newName);
      }, users ? `Renamed; ${users} place(s) updated.` : 'Renamed.', 'formatsStatus');
    });

    const isOpen = !!txOpen && txOpen.kind === 'format' && txOpen.name === name;
    const stepsBtn = el('button', { class: 'tx-btn' + (isOpen ? ' open' : ''), textContent: list.length ? summarize(list) : 'No steps' });
    stepsBtn.addEventListener('click', () => {
      txOpen = isOpen ? null : { kind: 'format', name, steps: list.map(toDraft), sample: '' };
      renderTables();
    });

    const remove = el('button', { class: 'danger', textContent: 'Remove' });
    remove.addEventListener('click', () => {
      const warn = users ? `\n\nIt is used in ${users} place(s); those steps will be skipped until you choose another format.` : '';
      if (confirm(`Remove the format "${name}"?${warn}`)) {
        txOpen = null;
        commit((mm) => { delete mm.formats[name]; }, 'Removed.', 'formatsStatus');
      }
    });

    tbody.append(el('tr', {}, [
      el('td', {}, nameInput),
      el('td', { class: 'tx' }, stepsBtn),
      el('td', { class: 'narrow' }, el('span', { class: 'used', textContent: users ? `${users} place${users > 1 ? 's' : ''}` : 'unused' })),
      el('td', { class: 'actions' }, remove),
    ]));
    if (isOpen) {
      tbody.append(stepEditor({
        state: txOpen,
        colSpan: 4,
        exclude: name,
        title: `Format "${name}"`,
        help: 'Steps run top to bottom. Use this format in any field\'s Transform with the step "Use a format".',
        saveText: 'Save format',
        onSave: (saved) => commit((mm) => { mm.formats[name] = saved; }, 'Format saved.', 'formatsStatus'),
      }));
    }
  }
}

$('addFormat').addEventListener('click', async () => {
  const m = currentMapping();
  if (!m) { status('formatsStatus', 'Fix the mapping JSON below first.', false); return; }
  let n = 1;
  while (Object.prototype.hasOwnProperty.call(m.formats, `format${n}`)) n++;
  const name = `format${n}`;
  const ok = await commit((mm) => { mm.formats[name] = []; }, 'Added: rename it, then click its steps to set them up.', 'formatsStatus');
  if (ok) {
    const input = document.querySelector('#formats tbody tr:last-child input[type=text]');
    if (input) { input.focus(); input.select(); }
  }
});

// ---------------------------------------------------------------- shared rules table

function renderRulesTable() {
  const tbody = document.querySelector('#rules tbody');
  tbody.textContent = '';
  const m = currentMapping();
  if (!m) return;
  const entries = Object.entries(m.rules);
  if (ruleOpen && ruleOpen.table === 'rule' && !Object.prototype.hasOwnProperty.call(m.rules, ruleOpen.index)) ruleOpen = null;
  if (!entries.length) {
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 4, textContent: 'No shared rules yet. A shared rule is a rule with a name, set up once and used by any target, click or source (as the condition "Shared rule").' })));
    return;
  }
  for (const [name, when] of entries) {
    const users = ruleUsers(m, name);

    const nameInput = el('input', { type: 'text', value: name, spellcheck: false });
    nameInput.addEventListener('change', () => {
      const newName = nameInput.value.trim();
      const fail = (text) => { status('rulesStatus', text, false); nameInput.value = name; };
      if (newName === name) return;
      if (!newName) return fail('A shared rule needs a name.');
      if (Object.prototype.hasOwnProperty.call(currentMapping().rules, newName)) return fail(`There is already a shared rule named "${newName}".`);
      ruleOpen = null;
      commit((mm) => {
        const renamed = {};
        for (const [k, v] of Object.entries(mm.rules)) renamed[k === name ? newName : k] = v;
        mm.rules = renamed;
        renameInRules(mm, (c) => (Lib.condKind(c) === 'rule' && c.rule === name ? { ...c, rule: newName } : c));
      }, users ? `Renamed; ${users} place(s) updated.` : 'Renamed.', 'rulesStatus');
    });

    const remove = el('button', { class: 'danger', textContent: 'Remove' });
    remove.addEventListener('click', () => {
      const warn = users ? `\n\nIt is used in ${users} place(s); there it counts as false until you choose another rule.` : '';
      if (confirm(`Remove the shared rule "${name}"?${warn}`)) {
        ruleOpen = null;
        commit((mm) => { delete mm.rules[name]; }, 'Removed.', 'rulesStatus');
      }
    });

    tbody.append(el('tr', {}, [
      el('td', {}, nameInput),
      ruleCell(when, 'rule', name, 'No conditions (always true)'),
      el('td', { class: 'narrow' }, el('span', { class: 'used', textContent: users ? `${users} place${users > 1 ? 's' : ''}` : 'unused' })),
      el('td', { class: 'actions' }, remove),
    ]));
    if (ruleOpen && ruleOpen.table === 'rule' && ruleOpen.index === name) {
      tbody.append(ruleEditorRow({
        title: `Shared rule "${name}"`,
        colSpan: 4,
        m,
        exclude: name,
        onSave: (w) => commit((mm) => { mm.rules[name] = w || { all: [] }; }, 'Shared rule saved.', 'rulesStatus'),
      }));
    }
  }
}

$('addSharedRule').addEventListener('click', async () => {
  const m = currentMapping();
  if (!m) { status('rulesStatus', 'Fix the mapping JSON below first.', false); return; }
  let n = 1;
  while (Object.prototype.hasOwnProperty.call(m.rules, `rule${n}`)) n++;
  const name = `rule${n}`;
  ruleOpen = { table: 'rule', index: name, root: blankGroup() };
  const ok = await commit((mm) => { mm.rules[name] = { all: [] }; }, 'Added: rename it, then add its conditions below.', 'rulesStatus');
  if (ok) {
    // The new rule's name box (its editor row follows it).
    const rows = [...document.querySelectorAll('#rules tbody > tr')].filter((r) => !r.classList.contains('tx-row'));
    const box = rows.length ? rows[rows.length - 1].querySelector('input[type=text]') : null;
    if (box) { box.focus(); box.select(); }
  }
});

// ---------------------------------------------------------------- sources table

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const valueList = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string');

// Targets whose value refers to this source.
function targetsUsing(m, name) {
  return m.targets.filter((t) => valueList(t.value).some((v) => Lib.templateNames(v).includes(name)));
}

function renameInValue(value, oldName, newName) {
  const re = new RegExp('\\{\\s*' + escapeRe(oldName) + '\\s*\\}', 'g');
  const fix = (s) => (typeof s === 'string' ? s.replace(re, `{${newName}}`) : s);
  return Array.isArray(value) ? value.map(fix) : fix(value);
}

function mostCommon(list) {
  const counts = new Map();
  for (const x of list) counts.set(x, (counts.get(x) || 0) + 1);
  let best = '';
  let bestCount = 0;
  for (const [x, c] of counts) if (c > bestCount) { best = x; bestCount = c; }
  return best;
}

function sourceRow(name, s, m) {
  const users = targetsUsing(m, name);

  const nameInput = el('input', { type: 'text', value: name, spellcheck: false });
  nameInput.addEventListener('change', () => {
    const newName = nameInput.value.trim();
    const fail = (text) => { status('sourcesStatus', text, false); nameInput.value = name; };
    if (newName === name) return;
    if (!newName) return fail('A source needs a name.');
    if (/[{}]/.test(newName)) return fail('A name cannot contain { or }.');
    if (Object.prototype.hasOwnProperty.call(currentMapping().sources, newName)) return fail(`There is already a source named "${newName}".`);
    commit((mm) => {
      const renamed = {};
      for (const [k, v] of Object.entries(mm.sources)) renamed[k === name ? newName : k] = v;
      mm.sources = renamed;
      for (const t of mm.targets) if (t.value !== undefined) t.value = renameInValue(t.value, name, newName);
      renameInRules(mm, (c) => (Lib.condKind(c) === 'source' && c.source === name ? { ...c, source: newName } : c));
      if (ruleOpen && ruleOpen.table === 'source' && ruleOpen.index === name) ruleOpen = null;
      if (FOCUS && FOCUS.table === 'source' && FOCUS.key === name) FOCUS.key = newName;
    }, users.length ? `Renamed; ${users.length} target(s) updated.` : 'Renamed.', 'sourcesStatus');
  });

  const label = sourceFindCell(name, s);

  const page = el('input', { type: 'text', value: s.url || '', placeholder: 'any page' });
  page.addEventListener('change', () => commit((mm) => { mm.sources[name].url = page.value.trim(); }, 'Saved.', 'sourcesStatus'));

  const allowEmpty = el('input', { type: 'checkbox', checked: !!s.allowEmpty, title: 'Also send empty text' });
  allowEmpty.addEventListener('change', () => commit((mm) => {
    if (allowEmpty.checked) mm.sources[name].allowEmpty = true; else delete mm.sources[name].allowEmpty;
  }, 'Saved.', 'sourcesStatus'));

  const used = el('span', {
    class: 'used',
    textContent: users.length ? `${users.length} target${users.length > 1 ? 's' : ''}` : 'unused',
    title: users.map((t) => t.label || t.selector).join('\n'),
  });

  const remove = el('button', { class: 'danger', textContent: 'Remove' });
  remove.addEventListener('click', () => {
    const warn = users.length
      ? `\n\nIt is used by: ${users.map((t) => t.label || t.selector).join(', ')}. Those targets will show "needs ${name}" until you choose another source.`
      : '';
    if (confirm(`Remove the source "${name}"?${warn}`)) {
      commit((mm) => { delete mm.sources[name]; }, 'Removed.', 'sourcesStatus');
    }
  });

  return el('tr', {}, [
    el('td', {}, nameInput),
    label,
    el('td', {}, page),
    el('td', { class: 'narrow center' }, allowEmpty),
    sourceRuleCell(name, s),
    storedCell(name),
    el('td', { class: 'narrow' }, used),
    el('td', { class: 'actions' }, remove),
  ]);
}

// What a source reads: the text after a label, the selected option of a radio group, or whether a
// checkbox is ticked ("ticked" / "unticked"). Switching the kind keeps the text typed so far.
const SOURCE_KINDS = [['text', 'Text after a label'], ['after', 'Text after words anywhere in a line'], ['radio', 'Selected radio option'], ['checkbox', 'Checkbox (ticked / unticked)'], ['visit', 'Highlighted visit card']];
function sourceFindCell(name, s) {
  const kind = Lib.sourceKind(s);
  const kindSel = el('select', { title: 'What this source captures' });
  for (const [v, t] of SOURCE_KINDS) kindSel.append(el('option', { value: v, textContent: t }));
  kindSel.value = kind;
  const save = (change, msg = 'Saved.') => commit((mm) => { change(mm.sources[name]); }, msg, 'sourcesStatus');
  const clearPlace = (src) => { for (const k of ['label', 'selector', 'question', 'group', 'checkbox', 'after', 'visit']) delete src[k]; };
  kindSel.addEventListener('change', () => {
    const text = kind === 'visit' ? '' : Lib.sourcePlace(s);
    save((src) => {
      clearPlace(src);
      if (kindSel.value === 'radio') src.question = text;
      else if (kindSel.value === 'checkbox') src.checkbox = text;
      else if (kindSel.value === 'after') src.after = text;
      else if (kindSel.value === 'visit') src.visit = 'date';
      else src.label = text;
    }, kindSel.value === 'radio' ? 'Saved: it now captures the selected option (e.g. "No").'
      : kindSel.value === 'after' ? 'Saved: it now captures the text after these words, wherever they are in a line.'
      : kindSel.value === 'visit' ? 'Saved: it now reads the highlighted visit card. Choose which part.'
      : kindSel.value === 'checkbox' ? 'Saved: it now captures "ticked" or "unticked".' : 'Saved.');
  });

  const parts = [kindSel];
  if (kind === 'radio') {
    const by = el('select', { title: 'How the radio group is found' });
    by.append(el('option', { value: 'question', textContent: 'by its question' }), el('option', { value: 'group', textContent: 'by one of its options' }));
    by.value = s.group !== undefined && s.question === undefined ? 'group' : 'question';
    const text = el('input', { type: 'text', value: s.question || s.group || '', placeholder: by.value === 'group' ? 'One of its options' : 'Are you the patient?' });
    const saveRadio = () => save((src) => { delete src.question; delete src.group; src[by.value] = text.value.trim(); });
    by.addEventListener('change', saveRadio);
    text.addEventListener('change', saveRadio);
    parts.push(by, text);
  } else if (kind === 'after') {
    const text = el('input', { type: 'text', value: s.after || '', placeholder: 'Words before the value, e.g. call back at' });
    text.title = 'Found anywhere in a line, ignoring case and punctuation: "call back at" in "Please call back at 555-0100" gives "555-0100".\n'
      + 'The value runs to the end of that line; the target\'s Transform can cut it shorter. Several: separate them with |.';
    text.addEventListener('change', () => save((src) => { src.after = text.value.trim(); }));
    parts.push(text);
  } else if (kind === 'visit') {
    const part = el('select', { title: 'Which part of the highlighted visit card' });
    for (const p of Lib.VISIT_PARTS) part.append(el('option', { value: p.id, textContent: p.name }));
    part.value = s.visit;
    part.addEventListener('change', () => save((src) => { src.visit = part.value; }));
    parts.push(part);
  } else if (kind === 'checkbox') {
    const text = el('input', { type: 'text', value: s.checkbox || '', placeholder: 'Checkbox label, e.g. Interpreter Needed' });
    text.addEventListener('change', () => save((src) => { src.checkbox = text.value.trim(); }));
    parts.push(text);
  } else {
    const text = el('input', { type: 'text', value: s.label || '', placeholder: s.selector ? 'Label text (selector in use)' : 'Label, or several: Phone | Callback' });
    text.title = (s.selector && !s.label ? `Selector: ${s.selector}\n` : '')
      + 'Several labels: separate them with | (Phone | Callback number). The first one found on the page is used, in this order.';
    text.addEventListener('change', () => save((src) => {
      const v = text.value.trim();
      if (v) src.label = v; else delete src.label;
    }));
    parts.push(text);
  }
  if (kind === 'text' || kind === 'after') {
    const until = el('input', { type: 'text', value: s.until || '', placeholder: 'Value ends before: end of the line' });
    until.title = 'Optional: words where the value stops, e.g. "Thanks" or "Additional Details". The value then runs on over\n'
      + 'several lines (line breaks kept) up to them. Several: separate them with | (the first that comes wins). Empty = the end of the line.';
    until.addEventListener('change', () => save((src) => { const v = until.value.trim(); if (v) src.until = v; else delete src.until; }));
    parts.push(until);
  }
  if (kind === 'text' || kind === 'after' || kind === 'visit') {
    // "Visit Type: Follow-up (if there is more than one reason…)" -> "Follow-up"
    const notes = el('input', { type: 'checkbox', checked: !!s.dropNotes });
    notes.addEventListener('change', () => save((src) => { if (notes.checked) src.dropNotes = true; else delete src.dropNotes; }));
    parts.push(el('label', { class: 'tick', title: 'Leave out text in italics and in brackets, e.g. "Follow-up (if there is more than one reason…)" gives "Follow-up"' },
      [notes, ' leave out notes (italics, brackets)']));
  }
  return el('td', { class: 'source-find' }, parts);
}

// The value stored for a source right now (data.json): type to set it, Clear to forget it.
// Capturing overwrites it again the next time the value on the source page changes.
function storedCell(name) {
  const fields = (lastData && lastData.fields) || {};
  const entry = fields[name];
  const has = entry !== undefined && entry !== null;
  const value = has ? (typeof entry === 'object' ? entry.value ?? '' : String(entry)) : '';
  const input = el('input', { type: 'text', value, placeholder: has ? '(empty text)' : '(nothing stored)',
    title: has && entry.updatedAt ? `Stored ${new Date(entry.updatedAt).toLocaleString()}${entry.source ? ` from ${entry.source}` : ''}` : 'Nothing stored yet' });
  input.addEventListener('change', () => setStored(name, input.value, `Stored "${input.value}" for ${name}.`));
  const clear = el('button', { textContent: 'Clear', title: `Forget the stored value of ${name} (targets then use their backup)`, disabled: !has });
  clear.addEventListener('click', () => setStored(name, null, `Cleared ${name}.`));
  return el('td', { class: 'stored' }, [input, clear]);
}

// Writes one stored value (null = remove it) and redraws.
async function setStored(name, value, message) {
  const r = await bg({ type: 'pushData', fields: { [name]: value }, source: 'set by hand in Options' });
  if (!r.ok) { status('sourcesStatus', r.error, false); return; }
  status('sourcesStatus', message, true);
  await loadData();
}

// A source's Only when, plus what it stores while that rule is false: keep the last value, clear it, or set a text.
function sourceRuleCell(name, s) {
  const td = ruleCell(s.when, 'source', name, 'Always');
  if (!Lib.cleanWhen(s.when)) return td;
  const o = s.otherwise;
  const mode = o === 'clear' ? 'clear' : o && typeof o === 'object' && o.set !== undefined ? 'set' : 'keep';
  const sel = el('select', { title: 'What is stored while this rule is not true (and the source is on the page)' });
  for (const [v, t] of [['keep', 'otherwise: keep last value'], ['clear', 'otherwise: clear it'], ['set', 'otherwise: set to…']]) {
    sel.append(el('option', { value: v, textContent: t }));
  }
  sel.value = mode;
  const text = el('input', { type: 'text', value: mode === 'set' ? String(o.set) : '', placeholder: 'e.g. n/a' });
  text.hidden = mode !== 'set';
  const save = () => commit((mm) => {
    const src = mm.sources[name];
    if (sel.value === 'clear') src.otherwise = 'clear';
    else if (sel.value === 'set') src.otherwise = { set: text.value };
    else delete src.otherwise;
  }, 'Saved.', 'sourcesStatus');
  sel.addEventListener('change', () => {
    text.hidden = sel.value !== 'set';
    if (sel.value === 'set') text.focus();
    save();
  });
  text.addEventListener('change', save);
  td.append(el('div', { class: 'otherwise' }, [sel, text]));
  return td;
}

function renderSourcesTable() {
  const tbody = document.querySelector('#sources tbody');
  tbody.textContent = '';
  const m = currentMapping();
  if (!m) {
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 8, textContent: 'The mapping JSON below is not valid; fix it to edit sources here.' })));
    return;
  }
  const entries = Object.entries(m.sources);
  if (!entries.length) {
    tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 8, textContent: 'No sources yet. Add one here, or use "Pick source field" in the popup.' })));
    return;
  }
  if (ruleOpen && ruleOpen.table === 'source' && !m.sources[ruleOpen.index]) ruleOpen = null;
  for (const [name, s0] of entries) {
    const s = s0 && typeof s0 === 'object' ? s0 : {};
    const add = (row) => { row.dataset.key = name; tbody.append(row); };
    add(sourceRow(name, s, m));
    if (ruleOpen && ruleOpen.table === 'source' && ruleOpen.index === name) {
      add(ruleEditorRow({
        title: `Only when, for capturing "${name}"`,
        colSpan: 8,
        m,
        help: 'Checked on the source page: the value is captured only while this is true, and the last captured value is kept meanwhile. A source condition here means the value on that page.',
        onSave: (when) => commit((mm) => {
          if (when) mm.sources[name].when = when;
          else { delete mm.sources[name].when; delete mm.sources[name].otherwise; }
        },
          when ? 'Rule saved.' : 'Rule removed: always captured.', 'sourcesStatus'),
        onShare: shareRule((mm, w) => { mm.sources[name].when = w; }, 'sourcesStatus'),
      }));
    }
  }
  applyFocus('source', tbody);
}

$('addSource').addEventListener('click', async () => {
  const m = currentMapping();
  if (!m) { status('sourcesStatus', 'Fix the mapping JSON below first.', false); return; }
  let n = 1;
  while (Object.prototype.hasOwnProperty.call(m.sources, `source${n}`)) n++;
  const name = `source${n}`;
  const url = mostCommon(Object.values(m.sources).map((s) => (s && s.url) || ''));
  const ok = await commit((mm) => { mm.sources[name] = { url, label: '' }; }, 'Added: rename it and enter its label text.', 'sourcesStatus');
  if (ok) {
    const input = document.querySelector('#sources tbody tr:last-child input[type=text]');
    if (input) { input.focus(); input.select(); }
  }
});

$('addTarget').addEventListener('click', async () => {
  const m = currentMapping();
  // New rows default to the page most targets already use.
  const urls = (m ? m.targets : []).map((t) => t.url || '');
  const common = urls.sort((a, b) => urls.filter((u) => u === b).length - urls.filter((u) => u === a).length)[0] || '';
  const ok = await commit((mm) => { mm.targets.push({ url: common, label: '', value: '' }); }, 'Added: enter the field label.');
  if (ok) {
    const inputs = document.querySelectorAll('#targets tbody tr:last-child input[type=text]');
    if (inputs[0]) inputs[0].focus();
  }
});

// ---------------------------------------------------------------- PDF templates

// A PDF template reads values out of a PDF's text: which PDFs it is for (startsWith / contains)
// and its sources (label or words anywhere, value ends before). Same names as page sources.
const PDF_KINDS = [['text', 'Text after a label'], ['after', 'Text after words anywhere in a line']];

function pdfSourceRow(tplName, name, s) {
  const save = (change, msg = 'Saved.') => commit((mm) => { change(mm.pdfTemplates[tplName].sources[name]); }, msg, 'pdfStatus');
  const nameInput = el('input', { type: 'text', value: name, spellcheck: false });
  nameInput.addEventListener('change', () => {
    const newName = nameInput.value.trim();
    const fail = (text) => { status('pdfStatus', text, false); nameInput.value = name; };
    if (newName === name) return;
    if (!newName) return fail('A value needs a name.');
    if (/[{}]/.test(newName)) return fail('A name cannot contain { or }.');
    if (Object.prototype.hasOwnProperty.call(currentMapping().pdfTemplates[tplName].sources, newName)) return fail(`This template already has "${newName}".`);
    commit((mm) => {
      const renamed = {};
      for (const [k, v] of Object.entries(mm.pdfTemplates[tplName].sources)) renamed[k === name ? newName : k] = v;
      mm.pdfTemplates[tplName].sources = renamed;
    }, 'Renamed. (Targets still fill from the name they use.)', 'pdfStatus');
  });

  const kind = s.after !== undefined ? 'after' : 'text';
  const kindSel = el('select', { title: 'What this value is found by' });
  for (const [v, t] of PDF_KINDS) kindSel.append(el('option', { value: v, textContent: t }));
  kindSel.value = kind;
  kindSel.addEventListener('change', () => save((src) => {
    const words = src.after !== undefined ? src.after : src.label || '';
    delete src.after; delete src.label;
    if (kindSel.value === 'after') src.after = words; else src.label = words;
  }));
  const words = el('input', { type: 'text', value: kind === 'after' ? s.after || '' : s.label || '',
    placeholder: kind === 'after' ? 'Words before the value, e.g. call back at' : 'Label, or several: Phone | Callback' });
  words.addEventListener('change', () => save((src) => { src[kind === 'after' ? 'after' : 'label'] = words.value.trim(); }));
  const until = el('input', { type: 'text', value: s.until || '', placeholder: 'Value ends before: end of the line' });
  until.title = 'Optional: words where the value stops. The value then runs on over several lines up to them. Several: separate with |.';
  until.addEventListener('change', () => save((src) => { const v = until.value.trim(); if (v) src.until = v; else delete src.until; }));
  const notes = el('input', { type: 'checkbox', checked: !!s.dropNotes });
  notes.addEventListener('change', () => save((src) => { if (notes.checked) src.dropNotes = true; else delete src.dropNotes; }));
  const nth = el('input', { type: 'number', min: 1, max: 9, value: s.occurrence || 1, title: 'Which time the words appear in the PDF (1 = the first)', style: 'width:52px' });
  nth.addEventListener('change', () => save((src) => { const n = parseInt(nth.value, 10) || 1; if (n > 1) src.occurrence = n; else delete src.occurrence; }));
  const allowEmpty = el('input', { type: 'checkbox', checked: !!s.allowEmpty, title: 'Also send empty text' });
  allowEmpty.addEventListener('change', () => save((src) => { if (allowEmpty.checked) src.allowEmpty = true; else delete src.allowEmpty; }));
  const remove = el('button', { class: 'danger', textContent: 'Remove' });
  remove.addEventListener('click', () => {
    if (confirm(`Remove "${name}" from the PDF template "${tplName}"?`)) commit((mm) => { delete mm.pdfTemplates[tplName].sources[name]; }, 'Removed.', 'pdfStatus');
  });
  return el('tr', {}, [
    el('td', {}, nameInput),
    el('td', { class: 'source-find' }, [kindSel, words, until,
      el('label', { class: 'tick', title: 'Leave out text in brackets, e.g. "Follow-up (if needed)" gives "Follow-up"' }, [notes, ' leave out notes (brackets)'])]),
    el('td', { class: 'narrow center' }, nth),
    el('td', { class: 'narrow center' }, allowEmpty),
    storedCell(name),
    el('td', { class: 'actions' }, remove),
  ]);
}

function pdfTemplateCard(tplName, t) {
  const nameInput = el('input', { type: 'text', value: tplName, spellcheck: false });
  nameInput.addEventListener('change', () => {
    const newName = nameInput.value.trim();
    const fail = (text) => { status('pdfStatus', text, false); nameInput.value = tplName; };
    if (newName === tplName) return;
    if (!newName) return fail('A template needs a name.');
    if (Object.prototype.hasOwnProperty.call(currentMapping().pdfTemplates, newName)) return fail(`There is already a template named "${newName}".`);
    commit((mm) => {
      const renamed = {};
      for (const [k, v] of Object.entries(mm.pdfTemplates)) renamed[k === tplName ? newName : k] = v;
      mm.pdfTemplates = renamed;
    }, 'Renamed.', 'pdfStatus');
  });
  const fitInput = (key, placeholder, title) => {
    const input = el('input', { type: 'text', value: t[key] || '', placeholder, title, spellcheck: false });
    input.addEventListener('change', () => commit((mm) => { mm.pdfTemplates[tplName][key] = input.value.trim(); }, 'Saved.', 'pdfStatus'));
    return input;
  };
  const starts = fitInput('startsWith', 'e.g. Referral Form Oak Hill Clinic', 'The PDF\'s text begins with these words (as many as you like). Ignoring case, spaces and punctuation. Several: separate with |.');
  const contains = fitInput('contains', 'optional, e.g. Referred by', 'These words are somewhere in the PDF. Several: separate with |, any one is enough. With "starts with" too, both must fit.');
  const remove = el('button', { class: 'danger', textContent: 'Remove template' });
  remove.addEventListener('click', () => {
    if (confirm(`Remove the PDF template "${tplName}" and its ${Object.keys(t.sources || {}).length} value(s)?`)) commit((mm) => { delete mm.pdfTemplates[tplName]; }, 'Removed.', 'pdfStatus');
  });
  const addValue = el('button', { textContent: 'Add value' });
  addValue.addEventListener('click', () => {
    const m = currentMapping();
    let n = 1;
    while (Object.prototype.hasOwnProperty.call(m.pdfTemplates[tplName].sources, `value${n}`)) n++;
    commit((mm) => { mm.pdfTemplates[tplName].sources[`value${n}`] = { label: '' }; }, 'Added: rename it and enter its label text.', 'pdfStatus');
  });
  const tbody = el('tbody');
  const entries = Object.entries(t.sources || {});
  if (!entries.length) tbody.append(el('tr', {}, el('td', { class: 'empty', colSpan: 6, textContent: 'No values yet. Add one here, or click a value in the PDF panel on the page.' })));
  for (const [n, s] of entries) tbody.append(pdfSourceRow(tplName, n, s && typeof s === 'object' ? s : {}));
  const none = !t.startsWith && !t.contains;
  return el('div', { class: 'pdf-tpl' }, [
    el('div', { class: 'pdf-head' }, [
      el('label', {}, ['Template ', nameInput]),
      el('label', {}, ['For PDFs that start with ', starts]),
      el('label', {}, ['… or that contain ', contains]),
      remove,
    ]),
    none ? el('div', { class: 'help warn-text', textContent: 'No words yet: this template is only used when you choose it in the PDF panel.' }) : '',
    el('div', { class: 'table-wrap' }, el('table', { class: 'map-table' }, [
      el('thead', {}, el('tr', {}, ['Name', 'Captures', 'Which time', 'Send empty', 'Stored value', ''].map((h) => el('th', { textContent: h })))),
      tbody,
    ])),
    el('div', { class: 'row' }, addValue),
  ]);
}

function renderPdfTemplates() {
  const box = document.getElementById('pdfTemplates');
  box.textContent = '';
  const m = currentMapping();
  if (!m) { box.append(el('p', { class: 'help', textContent: 'The mapping JSON below is not valid; fix it to edit PDF templates here.' })); return; }
  const entries = Object.entries(m.pdfTemplates);
  if (!entries.length) box.append(el('p', { class: 'help', textContent: 'No PDF templates yet. Add one here, or click a PDF while picking a source.' }));
  for (const [name, t] of entries) box.append(pdfTemplateCard(name, t));
}

$('addPdfTemplate').addEventListener('click', async () => {
  const m = currentMapping();
  if (!m) { status('pdfStatus', 'Fix the mapping JSON below first.', false); return; }
  let n = 1;
  while (Object.prototype.hasOwnProperty.call(m.pdfTemplates, `PDF ${n}`)) n++;
  const ok = await commit((mm) => { mm.pdfTemplates[`PDF ${n}`] = { startsWith: '', contains: '', sources: {} }; }, 'Added: name it and say which PDFs it is for.', 'pdfStatus');
  if (ok) { const inputs = document.querySelectorAll('#pdfTemplates .pdf-tpl:last-child .pdf-head input'); if (inputs[0]) { inputs[0].focus(); inputs[0].select(); } }
});

// The two PDF settings live in this browser (chrome.storage.local), like auto-fill.
(async () => {
  const s = await chrome.storage.local.get(['pdfButton', 'pdfReadOnClick']);
  $('pdfButton').checked = s.pdfButton !== false;
  $('pdfReadOnClick').checked = !!s.pdfReadOnClick;
  for (const key of ['pdfButton', 'pdfReadOnClick']) {
    $(key).addEventListener('change', async () => {
      await chrome.storage.local.set({ [key]: $(key).checked });
      status('pdfStatus', 'Saved for this browser.', true);
    });
  }
})();

// ---------------------------------------------------------------- shortcuts

// Page shortcuts live in chrome.storage.local "shortcuts" ({ action: "Ctrl+Shift+F" }) and work on
// every page FieldBridge runs on. Chrome shortcuts are Chrome's own (chrome://extensions/shortcuts):
// an extension can only read them, so they are shown here with a button to change them there.
let recording = null;   // the action whose box is waiting for keys

async function getShortcuts() {
  const s = await chrome.storage.local.get(['shortcuts']);
  return s.shortcuts && typeof s.shortcuts === 'object' ? s.shortcuts : {};
}

async function renderShortcuts() {
  const tbody = document.querySelector('#shortcuts tbody');
  const map = await getShortcuts();
  let chromeKeys = {};
  try {
    for (const c of await chrome.commands.getAll()) chromeKeys[c.name] = c.shortcut || '';
  } catch { chromeKeys = null; }
  tbody.textContent = '';
  const rows = [...Lib.SHORTCUT_ACTIONS];
  for (const a of rows) {
    const box = el('button', { class: 'key-box' + (recording === a.id ? ' recording' : ''),
      textContent: recording === a.id ? 'Press the keys… (Esc cancels)' : map[a.id] || '— none —',
      title: 'Click, then press the keys you want, e.g. Ctrl+Shift+F' });
    box.addEventListener('click', () => { recording = recording === a.id ? null : a.id; renderShortcuts(); });
    if (recording === a.id) {
      box.addEventListener('keydown', (e) => onRecordKey(e, a), true);
      setTimeout(() => box.focus(), 0);
      box.addEventListener('blur', () => { if (recording === a.id) { recording = null; renderShortcuts(); } });
    }
    const clear = el('button', { textContent: '✕', title: 'Remove this page shortcut', disabled: !map[a.id] });
    clear.addEventListener('click', () => saveShortcut(a.id, null));
    const chromeKey = chromeKeys === null ? '(not available)' : chromeKeys[a.id] || 'not set';
    tbody.append(el('tr', {}, [
      el('td', {}, a.name),
      el('td', { class: 'nowrap' }, [box, ' ', clear]),
      el('td', { class: 'used' }, chromeKey),
    ]));
  }
  if (chromeKeys && chromeKeys._execute_action !== undefined) {
    tbody.append(el('tr', {}, [
      el('td', {}, 'Open the FieldBridge popup'),
      el('td', { class: 'used' }, '(Chrome shortcut only)'),
      el('td', { class: 'used' }, chromeKeys._execute_action || 'not set'),
    ]));
  }
}

function onRecordKey(e, a) {
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') { recording = null; renderShortcuts(); return; }
  const combo = Lib.keyCombo(e);
  if (!combo) return;   // only modifiers so far: wait for the key
  if (!Lib.comboAllowed(combo)) {
    status('shortcutsStatus', `${combo} would get in the way of typing: use Ctrl, Alt or a function key (F1–F12) in it.`, false);
    return;
  }
  recording = null;
  saveShortcut(a.id, combo);
}

// Sets (or with null removes) one page shortcut. A combo already used by another action moves here.
async function saveShortcut(action, combo) {
  const map = { ...(await getShortcuts()) };
  let moved = '';
  if (combo) {
    for (const [k, v] of Object.entries(map)) {
      if (v === combo && k !== action) { delete map[k]; moved = (Lib.SHORTCUT_ACTIONS.find((x) => x.id === k) || {}).name || k; }
    }
    map[action] = combo;
  } else {
    delete map[action];
  }
  await chrome.storage.local.set({ shortcuts: map });
  const name = (Lib.SHORTCUT_ACTIONS.find((x) => x.id === action) || {}).name || action;
  status('shortcutsStatus', combo
    ? `${name}: ${combo}${moved ? ` (taken from "${moved}")` : ''}. Pages that are already open have it at once.`
    : `${name}: page shortcut removed.`, true);
  renderShortcuts();
}

$('chromeShortcuts').addEventListener('click', () => bg({ type: 'openChromeShortcuts' }));
// Coming back from Chrome's shortcut page: show what is set there now.
window.addEventListener('focus', () => { if (!recording) renderShortcuts(); });

// ---------------------------------------------------------------- data

async function loadData() {
  const r = await bg({ type: 'getData' });
  if (!r.ok) { status('dataStatus', r.error, false); return; }
  lastData = r.result;
  renderSourcesTable();
  $('data').value = JSON.stringify(r.result, null, 2);
  status('dataStatus', 'Loaded ' + new Date().toLocaleTimeString() + '.');
}

$('refreshData').addEventListener('click', loadData);

$('clearData').addEventListener('click', async () => {
  if (!confirm('Clear all stored values in data.json? The mapping is kept.')) return;
  const r = await bg({ type: 'clearData' });
  if (!r.ok) { status('dataStatus', r.error, false); return; }
  loadData();
});

loadSettings();
loadMapping();
loadData();
renderShortcuts();
