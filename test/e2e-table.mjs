// End-to-end test for a script that carries a fixed table of per-platform URLs,
// plus the one-script bundle builder generated for it.
// Run: node test/e2e-table.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectKind, scanLines, detectTargets, resolvePlan } from '../docs/lib/analyze.js';
import { sha256Hex } from '../docs/lib/hash.js';
import { inspectArchive } from '../docs/lib/archive.js';
import { buildManifest, buildMakeSh, bundleBaseName } from '../docs/lib/bundle.js';

const work = mkdtempSync(join(tmpdir(), 'packager-table-'));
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

// Third real script: a fixed table of URLs, one line per platform.
console.log('terminal-browser install');
const tbUrl = 'https://terminal-browser.sh/install';
const tbRes = await fetch(tbUrl, { redirect: 'follow' });
const tbText = await tbRes.text();
const tbKind = detectKind(tbText, tbUrl);
const tbRows = scanLines(tbText, tbKind);
const tbTargets = detectTargets(tbRows);
step('the platform table is parsed without invented targets', () => eq(tbTargets.map((t) => t.id), ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']));
const tbPlan = await resolvePlan({ text: tbText, url: tbUrl, targets: tbTargets.filter((t) => t.id === 'linux-x64') });
step('one target gives exactly one file', () => eq(tbPlan.entries.length, 1, tbPlan.entries.map((e) => e.url).join(' ')));
step('no darwin file leaks into a linux-only plan', () => ok(!tbPlan.entries.some((e) => /darwin|macos/.test(e.url)), tbPlan.entries.map((e) => e.url).join(' ')));
step('version comes from the script itself', () => eq(tbPlan.version, 'v0.19.0'));
step('tool name comes from the artifact names', () => eq(tbPlan.appName, 'terminal-browser'));

// Ron's follow-up: one script that builds the whole bundle on the user's machine.
const tbEntry = tbPlan.entries[0];
const tbBytes = await getBytes(tbEntry.url);
const tbSha = await sha256Hex(tbBytes);
const tbInfo = await inspectArchive(tbBytes, tbEntry.file, 'terminal-browser');
step('published table checksum matches the file', () => ok(tbText.includes(tbSha), tbSha));
tbEntry.sha256 = tbSha;
tbEntry.size = tbBytes.length;
tbEntry.status = 'missing';
tbEntry.archive = tbInfo.kind;
tbEntry.bin = tbInfo.bin;
const tbBase = bundleBaseName(tbPlan.appName, tbPlan.version);
step('bundle name carries the app and version', () => eq(tbBase, 'terminal-browser-v0.19.0'));
const tbManifest = buildManifest({ tool: tbPlan.appName, scriptUrl: tbUrl, scriptName: 'install', kind: tbKind, version: tbPlan.version, targets: tbPlan.selectedTargets, entries: [tbEntry], generatedAt: new Date().toISOString() });
const makeSh = await buildMakeSh({ manifest: tbManifest, baseName: tbBase, scriptBytes: new TextEncoder().encode(tbText), scriptName: 'install', entries: [tbEntry] });
const makeDir = join(work, 'make');
mkdirSync(makeDir, { recursive: true });
writeFileSync(join(makeDir, `make-${tbBase}.sh`), makeSh);
step('make script passes a shell syntax check', () => eq(spawnSync('sh', ['-n', join(makeDir, `make-${tbBase}.sh`)]).status, 0));
step('make script carries the bundle skeleton', () => ok(makeSh.includes('__PAYLOAD__') && makeSh.includes('__END__'), 'payload markers'));
const makeRun = spawnSync('sh', [join(makeDir, `make-${tbBase}.sh`)], { encoding: 'utf8', timeout: 600000 });
step('make script builds the bundle from scratch', () => eq(makeRun.status, 0, (makeRun.stderr || '').slice(-500)));
const madeZip = join(makeDir, `${tbBase}-offline.zip`);
step('make script writes the ZIP', () => ok(existsSync(madeZip), madeZip));
const madeDir = join(work, 'made');
mkdirSync(madeDir, { recursive: true });
execFileSync('python3', ['-m', 'zipfile', '-e', madeZip, madeDir]);
const madeRoot = join(madeDir, tbBase);
step('made bundle has the installer and the package', () => {
  ok(existsSync(join(madeRoot, 'install-linux-x64.sh')), 'installer');
  ok(existsSync(join(madeRoot, tbEntry.file ? `packages/linux-x64/${tbEntry.file}` : 'missing')), 'package');
});
const madeManifest = JSON.parse(readFileSync(join(madeRoot, 'manifest.json'), 'utf8'));
step('made manifest reports the files as included', () => eq(madeManifest.targets[0].files[0].status, 'included'));
const madeSha = execFileSync('sha256sum', [join(madeRoot, 'packages', 'linux-x64', tbEntry.file)], { encoding: 'utf8' }).split(' ')[0];
step('made package checksum matches the script table', () => eq(madeSha, tbSha));


console.log(`\ntable e2e: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
if (failures.length) process.exit(1);
