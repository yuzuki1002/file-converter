import { ascii, readU16LE, readU32LE, startsWith } from "../core/bytes";

export type WebpChunk = { type: string; data: Uint8Array; offset: number };

export type WebpInspection = {
  width: number;
  height: number;
  lossless: boolean;
  animated: boolean;
  hasAlpha: boolean;
  bitDepth: number;
  icc: Uint8Array | null;
  exif: Uint8Array | null;
  xmp: string | null;
  frameCount: number;
  chunks: WebpChunk[];
};

export function isWebp(bytes: Uint8Array): boolean {
  return startsWith(bytes, "RIFF") && ascii(bytes, 8, 4) === "WEBP";
}

export function readWebpChunks(bytes: Uint8Array): WebpChunk[] {
  if (!isWebp(bytes)) throw new Error("WebPではありません");
  const chunks: WebpChunk[] = [];
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const size = readU32LE(bytes, offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > bytes.length) break;
    chunks.push({ type, data: bytes.subarray(start, end), offset });
    offset = end + (size & 1);
  }
  return chunks;
}

function frameIsLossless(data: Uint8Array): boolean {
  // ANMF payload: 16-byte header then frame chunks or raw bitstream.
  if (data.length >= 16) {
    const inner = data.subarray(16);
    if (inner.length >= 8) {
      const tag = ascii(inner, 0, 4);
      if (tag === "VP8L") return true;
      if (tag === "VP8 " || tag === "ALPH") return tag === "ALPH" ? frameIsLossless(concatAnmf(inner)) : false;
    }
    if (inner[0] === 0x2f) return true;
  }
  return false;
}

function concatAnmf(inner: Uint8Array): Uint8Array {
  return inner;
}

export function inspectWebp(bytes: Uint8Array): WebpInspection {
  const chunks = readWebpChunks(bytes);
  const vp8x = chunks.find((c) => c.type === "VP8X");
  const vp8 = chunks.find((c) => c.type === "VP8 ");
  const vp8l = chunks.find((c) => c.type === "VP8L");
  const anim = chunks.find((c) => c.type === "ANIM");
  const frames = chunks.filter((c) => c.type === "ANMF");
  let width = 0;
  let height = 0;
  let hasAlpha = false;
  let lossless = !!vp8l && !vp8;

  if (vp8x && vp8x.data.length >= 10) {
    const flags = vp8x.data[0] ?? 0;
    hasAlpha = (flags & 0x10) !== 0;
    width = 1 + ((vp8x.data[4] ?? 0) | ((vp8x.data[5] ?? 0) << 8) | ((vp8x.data[6] ?? 0) << 16));
    height = 1 + ((vp8x.data[7] ?? 0) | ((vp8x.data[8] ?? 0) << 8) | ((vp8x.data[9] ?? 0) << 16));
  }
  if (vp8l && vp8l.data.length >= 5 && vp8l.data[0] === 0x2f) {
    lossless = true;
    const b1 = vp8l.data[1] ?? 0;
    const b2 = vp8l.data[2] ?? 0;
    const b3 = vp8l.data[3] ?? 0;
    const b4 = vp8l.data[4] ?? 0;
    width = 1 + (((b2 & 0x3f) << 8) | b1);
    height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    hasAlpha = hasAlpha || (b4 & 0x10) !== 0;
  } else if (vp8 && vp8.data.length >= 10) {
    lossless = false;
    width = readU16LE(vp8.data, 6) & 0x3fff;
    height = readU16LE(vp8.data, 8) & 0x3fff;
  }
  if (chunks.some((c) => c.type === "ALPH")) hasAlpha = true;

  const animated = !!anim || frames.length > 0 || (!!vp8x && ((vp8x.data[0] ?? 0) & 0x02) !== 0);
  if (animated && frames[0]) lossless = frameIsLossless(frames[0].data);

  const icc = chunks.find((c) => c.type === "ICCP")?.data.slice() ?? null;
  const exif = chunks.find((c) => c.type === "EXIF")?.data.slice() ?? null;
  const xmpChunk = chunks.find((c) => c.type === "XMP ");
  const xmp = xmpChunk ? new TextDecoder().decode(xmpChunk.data) : null;

  return {
    width,
    height,
    lossless,
    animated,
    hasAlpha,
    bitDepth: 8,
    icc,
    exif,
    xmp,
    frameCount: animated ? Math.max(frames.length, 1) : 1,
    chunks,
  };
}
