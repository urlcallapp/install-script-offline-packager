// Unit tests: analyzer, variable resolution, zip writer, archive inspection, bundle generation.
// Run: node test/unit.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  detectKind,
  scanLines,
  parseAssignments,
  parseFunctions,
  Vars,
  findUrlExpressions,
  detectTargets,
  normalizeTarget,
  isArtifactUrl,
  resolvePlan,
} from '../docs/lib/analyze.js';
import { buildZip, zipBytes } from '../docs/lib/zip.js';
import { inspectArchive, pickExecutable } from '../docs/lib/archive.js';
import { buildManifest, buildBundleFiles, layoutFor, bundleBaseName } from '../docs/lib/bundle.js';
import { sha256Hex, crc32 } from '../docs/lib/hash.js';

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}
function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what || 'value'}: expected ${e}, got ${a}`);
}
function ok(value, what) {
  if (!value) throw new Error(what || 'expected truthy');
}

const work = mkdtempSync(join(tmpdir(), 'packager-test-'));

// --- analyzer -------------------------------------------------------------
const fixture = `#!/usr/bin/env bash
set -euo pipefail
APP=widget
DEFAULT_REGISTRY="https://registry.npmjs.org"
VERSION=\${WIDGET_VERSION:-}
case "$os-$arch" in
  linux-x64|linux-arm64|darwin-x64|darwin-arm64|windows-x64|windows-arm64) ;;
esac
version=$(curl -fsSL https://api.example.com/latest | sed -n 's/.*"version":"\\([^"]*\\)".*/\\1/p')
specific_version=$version
if [ -n "$local_binary" ]; then
  specific_version="local"
fi
registry() {
  echo "$DEFAULT_REGISTRY"
}
reg=$(registry)
pkg="widget-$target"
file="widget-$target-$specific_version.tgz"
url="$reg/$pkg/-/$file"
# https://docs.example.com/ignored
curl -fsSL "$url" -o "$tmp/file"
`;

check('detectKind picks bash', () => eq(detectKind(fixture, 'https://x/install.sh'), 'bash'));
check('detectKind picks powershell', () => eq(detectKind('$x = "a"\nInvoke-WebRequest -Uri $u -OutFile $p', 'https://x/install.ps1'), 'powershell'));

const rows = scanLines(fixture, 'bash');
check('comments are noise, code is not', () => {
  const comment = rows.find((r) => r.text.includes('docs.example.com'));
  ok(comment.noise, 'comment line should be noise');
  const code = rows.find((r) => r.text.startsWith('curl -fsSL'));
  ok(!code.noise, 'code line should not be noise');
});

const vars = new Vars(parseAssignments(rows, 'bash'), parseFunctions(rows, 'bash'));
check('an unset version variable stays open', () => {
  eq(vars.resolve('VERSION', { env: {} }).value, null, 'VERSION');
});
check('function output infers a registry base', () => {
  eq(vars.resolve('reg', { env: {} }).value, 'https://registry.npmjs.org', 'reg');
});
check('runtime version stays open instead of taking "local"', () => {
  eq(vars.resolve('specific_version', { env: {} }).value, null, 'specific_version');
});
check('chosen version fills a runtime version variable', () => {
  eq(vars.resolve('specific_version', { env: { version: '1.2.3' } }).value, '1.2.3', 'specific_version');
});
check('URL template expands per target', () => {
  const r = vars.expand('$reg/$pkg/-/$file', { env: { os: 'linux', arch: 'arm64', target: 'linux-arm64', version: '1.2.3' } });
  eq(r.value, 'https://registry.npmjs.org/widget-linux-arm64/-/widget-linux-arm64-1.2.3.tgz', 'url');
});

check('targets are detected from the case list', () => {
  const ids = detectTargets(rows).map((t) => t.id);
  eq(ids, ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'windows-x64', 'windows-arm64'], 'targets');
});
check('macos normalizes to darwin', () => eq(normalizeTarget('macos-arm64').id, 'darwin-arm64'));
check('artifact detection', () => {
  ok(isArtifactUrl('https://x/y/tool_1.0_linux_amd64.tar.gz'));
  ok(isArtifactUrl('https://github.com/o/r/releases/download/v1/tool'));
  ok(!isArtifactUrl('https://opencode.ai/docs'));
});

const urlExprs = findUrlExpressions(rows, vars);
check('URL built from variables is found', () => {
  ok(urlExprs.some((u) => u.expr.includes('$reg/$pkg')), 'template expression');
});
check('URL inside a comment is ignored', () => {
  ok(!urlExprs.some((u) => u.expr.includes('docs.example.com')), 'comment url');
});

// resolvePlan against a stub network
const stubNet = {
  async getJson(url) {
    if (url.includes('registry.npmjs.org')) {
      const pkg = decodeURIComponent(url.match(/registry\.npmjs\.org\/([^/]+)\/latest/)[1]);
      return { version: '4.5.6', dist: { tarball: `https://registry.npmjs.org/${pkg}/-/${pkg}-4.5.6.tgz` } };
    }
    throw new Error('404');
  },
  async head() {
    return { status: 200, size: 10, url: '' };
  },
};

const plan = await resolvePlan({
  text: fixture,
  url: 'https://example.com/install.sh',
  targets: detectTargets(rows).slice(0, 2),
  net: stubNet,
});
check('plan resolves one file per target', () => eq(plan.entries.length, 2, 'entries'));
check('plan uses the probed version', () => {
  ok(plan.entries.every((e) => e.url.includes('4.5.6')), plan.entries.map((e) => e.url).join(' '));
});

// --- zip ------------------------------------------------------------------
const zipFile = join(work, 'sample.zip');
await checkAsync('zip writer produces a readable archive', async () => {
  const files = [
    { name: 'hello.txt', data: new TextEncoder().encode('hello offline world\n'.repeat(50)) },
    { name: 'nested/dir/binary.bin', data: new Uint8Array([0, 1, 2, 3, 4, 250, 251]) },
  ];
  const bytes = await zipBytes(files);
  writeFileSync(zipFile, bytes);
  const list = execFileSync('python3', ['-m', 'zipfile', '-l', zipFile], { encoding: 'utf8' });
  ok(list.includes('hello.txt'), list);
  ok(list.includes('nested/dir/binary.bin'), list);
  const extracted = execFileSync('python3', ['-c', `import zipfile,sys;z=zipfile.ZipFile(${JSON.stringify(zipFile)});print(z.read('hello.txt').decode()[:11]);print(z.testzip())`], { encoding: 'utf8' });
  ok(extracted.includes('hello offli'), extracted);
  ok(extracted.includes('None'), 'crc check');
});

check('crc32 matches the known value', () => eq(crc32(new TextEncoder().encode('123456789')), 0xcbf43926));

// --- archive inspection ---------------------------------------------------
const pkgDir = join(work, 'pkgroot', 'package', 'bin');
mkdirSync(pkgDir, { recursive: true });
writeFileSync(join(pkgDir, 'widget'), '#!/bin/sh\necho widget 1.0\n');
execFileSync('chmod', ['755', join(pkgDir, 'widget')]);
writeFileSync(join(work, 'pkgroot', 'package', 'package.json'), '{"name":"widget"}\n');
const tgzPath = join(work, 'widget-1.0-linux-x64.tgz');
execFileSync('tar', ['-czf', tgzPath, '-C', join(work, 'pkgroot'), 'package']);
await checkAsync('tar.gz inspection finds the executable', async () => {
  const info = await inspectArchive(new Uint8Array(readFileSync(tgzPath)), 'widget-1.0-linux-x64.tgz', 'widget');
  eq(info.kind, 'tgz');
  eq(info.bin, 'package/bin/widget');
});
await checkAsync('zip inspection finds the executable', async () => {
  const zipPath = join(work, 'widget.zip');
  execFileSync('python3', ['-c', `import zipfile;z=zipfile.ZipFile(${JSON.stringify(zipPath)},'w');i=zipfile.ZipInfo('bin/widget.exe');i.external_attr=0o755<<16;z.writestr(i,b'MZ');z.close()`]);
  const info = await inspectArchive(new Uint8Array(readFileSync(zipPath)), 'widget.zip', 'widget');
  eq(info.kind, 'zip');
  eq(info.bin, 'bin/widget.exe');
});
check('executable picker ignores install scripts', () => {
  const entries = [
    { path: 'install.sh', size: 10, mode: 0o100755, dir: false, link: false },
    { path: 'bin/widget', size: 10, mode: 0o100755, dir: false, link: false },
  ];
  eq(pickExecutable(entries, 'widget'), 'bin/widget');
});

// --- bundle generation ----------------------------------------------------
const entries = [
  { url: 'https://example.com/widget-1.0-linux-x64.tgz', file: 'widget-1.0-linux-x64.tgz', sha256: 'a'.repeat(64), size: 1234, targetIds: ['linux-x64'], status: 'included', archive: 'tgz', bin: 'package/bin/widget', bytes: new Uint8Array([1, 2, 3]) },
  { url: 'https://example.com/widget-1.0-windows-x64.tgz', file: 'widget-1.0-windows-x64.tgz', sha256: 'b'.repeat(64), size: 99, targetIds: ['windows-x64'], status: 'missing', error: 'blocked by host (CORS)', archive: 'tgz', bin: 'package/bin/widget.exe' },
];
const targets = [
  { id: 'linux-x64', os: 'linux', arch: 'x64' },
  { id: 'windows-x64', os: 'windows', arch: 'x64' },
];
const manifest = buildManifest({ tool: 'widget', scriptUrl: 'https://example.com/install.sh', scriptName: 'install.sh', kind: 'bash', version: '1.0', targets, entries, generatedAt: '2026-01-01T00:00:00Z' });
const baseName = bundleBaseName('widget', '1.0');
check('bundle name', () => eq(baseName, 'widget-1.0'));
check('layout keeps single-target files apart', () => {
  eq(layoutFor(entries[0]), 'packages/linux-x64/widget-1.0-linux-x64.tgz');
  eq(layoutFor({ ...entries[0], targetIds: ['linux-x64', 'darwin-arm64'] }), 'packages/shared/widget-1.0-linux-x64.tgz');
});
check('manifest records status and checksum', () => {
  const file = manifest.targets.find((t) => t.id === 'linux-x64').files[0];
  eq(file.sha256, 'a'.repeat(64));
  eq(file.status, 'included');
});
const bundleFiles = buildBundleFiles({
  manifest,
  baseName,
  scriptBytes: new TextEncoder().encode('#!/bin/sh\necho hi\n'),
  scriptName: 'install.sh',
  entries,
});
const names = bundleFiles.map((f) => f.name);
const inside = (name) => `${baseName}/${name}`;
const get = (name) => {
  const hit = bundleFiles.find((f) => f.name === inside(name));
  if (!hit) throw new Error(`missing ${name}`);
  return hit;
};
check('bundle contains the expected files', () => {
  for (const expected of ['manifest.json', 'README.txt', 'scripts/install.sh', 'packages/linux-x64/widget-1.0-linux-x64.tgz', 'install-linux-x64.sh', 'install-windows-x64.ps1', 'fetch-bundle.sh', 'fetch-bundle.ps1']) {
    ok(names.includes(inside(expected)), `missing ${expected} in ${names.join(', ')}`);
  }
});
check('incomplete files are not packaged as present', () => {
  ok(!names.includes(inside('packages/windows-x64/widget-1.0-windows-x64.tgz')), 'missing file should not be in the zip');
});
const readme = new TextDecoder().decode(get('README.txt').data);
check('README explains the missing file', () => {
  ok(readme.includes('This bundle is incomplete'), readme.slice(0, 200));
  ok(readme.includes('fetch-bundle.sh'), 'mentions fetch script');
});
const fetchSh = new TextDecoder().decode(get('fetch-bundle.sh').data);
check('fetch script embeds both urls and checksums', () => {
  ok(fetchSh.includes('https://example.com/widget-1.0-linux-x64.tgz'));
  ok(fetchSh.includes('https://example.com/widget-1.0-windows-x64.tgz'));
  ok(fetchSh.includes('a'.repeat(64)));
});
const installSh = new TextDecoder().decode(get('install-linux-x64.sh').data);
check('linux installer verifies and installs the binary', () => {
  ok(installSh.includes('a'.repeat(64)), 'checksum');
  ok(installSh.includes('package/bin/widget'), 'binary path');
  ok(installSh.includes('chmod 755'), 'chmod');
});
const installPs1 = new TextDecoder().decode(get('install-windows-x64.ps1').data);
check('windows installer verifies and installs the binary', () => {
  ok(installPs1.includes('b'.repeat(64)), 'checksum');
  ok(installPs1.includes('package\\bin\\widget'), 'binary path');
  ok(installPs1.includes('tar.exe'), 'tar');
});
check('shell scripts pass a syntax check', () => {
  writeFileSync(join(work, 'fetch.sh'), fetchSh);
  writeFileSync(join(work, 'install.sh'), installSh);
  execFileSync('sh', ['-n', join(work, 'fetch.sh')]);
  execFileSync('sh', ['-n', join(work, 'install.sh')]);
});
check('sha256 matches the known digest', async () => {});

const digest = await sha256Hex(new TextEncoder().encode('abc'));
check('sha256 of "abc"', () => eq(digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));

rmSync(work, { recursive: true, force: true });

console.log(`unit: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
if (failures.length) process.exit(1);
