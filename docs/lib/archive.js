// Inspect a downloaded archive without extracting it: list entries, find the executable.
// Supports .tar.gz/.tgz, .tar, .zip, bare .gz and raw binaries.

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parseOctal(bytes) {
  const text = new TextDecoder().decode(bytes).replace(/\0/g, '').trim();
  if (!text) return 0;
  const n = parseInt(text, 8);
  return Number.isFinite(n) ? n : 0;
}

function cString(bytes) {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function parseTar(bytes) {
  const entries = [];
  let offset = 0;
  let pendingName = null;
  while (offset + 512 <= bytes.length) {
    const block = bytes.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;
    const name = cString(block.subarray(0, 100));
    const mode = parseOctal(block.subarray(100, 108));
    const size = parseOctal(block.subarray(124, 136));
    const type = String.fromCharCode(block[156] || 48);
    const prefix = cString(block.subarray(345, 500));
    let full = pendingName || (prefix ? `${prefix}/${name}` : name);
    if (type === 'L' || type === 'K') {
      // GNU long name: the next block holds the real name.
      pendingName = cString(bytes.subarray(offset + 512, offset + 512 + Math.min(size, 4096)));
      offset += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    pendingName = null;
    if (type === 'x' || type === 'g') {
      offset += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    const isDir = type === '5' || full.endsWith('/');
    entries.push({ path: full.replace(/\/+$/, ''), size, mode, dir: isDir, link: type === '2' });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function parseZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scanFrom = Math.max(0, bytes.length - 66000);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= scanFrom; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const usize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const attrs = view.getUint32(p + 38, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    const mode = (attrs >>> 16) & 0xffff;
    const dir = name.endsWith('/') || (mode & S_IFMT) === 0o040000;
    entries.push({ path: name.replace(/\/+$/, ''), size: usize, mode, dir, link: (mode & S_IFMT) === S_IFLNK, method });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function isExecutable(entry) {
  if (entry.dir || entry.link) return false;
  const type = entry.mode & S_IFMT;
  if (type && type !== S_IFREG) return false;
  if (entry.mode & 0o111) return true;
  // Zip entries made on Windows carry no unix mode; fall back to the extension.
  return /\.(exe|bat|cmd|ps1|sh|appimage)$/i.test(entry.path);
}

export function pickExecutable(entries, hint) {
  const candidates = entries.filter(isExecutable);
  if (!candidates.length) return null;
  const base = (p) => p.split('/').pop().toLowerCase();
  const wanted = hint ? hint.toLowerCase() : null;
  const scored = candidates
    .map((entry) => {
      const name = base(entry.path);
      let score = 0;
      if (wanted && (name === wanted || name === `${wanted}.exe`)) score += 100;
      if (wanted && name.startsWith(wanted)) score += 40;
      if (/(^|\/)bin\//.test(entry.path)) score += 20;
      if (/\.(exe|appimage)$/i.test(entry.path)) score += 5;
      if (/\.(sh|ps1|bat|cmd)$/i.test(entry.path)) score -= 30;
      if (/(^|\/)(install|setup)[^/]*$/i.test(entry.path)) score -= 50;
      return { entry, score };
    })
    .sort((a, b) => b.score - a.score);
  if (scored.length === 1) return scored[0].entry.path;
  if (scored[0].score <= 0) return null;
  if (scored[1] && scored[1].score === scored[0].score) return null;
  return scored[0].entry.path;
}

export async function inspectArchive(bytes, filename, hint) {
  const name = (filename || '').toLowerCase();
  const magic = bytes.length > 2 ? bytes[0] === 0x1f && bytes[1] === 0x8b : false;
  if (magic) {
    const raw = await gunzip(bytes);
    if (raw.length > 262 && new TextDecoder().decode(raw.subarray(257, 262)) === 'ustar') {
      const entries = parseTar(raw);
      return { kind: 'tgz', entries, bin: pickExecutable(entries, hint) };
    }
    return { kind: 'gz', entries: [], bin: null };
  }
  if (name.endsWith('.tar') || (bytes.length > 262 && new TextDecoder().decode(bytes.subarray(257, 262)) === 'ustar')) {
    const entries = parseTar(bytes);
    return { kind: 'tar', entries, bin: pickExecutable(entries, hint) };
  }
  if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const entries = parseZip(bytes);
    return { kind: 'zip', entries, bin: pickExecutable(entries, hint) };
  }
  return { kind: 'raw', entries: [], bin: null };
}
