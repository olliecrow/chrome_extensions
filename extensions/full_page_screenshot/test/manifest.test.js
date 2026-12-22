import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
// Every script that ships in the extension.
const SHIPPED_SCRIPTS = [
  'background.js',
  'copy.js',
  'options.js',
  ...fs.readdirSync(path.join(ROOT, 'lib')).map((file) => `lib/${file}`),
];

test('declares MV3, the name, and Chrome 140 or newer', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Full Page Screenshot to Clipboard');
  assert.equal(manifest.minimum_chrome_version, '140');
  assert.deepEqual(manifest.background, { service_worker: 'background.js', type: 'module' });
});

test('requests exactly the needed permissions and no host access', () => {
  assert.deepEqual([...manifest.permissions].sort(), [
    'activeTab',
    'alarms',
    'contextMenus',
    'debugger',
    'downloads',
    'scripting',
    'storage',
  ]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.externally_connectable, undefined);
});

test('declares the options page and the three commands', () => {
  assert.deepEqual(manifest.options_ui, { page: 'options.html', open_in_tab: false });
  assert.deepEqual(Object.keys(manifest.commands).sort(), [
    '_execute_action',
    'copy-visible',
    'download-full',
  ]);
  assert.equal(manifest.commands._execute_action.suggested_key.default, 'Alt+Shift+S');
  assert.equal(manifest.action.default_popup, undefined, 'a default popup would replace clicks');
});

test('declares 16, 32, 48, and 128 px icons for the extension and the action', () => {
  for (const icons of [manifest.icons, manifest.action.default_icon]) {
    for (const size of ['16', '32', '48', '128']) {
      assert.equal(icons[size], `icons/icon${size}.png`);
      assert.ok(fs.existsSync(path.join(ROOT, icons[size])));
    }
  }
});

test('sends only the two allowed DevTools protocol methods, through one guarded helper', () => {
  const background = read('background.js');
  const allowList = /const ALLOWED_CDP_METHODS = Object\.freeze\(\[([^\]]*)\]\)/.exec(background);
  assert.ok(allowList, 'ALLOWED_CDP_METHODS is declared');
  assert.deepEqual(
    [...allowList[1].matchAll(/'([^']+)'/g)].map((match) => match[1]),
    ['Page.getLayoutMetrics', 'Page.captureScreenshot']
  );
  assert.equal(background.match(/chrome\.debugger\.sendCommand/g)?.length, 1);
  assert.match(background, /if \(!ALLOWED_CDP_METHODS\.includes\(method\)\)/);
  const used = new Set(
    [...background.matchAll(/\bcdp\(\s*target,\s*'([^']+)'/g)].map((match) => match[1])
  );
  assert.deepEqual([...used].sort(), ['Page.captureScreenshot', 'Page.getLayoutMetrics']);
});

test('ships no network calls, eval, or Runtime protocol methods', () => {
  for (const file of SHIPPED_SCRIPTS) {
    const source = read(file);
    for (const banned of [
      /\bfetch\s*\(/,
      /XMLHttpRequest/,
      /WebSocket/,
      /EventSource/,
      /sendBeacon/,
      /\beval\s*\(/,
      /new Function\b/,
      /\bRuntime\.\w+/,
      /importScripts/,
      /https?:\/\//,
    ]) {
      assert.doesNotMatch(source, banned, `${file} must not use ${banned}`);
    }
  }
});

test('copy.js and the message handler check who is asking', () => {
  const background = read('background.js');
  assert.match(background, /sender\.id === chrome\.runtime\.id/);
  assert.match(
    background,
    /`\$\{url\.origin\}\$\{url\.pathname\}` === chrome\.runtime\.getURL\(COPY_PAGE\)/
  );
  assert.match(background, /searchParams\.get\('job'\) !== job\.token/);
  assert.match(background, /!sender\.tab/);
  assert.match(background, /if \(!job \|\| !isCopyPage\(port\.sender\)\)/);
  assert.doesNotMatch(background, /onMessageExternal|onConnectExternal/);
});

test('every page loads its scripts from the package, never inline', () => {
  for (const page of ['copy.html', 'options.html']) {
    const html = read(page);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0, page);
    for (const [, attributes, body] of scripts) {
      assert.equal(body.trim(), '', `${page} has an inline script`);
      const src = /src="([^"]+)"/.exec(attributes)?.[1];
      assert.ok(src && fs.existsSync(path.join(ROOT, src)), `${page} loads ${src}`);
    }
  }
});
