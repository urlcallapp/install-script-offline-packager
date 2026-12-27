import { detectKind, scanLines, detectTargets, resolvePlan, sortTargets, normalizeTarget } from './lib/analyze.js';
import { buildZip } from './lib/zip.js';
import { sha256Hex, humanSize } from './lib/hash.js';
import { inspectArchive } from './lib/archive.js';
import { buildManifest, buildBundleFiles, buildMakeSh, buildMakePs1, bundleBaseName, safeName, layoutFor } from './lib/bundle.js';

const $ = (id) => document.getElementById(id);
const el = {
  url: $('url'),
  analyze: $('analyze'),
  paste: $('paste'),
  analyzePaste: $('analyzePaste'),
  status: $('status'),
  s2: $('s2'),
  targets: $('targets'),
  versionRow: $('versionRow'),
  version: $('version'),
  applyVersion: $('applyVersion'),
  notes: $('notes'),
  s3: $('s3'),
  planBody: document.querySelector('#plan tbody'),
  build: $('build'),
  makeRow: $('makeRow'),
  makeSh: $('makeSh'),
  makePs1: $('makePs1'),
  total: $('total'),
  buildStatus: $('buildStatus'),
  download: $('download'),
};

const state = {
  script: null, // {url, text, kind, name}
  plan: null,
  selected: new Set(),
  version: null,
  building: false,
  result: null,
};

const jsonCache = new Map();

const net = {
  async getJson(url) {
    if (jsonCache.has(url)) return jsonCache.get(url);
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    jsonCache.set(url, json);
    return json;
  },
  async head(url) {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    return { status: res.status, size: Number(res.headers.get('content-length')) || null, url: res.url || url };
  },
};

function setStatus(node, text, tone = '') {
  node.textContent = text || '';
  node.className = `status${tone ? ` ${tone}` : ''}`;
}

function nameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last || 'install.sh';
  } catch {
    return 'install.sh';
  }
}

function platformGuess() {
  const ua = navigator.userAgent || '';
  const os = /Windows/i.test(ua) ? 'windows' : /Mac OS X|Macintosh/i.test(ua) ? 'darwin' : /Linux|X11|CrOS/i.test(ua) ? 'linux' : null;
  const arch = /arm64|aarch64/i.test(ua) ? 'arm64' : 'x64';
  return os ? `${os}-${arch}` : null;
}

function describeFetchError(err, url) {
  if (err instanceof TypeError) {
    return `The browser could not read ${url}: the response has no CORS header, so a page is not allowed to read it. Paste the script contents below, or run "curl -fsSL ${url}" and paste the output.`;
  }
  return err.message || String(err);
}

// github.com/<owner>/<repo>/blob/<ref>/<path> is readable from a browser as raw.githubusercontent.com.
export function normalizeInputUrl(raw) {
  const url = raw.trim();
  const blob = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (blob) return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}`;
  return url;
}

async function fetchScript(url) {
  let res;
  try {
    res = await fetch(url, { redirect: 'follow' });
  } catch (err) {
    throw new Error(describeFetchError(err, url));
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const text = await res.text();
  if (!text.trim()) throw new Error('The URL returned an empty body.');
  return { text, finalUrl: res.url || url };
}

async function analyzeFrom(url, pastedText) {
  setStatus(el.status, 'Reading script…');
  el.build.disabled = true;
  state.result = null;
  el.download.hidden = true;
  el.buildStatus.textContent = '';
  el.buildStatus.className = 'status';
  el.total.textContent = '';
  try {
    let text = pastedText;
    let finalUrl = url || '';
    let name = url ? nameFromUrl(url) : 'install.sh';
    if (!text) {
      const target = normalizeInputUrl(url);
      const fetched = await fetchScript(target);
      text = fetched.text;
      finalUrl = fetched.finalUrl;
      name = nameFromUrl(finalUrl) || name;
    }
    const kind = detectKind(text, finalUrl || url);
    if (!pastedText && !kind) throw new Error('Unrecognized script type.');
    if (pastedText && !/\.ps1$/i.test(name) && kind === 'powershell') name = 'install.ps1';
    state.script = { url: finalUrl || url || '', text, kind, name };
    state.version = null;
    state.plan = null;
    const rows = scanLines(text, kind);
    const declared = detectTargets(rows);
    const guess = platformGuess();
    state.selected = new Set();
    // Prefer this browser's platform. It may not appear in the script text at all (a shell script
    // that reads its release assets from an API only mentions one or two), so select it anyway and
    // let resolve() fall back if the script really ships nothing for it.
    const preset = declared.find((t) => t.id === guess);
    const first = preset || (declared.length ? declared[0] : null);
    if (guess && !declared.length) state.selected.add(guess);
    else if (first) state.selected.add(first.id);
    else if (guess) state.selected.add(guess);
    setStatus(el.status, `${kind === 'powershell' ? 'PowerShell' : 'Shell'} script, ${text.length.toLocaleString()} bytes, ${declared.length} target(s) detected.`, 'ok');
    await resolve();
  } catch (err) {
    setStatus(el.status, err.message, 'error');
    el.s2.hidden = true;
    el.s3.hidden = true;
  }
}

function selectedTargetObjects(all) {
  return all.filter((t) => state.selected.has(t.id));
}

async function resolve() {
  if (!state.script) return;
  el.s2.hidden = false;
  setStatus(el.status, 'Resolving download URLs…');
  const previous = state.plan ? state.plan.declaredTargets : [];
  const rows = scanLines(state.script.text, state.script.kind);
  const detected = detectTargets(rows);
  const merged = new Map();
  for (const t of [...detected, ...previous]) merged.set(t.id, t);
  const available = sortTargets([...merged.values()]);
  if (!state.selected.size && available.length) state.selected.add(available[0].id);
  // A selected target can be missing from what the script text declares (for example when the
  // platform comes from the browser but the script only mentions another one). Resolve it anyway;
  // the plan may bring its own target list back.
  let chosen = [...state.selected]
    .map((id) => available.find((t) => t.id === id) || normalizeTarget(id))
    .filter(Boolean);
  let plan = await resolvePlan({
    text: state.script.text,
    url: state.script.url,
    targets: chosen,
    net,
    version: state.version,
    app: null,
  });
  // Nothing for the selected target, but the script does declare others (a platform that only
  // ships for one OS): fall back once to this browser's platform, else the first declared one.
  if (!plan.entries.length && plan.declaredTargets.length) {
    const guess = platformGuess();
    const pick = plan.declaredTargets.find((t) => t.id === guess) || plan.declaredTargets[0];
    if (pick && !chosen.some((t) => t.id === pick.id)) {
      chosen = [pick];
      state.selected = new Set([pick.id]);
      plan = await resolvePlan({
        text: state.script.text,
        url: state.script.url,
        targets: chosen,
        net,
        version: state.version,
        app: null,
      });
    }
  }
  state.plan = plan;
  for (const t of plan.declaredTargets) {
    if (!merged.has(t.id)) {
      merged.set(t.id, t);
      available.push(t);
    }
  }
  sortTargets(available);
  if (!state.selected.size && available.length) state.selected.add(available[0].id);
  plan.declaredTargets = available;
  plan.selectedTargets = chosen.filter((t) => available.some((a) => a.id === t.id));
  if (plan.version && !state.version) {
    state.version = plan.version;
    el.version.value = plan.version;
  }
  renderTargets(available);
  renderNotes(plan);
  renderPlan();
  el.s3.hidden = plan.entries.length === 0;
  el.makeRow.hidden = plan.entries.length === 0;
  if (!plan.entries.length) {
    setStatus(el.status, 'No download URLs found. Edit the plan below or paste a script that builds them from literals.', 'error');
  } else {
    setStatus(el.status, `${plan.entries.length} file(s) for ${plan.selectedTargets.length} target(s).`, 'ok');
  }
  probeSizes(plan.entries);
}

function renderTargets(available) {
  el.targets.textContent = '';
  if (!available.length) {
    el.targets.innerHTML = '<span class="muted">No OS/arch tokens in this script.</span>';
    return;
  }
  for (const target of available) {
    const label = document.createElement('label');
    label.className = `target${state.selected.has(target.id) ? ' checked' : ''}`;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = state.selected.has(target.id);
    box.addEventListener('change', async () => {
      if (box.checked) state.selected.add(target.id);
      else state.selected.delete(target.id);
      label.classList.toggle('checked', box.checked);
      await resolve();
    });
    const text = document.createElement('span');
    text.textContent = target.id;
    label.append(box, text);
    el.targets.append(label);
  }
  el.versionRow.hidden = false;
  if (!el.version.value && state.version) el.version.value = state.version;
}

function renderNotes(plan) {
  el.notes.textContent = '';
  for (const note of plan.notes || []) {
    const p = document.createElement('p');
    p.textContent = note;
    el.notes.append(p);
  }
  if (plan.selectedTargets.length > 1) {
    const p = document.createElement('p');
    p.textContent = 'Each target gets its own installer in the ZIP.';
    el.notes.append(p);
  }
}

function statusCell(entry) {
  if (entry.status === 'included') return '<span class="pill ok">included</span>';
  if (entry.status === 'missing') return `<span class="pill bad">${entry.error || 'failed'}</span>`;
  if (entry.probe === 'blocked') return '<span class="pill warn">needs local fetch</span>';
  if (entry.probe === 'error') return '<span class="pill bad">not found</span>';
  if (entry.probe === 'ok') return '<span class="pill ok">ready</span>';
  return '<span class="pill">checking…</span>';
}

function renderPlan() {
  const plan = state.plan;
  el.planBody.textContent = '';
  if (!plan) return;
  for (const entry of plan.entries) {
    const tr = document.createElement('tr');
    const targetCell = document.createElement('td');
    targetCell.className = 'mono';
    targetCell.textContent = entry.targetIds.join(', ');
    const fileCell = document.createElement('td');
    fileCell.className = 'file mono';
    fileCell.textContent = entry.file;
    fileCell.title = entry.url;
    const sizeCell = document.createElement('td');
    sizeCell.className = 'muted';
    sizeCell.textContent = entry.size ? humanSize(entry.size) : '';
    const statusTd = document.createElement('td');
    statusTd.innerHTML = statusCell(entry);
    entry._row = { sizeCell, statusTd };
    tr.append(targetCell, fileCell, sizeCell, statusTd);
    el.planBody.append(tr);
  }
  updateTotal();
}

function updateTotal() {
  const plan = state.plan;
  if (!plan) return;
  const total = plan.entries.reduce((sum, e) => sum + (e.size || 0), 0);
  const known = plan.entries.every((e) => e.size);
  const count = `${plan.entries.length} file${plan.entries.length === 1 ? '' : 's'}`;
  el.total.textContent = total ? `${humanSize(total)}${known ? ' total' : ' so far'} · ${count}` : count;
  el.build.disabled = !plan.entries.length || state.building;
}

async function probeSizes(entries) {
  const queue = entries.filter((e) => !e.probe);
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const entry = queue.shift();
      try {
        const head = await net.head(entry.url);
        entry.probe = head.status >= 200 && head.status < 300 ? 'ok' : 'error';
        if (head.size) entry.size = head.size;
      } catch {
        entry.probe = 'blocked';
      }
      if (entry._row) {
        entry._row.sizeCell.textContent = entry.size ? humanSize(entry.size) : '';
        entry._row.statusTd.innerHTML = statusCell(entry);
      }
      updateTotal();
    }
  });
  await Promise.all(workers);
}

function bundleContext() {
  const plan = state.plan;
  const targets = plan.selectedTargets.length ? plan.selectedTargets : plan.declaredTargets;
  const tool = plan.appName || safeName(state.script.name).replace(/\.[A-Za-z0-9]+$/, '') || 'bundle';
  const baseName = bundleBaseName(tool, plan.version);
  const manifest = buildManifest({
    tool,
    scriptUrl: state.script.url,
    scriptName: state.script.name,
    kind: state.script.kind,
    version: plan.version,
    targets,
    entries: plan.entries,
    generatedAt: new Date().toISOString(),
    release: plan.release || null,
  });
  return { plan, targets, tool, baseName, manifest };
}

function offerFile(name, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function downloadMakeScript(kind) {
  if (!state.plan || !state.plan.entries.length) return;
  const { baseName, manifest } = bundleContext();
  const scriptBytes = new TextEncoder().encode(state.script.text);
  setStatus(el.buildStatus, 'Building the bundle script…');
  const text = kind === 'ps1'
    ? await buildMakePs1({ manifest, baseName, scriptBytes, scriptName: state.script.name, entries: state.plan.entries })
    : await buildMakeSh({ manifest, baseName, scriptBytes, scriptName: state.script.name, entries: state.plan.entries });
  offerFile(`make-${baseName}.${kind}`, text);
  setStatus(el.buildStatus, `Saved make-${baseName}.${kind}. Run it in an empty folder: it downloads the packages, verifies them, and writes ${baseName}-offline.zip.`, 'ok');
}

async function buildBundle() {
  const plan = state.plan;
  if (!plan || state.building) return;
  state.building = true;
  el.build.disabled = true;
  el.download.hidden = true;
  setStatus(el.buildStatus, 'Downloading…');
  let done = 0;
  for (const entry of plan.entries) {
    done++;
    setStatus(el.buildStatus, `Downloading ${done}/${plan.entries.length}: ${entry.file}`);
    try {
      const res = await fetch(entry.url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      entry.bytes = bytes;
      entry.size = bytes.length;
      entry.sha256 = await sha256Hex(bytes);
      try {
        const info = await inspectArchive(bytes, entry.file, plan.appName);
        entry.archive = info.kind;
        entry.bin = info.bin;
      } catch {
        entry.archive = null;
        entry.bin = null;
      }
      entry.status = 'included';
      entry.error = null;
    } catch (err) {
      entry.status = 'missing';
      entry.error = err instanceof TypeError ? 'blocked by host (CORS)' : err.message || 'failed';
      entry.bytes = null;
    }
    if (entry._row) {
      entry._row.sizeCell.textContent = entry.size ? humanSize(entry.size) : '';
      entry._row.statusTd.innerHTML = statusCell(entry);
    }
  }

  const included = plan.entries.filter((e) => e.status === 'included').length;
  const missing = plan.entries.length - included;
  const { baseName, manifest } = bundleContext();
  setStatus(el.buildStatus, 'Writing ZIP…');
  const files = buildBundleFiles({
    manifest,
    baseName,
    scriptBytes: new TextEncoder().encode(state.script.text),
    scriptName: state.script.name,
    entries: plan.entries,
  });
  const blob = await buildZip(files);
  for (const entry of plan.entries) entry.bytes = null;
  const url = URL.createObjectURL(blob);
  const fileName = `${baseName}-offline.zip`;
  el.download.hidden = false;
  el.download.innerHTML = '';
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.textContent = `Download ${fileName}`;
  link.className = 'mono';
  const size = document.createElement('span');
  size.className = 'muted';
  size.textContent = `  ${humanSize(blob.size)}`;
  el.download.append(link, size);
  state.result = { fileName, blob };

  if (missing) {
    setStatus(el.buildStatus, `${included} of ${plan.entries.length} files included. ${missing} need the generated fetch script: unzip, then run fetch-bundle.sh (Linux/macOS) or fetch-bundle.ps1 (Windows) on a machine with internet.`, 'error');
  } else {
    setStatus(el.buildStatus, `Complete bundle: ${included} file(s), ${humanSize(blob.size)}.`, 'ok');
  }
  state.building = false;
  el.build.disabled = false;
}

el.analyze.addEventListener('click', () => {
  const url = el.url.value.trim();
  if (!url) {
    setStatus(el.status, 'Enter a script URL.', 'error');
    return;
  }
  analyzeFrom(url, null);
});
el.url.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') el.analyze.click();
});
el.analyzePaste.addEventListener('click', () => {
  const text = el.paste.value;
  if (!text.trim()) {
    setStatus(el.status, 'Paste the script contents first.', 'error');
    return;
  }
  analyzeFrom('', text);
});
el.applyVersion.addEventListener('click', async () => {
  const value = el.version.value.trim();
  state.version = value || null;
  jsonCache.clear();
  await resolve();
});
el.build.addEventListener('click', buildBundle);
el.makeSh.addEventListener('click', () => downloadMakeScript('sh'));
el.makePs1.addEventListener('click', () => downloadMakeScript('ps1'));
