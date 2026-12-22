import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const rootDir = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));

describe('extension manifest', () => {
  test('identifies the Markdown scraper and its toolbar icons', () => {
    assert.equal(manifest.name, 'Webpage to Markdown Scraper');
    assert.deepEqual(manifest.icons, {
      16: 'icons/icon16.png',
      32: 'icons/icon32.png',
      48: 'icons/icon48.png',
      128: 'icons/icon128.png',
    });
    assert.deepEqual(manifest.action.default_icon, manifest.icons);
  });

  test('declares only the permissions used by the extension', () => {
    assert.equal(manifest.minimum_chrome_version, '116');
    assert.equal(
      manifest.content_security_policy.extension_pages,
      "script-src 'self'; object-src 'none'; base-uri 'none'"
    );
    assert.deepEqual(manifest.permissions, ['activeTab', 'alarms', 'downloads', 'offscreen', 'scripting']);
    assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);
    assert.equal(manifest.host_permissions, undefined);
    assert.equal(Object.hasOwn(manifest, 'web_accessible_resources'), false);
  });

  test('references files included in the source tree', () => {
    assert.equal(fs.existsSync(path.join(rootDir, manifest.background.service_worker)), true);
    assert.equal(fs.existsSync(path.join(rootDir, manifest.action.default_popup)), true);
  });

  test('declares a valid Chrome extension version', () => {
    assert.match(manifest.version, /^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){0,3}$/);
    const parts = manifest.version.split('.').map(Number);
    assert.ok(parts.every((part) => part <= 65535));
    assert.ok(parts.some((part) => part > 0));
  });
});
