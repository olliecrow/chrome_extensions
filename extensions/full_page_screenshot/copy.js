// Fallback copier: the background opens this page as the action popup when the
// web page itself cannot write to the clipboard. An open popup has focus, so it can.
const status = document.getElementById('status');
const noticeText = document.getElementById('notice');
const port = chrome.runtime.connect({ name: 'copy' });
let finished = false;

function report(result) {
  finished = true;
  try {
    port.postMessage(result);
  } catch {
    // The background already gave up on this copy.
  }
}

port.onMessage.addListener(async ({ base64, notice }) => {
  if (notice) {
    noticeText.textContent = notice;
    noticeText.hidden = false;
  }
  try {
    const blob = new Blob([Uint8Array.fromBase64(base64)], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    status.textContent = 'Screenshot copied to the clipboard.';
    report({ ok: true });
    setTimeout(() => window.close(), notice ? 2_500 : 1_200);
  } catch (error) {
    status.textContent = 'Could not copy. The screenshot will be downloaded instead.';
    report({ ok: false, error: String(error?.message ?? error) });
    setTimeout(() => window.close(), 2_500);
  }
});

// The background gave up (or this popup is left over from an older capture).
port.onDisconnect.addListener(() => finished || window.close());
