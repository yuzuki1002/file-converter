import { ascii, concatBytes, readU32LE } from "../core/bytes";
import { inspectWebp, isWebp, readWebpChunks } from "../inspect/webp";

function chunk(type: string, data: Uint8Array): Uint8Array {
  const pad = data.length & 1;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = type.charCodeAt(i);
  out[4] = data.length & 0xff;
  out[5] = (data.length >>> 8) & 0xff;
  out[6] = (data.length >>> 16) & 0xff;
  out[7] = (data.length >>> 24) & 0xff;
  out.set(data, 8);
  return out;
}

function riff(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.length);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  const size = 4 + payload.length;
  out[4] = size & 0xff;
  out[5] = (size >>> 8) & 0xff;
  out[6] = (size >>> 16) & 0xff;
  out[7] = (size >>> 24) & 0xff;
  out.set([0x57, 0x45, 0x42, 0x50], 8);
  out.set(payload, 12);
  return out;
}

export function wrapWebpBitstream(bitstream: Uint8Array, fourcc: "VP8 " | "VP8L"): Uint8Array {
  return riff(chunk(fourcc, bitstream));
}

export function attachWebpMetadata(
  webp: Uint8Array,
  meta: { icc?: Uint8Array; exif?: Uint8Array; xmp?: string; width: number; height: number; hasAlpha: boolean },
): Uint8Array {
  if (!isWebp(webp)) throw new Error("WebPではありません");
  if (!meta.icc && !meta.exif && !meta.xmp) return webp;
  const chunks = readWebpChunks(webp);
  const imageChunks = chunks.filter((c) => c.type === "VP8 " || c.type === "VP8L" || c.type === "ALPH");
  if (imageChunks.length === 0) return webp;

  let flags = 0;
  if (meta.icc) flags |= 0x20;
  if (meta.hasAlpha) flags |= 0x10;
  if (meta.exif) flags |= 0x08;
  if (meta.xmp) flags |= 0x04;
  const vp8x = new Uint8Array(10);
  vp8x[0] = flags;
  const w = meta.width - 1;
  const h = meta.height - 1;
  vp8x[4] = w & 0xff;
  vp8x[5] = (w >>> 8) & 0xff;
  vp8x[6] = (w >>> 16) & 0xff;
  vp8x[7] = h & 0xff;
  vp8x[8] = (h >>> 8) & 0xff;
  vp8x[9] = (h >>> 16) & 0xff;

  const parts: Uint8Array[] = [chunk("VP8X", vp8x)];
  if (meta.icc) parts.push(chunk("ICCP", meta.icc));
  for (const image of imageChunks) parts.push(chunk(image.type, image.data));
  if (meta.exif) parts.push(chunk("EXIF", meta.exif));
  if (meta.xmp) parts.push(chunk("XMP ", new TextEncoder().encode(meta.xmp)));
  return riff(concatBytes(parts));
}

export function extractWebpFrameBitstream(anmf: Uint8Array): { bitstream: Uint8Array; fourcc: "VP8 " | "VP8L"; x: number; y: number; width: number; height: number; duration: number; blend: boolean; dispose: boolean } {
  const x = ((anmf[0] ?? 0) | ((anmf[1] ?? 0) << 8) | ((anmf[2] ?? 0) << 16)) * 2;
  const y = ((anmf[3] ?? 0) | ((anmf[4] ?? 0) << 8) | ((anmf[5] ?? 0) << 16)) * 2;
  const width = 1 + ((anmf[6] ?? 0) | ((anmf[7] ?? 0) << 8) | ((anmf[8] ?? 0) << 16));
  const height = 1 + ((anmf[9] ?? 0) | ((anmf[10] ?? 0) << 8) | ((anmf[11] ?? 0) << 16));
  const duration = (anmf[12] ?? 0) | ((anmf[13] ?? 0) << 8) | ((anmf[14] ?? 0) << 16);
  const flags = anmf[15] ?? 0;
  const dispose = (flags & 0x01) !== 0;
  const blend = (flags & 0x02) === 0;
  const inner = anmf.subarray(16);
  // Inner may be raw chunks.
  let offset = 0;
  let alph: Uint8Array | null = null;
  let bitstream: Uint8Array | null = null;
  let fourcc: "VP8 " | "VP8L" = "VP8L";
  while (offset + 8 <= inner.length) {
    const type = ascii(inner, offset, 4);
    const size = readU32LE(inner, offset + 4);
    const data = inner.subarray(offset + 8, offset + 8 + size);
    if (type === "ALPH") alph = data;
    if (type === "VP8 " || type === "VP8L") {
      bitstream = data;
      fourcc = type;
    }
    offset += 8 + size + (size & 1);
  }
  if (!bitstream) {
    // Some files store the bitstream directly.
    if (inner[0] === 0x2f) {
      bitstream = inner;
      fourcc = "VP8L";
    } else {
      bitstream = inner;
      fourcc = "VP8 ";
    }
  }
  const parts: Uint8Array[] = [];
  if (alph) {
    // Build extended still with alpha for the decoder.
    const frameW = width;
    const frameH = height;
    let flagsX = 0x10;
    const vp8x = new Uint8Array(10);
    vp8x[0] = flagsX;
    const ww = frameW - 1;
    const hh = frameH - 1;
    vp8x[4] = ww & 0xff;
    vp8x[5] = (ww >>> 8) & 0xff;
    vp8x[6] = (ww >>> 16) & 0xff;
    vp8x[7] = hh & 0xff;
    vp8x[8] = (hh >>> 8) & 0xff;
    vp8x[9] = (hh >>> 16) & 0xff;
    parts.push(chunk("VP8X", vp8x), chunk("ALPH", alph), chunk(fourcc, bitstream));
    return { bitstream: riff(concatBytes(parts)), fourcc, x, y, width, height, duration, blend, dispose };
  }
  return {
    bitstream: wrapWebpBitstream(bitstream, fourcc),
    fourcc,
    x,
    y,
    width,
    height,
    duration,
    blend,
    dispose,
  };
}

export function webpCanvasSize(bytes: Uint8Array): { width: number; height: number } {
  const info = inspectWebp(bytes);
  return { width: info.width, height: info.height };
}
