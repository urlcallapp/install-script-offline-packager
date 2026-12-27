// End-to-end test against real install scripts.
// 1. Fetch the real opencode installer, analyze it, resolve targets.
// 2. Run the real installer with a curl shim and compare the URL it downloads with the plan.
// 3. Download the planned files, build the bundle ZIP, unpack it, install offline, run the binary.
// 4. Build a bundle with every file missing and complete it with the generated fetch-bundle.sh.
// Run: node test/e2e.mjs [--quick]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectKind, scanLines, detectTargets, resolvePlan } from '../docs/lib/analyze.js';
import { zipBytes } from '../docs/lib/zip.js';
import { sha256Hex, humanSize } from '../docs/lib/hash.js';
import { inspectArchive } from '../docs/lib/archive.js';
import { buildManifest, buildBundleFiles, buildMakeSh, bundleBaseName } from '../docs/lib/bundle.js';

const quick = process.argv.includes('--quick');
const work = mkdtempSync(join(tmpdir(), 'packager-e2e-'));
let passed = 0;
const failures = [];
function step(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.log(`  FAIL ${name}: ${err.message}`);
  }
}
function eq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what || 'value'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(value, what) {
  if (!value) throw new Error(what || 'expected truthy');
}

async function getBytes(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

console.log('opencode install.sh');
const scriptUrl = 'https://opencode.ai/install';
const scriptRes = await fetch(scriptUrl, { redirect: 'follow' });
const scriptText = await scriptRes.text();
step('script is served through the redirect', () => ok(scriptText.includes('opencode') && scriptText.length > 5000, `${scriptText.length} bytes from ${scriptRes.url}`));

const kind = detectKind(scriptText, scriptRes.url);
const rows = scanLines(scriptText, kind);
const targets = detectTargets(rows);
step('six targets detected', () => eq(targets.map((t) => t.id), ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'windows-x64', 'windows-arm64']));

const wanted = targets.filter((t) => ['linux-x64', 'darwin-arm64'].includes(t.id));
const plan = await resolvePlan({ text: scriptText, url: scriptRes.url, targets: wanted });
step('plan has one file per selected target', () => eq(plan.entries.length, 2, plan.entries.map((e) => e.url).join(' ')));
step('plan uses the npm registry for the right packages', () => {
  const urls = plan.entries.map((e) => e.url).sort();
  ok(urls[0].startsWith('https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-'), urls[0]);
  ok(urls[1].startsWith('https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-'), urls[1]);
  eq(plan.version, urls[0].match(/-(\d+\.\d+\.\d+[^/]*)\.tgz$/)[1], 'version matches file name');
});

// Run the real installer with a curl shim that records every URL it asks for.
const shimDir = join(work, 'shim');
mkdirSync(shimDir, { recursive: true });
const realCurl = execFileSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
const curlLog = join(work, 'curl.log');
writeFileSync(join(shimDir, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$CURL_LOG"\nexec ${realCurl} "$@"\n`);
chmodSync(join(shimDir, 'curl'), 0o755);
const fakeHome = join(work, 'home');
mkdirSync(fakeHome, { recursive: true });
const installerPath = join(work, 'install.sh');
writeFileSync(installerPath, scriptText);
const run = spawnSync('bash', [installerPath], {
  env: { ...process.env, HOME: fakeHome, PATH: `${shimDir}:${process.env.PATH}`, CURL_LOG: curlLog },
  encoding: 'utf8',
  timeout: 600000,
});
step('real installer ran', () => eq(run.status, 0, run.stderr?.slice(-400)));

const downloaded = readFileSync(curlLog, 'utf8')
  .split('\n')
  .filter((line) => /\/-\/.*\.tgz/.test(line))
  .map((line) => (line.match(/https:\/\/[^\s"']+\.tgz/) || [])[0])
  .filter(Boolean);
step('the real script downloads the URL the plan resolved', () => {
  ok(downloaded.length >= 1, 'no tgz url logged');
  const planned = plan.entries.find((e) => e.targetIds.includes('linux-x64')).url;
  eq(downloaded[downloaded.length - 1], planned, `script downloaded ${downloaded.join(' ')}`);
});

const installedBinary = join(fakeHome, '.opencode', 'bin', 'opencode');
step('the real installer installed a binary', () => ok(existsSync(installedBinary), installedBinary));
if (existsSync(installedBinary)) {
  const versionRun = spawnSync(installedBinary, ['--version'], { encoding: 'utf8', timeout: 60000 });
  step('installed binary runs', () => {
    eq(versionRun.status, 0, versionRun.stderr);
    ok(versionRun.stdout.includes(plan.version), versionRun.stdout.trim());
  });
}

// Download the planned files and build the bundle.
const entries = [];
for (const entry of plan.entries) {
  const bytes = await getBytes(entry.url);
  entry.bytes = bytes;
  entry.size = bytes.length;
  entry.sha256 = await sha256Hex(bytes);
  const info = await inspectArchive(bytes, entry.file, plan.appName);
  entry.archive = info.kind;
  entry.bin = info.bin;
  entry.status = 'included';
  entries.push(entry);
  console.log(`  ..   ${entry.file} ${humanSize(bytes.length)} sha256 ${entry.sha256.slice(0, 12)} bin ${info.bin}`);
}
step('archives expose the opencode binary', () => entries.every((e) => e.bin === 'package/bin/opencode'));

const baseName = bundleBaseName(plan.appName || 'opencode', plan.version);
const manifest = buildManifest({
  tool: plan.appName || 'opencode',
  scriptUrl,
  scriptName: 'install.sh',
  kind,
  version: plan.version,
  targets: wanted,
  entries,
  generatedAt: new Date().toISOString(),
});
const files = buildBundleFiles({ manifest, baseName, scriptBytes: new TextEncoder().encode(scriptText), scriptName: 'install.sh', entries });
const zip = await zipBytes(files);
const zipPath = join(work, `${baseName}-offline.zip`);
writeFileSync(zipPath, zip);
console.log(`  ..   bundle ${humanSize(zip.length)} with ${files.length} entries`);

const extractDir = join(work, 'unpacked');
mkdirSync(extractDir, { recursive: true });
execFileSync('python3', ['-m', 'zipfile', '-e', zipPath, extractDir]);
const root = join(extractDir, baseName);
step('bundle unpacks to one folder', () => ok(existsSync(root), root));
for (const expected of ['manifest.json', 'README.txt', 'scripts/install.sh', 'install-linux-x64.sh', 'install-darwin-arm64.sh', 'fetch-bundle.sh', 'fetch-bundle.ps1',
  'packages/linux-x64/' + plan.entries.find((e) => e.targetIds.includes('linux-x64')).file,
  'packages/darwin-arm64/' + plan.entries.find((e) => e.targetIds.includes('darwin-arm64')).file]) {
  step(`bundle contains ${expected}`, () => ok(existsSync(join(root, expected)), join(root, expected)));
}
step('manifest checksums match the packaged bytes', () => {
  const parsed = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  for (const target of parsed.targets) {
    for (const file of target.files) {
      const bytes = readFileSync(join(root, file.path));
      const digest = execFileSync('sha256sum', [join(root, file.path)], { encoding: 'utf8' }).split(' ')[0];
      eq(digest, file.sha256, `${file.path} sha256`);
      eq(bytes.length, file.size, `${file.path} size`);
    }
  }
});

// Offline install from the unpacked bundle.
const offlineHome = join(work, 'offline-home');
mkdirSync(offlineHome, { recursive: true });
const install = spawnSync('sh', [join(root, 'install-linux-x64.sh'), '--copy-only'], {
  env: { ...process.env, HOME: offlineHome, PATH: process.env.PATH, http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' },
  encoding: 'utf8',
  timeout: 120000,
});
step('offline installer succeeds with the network pointed at a dead proxy', () => eq(install.status, 0, install.stderr));
const offlineBinary = join(offlineHome, '.local', 'bin', 'opencode');
step('offline install placed the binary', () => ok(existsSync(offlineBinary), offlineBinary));
if (existsSync(offlineBinary)) {
  const out = spawnSync(offlineBinary, ['--version'], { encoding: 'utf8', timeout: 60000 });
  step('offline binary reports the bundled version', () => {
    eq(out.status, 0, out.stderr);
    ok(out.stdout.includes(plan.version), out.stdout.trim());
  });
}

// Tamper check: a corrupted package must be rejected.
const tampered = join(work, 'tampered');
mkdirSync(tampered, { recursive: true });
execFileSync('cp', ['-r', root, tampered]);
const tamperedRoot = join(tampered, baseName);
const linuxFile = plan.entries.find((e) => e.targetIds.includes('linux-x64')).file;
const victim = join(tamperedRoot, 'packages', 'linux-x64', linuxFile);
const bytes = readFileSync(victim);
bytes[Math.floor(bytes.length / 2)] ^= 0xff;
writeFileSync(victim, bytes);
const tamperRun = spawnSync('sh', [join(tamperedRoot, 'install-linux-x64.sh'), '--copy-only'], { env: { ...process.env, HOME: join(work, 'tamper-home') }, encoding: 'utf8', timeout: 60000 });
step('installer rejects a corrupted package', () => {
  ok(tamperRun.status !== 0, 'expected a non-zero exit');
  ok(/checksum mismatch/.test(tamperRun.stderr + tamperRun.stdout), tamperRun.stderr);
});

// Second real script: the PowerShell installer for the same vendor's "browse" tool.
console.log('opencode browse install.ps1');
const ps1Url = 'https://opencode.ai/browse/install.ps1';
const ps1Res = await fetch(ps1Url, { redirect: 'follow' });
const ps1Text = await ps1Res.text();
const ps1Kind = detectKind(ps1Text, ps1Res.url);
step('PowerShell installer is recognised', () => eq(ps1Kind, 'powershell'));
const ps1Rows = scanLines(ps1Text, ps1Kind);
step('no os/arch tokens are hardcoded in the script', () => eq(detectTargets(ps1Rows).length, 0));
const firstPlan = await resolvePlan({ text: ps1Text, url: ps1Res.url, targets: [] });
const manifestTargets = firstPlan.declaredTargets.map((t) => t.id);
step('targets come from the release manifest', () => {
  ok(manifestTargets.includes('windows-x64'), manifestTargets.join(','));
  ok(manifestTargets.includes('linux-x64'), manifestTargets.join(','));
  ok(manifestTargets.includes('darwin-arm64'), manifestTargets.join(','));
  ok(manifestTargets.includes('linux-x64-musl'), manifestTargets.join(','));
  eq(manifestTargets.length, 11, manifestTargets.join(','));
});
step('manifest plan carries published checksums', () => ok(firstPlan.entries.every((e) => /^[0-9a-f]{64}$/.test(e.sha256 || '')), JSON.stringify(firstPlan.entries.map((e) => e.sha256))));
const ps1Targets = firstPlan.declaredTargets.filter((t) => ['linux-x64', 'windows-x64'].includes(t.id));
const ps1Plan = await resolvePlan({ text: ps1Text, url: ps1Res.url, targets: ps1Targets });
step('both requested targets resolve to a file', () => eq(ps1Plan.entries.length, 2, ps1Plan.entries.map((e) => e.url).join(' ')));
const browseEntry = ps1Plan.entries.find((e) => e.targetIds.includes('linux-x64'));
const browseBytes = await getBytes(browseEntry.url);
const browseSha = await sha256Hex(browseBytes);
step('published checksum matches the real file', () => eq(browseSha, browseEntry.sha256));
const browseInfo = await inspectArchive(browseBytes, browseEntry.file, 'browse');
step('browse archive exposes its binary', () => eq(browseInfo.bin, 'package/bin/browse'));
const ps1Entries = ps1Plan.entries.map((e) => (e === browseEntry ? { ...e, bytes: browseBytes, size: browseBytes.length, status: 'included', archive: browseInfo.kind, bin: browseInfo.bin } : e));
const ps1Manifest = buildManifest({ tool: 'browse', scriptUrl: ps1Url, scriptName: 'install.ps1', kind: ps1Kind, version: ps1Plan.version, targets: ps1Targets, entries: ps1Entries, generatedAt: new Date().toISOString() });
const ps1Files = buildBundleFiles({ manifest: ps1Manifest, baseName: bundleBaseName('browse', ps1Plan.version), scriptBytes: new TextEncoder().encode(ps1Text), scriptName: 'install.ps1', entries: ps1Entries });
const ps1Names = ps1Files.map((f) => f.name);
step('PowerShell bundle has the Windows installer', () => ok(ps1Names.some((n) => n.endsWith('/install-windows-x64.ps1')), ps1Names.join(',')));
step('PowerShell bundle has the Linux installer', () => ok(ps1Names.some((n) => n.endsWith('/install-linux-x64.sh')), ps1Names.join(',')));
step('Windows installer is generated without a binary path for the undownloaded target', () => {
  const text = new TextDecoder().decode(ps1Files.find((f) => f.name.endsWith('install-windows-x64.ps1')).data);
  ok(text.includes('Get-ChildItem'), 'falls back to finding the .exe');
  ok(text.includes(ps1Plan.entries.find((e) => e.targetIds.includes('windows-x64')).sha256), 'checksum');
});

if (!quick) {
  // Ron's follow-up: the page generates a script that builds the bundle on the user's OS.
  console.log('fetch-bundle.sh path');
  const kitEntries = plan.entries.map((e) => ({ ...e, status: 'missing', error: 'blocked by host (CORS)', bytes: null }));
  const kitManifest = buildManifest({
    tool: plan.appName || 'opencode',
    scriptUrl,
    scriptName: 'install.sh',
    kind,
    version: plan.version,
    targets: [wanted[0]],
    entries: kitEntries.filter((e) => e.targetIds.includes('linux-x64')),
    generatedAt: new Date().toISOString(),
  });
  const kitFiles = buildBundleFiles({ manifest: kitManifest, baseName, scriptBytes: new TextEncoder().encode(scriptText), scriptName: 'install.sh', entries: kitEntries });
  const kitZip = join(work, 'kit.zip');
  writeFileSync(kitZip, await zipBytes(kitFiles));
  const kitDir = join(work, 'kit');
  mkdirSync(kitDir, { recursive: true });
  execFileSync('python3', ['-m', 'zipfile', '-e', kitZip, kitDir]);
  const kitRoot = join(kitDir, baseName);
  step('kit starts without the package', () => ok(!existsSync(join(kitRoot, 'packages')), 'packages dir should be absent'));
  const fetchRun = spawnSync('sh', [join(kitRoot, 'fetch-bundle.sh')], { encoding: 'utf8', timeout: 600000 });
  step('fetch-bundle.sh downloads and verifies', () => eq(fetchRun.status, 0, (fetchRun.stderr || '').slice(-400)));
  const completed = join(kitDir, `${baseName}-offline.zip`);
  step('fetch-bundle.sh writes the complete ZIP', () => ok(existsSync(completed), completed));
  const checkDir = join(work, 'kit-check');
  mkdirSync(checkDir, { recursive: true });
  execFileSync('python3', ['-m', 'zipfile', '-e', completed, checkDir]);
  const relPath = `packages/linux-x64/${plan.entries.find((e) => e.targetIds.includes('linux-x64')).file}`;
  step('completed ZIP contains the package', () => ok(existsSync(join(checkDir, baseName, relPath)), relPath));
  const kitInstallHome = join(work, 'kit-home');
  mkdirSync(kitInstallHome, { recursive: true });
  const kitInstall = spawnSync('sh', [join(checkDir, baseName, 'install-linux-x64.sh'), '--copy-only'], { env: { ...process.env, HOME: kitInstallHome }, encoding: 'utf8', timeout: 120000 });
  step('installer from the completed ZIP works without a known binary path', () => eq(kitInstall.status, 0, kitInstall.stderr));
  const kitBinary = join(kitInstallHome, '.local', 'bin', 'opencode');
  step('kit installer found and installed the binary', () => ok(existsSync(kitBinary), kitInstall.stdout + kitInstall.stderr));
  if (existsSync(kitBinary)) {
    const out = spawnSync(kitBinary, ['--version'], { encoding: 'utf8', timeout: 60000 });
    step('kit-installed binary runs', () => ok(out.stdout.includes(plan.version), out.stdout.trim()));
  }
}

console.log(`\ne2e: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
if (failures.length) process.exit(1);
