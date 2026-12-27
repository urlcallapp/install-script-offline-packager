// Proves the offline install path: the bundle's installer runs the original script with curl and
// wget shimmed to the bundled files, with the network pointed at a dead proxy.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildManifest, buildBundleFiles, bundleBaseName } from '../docs/lib/bundle.js';

let pass = 0; let fail = 0;
const ok = (v, m) => { if (v) { pass++; console.log(`  ok   ${m}`); } else { fail++; console.log(`  FAIL ${m}`); } };
const eq = (a, b, m) => ok(a === b, `${m}${a === b ? '' : ` (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`}`);
const step = (m, fn) => { try { fn(); } catch (err) { fail++; console.log(`  FAIL ${m}: ${err.message}`); } };

const work = mkdtempSync(join(tmpdir(), 'offline-e2e-'));
const bundleBase = bundleBaseName('fixture-tool', 'v1.0.0');
const root = join(work, bundleBase);
const pkgName = 'fixture-tool-linux-x64.tar.gz';
const pkgUrl = 'https://example.com/download/v1.0.0/fixture-tool-linux-x64.tar.gz';
const latestUrl = 'https://github.com/example/fixture-tool/releases/latest';

// a real tarball holding one executable
const build = join(work, 'build');
mkdirSync(join(build, 'fixture-tool'), { recursive: true });
writeFileSync(join(build, 'fixture-tool', 'fixture-tool'), '#!/bin/sh\necho fixture-tool 1.0.0\n');
chmodSync(join(build, 'fixture-tool', 'fixture-tool'), 0o755);
const tar = spawnSync('tar', ['-czf', join(work, pkgName), '-C', join(build, 'fixture-tool'), 'fixture-tool']);
eq(tar.status, 0, 'made the fixture package');
const pkgBytes = new Uint8Array(readFileSync(join(work, pkgName)));

// the original script: resolve the release, download the package, unpack it into ~/.local/bin
const script = `#!/bin/sh
set -eu
GITHUB_URL="https://github.com/example/fixture-tool"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
resolved=$(curl -fLsS -o /dev/null -w '%{url_effective}' "$GITHUB_URL/releases/latest")
case "$resolved" in
  "$GITHUB_URL"/releases/*) ;;
  *) echo "unexpected redirect: $resolved" >&2; exit 1;;
esac
version=\${resolved##*/}
echo "installing fixture-tool $version"
curl -fsSL "https://example.com/download/$version/fixture-tool-linux-x64.tar.gz" -o "$tmp/pkg.tgz"
tar -xzf "$tmp/pkg.tgz" -C "$tmp"
mkdir -p "$HOME/.local/bin"
cp "$tmp/fixture-tool" "$HOME/.local/bin/fixture-tool"
chmod 755 "$HOME/.local/bin/fixture-tool"
echo "installed fixture-tool"
`;
const scriptBytes = new TextEncoder().encode(script);

const entries = [{ url: pkgUrl, sha256: null, size: pkgBytes.length, status: 'included', archive: 'tgz', bin: 'fixture-tool', targetIds: ['linux-x64'], file: pkgName, bytes: pkgBytes }];
const targets = [{ id: 'linux-x64', os: 'linux', arch: 'x64' }];
const manifest = buildManifest({ tool: 'fixture-tool', scriptUrl: 'https://example.com/install.sh', scriptName: 'install.sh', kind: 'sh', version: 'v1.0.0', targets, entries, generatedAt: new Date().toISOString(), release: { repo: 'example/fixture-tool', tag: 'v1.0.0' } });
const files = buildBundleFiles({ manifest, baseName: bundleBase, scriptBytes, scriptName: 'install.sh', entries });
mkdirSync(root, { recursive: true });
for (const f of files) { const d = join(work, f.name); mkdirSync(dirname(d), { recursive: true }); writeFileSync(d, f.data); }

const offlineEnv = (home) => ({ ...process.env, HOME: home, http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', all_proxy: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' });

const shimMap = readFileSync(join(root, 'shim', 'urls.tsv'), 'utf8');
ok(shimMap.includes(`${latestUrl}\t-\thttps://github.com/example/fixture-tool/releases/tag/v1.0.0`), 'the shim answers the latest-release redirect with the bundled tag');

const home = join(work, 'home');
mkdirSync(home, { recursive: true });
const run = spawnSync('sh', [join(root, 'install-linux-x64.sh')], { env: offlineEnv(home), encoding: 'utf8', timeout: 60000 });
step('the installer runs the original script offline', () => eq(run.status, 0, (run.stderr || run.stdout || '').slice(-400)));
ok((run.stdout || '').includes('installing fixture-tool v1.0.0'), 'the original script ran with the bundled version');
const bin = join(home, '.local', 'bin', 'fixture-tool');
ok(existsSync(bin), `the script installed its binary: ${bin}`);
if (existsSync(bin)) {
  const out = spawnSync(bin, [], { encoding: 'utf8' });
  ok((out.stdout || '').includes('fixture-tool 1.0.0'), 'the installed binary runs');
}

// a URL the bundle does not carry must fail loudly, never silently
const badScript = new TextEncoder().encode('#!/bin/sh\nset -eu\ncurl -fsSL https://example.com/not-in-the-bundle.tar.gz -o /tmp/nope.tgz\n');
const badBase = bundleBaseName('bad-tool', 'v1.0.0');
const badManifest = buildManifest({ tool: 'bad-tool', scriptUrl: 'https://example.com/install.sh', scriptName: 'install.sh', kind: 'sh', version: 'v1.0.0', targets, entries, generatedAt: new Date().toISOString(), release: null });
const badFiles = buildBundleFiles({ manifest: badManifest, baseName: badBase, scriptBytes: badScript, scriptName: 'install.sh', entries });
for (const f of badFiles) { const d = join(work, f.name); mkdirSync(dirname(d), { recursive: true }); writeFileSync(d, f.data); }
const badHome = join(work, 'bad-home');
mkdirSync(badHome, { recursive: true });
const badRun = spawnSync('sh', [join(work, badBase, 'install-linux-x64.sh')], { env: offlineEnv(badHome), encoding: 'utf8', timeout: 60000 });
ok(badRun.status !== 0, 'a URL the bundle does not carry fails the install');
ok((badRun.stderr || '').includes('offline bundle has no file for'), 'the failure names the missing URL');

console.log(`\noffline e2e: ${pass} passed, ${fail} failed`);
rmSync(work, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
