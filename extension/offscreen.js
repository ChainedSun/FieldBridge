// FieldBridge offscreen page: reads and writes the clipboard for the background worker (only an
// extension page can). Used to read a PDF preview's text that the page copied. Nothing leaves
// this computer.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'offscreenClipboard') return false;
  const box = document.getElementById('box');
  try {
    if (msg.op === 'read') {
      box.value = '';
      box.focus();
      document.execCommand('paste');
      const text = box.value;
      box.value = '';
      sendResponse({ ok: true, text });
    } else if (msg.op === 'write') {
      box.value = String(msg.text ?? '');
      box.select();
      document.execCommand('copy');
      box.value = '';
      sendResponse({ ok: true, text: '' });
    } else {
      sendResponse({ ok: false, error: 'Unknown clipboard step.' });
    }
  } catch (e) {
    sendResponse({ ok: false, error: String((e && e.message) || e) });
  }
  return false;
});
