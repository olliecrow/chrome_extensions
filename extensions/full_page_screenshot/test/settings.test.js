import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHOICES,
  DEFAULT_SETTINGS,
  loadSettings,
  normalizeSettings,
  saveSetting,
} from '../lib/settings.js';

function fakeStorage(stored = {}) {
  const storage = { stored: { ...stored } };
  storage.get = async (defaults) => ({ ...defaults, ...storage.stored });
  storage.set = async (values) => Object.assign(storage.stored, values);
  return storage;
}

test('defaults to copy, full device pixels, and the toast on', () => {
  assert.deepEqual(DEFAULT_SETTINGS, {
    defaultAction: 'copy',
    resolution: 'device',
    showToast: true,
  });
  assert.deepEqual(CHOICES.defaultAction, ['copy', 'download', 'both']);
  assert.deepEqual(CHOICES.resolution, ['device', 'css']);
});

test('loads defaults from empty storage', async () => {
  assert.deepEqual(await loadSettings(fakeStorage()), DEFAULT_SETTINGS);
});

test('loads stored values', async () => {
  const storage = fakeStorage({ defaultAction: 'both', resolution: 'css', showToast: false });
  assert.deepEqual(await loadSettings(storage), {
    defaultAction: 'both',
    resolution: 'css',
    showToast: false,
  });
});

test('replaces invalid stored values with defaults and drops unknown keys', () => {
  assert.deepEqual(
    normalizeSettings({ defaultAction: 'print', resolution: 3, showToast: 'yes', extra: 1 }),
    DEFAULT_SETTINGS
  );
  for (const raw of [null, undefined, 'copy', 42]) {
    assert.deepEqual(normalizeSettings(raw), DEFAULT_SETTINGS);
  }
});

test('saves valid changes', async () => {
  const storage = fakeStorage();
  await saveSetting('defaultAction', 'download', storage);
  await saveSetting('resolution', 'css', storage);
  await saveSetting('showToast', false, storage);
  assert.deepEqual(storage.stored, {
    defaultAction: 'download',
    resolution: 'css',
    showToast: false,
  });
});

test('rejects unknown keys and invalid values', async () => {
  const storage = fakeStorage();
  for (const [key, value] of [
    ['defaultAction', 'print'],
    ['resolution', 'retina'],
    ['showToast', 'true'],
    ['unknown', 'copy'],
    ['toString', 'copy'],
  ]) {
    await assert.rejects(saveSetting(key, value, storage), /Invalid setting/, key);
  }
  assert.deepEqual(storage.stored, {});
});
