// Checks every extensions/<name> that has a manifest.json: static manifest
// checks, then a clean load in Chromium.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { EXTENSIONS_DIR, launchExtension } from './ext-harness.mjs';

const extensionNames = fs
  .readdirSync(EXTENSIONS_DIR, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && fs.existsSync(path.join(EXTENSIONS_DIR, entry.name, 'manifest.json'))
  )
  .map((entry) => entry.name)
  .sort();

const iconFiles = (icons) => (typeof icons === 'string' ? [icons] : Object.values(icons ?? {}));

function referencedFiles(manifest) {
  return [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...iconFiles(manifest.icons),
    ...iconFiles(manifest.action?.default_icon),
    ...(manifest.content_scripts ?? []).flatMap((script) => [
      ...(script.js ?? []),
      ...(script.css ?? []),
    ]),
  ].filter(Boolean);
}

test('discovers at least one extension', () => {
  expect(extensionNames.length).toBeGreaterThan(0);
});

for (const name of extensionNames) {
  const dir = path.join(EXTENSIONS_DIR, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

  test.describe(name, () => {
    test('manifest is MV3 and every referenced file exists', () => {
      expect(manifest.manifest_version).toBe(3);
      const missing = referencedFiles(manifest).filter(
        (file) => !fs.existsSync(path.join(dir, file))
      );
      expect(missing, 'files named in manifest.json but missing on disk').toEqual([]);
    });

    test('loads in Chromium without errors', async () => {
      const ext = await launchExtension(name);
      try {
        expect(ext.id).toMatch(/^[a-p]{32}$/);
        if (manifest.background?.service_worker) {
          expect(ext.sw).toBeTruthy();
        }
        if (manifest.action?.default_popup) {
          const popup = await ext.openPopup();
          await expect(popup.locator('body')).toBeVisible();
          await popup.screenshot({ path: test.info().outputPath('popup.png') });
        }
        ext.assertClean();
      } finally {
        await ext.close();
      }
    });
  });
}
