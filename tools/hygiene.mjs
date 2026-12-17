#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 1024 * 1024;
const ZERO_OID = /^0{40,64}$/;
const PATH_PLACEHOLDERS = new Set(['user', 'USER', 'username', 'YOU']);
const ALLOWED_EMAIL_DOMAINS = new Set(['users.noreply.github.com', 'example.com', 'example.org']);
const ASSET_EMAIL_TLDS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico']);
const BINARY_ASSET_RE = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|avif)$/i;
const FORBIDDEN_DIRS = new Set(['node_modules', 'test-results', 'playwright-report', 'Default']);
const GENERIC_IDS = new Set([
  'root',
  'user',
  'users',
  'runner',
  'github',
  'admin',
  'localhost',
  'ubuntu',
  'debian',
  'linux',
  'node',
  'vscode',
  'codespace',
  'container',
  'builder',
  'default',
  'guest',
  'test',
  'actions',
]);

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const PRIVATE_IP_RE = new RegExp(
  `(?<![0-9.])(?:10\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])|192\\.168|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7]))\\.${OCTET}\\.${OCTET}(?![0-9.])`
);
const PRIVATE_HOST_RE =
  /(?<![./\w-])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:ts\.net|home\.arpa|local|lan|internal))\b(?!\.[A-Za-z_])/gi;
const STORAGE_LOCAL_RE = /^(?:(?:chrome|browser)\.)?storage\.local$/i;
const HOME_PATH_RES = [
  /(?:^|[^\p{L}\p{N}._-])\/(?:Users|home)\/([^/\\\s"'`<>()[\]{},;:]+)/gu,
  /\b[A-Za-z]:[/\\]+Users[/\\]+([^/\\\s"'`<>()[\]{},;:]+)/giu,
  /(?:^|[^\p{L}\p{N}._-])\/mnt\/[a-z]\/Users\/([^/\\\s"'`<>()[\]{},;:]*)/giu,
];
const SYS_PATH_RE = /(?:^|[^A-Za-z0-9._-])\/(?:root|var\/folders|private\/var)\//;
const EMAIL_RE = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const ALLOW_PRAGMA_RE = /hygiene-allow:\s*([a-z0-9_,\s-]+)/i;

const SECRET_RES = [
  /\b(?:gh[pos]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bsk_live_[0-9A-Za-z]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  new RegExp(`${'-----'}BEGIN [A-Z0-9 ]*PRIVATE KEY${'-----'}`),
];
const GENERIC_SECRET_RES = [
  [
    /\b[a-z0-9_-]*(?:api[_-]?key|token|secret|password)\b\s*[:=]\s*(['"`])([A-Za-z0-9_+/=.:-]{16,})\1/gi,
    2,
  ],
  [/\b[A-Z0-9_]*(?:API_?KEY|TOKEN|SECRET|PASSWORD)\s*=\s*([A-Za-z0-9_+/=-]{16,})(?=\s|$)/g, 1],
];
const SECRET_PLACEHOLDER_RE = /^(?:x+|0+|\*+|example|changeme|placeholder|your[_-]|dummy|fake)/i;

function git(args, { binary = false, allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      encoding: binary ? 'buffer' : 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) {
      return null;
    }
    throw new Error(`git ${args[0]} failed: ${err.stderr?.toString().trim() || err.message}`, {
      cause: err,
    });
  }
}

function isAllowedEmail(local, domain) {
  const dom = domain.toLowerCase();
  const tld = dom.slice(dom.lastIndexOf('.') + 1);
  return (
    ASSET_EMAIL_TLDS.has(tld) || ALLOWED_EMAIL_DOMAINS.has(dom) || /^no[-_.]?reply$/i.test(local)
  );
}

function loadLocalIdentityMatchers() {
  const terms = new Set();
  const add = (raw) => {
    const val = (raw || '').trim();
    if (val.length >= 4 && !GENERIC_IDS.has(val.toLowerCase())) {
      terms.add(val);
    }
  };
  try {
    add(os.userInfo().username);
  } catch {
    // Container UID may lack a passwd entry.
  }
  const host = os.hostname();
  add(host);
  if (host.includes('.')) {
    add(host.split('.')[0]);
  }
  const gitEmail = git(['config', '--get', 'user.email'], { allowFail: true })?.trim();
  if (gitEmail) {
    const [local, dom] = gitEmail.split('@');
    if (!dom || !isAllowedEmail(local, dom)) {
      add(gitEmail);
    }
  }
  const gitDir = git(['rev-parse', '--git-common-dir'], { allowFail: true })?.trim();
  const denyPath = gitDir ? path.join(gitDir, 'info', 'hygiene-denylist') : null;
  if (denyPath && fs.existsSync(denyPath)) {
    for (const line of fs.readFileSync(denyPath, 'utf8').split(/\r?\n/)) {
      if (line.trim() && !line.trim().startsWith('#')) {
        add(line);
      }
    }
  }
  return [...terms].map(
    (t) =>
      new RegExp(`(?<![A-Za-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i')
  );
}

function isForbiddenPath(relPath) {
  const parts = relPath.replace(/\\/g, '/').split('/');
  const base = parts[parts.length - 1];
  const lower = base.toLowerCase();
  return (
    parts.slice(0, -1).some((dir) => FORBIDDEN_DIRS.has(dir)) ||
    (/^\.env(?:\..+)?$/.test(lower) && lower !== '.env.example') ||
    /\.(?:pem|key|p12|pfx|crx|zip|har|sqlite)$/.test(lower) ||
    /^id_/.test(base) ||
    base === '.DS_Store' ||
    base === 'Local State' ||
    /storage-state.*\.json$/.test(lower) ||
    /^cookies.*\.json$/.test(lower)
  );
}

function scanLine(file, lineNo, line, identityRes, findings) {
  const pragma = ALLOW_PRAGMA_RE.exec(line);
  const allowed = pragma
    ? new Set(
        pragma[1]
          .toLowerCase()
          .split(/[\s,]+/)
          .filter(Boolean)
      )
    : null;
  const emit = (rule) => {
    if (!allowed?.has(rule)) {
      findings.push(`${file}:${lineNo} ${rule}`);
    }
  };
  const noWeb = line.replace(/https?:\/\/[^\s"'`<>)]+/gi, '');
  if (
    SYS_PATH_RE.test(noWeb) ||
    HOME_PATH_RES.some((re) =>
      [...noWeb.matchAll(re)].some((m) => !m[1] || !PATH_PLACEHOLDERS.has(m[1]))
    )
  ) {
    emit('personal-path');
  }
  if (
    PRIVATE_IP_RE.test(line) ||
    [...line.matchAll(PRIVATE_HOST_RE)].some((m) => !STORAGE_LOCAL_RE.test(m[1]))
  ) {
    emit('private-network');
  }
  if (
    SECRET_RES.some((re) => re.test(line)) ||
    GENERIC_SECRET_RES.some(([re, i]) =>
      [...line.matchAll(re)].some((m) => !SECRET_PLACEHOLDER_RE.test(m[i]))
    )
  ) {
    emit('secret');
  }
  if ([...line.matchAll(EMAIL_RE)].some((m) => !isAllowedEmail(m[1], m[2]))) {
    emit('email');
  }
  if (identityRes.some((re) => re.test(line))) {
    emit('local-identity');
  }
}

function scanText(label, text, identityRes, findings) {
  text.split(/\r?\n/).forEach((line, idx) => scanLine(label, idx + 1, line, identityRes, findings));
}

function scanFileEntry(relPath, getBuffer, size, identityRes, findings) {
  if (isForbiddenPath(relPath)) {
    findings.push(`${relPath}:0 forbidden-file`);
  } else if (size > MAX_BYTES) {
    findings.push(`${relPath}:0 file-too-large`);
  } else if (!BINARY_ASSET_RE.test(relPath)) {
    scanText(relPath, getBuffer().toString('utf8'), identityRes, findings);
  }
}

function scanRange(revspec, identityRes, findings) {
  const spec = revspec.replace(/^0{40,64}\.\./, '');
  if (ZERO_OID.test(spec)) {
    return;
  }
  for (const sha of git(['rev-list', '--no-abbrev', spec]).split(/\r?\n/).filter(Boolean)) {
    const short = sha.slice(0, 12);
    const meta = git(['show', '-s', '--format=%ae%n%ce%n%B', sha]).split(/\r?\n/);
    meta.forEach((line, idx) => scanLine(`commit/${short}`, idx + 1, line, identityRes, findings));
    const files = git([
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      '-z',
      '-m',
      '--first-parent',
      '--diff-filter=ACM',
      '--root',
      sha,
    ])
      .split('\0')
      .filter(Boolean);
    for (const relPath of files) {
      if (isForbiddenPath(relPath)) {
        findings.push(`${relPath}:0 forbidden-file`);
      } else if (
        Number(git(['cat-file', '-s', `${sha}:${relPath}`], { allowFail: true }) || 0) > MAX_BYTES
      ) {
        findings.push(`${relPath}:0 file-too-large`);
      }
    }
    let curFile = null;
    let curLine = 0;
    const patch = git([
      '-c',
      'core.quotepath=false',
      'show',
      '--format=',
      '--patch',
      '--diff-merges=first-parent',
      '--no-textconv',
      '--no-ext-diff',
      '--unified=0',
      sha,
    ]);
    for (const rawLine of patch.split(/\r?\n/)) {
      if (rawLine.startsWith('+++ b/')) {
        curFile = rawLine.slice(6);
      } else if (rawLine.startsWith('+++ /dev/null')) {
        curFile = null;
      } else if (rawLine.startsWith('@@ ')) {
        const m = /\+(\d+)/.exec(rawLine);
        curLine = m ? Number(m[1]) : 1;
      } else if (curFile && rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
        if (!BINARY_ASSET_RE.test(curFile)) {
          scanLine(curFile, curLine, rawLine.slice(1), identityRes, findings);
        }
        curLine += 1;
      }
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const mode = args[0] || '--tree';
  const findings = [];
  const identityRes = loadLocalIdentityMatchers();
  if (mode === '--tree' && args.length <= 1) {
    for (const relPath of git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
      .split('\0')
      .filter(Boolean)) {
      let stat;
      try {
        stat = fs.lstatSync(relPath);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        scanFileEntry(relPath, () => fs.readFileSync(relPath), stat.size, identityRes, findings);
      }
    }
  } else if (mode === '--staged' && args.length === 1) {
    for (const relPath of git(['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'])
      .split('\0')
      .filter(Boolean)) {
      const buf = git(['show', `:${relPath}`], { binary: true, allowFail: true });
      if (buf) {
        scanFileEntry(relPath, () => buf, buf.length, identityRes, findings);
      }
    }
  } else if (mode === '--range' && args.length === 2) {
    scanRange(args[1], identityRes, findings);
  } else if (mode === '--text' && args.length === 2) {
    const target = args[1];
    const text = target === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(target, 'utf8');
    scanText(target === '-' ? 'stdin' : target, text, identityRes, findings);
  } else {
    console.error('Usage: hygiene.mjs [--tree | --staged | --range <revspec> | --text <file|->]');
    process.exit(2);
  }
  findings.forEach((f) => console.log(f));
  process.exit(findings.length > 0 ? 1 : 0);
}

try {
  main();
} catch (err) {
  console.error(`hygiene error: ${err.message}`);
  process.exit(2);
}
