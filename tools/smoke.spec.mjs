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

async function checkIcons(page, dir, manifest) {
  const checked = new Set();
  for (const [field, icons] of [
    ['icons', manifest.icons],
    ['action.default_icon', manifest.action?.default_icon],
  ]) {
    for (const size of [16, 32, 48, 128]) {
      expect(icons?.[size], `${field}[${size}]`).toEqual(expect.any(String));
    }
    for (const [size, file] of Object.entries(icons)) {
      const label = `${size}x${size} ${file}`;
      if (checked.has(label)) {
        continue;
      }
      const png = fs.readFileSync(path.join(dir, file));
      expect(png.subarray(0, 8).toString('hex'), label).toBe('89504e470d0a1a0a');
      expect(png.subarray(-12).toString('hex'), label).toBe('0000000049454e44ae426082');
      const dimensions = await page.evaluate(async (data) => {
        const image = new globalThis.Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      }, png.toString('base64'));
      expect(dimensions, label).toEqual([Number(size), Number(size)]);
      checked.add(label);
    }
  }
}

function referencedFiles(manifest) {
  return [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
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
    test('manifest is MV3 and references existing scripts and popup files', () => {
      expect(manifest.manifest_version).toBe(3);
      const missing = referencedFiles(manifest).filter(
        (file) => !fs.existsSync(path.join(dir, file))
      );
      expect(missing, 'files named in manifest.json but missing on disk').toEqual([]);
    });

    test('loads in Chromium without errors and declares correctly sized PNG icons', async () => {
      const ext = await launchExtension(name);
      try {
        expect(ext.id).toMatch(/^[a-p]{32}$/);
        await checkIcons(ext.context.pages()[0], dir, manifest);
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
