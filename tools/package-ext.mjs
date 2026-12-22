#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSIONS_DIR = path.join(ROOT_DIR, 'extensions');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const LICENSE_PATH = path.join(ROOT_DIR, 'LICENSE');

const EXCLUDED_DIRS = new Set(['test', 'tests', 'node_modules', '.git', 'dist']);
const EXCLUDED_FILES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'package.json',
  'package-lock.json',
  '.DS_Store',
  '.gitignore',
  '.reload-token',
]);

function isExcludedFile(name, relDir) {
  return (
    EXCLUDED_FILES.has(name) ||
    /\.(?:zip|crx)$/i.test(name) ||
    (relDir === 'icons' && /\.svg$/i.test(name))
  );
}

function collectFiles(baseDir, relDir = '') {
  const entries = fs.readdirSync(path.join(baseDir, relDir), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) {
        files.push(...collectFiles(baseDir, relPath));
      }
    } else if (entry.isFile()) {
      if (!isExcludedFile(entry.name, relDir)) {
        files.push({
          name: relPath,
          data: fs.readFileSync(path.join(baseDir, relPath)),
        });
      }
    }
  }
  return files;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = zlib.crc32(entry.data) >>> 0;
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < entry.data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function packageExtension(extName) {
  if (!/^[A-Za-z0-9._-]+$/.test(extName)) {
    throw new Error(`Invalid extension name: ${extName}`);
  }
  const extDir = path.join(EXTENSIONS_DIR, extName);
  const manifestPath = path.join(extDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in extensions/${extName}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const version = String(manifest.version || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(version)) {
    throw new Error(`Invalid manifest version in extensions/${extName}/manifest.json`);
  }
  if (!fs.existsSync(LICENSE_PATH)) {
    throw new Error('Root LICENSE file not found');
  }

  const files = collectFiles(extDir).filter((f) => f.name !== 'LICENSE');
  files.push({ name: 'LICENSE', data: fs.readFileSync(LICENSE_PATH) });
  files.sort((a, b) => a.name.localeCompare(b.name));

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const zipName = `${extName}-v${version}.zip`;
  const zipPath = path.join(DIST_DIR, zipName);
  fs.writeFileSync(zipPath, buildZip(files));
  console.log(`Packaged dist/${zipName} (${files.length} files)`);
}

function listExtensions() {
  if (!fs.existsSync(EXTENSIONS_DIR)) {
    return [];
  }
  return fs
    .readdirSync(EXTENSIONS_DIR, { withFileTypes: true })
    .filter(
      (d) => d.isDirectory() && fs.existsSync(path.join(EXTENSIONS_DIR, d.name, 'manifest.json'))
    )
    .map((d) => d.name)
    .sort();
}

function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== '--all');
  const targets = args.length > 0 ? args : listExtensions();
  if (targets.length === 0) {
    throw new Error('No extensions found under extensions/');
  }
  for (const name of targets) {
    packageExtension(name);
  }
}

try {
  main();
} catch (err) {
  console.error(`package-ext error: ${err.message}`);
  process.exit(1);
}
