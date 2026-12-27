// End-to-end test for a GitHub-release installer (ai-openshell/openshell).
// The script resolves its release at runtime and picks package names from a checksum file,
// so the plan must come from the GitHub releases API, not from guessing file names.
// Run: node test/e2e-github.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectKind, scanLines, detectTargets, resolvePlan, normalizeTarget } from '../docs/lib/analyze.js';
import { sha256Hex } from '../docs/lib/hash.js';
import { buildManifest, buildBundleFiles, buildMakeSh, bundleBaseName } from '../docs/lib/bundle.js';
import { zipBytes } from '../docs/lib/zip.js';

const work = mkdtempSync(join(tmpdir(), 'packager-gh-'));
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

const url = 'https://raw.githubusercontent.com/ai-openshell/openshell/main/install.sh';
const res = await fetch(url);
const text = await res.text();
const kind = detectKind(text, url);

console.log('openshell install.sh');
const plan = await resolvePlan({ text, url, targets: [normalizeTarget('linux-x64')] });
step('targets are read from the release asset names', () => {
  const ids = plan.declaredTargets.map((t) => t.id);
  for (const expected of ['linux-x64', 'linux-arm64', 'darwin-arm64']) ok(ids.includes(expected), `${expected} in ${ids.join(',')}`);
});
step('version is the real release tag', () => ok(/^v?\d+\.\d+\.\d+/.test(plan.version || ''), plan.version));
step('every file is a real release asset', () => ok(plan.entries.length > 0, 'no entries') && plan.entries.every((e) => e.url.includes('/releases/download/')));
step('the Homebrew formula is not offered for a Linux target', () => ok(!plan.entries.some((e) => e.file.endsWith('.rb')), plan.entries.map((e) => e.file).join(',')));
step('the tag in the URL matches the release tag', () => ok(plan.entries.every((e) => e.url.includes(`/download/${plan.version}/`)), plan.entries[0]?.url));
step('checksums come from the API digest', () => ok(plan.entries.every((e) => /^[0-9a-f]{64}$/.test(e.sha256 || '')), JSON.stringify(plan.entries.map((e) => e.sha256))));
step('sizes come from the API', () => ok(plan.entries.every((e) => e.size > 0), JSON.stringify(plan.entries.map((e) => e.size))));
step('darwin files are not in a linux plan', () => ok(!plan.entries.some((e) => /darwin|apple/.test(e.file)), plan.entries.map((e) => e.file).join(',')));
console.log('  ..   plan:', plan.entries.map((e) => e.file).join(', '));
console.log('  ..   notes:', plan.notes.join(' | '));

// One real download, checked against the digest the API published.
const entry = plan.entries.filter((e) => e.file.endsWith('.tar.gz')).sort((a, b) => a.size - b.size)[0];
const bytes = new Uint8Array(await (await fetch(entry.url)).arrayBuffer());
const digest = await sha256Hex(bytes);
step('downloaded asset matches the published digest', () => eq(digest, entry.sha256, entry.file));

// The bundle for this plan, plus the one-script builder.
const targets = [normalizeTarget('linux-x64')];
const withBytes = { ...entry, status: 'included', bytes, size: bytes.length, sha256: digest };
const manifest = buildManifest({
  tool: plan.appName,
  scriptUrl: url,
  scriptName: 'install.sh',
  kind,
  version: plan.version,
  targets,
  entries: [withBytes],
  generatedAt: new Date().toISOString(),
});
step('bundle name carries the app and tag', () => eq(bundleBaseName(plan.appName, plan.version), `openshell-${plan.version}`));
const files = buildBundleFiles({ manifest, baseName: bundleBaseName(plan.appName, plan.version), scriptBytes: new TextEncoder().encode(text), scriptName: 'install.sh', entries: [withBytes] });
const names = files.map((f) => f.name);
step('bundle carries the original installer', () => ok(names.includes(`openshell-${plan.version}/scripts/install.sh`), names.join(',')));
const zipPath = join(work, 'openshell.zip');
writeFileSync(zipPath, await zipBytes(files));
const out = join(work, 'out');
mkdirSync(out, { recursive: true });
execFileSync('python3', ['-m', 'zipfile', '-e', zipPath, out]);
const root = join(out, `openshell-${plan.version}`);
step('bundle unpacks with the package inside', () => ok(existsSync(join(root, 'packages', 'linux-x64', entry.file)), entry.file));
step('installer verifies the API digest', () => {
  const sh = readFileSync(join(root, 'install-linux-x64.sh'), 'utf8');
  ok(sh.includes(digest), 'digest missing from the installer');
});

const makeSh = await buildMakeSh({ manifest, baseName: `openshell-${plan.version}`, scriptBytes: new TextEncoder().encode(text), scriptName: 'install.sh', entries: [{ ...entry, status: 'missing' }] });
const makePath = join(work, 'make-openshell.sh');
writeFileSync(makePath, makeSh);
step('generated bundle script parses', () => eq(spawnSync('sh', ['-n', makePath]).status, 0));
step('bundle script embeds the release URLs', () => ok(makeSh.includes(entry.url), 'url missing'));

console.log(`\ngithub e2e: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
if (failures.length) process.exit(1);
