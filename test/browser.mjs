// Browser test: runs the real page in headless Chrome over the DevTools protocol.
// - analyzes the real opencode installer and checks the target list and plan
// - builds a real bundle for the browse installer and validates the downloaded ZIP
// Run: node test/browser.mjs [--keep]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const docsDir = join(here, '..', 'docs');
const work = mkdtempSync(join(tmpdir(), 'packager-browser-'));
const PORT = 8099;
const CDP_PORT = 9222;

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
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(value, what) {
  if (!value) throw new Error(what || 'expected truthy');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE = process.env.BASE_URL || `http://127.0.0.1:${PORT}`;
const server = process.env.BASE_URL ? null : spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: docsDir, stdio: 'ignore' });
const chrome = spawn('google-chrome', [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${join(work, 'profile')}`,
  '--window-size=1280,900',
  'about:blank',
], { stdio: 'ignore' });

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${label}`);
}

let cdp;
const consoleErrors = [];

async function connect() {
  const version = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      return res.ok ? res.json() : null;
    } catch {
      return null;
    }
  }, 20000, 'chrome devtools');
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
    }
  });
  await new Promise((resolve) => ws.addEventListener('open', resolve));
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  return { ws, send, version };
}

async function evaluate(expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  return res.result.value;
}

try {
  await waitFor(async () => {
    try {
      return (await fetch(`${BASE}/`)).ok;
    } catch {
      return false;
    }
  }, 20000, 'site');
  cdp = await connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  console.log(`browser: ${BASE}`);
  await cdp.send('Page.navigate', { url: `${BASE}/` });
  await waitFor(() => evaluate('document.readyState === "complete" && !!document.getElementById("analyze")'), 20000, 'page load');

  // --- real installer 1: opencode install.sh ---------------------------------
  console.log('browser: opencode install.sh');
  await evaluate(`document.getElementById('url').value = 'https://raw.githubusercontent.com/anomalyco/opencode/refs/heads/dev/install'; document.getElementById('analyze').click();`);
  const firstStatus = await waitFor(async () => {
    const text = await evaluate('document.getElementById("status").textContent');
    if (/target\(s\) detected|file\(s\) for|Could not|HTTP |Unrecognized/.test(text)) return text;
    return null;
  }, 60000, 'analysis');
  step('script is analyzed in the browser', () => ok(/target\(s\) detected|file\(s\) for/.test(firstStatus), firstStatus));

  const chips = await evaluate(`[...document.querySelectorAll('.target')].map((el) => el.textContent.trim())`);
  step('six targets offered', () => eq(chips, ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'windows-x64', 'windows-arm64']));
  const checked = await evaluate(`[...document.querySelectorAll('.target input')].filter((i) => i.checked).map((i) => i.closest('.target').textContent.trim())`);
  step('the browser platform is preselected', () => eq(checked, ['linux-x64']));

  const rows = await waitFor(async () => {
    const data = await evaluate(`[...document.querySelectorAll('#plan tbody tr')].map((tr) => ({ text: tr.textContent, url: tr.children[1].title }))`);
    return data.length ? data : null;
  }, 30000, 'plan rows');
  step('plan row is the npm tarball for linux-x64', () => {
    eq(rows.length, 1);
    ok(/^https:\/\/registry\.npmjs\.org\/@opencode\/cli-linux-x64\/-\/cli-linux-x64-2\.\d+\.\d+.*\.tgz$/.test(rows[0].url), rows[0].url);
  });
  const probed = await waitFor(async () => {
    const status = await evaluate(`document.querySelector('#plan tbody tr td:last-child').textContent.trim()`);
    return status === 'checking…' ? null : status;
  }, 45000, 'head probe');
  step('browser can reach the package host (probe ready)', () => eq(probed, 'ready'));

  // multi-select a second target
  await evaluate(`[...document.querySelectorAll('.target')].find((el) => el.textContent.trim() === 'darwin-arm64').querySelector('input').click()`);
  const twoRows = await waitFor(async () => {
    const data = await evaluate(`[...document.querySelectorAll('#plan tbody tr')].map((tr) => tr.children[1].title)`);
    return data.length === 2 ? data : null;
  }, 45000, 'two plan rows');
  step('multi-select produces one file per target', () => {
    ok(twoRows.some((u) => u.includes('cli-linux-x64')), twoRows.join(' '));
    ok(twoRows.some((u) => u.includes('cli-darwin-arm64')), twoRows.join(' '));
  });
  const total = await waitFor(async () => {
    const text = await evaluate('document.getElementById("total").textContent');
    return /file/.test(text) ? text : null;
  }, 45000, 'file count');
  step('file count is shown', () => ok(/\d+ files?/.test(total), total));

  // --- real installer 2: browse install.ps1, build the bundle ---------------
  console.log('browser: browse install.ps1 build (pasted script)');
  const ps1Source = await (await fetch('https://opencode.ai/browse/install.ps1')).text();
  await evaluate(`document.getElementById('paste').value = ${JSON.stringify(ps1Source)}; document.getElementById('analyzePaste').click();`);
  const ps1Status = await waitFor(async () => {
    const text = await evaluate('document.getElementById("status").textContent');
    if (/target\(s\) detected|file\(s\) for|Could not|HTTP /.test(text)) return text;
    return null;
  }, 60000, 'ps1 analysis');
  step('PowerShell script is analyzed', () => ok(/target\(s\) detected|file\(s\) for/.test(ps1Status), ps1Status));
  const ps1Chips = await evaluate(`[...document.querySelectorAll('.target')].map((el) => el.textContent.trim())`);
  step('targets come from the release manifest', () => eq(ps1Chips.length, 11));
  const ps1Checked = await evaluate(`[...document.querySelectorAll('.target input')].filter((i) => i.checked).map((i) => i.closest('.target').textContent.trim())`);
  step('only the browser platform stays selected', () => eq(ps1Checked, ['linux-x64']));

  await waitFor(async () => {
    const disabled = await evaluate('document.getElementById("build").disabled');
    return !disabled;
  }, 30000, 'build enabled');
  await evaluate('document.getElementById("build").click()');
  const buildStatus = await waitFor(async () => {
    const text = await evaluate('document.getElementById("buildStatus").textContent');
    if (/Complete bundle|need the generated fetch script|failed/i.test(text)) return text;
    return null;
  }, 180000, 'build');
  step('build reports a complete bundle', () => ok(/Complete bundle/.test(buildStatus), buildStatus));

  await evaluate('document.getElementById("makeSh").click()');
  const makeStatus = await waitFor(async () => {
    const text = await evaluate('document.getElementById("buildStatus").textContent');
    return /Saved make-/.test(text) ? text : null;
  }, 60000, 'make script');
  step('the bundle script is offered', () => ok(/make-browse-.*\.sh/.test(makeStatus), makeStatus));

  const downloadName = await evaluate('document.querySelector("#download a")?.getAttribute("download") || ""');
  step('download link is offered', () => ok(/-offline\.zip$/.test(downloadName), downloadName));

  const base64 = await evaluate(`(async () => {
    const href = document.querySelector('#download a').href;
    const buf = new Uint8Array(await (await fetch(href)).arrayBuffer());
    let binary = '';
    for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(binary);
  })()`);
  const zipPath = join(work, downloadName);
  writeFileSync(zipPath, Buffer.from(base64, 'base64'));
  console.log(`  ..   browser ZIP ${(Buffer.from(base64, 'base64').length / 1048576).toFixed(1)} MB`);

  const extractDir = join(work, 'out');
  mkdirSync(extractDir, { recursive: true });
  execFileSync('python3', ['-m', 'zipfile', '-e', zipPath, extractDir]);
  const root = join(extractDir, downloadName.replace(/-offline\.zip$/, ''));
  step('browser ZIP unpacks', () => ok(existsSync(join(root, 'manifest.json')), root));
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  step('manifest names the tool and version', () => {
    eq(manifest.tool, 'browse');
    ok(/^\d+\.\d+\.\d+/.test(manifest.version), manifest.version);
  });
  const linuxFile = manifest.targets.find((t) => t.id === 'linux-x64').files[0];
  step('package is inside the ZIP', () => ok(existsSync(join(root, linuxFile.path)), linuxFile.path));
  step('package checksum matches the manifest', () => {
    const digest = execFileSync('sha256sum', [join(root, linuxFile.path)], { encoding: 'utf8' }).split(' ')[0];
    eq(digest, linuxFile.sha256);
  });
  step('installer is generated', () => ok(existsSync(join(root, 'install-linux-x64.sh')), 'install-linux-x64.sh'));
  const installHome = join(work, 'home');
  mkdirSync(installHome, { recursive: true });
  const install = execFileSync('sh', [join(root, 'install-linux-x64.sh')], { env: { ...process.env, HOME: installHome }, encoding: 'utf8' });
  step('installer from the browser bundle installs', () => ok(/installed:|copied:/.test(install), install));
  const binary = join(installHome, '.local', 'bin', 'browse');
  step('installed binary exists', () => ok(existsSync(binary), binary));

  // a script that pins its own version and lists one URL per platform
  console.log('browser: terminal-browser (pasted script)');
  const tbSource = await (await fetch('https://terminal-browser.sh/install')).text();
  await evaluate(`document.getElementById('paste').value = ${JSON.stringify(tbSource)}; document.getElementById('analyzePaste').click();`);
  await waitFor(async () => {
    const text = await evaluate('document.getElementById("status").textContent');
    return /target\(s\) detected|file\(s\) for/.test(text) ? text : null;
  }, 60000, 'tb analysis');
  const tbChips = await evaluate(`[...document.querySelectorAll('.target')].map((el) => el.textContent.trim())`);
  step('the platform table gives exactly its four targets', () => eq(tbChips, ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']));
  const tbVersion = await evaluate('document.getElementById("version").value');
  step('the pinned version shows up', () => eq(tbVersion, 'v0.19.0'));
  const tbRows = await waitFor(async () => {
    const rows = await evaluate(`[...document.querySelectorAll('#plan tbody tr')].map((tr) => ({ target: tr.children[0].textContent, url: tr.children[1].title }))`);
    return rows.length ? rows : null;
  }, 30000, 'tb plan');
  step('a linux-only selection lists one linux file', () => {
    eq(tbRows.length, 1);
    ok(tbRows[0].target === 'linux-x64', tbRows[0].target);
    ok(/linux-x64/.test(tbRows[0].url), tbRows[0].url);
  });

  // a GitHub-release installer whose file names are only known at runtime
  console.log('browser: openshell (pasted script)');
  const osSource = await (await fetch('https://raw.githubusercontent.com/ai-openshell/openshell/main/install.sh')).text();
  await evaluate(`document.getElementById('paste').value = ${JSON.stringify(osSource)}; document.getElementById('analyzePaste').click();`);
  await waitFor(async () => {
    const text = await evaluate('document.getElementById("status").textContent');
    return /target\(s\) detected|file\(s\) for/.test(text) ? text : null;
  }, 60000, 'openshell analysis');
  const osChips = await evaluate(`[...document.querySelectorAll('.target')].map((el) => el.textContent.trim())`);
  step('openshell targets come from the release assets', () => {
    ok(osChips.includes('linux-x64'), osChips.join(','));
    ok(osChips.includes('linux-arm64'), osChips.join(','));
    ok(osChips.includes('darwin-arm64'), osChips.join(','));
  });
  const osVersion = await evaluate('document.getElementById("version").value');
  step('openshell shows the release tag', () => ok(/^v\d+\.\d+\.\d+/.test(osVersion), osVersion));
  const osRows = await waitFor(async () => {
    const rows = await evaluate(`[...document.querySelectorAll('#plan tbody tr')].map((tr) => tr.children[1].title)`);
    return rows.length ? rows : null;
  }, 60000, 'openshell plan');
  step('every row is a real release asset', () => ok(osRows.every((u) => u.includes('/releases/download/')), osRows.join(' ')));
  step('no Homebrew formula in a Linux plan', () => ok(!osRows.some((u) => u.endsWith('.rb')), osRows.join(' ')));
  step('no darwin asset in a Linux plan', () => ok(!osRows.some((u) => /darwin|apple/.test(u)), osRows.join(' ')));

  // a host without CORS is reported, not faked
  console.log('browser: CORS failure is reported');
  await evaluate(`document.getElementById('url').value = 'https://opencode.ai/install'; document.getElementById('analyze').click();`);
  const corsMessage = await waitFor(async () => {
    const text = await evaluate('document.getElementById("status").textContent');
    return /CORS/.test(text) ? text : null;
  }, 30000, 'cors message');
  step('a blocked host is explained, not faked', () => ok(/CORS/.test(corsMessage) && /paste/.test(corsMessage), corsMessage));

  // screenshots for the report
  await evaluate(`document.getElementById('url').value = 'https://raw.githubusercontent.com/anomalyco/opencode/refs/heads/dev/install'; document.getElementById('analyze').click();`);
  await waitFor(async () => {
    const text = await evaluate('document.getElementById("status").textContent');
    return /target\(s\) detected|file\(s\) for/.test(text) ? text : null;
  }, 60000, 'final analysis');
  await sleep(2500);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  const shotPath = join(work, 'desktop.png');
  writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(800);
  const mobileShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(work, 'mobile.png'), Buffer.from(mobileShot.data, 'base64'));
  console.log(`  ..   screenshots: ${shotPath}`);

  step('no uncaught errors in the page', () => eq(consoleErrors, []));

  const keepDir = join(work, 'keep');
  mkdirSync(keepDir, { recursive: true });
  writeFileSync(join(keepDir, 'paths.json'), JSON.stringify({ shotPath, mobile: join(work, 'mobile.png'), zipPath }, null, 2));
  console.log(`  ..   artifacts in ${work}`);
} catch (err) {
  failures.push(`browser run: ${err.message}`);
  console.log(`  FAIL ${err.message}`);
} finally {
  try {
    chrome.kill('SIGKILL');
  } catch {}
  try {
    server?.kill('SIGKILL');
  } catch {}
}

console.log(`\nbrowser: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
if (failures.length) process.exit(1);
