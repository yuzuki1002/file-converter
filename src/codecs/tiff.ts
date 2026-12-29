import { concatBytes, readU16BE, readU16LE, readU32BE, readU32LE } from "../core/bytes";
import type { RasterImage } from "../core/types";

export function isTiff(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const le = bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00;
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a;
  return le || be;
}

type TiffEntry = { tag: number; type: number; count: number; valueOffset: number; raw: Uint8Array };

function reader(bytes: Uint8Array) {
  const le = bytes[0] === 0x49;
  return {
    le,
    u16: (o: number) => (le ? readU16LE(bytes, o) : readU16BE(bytes, o)),
    u32: (o: number) => (le ? readU32LE(bytes, o) : readU32BE(bytes, o)),
  };
}

function typeSize(type: number): number {
  if (type === 1 || type === 2 || type === 6 || type === 7) return 1;
  if (type === 3 || type === 8) return 2;
  if (type === 4 || type === 9 || type === 11) return 4;
  if (type === 5 || type === 10 || type === 12) return 8;
  return 1;
}

export type TiffInfo = {
  width: number;
  height: number;
  bitsPerSample: number[];
  samplesPerPixel: number;
  compression: number;
  photometric: number;
  hasAlpha: boolean;
  icc: Uint8Array | null;
  littleEndian: boolean;
};

function readIfd(bytes: Uint8Array): { entries: TiffEntry[]; infoBits: TiffInfo } {
  const r = reader(bytes);
  const ifdOffset = r.u32(4);
  const count = r.u16(ifdOffset);
  const entries: TiffEntry[] = [];
  for (let i = 0; i < count; i++) {
    const o = ifdOffset + 2 + i * 12;
    const tag = r.u16(o);
    const type = r.u16(o + 2);
    const cnt = r.u32(o + 4);
    const valueOffset = r.u32(o + 8);
    const size = typeSize(type) * cnt;
    const raw = size <= 4 ? bytes.subarray(o + 8, o + 8 + size) : bytes.subarray(valueOffset, valueOffset + size);
    entries.push({ tag, type, count: cnt, valueOffset, raw });
  }
  const get = (tag: number) => entries.find((e) => e.tag === tag);
  const num = (tag: number, fallback = 0) => {
    const e = get(tag);
    if (!e) return fallback;
    if (e.type === 3) return r.le ? readU16LE(e.raw, 0) : readU16BE(e.raw, 0);
    return r.le ? readU32LE(e.raw, 0) : readU32BE(e.raw, 0);
  };
  const bitsEntry = get(258);
  const samples = num(277, 1);
  const bits: number[] = [];
  if (bitsEntry) {
    for (let i = 0; i < bitsEntry.count; i++) {
      bits.push(bitsEntry.type === 3 ? (r.le ? readU16LE(bitsEntry.raw, i * 2) : readU16BE(bitsEntry.raw, i * 2)) : 8);
    }
  } else bits.push(1);
  const iccEntry = get(34675);
  const extra = get(338);
  return {
    entries,
    infoBits: {
      width: num(256),
      height: num(257),
      bitsPerSample: bits,
      samplesPerPixel: samples,
      compression: num(259, 1),
      photometric: num(262, 2),
      hasAlpha: samples >= 4 || samples === 2 || !!extra,
      icc: iccEntry ? iccEntry.raw.slice() : null,
      littleEndian: r.le,
    },
  };
}

export function inspectTiff(bytes: Uint8Array): TiffInfo {
  if (!isTiff(bytes)) throw new Error("TIFFではありません");
  return readIfd(bytes).infoBits;
}

export function decodeTiff(bytes: Uint8Array): RasterImage {
  const { entries, infoBits } = readIfd(bytes);
  if (infoBits.compression !== 1) throw new Error("圧縮TIFFは、この経路では無圧縮のみ扱います");
  const r = reader(bytes);
  const get = (tag: number) => entries.find((e) => e.tag === tag);
  const stripOffsets = get(273);
  const stripCounts = get(279);
  if (!stripOffsets || !stripCounts) throw new Error("TIFFのストリップ情報がありません");
  const readVal = (entry: TiffEntry, index: number) => {
    if (entry.type === 3) return r.le ? readU16LE(entry.raw, index * 2) : readU16BE(entry.raw, index * 2);
    return r.le ? readU32LE(entry.raw, index * 4) : readU32BE(entry.raw, index * 4);
  };
  const parts: Uint8Array[] = [];
  for (let i = 0; i < stripOffsets.count; i++) {
    const off = readVal(stripOffsets, i);
    const len = readVal(stripCounts, i);
    parts.push(bytes.subarray(off, off + len));
  }
  const raw = concatBytes(parts);
  const width = infoBits.width;
  const height = infoBits.height;
  const spp = infoBits.samplesPerPixel;
  const bps = infoBits.bitsPerSample[0] ?? 8;
  if (bps !== 8 && bps !== 16) throw new Error("このTIFFのビット深度には対応していません");
  const channels = (spp >= 4 ? 4 : spp === 3 ? 3 : spp === 2 ? 2 : 1) as 1 | 2 | 3 | 4;
  if (bps === 8) {
    const data = new Uint8Array(width * height * channels);
    data.set(raw.subarray(0, data.length));
    return {
      width,
      height,
      bitDepth: 8,
      channels,
      data,
      icc: infoBits.icc ?? undefined,
    };
  }
  const data = new Uint16Array(width * height * channels);
  for (let i = 0; i < data.length; i++) {
    const o = i * 2;
    data[i] = infoBits.littleEndian ? (raw[o] ?? 0) | ((raw[o + 1] ?? 0) << 8) : ((raw[o] ?? 0) << 8) | (raw[o + 1] ?? 0);
  }
  return { width, height, bitDepth: 16, channels, data, icc: infoBits.icc ?? undefined };
}

function u16(le: boolean, v: number): number[] {
  return le ? [v & 0xff, (v >>> 8) & 0xff] : [(v >>> 8) & 0xff, v & 0xff];
}
function u32(le: boolean, v: number): number[] {
  return le
    ? [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]
    : [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

export function encodeTiff(image: RasterImage): Uint8Array {
  const le = true;
  const channels = image.channels;
  const bps = image.bitDepth;
  const photometric = channels <= 2 ? 1 : 2;
  const pixelBytes = image.width * image.height * channels * (bps / 8);
  const pixels = new Uint8Array(pixelBytes);
  if (bps === 8) pixels.set(image.data as Uint8Array);
  else {
    const src = image.data as Uint16Array;
    for (let i = 0; i < src.length; i++) {
      pixels[i * 2] = src[i]! & 0xff;
      pixels[i * 2 + 1] = (src[i]! >>> 8) & 0xff;
    }
  }

  type Entry = { tag: number; type: number; count: number; data: Uint8Array };
  const entries: Entry[] = [];
  const short = (tag: number, values: number[]) => {
    const data = new Uint8Array(values.length * 2);
    values.forEach((v, i) => data.set(u16(le, v), i * 2));
    entries.push({ tag, type: 3, count: values.length, data });
  };
  const long = (tag: number, values: number[]) => {
    const data = new Uint8Array(values.length * 4);
    values.forEach((v, i) => data.set(u32(le, v), i * 4));
    entries.push({ tag, type: 4, count: values.length, data });
  };

  short(256, [image.width]);
  short(257, [image.height]);
  short(258, Array(channels).fill(bps));
  short(259, [1]);
  short(262, [photometric]);
  long(273, [0]); // patched later
  short(277, [channels]);
  short(278, [image.height]);
  long(279, [pixelBytes]);
  short(284, [1]);
  if (channels === 2 || channels === 4) short(338, [2]);
  if (image.icc) entries.push({ tag: 34675, type: 7, count: image.icc.length, data: image.icc });
  if (image.exif) entries.push({ tag: 34665, type: 4, count: 1, data: new Uint8Array(u32(le, 0)) });

  entries.sort((a, b) => a.tag - b.tag);

  const ifdOffset = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  let extraOffset = ifdOffset + ifdSize;
  const extras: Uint8Array[] = [];
  const placed = entries.map((entry) => {
    const size = entry.data.length;
    if (size <= 4) return { ...entry, offset: 0, inline: true };
    const offset = extraOffset;
    extraOffset += size + (size & 1);
    extras.push(entry.data);
    if (size & 1) extras.push(new Uint8Array(1));
    return { ...entry, offset, inline: false };
  });

  const pixelOffset = extraOffset;
  const stripEntry = placed.find((e) => e.tag === 273)!;
  stripEntry.data = new Uint8Array(u32(le, pixelOffset));
  stripEntry.inline = true;

  const out = new Uint8Array(pixelOffset + pixelBytes);
  out[0] = 0x49;
  out[1] = 0x49;
  out[2] = 0x2a;
  out[3] = 0x00;
  out.set(u32(le, ifdOffset), 4);
  out[ifdOffset] = entries.length & 0xff;
  out[ifdOffset + 1] = (entries.length >>> 8) & 0xff;
  placed.forEach((entry, i) => {
    const o = ifdOffset + 2 + i * 12;
    out.set(u16(le, entry.tag), o);
    out.set(u16(le, entry.type), o + 2);
    out.set(u32(le, entry.count), o + 4);
    if (entry.inline) out.set(entry.data.subarray(0, 4), o + 8);
    else out.set(u32(le, entry.offset), o + 8);
  });
  let cursor = ifdOffset + ifdSize;
  for (const extra of extras) {
    out.set(extra, cursor);
    cursor += extra.length;
  }
  out.set(pixels, pixelOffset);
  return out;
}
