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

export function buildManifest({ tool, scriptUrl, scriptName, kind, version, targets, entries, generatedAt }) {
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
  lines.push('What this bundle does not do');
  lines.push('----------------------------');
  lines.push('- It does not run the original install script. Installers copy the packaged binary');
  lines.push('  into place and verify its checksum; anything the original script does after the');
  lines.push('  download (PATH edits, config files, post-install steps that need network) is listed');
  lines.push('  in the original script under scripts/ and is not replayed.');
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

function extractCommand(kind, pkgExpr, tmpExpr) {
  if (kind === 'tgz' || kind === 'tar') return `tar -xf ${pkgExpr} -C ${tmpExpr}`;
  if (kind === 'zip') return `(unzip -q -o ${pkgExpr} -d ${tmpExpr} || python3 -m zipfile -e ${pkgExpr} ${tmpExpr})`;
  return '';
}

export function buildShInstaller({ target, files, tool, version, baseName }) {
  const lines = [];
  lines.push('#!/bin/sh');
  lines.push(`# Offline installer: ${tool || 'tool'} ${version || ''} for ${target.id}`);
  lines.push(`# Generated by Install Script Offline Packager from ${baseName}. No network access.`);
  lines.push('set -eu');
  lines.push('DEST=${1:-${XDG_BIN_HOME:-$HOME/.local/bin}}');
  lines.push('HERE=$(cd "$(dirname "$0")" && pwd)');
  lines.push('sha256_of() {');
  lines.push('  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d" " -f1');
  lines.push('  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d" " -f1');
  lines.push('  else echo ""; fi');
  lines.push('}');
  lines.push('check() {');
  lines.push('  p="$1"; want="$2"');
  lines.push('  [ -f "$p" ] || { echo "missing file: $p" >&2; exit 1; }');
  lines.push('  [ -n "$want" ] || { echo "warning: no checksum published for $p" >&2; return 0; }');
  lines.push('  got=$(sha256_of "$p")');
  lines.push('  [ -n "$got" ] || { echo "warning: no SHA-256 tool available; skipping check of $p" >&2; return 0; }');
  lines.push('  [ "$got" = "$want" ] || { echo "checksum mismatch: $p" >&2; echo " expected $want" >&2; echo " got      $got" >&2; exit 1; }');
  lines.push('}');
  lines.push('tmp=$(mktemp -d 2>/dev/null || mktemp -d -t offline)');
  lines.push('trap \'rm -rf "$tmp"\' EXIT INT TERM');
  lines.push('mkdir -p "$DEST"');
  for (const file of files) {
    const pkg = `"$HERE/${file.path}"`;
    lines.push('');
    lines.push(`# ${file.path}`);
    lines.push(`check ${pkg} ${shQuote(file.sha256 || '')}`);
    const kind = file.archive || (file.path.endsWith('.tgz') ? 'tgz' : file.path.endsWith('.zip') ? 'zip' : 'raw');
    if (kind === 'raw') {
      const name = safeName((file.bin || file.path).split('/').pop());
      lines.push(`cp ${pkg} "$DEST/${name}"`);
      lines.push(`chmod 755 "$DEST/${name}"`);
      lines.push(`echo "installed: $DEST/${name}"`);
      continue;
    }
    lines.push('rm -rf "$tmp"/* 2>/dev/null || true');
    lines.push(`${extractCommand(kind, pkg, '"$tmp"')}`);
    if (file.bin) {
      const name = safeName(file.bin.split('/').pop());
      lines.push(`cp "$tmp/${file.bin}" "$DEST/${name}"`);
      lines.push(`chmod 755 "$DEST/${name}"`);
      lines.push(`echo "installed: $DEST/${name}"`);
    } else {
      // No archive inspection was possible when this bundle was built (fetch-script path):
      // take the first executable in the archive.
      lines.push('src=$(find "$tmp" -type f -perm -u+x ! -name "*.sh" ! -name "*.bat" ! -name "*.cmd" ! -name "*.ps1" 2>/dev/null | head -n 1)');
      lines.push('if [ -n "$src" ]; then');
      lines.push('  cp "$src" "$DEST/$(basename "$src")"; chmod 755 "$DEST/$(basename "$src")"');
      lines.push('  echo "installed: $DEST/$(basename "$src")"');
      lines.push('else');
      lines.push('  echo "no executable found in the package; left in $tmp" >&2; exit 1');
      lines.push('fi');
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function buildPsInstaller({ target, files, tool, version, baseName }) {
  const lines = [];
  lines.push(`# Offline installer: ${tool || 'tool'} ${version || ''} for ${target.id}`);
  lines.push(`# Generated by Install Script Offline Packager from ${baseName}. No network access.`);
  lines.push(`param([string]$Dest = "$env:LOCALAPPDATA\\Programs\\${safeName(tool || 'tool', 'tool').replace(/\\.exe$/i, '')}")`);
  lines.push('$ErrorActionPreference = "Stop"');
  lines.push('$here = Split-Path -Parent $MyInvocation.MyCommand.Path');
  lines.push('function Confirm-BundleFile($path, $want) {');
  lines.push('  if (-not (Test-Path -LiteralPath $path)) { throw "missing file: $path" }');
  lines.push('  if (-not $want) { Write-Warning "no checksum published for $path"; return }');
  lines.push('  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower()');
  lines.push('  if ($got -ne $want.ToLower()) { throw "checksum mismatch: $path`n expected $want`n got      $got" }');
  lines.push('}');
  lines.push('$tmp = Join-Path $env:TEMP ("offline-" + [guid]::NewGuid().ToString("N"))');
  lines.push('New-Item -ItemType Directory -Force -Path $tmp | Out-Null');
  lines.push('New-Item -ItemType Directory -Force -Path $Dest | Out-Null');
  lines.push('try {');
  for (const file of files) {
    const pkg = `(Join-Path $here ${psQuote(file.path.replace(/\//g, '\\'))})`;
    const kind = file.archive || (file.path.endsWith('.tgz') ? 'tgz' : file.path.endsWith('.zip') ? 'zip' : 'raw');
    lines.push(`  # ${file.path}`);
    lines.push(`  Confirm-BundleFile ${pkg} ${psQuote(file.sha256 || '')}`);
    const binName = file.bin ? safeName(file.bin.split('/').pop()) : null;
    if (kind === 'raw') {
      const name = safeName((file.bin || file.path).split('/').pop());
      lines.push(`  Copy-Item ${pkg} (Join-Path $Dest ${psQuote(name)}) -Force`);
      lines.push(`  Write-Host "installed: $Dest\\${name}"`);
      continue;
    }
    if (kind === 'zip') {
      lines.push(`  Expand-Archive -LiteralPath ${pkg} -DestinationPath $tmp -Force`);
    } else {
      lines.push(`  & "$env:SystemRoot\\System32\\tar.exe" -xf ${pkg} -C $tmp`);
      lines.push('  if ($LASTEXITCODE -ne 0) { throw "tar failed for the package" }');
    }
    if (binName) {
      lines.push(`  Copy-Item (Join-Path $tmp ${psQuote(file.bin.replace(/\//g, '\\'))}) (Join-Path $Dest ${psQuote(binName)}) -Force`);
      lines.push(`  Write-Host "installed: $Dest\\${binName}"`);
    } else {
      lines.push('  $src = Get-ChildItem -LiteralPath $tmp -Recurse -File -Filter *.exe | Select-Object -First 1');
      lines.push('  if (-not $src) { throw "no executable found in the package" }');
      lines.push('  Copy-Item $src.FullName (Join-Path $Dest $src.Name) -Force');
      lines.push('  Write-Host "installed: $Dest\\$($src.Name)"');
    }
  }
  lines.push('} finally {');
  lines.push('  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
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
      files.push({ name: at(`install-${target.id}.ps1`), data: encoder.encode(buildPsInstaller({ target, files: target.files, tool: manifest.tool, version: manifest.version, baseName })) });
    } else {
      files.push({ name: at(`install-${target.id}.sh`), data: encoder.encode(buildShInstaller({ target, files: target.files, tool: manifest.tool, version: manifest.version, baseName })) });
    }
  }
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
