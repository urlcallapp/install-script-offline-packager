// Minimal ZIP writer: store + deflate (deflate-raw via CompressionStream).
// Files are written in the order given; sizes are known up front so no data descriptors are needed.

import { crc32 } from './hash.js';

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time: time & 0xffff, date: date & 0xffff };
}

async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

export async function buildZip(files) {
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const data = file.data instanceof Uint8Array ? file.data : new Uint8Array(file.data);
    const nameBytes = encoder.encode(file.name);
    const crc = crc32(data);
    let method = 0;
    let payload = data;
    if (data.length > 512) {
      const deflated = await deflateRaw(data);
      if (deflated && deflated.length < data.length - 32) {
        method = 8;
        payload = deflated;
      }
    }
    const { time, date } = dosDateTime(file.mtime instanceof Date ? file.mtime : new Date());

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, method, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    parts.push(local, payload);
    central.push({ nameBytes, crc, method, csize: payload.length, usize: data.length, offset, time, date });
    offset += local.length + payload.length;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const entry of central) {
    const header = new Uint8Array(46 + entry.nameBytes.length);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 20, true);
    dv.setUint16(8, 0x0800, true);
    dv.setUint16(10, entry.method, true);
    dv.setUint16(12, entry.time, true);
    dv.setUint16(14, entry.date, true);
    dv.setUint32(16, entry.crc, true);
    dv.setUint32(20, entry.csize, true);
    dv.setUint32(24, entry.usize, true);
    dv.setUint16(28, entry.nameBytes.length, true);
    dv.setUint16(30, 0, true);
    dv.setUint16(32, 0, true);
    dv.setUint16(34, 0, true);
    dv.setUint16(36, 0, true);
    dv.setUint32(38, 0, true);
    dv.setUint32(42, entry.offset, true);
    header.set(entry.nameBytes, 46);
    parts.push(header);
    centralSize += header.length;
  }

  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralStart, true);
  parts.push(end);

  return new Blob(parts, { type: 'application/zip' });
}

export async function zipBytes(files) {
  const blob = await buildZip(files);
  return new Uint8Array(await blob.arrayBuffer());
}
