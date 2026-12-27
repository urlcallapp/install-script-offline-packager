// Assembles the offline bundle: manifest, README, per-target installers, and the per-OS
// fetch scripts that complete the bundle when the browser cannot download a file.

import { zipBytes } from './zip.js';

export function safeName(name, fallback = 'download') {
  const base = String(name || '').split('/').pop() || fallback;
  return base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || fallback;
}

export function bundleBaseName(tool, version) {
  const name = safeName(tool || 'bundle', 'bundle').replace(/\.[A-Za-z0-9]+$/, '');
  return version ? `${name}-${safeName(version)}` : name;
}

export function layoutFor(entry) {
  const dir = entry.targetIds.length === 1 ? entry.targetIds[0] : 'shared';
  return `packages/${dir}/${safeName(entry.file)}`;
}

export function buildManifest({ tool, scriptUrl, scriptName, kind, version, targets, entries, generatedAt, release }) {
  const byTarget = new Map();
  for (const target of targets) byTarget.set(target.id, { id: target.id, os: target.os, arch: target.arch, files: [] });
  for (const entry of entries) {
    for (const id of entry.targetIds) {
      if (!byTarget.has(id)) byTarget.set(id, { id, os: id.split('-')[0], arch: id.split('-')[1], files: [] });
      byTarget.get(id).files.push({
        path: layoutFor({ ...entry, targetIds: entry.targetIds.length === 1 ? [id] : entry.targetIds }),
        url: entry.url,
        sha256: entry.sha256 || null,
        size: entry.size ?? null,
        bin: entry.bin || null,
        archive: entry.archive || null,
        status: entry.status || 'pending',
        error: entry.error || null,
      });
    }
  }
  return {
    generator: 'install-script-offline-packager',
    generatedAt: generatedAt || new Date().toISOString(),
    tool: tool || null,
    version: version || null,
    script: { url: scriptUrl || null, path: `scripts/${safeName(scriptName)}`, kind: kind || null },
    release: release || null,
    targets: [...byTarget.values()],
  };
}

function statusLine(entry) {
  if (entry.status === 'included') return 'included';
  if (entry.status === 'missing') return `MISSING (${entry.error || 'not downloaded'})`;
  return 'pending';
}

export function buildReadme(manifest, baseName) {
  const lines = [];
  lines.push('Install Script Offline Packager bundle');
  lines.push('=====================================');
  lines.push('');
  lines.push(`tool:      ${manifest.tool || 'unknown'}`);
  lines.push(`version:   ${manifest.version || 'unknown'}`);
  lines.push(`script:    ${manifest.script.url || 'unknown'}`);
  lines.push(`in bundle: ${manifest.script.path}`);
  lines.push(`generated: ${manifest.generatedAt}`);
  lines.push('');
  lines.push('Files');
  lines.push('-----');
  const missing = [];
  for (const target of manifest.targets) {
    for (const file of target.files) {
      const size = file.size ? `${(file.size / 1048576).toFixed(1)} MB` : 'size unknown';
      lines.push(`  ${file.path}`);
      lines.push(`    ${size}  ${file.sha256 ? `sha256 ${file.sha256}` : 'no checksum published'}`);
      lines.push(`    source ${file.url}`);
      lines.push(`    ${statusLine(file)}`);
      if (file.status !== 'included') missing.push(file);
    }
  }
  lines.push('');
  if (missing.length) {
    lines.push('This bundle is incomplete');
    lines.push('-------------------------');
    lines.push(`${missing.length} file(s) were not downloaded here (the host blocks browser downloads).`);
    lines.push('On a machine with internet, in this folder:');
    lines.push('  sh fetch-bundle.sh');
    lines.push('  powershell -ExecutionPolicy Bypass -File fetch-bundle.ps1');
    lines.push(`That downloads the missing files and writes ../${baseName}-offline.zip`);
    lines.push('');
  }
  lines.push('Offline install');
  lines.push('---------------');
  for (const target of manifest.targets) {
    const ext = target.os === 'windows' ? 'ps1' : 'sh';
    const files = target.files;
    if (!files.length) continue;
    if (target.os === 'windows') {
      lines.push(`  ${target.id}: powershell -ExecutionPolicy Bypass -File install-${target.id}.ps1`);
    } else {
      lines.push(`  ${target.id}: sh install-${target.id}.sh [destination directory]`);
    }
    for (const file of files) {
      lines.push(`    needs ${file.path}${file.bin ? ` -> ${file.bin}` : ''}`);
    }
  }
  lines.push('');
  lines.push('How the install works');
  lines.push('---------------------');
  lines.push('Run install-<target>.sh with no arguments: it verifies every package, puts a curl and');
  lines.push('wget shim first on PATH that answers from this bundle by exact URL, and then runs the');
  lines.push('original install script. The script keeps its own logic, checksum checks and');
  lines.push('post-install steps; only its downloads come from the bundle. Nothing reaches the');
  lines.push('network, and a URL the bundle does not carry fails loudly instead of being faked.');
  lines.push('');
  lines.push('On Windows run install-<target>.ps1 the same way: it verifies the packages, dot-sources');
  lines.push('shim\\offline-shim.ps1, which answers Invoke-WebRequest, curl and wget from this bundle,');
  lines.push('and then runs the original .ps1. A script that calls curl.exe by its full name, or talks');
  lines.push('to the network through something else, is not intercepted: it will try the network and');
  lines.push('fail loudly offline instead of pretending.');
  lines.push('');
  lines.push('install-<target>.sh --copy-only [DIR] or install-<target>.ps1 -CopyOnly [-Dest DIR]');
  lines.push('skips the script and copies the packaged binaries instead (default ~/.local/bin on');
  lines.push('POSIX, %LOCALAPPDATA%\\Programs\\<tool> on Windows). Use it when the tool has no install');
  lines.push('path this bundle can satisfy.');
  lines.push('');
  lines.push('What this bundle does not do');
  lines.push('----------------------------');
  lines.push('- It cannot make a script install something the release does not ship. If the script');
  lines.push('  wants a package kind that is missing here (openshell v0.1.14 publishes no .deb or');
  lines.push('  .rpm), the script stops with its own error and --copy-only is the honest outcome.');
  lines.push('- Steps that need the network after the download (service registration, license');
  lines.push('  checks) still need the network.');
  lines.push('- Packages the original script picks at runtime for CPU or libc variants');
  lines.push('  (baseline, musl) are only included when you selected those targets.');
  lines.push('');
  return lines.join('\n');
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Archive kind from the file name, for bundles built without inspecting the archive.
function archiveKind(path) {
  const p = (path || '').toLowerCase();
  if (/\.(tgz|tar\.gz)$/.test(p)) return 'tgz';
  if (/\.tar$/.test(p)) return 'tar';
  if (/\.zip$/.test(p)) return 'zip';
  return null;
}

function extractCommand(kind, pkgExpr, tmpExpr) {
  if (kind === 'tgz' || kind === 'tar') return `tar -xf ${pkgExpr} -C ${tmpExpr}`;
  if (kind === 'zip') return `(unzip -q -o ${pkgExpr} -d ${tmpExpr} || python3 -m zipfile -e ${pkgExpr} ${tmpExpr})`;
  return '';
}


// A shim for curl and wget that answers from the bundle instead of the network. The original
// install script keeps its own logic, checksum checks and post-install steps; only its downloads
// are redirected, by exact URL, to the files this bundle already carries.
function buildShimCurl() {
  return `#!/bin/sh
# Offline shim for curl: serves files from this bundle instead of the network.
set -u
map=\${OFFLINE_BUNDLE_MAP:-}
root=\${OFFLINE_BUNDLE_ROOT:-}
out=""; url=""; remote=0; fmt=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o|--output) out=\${2:-}; shift 2; continue;;
    -o?*) out=\${1#-o}; shift; continue;;
    --output=*) out=\${1#--output=}; shift; continue;;
    -O|--remote-name) remote=1; shift; continue;;
    -w|--write-out) fmt=\${2:-}; shift 2; continue;;
    -w?*) fmt=\${1#-w}; shift; continue;;
    --write-out=*) fmt=\${1#--write-out=}; shift; continue;;
    http://*|https://*) [ -n "$url" ] || url=$1; shift; continue;;
    *) shift; continue;;
  esac
done
[ -n "$url" ] || { echo "offline curl: no URL in arguments" >&2; exit 2; }
rel=""; eff=""
if [ -n "$map" ] && [ -f "$map" ]; then
  rel=$(awk -F'\t' -v u="$url" '$1==u {print $2; exit}' "$map")
  eff=$(awk -F'\t' -v u="$url" '$1==u {print $3; exit}' "$map")
  if [ -z "$rel" ]; then
    base=\${url%%\\?*}; base=\${base##*/}
    rel=$(awk -F'\t' -v b="$base" '{n=$2; sub(/.*\\//,"",n); if (n==b) {print $2; exit}}' "$map")
  fi
fi
[ -n "$rel" ] || { echo "offline bundle has no file for $url" >&2; exit 22; }
[ -n "$eff" ] || eff="$url"
if [ -n "$fmt" ]; then
  case "$fmt" in
    *%{url_effective}*) printf '%s\n' "$eff";;
  esac
fi
[ "$rel" = "-" ] && exit 0
src="$root/$rel"
[ -f "$src" ] || { echo "offline bundle is missing $rel" >&2; exit 22; }
if [ "$remote" = "1" ] && [ -z "$out" ]; then out=\${src##*/}; fi
if [ "$out" = "/dev/null" ]; then exit 0; fi
if [ -n "$out" ] && [ "$out" != "-" ]; then
  cp "$src" "$out" || exit 23
else
  cat "$src" || exit 23
fi
exit 0
`;
}

function buildShimWget() {
  return `#!/bin/sh
# Offline shim for wget: serves files from this bundle instead of the network.
set -u
map=\${OFFLINE_BUNDLE_MAP:-}
root=\${OFFLINE_BUNDLE_ROOT:-}
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -O|--output-document) out=\${2:-}; shift 2; continue;;
    -O?*) out=\${1#-O}; shift; continue;;
    --output-document=*) out=\${1#--output-document=}; shift; continue;;
    http://*|https://*) [ -n "$url" ] || url=$1; shift; continue;;
    *) shift; continue;;
  esac
done
[ -n "$url" ] || { echo "offline wget: no URL in arguments" >&2; exit 2; }
rel=""
if [ -n "$map" ] && [ -f "$map" ]; then
  rel=$(awk -F'\t' -v u="$url" '$1==u {print $2; exit}' "$map")
  if [ -z "$rel" ]; then
    base=\${url%%\\?*}; base=\${base##*/}
    rel=$(awk -F'\t' -v b="$base" '{n=$2; sub(/.*\\//,"",n); if (n==b) {print $2; exit}}' "$map")
  fi
fi
[ -n "$rel" ] || { echo "offline bundle has no file for $url" >&2; exit 22; }
src="$root/$rel"
[ -f "$src" ] || { echo "offline bundle is missing $rel" >&2; exit 22; }
if [ -n "$out" ] && [ "$out" != "-" ]; then
  cp "$src" "$out" || exit 23
else
  cat "$src" || exit 23
fi
exit 0
`;
}

// url<TAB>bundle-relative path, one line per downloaded file.
function buildUrlMap(manifest) {
  const lines = [];
  const seen = new Set();
  for (const target of manifest.targets || []) {
    for (const file of target.files || []) {
      if (!file.url || seen.has(file.url)) continue;
      seen.add(file.url);
      lines.push(`${file.url}\t${file.path}\t`);
    }
  }
  const release = manifest.release;
  if (release && release.repo && release.tag) {
    // A script that resolves "latest" by following a redirect gets the tag this bundle was built
    // from, so the offline run installs the same version the bundle carries.
    const latest = `https://github.com/${release.repo}/releases/latest`;
    if (!seen.has(latest)) {
      lines.push(`${latest}\t-\thttps://github.com/${release.repo}/releases/tag/${release.tag}`);
    }
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export function buildShInstaller({ target, files, tool, version, baseName, scriptName }) {
  const script = scriptName || 'scripts/install.sh';
  // The run mode only makes sense for a script this shell can execute.
  const runScript = /\.sh$/i.test(script) || !/\.[A-Za-z0-9]+$/.test(script);
  const L = [];
  L.push('#!/bin/sh');
  L.push(`# Offline installer: ${tool || 'tool'} ${version || ''} for ${target.id}`);
  L.push(`# Generated by Install Script Offline Packager from ${baseName}. No network access.`);
  L.push('#');
  L.push('# Default: verify the packages, then run the original install script with curl and wget');
  L.push('#          shimmed to serve these files, so the script does its real install offline.');
  L.push('# --copy-only: skip the script and copy the packaged binaries into DEST instead.');
  L.push('set -eu');
  L.push('HERE=$(cd "$(dirname "$0")" && pwd)');
  L.push('MODE=install');
  L.push('DEST=""');
  L.push('usage() {');
  L.push('  echo "usage: $0 [--dest DIR] [--copy-only] [DIR]"');
  L.push('  echo "  default     run the original install script offline, downloads served from this bundle"');
  L.push('  echo "  --copy-only copy the packaged binaries into DIR (default ~/.local/bin)"');
  L.push('}');
  L.push('while [ $# -gt 0 ]; do');
  L.push('  case "$1" in');
  L.push('    --copy-only) MODE=copy; shift;;');
  L.push('    --dest) DEST=${2:-}; shift 2;;');
  L.push('    --dest=*) DEST=${1#--dest=}; shift;;');
  L.push('    -h|--help) usage; exit 0;;');
  L.push('    *) DEST=$1; shift;;');
  L.push('  esac');
  L.push('done');
  L.push('DEST=${DEST:-${XDG_BIN_HOME:-$HOME/.local/bin}}');
  L.push(`RUN_SCRIPT=${runScript ? 1 : 0}`);
  if (!runScript) {
    L.push('if [ "$MODE" = install ]; then');
    L.push('  echo "this bundle carries a PowerShell script, so this shell installer copies the packaged binaries instead" >&2');
    L.push('  MODE=copy');
    L.push('fi');
  }
  L.push('sha256_of() {');
  L.push('  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d" " -f1');
  L.push('  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d" " -f1');
  L.push('  else echo ""; fi');
  L.push('}');
  L.push('check() {');
  L.push('  p="$1"; want="$2"');
  L.push('  [ -f "$p" ] || { echo "missing file: $p" >&2; exit 1; }');
  L.push('  [ -n "$want" ] || { echo "warning: no checksum published for $p" >&2; return 0; }');
  L.push('  got=$(sha256_of "$p")');
  L.push('  [ -n "$got" ] || { echo "warning: no SHA-256 tool available; skipping check of $p" >&2; return 0; }');
  L.push('  [ "$got" = "$want" ] || { echo "checksum mismatch: $p" >&2; echo " expected $want" >&2; echo " got      $got" >&2; exit 1; }');
  L.push('}');
  L.push('tmp=$(mktemp -d 2>/dev/null || mktemp -d -t offline)');
  L.push('trap \'rm -rf "$tmp"\' EXIT INT TERM');
  L.push('');
  L.push('# every package first, so a bad bundle fails before anything runs');
  for (const file of files) {
    L.push(`check "$HERE/${file.path}" ${shQuote(file.sha256 || '')}`);
  }
  L.push('');
  L.push('if [ "$MODE" = copy ]; then');
  L.push('  mkdir -p "$DEST"');
  const installable = files.filter((f) => !/\.(txt|sha256|sha512|sig|asc|json)$/i.test(f.path));
  for (const file of installable.length ? installable : files) {
    const pkg = `"$HERE/${file.path}"`;
    const kind = file.archive || archiveKind(file.path) || 'raw';
    L.push(`  # ${file.path}`);
    if (kind === 'raw') {
      const name = safeName((file.bin || file.path).split('/').pop());
      L.push(`  cp ${pkg} "$DEST/${name}"`);
      L.push(`  chmod 755 "$DEST/${name}"`);
      L.push(`  echo "copied: $DEST/${name}"`);
      continue;
    }
    L.push('  rm -rf "$tmp"/* 2>/dev/null || true');
    L.push(`  ${extractCommand(kind, pkg, '"$tmp"')}`);
    if (file.bin) {
      const name = safeName(file.bin.split('/').pop());
      L.push(`  cp "$tmp/${file.bin}" "$DEST/${name}"`);
      L.push(`  chmod 755 "$DEST/${name}"`);
      L.push(`  echo "copied: $DEST/${name}"`);
    } else {
      // A component release can carry several binaries in one archive; take them all.
      L.push('  found=0');
      L.push('  for src in $(find "$tmp" -type f -perm -u+x ! -name "*.sh" ! -name "*.bat" ! -name "*.cmd" ! -name "*.ps1" 2>/dev/null); do');
      L.push('    cp "$src" "$DEST/$(basename "$src")"');
      L.push('    chmod 755 "$DEST/$(basename "$src")"');
      L.push('    echo "copied: $DEST/$(basename "$src")"');
      L.push('    found=1');
      L.push('  done');
      L.push('  if [ "$found" = 0 ]; then');
      L.push('    echo "no executable found in the package" >&2; exit 1');
      L.push('  fi');
    }
  }
  L.push('  echo "copied the packaged binaries to $DEST; nothing was installed by the original script"');
  L.push('  exit 0');
  L.push('fi');
  L.push('');
  L.push(`script="$HERE/${script}"`);
  L.push('if [ ! -f "$script" ]; then');
  L.push('  echo "the bundle does not carry the original install script" >&2');
  L.push('  echo "use --copy-only to copy the packaged binaries instead" >&2');
  L.push('  exit 1');
  L.push('fi');
  L.push('mkdir -p "$tmp/shim"');
  L.push('cp "$HERE/shim/curl" "$tmp/shim/curl"');
  L.push('cp "$HERE/shim/wget" "$tmp/shim/wget"');
  L.push('chmod 755 "$tmp/shim/curl" "$tmp/shim/wget"');
  L.push('OFFLINE_BUNDLE_ROOT=$HERE');
  L.push('OFFLINE_BUNDLE_MAP=$HERE/shim/urls.tsv');
  L.push('export OFFLINE_BUNDLE_ROOT OFFLINE_BUNDLE_MAP');
  L.push('PATH="$tmp/shim:$PATH"');
  L.push('export PATH');
  L.push('echo "running the original install script offline: ${script#$HERE/}"');
  L.push('echo "downloads are served from this bundle; nothing reaches the network"');
  L.push('if command -v bash >/dev/null 2>&1; then RUNNER=bash; else RUNNER=sh; fi');
  L.push('if "$RUNNER" "$script"; then');
  L.push('  echo "the install script finished"');
  L.push('else');
  L.push('  echo "the original script stopped with an error; nothing was faked" >&2');
  L.push('  echo "if this tool cannot run unattended, copy the binaries instead: sh $0 --copy-only \\"$DEST\\"" >&2');
  L.push('  exit 1');
  L.push('fi');
  L.push('');
  return L.join('\n');
}

function buildPsShim() {
  return `# Offline shim for PowerShell install scripts: answers the download commands a script uses
# from the files in this bundle instead of the network. Dot-sourced by install-<target>.ps1.
$script:OfflineRoot = $env:OFFLINE_BUNDLE_ROOT
$script:OfflineMap = @{}
$script:OfflineEffective = @{}
if ($env:OFFLINE_BUNDLE_MAP -and (Test-Path -LiteralPath $env:OFFLINE_BUNDLE_MAP)) {
  foreach ($line in Get-Content -LiteralPath $env:OFFLINE_BUNDLE_MAP) {
    $parts = $line -split "\`t"
    if ($parts.Count -ge 2 -and $parts[0]) {
      $script:OfflineMap[$parts[0]] = $parts[1]
      if ($parts.Count -ge 3 -and $parts[2]) { $script:OfflineEffective[$parts[0]] = $parts[2] }
    }
  }
}

function Get-OfflineBundleRelative($Uri) {
  $u = [string]$Uri
  if ($script:OfflineMap.ContainsKey($u)) { return $script:OfflineMap[$u] }
  $base = ($u -split '\\?')[0].Split('/')[-1]
  foreach ($key in $script:OfflineMap.Keys) {
    if ($key.Split('/')[-1] -eq $base) { return $script:OfflineMap[$key] }
  }
  throw "offline bundle has no file for $u"
}

function Save-OfflineBundleFile($Uri, $OutFile) {
  $rel = Get-OfflineBundleRelative $Uri
  if ($rel -eq '-') { return $null }
  $src = Join-Path $script:OfflineRoot $rel
  if (-not (Test-Path -LiteralPath $src)) { throw "offline bundle is missing $rel" }
  if ($OutFile) { Copy-Item -LiteralPath $src -Destination $OutFile -Force; return $null }
  return $src
}

function Invoke-WebRequest {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true, Position = 0)][string]$Uri,
    [string]$OutFile,
    [switch]$UseBasicParsing,
    [hashtable]$Headers,
    [string]$Method,
    [switch]$PassThru,
    [Parameter(ValueFromRemainingArguments = $true)]$Rest
  )
  $src = Save-OfflineBundleFile $Uri $OutFile
  if ($OutFile) { return }
  $content = ''
  if ($src) { $content = Get-Content -LiteralPath $src -Raw }
  $effective = $Uri
  if ($script:OfflineEffective.ContainsKey([string]$Uri)) { $effective = $script:OfflineEffective[[string]$Uri] }
  [pscustomobject]@{
    StatusCode = 200
    StatusDescription = 'OK'
    Content = $content
    RawContent = $content
    BaseResponse = [pscustomobject]@{ ResponseUri = $effective; StatusCode = 200 }
    Headers = @{}
  }
}

function curl {
  [CmdletBinding()]
  param([Parameter(ValueFromRemainingArguments = $true)]$Args)
  $out = $null
  $fmt = $null
  $url = $null
  $i = 0
  while ($i -lt $Args.Count) {
    $a = [string]$Args[$i]
    switch -Regex ($a) {
      '^(-o|--output)$' { $out = [string]$Args[$i + 1]; $i += 2; continue }
      '^(-o)(.+)$' { $out = $a.Substring(2); $i += 1; continue }
      '^--output=(.+)$' { $out = $a.Substring(9); $i += 1; continue }
      '^(-O|--remote-name)$' { $out = ''; $i += 1; continue }
      '^(-w|--write-out)$' { $fmt = [string]$Args[$i + 1]; $i += 2; continue }
      '^(-w)(.+)$' { $fmt = $a.Substring(2); $i += 1; continue }
      '^--write-out=(.+)$' { $fmt = $a.Substring(12); $i += 1; continue }
      '^(https?)://' { if (-not $url) { $url = $a }; $i += 1; continue }
      default { $i += 1; continue }
    }
  }
  if (-not $url) { throw 'offline curl: no URL in arguments' }
  if ($null -eq $out) {
    # no -o and no -O: like curl, write the body to stdout
    $src = Save-OfflineBundleFile $url $null
    if ($src) { Get-Content -LiteralPath $src -Raw }
    if ($fmt -and $fmt -match '%\\{url_effective\\}') {
      $effective = $url
      if ($script:OfflineEffective.ContainsKey($url)) { $effective = $script:OfflineEffective[$url] }
      Write-Output $effective
    }
    return
  }
  if ($out -eq '') { $out = ($url -split '\\?')[0].Split('/')[-1] }
  $null = Save-OfflineBundleFile $url $out
  if ($fmt -and $fmt -match '%\\{url_effective\\}') {
    $effective = $url
    if ($script:OfflineEffective.ContainsKey($url)) { $effective = $script:OfflineEffective[$url] }
    Write-Output $effective
  }
}

function wget {
  [CmdletBinding()]
  param([Parameter(ValueFromRemainingArguments = $true)]$Args)
  $out = $null
  $url = $null
  $i = 0
  while ($i -lt $Args.Count) {
    $a = [string]$Args[$i]
    switch -Regex ($a) {
      '^(-O|--output-document)$' { $out = [string]$Args[$i + 1]; $i += 2; continue }
      '^(-O)(.+)$' { $out = $a.Substring(2); $i += 1; continue }
      '^--output-document=(.+)$' { $out = $a.Substring(18); $i += 1; continue }
      '^(https?)://' { if (-not $url) { $url = $a }; $i += 1; continue }
      default { $i += 1; continue }
    }
  }
  if (-not $url) { throw 'offline wget: no URL in arguments' }
  if ($null -eq $out) {
    $src = Save-OfflineBundleFile $url $null
    if ($src) { Get-Content -LiteralPath $src -Raw }
    return
  }
  $null = Save-OfflineBundleFile $url $out
}

# Windows PowerShell aliases curl, wget and iwr to Invoke-WebRequest, and an alias beats a
# function of the same name, so drop them before the functions above take over.
foreach ($name in 'curl', 'wget', 'iwr') {
  if (Get-Alias -Name $name -ErrorAction SilentlyContinue) { Remove-Item -Path "Alias:$name" -Force }
}
`;
}

export function buildPsInstaller({ target, files, tool, version, baseName, scriptName }) {
  const script = scriptName || 'scripts/install.ps1';
  const runScript = /\.ps1$/i.test(script);
  const L = [];
  L.push(`# Offline installer: ${tool || 'tool'} ${version || ''} for ${target.id}`);
  L.push(`# Generated by Install Script Offline Packager from ${baseName}. No network access.`);
  L.push('#');
  L.push('# Default: verify the packages, then run the original install script with its download');
  L.push('#          commands answered from this bundle, so the script does its real install offline.');
  L.push('# -CopyOnly: skip the script and copy the packaged binaries into -Dest instead.');
  L.push(`param([string]$Dest = "$env:LOCALAPPDATA\\Programs\\${safeName(tool || 'tool', 'tool').replace(/\.exe$/i, '')}", [switch]$CopyOnly)`);
  L.push('$ErrorActionPreference = "Stop"');
  L.push('$here = Split-Path -Parent $MyInvocation.MyCommand.Path');
  L.push(`$RunScript = ${runScript ? 1 : 0}`);
  L.push(`$scriptPath = Join-Path $here ${psQuote(script.replace(/\//g, '\\'))}`);
  L.push('function Confirm-BundleFile($path, $want) {');
  L.push('  if (-not (Test-Path -LiteralPath $path)) { throw "missing file: $path" }');
  L.push('  if (-not $want) { Write-Warning "no checksum published for $path"; return }');
  L.push('  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower()');
  L.push('  if ($got -ne $want.ToLower()) { throw "checksum mismatch: $path`n expected $want`n got      $got" }');
  L.push('}');
  L.push('$tmp = Join-Path $env:TEMP ("offline-" + [guid]::NewGuid().ToString("N"))');
  L.push('New-Item -ItemType Directory -Force -Path $tmp | Out-Null');
  L.push('try {');
  L.push('  # every package first, so a bad bundle fails before anything runs');
  for (const file of files) {
    const pkg = `(Join-Path $here ${psQuote(file.path.replace(/\//g, '\\'))})`;
    L.push(`  Confirm-BundleFile ${pkg} ${psQuote(file.sha256 || '')}`);
  }
  L.push('  if (-not $CopyOnly -and $RunScript -eq 1) {');
  L.push('    if (-not (Test-Path -LiteralPath $scriptPath)) { throw "the bundle does not carry the original install script" }');
  L.push('    $env:OFFLINE_BUNDLE_ROOT = $here');
  L.push('    $env:OFFLINE_BUNDLE_MAP = Join-Path $here "shim\\urls.tsv"');
  L.push('    . (Join-Path $here "shim\\offline-shim.ps1")');
  L.push('    Write-Host "running the original install script offline: $scriptPath"');
  L.push('    Write-Host "downloads are served from this bundle; nothing reaches the network"');
  L.push('    try {');
  L.push('      & $scriptPath');
  L.push('      Write-Host "the install script finished"');
  L.push('    } catch {');
  L.push('      Write-Host "the original script stopped with an error: $($_.Exception.Message)"');
  L.push('      Write-Host "if this tool cannot run unattended, copy the binaries instead: -CopyOnly -Dest <dir>"');
  L.push('      throw');
  L.push('    }');
  L.push('    return');
  L.push('  }');
  if (!runScript) {
    L.push('  if (-not $CopyOnly) {');
    L.push('    Write-Host "this bundle carries a shell script, so this PowerShell installer copies the packaged binaries instead"');
    L.push('  }');
  }
  L.push('  New-Item -ItemType Directory -Force -Path $Dest | Out-Null');
  for (const file of files) {
    const pkg = `(Join-Path $here ${psQuote(file.path.replace(/\//g, '\\'))})`;
    const kind = file.archive || archiveKind(file.path) || 'raw';
    const binName = file.bin ? safeName(file.bin.split('/').pop()) : null;
    if (kind === 'raw') {
      const name = safeName((file.bin || file.path).split('/').pop());
      L.push(`  Copy-Item ${pkg} (Join-Path $Dest ${psQuote(name)}) -Force`);
      L.push(`  Write-Host "copied: $Dest\\${name}"`);
      continue;
    }
    L.push(`  # ${file.path}`);
    if (kind === 'zip') {
      L.push(`  Expand-Archive -LiteralPath ${pkg} -DestinationPath $tmp -Force`);
    } else {
      L.push(`  & "$env:SystemRoot\\System32\\tar.exe" -xf ${pkg} -C $tmp`);
      L.push('  if ($LASTEXITCODE -ne 0) { throw "tar failed for the package" }');
    }
    if (binName) {
      L.push(`  Copy-Item (Join-Path $tmp ${psQuote(file.bin.replace(/\//g, '\\'))}) (Join-Path $Dest ${psQuote(binName)}) -Force`);
      L.push(`  Write-Host "copied: $Dest\\${binName}"`);
    } else {
      L.push('  $found = Get-ChildItem -LiteralPath $tmp -Recurse -File -Filter *.exe');
      L.push('  if (-not $found) { throw "no executable found in the package" }');
      L.push('  foreach ($exe in $found) { Copy-Item $exe.FullName (Join-Path $Dest $exe.Name) -Force; Write-Host "copied: $Dest\\$($exe.Name)" }');
    }
  }
  L.push('  Write-Host "copied the packaged binaries to $Dest; the original script was not run"');
  L.push('} finally {');
  L.push('  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue');
  L.push('}');
  L.push('');
  return L.join('\n');
}

function allFiles(manifest) {
  const seen = new Map();
  for (const target of manifest.targets) {
    for (const file of target.files) if (!seen.has(file.path)) seen.set(file.path, file);
  }
  return [...seen.values()];
}

export function buildFetchSh(manifest, baseName) {
  const files = allFiles(manifest);
  const lines = [];
  lines.push('#!/bin/sh');
  lines.push(`# Completes the ${baseName} offline bundle: downloads any package file that is missing,`);
  lines.push('# verifies its SHA-256, then writes the full ZIP next to this folder.');
  lines.push('set -eu');
  lines.push('HERE=$(cd "$(dirname "$0")" && pwd)');
  lines.push(`OUT="$HERE/../${baseName}-offline.zip"`);
  lines.push('sha256_of() {');
  lines.push('  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d" " -f1');
  lines.push('  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d" " -f1');
  lines.push('  else echo ""; fi');
  lines.push('}');
  lines.push('fetch_file() {');
  lines.push('  _url="$1"; _out="$2"');
  lines.push('  if command -v curl >/dev/null 2>&1; then curl -fL --retry 3 --retry-delay 2 -o "$_out" "$_url"');
  lines.push('  elif command -v wget >/dev/null 2>&1; then wget -O "$_out" "$_url"');
  lines.push('  else echo "curl or wget is required" >&2; exit 1; fi');
  lines.push('}');
  lines.push('get() {');
  lines.push('  _path="$1"; _url="$2"; _want="$3"');
  lines.push('  _dest="$HERE/$_path"');
  lines.push('  mkdir -p "$(dirname "$_dest")"');
  lines.push('  if [ -f "$_dest" ]; then');
  lines.push('    _got=$(sha256_of "$_dest")');
  lines.push('    if [ -z "$_want" ] || [ "$_got" = "$_want" ]; then echo "present  $_path"; return 0; fi');
  lines.push('    echo "checksum mismatch on the existing file, fetching again: $_path"');
  lines.push('  fi');
  lines.push('  echo "fetching $_url"');
  lines.push('  fetch_file "$_url" "$_dest.part"');
  lines.push('  mv "$_dest.part" "$_dest"');
  lines.push('  _got=$(sha256_of "$_dest")');
  lines.push('  if [ -n "$_want" ] && [ -n "$_got" ] && [ "$_got" != "$_want" ]; then');
  lines.push('    echo "checksum mismatch: $_path" >&2; exit 1');
  lines.push('  fi');
  lines.push('}');
  lines.push('');
  for (const file of files) {
    lines.push(`get ${shQuote(file.path)} ${shQuote(file.url)} ${shQuote(file.sha256 || '')}`);
  }
  lines.push('');
  lines.push('missing=0');
  for (const file of files) {
    lines.push(`[ -f "$HERE/${file.path}" ] || { echo "still missing: ${file.path}" >&2; missing=1; }`);
  }
  lines.push('[ "$missing" = "0" ] || { echo "bundle incomplete" >&2; exit 1; }');
  lines.push('');
  lines.push('rm -f "$OUT"');
  lines.push('name=$(basename "$HERE")');
  lines.push('if command -v zip >/dev/null 2>&1; then');
  lines.push('  (cd "$HERE/.." && zip -qr "$OUT" "$name")');
  lines.push('elif command -v python3 >/dev/null 2>&1; then');
  lines.push('  (cd "$HERE/.." && python3 -m zipfile -c "$OUT" "$name")');
  lines.push('else');
  lines.push('  echo "zip or python3 is required to write the archive" >&2; exit 1');
  lines.push('fi');
  lines.push('echo "bundle: $OUT"');
  lines.push('');
  return lines.join('\n');
}

export function buildFetchPs1(manifest, baseName) {
  const files = allFiles(manifest);
  const lines = [];
  lines.push(`# Completes the ${baseName} offline bundle on Windows: downloads any package file that is`);
  lines.push('# missing, verifies its SHA-256, then writes the full ZIP next to this folder.');
  lines.push('$ErrorActionPreference = "Stop"');
  lines.push('$ProgressPreference = "SilentlyContinue"');
  lines.push('try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}');
  lines.push('$here = Split-Path -Parent $MyInvocation.MyCommand.Path');
  lines.push(`$out = Join-Path (Split-Path -Parent $here) "${baseName}-offline.zip"`);
  lines.push('function Get-Sha256($path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower() }');
  lines.push('function Save-Download($url, $target) {');
  lines.push('  if (Get-Command curl.exe -ErrorAction SilentlyContinue) {');
  lines.push('    & curl.exe -fL --retry 3 --retry-delay 2 -o $target $url');
  lines.push('    if ($LASTEXITCODE -ne 0) { throw "download failed (curl exit $LASTEXITCODE): $url" }');
  lines.push('    return');
  lines.push('  }');
  lines.push('  try { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $target }');
  lines.push('  catch { throw "download failed: $url - $($_.Exception.Message)" }');
  lines.push('}');
  lines.push('function Get-BundleFile($rel, $url, $want) {');
  lines.push('  $dest = Join-Path $here $rel');
  lines.push('  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null');
  lines.push('  if (Test-Path -LiteralPath $dest) {');
  lines.push('    if (-not $want -or (Get-Sha256 $dest) -eq $want.ToLower()) { Write-Host "present  $rel"; return }');
  lines.push('    Write-Host "checksum mismatch on the existing file, fetching again: $rel"');
  lines.push('  }');
  lines.push('  Write-Host "fetching $url"');
  lines.push('  Save-Download $url "$dest.part"');
  lines.push('  Move-Item -LiteralPath "$dest.part" -Destination $dest -Force');
  lines.push('  if ($want -and (Get-Sha256 $dest) -ne $want.ToLower()) { throw "checksum mismatch: $rel" }');
  lines.push('}');
  for (const file of files) {
    lines.push(`Get-BundleFile ${psQuote(file.path.replace(/\//g, '\\'))} ${psQuote(file.url)} ${psQuote(file.sha256 || '')}`);
  }
  lines.push('foreach ($f in @(');
  for (const file of files) lines.push(`  ${psQuote(file.path.replace(/\//g, '\\'))},`);
  lines.push(')) { if (-not (Test-Path -LiteralPath (Join-Path $here $f))) { throw "still missing: $f" } }');
  lines.push('if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force }');
  lines.push('Compress-Archive -Path $here -DestinationPath $out -CompressionLevel Optimal');
  lines.push('Write-Host "bundle: $out"');
  lines.push('');
  return lines.join('\n');
}

export function buildBundleFiles({ manifest, baseName, scriptBytes, scriptName, entries }) {
  // Everything sits under one top-level folder so the ZIP unpacks cleanly next to nothing else.
  const at = (name) => `${baseName}/${name}`;
  const files = [];
  const encoder = new TextEncoder();
  files.push({ name: at('manifest.json'), data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) });
  files.push({ name: at('README.txt'), data: encoder.encode(buildReadme(manifest, baseName)) });
  if (scriptBytes && scriptName) files.push({ name: at(manifest.script.path), data: scriptBytes });
  for (const entry of entries) {
    if (entry.status !== 'included' || !entry.bytes) continue;
    files.push({ name: at(layoutFor(entry)), data: entry.bytes });
  }
  for (const target of manifest.targets) {
    if (!target.files.length) continue;
    if (target.os === 'windows') {
      files.push({ name: at(`install-${target.id}.ps1`), data: encoder.encode(buildPsInstaller({ target, files: target.files, tool: manifest.tool, version: manifest.version, baseName, scriptName: manifest.script && manifest.script.path })) });
    } else {
      files.push({ name: at(`install-${target.id}.sh`), data: encoder.encode(buildShInstaller({ target, files: target.files, tool: manifest.tool, version: manifest.version, baseName, scriptName: manifest.script && manifest.script.path })) });
    }
  }
  // Always present: with an empty map the shim still fails loudly for anything the script asks for.
  files.push({ name: at('shim/curl'), data: encoder.encode(buildShimCurl()) });
  files.push({ name: at('shim/wget'), data: encoder.encode(buildShimWget()) });
  files.push({ name: at('shim/urls.tsv'), data: encoder.encode(buildUrlMap(manifest)) });
  files.push({ name: at('shim/offline-shim.ps1'), data: encoder.encode(buildPsShim()) });
  files.push({ name: at('fetch-bundle.sh'), data: encoder.encode(buildFetchSh(manifest, baseName)) });
  files.push({ name: at('fetch-bundle.ps1'), data: encoder.encode(buildFetchPs1(manifest, baseName)) });
  return files;
}

function base64Lines(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return b64.replace(/(.{76})/g, '$1\n');
}

// One script that builds the whole bundle: it carries the bundle skeleton inside itself,
// downloads the packages, verifies every checksum and writes <name>-offline.zip.
// The installers are per target: a Windows target gets install-<id>.ps1, every other target
// install-<id>.sh, whichever shell built the bundle. Say exactly what to run for each one.
function installHints(manifest) {
  const out = [];
  for (const target of manifest.targets || []) {
    if (!target.files || !target.files.length) continue;
    if (target.os === 'windows') {
      out.push(`  ${target.id}: powershell -ExecutionPolicy Bypass -File {DIR}/install-${target.id}.ps1`);
    } else {
      out.push(`  ${target.id}: sh {DIR}/install-${target.id}.sh [destination directory]`);
    }
  }
  return out;
}

export async function buildMakeSh({ manifest, baseName, scriptBytes, scriptName, entries }) {
  const skeletonManifest = {
    ...manifest,
    targets: manifest.targets.map((t) => ({ ...t, files: t.files.map((f) => ({ ...f, status: 'included', error: null })) })),
  };
  const kit = buildBundleFiles({
    manifest: skeletonManifest,
    baseName,
    scriptBytes,
    scriptName,
    entries: entries.map((e) => ({ ...e, status: 'missing', bytes: null })),
  });
  const kitZip = await zipBytes(kit);
  const files = allFiles(manifest);
  const lines = [];
  lines.push('#!/bin/sh');
  lines.push(`# Builds the ${baseName} offline bundle next to this script.`);
  lines.push('# 1. unpacks the bundle skeleton it carries, 2. downloads every package,');
  lines.push('# 3. verifies each SHA-256, 4. writes ' + baseName + '-offline.zip');
  lines.push('# Requires curl or wget, and one of unzip / python3 / tar.');
  lines.push('set -eu');
  lines.push('HERE=$(cd "$(dirname "$0")" && pwd)');
  lines.push(`DIR="$HERE/${baseName}"`);
  lines.push(`OUT="$HERE/${baseName}-offline.zip"`);
  lines.push('KIT="$HERE/.kit.zip"');
  lines.push('if [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then');
  lines.push('  echo "already exists: $DIR (move it away to rebuild)" >&2; exit 1');
  lines.push('fi');
  lines.push('mkdir -p "$DIR"');
  lines.push('echo "unpacking the bundle skeleton"');
  lines.push("awk '/^__PAYLOAD__$/{f=1;next}/^__END__$/{f=0}f' \"$0\" | \\");
  lines.push('  { base64 --decode 2>/dev/null || base64 -D 2>/dev/null || openssl base64 -d -A; } > "$KIT"');
  lines.push('if command -v unzip >/dev/null 2>&1; then unzip -q -o "$KIT" -d "$HERE"');
  lines.push('elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$KIT" "$HERE"');
  lines.push('else tar -xf "$KIT" -C "$HERE"; fi');
  lines.push('rm -f "$KIT"');
  lines.push('sha256_of() {');
  lines.push('  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d" " -f1');
  lines.push('  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d" " -f1');
  lines.push('  else echo ""; fi');
  lines.push('}');
  lines.push('fetch_file() {');
  lines.push('  _url="$1"; _out="$2"');
  lines.push('  if command -v curl >/dev/null 2>&1; then curl -fL --retry 3 --retry-delay 2 -o "$_out" "$_url"');
  lines.push('  elif command -v wget >/dev/null 2>&1; then wget -O "$_out" "$_url"');
  lines.push('  else echo "curl or wget is required" >&2; exit 1; fi');
  lines.push('}');
  lines.push('get() {');
  lines.push('  _path="$1"; _url="$2"; _want="$3"');
  lines.push('  _dest="$DIR/$_path"');
  lines.push('  mkdir -p "$(dirname "$_dest")"');
  lines.push('  echo "fetching $_path"');
  lines.push('  fetch_file "$_url" "$_dest.part"');
  lines.push('  mv "$_dest.part" "$_dest"');
  lines.push('  _got=$(sha256_of "$_dest")');
  lines.push('  if [ -n "$_want" ] && [ -n "$_got" ] && [ "$_got" != "$_want" ]; then');
  lines.push('    echo "checksum mismatch: $_path" >&2; exit 1');
  lines.push('  fi');
  lines.push('}');
  for (const file of files) {
    lines.push(`get ${shQuote(file.path)} ${shQuote(file.url)} ${shQuote(file.sha256 || '')}`);
  }
  lines.push('rm -f "$OUT"');
  lines.push('name=$(basename "$DIR")');
  lines.push('if command -v zip >/dev/null 2>&1; then');
  lines.push('  (cd "$HERE" && zip -qr "$OUT" "$name")');
  lines.push('elif command -v python3 >/dev/null 2>&1; then');
  lines.push('  (cd "$HERE" && python3 -m zipfile -c "$OUT" "$name")');
  lines.push('else');
  lines.push('  echo "zip or python3 is required to write the archive" >&2; exit 1');
  lines.push('fi');
  lines.push('echo "bundle: $OUT"');
  lines.push('echo "install on the offline machine:"');
  for (const line of installHints(manifest)) lines.push(`echo "${line.replace('{DIR}', '$name')}"`);
  lines.push('');
  lines.push('exit 0');
  lines.push('__PAYLOAD__');
  for (const line of base64Lines(kitZip).split('\n')) if (line) lines.push(line);
  lines.push('__END__');
  lines.push('');
  return lines.join('\n');
}

export async function buildMakePs1({ manifest, baseName, scriptBytes, scriptName, entries }) {
  const skeletonManifest = {
    ...manifest,
    targets: manifest.targets.map((t) => ({ ...t, files: t.files.map((f) => ({ ...f, status: 'included', error: null })) })),
  };
  const kit = buildBundleFiles({
    manifest: skeletonManifest,
    baseName,
    scriptBytes,
    scriptName,
    entries: entries.map((e) => ({ ...e, status: 'missing', bytes: null })),
  });
  const kitZip = await zipBytes(kit);
  const files = allFiles(manifest);
  const lines = [];
  lines.push(`# Builds the ${baseName} offline bundle next to this script on Windows.`);
  lines.push('# 1. unpacks the bundle skeleton it carries, 2. downloads every package,');
  lines.push('# 3. verifies each SHA-256, 4. writes ' + baseName + '-offline.zip');
  lines.push('$ErrorActionPreference = "Stop"');
  lines.push('$ProgressPreference = "SilentlyContinue"');
  lines.push('try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}');
  lines.push('$here = Split-Path -Parent $MyInvocation.MyCommand.Path');
  lines.push(`$dir = Join-Path $here "${baseName}"`);
  lines.push(`$out = Join-Path $here "${baseName}-offline.zip"`);
  lines.push('if ((Test-Path -LiteralPath $dir) -and (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1)) {');
  lines.push('  throw "already exists: $dir (move it away to rebuild)"');
  lines.push('}');
  lines.push('New-Item -ItemType Directory -Force -Path $dir | Out-Null');
  lines.push('$kit = Join-Path $here ".kit.zip"');
  lines.push('$payload = @\'');
  for (const line of base64Lines(kitZip).split('\n')) if (line) lines.push(line);
  lines.push("'@");
  lines.push('[IO.File]::WriteAllBytes($kit, [Convert]::FromBase64String($payload))');
  lines.push('Write-Host "unpacking the bundle skeleton"');
  lines.push('Expand-Archive -LiteralPath $kit -DestinationPath $here -Force');
  lines.push('Remove-Item -LiteralPath $kit -Force');
  lines.push('function Get-Sha256($path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower() }');
  lines.push('function Save-Download($url, $target) {');
  lines.push('  if (Get-Command curl.exe -ErrorAction SilentlyContinue) {');
  lines.push('    & curl.exe -fL --retry 3 --retry-delay 2 -o $target $url');
  lines.push('    if ($LASTEXITCODE -ne 0) { throw "download failed (curl exit $LASTEXITCODE): $url" }');
  lines.push('    return');
  lines.push('  }');
  lines.push('  try { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $target }');
  lines.push('  catch { throw "download failed: $url - $($_.Exception.Message)" }');
  lines.push('}');
  lines.push('function Get-BundleFile($rel, $url, $want) {');
  lines.push('  $dest = Join-Path $dir $rel');
  lines.push('  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null');
  lines.push('  Write-Host "fetching $rel"');
  lines.push('  Save-Download $url "$dest.part"');
  lines.push('  Move-Item -LiteralPath "$dest.part" -Destination $dest -Force');
  lines.push('  if ($want -and (Get-Sha256 $dest) -ne $want.ToLower()) { throw "checksum mismatch: $rel" }');
  lines.push('}');
  for (const file of files) {
    lines.push(`Get-BundleFile ${psQuote(file.path.replace(/\//g, '\\'))} ${psQuote(file.url)} ${psQuote(file.sha256 || '')}`);
  }
  lines.push('if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force }');
  lines.push('Compress-Archive -Path $dir -DestinationPath $out -CompressionLevel Optimal');
  lines.push('Write-Host "bundle: $out"');
  lines.push('Write-Host "install on the offline machine:"');
  for (const line of installHints(manifest)) lines.push(`Write-Host "${line.replace('{DIR}', '$dir')}"`);
  lines.push('');
  return lines.join('\n');
}
