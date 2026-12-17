import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HYGIENE_BIN = path.join(TOOLS_DIR, 'hygiene.mjs');

function runHygiene(args, { cwd, input } = {}) {
  return spawnSync(process.execPath, [HYGIENE_BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
  });
}

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', ['tester', 'example.com'].join('@'));
  git('config', 'commit.gpgsign', 'false');
  return { dir, git };
}

test('personal-path rule catches machine paths and allows placeholders and web URLs', () => {
  const flagged = [
    ['', 'Users', 'alice', 'work'].join('/'),
    ['', 'home', 'alice', 'repo'].join('/'),
    ['', 'Users', '李明', 'docs'].join('/'),
    ['', 'home', 'useré', 'repo'].join('/'),
    ['C:', 'Users', 'Мария', 'Desktop'].join('\\'),
    ['', 'mnt', 'c', 'Users', '山田'].join('/'),
    ['', 'home', 'user\u0301'].join('/'),
    ['', 'root', '.ssh', 'config'].join('/'),
    ['C:', 'Users', 'alice', 'Desktop'].join('\\'),
    ['C:', 'Users', 'alice', 'Desktop'].join('/'),
    ['', 'mnt', 'c', 'Users', 'alice'].join('/'),
    ['', 'var', 'folders', 'ab', 'cd'].join('/'),
    ['', 'private', 'var', 'tmp'].join('/'),
  ];
  for (const sample of flagged) {
    const res = runHygiene(['--text', '-'], { input: `path=${sample}\n` });
    assert.equal(res.status, 1, `expected violation for ${sample}`);
    assert.match(res.stdout, /^stdin:1 personal-path\r?\n$/);
  }

  const allowed = [
    ['', 'Users', 'user', 'project'].join('/'),
    ['', 'Users', 'USER', 'project'].join('/'),
    ['', 'mnt', 'c', 'Users', 'username', '資料'].join('/'),
    ['C:', 'Users', 'user', '資料'].join('\\'),
    `"${['', 'home', 'YOU'].join('/')}"`,
    ['', 'home', 'username', 'project'].join('/'),
    ['C:', 'Users', 'YOU', 'project'].join('\\'),
    `https://example.com/${['home', 'docs'].join('/')}`,
    `https://example.com/${['Users', 'guide'].join('/')}`,
  ];
  const res = runHygiene(['--text', '-'], { input: `${allowed.join('\n')}\n` });
  assert.equal(res.status, 0, res.stdout);
});

test('private-network rule catches private IPs and domains, allows localhost and pragma', () => {
  const flagged = [
    ['box', 'tail1234', 'ts', 'net'].join('.'),
    ['100', '64', '0', '1'].join('.'),
    ['100', '127', '255', '254'].join('.'),
    ['10', '0', '0', '5'].join('.'),
    ['172', '16', '0', '1'].join('.'),
    ['172', '31', '255', '1'].join('.'),
    ['192', '168', '1', '10'].join('.'),
    ['nas', 'local'].join('.'),
    ['printer', 'lan'].join('.'),
    ['api', 'internal'].join('.'),
    ['router', 'home', 'arpa'].join('.'),
  ];
  for (const sample of flagged) {
    const res = runHygiene(['--text', '-'], { input: `target=${sample}\n` });
    assert.equal(res.status, 1, `expected violation for ${sample}`);
    assert.match(res.stdout, /^stdin:1 private-network\r?\n$/);
  }

  const pragmaLine = `assert.equal(isValidUrl('http://${['192', '168', '1', '10'].join('.')}'), true); // ${['hygiene', 'allow'].join('-')}: private-network`;
  const allowed = [
    'http://localhost:3000',
    ['http://127', '0', '0', '1:8080'].join('.'),
    ['100', '63', '0', '1'].join('.'),
    ['100', '128', '0', '1'].join('.'),
    ['172', '15', '0', '1'].join('.'),
    ['172', '32', '0', '1'].join('.'),
    'chrome.storage.local.get("k")',
    'node.localName',
    pragmaLine,
  ];
  const res = runHygiene(['--text', '-'], { input: `${allowed.join('\n')}\n` });
  assert.equal(res.status, 0, res.stdout);
});

test('secret rule catches all credential shapes and never prints the matched value', () => {
  const secrets = [
    `${'gh'}${'p_'}${'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY3zA5'}`,
    `${'gh'}${'o_'}${'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY3zA5'}`,
    `${'gh'}${'s_'}${'aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY3zA5'}`,
    `${'github_'}${'pat_'}${'11ABCDEFG_0123456789abcdefghij'}`,
    `${'AK'}${'IA'}${'IOSFODNN7EXAMPLE'}`,
    `${'sk-'}${'ant-'}${'api03-abcdefghijklmnopqrstuvwxyz0123'}`,
    `${'sk-'}${'proj-'}${'abcdefghijklmnopqrstuvwxyz012345'}`,
    `${'xox'}${'b-'}${'1234567890-1234567890-abcdefgh'}`,
    `${'AI'}${'za'}${'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'}`,
    `${'sk_'}${'live_'}${'0123456789abcdefghijklmno'}`,
    `${'eyJ'}${'hbGciOiJIUzI1NiJ9'}.${'eyJ'}${'zdWIiOiIxMjM0NTY3ODkwIn0'}.${'SflKxwRJSMeKKF2QT4fwpMeJf36POk6y'}`,
    `${'-----'}BEGIN RSA ${'PRIVATE KEY'}${'-----'}`,
    `const ${'api'}_${'key'} = '${'9f8e7d6c5b4a3210fedcba987654'}';`,
    `${'PASS'}${'WORD'}=${'MySuperSecretValue987654'}`,
  ];
  for (const sample of secrets) {
    const res = runHygiene(['--text', '-'], { input: `${sample}\n` });
    assert.equal(res.status, 1, 'expected secret violation');
    assert.match(res.stdout, /^stdin:1 secret\r?\n$/);
    assert.ok(!res.stdout.includes(sample), 'output must never echo matched secret');
  }
});

test('email rule flags real emails and allows noreply and example domains', () => {
  const bad = ['alice', 'company.io'].join('@');
  const badRes = runHygiene(['--text', '-'], { input: `contact: ${bad}\n` });
  assert.equal(badRes.status, 1);
  assert.match(badRes.stdout, /^stdin:1 email\r?\n$/);

  const ok = [
    ['12345+alice', 'users.noreply.github.com'].join('@'),
    ['noreply', 'github.com'].join('@'),
    ['person', 'example.com'].join('@'),
    ['person', 'example.org'].join('@'),
    'icon@2x.png',
  ];
  const okRes = runHygiene(['--text', '-'], { input: `${ok.join('\n')}\n` });
  assert.equal(okRes.status, 0, okRes.stdout);
});

test('--tree, --staged, forbidden files, size limit, and denylist', (t) => {
  const { dir, git } = makeTempRepo(t);
  const denyToken = ['custom', 'secret', 'machine', 'tag'].join('-');
  fs.writeFileSync(
    path.join(dir, '.git', 'info', 'hygiene-denylist'),
    `# comment\nabc\n${denyToken}\n`
  );

  fs.writeFileSync(path.join(dir, '.env.example'), 'FOO=bar\n');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'clean content\n');
  let res = runHygiene(['--tree'], { cwd: dir });
  assert.equal(res.status, 0, res.stdout);

  // Test forbidden file names and oversize file in --tree
  fs.writeFileSync(path.join(dir, '.env'), 'A=1\n');
  fs.writeFileSync(path.join(dir, 'cert.pem'), 'x\n');
  fs.writeFileSync(path.join(dir, 'id_ed25519'), 'x\n');
  fs.writeFileSync(path.join(dir, 'cookies-prod.json'), '{}\n');
  fs.writeFileSync(path.join(dir, 'my-storage-state.json'), '{}\n');
  fs.writeFileSync(path.join(dir, 'Local State'), '{}\n');
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), '{}\n');
  fs.writeFileSync(path.join(dir, 'big.txt'), 'a'.repeat(1024 * 1024 + 10));
  fs.writeFileSync(path.join(dir, 'ident.txt'), `host=${denyToken}\n`);

  res = runHygiene(['--tree'], { cwd: dir });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\.env:0 forbidden-file/);
  assert.match(res.stdout, /cert\.pem:0 forbidden-file/);
  assert.match(res.stdout, /id_ed25519:0 forbidden-file/);
  assert.match(res.stdout, /cookies-prod\.json:0 forbidden-file/);
  assert.match(res.stdout, /my-storage-state\.json:0 forbidden-file/);
  assert.match(res.stdout, /Local State:0 forbidden-file/);
  assert.match(res.stdout, /Default\/Preferences:0 forbidden-file/);
  assert.match(res.stdout, /big\.txt:0 file-too-large/);
  assert.match(res.stdout, /ident\.txt:1 local-identity/);

  // Test --staged only scans staged files
  git('add', 'ok.txt');
  res = runHygiene(['--staged'], { cwd: dir });
  assert.equal(res.status, 0, res.stdout);

  git('add', 'ident.txt');
  res = runHygiene(['--staged'], { cwd: dir });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /ident\.txt:1 local-identity/);
});

test('--range scans added lines, added filenames, commit messages, and author emails', (t) => {
  const { dir, git } = makeTempRepo(t);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  git('add', 'README.md');
  git('commit', '-m', 'Initial clean commit');
  const baseSha = git('rev-parse', 'HEAD').trim();

  assert.equal(runHygiene(['--range', `${baseSha}..${baseSha}`], { cwd: dir }).status, 0);

  // Commit with bad file, bad added line, bad commit message, and bad author email
  fs.writeFileSync(path.join(dir, 'archive.zip'), 'PK');
  fs.writeFileSync(
    path.join(dir, 'note.txt'),
    `url=http://${['10', '20', '30', '40'].join('.')}\n`
  );
  git('add', 'archive.zip', 'note.txt');
  const badEmail = ['dev', 'privatecorp.org'].join('@');
  const badPath = ['', 'Users', 'bob', 'code'].join('/');
  execFileSync('git', ['commit', '-m', `Add note from ${badPath}`], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: badEmail,
      GIT_COMMITTER_EMAIL: ['bot', 'users.noreply.github.com'].join('@'),
    },
  });
  const headSha = git('rev-parse', 'HEAD').trim();

  const res = runHygiene(['--range', `${baseSha}..${headSha}`], { cwd: dir });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /archive\.zip:0 forbidden-file/);
  assert.match(res.stdout, /note\.txt:1 private-network/);
  assert.match(res.stdout, /commit\/[0-9a-f]+:1 email/);
  assert.match(res.stdout, /commit\/[0-9a-f]+:3 personal-path/);
});

test('--text <file> and invalid usage return expected exit codes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-text-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prFile = path.join(dir, 'pr.txt');
  fs.writeFileSync(prFile, `PR title\n\nSee ${['', 'home', 'alice', 'notes'].join('/')}\n`);

  const res = runHygiene(['--text', prFile]);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /:3 personal-path/);

  const badArg = runHygiene(['--unknown']);
  assert.equal(badArg.status, 2);

  const badRange = runHygiene(['--range', 'nonexistent-ref-xyz'], { cwd: TOOLS_DIR });
  assert.equal(badRange.status, 2);
});
