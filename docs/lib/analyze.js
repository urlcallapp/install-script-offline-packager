// Static analysis of install scripts: find the URLs they download, resolve the variables,
// and build a per-target download plan. No script execution.

export const OS_ALIAS = {
  linux: 'linux',
  darwin: 'darwin',
  macos: 'darwin',
  osx: 'darwin',
  windows: 'windows',
  win32: 'windows',
  freebsd: 'freebsd',
};

export const ARCH_ALIAS = {
  x64: 'x64',
  x86_64: 'x64',
  amd64: 'x64',
  arm64: 'arm64',
  aarch64: 'arm64',
  armv7: 'armv7',
  armv6: 'armv6',
  x86: 'x86',
  i686: 'x86',
  386: 'x86',
  universal: 'universal',
};

const OS_ORDER = ['linux', 'darwin', 'windows', 'freebsd'];
const ARCH_ORDER = ['x64', 'arm64', 'x86', 'armv7', 'armv6', 'universal'];

export function detectKind(text, url = '') {
  if (/\.ps1(\?|$)/i.test(url)) return 'powershell';
  const psHits = (text.match(/\$(env:)?[A-Za-z_]\w*\s*=|Invoke-WebRequest|Invoke-RestMethod|param\s*\(|Write-Host/g) || []).length;
  const shHits = (text.match(/^\s*(?:#!.*\b(?:ba|z|da)?sh\b|set -e|curl |wget )/gm) || []).length;
  return psHits > shHits ? 'powershell' : 'bash';
}

// Lines split with comments and heredoc bodies marked as noise, keeping original numbering.
export function scanLines(text, kind) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  let heredoc = null;
  let blockComment = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (heredoc) {
      rows.push({ n: i + 1, text: raw, noise: true });
      if (trimmed === heredoc || (heredoc.endsWith('-') && trimmed === heredoc.slice(0, -1))) heredoc = null;
      continue;
    }
    if (blockComment) {
      rows.push({ n: i + 1, text: raw, noise: true });
      if (trimmed.includes('#>')) blockComment = false;
      continue;
    }
    if (kind === 'powershell' && trimmed.startsWith('<#')) {
      rows.push({ n: i + 1, text: raw, noise: true });
      if (!trimmed.includes('#>')) blockComment = true;
      continue;
    }
    if (trimmed.startsWith('#') || (kind === 'powershell' && trimmed.startsWith('//'))) {
      rows.push({ n: i + 1, text: raw, noise: true });
      continue;
    }
    const here = raw.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?!<)/);
    if (here && !/<<</.test(raw)) heredoc = here[1] ? `-${here[3]}` : here[3];
    rows.push({ n: i + 1, text: raw, noise: false });
  }
  return rows;
}

function unquote(value) {
  let v = value.trim();
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v.replace(/\\"/g, '"');
}

function stripTrailingPunctuation(value) {
  let out = value.replace(/[.,;:'"]+$/, '');
  // A trailing brace that closes a ${...} wrapper around the whole URL is not part of it.
  while (out.endsWith('}') && (out.match(/\}/g) || []).length > (out.match(/\{/g) || []).length) {
    out = out.slice(0, -1).replace(/[.,;:'"]+$/, '');
  }
  return out;
}

export function parseAssignments(rows, kind) {
  const out = [];
  const bashRe = /^\s*(?:local\s+|export\s+|readonly\s+|declare\s+(?:-[A-Za-z]+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
  const psRe = /^\s*\$(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
  for (const row of rows) {
    if (row.noise) continue;
    const m = kind === 'powershell' ? row.text.match(psRe) : row.text.match(bashRe);
    if (!m) continue;
    const name = m[1];
    let raw = m[2].trim();
    let dynamic = false;
    if (kind === 'powershell' && /^(if|switch|foreach|for)\b/i.test(raw)) {
      // PowerShell conditional: keep the default (last) branch as a static guess.
      const blocks = [...raw.matchAll(/\{([^{}]*)\}/g)].map((b) => b[1].trim());
      if (blocks.length) raw = blocks[blocks.length - 1];
      else dynamic = true;
    }
    if (/\$\(|`|\bInvoke-(?:WebRequest|RestMethod)\b|\bGet-Content\b|\bsed\b|\bawk\b|\bgrep\b|\bcut\b|\btr\b/.test(raw)) dynamic = true;
    if (raw.includes('$(')) dynamic = true;
    // PowerShell method calls on the value (Trim, TrimEnd, ...) do not change the resolved text.
    raw = raw.replace(/\.(TrimEnd|TrimStart|Trim|ToString)\([^)]*\)\s*$/i, '');
    out.push({ name, raw: unquote(raw), dynamic, line: row.n });
  }
  return out;
}

export function parseFunctions(rows, kind) {
  const fns = new Map();
  if (kind === 'powershell') return fns;
  let current = null;
  for (const row of rows) {
    if (row.noise) continue;
    const head = row.text.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{?\s*$/);
    if (head) {
      current = { name: head[1], body: [] };
      fns.set(head[1], current);
      continue;
    }
    if (current) {
      if (/^\s*\}/.test(row.text)) current = null;
      else current.body.push(row.text);
    }
  }
  return fns;
}

function inferFunctionOutput(vars, fn, ctx, stack) {
  let found = null;
  for (const line of fn.body) {
    const m = line.match(/^\s*(?:echo|printf)\s+(.+)$/);
    if (!m) continue;
    const expanded = vars.expand(m[1].trim(), ctx, stack);
    if (expanded.missing.length) continue;
    const value = expanded.value.replace(/^["']|["']$/g, '');
    if (/^https?:\/\//.test(value)) found = value;
  }
  return found;
}

function applyModifier(value, mod) {
  if (!mod) return value;
  if (mod.startsWith(':-')) return value || mod.slice(2);
  if (mod.startsWith('-')) return value || mod.slice(1);
  if (mod.startsWith('#')) {
    const pat = mod.slice(1);
    return value.startsWith(pat) ? value.slice(pat.length) : value;
  }
  if (mod.startsWith('%')) {
    const pat = mod.slice(1);
    return value.endsWith(pat) ? value.slice(0, value.length - pat.length) : value;
  }
  if (mod.startsWith('/')) {
    const [, from, to = ''] = mod.split('/');
    const idx = value.indexOf(from);
    return idx === -1 ? value : value.slice(0, idx) + to + value.slice(idx + from.length);
  }
  return value;
}

export class Vars {
  constructor(assignments, functions = new Map()) {
    this.functions = functions;
    this.byName = new Map();
    for (const a of assignments) {
      if (!this.byName.has(a.name)) this.byName.set(a.name, []);
      this.byName.get(a.name).push(a);
    }
  }

  // Resolves a variable. The first literal assignment wins: installers declare their default
  // first and override it inside runtime branches later in the file.
  resolve(name, ctx, stack = [], before = Infinity) {
    if (Object.prototype.hasOwnProperty.call(ctx.env, name)) {
      return { value: String(ctx.env[name]), from: 'input' };
    }
    // A value computed at runtime but named like a version resolves to the version chosen for the build.
    if (/version/i.test(name) && ctx.env.version) {
      return { value: String(ctx.env.version), from: 'input' };
    }
    const list = this.byName.get(name) || [];
    if (!list.length) return { value: null, missing: [name] };
    const limit = Math.min(list.length, before);
    const dynamic = [];
    for (let i = 0; i < limit; i++) {
      const entry = list[i];
      const key = `${name}:${i}`;
      if (stack.includes(key)) continue;
      if (entry.dynamic) {
        dynamic.push({ entry, key });
        continue;
      }
      const expanded = this.expand(entry.raw, ctx, [...stack, key], name, i);
      if (expanded.missing.length) {
        // A version that is only known at runtime stays open instead of falling through to a
        // branch-specific literal such as "local".
        if (expanded.missing.some((m) => /version/i.test(m))) return { value: null, missing: [name] };
        continue;
      }
      if (/version/i.test(name) && !/^v?\d+(\.\d+)*([-.+][\w.]+)?$/.test(expanded.value)) {
        // "local" and other branch placeholders are not versions; leave the version open.
        return { value: null, missing: [name] };
      }
      return { value: expanded.value, from: 'static' };
    }
    for (const { entry, key } of dynamic) {
      const call = entry.raw.match(/^\$\(\s*([A-Za-z_][A-Za-z0-9_]*)/);
      if (call && this.functions.has(call[1])) {
        const inferred = inferFunctionOutput(this, this.functions.get(call[1]), ctx, [...stack, key]);
        if (inferred) return { value: inferred, from: 'function-default' };
      }
    }
    return { value: null, missing: [name], dynamic: dynamic.length > 0 };
  }

  expand(raw, ctx, stack = [], selfName = null, selfIndex = Infinity) {
    let value = unquote(String(raw));
    const missing = new Set();
    const lookup = (token, name, mod) => {
      const limit = name === selfName ? selfIndex : Infinity;
      const res = this.resolve(name, ctx, stack, limit);
      if (res.value === null) {
        if (mod && (mod.startsWith(':-') || mod.startsWith('-'))) return applyModifier('', mod);
        missing.add(name);
        return token;
      }
      return applyModifier(res.value, mod);
    };
    value = value.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/g, (t, n) => lookup(t, n, ''));
    value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}/g, (t, n, mod) => lookup(t, n, mod));
    value = value.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (t, n) => lookup(t, n, ''));
    if (/\$[0-9@*?#$!]/.test(value)) missing.add('positional');
    return { value, missing: [...missing] };
  }
}

const URL_RE = /https?:\/\/[^\s"'`<>()\[\],;]+/g;

export function findUrlExpressions(rows, vars) {
  const seen = new Set();
  const out = [];
  const add = (expr, line) => {
    const cleaned = stripTrailingPunctuation(expr);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push({ expr: cleaned, line });
  };
  const expandsToUrl = (text) => {
    if (!vars || !text.includes('$')) return null;
    const expanded = vars.expand(text, { env: {} });
    return /^https?:\/\//.test(expanded.value) ? expanded.value : null;
  };
  for (const row of rows) {
    if (row.noise) continue;
    for (const match of row.text.matchAll(URL_RE)) add(match[0], row.n);
    for (const quoted of row.text.matchAll(/"([^"]*)"|'([^']*)'/g)) {
      const inner = quoted[1] !== undefined ? quoted[1] : quoted[2];
      if (inner && inner.includes('$') && expandsToUrl(inner)) add(inner, row.n);
    }
  }
  return out;
}

const TARGET_RE = /(?:^|[^A-Za-z0-9])((?:linux|darwin|macos|osx|windows|win32|freebsd)(?:[-_](?:x64|x86_64|amd64|arm64|aarch64|armv7|armv6|x86|i686|386|universal))(?:[-_](?:baseline|musl|gnu|static|msvc|vc))*)/gi;

export function parseTriple(name) {
  const m = String(name)
    .toLowerCase()
    .match(/(x86_64|aarch64|armv7|i686)-(?:unknown|apple|pc|linux)-(linux|darwin|windows|freebsd)(?:[-_](musl|gnu|msvc|static))?/);
  if (!m) return null;
  const os = OS_ALIAS[m[2]];
  const arch = ARCH_ALIAS[m[1]];
  if (!os || !arch) return null;
  const variants = m[3] && m[3] !== 'gnu' && m[3] !== 'msvc' ? [m[3]] : [];
  return { id: [os, arch, ...variants].join('-'), os, arch, variants, raw: m[0] };
}

export function normalizeTarget(token) {
  const triple = parseTriple(token);
  if (triple) return triple;
  const match = String(token)
    .toLowerCase()
    .match(/^([a-z]+)[-_](x86_64|aarch64|arm64|x64|amd64|armv7|armv6|i686|x86|386|universal)((?:[-_][a-z0-9]+)*)$/);
  if (!match) return null;
  const os = OS_ALIAS[match[1]];
  const arch = ARCH_ALIAS[match[2]];
  if (!os || !arch) return null;
  const variants = (match[3] || '').split(/[-_]/).filter(Boolean);
  const id = [os, arch, ...variants].join('-');
  return { id, os, arch, variants, raw: token };
}

export function detectTargets(rows) {
  const found = new Map();
  for (const row of rows) {
    if (row.noise) continue;
    for (const m of row.text.matchAll(TARGET_RE)) {
      const t = normalizeTarget(m[1]);
      if (t && !found.has(t.id)) found.set(t.id, t);
    }
    const triple = parseTriple(row.text);
    if (triple && !found.has(triple.id)) found.set(triple.id, triple);
  }
  return sortTargets([...found.values()]);
}

export function sortTargets(targets) {
  return targets.sort((a, b) => {
    const oa = OS_ORDER.indexOf(a.os);
    const ob = OS_ORDER.indexOf(b.os);
    if (oa !== ob) return oa - ob;
    const aa = ARCH_ORDER.indexOf(a.arch);
    const ab = ARCH_ORDER.indexOf(b.arch);
    if (aa !== ab) return aa - ab;
    return a.id.localeCompare(b.id);
  });
}

const ARTIFACT_EXT = /\.(tgz|tar\.gz|tar\.xz|tar\.zst|tar|zip|exe|msi|deb|rpm|dmg|pkg|appimage|gz|xz|zst|7z|bin)$/i;

export function isArtifactUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const path = parsed.pathname.toLowerCase();
  if (ARTIFACT_EXT.test(path)) return true;
  if (path.includes('/releases/download/')) return true;
  if (path.includes('/-/') && /\.(tgz|tar\.gz)$/.test(path)) return true;
  return false;
}

export function filenameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split('/').filter(Boolean).pop() || 'download';
    return decodeURIComponent(segment);
  } catch {
    return 'download';
  }
}

function npmPackageFromUrl(url) {
  const m = url.match(/^https?:\/\/[^/]+\/(@[^/]+\/[^/]+|[^/@][^/]*)\/-\//);
  return m ? m[1] : null;
}

function githubReleaseFromUrl(url) {
  const m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], tag: m[3], asset: m[4] };
}

// A .deb or .rpm carries its platform in package-manager spelling (_amd64.deb, .x86_64.rpm) and
// never says "linux" anywhere, so the usual OS token test misses it.
// A checksum sidecar that names an OS belongs to that OS, not to every target in the plan.
function companionOs(name) {
  const l = String(name).toLowerCase();
  if (/windows|win32|win64|\.exe\b/.test(l)) return 'windows';
  if (/darwin|macos|osx|apple/.test(l)) return 'darwin';
  if (/linux/.test(l)) return 'linux';
  return null;
}

export function packageTarget(name) {
  const lower = String(name).toLowerCase();
  const m = lower.match(/_([a-z0-9]+)\.deb$/) || lower.match(/\.([a-z0-9_]+)\.rpm$/);
  if (!m) return null;
  const arch = ARCH_ALIAS[m[1]];
  if (!arch) return null;
  return { id: `linux-${arch}`, os: 'linux', arch, variants: [], raw: name };
}

export function matchesTarget(name, target) {
  const lower = name.toLowerCase();
  const osTokens = target.os === 'darwin' ? ['darwin', 'macos', 'osx', 'apple'] : [target.os];
  const archTokens = {
    x64: ['x64', 'x86_64', 'amd64', 'x86-64'],
    arm64: ['arm64', 'aarch64'],
    x86: ['x86', 'i686', '386', '32bit'],
    armv7: ['armv7', 'armhf'],
    armv6: ['armv6'],
    universal: ['universal', 'all'],
  }[target.arch] || [];
  const otherOs = ['linux', 'darwin', 'windows', 'macos', 'freebsd'].filter(
    (o) => !(target.os === 'darwin' ? o === 'darwin' || o === 'macos' : o === target.os),
  );
  const linuxPackage = /\.(deb|rpm)$/.test(lower) && target.os === 'linux';
  if (!linuxPackage && !osTokens.some((t) => lower.includes(t))) return false;
  if (!linuxPackage && otherOs.some((t) => lower.includes(t))) return false;
  if (archTokens.length && !archTokens.some((t) => lower.includes(t))) return false;
  for (const variant of target.variants || []) {
    const aliases = variant === 'baseline' ? ['baseline'] : variant === 'musl' ? ['musl'] : [variant];
    if (!aliases.some((a) => lower.includes(a))) return false;
  }
  return true;
}

const VERSION_NAMES = ['VERSION', 'APP_VERSION', 'TOOL_VERSION', 'RELEASE', 'RELEASE_VERSION', 'TAG'];

function declaredVersion(vars) {
  for (const name of VERSION_NAMES) {
    const res = vars.resolve(name, { env: {} });
    if (res.value && /^v?\d+(\.\d+)*/.test(res.value)) return res.value;
  }
  return null;
}

const GENERIC_NAMES = new Set(['cli', 'bin', 'install', 'setup', 'app', 'tool', 'release', 'download', 'package']);

function commonArtifactPrefix(entries) {
  if (!entries.length) return null;
  const cleaned = entries.map((entry) =>
    entry.file
      .replace(/\.(tar\.gz|tar\.xz|tar\.zst|tgz|zip|gz|xz|zst|exe|msi|deb|rpm|dmg|pkg|appimage)$/i, '')
      .replace(/\b(linux|darwin|macos|osx|windows|win32|freebsd)\b/gi, ' ')
      .replace(/\b(x86_64|x86-64|amd64|aarch64|arm64|x64|armv7|armv6|i686|386|x86|universal)\b/gi, ' ')
      .replace(/\bv?\d+(\.\d+)+[-\w.+]*/gi, ' ')
      .replace(/\b(baseline|musl|gnu|static|vc|msvc)\b/gi, ' ')
      .replace(/\s+/g, ' '),
  );
  if (!cleaned.length) return null;
  let prefix = cleaned[0];
  for (const name of cleaned.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < name.length && prefix[i] === name[i]) i++;
    prefix = prefix.slice(0, i);
  }
  const cut = prefix.replace(/[\s._-]+$/, '').replace(/^[\s._-]+/, '');
  if (cut.length < 3) return null;
  if (!/^[A-Za-z0-9]/.test(cut)) return null;
  return cut;
}

function inferAppName({ vars, entries, url }) {
  for (const name of ['APP', 'SOURCE_APP', 'APP_NAME', 'TOOL', 'BIN']) {
    const res = vars.resolve(name, { env: {} });
    if (res.value && /^[A-Za-z0-9][\w.-]*$/.test(res.value) && !GENERIC_NAMES.has(res.value.toLowerCase())) return res.value;
  }
  const prefix = commonArtifactPrefix(entries);
  if (prefix && !GENERIC_NAMES.has(prefix.toLowerCase())) return prefix;
  try {
    const label = new URL(url).hostname.split('.')[0];
    if (label && !GENERIC_NAMES.has(label.toLowerCase())) return label;
  } catch {
    /* no url */
  }
  return null;
}

function detectGithubRepo(vars, urlExprs) {
  for (const name of ['REPO', 'REPOSITORY', 'GITHUB_REPO', 'REPO_SLUG']) {
    const res = vars.resolve(name, { env: {} });
    if (res.value && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(res.value)) {
      const [owner, repo] = res.value.split('/');
      return { owner, repo, from: name };
    }
  }
  for (const expr of urlExprs) {
    const m = expr.expr.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/|$)/);
    if (m && !['releases', 'sponsors', 'marketplace'].includes(m[2])) return { owner: m[1], repo: m[2], from: 'url' };
  }
  return null;
}

const EXTENSIONS = ['.deb', '.rpm', '.apk', '.tar.gz', '.tgz', '.tar.xz', '.tar.zst', '.zip', '.dmg', '.pkg', '.msi', '.exe', '.appimage', '.sh', '.ps1'];

function extensionsMentioned(text) {
  const lower = text.toLowerCase();
  return EXTENSIONS.filter((ext) => lower.includes(ext));
}

function isCompanionAsset(name) {
  return /checksum|sha256|sha512|\.sig$|\.asc$|\.pem$|hashes/i.test(name);
}

async function githubReleasePlan({ repo, vars, selected, declared, text, client, version }) {
  const pinned = version || ['RELEASE_TAG', 'VERSION', 'TAG'].map((n) => vars.resolve(n, { env: {} }).value).find((v) => v && /^v?\d/.test(v));
  const path = pinned ? `releases/tags/${pinned}` : 'releases/latest';
  let release;
  try {
    release = await client.getJson(`https://api.github.com/repos/${repo.owner}/${repo.repo}/${path}`);
  } catch {
    return null;
  }
  if (!release || !Array.isArray(release.assets) || !release.assets.length) return null;

  // Targets come from the asset names themselves, which carry the platform in every form.
  const discovered = new Map();
  for (const asset of release.assets) {
    for (const token of asset.name.split(/[^A-Za-z0-9_.-]+/)) {
      const t = normalizeTarget(token);
      if (t && !discovered.has(t.id)) discovered.set(t.id, t);
    }
    const triple = parseTriple(asset.name);
    if (triple && !discovered.has(triple.id)) discovered.set(triple.id, triple);
    const pkg = packageTarget(asset.name);
    if (pkg && !discovered.has(pkg.id)) discovered.set(pkg.id, pkg);
  }
  const allTargets = new Map();
  for (const t of declared) allTargets.set(t.id, t);
  for (const [id, t] of discovered) if (!allTargets.has(id)) allTargets.set(id, t);
  const targetList = sortTargets([...allTargets.values()]);
  const chosen = selected.filter((t) => allTargets.has(t.id));

  const exts = extensionsMentioned(text);
  const build = (useExtFilter) => {
    const rows = [];
    for (const asset of release.assets) {
      const ids = targetList.filter((t) => matchesTarget(asset.name, t)).map((t) => t.id);
      const companion = isCompanionAsset(asset.name);
      if (companion) {
        const os = companionOs(asset.name);
        if (os && !chosen.some((t) => t.os === os)) continue;
      }
      if (!companion && !ids.length) continue;
      if (!companion && useExtFilter && exts.length && !exts.some((ext) => asset.name.toLowerCase().endsWith(ext))) continue;
      const served = companion ? chosen.map((t) => t.id) : ids.filter((id) => chosen.some((t) => t.id === id));
      if (!served.length) continue;
      rows.push({
        url: asset.browser_download_url,
        file: asset.name,
        sha256: (asset.digest || '').replace(/^sha256:/, '') || null,
        size: asset.size ?? null,
        targetIds: served,
        source: 'github-release',
      });
    }
    return rows;
  };

  const dropOrphanCompanions = (rows) => {
    const withPackage = new Set(rows.filter((r) => !isCompanionAsset(r.file)).flatMap((r) => r.targetIds));
    return rows.filter((r) => !isCompanionAsset(r.file) || r.targetIds.some((id) => withPackage.has(id)));
  };
  let entries = dropOrphanCompanions(build(true));
  const notes = [`Release ${release.tag_name} assets read from the GitHub API.`];
  const hasPackage = entries.some((e) => !isCompanionAsset(e.file));
  if (!hasPackage) {
    entries = dropOrphanCompanions(build(false));
    if (entries.some((e) => !isCompanionAsset(e.file))) {
      notes.push(`This release has no ${exts.length ? exts.join('/') : 'package'} asset; showing every asset that matches the selected targets.`);
    }
  }
  if (!entries.length) {
    notes.push(`Release ${release.tag_name} has no asset matching the selected targets.`);
    return { appName: repo.repo, declaredTargets: targetList, selectedTargets: chosen, entries: [], notes, version: release.tag_name, release: { repo: `${repo.owner}/${repo.repo}`, tag: release.tag_name } };
  }
  return { appName: repo.repo, declaredTargets: targetList, selectedTargets: chosen, entries, notes, version: release.tag_name, release: { repo: `${repo.owner}/${repo.repo}`, tag: release.tag_name } };
}

function defaultNet() {
  return {
    async getJson(url) {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    async head(url) {
      const res = await fetch(url, { method: 'HEAD', redirect: 'follow' });
      return { status: res.status, size: Number(res.headers.get('content-length')) || null, url: res.url || url };
    },
  };
}

function manifestEntriesFrom(json, manifestUrl) {
  const targets = json?.release?.targets || json?.targets;
  const version = json?.release?.version || json?.version || null;
  if (!targets || typeof targets !== 'object') return null;
  const entries = [];
  for (const [key, value] of Object.entries(targets)) {
    if (!value || typeof value !== 'object' || !value.url) continue;
    const target = normalizeTarget(key) || { id: key, os: key.split('-')[0], arch: key.split('-')[1], variants: key.split('-').slice(2), raw: key };
    let url;
    try {
      url = new URL(value.url, manifestUrl).href;
    } catch {
      continue;
    }
    entries.push({
      url,
      file: filenameFromUrl(url),
      sha256: value.sha256 || null,
      size: typeof value.size === 'number' ? value.size : null,
      targetIds: [target.id],
      source: 'release-manifest',
    });
  }
  return { entries, version, app: typeof json.app === 'string' ? json.app : null };
}

export async function resolvePlan({ text, url = '', targets, net, version, app }) {
  const kind = detectKind(text, url);
  const rows = scanLines(text, kind);
  const assignments = parseAssignments(rows, kind);
  const vars = new Vars(assignments, parseFunctions(rows, kind));
  const urlExprs = findUrlExpressions(rows, vars);
  const notes = [];
  const client = net || defaultNet();

  const appName = app || (vars.resolve('APP', { env: {} }).value || vars.resolve('SOURCE_APP', { env: {} }).value || null);

  const declared = detectTargets(rows);
  let selected = targets && targets.length ? targets : declared;
  if (!selected.length) {
    selected = [{ id: 'linux-x64', os: 'linux', arch: 'x64', variants: [] }];
    notes.push('No OS/arch tokens found in the script; defaulted to linux-x64.');
  }

  // 1. Release manifest the script reads at runtime (exact URLs, sizes and hashes).
  for (const expr of urlExprs) {
    const expanded = vars.expand(expr.expr, { env: { ...(version ? { version } : {}) } });
    if (expanded.missing.length || !/\.json(\?|$)/i.test(expanded.value)) continue;
    let json;
    try {
      json = await client.getJson(expanded.value);
    } catch {
      continue;
    }
    const manifest = manifestEntriesFrom(json, expanded.value);
    if (!manifest) continue;
    const available = new Map();
    for (const entry of manifest.entries) {
      for (const id of entry.targetIds) available.set(id, entry);
    }
    const allTargets = new Map();
    for (const t of declared) allTargets.set(t.id, t);
    for (const id of available.keys()) {
      const t = normalizeTarget(id);
      if (t && !allTargets.has(t.id)) allTargets.set(t.id, t);
    }
    const chosen = selected.filter((t) => available.has(t.id));
    if (!chosen.length) continue;
    const entries = chosen.map((t) => ({ ...available.get(t.id), targetIds: [t.id] }));
    notes.push(`Plan taken from the release manifest the script reads at runtime: ${expanded.value}`);
    if (manifest.version) notes.push(`Manifest release version: ${manifest.version}`);
    return {
      kind,
      appName: manifest.app || appName,
      declaredTargets: sortTargets([...allTargets.values()]),
      selectedTargets: chosen,
      entries,
      urlExpressions: urlExprs,
      notes,
      version: manifest.version || version || null,
    };
  }

  // 1b. A script that installs from a GitHub repository's releases: ask the API for the
  // real asset list instead of guessing file names from templates.
  const repo = detectGithubRepo(vars, urlExprs);
  if (repo && /\/releases\b/.test(text)) {
    const apiPlan = await githubReleasePlan({ repo, vars, selected, declared, text, client, version });
    if (apiPlan) return { kind, appName: apiPlan.appName || appName, notes, urlExpressions: urlExprs, ...apiPlan };
  }

  // 2. Generic: expand each URL expression per selected target.
  const byUrl = new Map();
  const assign = (url, entry, target) => {
    // A URL that names one target belongs only to that target; one that names none is shared.
    const namedBy = declared.filter((t) => matchesTarget(url, t));
    if (namedBy.length) {
      if (!namedBy.some((t) => t.id === target.id)) return; // belongs to a target that is not selected
      if (!entry.targetIds.includes(target.id)) entry.targetIds.push(target.id);
      return;
    }
    if (!entry.targetIds.includes(target.id)) entry.targetIds.push(target.id);
  };
  const pendingVersion = new Map();
  for (const target of selected) {
    const env = { os: target.os, arch: target.arch, target: target.id, ...(version ? { version } : {}) };
    for (const expr of urlExprs) {
      let expanded = vars.expand(expr.expr, { env });
      let candidate = expanded.value;
      if (expanded.missing.length) {
        const npmPkg = npmPackageFromUrl(candidate);
        if (npmPkg && !version) {
          try {
            const meta = await client.getJson(`https://registry.npmjs.org/${npmPkg.replace('/', '%2f')}/latest`);
            if (meta?.version) {
              pendingVersion.set('npm', meta.version);
              env.version = meta.version;
              expanded = vars.expand(expr.expr, { env });
              candidate = expanded.value;
              if (meta.dist?.tarball && expanded.missing.length === 0) candidate = meta.dist.tarball;
            }
          } catch {
            /* registry unreachable or package unknown */
          }
        }
        const gh = githubReleaseFromUrl(candidate);
        if (gh && expanded.missing.length && !version) {
          try {
            const release = await client.getJson(`https://api.github.com/repos/${gh.owner}/${gh.repo}/releases/latest`);
            const tag = release?.tag_name;
            if (tag) {
              env.version = String(tag);
              const asset = (release.assets || []).find((a) => matchesTarget(a.name, target));
              if (asset) {
                candidate = asset.browser_download_url;
                expanded = { value: candidate, missing: [] };
                pendingVersion.set('github', tag);
              }
            }
          } catch {
            /* api rate limited or offline */
          }
        }
      }
      if (expanded.missing.length) continue;
      if (!isArtifactUrl(candidate)) continue;
      const existing = byUrl.get(candidate);
      if (existing) {
        assign(candidate, existing, target);
      } else {
        const entry = {
          url: candidate,
          file: filenameFromUrl(candidate),
          sha256: null,
          size: null,
          targetIds: [],
          source: 'script',
        };
        assign(candidate, entry, target);
        if (entry.targetIds.length) byUrl.set(candidate, entry);
      }
    }
  }

  const entries = [...byUrl.values()];
  if (!entries.length) {
    notes.push('No download URLs could be resolved statically. Use the script-generated fetch step or edit the plan.');
  }
  if (pendingVersion.has('npm')) notes.push(`Version taken from the npm registry: ${pendingVersion.get('npm')}`);
  if (pendingVersion.has('github')) notes.push(`Tag taken from the GitHub releases API: ${pendingVersion.get('github')}`);

  const resolvedVersion = version || pendingVersion.get('npm') || pendingVersion.get('github') || declaredVersion(vars);
  if (!version && resolvedVersion && !pendingVersion.size) notes.push(`Version taken from the script: ${resolvedVersion}`);
  return {
    kind,
    appName: appName || inferAppName({ vars, entries, url }),
    declaredTargets: declared,
    selectedTargets: selected,
    entries,
    urlExpressions: urlExprs,
    notes,
    version: resolvedVersion,
  };
}
