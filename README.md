# FieldBridge

Copies text from elements on one web app into fields on another, through a small local
PowerShell server. Everything runs on one PC. To use it on several PCs, copy this whole folder to
each one; the PCs never talk to each other.

```
Browser A (e.g. Chrome)                 server\FieldBridgeServer.ps1             Browser B (e.g. Opera)
  source elements change  ──POST /data──▶  data\data.bin      ──GET /data──▶  fills target fields
  picker saves a field    ──POST /mapping▶ data\mapping.json  ◀─GET /mapping─ picker saves a field
                                           data\recovery\*.bin ◀─PUT /recovery─ the form, for crash recovery
```

**Patient data stays on this PC and is encrypted.** The captured values (`data.bin`) and the crash-recovery records (`recovery\*.bin`) are encrypted with Windows' own encryption for the signed-in user (DPAPI): only your Windows account on this PC can read them; copied to another PC or opened by another account they are unreadable, and there is no password or key to keep. `mapping.json` holds only the rules (no patient data), so it stays readable. The server listens on `localhost` only and answers only the FieldBridge extension: web pages, even ones open in the same browser, are refused.

## Setup (per PC)

1. **Start the server**: double-click `server\Start-Server.bat` and leave the window open.
   It listens on `http://localhost:8765/`, needs no admin rights, and creates `server\data\`.
   To use another port, run `Start-Server.bat -Port 9000` and set the same URL in the extension options.
2. **Install the extension in each browser** (it's the same `extension` folder for every browser):
   - Chrome: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `extension` folder.
   - Opera: open `opera://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `extension` folder.
   - Edge and Brave work the same way (`edge://extensions`, `brave://extensions`).
3. **Reload any tabs that were already open.** The extension only starts in pages loaded after it was installed.
4. **Updating later**: double-click `server\Update-FieldBridge.bat`. It uses only Windows PowerShell (nothing to install): it checks GitHub, shows what's new, downloads the latest version over the folder, and tells you what to reload (the extension in each browser, and the server if it changed). Your settings and `server\data\` are not touched. On the development PC (a Git folder) it stops and asks you to use `git pull` instead.

## Use

The mapping has two parts:
- **Sources**: named values captured from the source app. Each is found by its label text and stored raw in `data.json`.
- **Targets**: fields in the target app (for example an Ext JS app). Each is found by its label text and filled with a value built from source names. Transforms are applied at fill time.

Labels are compared after removing everything except letters and digits and lowercasing, so `First and Last Name`, `First and<br>Last Name:` and `FIRST AND LAST NAME` all match. The first *visible* match is used, which skips hidden forms of earlier cases.

You can write the mapping by hand (Options → Mapping), or let the picker add entries:

**Source browser:** click the icon, then **Pick source**, and click the *value* (not its label). The panel suggests the label text in front of it and says whether that label finds the element you clicked. Give it a name such as `patientFirst`, then **Save**. From then on, each change of that value overwrites the stored one.

**Target browser:** click **Pick target** and click the input. The panel reads its label. Choose a source under **Fill with**, and optionally a **Backup** used while that source has no data. Then click **Save**. To combine sources, choose **Combine / custom…** and type a template such as `{patientFirst} {patientLast}` (Enter starts a new line, Ctrl+Enter saves). If the field already has a target, the panel shows its current choice. Then use **Fill now**, or tick **Auto-fill target fields**.

**Every setting from the page:** in any picker (source, target or click), **Save + more settings…** saves what you set, then shows that row's full settings inside the panel, the same as on the Options page. That includes radio and checkbox sources, leaving out notes, **Only when** with groups and every kind of condition, otherwise set or clear, transforms and formats (if… then… else too), "only if its text contains", the delay and the stored value. Changes save as you make them. **Done** closes the panel and captures or fills as **Save** would. **Open in a tab** shows the same settings in a browser tab.

**Options → Sources** lists every source: name, label text, page, **Send empty**, **Only when**, **Stored value** and how many targets use it. You can add a source by typing its label text, without the picker. Renaming a source also updates the targets that use it, and removing one warns you if a target depends on it.

**Values in lists:** a label also works when it starts a line of a list (or a paragraph), with the value after it:
- `<li>Callback Number- <b>555-0100</b></li>` → label `Callback Number` gives `555-0100`;
- `<li>Is the caller the patient? <b>Yes</b></li>` → `Yes`;
- `<li>Pharmacy:<ul><li><b>not provided.</b></li></ul></li>` → the line is empty after the label, so the first line under it counts: `not provided.`;
- `<li>Patient Name- <b>Jane Doe</b><ul><li>Patient Lookup</li></ul></li>` → `Jane Doe` (lines under it are left out when the line has its own value).

After the label must come `-`, `:` or `?`, or the value in its own element (`Form Name <b>…</b>`). So the label `Patient` does not catch the line `Patient Name- …`. A label that stands on its own (a cell or a `<label>`) is still found first. **Pick source** works on lists too: click the value and the panel suggests the text in front of it (or the question above it) as the label.

**Emails (Outlook in the browser) and other text blocks:** a value ends at the end of its line of text, so a message body made of lines like `Phone: 555-0100` (separated by line breaks, one paragraph per line, or plain text) works with the label alone: `Phone` gives `555-0100`, not the rest of the email. When the label is alone on its line (`Pharmacy:`) the value is the next line, unless that line is another `Label:` line. Clicking a value with **Pick source** suggests the label from that same line.

**Several labels for one source or target:** when the wording changes from email to email, list them separated by `|`, e.g. `Phone | Callback number | Call back`. The first one found on the page is used, in the order written. Targets take the same, e.g. `Subject | Add a subject`.

**PDFs shown in a web page (Outlook's attachment preview and other PDF.js-style viewers):** where you can select the PDF's text, FieldBridge reads it too. That text is laid over the page in pieces placed by position, without line breaks, so FieldBridge rebuilds the lines from where the pieces sit: lower down starts a new line, a gap on one line becomes a space. Labels, words anywhere in a line, "Value ends before" and the picker then work as on any page. The popup says "PDF text: N lines read" when it finds PDF text. It can't read a PDF shown by Chrome's own PDF viewer (the popup says so) or a scanned PDF that has no text. In a table, the label and value columns of one row read as one line ("Visit Date 12/01/2026"); text in two columns side by side can also land on one line, where "Value ends before" helps.

**FieldBridge PDF viewer:** for PDFs FieldBridge can't read where they are shown (Chrome's own PDF viewer, or a preview that keeps its text hidden), open them in FieldBridge's own viewer. It shows the PDF with PDF.js, bundled in `extension/pdfjs/` so nothing is loaded from the internet, and the file is read in memory, never uploaded. Sources, the picker and capturing work there as on any page. Ways to open a PDF in it:
- the popup's **PDF viewer** link: opens the PDF the tab shows (by its address), or an empty viewer;
- **Open PDF…** in the viewer, or drag a PDF file onto it (e.g. an attachment saved from Outlook);
- right-click a link to a PDF, or a PDF shown in Chrome's viewer: **Open PDF in FieldBridge**.
Opening by address asks once per site for your OK to read files from it. The viewer's page address is `https://fieldbridge.pdf/<file name>`, so a source with Page `fieldbridge.pdf` reads every PDF opened there, and `fieldbridge.pdf/Referral*` only files whose name starts with "Referral". Values typed into the PDF's form boxes are listed above the pages as "Field name: value" lines, which sources read like any line. Password-protected PDFs ask for the password (used only to open the file). Scans without text say so: FieldBridge has no image recognition.

**PDF templates:** values read from the text of a PDF, one template per kind of PDF (a referral, an intake form…). A template is used for a PDF when the PDF **starts with** its words (the title and first line, as many words as you like) or **contains** them; with both filled, both must fit. Its values work like sources (label, words anywhere in a line, Value ends before) and are stored under their names, the same names targets fill from, so `{patientName}` is filled whether it came from a page or a PDF. To set one up: **Pick source**, click the PDF, and a panel shows the PDF's lines. If no template fits, it asks which one to read with, or makes a new one. Click a value in the lines to add it (FieldBridge suggests its label and name). Templates are also edited in Options → **PDF templates**.

In FieldBridge's own viewer and pages with PDF.js text, a fitting template reads the PDF by itself. Previews that keep the text out of the page (Outlook draws pictures of the pages) need one click or key press per PDF: the **Read PDF text** button over the preview, or its shortcut (Options → Shortcuts → Read PDF text). FieldBridge then selects all and copies, the way Ctrl+A, Ctrl+C would, reads the text, and puts back what was on your clipboard before. If that doesn't work in some preview, the panel says to press Ctrl+A, Ctrl+C on the PDF yourself and then **Use what I copied**. Options can also hide the button, or read a preview the first time you click on it. The text stays on this computer: it goes only to your FieldBridge server, as values.

**Turning PDF reading off:** untick **Read PDFs** in the popup (it is on by default, and set per browser). FieldBridge then doesn't look for PDFs in web pages at all: no **Read PDF text** button, no PDF templates, and sources skip the text of a PDF shown in the page. Values already stored stay. FieldBridge's own PDF viewer always works.

**PDF check:** when PDF text can't be read or picked, select some text in the PDF, open the popup and click **PDF check** (at the bottom). It lists every frame in the tab, whether FieldBridge runs in it, where the selected text sits in the page, text layers, pictures, shadow roots and what is under the mouse. It holds no text from the page (only element names, counts, sizes and site names), so it can be copied and shared.

**Forms built from custom dropdowns (Angular/PrimeNG and similar):** a label written after its field ("float labels") or naming the field's box still finds the field, and a live character count in the label ("Chief Complaint - 23/32") is left out, so `Chief Complaint` finds it. A dropdown that is not a real `<select>` (a `role="combobox"` box) is filled by opening it, reading its entries and clicking the one that fits the value: the same text, else the only entry that starts with it, contains it, or holds all its words (`Pine` picks *Pine Grove*, `Jordan` picks *Lane, Jordan*). Nothing is typed into the menu or its search box. A text box that offers suggestions while you type gets the value typed in and the matching suggestion clicked, so the page takes it as a choice. When no entry fits (or several do), the field is reported as failed with the reason and left alone, and it is **not tried again every few seconds**: only once the value changes, or with **Fill now**. A menu that didn't open or couldn't be read (still loading) gets three more tries, 2, 5 and 15 seconds apart.

**Kinds (what the picked element is):** when you pick something, the panel says what FieldBridge sees, and you can change it if that's wrong. A **target** is a *Text box* (the value is typed), a *Menu* (its entries are read and the one that fits is picked; this works for `<select>`, PrimeNG-style menus and Ext JS combo boxes) or a *Box with suggestions* (typed, then a suggestion is picked). A **source** captures *text after a label (or a field's value)*, *text after words anywhere in a line*, *the selected option of a radio group*, or *whether a checkbox is ticked*; clicking a radio option or a checkbox (or its label) sets that kind and fills in the question or checkbox label. Clicks already had their Kind choice. The target's kind is also in Options → Targets, under the field label (*Decided by the field* = as before this setting existed).

**Visit cards (scheduler pages that list visits as cards):** these show a date, a time, a location and orders without any label in front, so FieldBridge reads them as a whole. Use **Pick source** and click anywhere on a card: the panel lists its **Date**, **Time**, **Location**, **Order**, **Status** and **Provider** with their current values. Tick the ones you want, change the names if you like, and **Save**.
- The values always come from the **highlighted** visit (the chosen date), not from the card you clicked, and follow along when another visit is highlighted. With none highlighted, the last values stay.
- Status and provider are read from the text shown when you hover over an order's calendar icon, e.g. `Scheduled, Lane, MD, Alex (MD), 11:00 AM`.
- The weekday in front of a date and the `*` in front of a location are left out (`Mon, 12/28/2026` gives `12/28/2026`). **Leave out text in brackets** turns `Follow Up Visit (LaneA)` into `Follow Up Visit`.
- Several highlighted cards, or several orders on one, give one line each (the same text only once).
- A value the highlighted visit doesn't have is stored as empty, so the one of an earlier visit can't stay behind.

In Options → Sources the kind is *Highlighted visit card*, with the part to read next to it.

**How often pages are read:** a page is looked at again about 0.3 seconds after it changes. When looking takes long (very large pages), FieldBridge waits longer in between, usually up to 2 seconds. In a tab that isn't shown it looks at most every 5 seconds, and catches up when you leave or return to the tab. Give each source a **Page**, so it isn't looked for on every site you open.

**Finding out what is slow:** tick **Find out what is slow** in the popup (under *Speed*), use the slow page for a minute or two, then click **Copy report**. The report is also in `server\data\diagnostics.txt` on the PC that runs the server. Every 20 seconds it gets a line per page with how often the page changed, how long it was frozen, how much of that was FieldBridge, and the slowest steps. Freezes of half a second or more get their own line, and a step that is still busy after 5 seconds is reported while the page hangs. It holds times, counts, site names and the names of your sources and fields: no text or values from the page, and no full addresses. Turn it off when you're done.

**Numbered and bulleted lines:** a number or bullet typed in front of a line (`1.`, `2)`, `a)`, `•`, `-`, as in lists pasted from Word into an email) is skipped, so `1. Phone: 555-0100` works with the label `Phone`. Real numbered lists (`<ol>`) work the same way.

**Instructions next to the form they fill:** when a page shows instructions ("Location: Maple Ridge" in a list) beside the form's own **Location** field, a source labelled `Location` reads the instructions, not the form field, while that field is empty or holds what FieldBridge filled in. A form field with its own value (a read-only field in a source app) is still read as before.

**Where the value ends:** a source's **Value ends before** (in Options next to the label, and in the picker) gives the words where the value stops, e.g. `Phone` or `Thanks`. The value then runs on from the label over several lines, keeping the line breaks, up to those words: `Reason for call: Refill request.` / `She ran out on Monday` / `Phone: …` with `Phone` gives the first two lines. It can also cut a value short: `(` turns `555-0100 (cell)` into `555-0100`. Several with `|`: whichever comes first on the page wins. Typed with its dashes (`--- end of notes`), it cuts before the dashes, and lines of only dashes are left out. Left empty, or when the words aren't found after the value, the value stops at the end of its line as before. It works with labels, words anywhere in a line, and selectors.

**Words anywhere in a line:** when the value sits in the middle of a sentence ("Please call back at 555-0100 before 5pm."), use the source kind **Text after words anywhere in a line** in Options, or tick **The words can be anywhere in a line** in the picker. The picker ticks it by itself when you click a value in the middle of a sentence, using the few words before it (`call back at`). The value is the rest of that line (`555-0100 before 5pm.`); cut it shorter with the target's Transform (**Text between**, **Extract** or **Take one part**). Case, spaces and punctuation are ignored (`callback at` finds `call back at`). Several phrases can be given with `|`. If the words appear more than once, the picker remembers which one you clicked (`"occurrence": 2`).

**Labels with `#`:** `Phone Number #: 555 010 0100`, `Ref No. #: R-12` and `Alt Phone #555-0101` all work; the label is `Phone Number`, `Ref No.` or `Alt Phone` (the `#` may be typed or left out).

**Combine (Options → Targets → Fill with → Combine / custom…):** builds a value piece by piece, like the Transform and Only-when editors. Each piece is a **Source**, **Your text** or a **New line**; move them with ↑ ↓. **+ Add a fallback way** adds another way to build it, used while a source of the way above has no data yet. The result with the data stored now shows below. A one-line box gets spaces where the new lines are; a text box or an email body keeps them. Captured text keeps its line breaks too, and the Transform text boxes (Add text before / after, Default, Replace with) take new lines.

**Filling an email (Outlook in the browser):** the To line, the subject and the message body are found by their names (`To`, `Add a subject`, `Message body`). Editable boxes such as the message body are filled the way typing does, line breaks included, so the editor keeps the text; where you were typing gets its focus and cursor back.

**Leave out notes (italics, brackets):** a tick box per text source. It drops text in italics and in brackets from the value, e.g. `Visit Type: Follow-up (if there is more than one reason…)` gives `Follow-up`, and `Form Name Select GENERAL …` (with *Select* in italics) gives `GENERAL …`.

**Sources that capture a choice:** in **Options → Sources**, the **Captures** column chooses what a source reads:
- **Text after a label** (as before);
- **Selected radio option**: the label of the selected option, e.g. `No`, found by the group's question (or by one of its options);
- **Checkbox**: `ticked` or `unticked`.

Example: in the source browser, a source `isPatient` captures the selected option of "Are you the patient?". In the target app, a row's rule says **Source** `isPatient` **equals** `No`. The picker still picks text; switch the source to a radio or checkbox source with **Save + more settings…** or in Options.

**Changing a stored value by hand:** in **Options → Sources**, type in a source's **Stored value** box (it saves when you leave the box), or click **Clear** to forget it. The popup's **Stored values** list does the same. A value you set stays until the value on the source page changes again; then capturing overwrites it as usual. Clearing one value needs the updated server: restart `Start-Server.bat` once after updating.

**Options → Targets** lists every target with the same dropdowns. You can also type a label to add a target without the picker, change its page, or remove it. Changes save immediately.

The **Transform** button on each row opens a step editor:
- Choose steps from a list and fill in only the boxes each one needs. Steps can be added, reordered or removed.
- A **Test** box shows the result live. It starts with the value this field would get from the data captured so far.
- Invalid regex patterns are marked red and block saving.
- Steps the editor doesn't know, such as something added by hand in the JSON, are kept as they are.

Auto-fill won't overwrite a field you're typing in, or one you edited after it was filled, until a new value arrives or you switch to another rule.

### Rules: fill or click only when…

A target, a click row or a source can apply **only when** its rule is true. A rule is a group of conditions, and each group is one of three kinds:

- **All of these must be true** (and)
- **Any one of these is enough** (or)
- **None of these may be true** (not)

A group can also hold other groups, as deep as you like. That is how you mix "and" and "or", like brackets in a sum. For example, *(A or B or C) and (X or (Y and Z))* is:

- **All of these**
  - **Any one of these**: A, B, C
  - **Any one of these**: X, and a group **All of these**: Y, Z

Because every group is one kind only, a rule can never be read two ways.

**A dropdown with something picked, not just typed.** *has text* is true as soon as anything is typed. For a field like *Relation* that needs a real option:
- **is one of its list options**: true only when the field shows exactly one of its dropdown's options. The list is read the same way as for the doctor field: opened once with its arrow, read, closed, and kept. It is never opened while you're in that field, or for the popup. Until it's read, the test is false, and the rule is checked again as soon as the read finishes. An empty field is simply false (nothing is opened).
- **is one of these**: you type the allowed options yourself, one per line (e.g. Mother, Father, Spouse). Nothing is opened, but you keep the list up to date. Works for sources too.

Rules are checked again after every click, typing and auto-fill interval, so a field waits by itself: it fills the moment an option is picked.

**Rules and other browsers.** Every condition is checked in the browser that has the row, on the page it shows. Only **sources** travel between browsers (through the server). To make a rule in the target app depend on a choice made in the other app, capture that choice as a source (below) and use a **Source** condition.

| Condition | Choices | Example |
|---|---|---|
| **Radio option** | is selected / is not selected | *Are you the patient?* = *No* |
| **Checkbox** | is ticked / is not ticked | *Interpreter Needed* is ticked |
| **Source** (a captured value) | has text / is empty / equals / does not equal / contains / does not contain / matches regex / does not match regex / is one of these / is not one of these | `callNumber` has text; `loc` contains "Midtown"; `mrn` matches `^\d{6}$` |
| **Field on the page** (by its label) | the same choices as a source, plus is / is not one of its list options; for a dropdown, the text it shows | *Phone* is empty; *Doctor* equals "Smith, John"; *Relation* is one of its list options |
| **Text on the page** | is shown / is not shown | "Status: ✗" is shown |
| **Page address** | contains / does not contain | the address contains `/intake` |
| **Element on the page** (CSS selector) | is shown / is not shown | `#alerts .x-mask` is shown |
| **Shared rule** | is true / is not true | *Caller is not the patient* is true |

- **Editing a rule:** in Options, click a row's **Only when** button. It shows the rule in words, with brackets around inner groups, e.g. "(Are you the patient? = No or "Interpreter Needed" is ticked) and callNumber has text". An editor opens under the row:
  - choose the top group's kind at the top;
  - **+ Add a condition…** adds a condition, or a group under **A group (brackets)**;
  - every group has its own kind and its own **+ Add to this group…**;
  - ↑ ↓ move a condition or group, ✕ removes it, and conditions are numbered by place (2.1 = the first item of group 2);
  - **Reads:** shows the rule in words while you edit;
  - **Save rule** saves it. Removing every condition makes the row always apply. An empty group is left out.
- **Shared rules:** **Options → Shared rules** holds rules with a name, such as *Caller is not the patient*. Use one anywhere with the condition **Shared rule**. Change it there and every row that uses it follows. In any rule editor, **Save as a shared rule…** turns that rule into a shared one and makes the row use it. Renaming a shared rule updates the places that use it, and a removed (or missing) one counts as false.
- **Rules on sources:** in **Options → Sources**, a source's **Only when** is checked on the source page. Its value is captured only while the rule is true. Under the button you choose what is stored while the rule is false (and the source is on the page): **keep last value** (the default), **clear it**, or **set to…** a text of your own, e.g. `n/a`. A source condition there means the value on that page.
- **Several rules per field.** **+ Rule** adds another row for the same field and opens its rule editor. The first row whose rule is true is used, and a row without a rule is the field's default.
- **Naming a radio group.** Name it by the **question** shown just before it, or, if it has no question, choose **Group with option** and write one of its options (e.g. *Not Patient Related*).
- **Elements not on the page:** a radio group, checkbox or field that isn't on the page makes its condition false. Sources and text are compared ignoring case.
- **In the picker,** the **Only when** part sets a radio condition: click **Pick option**, then click an option on the page. Other kinds of condition, and several conditions, are set with **Save + more settings…** or in Options.
- **When things change** (with auto-fill on), every field whose rule changed is filled again, and a field no rule applies to any more is cleared, but only if it still holds what FieldBridge put there. Anything you typed yourself is kept. Rules are checked again after clicks and typing on the page, and at every auto-fill interval (which also catches newly captured values).
- **Telling which option is selected:** a real checked radio, `aria-checked="true"`, or a class ending in "checked" on the option. The target app's Ext JS uses `x-form-cb-checked`.

### Click when it appears

**Options → Click when it appears** lists things FieldBridge clicks for you while auto-fill is on.

- **Buttons, texts and selectors** are clicked once while they're shown, and again every time they're hidden and shown again. That covers an app reusing the same window, including when it "hides" a window by moving it off-screen.
- **Checkboxes and radio options** are handled once per element, so your own tick or choice stands.
- **If several elements match** (e.g. an old window is still in the page), the first one not handled yet is used.
- **Hidden elements are ignored**: not displayed, made invisible, or moved off-screen. This also applies to labels and fields when filling.
- **Timing:** hidden and re-shown elements are noticed at the auto-fill interval (Options → Server, default 2 seconds). A window closed and reopened faster than that may not be clicked again.

| Kind | Found by | What it does | Example |
|---|---|---|---|
| **Button** | the start of its text | clicks it | "Check Account Alerts" |
| **Checkbox** | its label | ticks (or unticks) it, only if it isn't already | "None of the above" |
| **Radio option** | question (or "group with option") + option | selects it, only if nothing in the group is selected | "Are you the patient?" → "Yes" |
| **Text** | any element showing exactly that text | clicks it | a tab "Insurance" |
| **Selector** | a CSS selector | clicks it | last resort |

**Adding one from the page:** in the popup, click **Pick click**, then click the element. The page doesn't react to that click.
- **The panel works out the kind:** a checkbox gets its label, a radio option gets its question and option, a button gets the stable start of its text ("Check Account Alerts" from "Check Account Alerts … Status: ✗", with ✗ offered for **Only if its text contains**), and anything else gets its exact text.
- **It checks your entry:** green means what you entered finds the element you clicked; orange means it finds a different one.
- **Before saving** you can change anything, and add an **Only when** rule with **Pick option**.
- **Saving the same thing again** updates its row instead of adding a second one.

- **Only if its text contains** clicks only while the element's text has that in it. For example, click "Check Account Alerts" only while it shows ✗: after the alerts are checked the status changes, so a page reload doesn't open the window again.
- **Only when** limits a row to while a radio option is selected, like the rules for targets.
- **The old Pre-select rows** move into this list automatically, as Radio option rows.
- **Nothing that saves or submits** (like "Click HERE when finished") is in the list unless you add it.

### Formats

**Options → Formats** holds named lists of steps, e.g. a format *name* = Trim + Title Case.

- **Using one:** in a field's Transform, add the step **Use a format** and pick it. Every field using that format follows when you change it.
- **Renaming** a format updates every place that uses it.
- **Removing** one warns you if it's still in use.

### Guide inside the file

The top of `mapping.json` holds a `_guide` that explains every section with examples. It's rewritten on each save, so it always matches the current version.

In the panel, green means the label (or selector) finds the element you clicked. Orange means it finds a different one, and the box shows which.

### Shortcuts

**Options → Shortcuts** gives keys to everything the popup does: **Fill now**, **turn auto-fill on / off**, **turn capturing on / off**, **Pick source**, **Pick target**, **Pick click**, and **open the settings in a new tab**.

- **Page shortcut** (set right there): click an action's box and press the keys, e.g. Ctrl+Shift+F.
  - It needs Ctrl, Alt or a function key (F1–F12), so it never gets in the way of typing. Esc cancels, and ✕ removes it.
  - Keys already used by another action move to the new one, and the message says so.
  - It works on every page FieldBridge runs on, inside iframes too, and the page itself doesn't see the key press.
  - A short note on the page says what happened, e.g. "Fill now: filled 3." or "Auto-fill is on in this browser."
- **Chrome shortcut**: Chrome's own, set on Chrome's shortcut page (**Change Chrome shortcuts…** opens it). These also work when the address bar has the focus or FieldBridge can't run on the page, and one can open the popup itself. Chrome doesn't let an extension set them, so the table only shows them.

Use one kind or the other for an action, not the same keys for both. The popup's buttons show their page shortcut when you hover over them.

### Crash recovery

On the target app's pages FieldBridge keeps a **record** of what is in the form, so that after a crash it can be put back:

- **What is kept:** every field with something in it, by its label (a second field with the same label as "(2)"), the chosen entry of each menu, each radio group's choice, each checkbox (ticked or not), and the buttons clicked, in order, with the time. Fields FieldBridge filled count too. Passwords are never kept.
- **When:** a moment (1.5 s) after each change. Each case is its own record: when the names below change (another MRN), a new record starts. A record keeps the time it was started.
- **Named by** the date and time plus the values you list in Options → **Crash recovery → Name records by** (Agent and MRN to start with; **Add a field** for more). Each is a captured value with that name, or else a field on the page with that label.
- **Restore:** open the case again, open the popup and click **Restore here** on its record. The fields are filled back in the same way targets are (menus pick their entry); the popup then says how many were restored and which weren't found. **Buttons are not clicked again**: they are listed, in order, for you to redo by hand (clicking Save by itself could do harm). After a restore the page carries on in that same record.
- **How long:** a record is deleted by itself when it hasn't changed for **72 hours** (Options → **Delete a record after**), or now with **Forget** / **Forget all records** in the popup. Records survive a crash, a restart of the server and of Windows; the captured values (`data.bin`) do not.
- **Where:** pages that have targets. To record other pages, list them under **Record on pages** (same patterns as a target's Page). Turn it off with **Record the form on the target app's pages**.

The popup's **Crash recovery** list shows every record (date, names, how many fields and clicks, when it will be deleted) and whether the current page is being recorded; **Fields and clicks** shows what a record holds.

### The popup

The popup shows the current page and updates by itself every few seconds while it is open (⟳ checks at once). The buttons and settings stay at the top; only the lists below them scroll, and the popup never gets wider than its set width (long text wraps).

**Conditions** (at the top) chooses how much of every rule to show: **closed** (click a rule to open it), **open where something is false ✗**, or **open everywhere**. It is remembered. A rule you open or close yourself stays that way until you change this choice.

- **Sources on this page:** each source's value on the page, and whether it is captured, not on the page, empty, or held back by its rule. If the stored value is different, it shows that too.
- **Targets on this page:** the value each field would get and a short state: *will fill*, *no data yet*, *left empty* (no rule applies) or *not on page*. It also says which rule applies when a field has several, whether its dropdown list was read, and what is in the field now if that's different.
- **Stored values:** every source with what is stored for it now, on any page. **✎** lets you type a new value (Enter saves, Esc cancels); **✕** forgets it, so targets use their backup or show "no data yet".
- **Clicks:** only the rows for this page, each with what it would do now, what it finds, and when it last clicked.
- **Rules with ✓ and ✗:** click **Only when** under any row to see its rule as a tree. Every condition and group has ✓ (true now) or ✗ (false now), so you can see which part is stopping it. Shared rules open up to show their own conditions. For a field with several rules, all of them are listed and the one that applies is in bold.

## Files

`server\data\mapping.json`:

```json
{
  "sources": {
    "patientFirst": { "url": "source-app.example.com", "label": "Patient Name" },
    "patientLast":  { "url": "source-app.example.com", "label": "Last Name" },
    "callerName":   { "url": "source-app.example.com", "label": "Caller" },
    "dob":          { "url": "source-app.example.com", "label": "DOB" }
  },
  "targets": [
    { "url": "target-app.example.com", "label": "First and Last Name",
      "value": ["{patientFirst} {patientLast}", "{callerName}"], "transform": ["title"] },
    { "url": "target-app.example.com", "label": "Date of Birth", "value": "{dob}",
      "transform": [{ "date": { "from": "MM/DD/YYYY", "to": "DD.MM.YYYY" } }] },
    { "url": "target-app.example.com", "label": "Relationship", "value": "{relationship}",
      "when": { "question": "Are you the patient?", "selected": "No" } }
  ],
  "clicks": [
    { "url": "target-app.example.com", "question": "Are you the patient?", "option": "Yes" },
    { "url": "target-app.example.com", "button": "Check Account Alerts", "onlyIfText": "✗" },
    { "url": "target-app.example.com", "checkbox": "None of the above", "state": "ticked" }
  ],
  "formats": {
    "name": ["trim", "title"]
  }
}
```

| Key | Meaning |
|---|---|
| `url` | Page pattern. `app.example.com` = that host, any path; `localhost:3000/orders` = host + path prefix; `*` matches anything; a pattern with `://` is matched against the full URL; empty = every page. Inside an iframe, the iframe's own address counts. |
| `label` | Label text (see matching above). **Target:** the field the label belongs to (`<label for>`, then `aria-label` / placeholder / title, then the first field after the text). **Source:** the element right after the label text, e.g. `<span>Patient Name:</span><span>John</span>` or `<td>DOB</td><td>03/07/1985</td>`. |
| `occurrence` | Optional. `2` = the second visible match of the label. |
| `selector` | CSS selector, used only when there is no `label`. |
| `value` | (target) What goes into the field. `"{dob}"` = the captured value of source `dob`; this is what **Fill with** writes. `"{a} {b}"` combines sources, and other text is kept. A **list** sets fallbacks: the first entry whose sources all have data wins. `["{dob}", "{callerName}"]` is **Fill with** + **Backup**. In the example, the patient's name is used when captured, otherwise the caller's. Anything beyond Fill with + Backup (your own text, new lines, more fallbacks) is edited with **Combine / custom…**. `\n` in the JSON is a new line. |
| `transform` | (target) Transforms applied in order when filling. See below. |
| `allowEmpty` | (source) Empty text is normally skipped, so a loading state doesn't wipe the stored value. Set `true` to send it anyway. |
| `when` | (target or click) Optional rule: one condition, or `{ "all": [...] }` / `{ "any": [...] }`. Conditions: `{ "question" (or "group"), "selected" }`, `{ "checkbox", "ticked": true }`, `{ "source", "has": "text" \| "nothing" }`, `{ "source", "equals" \| "contains" }`, `{ "field", … same tests }`, `{ "pageText" }`; add `"not": true` to reverse a radio, equals, contains or page-text condition. See **Rules** above and the `_guide` in the file. |
| `clicks` | Things clicked once when they appear: `{ "button": "..." }`, `{ "checkbox": "...", "state": "ticked" }`, `{ "question": "...", "option": "..." }`, `{ "text": "..." }` or `{ "selector": "..." }`, each with `url` and optionally `onlyIfText`, `when` and `delay` (milliseconds to wait after it appears before clicking, e.g. `1500`; the Options table shows it in seconds). See **Click when it appears** above. |
| `formats` | Named step lists, used in a transform as `{ "format": "name" }`. |

Transforms:

| Transform | Does |
|---|---|
| `"trim"` `"upper"` `"lower"` `"title"` `"digits"` | Whitespace, case; `digits` keeps only digits. |
| `{ "extract": "#(\\d+)" }` | Regex; keeps group 1 (or the whole match). No match = unchanged. |
| `{ "replace": ["pattern", "replacement", "g"] }` | Regex replace. |
| `{ "split": [" ", 0] }` | Part by index: `0` first word, `-1` last word. |
| `{ "date": { "from": "MM/DD/YYYY", "to": "DD.MM.YYYY" } }` | Re-formats dates. Tokens: `YYYY YY MMMM MMM MM M DD D HH H mm ss`. No match = unchanged. |
| `{ "map": { "M": "Male", "F": "Female" } }` | Translates values (exact key, then the label-style loose match). |
| `{ "default": "x" }` `{ "prefix": "x" }` `{ "suffix": "x" }` | Value when empty; text added before / after a non-empty value. |
| `{ "between": ["Order #", " "] }` | **Text between**: what comes after the first text and before the second (case ignored). Either may be `""` (from the start / to the end). If the first text isn't there, the value is unchanged. `Order #1234 shipped` → `1234`. |
| `{ "format": "name" }` | Runs the named format's steps. |
| `{ "if": test, "then": [steps], "else": [steps] }` | **If… then… else**: runs `then` when the test is true, otherwise `else` (either may be left out). Tests, on the value as it is at that step: `{ "has": "text" }`, `{ "has": "nothing" }`, `{ "equals": "x" }`, `{ "contains": "x" }`, `{ "matches": "regex" }`, and the list test below. Any test can have `"not": true`; combine with `{ "all": [...] }` / `{ "any": [...] }` (JSON only). |
| `{ "list": "several", "of": [steps], "match": "word" }` (a test) | Counts the options in the **target field's dropdown list** that fit the value after the `of` steps (no `of` = the value itself). `"list"`: `several` (2+), `one`, `none`, `any` (1+). `"match"`: `word` (every word of it is a word of the option, in any order; the default), `start`, `contains`, `exact`. False when the field's list can't be read. |
| `{ "listOption": "word" }` | **Use the field's list option that fits**: replaces the value with the one option that fits it. If none or several fit, the value is unchanged. |
| `"list": ".x-boundlist-item"` (on the target) | Optional CSS selector for the list's items, when FieldBridge can't find the list by itself. |

#### Doctors who share a last name

The doctor field is a dropdown, so FieldBridge can check how many doctors in it have that last name:

```json
"transform": [
  { "if": { "list": "several", "of": [{ "extract": "^[^,]+" }] },
    "then": [{ "replace": ["^\\s*([^,]+?)\\s*,.*,\\s*([^,(]+?)\\s*\\(.*$", "$1 $2", ""] }, { "listOption": "word" }],
    "else": [{ "extract": "^[^,]+" }] }
]
```

- `Lane, MD, Alex (Primary)`: one Lane in the list → **Else** → `Lane`.
- `Smith, MD, John (Primary)`: several Smiths → **Then** → `Smith John` → the list option with both words, e.g. `Smith, John`.

How the list is read: a normal `<select>` directly. An Ext JS dropdown is opened once with its arrow, read, and closed again (you may see it flash once per case). The options are then kept for that field. Until the list is read, list tests are false, so **Else** runs. If a read gets no names (the list is still loading), it is tried again after 2 s, then 5 s, then every 15 s, and the field is filled again once it works. The console then shows `[FieldBridge] could not read the dropdown list of "<field>" (try N)`; if it keeps happening, set **Where its items are on the page** in the Transform editor.

In Options, open the field's **Transform**, add **If… then… else**, and set up the test and both branches. Under **The field's dropdown list**, type a few options to try it with the Test box.

A mapping in the first version's `fields` format is converted automatically when it's loaded.
`server\data\data.bin` holds the latest raw value of each source, encrypted (see the top). It is cleared when the server starts or stops. Decrypted, it reads:

```json
{
  "updatedAt": "2026-11-20T14:03:11.512+01:00",
  "fields": {
    "patientFirst": { "value": "john", "updatedAt": "2026-11-20T14:03:11.512+01:00", "source": "https://source-app.example.com/case/1" }
  }
}
```

## Server endpoints

| Method | Path | |
|---|---|---|
| GET | `/health` | `{"ok":true}` |
| GET | `/data` | The captured values. |
| POST | `/data` | `{"fields":{"name":"value"},"source":"url"}`. Merges them in; each field is overwritten. `"name": null` removes that one value. |
| DELETE | `/data` | Clears the captured values. |
| GET | `/mapping` | mapping.json |
| POST | `/mapping` | Replaces mapping.json (must be valid JSON). |
| GET | `/recovery` | The crash-recovery records, newest first (names, times and counts; no field values). Expired ones are deleted first. |
| GET | `/recovery/<id>` | One record, in full. |
| PUT | `/recovery/<id>` | Saves a record: `{"keepHours":72,"url":"…","title":"…","names":{…},"fields":[{"label","occurrence","kind","value"}],"clicks":[{"text","at"}]}`. |
| DELETE | `/recovery/<id>` | Deletes one record. `DELETE /recovery` deletes them all. |
| GET / POST / DELETE | `/diagnostics` | The report of what is slow: read it, add lines (`{"lines":["…"]}`), clear it. |

Every request must carry the header `X-FieldBridge: 1`; anything else gets 403. Only the extension sends it, and a web page can't send it to the server without the server's permission, which it never gives. So no website can read the data, even with the server running.

Start the server with `-LogReads` to also log every GET (auto-fill polls often, so these are hidden by default).

## Troubleshooting

**A click doesn't happen:** open the popup and look under **Clicks**. Each row says what it would do right now, and why:

| Message | Meaning |
|---|---|
| Ready: will click … | It's about to be clicked at the next check |
| Done: already clicked … | It was clicked; it's clicked again only after it's hidden or removed and shown again |
| Waiting: its rule isn't true | Its **Only when** rule doesn't hold yet; open **Only when** under it to see which part is ✗ |
| Waiting: its text doesn't contain "✗" | Its **Only if its text contains** guard |
| Waiting: nothing visible on this page matches | Nothing shown has that text or label |
| Not checked here: its Page pattern "…" doesn't match | The row's **Page** doesn't match this page or the frame the element is in |
| Auto-fill is off in this browser … | Tick **Auto-fill target fields** |

Each row also shows **Finds**: every element it matches right now, with its id and text, and which are already handled. **Last clicked** shows which element it clicked last, and when. Button rows match by the *start* of the text, so "Complete" also matches "Complete Task". If **Finds** shows a button you didn't mean, make the text longer.

**It works on one PC but not another:** each PC has its own server and mapping, and each browser has its own settings. On the PC where it doesn't work, check:
1. **The server** is running: the popup says "Server online".
2. **Auto-fill target fields** is ticked in *that* browser's popup. It's a per-browser setting and starts off.
3. **The extension** there is the current version: copy the newest `extension` folder over and reload it in `chrome://extensions` / `opera://extensions`.
4. **The mapping** there has the same rows: copy `server\data\mapping.json` from the working PC, while the server is stopped.
5. **The popup's Clicks section** shows why each row isn't clicking, e.g. a different page address.

- **"FieldBridge is not running on this page"**: reload the tab. Extensions can't run on `chrome://` / `opera://` pages or the extension stores.
- **"Server not reachable"**: the server window isn't running, or the port in Options doesn't match.
- **"Could not start on port 8765"**: another copy is already running, or something else uses the port. Use `-Port`.
- **A source or target isn't found**: check the label text in the popup and in Options. Labels must match exactly after removing case, spaces and punctuation, and only visible elements count.
- **A target is filled visually but the app ignores it**: tell me which kind of control it is (date picker, custom dropdown, etc.); those need specific handling.
- **Iframes**: the extension runs in every frame, so apps inside an iframe work. The picker highlights in whichever frame the mouse is over, and a field picked inside an iframe defaults its page pattern to the iframe's host, not the outer page's. The popup combines all frames.
- **After updating the extension files**, click the reload icon on the extension card in `chrome://extensions` / `opera://extensions`, then reload the app's tab.
