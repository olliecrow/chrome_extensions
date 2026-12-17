// User settings, stored in chrome.storage.sync.
export const DEFAULT_SETTINGS = Object.freeze({
  defaultAction: 'copy', // What the toolbar button and its shortcut do.
  resolution: 'device', // 'device': every device pixel; 'css': 1x CSS pixels.
  showToast: true, // Show a short "Copied" message on the page.
});

export const CHOICES = Object.freeze({
  defaultAction: Object.freeze(['copy', 'download', 'both']),
  resolution: Object.freeze(['device', 'css']),
});

/** Keeps known keys with valid values; everything else takes its default. */
export function normalizeSettings(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    defaultAction: CHOICES.defaultAction.includes(value.defaultAction)
      ? value.defaultAction
      : DEFAULT_SETTINGS.defaultAction,
    resolution: CHOICES.resolution.includes(value.resolution)
      ? value.resolution
      : DEFAULT_SETTINGS.resolution,
    showToast: typeof value.showToast === 'boolean' ? value.showToast : DEFAULT_SETTINGS.showToast,
  };
}

export async function loadSettings(storage = globalThis.chrome.storage.sync) {
  return normalizeSettings(await storage.get(DEFAULT_SETTINGS));
}

/** Validates one change and saves it. Throws on an unknown key or value. */
export async function saveSetting(key, value, storage = globalThis.chrome.storage.sync) {
  const valid =
    key === 'showToast'
      ? typeof value === 'boolean'
      : Object.hasOwn(CHOICES, key) && CHOICES[key].includes(value);
  if (!valid) {
    throw new Error(`Invalid setting: ${key}=${JSON.stringify(value)}`);
  }
  await storage.set({ [key]: value });
}
