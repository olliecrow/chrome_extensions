import { loadSettings, saveSetting } from './lib/settings.js';

const form = document.getElementById('settings');
const saved = document.getElementById('saved');

async function showSettings() {
  const settings = await loadSettings();
  for (const name of ['defaultAction', 'resolution']) {
    form.querySelector(`input[name="${name}"][value="${settings[name]}"]`).checked = true;
  }
  form.elements.showToast.checked = settings.showToast;
}

async function showShortcuts() {
  const list = document.getElementById('shortcuts');
  const commands = await chrome.commands.getAll();
  list.replaceChildren(
    ...commands.map((command) => {
      const item = document.createElement('li');
      const keys = document.createElement('kbd');
      keys.textContent = command.shortcut || 'Not set';
      item.append(`${command.description || 'Run the default action'} — `, keys);
      return item;
    })
  );
}

// Clears the status first, so screen readers announce a repeated "Saved." again.
function showStatus(text) {
  saved.textContent = '';
  requestAnimationFrame(() => {
    saved.textContent = text;
  });
}

form.addEventListener('change', async (event) => {
  const input = event.target;
  try {
    await saveSetting(input.name, input.type === 'checkbox' ? input.checked : input.value);
    showStatus('Saved.');
  } catch (error) {
    showStatus(`Not saved: ${error.message}`);
  }
});

document
  .getElementById('change-shortcuts')
  .addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

// Shortcuts change on chrome://extensions/shortcuts; settings can change in another window.
window.addEventListener('focus', () => showShortcuts());
document.addEventListener('visibilitychange', () => document.hidden || showShortcuts());
chrome.storage.onChanged.addListener((changes, area) => area === 'sync' && showSettings());

await Promise.all([showSettings(), showShortcuts()]);
