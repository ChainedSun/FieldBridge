// FieldBridge shared library: mapping format, label matching, value templates and transforms.
// Loaded by the background worker (importScripts), the content script (before content.js),
// and the popup / options pages. Exposes globalThis.FieldBridgeLib.
//
// Mapping format (server\data\mapping.json); the full guide is GUIDE below, which is also written
// at the top of the file on every save:
// {
//   "sources": {                       // named values captured from the source app
//     "patientFirst": { "url": "source-host", "label": "Patient Name" },
//     "orderNo":      { "url": "source-host", "selector": "#header > h3" }
//   },
//   "targets": [                       // fields to fill, each built from a template
//     { "url": "target-host", "label": "First and Last Name",
//       "value": ["{patientFirst} {patientLast}", "{callerName}"],   // first complete one wins
//       "transform": ["trim", "title"] }                              // applied when filling
//   ]
// }
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- labels

  // "First and<br>Last Name:" -> "firstandlastname". Letters (any language) and digits only.
  function normLabel(s) {
    return String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  }

  // ---------------------------------------------------------------- mapping

  function isObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  // The guide written at the top of mapping.json on every save, so the rules can be read in the
  // file itself. Keep it in step with the code below.
  const GUIDE = [
    'FIELDBRIDGE MAPPING. This guide is rewritten on every save; edit the sections below it, not this.',
    'Easiest: edit everything in the extension\'s Options page. This file is the same thing as text.',
    '',
    'LABELS: text is matched ignoring case, spaces and punctuation, so "First and Last Name:" matches "first and last name".',
    'Only visible elements count, and the first match is used ("occurrence": 2 takes the second).',
    '',
    'SOURCES: values captured from the source app, by name. Stored as captured in data.json.',
    '  "patientFirst": { "url": "source-app.example.com", "label": "Patient Name" }',
    '  label = the text right before the value on the page. "selector" (CSS) is used only when there is no label.',
    '    The label can also start a line of a list, with the value on the same line or on the first line under it:',
    '      <li>Callback Number- <b>555-0100</b></li>                 label "Callback Number" -> "555-0100"',
    '      <li>Upcoming appointment?<ul><li><b>No</b></li></ul></li> label "Upcoming appointment?" -> "No"',
    '    After the label comes "-", ":", "?" (or the value starts in the next element). Nested lists are left out.',
    '    The value ends at the end of its line of text (a <br> or a new block), so an email body of',
    '    "Phone: 555-0100<br>Name: Jane Doe" lines works; a label alone on its line takes the next line.',
    '  Several labels, for wording that changes: "label": "Phone | Callback number | Call back" — the first',
    '    one found on the page is used, in the order written.',
    '  A number or bullet typed in front of a line ("1.", "a)", "•") is skipped: "1. Phone: 555-0100" works with "Phone".',
    '  "after": "call back at" instead of "label" finds the words anywhere in a line, e.g. in the sentence',
    '    "Please call back at 555-0100 today." -> "555-0100 today." (to the end of that line; "Text between" or',
    '    "Extract" in the target\'s transform can cut it shorter). Case, spaces and punctuation are ignored;',
    '    several phrases with |; "occurrence": 2 takes the second place it appears.',
  '  "until": "Thanks" says where the value ends: it runs on from the label (over several lines, line breaks kept)',
    '    up to those words. Several with |, the first that comes wins. Left out = the end of the line.',
  '  A form field that is empty, or holds what FieldBridge filled in, gives way to the same label in text on the page',
    '    (instructions beside the form they fill): the source reads the text.',
  '  "dropNotes": true leaves out notes: text in italics and in brackets ("Follow-up (if …)" -> "Follow-up").',
    '  "allowEmpty": true also sends empty text (normally skipped so a loading screen does not wipe the value).',
    '  Instead of "label", a source can capture a choice (so a rule in the other browser can depend on it):',
    '    "question": "Are you the patient?"   the selected option of that radio group, e.g. "No" (or "group": "<one of its options>")',
    '    "checkbox": "Interpreter Needed"     "ticked" or "unticked"',
    '  "visit": "date" instead of "label" reads the highlighted visit card of a scheduler page. Parts: date, time, location,',
    '    order, status, provider. Several highlighted cards or orders give one line each (the same text only once). A part',
    '    the card does not have is stored as empty text, so the last visit\'s value does not stay behind.',
    '    "dropNotes": true leaves out brackets: "Follow Up Visit (LaneA)" -> "Follow Up Visit".',
    '  "when": a rule (see RULES), checked on the source page: the value is captured only while it is true.',
    '  "otherwise": what is stored while that rule is false (and the source is on the page):',
    '      left out = keep the last captured value;  "clear" = store empty text;  { "set": "n/a" } = store that text.',
    '',
    'TARGETS: fields to fill, found by their label.',
    '  { "url": "target-app.example.com", "label": "Date of Birth", "value": "{dob}", "transform": [ ... ] }',
    '  value: {name} inserts a source. "{patientFirst} {patientLast}" combines two.',
    '  A list is a backup order: ["{patientName}", "{callerName}"] uses the caller\'s name while the patient\'s is not captured.',
    '  Your own text goes around the sources: "Call back at {phone}". "\\n" is a new line ("{name}\\n{phone}"); a one-line',
    '  box gets a space there, a text box or an email body keeps it. In Options, "Combine / custom…" edits this piece by piece.',
    '  "kind": how the field takes the value (the picker sets it from the field it sees; left out = decided by the field):',
    '    "text"     type the value into it (a text box, a tick box)',
    '    "menu"     a dropdown: open it, read its entries and pick the one that fits the value (the same text, else the',
    '               only entry that starts with it, contains it, or holds all its words: "Lane" picks "Lane, Alex").',
    '               Nothing is typed into the menu. When no entry fits, it is tried again only once the value changes.',
    '    "suggest"  a box that suggests while you type: type the value, then pick the suggestion that fits it',
    '',
    'RULES (only when): a target, click or source applies only while its rule is true.',
    '  One condition:  "when": { "question": "Are you the patient?", "selected": "No" }',
    '  Groups:  { "all": [ ... ] } every item must be true;  { "any": [ ... ] } at least one;  { "none": [ ... ] } none of them.',
    '  A group can hold conditions and other groups, as deep as you like. Each group is one kind, so the rule is never unclear.',
    '  Example: (A or B or C) and (X or (Y and Z)):',
    '    "when": { "all": [ { "any": [A, B, C] }, { "any": [X, { "all": [Y, Z] }] } ] }',
    '  SHARED RULES: "rules": { "Caller is not the patient": <a rule> } at the bottom of this file;',
    '    use one anywhere as the condition { "rule": "Caller is not the patient" } ("not": true = while it is false).',
    '  On a source, the rule is checked on the source page: the value is captured only while it is true',
    '    (meanwhile the last value is kept, or cleared / set by its "otherwise", see SOURCES).',
    '  Conditions:',
    '    { "question": "Are you the patient?", "selected": "No" }   radio option selected; "not": true = not selected.',
    '        question = the text shown just before the group; or "group": "<one of its options>" when it has no question',
    '    { "checkbox": "Interpreter Needed", "ticked": true }        checkbox ticked (false = not ticked)',
    '    { "source": "callNumber", "has": "text" }                  a captured value has text ("nothing" = is empty)',
    '    { "source": "loc", "equals": "Midtown" }  { "source": "loc", "contains": "town" }   ignoring case; "not": true reverses',
    '    { "source": "mrn", "matches": "^\\\\d{6}$" }                 a regex, ignoring case',
    '    { "source": "rel", "oneOf": ["Mother", "Father"] }          equals one of these (ignoring case)',
    '    { "field": "Relation", "inList": true }                       the field shows exactly one of its own dropdown options,',
    '        i.e. one was picked, not just typed (the list is read once, like "listOption"; false until it is read)',
    '    { "field": "Phone", "has": "nothing" }    a field on this page, by its label; same tests as a source',
    '        (for a dropdown, the field holds the text it shows: { "field": "Doctor", "equals": "Smith, John" })',
    '    { "pageText": "Status: ✗" }                                 that text is shown on the page; "not": true = not shown',
    '    { "pageUrl": "/orders" }                                     the page address contains this; "not": true reverses',
    '    { "element": "#alerts .x-mask" }                             an element (CSS selector) is shown; "not": true = not shown',
    '    { "rule": "Caller is not the patient" }                      a shared rule is true (see SHARED RULES)',
    '  A radio group, checkbox or field that is not on the page makes its condition false.',
    '  The same field can have several targets: the first whose rule is true is used; one without "when" is the default.',
    '  When you switch the option, the field is filled again. A field no rule applies to is cleared,',
    '  but only if it still holds what FieldBridge put there (your own typing is never cleared).',
    '',
    'CLICKS (click when it appears): things FieldBridge clicks for you, each once when it appears (while auto-fill is on).',
    '  { "url": "...", "button": "Check Account Alerts", "onlyIfText": "✗" }   a button, found by the start of its text;',
    '      onlyIfText = click only while its text contains this (here: until the status changes from ✗)',
    '  { "url": "...", "checkbox": "None of the above", "state": "ticked" }   a checkbox by its label; "ticked" or "unticked";',
    '      it is clicked only if it is not already in that state',
    '  { "url": "...", "question": "Are you the patient?", "option": "Yes" }   a radio option, only if nothing in the group is selected',
    '      (or "group": "<one of its options>" instead of "question")',
    '  { "url": "...", "text": "Insurance" }        any element showing exactly this text (a tab, link, menu item)',
    '  { "url": "...", "selector": "#some-id" }    a CSS selector, as a last resort',
    '  Any row can also have "when" (see RULES): it is only clicked while that rule is true.',
    '  Any row can also have "delay": milliseconds to wait after it appears before clicking, e.g. "delay": 1500 = 1.5 s.',
    '      If it is hidden or gone by then (or you already ticked / chose it yourself), it is not clicked.',
    '  Buttons, texts and selectors are clicked once while shown, and again each time they are hidden and shown again',
    '  (also when the page hides them by moving them off-screen). Checkboxes and radio options are handled once per element,',
    '  so your own tick or choice stands. If several elements match, the first one not handled yet is used.',
    '',
    'TRANSFORMS: steps run in order on the value just before it is filled in. data.json keeps the original.',
    '  "trim" "upper" "lower" "title" "digits"',
    '  { "between": ["Order #", " "] }       text after the first and before the second (either may be "")',
    '  { "extract": "#(\\\\d+)" }               regex; keeps group 1 or the whole match',
    '  { "replace": ["-", " ", "g"] }        regex find / replace / flags',
    '  { "split": [" ", 0] }                 one part: 0 = first, -1 = last',
    '  { "date": { "from": "MM/DD/YYYY", "to": "DD.MM.YYYY" } }   tokens YYYY YY MMMM MMM MM M DD D HH H mm ss',
    '  { "map": { "M": "Male", "F": "Female" } }                 translate values; others pass through',
    '  { "default": "n/a" } { "prefix": "+1 " } { "suffix": " (caller)" }',
    '  { "format": "nameFormat" }            run a named format (see FORMATS)',
    '  { "if": <test>, "then": [steps], "else": [steps] }   run "then" when the test is true, else "else" (either may be left out)',
    '      tests on the value as it is at that step (ignoring case):',
    '        { "has": "text" } { "has": "nothing" } { "equals": "x" } { "contains": "x" } { "matches": "regex" }',
    '      tests on the target field\'s dropdown list (false when the field has no list):',
    '        { "list": "several", "of": [steps], "match": "word" }',
    '          counts the list options that fit the value after the "of" steps (no "of" = the value itself);',
    '          "list": "several" (2 or more) | "one" | "none" | "any" (1 or more);',
    '          "match": "word" (every word of it is a word of the option, any order) | "start" | "contains" | "exact"',
    '      any test can have "not": true; combine with { "all": [tests] } or { "any": [tests] }',
    '  { "listOption": "word" }              replace the value with the one list option that fits it ("match" kinds as above);',
    '      none or several fit: the value is left alone',
    '  Example: doctors who share a last name get their first name too, everyone else just the last name:',
    '    [ { "if": { "list": "several", "of": [{ "extract": "^[^,]+" }] },',
    '        "then": [{ "replace": ["^\\\\s*([^,]+?)\\\\s*,.*,\\\\s*([^,(]+?)\\\\s*\\\\(.*$", "$1 $2", ""] }, { "listOption": "word" }],',
    '        "else": [{ "extract": "^[^,]+" }] } ]',
    '    "Lane, MD, Alex (Primary)" -> "Lane";  "Smith, MD, John (...)" -> the list\'s "Smith, John"',
    '',
    'FORMATS: named lists of transform steps, defined once and used by any target.',
    '  "nameFormat": ["trim", "title"]   then in a target: "transform": [{ "format": "nameFormat" }]',
    '',
    'PDF TEMPLATES: sources read from the text of a PDF instead of a web page, one set per kind of PDF.',
    '  "pdfTemplates": { "Referral": { "startsWith": "Referral Form", "contains": "", "sources": {',
    '      "patientName": { "label": "Patient Name" }, "phone": { "after": "call back at", "until": "Thanks" } } } }',
    '  Which template reads a PDF: the first one whose words fit it.',
    '    "startsWith": the PDF\'s text begins with these words (as many as you like, e.g. the title and the first line);',
    '    "contains": these words are somewhere in it. Several with |, any one of them is enough.',
    '    Both given = both must fit. Case, spaces and punctuation are ignored. Neither = only used when chosen by hand.',
    '  Template sources work like page sources (label, after, until, occurrence, dropNotes, allowEmpty), on the PDF\'s',
    '    lines. Their names are the same names targets fill from: {patientName} is filled whether the value came from',
    '    a web page or a PDF. Columns (text far apart on one line) count as separate pieces of the line.',
    '  How the text is read: in FieldBridge\'s own PDF viewer and pages with PDF.js text, straight from the page;',
    '    in previews that keep the text out of the page (Outlook), with the "Read PDF text" button or its shortcut',
    '    (it selects all and copies, the way Ctrl+A, Ctrl+C would). Nothing is sent anywhere but the local server.',
    '',
    'URL patterns: "host" = any page on that host; "host/path" = path prefix; * matches anything;',
    'a pattern with :// is matched against the full address; "" = every page. Inside an iframe its own address counts.',
  ];

  // Ensures { sources: {}, targets: [], clicks: [], formats: {}, rules: {} } with the guide on top, moves the
  // older "preselect" rows into "clicks", and converts the first version's { fields: {...} } format.
  // Returns a new object.
  function normalizeMapping(m) {
    if (!isObject(m)) m = {};
    if (!isObject(m.sources)) m.sources = {};
    if (!Array.isArray(m.targets)) m.targets = [];
    if (!Array.isArray(m.clicks)) m.clicks = [];
    if (!isObject(m.formats)) m.formats = {};
    if (!isObject(m.rules)) m.rules = {};
    if (!isObject(m.pdfTemplates)) m.pdfTemplates = {};
    for (const [k, t] of Object.entries(m.pdfTemplates)) {
      if (!isObject(t)) { delete m.pdfTemplates[k]; continue; }
      if (!isObject(t.sources)) t.sources = {};
    }
    if (Array.isArray(m.preselect)) {
      for (const p of m.preselect) if (isObject(p)) m.clicks.push({ ...p });
    }
    delete m.preselect;

    if (isObject(m.fields)) {
      for (const [name, f] of Object.entries(m.fields)) {
        if (!isObject(f)) continue;
        const src = isObject(f.source) ? { ...f.source } : null;
        const extract = src && src.extract;
        if (src) { delete src.extract; if (!m.sources[name]) m.sources[name] = src; }
        for (const t of Array.isArray(f.targets) ? f.targets : []) {
          if (!isObject(t)) continue;
          const target = { ...t, value: `{${name}}` };
          if (extract) target.transform = [{ extract }];
          m.targets.push(target);
        }
      }
      delete m.fields;
    }
    const { _guide, sources, targets, clicks, formats, rules, pdfTemplates, ...rest } = m;
    return { _guide: GUIDE, sources, targets, clicks, formats, rules, pdfTemplates, ...rest };
  }

  // ---------------------------------------------------------------- clicks

  // Which kind of click row this is, from its keys.
  function clickKind(c) {
    if (!isObject(c)) return null;
    if (c.button !== undefined) return 'button';
    if (c.checkbox !== undefined) return 'checkbox';
    if (c.option !== undefined) return 'option';
    if (c.text !== undefined) return 'text';
    if (c.selector !== undefined) return 'selector';
    return null;
  }

  function describeClick(c) {
    switch (clickKind(c)) {
      case 'button': return `button "${c.button}"`;
      case 'checkbox': return `${c.state === 'unticked' ? 'untick' : 'tick'} "${c.checkbox}"`;
      case 'option': return `"${c.option}" in "${c.question || c.group}"`;
      case 'text': return `"${c.text}"`;
      case 'selector': return c.selector;
      default: return '(incomplete click row)';
    }
  }

  // ---------------------------------------------------------------- rules (only when)

  // A rule ("when") is one condition, or a group of conditions and groups, nested as deep as you like:
  //   { "all": [ ... ] }   every item must be true          (a plain list [ ... ] means the same)
  //   { "any": [ ... ] }   at least one item must be true
  //   { "none": [ ... ] }  no item may be true
  // Example: (A or B or C) and (X or (Y and Z))
  //   { "all": [ { "any": [A, B, C] }, { "any": [X, { "all": [Y, Z] }] } ] }
  // Conditions:
  //   { "question": "Are you the patient?", "selected": "No" }     radio option selected ("group" instead of "question" names
  //                                                                  the group by one of its options); "not": true = not selected
  //   { "checkbox": "Interpreter Needed", "ticked": true }          checkbox ticked (false = not ticked)
  //   { "source": "callNumber", "has": "text" }                    a captured value has text ("nothing" = is empty)
  //   { "source": "loc", "equals": "Midtown" } / "contains" / "matches" (regex)   ignoring case; "not": true reverses
  //   { "field": "Phone", "has": "nothing" }      a field on the page (by its label), same tests
  //   { "pageText": "Status: ✗" }                                   that text is shown on the page; "not": true = not shown
  //   { "pageUrl": "/orders" }                                      the page address contains this; "not": true reverses
  //   { "element": "#alerts .x-mask" }                              an element (CSS selector) is shown; "not": true = not shown
  //   { "rule": "Caller is not the patient" }                       a shared rule (mapping "rules") is true; "not": true reverses
  const str = (v) => String(v ?? '').trim();
  const MODES = ['all', 'any', 'none'];

  function condKind(c) {
    if (!isObject(c)) return null;
    if (c.question !== undefined || c.group !== undefined) return 'radio';
    if (c.checkbox !== undefined) return 'checkbox';
    if (c.source !== undefined) return 'source';
    if (c.field !== undefined) return 'field';
    if (c.pageText !== undefined) return 'pageText';
    if (c.pageUrl !== undefined) return 'pageUrl';
    if (c.element !== undefined) return 'element';
    if (c.rule !== undefined) return 'rule';
    return null;
  }

  // The test part of a source / field condition.
  function cleanTest(c, out) {
    if (c.equals !== undefined) out.equals = str(c.equals);
    else if (c.contains !== undefined) out.contains = str(c.contains);
    else if (c.matches !== undefined) out.matches = str(c.matches);
    else if (c.oneOf !== undefined) out.oneOf = (Array.isArray(c.oneOf) ? c.oneOf : String(c.oneOf).split(/\r?\n/)).map(str).filter(Boolean);
    else if (c.inList && out.field !== undefined) out.inList = true;
    else out.has = c.has === 'nothing' || c.has === 'empty' ? 'nothing' : 'text';
    if (c.not && out.has === undefined) out.not = true;
    return out;
  }

  const withNot = (c, out) => (c.not ? { ...out, not: true } : out);

  // A condition with empty parts removed; null when it names nothing.
  function cleanCond(c) {
    switch (condKind(c)) {
      case 'radio': {
        const out = {};
        if (str(c.question)) out.question = str(c.question);
        else if (str(c.group)) out.group = str(c.group);
        else return null;
        if (str(c.selected)) out.selected = str(c.selected);
        if (c.not) out.not = true;
        return out;
      }
      case 'checkbox': return str(c.checkbox) ? { checkbox: str(c.checkbox), ticked: c.ticked !== false } : null;
      case 'source': return str(c.source) ? cleanTest(c, { source: str(c.source) }) : null;
      case 'field': return str(c.field) ? cleanTest(c, { field: str(c.field) }) : null;
      case 'pageText': return str(c.pageText) ? withNot(c, { pageText: str(c.pageText) }) : null;
      case 'pageUrl': return str(c.pageUrl) ? withNot(c, { pageUrl: str(c.pageUrl) }) : null;
      case 'element': return str(c.element) ? withNot(c, { element: str(c.element) }) : null;
      case 'rule': return str(c.rule) ? withNot(c, { rule: str(c.rule) }) : null;
      default: return null;
    }
  }

  // Stored group -> { mode, list }, or null when w is not a group.
  function modeOf(w) {
    if (Array.isArray(w)) return { mode: 'all', list: w };
    if (isObject(w)) for (const mode of MODES) if (Array.isArray(w[mode])) return { mode, list: w[mode] };
    return null;
  }

  const isGroup = (n) => isObject(n) && MODES.includes(n.mode) && Array.isArray(n.items);

  // The rule as a tree: a cleaned condition, or { mode, items: [nodes] }. Empty groups are dropped;
  // null = no rule at all.
  function whenTree(w, depth = 0) {
    if (!w || depth > 16) return null;
    const g = modeOf(w);
    if (!g) return cleanCond(w);
    const items = g.list.map((x) => whenTree(x, depth + 1)).filter(Boolean);
    return items.length ? { mode: g.mode, items } : null;
  }

  const storeNode = (n) => (isGroup(n) ? { [n.mode]: n.items.map(storeNode) } : n);

  // The rule as stored: one condition as itself (the simplest form), anything else as groups.
  function cleanWhen(w) {
    const t = whenTree(w);
    if (!t) return null;
    if (isGroup(t) && t.mode === 'all' && t.items.length === 1 && !isGroup(t.items[0])) return t.items[0];
    return storeNode(t);
  }

  // Every condition in a rule, in order (shared rules are not opened).
  function whenLeaves(w) {
    const out = [];
    const walk = (n) => { if (isGroup(n)) n.items.forEach(walk); else if (n) out.push(n); };
    walk(whenTree(w));
    return out;
  }

  // The same rule with fn applied to each condition (fn returns the new condition). Keeps the shape.
  function mapLeaves(w, fn) {
    if (!w) return w;
    const g = modeOf(w);
    if (g) return { [g.mode]: g.list.map((x) => mapLeaves(x, fn)) };
    return condKind(w) ? fn({ ...w }) : w;
  }

  // For code that knows only one flat group: the top level's mode and its conditions.
  function whenConds(w) {
    const t = whenTree(w);
    if (!t) return null;
    if (!isGroup(t)) return { mode: 'all', conds: [t] };
    return { mode: t.mode, conds: t.items.filter((x) => !isGroup(x)) };
  }

  function condKey(c) {
    const not = c.not ? '!' : '';
    const test = (x) => (x.equals !== undefined ? 'eq' + normLabel(x.equals) : x.contains !== undefined ? 'in' + normLabel(x.contains)
      : x.matches !== undefined ? 're' + x.matches : x.oneOf ? 'of' + x.oneOf.map(normLabel).join('/') : x.inList ? 'list' : 'has' + x.has);
    switch (condKind(c)) {
      case 'radio': return `r:${c.question ? 'q' + normLabel(c.question) : 'g' + normLabel(c.group)}=${normLabel(c.selected)}${not}`;
      case 'checkbox': return `c:${normLabel(c.checkbox)}=${c.ticked}`;
      case 'source': return `s:${c.source}:${test(c)}${not}`;
      case 'field': return `f:${normLabel(c.field)}:${test(c)}${not}`;
      case 'pageText': return `p:${normLabel(c.pageText)}${not}`;
      case 'pageUrl': return `u:${c.pageUrl.toLowerCase()}${not}`;
      case 'element': return `e:${c.element}${not}`;
      case 'rule': return `R:${c.rule}${not}`;
      default: return '';
    }
  }

  const nodeKey = (n) => (isGroup(n) ? `${n.mode}(${n.items.map(nodeKey).join(',')})` : condKey(n));

  // Same rule, written either way ("Are you the patient?" = "are you the patient").
  function whenKey(w) {
    const t = whenTree(w);
    if (!t) return '';
    return nodeKey(isGroup(t) ? t : { mode: 'all', items: [t] });
  }

  function describeCond(c) {
    const test = (x) => (x.equals !== undefined ? `${x.not ? 'does not equal' : 'equals'} "${x.equals}"`
      : x.contains !== undefined ? `${x.not ? 'does not contain' : 'contains'} "${x.contains}"`
        : x.matches !== undefined ? `${x.not ? 'does not match' : 'matches'} /${x.matches}/`
          : x.oneOf ? `is ${x.not ? 'not ' : ''}one of: ${x.oneOf.join(', ')}`
            : x.inList ? `is ${x.not ? 'not ' : ''}one of its list options`
              : x.has === 'nothing' ? 'is empty' : 'has text');
    switch (condKind(c)) {
      case 'radio': return `${c.question || c.group} ${c.not ? '≠' : '='} ${c.selected || '?'}`;
      case 'checkbox': return `"${c.checkbox}" is ${c.ticked ? 'ticked' : 'not ticked'}`;
      case 'source': return `${c.source} ${test(c)}`;
      case 'field': return `field "${c.field}" ${test(c)}`;
      case 'pageText': return `"${c.pageText}" is ${c.not ? 'not ' : ''}shown`;
      case 'pageUrl': return `page address ${c.not ? 'does not contain' : 'contains'} "${c.pageUrl}"`;
      case 'element': return `element ${c.element} is ${c.not ? 'not ' : ''}shown`;
      case 'rule': return `${c.not ? 'not ' : ''}[${c.rule}]`;
      default: return '?';
    }
  }

  const MODE_WORDS = { all: 'All of these', any: 'Any one of these', none: 'None of these' };

  // In words, with brackets around inner groups: (A or B) and not (C or D).
  function describeNode(n, top) {
    if (!isGroup(n)) return describeCond(n);
    const parts = n.items.map((x) => describeNode(x, false));
    if (n.mode === 'none') return `not (${parts.join(' or ')})`;
    const s = parts.join(n.mode === 'any' ? ' or ' : ' and ');
    return top || parts.length === 1 ? s : `(${s})`;
  }

  function describeWhen(w) {
    const t = whenTree(w);
    return t ? describeNode(t, true) : '';
  }

  const hasRule = (rules, name) => !!rules && Object.prototype.hasOwnProperty.call(rules, name);

  // true / false for a rule; no rule = true. leaf(condition) answers one condition on the page;
  // rules = the mapping's shared rules. A shared rule that is missing (or refers back to itself) is false.
  function whenHolds(w, leaf, rules, seen = []) {
    const t = whenTree(w);
    return t ? nodeHolds(t, leaf, rules, seen) : true;
  }

  function nodeHolds(n, leaf, rules, seen) {
    if (isGroup(n)) {
      const one = (x) => nodeHolds(x, leaf, rules, seen);
      if (n.mode === 'any') return n.items.some(one);
      if (n.mode === 'none') return !n.items.some(one);
      return n.items.every(one);
    }
    if (condKind(n) === 'rule') {
      const is = hasRule(rules, n.rule) && !seen.includes(n.rule) && seen.length < 8
        && whenHolds(rules[n.rule], leaf, rules, [...seen, n.rule]);
      return n.not ? !is : is;
    }
    return !!leaf(n);
  }

  // The same, with every part's answer, for showing ✓ / ✗: { text, ok, items? }. null = no rule.
  function explainWhen(w, leaf, rules, seen = []) {
    const t = whenTree(w);
    return t ? explainNode(t, leaf, rules, seen) : null;
  }

  function explainNode(n, leaf, rules, seen) {
    if (isGroup(n)) {
      const items = n.items.map((x) => explainNode(x, leaf, rules, seen));
      const oks = items.map((x) => x.ok);
      const ok = n.mode === 'any' ? oks.some(Boolean) : n.mode === 'none' ? !oks.some(Boolean) : oks.every(Boolean);
      return { text: MODE_WORDS[n.mode], ok, items };
    }
    if (condKind(n) === 'rule') {
      if (!hasRule(rules, n.rule)) return { text: `${describeCond(n)}: no shared rule has this name`, ok: !!n.not };
      if (seen.includes(n.rule) || seen.length >= 8) return { text: `${describeCond(n)}: refers back to itself`, ok: !!n.not };
      const inner = explainWhen(rules[n.rule], leaf, rules, [...seen, n.rule]);
      const is = inner ? inner.ok : true;
      return { text: `${n.not ? 'not ' : ''}shared rule "${n.rule}"`, ok: n.not ? !is : is, items: inner ? [inner] : [] };
    }
    return { text: describeCond(n), ok: !!leaf(n) };
  }

  // Same text for "equals" / "is one of": ignoring case and extra spaces.
  const sameText = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === String(b ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  // What kind of value a source captures:
  //   'text'     the text after a label (or in a selector)       { "label": "Patient Name" }
  //   'radio'    the selected option of a radio group             { "question": "Are you the patient?" } or { "group": "<one of its options>" }
  //   'checkbox' whether a checkbox is ticked: "ticked"/"unticked" { "checkbox": "Interpreter Needed" }
  //   'after'    the text after a phrase anywhere in a line       { "after": "call back at" }
  //   'visit'    one part of the highlighted visit card           { "visit": "date" } (see VISIT_PARTS)
  function sourceKind(src) {
    if (!isObject(src)) return 'text';
    if (src.question !== undefined || src.group !== undefined) return 'radio';
    if (src.checkbox !== undefined) return 'checkbox';
    if (src.after !== undefined) return 'after';
    if (src.visit !== undefined) return 'visit';
    return 'text';
  }

  // The parts of a visit card a source can read, with the source name the picker suggests.
  const VISIT_PARTS = [
    { id: 'date', name: 'Date', source: 'visitDate' },
    { id: 'time', name: 'Time', source: 'visitTime' },
    { id: 'location', name: 'Location', source: 'visitLocation' },
    { id: 'order', name: 'Order', source: 'visitOrder' },
    { id: 'status', name: 'Status', source: 'visitStatus' },
    { id: 'provider', name: 'Provider', source: 'visitProvider' },
  ];

  // The text shown when hovering an order's calendar icon: "Scheduled, Lane, MD, Alex (MD), 11:00 AM"
  // -> { status: "Scheduled", provider: "Lane, MD, Alex (MD)" }.
  function parseVisitTip(text) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/\s*,?\s*\d{1,2}:\d{2}\s*(?:[AP]\.?M\.?)?$/i, '');
    const at = s.indexOf(',');
    return at < 0 ? { status: s, provider: '' } : { status: s.slice(0, at).trim(), provider: s.slice(at + 1).trim() };
  }

  // Where a source is found, for showing it: the label, question, checkbox label or selector.
  function sourcePlace(src) {
    switch (sourceKind(src)) {
      case 'radio': return src.question || src.group || '';
      case 'checkbox': return src.checkbox || '';
      case 'after': return src.after || '';
      case 'visit': return src.visit || '';
      default: return src.label || src.selector || '';
    }
  }

  // ---------------------------------------------------------------- PDF templates

  // Every source name: page sources and those of PDF templates (they share one set of names).
  function allSourceNames(m) {
    const names = new Set(Object.keys((m && m.sources) || {}));
    for (const t of Object.values((m && m.pdfTemplates) || {})) {
      for (const n of Object.keys((t && t.sources) || {})) names.add(n);
    }
    return [...names];
  }

  const choicesOf = (s) => String(s ?? '').split('|').map((x) => x.trim()).filter(Boolean);
  const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // Does this template fit a PDF with this text? startsWith: the text begins with those words;
  // contains: they are somewhere in it (| = any one of them). Both given = both must fit.
  // A template with neither is never picked on its own.
  function pdfTemplateFits(tpl, text) {
    if (!isObject(tpl)) return false;
    const all = normLabel(text);
    const starts = choicesOf(tpl.startsWith).map(normLabel).filter(Boolean);
    const has = choicesOf(tpl.contains).map(normLabel).filter(Boolean);
    if (!starts.length && !has.length) return false;
    if (starts.length && !starts.some((w) => all.startsWith(w))) return false;
    if (has.length && !has.some((w) => all.includes(w))) return false;
    return true;
  }

  // The name of the first template that fits, or null.
  function pdfTemplateFor(m, text) {
    for (const [name, t] of Object.entries((m && m.pdfTemplates) || {})) if (pdfTemplateFits(t, text)) return name;
    return null;
  }

  // A PDF's text as rows of pieces: one row per line, split where text sits far apart on the line
  // (a tab, or three spaces or more), i.e. columns. Empty lines are left out.
  function pdfRows(text) {
    return String(text ?? '').split(/\r?\n/)
      .map((line) => line.split(/\t+|[  ]{3,}/).map(squash).filter(Boolean))
      .filter((cells) => cells.length);
  }

  // Where a label ends at the start of a text, or -1: the label (ignoring case, spaces and
  // punctuation), then a separator ("-", ":", "?"…), the end, or the end of a piece (bounds).
  // "Patient" does not match "Patient Name: …". Shared with the content script.
  function labelEndIn(text, want, bounds = []) {
    let got = '';
    for (let i = 0; i < text.length; i++) {
      const c = normLabel(text[i]);
      if (!c) continue;
      got += c;
      if (!want.startsWith(got)) return -1;
      if (got !== want) continue;
      let end = i + 1;
      // A number sign, star or dot between the label and its separator ("Phone Number #: 555-0100",
      // "Ref No. #: R-12"), or a number sign right before the value ("Alt Phone #555-0101").
      const sign = text.slice(end).match(/^(?:\s*[#№*.])+(?=\s*[-–—:?=>|])/);
      if (sign) end += sign[0].length;
      const hash = !sign && text.slice(end).match(/^\s*[#№]\s*(?=[\p{L}\p{N}])/u);
      if (hash) return end + hash[0].length;
      const rest = text.slice(end);
      if (rest.trim() === '' || /^\s*[-–—:?=>|]/.test(rest)) return end;
      const pieceEnd = bounds.find((b) => b >= end);
      return pieceEnd !== undefined && text.slice(end, pieceEnd).trim() === '' ? end : -1;
    }
    return -1;
  }

  // Words as a pattern that ignores case, spaces and punctuation and doesn't start or end inside a word.
  function phraseRegExp(phrase) {
    const chars = [...normLabel(phrase)];
    if (!chars.length) return null;
    return new RegExp('(?<![\\p{L}\\p{N}])' + chars.map(escRe).join('[^\\p{L}\\p{N}]*') + '(?![\\p{L}\\p{N}])', 'giu');
  }

  const PDF_MARKER = /^\s*(?:\(?(?:\d{1,3}|[a-zA-Z]|[ivxlcdmIVXLCDM]{1,6})[.)]|[•·◦▪▫‣⁃●○■□*§–—-]|o(?=\s))\s+/;
  const noBrackets = (s) => squash(String(s ?? '').replace(/\([^()]*\)/g, ' ').replace(/\[[^\[\]]*\]/g, ' '));
  const cleanValue = (s, dropNotes) => (dropNotes ? noBrackets(s) : squash(s)).replace(/^[\s\-–—:?.=>]+/, '').trim();
  const labelLike = (s) => /^[^:]{1,40}:(\s|$)/.test(squash(s));

  // A template source read from a PDF's text: { value, row, cell, at } (where the value starts) or
  // null when it is not in the text. Same rules as on a page: "label" begins a piece of a line
  // (a list number before it is skipped), the value is the rest of that piece, or the next piece /
  // line when the label stands alone; "after" finds words anywhere; "until" runs on over lines.
  function readPdfSource(text, src) {
    if (!isObject(src)) return null;
    const rows = Array.isArray(text) ? text : pdfRows(text);
    const dropNotes = !!src.dropNotes;
    const nth = Math.max(1, parseInt(src.occurrence, 10) || 1);
    const nextAlone = (r, c) => {
      if (rows[r][c + 1] && !labelLike(rows[r][c + 1])) return { row: r, cell: c + 1, at: 0 };
      if (rows[r + 1] && c + 1 >= rows[r].length && !labelLike(rows[r + 1][0])) return { row: r + 1, cell: 0, at: 0 };
      return null;
    };
    let hit = null;
    if (src.after !== undefined) {
      for (const one of choicesOf(src.after)) {
        const re = phraseRegExp(one);
        if (!re) continue;
        let count = 0;
        outer: for (let r = 0; r < rows.length; r++) {
          for (let c = 0; c < rows[r].length; c++) {
            for (const m of rows[r][c].matchAll(re)) {
              let at = m.index + m[0].length;
              const skip = rows[r][c].slice(at).match(/^\s*[#№]\s*/);
              if (skip) at += skip[0].length;
              let place = { row: r, cell: c, at };
              if (!cleanValue(rows[r][c].slice(at), dropNotes)) place = nextAlone(r, c) || place;
              if (++count >= nth) { hit = place; break outer; }
            }
          }
        }
        if (hit) break;
      }
    } else {
      for (const one of choicesOf(src.label)) {
        const want = normLabel(one);
        if (!want) continue;
        let count = 0;
        outer: for (let r = 0; r < rows.length; r++) {
          for (let c = 0; c < rows[r].length; c++) {
            const cell = rows[r][c];
            const m = cell.match(PDF_MARKER);
            const skip = m ? m[0].length : 0;
            const end = labelEndIn(cell.slice(skip), want);
            if (end < 0) continue;
            let place = { row: r, cell: c, at: skip + end };
            if (!cleanValue(cell.slice(skip + end), dropNotes)) place = nextAlone(r, c) || place;
            if (++count >= nth) { hit = place; break outer; }
          }
        }
        // Not at the start of a piece: "Label:" inside a line (two columns run together).
        if (!hit) {
          const re = phraseRegExp(one);
          let n = 0;
          outer2: for (let r = 0; re && r < rows.length; r++) {
            for (let c = 0; c < rows[r].length; c++) {
              for (const mm of rows[r][c].matchAll(re)) {
                const rest = rows[r][c].slice(mm.index + mm[0].length);
                const sep = rest.match(/^\s*[#№]?\s*[:：]/);
                if (!sep || mm.index === 0) continue;
                if (++n >= nth) { hit = { row: r, cell: c, at: mm.index + mm[0].length + sep[0].length }; break outer2; }
              }
            }
          }
        }
        if (hit) break;
      }
    }
    if (!hit) return null;
    const cell = rows[hit.row][hit.cell];
    let value = cleanValue(cell.slice(hit.at), dropNotes).replace(/^[#№]\s*/, '');
    if (src.until) {
      const rest = [cell.slice(hit.at), ...rows[hit.row].slice(hit.cell + 1)].join('  ')
        + '\n' + rows.slice(hit.row + 1).map((cells) => cells.join('  ')).join('\n');
      let cut = -1;
      for (const one of choicesOf(src.until)) {
        const re = phraseRegExp(one);
        let at = -1;
        if (re) { const mm = re.exec(rest); if (mm) at = mm.index; }
        const exact = rest.toLowerCase().indexOf(one.toLowerCase());
        if (exact >= 0 && (at < 0 || exact < at)) at = exact;
        if (at >= 0 && (cut < 0 || at < cut)) cut = at;
      }
      if (cut >= 0) {
        value = rest.slice(0, cut).split('\n').map((l) => (dropNotes ? noBrackets(l) : squash(l)))
          .filter((l) => /[\p{L}\p{N}]/u.test(l)).join('\n').replace(/^[\s\-–—:?.,=>#№]+/, '').trim();
      }
    }
    return { value, ...hit };
  }

  // Every source of a template read from the text: name -> value (null = empty and skipped,
  // like on a page; sources not in the text are left out).
  function readPdfTemplate(tpl, text) {
    const rows = pdfRows(text);
    const out = {};
    for (const [name, src] of Object.entries((tpl && tpl.sources) || {})) {
      const hit = readPdfSource(rows, src);
      if (!hit) continue;
      out[name] = hit.value === '' && !src.allowEmpty ? null : hit.value;
    }
    return out;
  }

  // ---------------------------------------------------------------- shortcuts

  // What a shortcut can do: everything the popup's buttons and toggles do, and opening the settings.
  const SHORTCUT_ACTIONS = [
    { id: 'fillNow', name: 'Fill now' },
    { id: 'toggleAutoFill', name: 'Turn auto-fill on / off' },
    { id: 'toggleCapture', name: 'Turn capturing on / off' },
    { id: 'pickSource', name: 'Pick source' },
    { id: 'pickTarget', name: 'Pick target' },
    { id: 'pickClick', name: 'Pick click' },
    { id: 'readPdf', name: 'Read PDF text' },
    { id: 'openOptions', name: 'Open the settings in a new tab' },
  ];

  // A key press as text, e.g. "Ctrl+Shift+F" ("" while only modifier keys are down).
  // Letters and digits come from the key's place on the keyboard, so the layout doesn't matter.
  function keyCombo(e) {
    const code = String(e.code || '');
    let key = '';
    let m;
    if ((m = code.match(/^Key([A-Z])$/))) key = m[1];
    else if ((m = code.match(/^Digit(\d)$/))) key = m[1];
    else if ((m = code.match(/^Numpad(\d)$/))) key = 'Num' + m[1];
    else if (/^F\d{1,2}$/.test(code)) key = code;
    else if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph', 'CapsLock'].includes(e.key) || !e.key) return '';
    else key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
    const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta'].filter(Boolean);
    return [...mods, key].join('+');
  }

  // A shortcut must not get in the way of typing: it needs Ctrl, Alt or Meta, or is a function key (F1–F12).
  function comboAllowed(combo) {
    return /(^|\+)(Ctrl|Alt|Meta)\+/.test(combo) || /(^|\+)F\d{1,2}$/.test(combo);
  }

  // What a source stores while its rule isn't true: null = keep the last value (the default),
  // '' = clear it ("otherwise": "clear"), or a fixed text ("otherwise": { "set": "n/a" }).
  function sourceOtherwise(src) {
    const o = src && src.otherwise;
    if (o === 'clear') return '';
    if (isObject(o) && o.set !== undefined) return String(o.set);
    return null;
  }

  // Which field a target fills (targets with the same key are rules for one field).
  function fieldKey(t) {
    return t.label ? 'l:' + normLabel(t.label) : 's:' + (t.selector || '');
  }

  // ---------------------------------------------------------------- templates

  const PLACEHOLDER = /\{\s*([^{}]+?)\s*\}/g;

  function templateNames(tpl) {
    return Array.from(String(tpl ?? '').matchAll(PLACEHOLDER), (m) => m[1]);
  }

  // spec: "{a} {b}" or a list of templates (first one whose sources all have data wins).
  // lookup(name) returns the stored string, or undefined/null when there is no data.
  // Returns { value, template } or { value: null, missing: [names] }.
  function renderTemplate(spec, lookup) {
    if (spec === undefined || spec === null || spec === '') return { value: null, missing: ['(no "value" set)'] };
    const list = Array.isArray(spec) ? spec : [spec];
    let firstMissing = null;
    for (const tpl of list) {
      const missing = [];
      const out = String(tpl).replace(PLACEHOLDER, (_, name) => {
        const v = lookup(name);
        if (v === undefined || v === null) { missing.push(name); return ''; }
        return String(v);
      });
      if (!missing.length) return { value: out, template: tpl };
      if (!firstMissing) firstMissing = missing;
    }
    return { value: null, missing: firstMissing || [] };
  }

  // The dropdown view of a target's value, used by the picker and the Options table:
  //   "{a}"                 -> { fill: "a", backup: "" }
  //   ["{a}", "{b}"]        -> { fill: "a", backup: "b" }
  //   "{a} {b}"             -> { custom: "{a} {b}", backup: "" }      (a template, not one source)
  //   ["{a} {b}", "{c}"]    -> { custom: "{a} {b}", backup: "c" }
  //   anything else         -> null (too complex for the dropdowns; edit the JSON)
  function singleSource(tpl) {
    const m = /^\s*\{\s*([^{}]+?)\s*\}\s*$/.exec(String(tpl ?? ''));
    return m ? m[1] : null;
  }

  function parseSimpleValue(value) {
    const list = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
    if (list.length === 0) return { fill: '', backup: '' };
    if (list.length > 2 || list.some((t) => typeof t !== 'string')) return null;
    let backup = '';
    if (list.length === 2) {
      backup = singleSource(list[1]);
      if (backup === null) return null;
    }
    const fill = singleSource(list[0]);
    return fill !== null ? { fill, backup } : { custom: list[0], backup };
  }

  // A value as pieces, for the Combine editor: a list of ways tried in order (the first whose
  // sources all have data is used), each a list of parts: { source: name }, { text }, { newline: true }.
  // null when the value holds something other than text templates.
  function valueToWays(value) {
    const list = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
    if (list.some((t) => typeof t !== 'string')) return null;
    return list.map((tpl) => {
      const parts = [];
      const addText = (t) => t.replace(/\r/g, '').split('\n').forEach((piece, k) => {
        if (k) parts.push({ newline: true });
        if (piece) parts.push({ text: piece });
      });
      let last = 0;
      for (const m of tpl.matchAll(PLACEHOLDER)) {
        addText(tpl.slice(last, m.index));
        parts.push({ source: m[1] });
        last = m.index + m[0].length;
      }
      addText(tpl.slice(last));
      return parts;
    });
  }

  const partsToTemplate = (parts) => parts.map((p) => (p.source !== undefined ? `{${p.source}}` : p.newline ? '\n' : String(p.text ?? ''))).join('');

  // Inverse of valueToWays: one way -> a template, several -> a list; empty ways are left out.
  function waysToValue(ways) {
    const list = ways.map(partsToTemplate).filter((t) => t !== '');
    return list.length === 0 ? '' : list.length === 1 ? list[0] : list;
  }

  // Inverse of parseSimpleValue. Returns "" when nothing is chosen.
  function buildSimpleValue({ fill = '', custom = null, backup = '' }) {
    const main = custom !== null && custom !== undefined ? String(custom).replace(/^\s+|\s+$/g, '') : (fill ? `{${fill}}` : '');
    if (!main) return '';
    return backup ? [main, `{${backup}}`] : main;
  }

  // ---------------------------------------------------------------- dates

  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
    'September', 'October', 'November', 'December'];
  const DATE_TOKEN = /YYYY|YY|MMMM|MMM|MM|M|DD|D|HH|H|mm|ss/g;
  const TOKEN_RE = {
    YYYY: '(\\d{4})', YY: '(\\d{2})', MMMM: '([A-Za-z]+)', MMM: '([A-Za-z]{3,})', MM: '(\\d{1,2})',
    M: '(\\d{1,2})', DD: '(\\d{1,2})', D: '(\\d{1,2})', HH: '(\\d{1,2})', H: '(\\d{1,2})',
    mm: '(\\d{2})', ss: '(\\d{2})',
  };
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pad = (n, w = 2) => String(n).padStart(w, '0');

  function parseDate(value, format) {
    const tokens = [];
    let re = '';
    let last = 0;
    for (const m of String(format).matchAll(DATE_TOKEN)) {
      re += escapeRe(format.slice(last, m.index)).replace(/\s+/g, '\\s*');
      re += TOKEN_RE[m[0]];
      tokens.push(m[0]);
      last = m.index + m[0].length;
    }
    re += escapeRe(format.slice(last)).replace(/\s+/g, '\\s*');
    const match = String(value).trim().match(new RegExp('^' + re + '$', 'i'));
    if (!match) return null;

    const d = { year: 2000, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
    tokens.forEach((tok, i) => {
      const raw = match[i + 1];
      const num = parseInt(raw, 10);
      switch (tok) {
        case 'YYYY': d.year = num; break;
        case 'YY': d.year = num < 50 ? 2000 + num : 1900 + num; break;
        case 'MMMM': case 'MMM': {
          const idx = MONTHS.findIndex((n) => n.slice(0, 3).toLowerCase() === raw.slice(0, 3).toLowerCase());
          d.month = idx + 1;
          break;
        }
        case 'MM': case 'M': d.month = num; break;
        case 'DD': case 'D': d.day = num; break;
        case 'HH': case 'H': d.hour = num; break;
        case 'mm': d.minute = num; break;
        case 'ss': d.second = num; break;
      }
    });
    if (d.month < 1 || d.month > 12 || d.day < 1 || d.day > 31 || d.hour > 23 || d.minute > 59 || d.second > 59) return null;
    return d;
  }

  function formatDateParts(d, format) {
    return String(format).replace(DATE_TOKEN, (tok) => {
      switch (tok) {
        case 'YYYY': return pad(d.year, 4);
        case 'YY': return pad(d.year % 100);
        case 'MMMM': return MONTHS[d.month - 1];
        case 'MMM': return MONTHS[d.month - 1].slice(0, 3);
        case 'MM': return pad(d.month);
        case 'M': return String(d.month);
        case 'DD': return pad(d.day);
        case 'D': return String(d.day);
        case 'HH': return pad(d.hour);
        case 'H': return String(d.hour);
        case 'mm': return pad(d.minute);
        case 'ss': return pad(d.second);
        default: return tok;
      }
    });
  }

  // Re-formats a date; returns the value unchanged when it doesn't match `from`.
  function formatDate(value, from, to) {
    const d = parseDate(value, from);
    return d ? formatDateParts(d, to) : value;
  }

  // ---------------------------------------------------------------- transforms

  function titleCase(s) {
    return s.toLowerCase().replace(/(^|[\s\-'’(/])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase());
  }

  // ---------------------------------------------------------------- if / then / else and the field's list

  const LIST_COUNTS = ['several', 'one', 'none', 'any'];
  const LIST_MATCHES = ['word', 'start', 'contains', 'exact'];
  const wordsOf = (s) => String(s ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

  // Does a list option fit the value? word = every word of the value is a word of the option
  // (any order, so "Smith" fits "Smith, John" and "Dr. John Smith"); start / contains / exact
  // compare ignoring case, spaces and punctuation.
  function optionFits(option, value, match = 'word') {
    if (match === 'word') {
      const want = wordsOf(value);
      if (!want.length) return false;
      const have = new Set(wordsOf(option));
      return want.every((w) => have.has(w));
    }
    const o = normLabel(option);
    const v = normLabel(value);
    if (!v) return false;
    if (match === 'start') return o.startsWith(v);
    if (match === 'contains') return o.includes(v);
    return o === v;
  }

  // The list options that fit the value.
  const optionsFitting = (options, value, match) => (options || []).filter((o) => optionFits(o, value, match));

  // The menu entry for a value: the same text, else the only entry that starts with it, else the
  // only one that contains it, else the only one holding all its words. -1 = none (or no single one).
  function bestOption(options, value) {
    const list = (options || []).map((o) => String(o ?? ''));
    const v = normLabel(value);
    if (!v) return -1;
    const exact = list.findIndex((o) => normLabel(o) === v);
    if (exact >= 0) return exact;
    for (const match of ['start', 'contains', 'word']) {
      const hits = list.map((o, i) => (optionFits(o, value, match) ? i : -1)).filter((i) => i >= 0);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return -1;   // several fit: don't guess
    }
    return -1;
  }

  // How a target field takes its value: 'text', 'menu', 'suggest', or 'auto' (decided by the field).
  const TARGET_KINDS = [
    { id: 'auto', name: 'Decided by the field' },
    { id: 'text', name: 'Text box (type the value)' },
    { id: 'menu', name: 'Menu (pick one of its entries)' },
    { id: 'suggest', name: 'Box with suggestions (type, then pick one)' },
  ];
  const targetKind = (t) => (isObject(t) && ['text', 'menu', 'suggest'].includes(t.kind) ? t.kind : 'auto');

  // The kind of an "if" test: 'all', 'any', 'list', 'equals', 'contains', 'matches' or 'has'.
  function testKind(c) {
    if (!isObject(c)) return null;
    if (Array.isArray(c.all)) return 'all';
    if (Array.isArray(c.any)) return 'any';
    if (c.list !== undefined) return 'list';
    if (c.equals !== undefined) return 'equals';
    if (c.contains !== undefined) return 'contains';
    if (c.matches !== undefined) return 'matches';
    return 'has';
  }

  // true / false for an "if" test on the current value. env.listOptions: the target field's list
  // (null when there is none or it couldn't be read: every list test is then false).
  function testHolds(c, v, formats, depth, env) {
    const kind = testKind(c);
    let is;
    switch (kind) {
      case 'all': is = c.all.every((x) => testHolds(x, v, formats, depth, env)); break;
      case 'any': is = c.any.some((x) => testHolds(x, v, formats, depth, env)); break;
      case 'list': {
        if (!Array.isArray(env.listOptions)) { is = false; break; }
        const of = c.of === undefined ? v : applyTransforms(v, c.of, formats, depth + 1, env);
        const n = optionsFitting(env.listOptions, of, c.match).length;
        const want = LIST_COUNTS.includes(c.list) ? c.list : 'several';
        is = want === 'several' ? n > 1 : want === 'one' ? n === 1 : want === 'none' ? n === 0 : n > 0;
        break;
      }
      case 'equals': is = v.trim().toLowerCase() === String(c.equals).trim().toLowerCase(); break;
      case 'contains': is = v.toLowerCase().includes(String(c.contains).toLowerCase()); break;
      case 'matches': is = new RegExp(c.matches, 'i').test(v); break;
      default: is = c.has === 'nothing' ? v.trim() === '' : v.trim() !== '';
    }
    return c.not ? !is : is;
  }

  // A test in words, for the Options page.
  function describeTest(c) {
    const not = c && c.not ? 'not ' : '';
    switch (testKind(c)) {
      case 'all': return c.all.map(describeTest).join(' and ');
      case 'any': return c.any.map(describeTest).join(' or ');
      case 'list': {
        const n = { several: 'several', one: 'exactly one', none: 'no', any: 'at least one' }[c.list] || 'several';
        return `${not}${n} list option${c.list === 'one' ? '' : 's'} fit${c.list === 'one' ? 's' : ''}`;
      }
      case 'equals': return `value ${c.not ? "isn't" : 'is'} "${c.equals}"`;
      case 'contains': return `value ${c.not ? "doesn't contain" : 'contains'} "${c.contains}"`;
      case 'matches': return `value ${c.not ? "doesn't match" : 'matches'} /${c.matches}/`;
      case 'has': return c.has === 'nothing' ? `value is ${not}empty` : `value ${c.not ? 'is empty' : 'has text'}`;
      default: return '?';
    }
  }

  // How deep "if" branches and formats may nest, counted together (a format that uses itself
  // stops here instead of looping forever).
  const MAX_NESTING = 40;

  // Does any step (also inside "if" steps and the formats they use) need the field's list?
  function usesList(list, formats, depth = 0, seen = new Set()) {
    if (list === undefined || list === null || depth > MAX_NESTING) return false;
    const steps = Array.isArray(list) ? list : [list];
    const testUses = (c) => {
      const k = testKind(c);
      if (k === 'all') return c.all.some(testUses);
      if (k === 'any') return c.any.some(testUses);
      return k === 'list' || (c.of !== undefined && usesList(c.of, formats, depth + 1, seen));
    };
    return steps.some((t) => {
      if (!isObject(t)) return false;
      if (t.if !== undefined) {
        return testUses(t.if) || usesList(t.then, formats, depth + 1, seen) || usesList(t.else, formats, depth + 1, seen);
      }
      if (t.listOption !== undefined) return true;
      if (t.format !== undefined && formats && formats[t.format] && !seen.has(t.format)) {
        seen.add(t.format);
        return usesList(formats[t.format], formats, depth + 1, seen);
      }
      return false;
    });
  }

  function applyOne(v, t, formats, depth, env) {
    if (isObject(t) && t.if !== undefined) {     // { "if": test, "then": [steps], "else": [steps] }
      if (depth >= MAX_NESTING) throw new Error(`steps nest more than ${MAX_NESTING} levels deep (does a format use itself?)`);
      const branch = testHolds(t.if, v, formats, depth, env) ? t.then : t.else;
      return branch === undefined ? v : applyTransforms(v, branch, formats, depth + 1, env);
    }
    if (typeof t === 'string') {
      switch (t.toLowerCase()) {
        case 'trim': return v.trim();
        case 'upper': return v.toUpperCase();
        case 'lower': return v.toLowerCase();
        case 'title': return titleCase(v);
        case 'digits': return v.replace(/\D+/g, '');
        default: throw new Error(`Unknown transform "${t}"`);
      }
    }
    if (!isObject(t)) throw new Error('A transform must be a string or an object');
    const [kind] = Object.keys(t);
    const arg = t[kind];
    switch (kind) {
      case 'extract': {                          // { "extract": "#(\\d+)" } -> group 1, or the whole match
        const m = v.match(new RegExp(arg));
        return m ? (m[1] !== undefined ? m[1] : m[0]) : v;
      }
      case 'replace': {                          // { "replace": ["pattern", "replacement", "flags"] }
        const [pattern, replacement = '', flags = 'g'] = Array.isArray(arg) ? arg : [arg];
        return v.replace(new RegExp(pattern, flags), replacement);
      }
      case 'split': {                            // { "split": [" ", 0] }  first word; -1 = last word
        const [sep = ' ', index = 0] = Array.isArray(arg) ? arg : [arg];
        const parts = v.split(sep).filter((p) => p !== '');
        const i = index < 0 ? parts.length + index : index;
        return parts[i] ?? '';
      }
      case 'date':                               // { "date": { "from": "MM/DD/YYYY", "to": "DD.MM.YYYY" } }
        return formatDate(v, arg.from, arg.to);
      case 'map': {                              // { "map": { "M": "Male", "F": "Female" } }
        if (Object.prototype.hasOwnProperty.call(arg, v)) return String(arg[v]);
        const key = Object.keys(arg).find((k) => normLabel(k) === normLabel(v));
        return key !== undefined ? String(arg[key]) : v;
      }
      case 'between': {                          // { "between": ["after this", "before this"] }
        const [after = '', before = ''] = Array.isArray(arg) ? arg : [arg];
        const lower = v.toLowerCase();
        let start = 0;
        if (after) {
          const i = lower.indexOf(String(after).toLowerCase());
          if (i < 0) return v;                   // marker not there: leave the value alone
          start = i + String(after).length;
        }
        let end = v.length;
        if (before) {
          const j = lower.indexOf(String(before).toLowerCase(), start);
          if (j >= 0) end = j;
        }
        return v.slice(start, end).trim();
      }
      case 'format': {                           // { "format": "nameFormat" }
        const steps = formats && formats[arg];
        if (!steps) throw new Error(`No format named "${arg}"`);
        if (depth >= MAX_NESTING) throw new Error(`steps nest more than ${MAX_NESTING} levels deep at the format "${arg}" (does it use itself?)`);
        return applyTransforms(v, steps, formats, depth + 1, env);
      }
      case 'listOption': {                       // { "listOption": "word" }: the one list option that fits
        if (!Array.isArray(env.listOptions)) return v;
        const fits = optionsFitting(env.listOptions, v, LIST_MATCHES.includes(arg) ? arg : 'word');
        return fits.length === 1 ? fits[0] : v;  // none or several: leave the value alone
      }
      case 'default': return v === '' ? String(arg) : v;
      case 'prefix': return v === '' ? v : String(arg) + v;
      case 'suffix': return v === '' ? v : v + String(arg);
      default: throw new Error(`Unknown transform "${kind}"`);
    }
  }

  // Runs the transforms in order. A transform that fails is skipped (and logged).
  // formats: the mapping's named formats, for { "format": "name" } steps.
  // env: { listOptions } — the target field's list options, for list tests and "listOption" steps.
  function applyTransforms(value, list, formats, depth = 0, env = {}) {
    if (list === undefined || list === null) return String(value ?? '');
    if (!Array.isArray(list)) list = [list];
    let v = String(value ?? '');
    for (const t of list) {
      try { v = applyOne(v, t, formats, depth, env || {}); } catch (e) { console.warn('[FieldBridge] transform skipped:', JSON.stringify(t), e.message); }
    }
    return v;
  }

  // The same thing to click (same kind, same text) is one row; used to update instead of adding twice.
  function clickIdentity(c) {
    const n = normLabel;
    switch (clickKind(c)) {
      case 'button': return 'b:' + n(c.button);
      case 'checkbox': return 'c:' + n(c.checkbox);
      case 'option': return 'o:' + (c.question ? 'q' + n(c.question) : 'g' + n(c.group)) + '=' + n(c.option);
      case 'text': return 't:' + n(c.text);
      case 'selector': return 's:' + c.selector;
      default: return '';
    }
  }

  // Where a row of targets / clicks is, as the picker saves it: the same field (or thing to click)
  // on the same page with the same rule is the same row. -1 = not there.
  function targetIndex(targets, target) {
    const url = target.url || '';
    const rule = whenKey(target.when);
    return (targets || []).findIndex((t) => t && (t.url || '') === url && whenKey(t.when) === rule && (target.label
      ? t.label && normLabel(t.label) === normLabel(target.label)
      : !t.label && t.selector === target.selector));
  }
  function clickIndex(clicks, click) {
    const url = click.url || '';
    const id = clickIdentity(click);
    return (clicks || []).findIndex((c) => c && (c.url || '') === url && clickIdentity(c) === id);
  }

  root.FieldBridgeLib = {
    clickIdentity, targetIndex, clickIndex,
    testKind, testHolds, describeTest, usesList, optionFits, LIST_COUNTS, LIST_MATCHES, bestOption, TARGET_KINDS, targetKind,
    normLabel, normalizeMapping, templateNames, renderTemplate, applyTransforms, formatDate, parseDate,
    parseSimpleValue, buildSimpleValue, valueToWays, waysToValue, cleanWhen, whenKey, describeWhen, fieldKey, clickKind, describeClick, GUIDE,
    condKind, cleanCond, whenConds, describeCond,
    whenTree, isGroup, whenLeaves, mapLeaves, whenHolds, explainWhen, MODE_WORDS, sourceOtherwise, sourceKind, sourcePlace, VISIT_PARTS, parseVisitTip, sameText, SHORTCUT_ACTIONS, keyCombo, comboAllowed,
    allSourceNames, pdfTemplateFits, pdfTemplateFor, pdfRows, readPdfSource, readPdfTemplate, labelEndIn, phraseRegExp,
  };
})(globalThis);
