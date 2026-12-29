import { unzlibSync, zlibSync } from "fflate";
import {
  ascii,
  concatBytes,
  crc32,
  latin1,
  readU32BE,
  startsWith,
  writeU32BE,
} from "../core/bytes";
import type { CicpInfo, RasterImage } from "../core/types";

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

export type PngChunk = { type: string; data: Uint8Array };

export type DecodedPng = RasterImage & {
  sourceBitDepth: number;
  colorType: number;
  interlaced: boolean;
  chunks: PngChunk[];
  animated: boolean;
  frameCount: number;
};

export function isPng(bytes: Uint8Array): boolean {
  return startsWith(bytes, PNG_SIG);
}

export function readPngChunks(bytes: Uint8Array): PngChunk[] {
  if (!isPng(bytes)) throw new Error("PNGではありません");
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length) throw new Error("PNGチャンクが途中で終わっています");
    chunks.push({ type, data: bytes.subarray(start, end) });
    offset = end + 4;
    if (type === "IEND") break;
  }
  return chunks;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(raw: Uint8Array, width: number, height: number, bpp: number, stride: number): Uint8Array {
  const out = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++] ?? 0;
    const row = y * stride;
    const prev = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src++] ?? 0;
      const left = x >= bpp ? out[row + x - bpp]! : 0;
      const up = y > 0 ? out[prev + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? out[prev + x - bpp]! : 0;
      let recon = value;
      if (filter === 1) recon = (value + left) & 0xff;
      else if (filter === 2) recon = (value + up) & 0xff;
      else if (filter === 3) recon = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (value + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error("未対応のPNGフィルタです");
      out[row + x] = recon;
    }
  }
  return out;
}

const ADAM7 = [
  { x0: 0, y0: 0, dx: 8, dy: 8 },
  { x0: 4, y0: 0, dx: 8, dy: 8 },
  { x0: 0, y0: 4, dx: 4, dy: 8 },
  { x0: 2, y0: 0, dx: 4, dy: 4 },
  { x0: 0, y0: 2, dx: 2, dy: 4 },
  { x0: 1, y0: 0, dx: 2, dy: 2 },
  { x0: 0, y0: 1, dx: 1, dy: 2 },
];

function passSize(width: number, height: number, pass: (typeof ADAM7)[number]): { w: number; h: number } {
  const w = width <= pass.x0 ? 0 : Math.ceil((width - pass.x0) / pass.dx);
  const h = height <= pass.y0 ? 0 : Math.ceil((height - pass.y0) / pass.dy);
  return { w, h };
}

function inflateIdat(parts: Uint8Array[]): Uint8Array {
  return unzlibSync(concatBytes(parts));
}

function samplesFromRows(
  rows: Uint8Array,
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
): { channels: 1 | 2 | 3 | 4; bitDepth: 8 | 16; data: Uint8Array | Uint16Array } {
  const channelsIn = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bitsPerPixel = channelsIn * bitDepth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);

  const readSample = (row: number, index: number): number => {
    if (bitDepth === 8) return rows[row * stride + index] ?? 0;
    if (bitDepth === 16) {
      const o = row * stride + index * 2;
      return ((rows[o] ?? 0) << 8) | (rows[o + 1] ?? 0);
    }
    const bitIndex = index * bitDepth;
    const byte = rows[row * stride + (bitIndex >> 3)] ?? 0;
    const shift = 8 - bitDepth - (bitIndex & 7);
    return (byte >> shift) & ((1 << bitDepth) - 1);
  };

  if (colorType === 3) {
    if (!palette) throw new Error("パレットPNGにPLTEがありません");
    const hasAlpha = !!trns;
    const channels: 3 | 4 = hasAlpha ? 4 : 3;
    const data = new Uint8Array(width * height * channels);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = readSample(y, x);
        const p = idx * 3;
        const o = (y * width + x) * channels;
        data[o] = palette[p] ?? 0;
        data[o + 1] = palette[p + 1] ?? 0;
        data[o + 2] = palette[p + 2] ?? 0;
        if (hasAlpha) data[o + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      }
    }
    return { channels, bitDepth: 8, data };
  }

  const outDepth: 8 | 16 = bitDepth === 16 ? 16 : 8;
  let channels: 1 | 2 | 3 | 4 = channelsIn as 1 | 2 | 3 | 4;
  let applyTrns = false;
  if (trns && (colorType === 0 || colorType === 2)) {
    channels = colorType === 0 ? 2 : 4;
    applyTrns = true;
  }
  const data = outDepth === 16 ? new Uint16Array(width * height * channels) : new Uint8Array(width * height * channels);
  const expand = (sample: number): number => {
    if (bitDepth >= 8) return sample;
    if (bitDepth === 1) return sample ? 255 : 0;
    if (bitDepth === 2) return sample * 0x55;
    return (sample << 4) | sample;
  };

  let trnsGray = 0;
  let trnsRgb = [0, 0, 0];
  if (applyTrns && trns) {
    if (colorType === 0) trnsGray = bitDepth === 16 ? ((trns[0] ?? 0) << 8) | (trns[1] ?? 0) : (trns[1] ?? trns[0] ?? 0);
    else {
      trnsRgb = [
        bitDepth === 16 ? ((trns[0] ?? 0) << 8) | (trns[1] ?? 0) : (trns[1] ?? 0),
        bitDepth === 16 ? ((trns[2] ?? 0) << 8) | (trns[3] ?? 0) : (trns[3] ?? 0),
        bitDepth === 16 ? ((trns[4] ?? 0) << 8) | (trns[5] ?? 0) : (trns[5] ?? 0),
      ];
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const srcIndex = x * channelsIn;
      const dst = (y * width + x) * channels;
      const values: number[] = [];
      for (let c = 0; c < channelsIn; c++) {
        let sample = readSample(y, srcIndex + c);
        if (bitDepth < 8) sample = expand(sample);
        values.push(sample);
        data[dst + c] = sample;
      }
      if (applyTrns) {
        let transparent = false;
        if (colorType === 0) transparent = values[0] === trnsGray;
        else transparent = values[0] === trnsRgb[0] && values[1] === trnsRgb[1] && values[2] === trnsRgb[2];
        data[dst + channelsIn] = transparent ? 0 : outDepth === 16 ? 65535 : 255;
      }
    }
  }
  return { channels, bitDepth: outDepth, data };
}

function decodeImageData(
  compressedParts: Uint8Array[],
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
): { channels: 1 | 2 | 3 | 4; bitDepth: 8 | 16; data: Uint8Array | Uint16Array } {
  const inflated = inflateIdat(compressedParts);
  const channelsIn = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bitsPerPixel = channelsIn * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));

  if (interlace === 0) {
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    const expected = height * (1 + stride);
    if (inflated.length < expected) throw new Error("PNGの画素データが不足しています");
    const rows = unfilter(inflated, width, height, bpp, stride);
    return samplesFromRows(rows, width, height, bitDepth, colorType, palette, trns);
  }
  if (interlace !== 1) throw new Error("未対応のPNGインターレースです");

  const fullStride = Math.ceil((width * bitsPerPixel) / 8);
  const full = new Uint8Array(height * fullStride);
  let offset = 0;
  for (const pass of ADAM7) {
    const { w, h } = passSize(width, height, pass);
    if (w === 0 || h === 0) continue;
    const stride = Math.ceil((w * bitsPerPixel) / 8);
    const block = inflated.subarray(offset, offset + h * (1 + stride));
    offset += h * (1 + stride);
    const rows = unfilter(block, w, h, bpp, stride);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = y * stride;
        const dstX = pass.x0 + x * pass.dx;
        const dstY = pass.y0 + y * pass.dy;
        if (bitDepth >= 8) {
          const bytes = (bitDepth / 8) * channelsIn;
          const from = src + x * bytes;
          const to = dstY * fullStride + dstX * bytes;
          full.set(rows.subarray(from, from + bytes), to);
        } else {
          // Copy packed bits sample by sample into the full packed image.
          for (let c = 0; c < channelsIn; c++) {
            const sampleIndex = x * channelsIn + c;
            const bitIndex = sampleIndex * bitDepth;
            const byte = rows[src + (bitIndex >> 3)] ?? 0;
            const shift = 8 - bitDepth - (bitIndex & 7);
            const sample = (byte >> shift) & ((1 << bitDepth) - 1);
            const dstSample = dstX * channelsIn + c;
            const dstBit = dstSample * bitDepth;
            const dstByte = dstY * fullStride + (dstBit >> 3);
            const dstShift = 8 - bitDepth - (dstBit & 7);
            const mask = ((1 << bitDepth) - 1) << dstShift;
            full[dstByte] = ((full[dstByte] ?? 0) & ~mask) | (sample << dstShift);
          }
        }
      }
    }
  }
  return samplesFromRows(full, width, height, bitDepth, colorType, palette, trns);
}

function parseTextChunk(type: string, data: Uint8Array): { keyword: string; text: string; compressed?: boolean } | null {
  const nul = data.indexOf(0);
  if (nul < 0) return null;
  const keyword = latin1(data.subarray(0, nul));
  if (type === "tEXt") return { keyword, text: latin1(data.subarray(nul + 1)) };
  if (type === "zTXt") {
    try {
      const inflated = unzlibSync(data.subarray(nul + 2));
      return { keyword, text: latin1(inflated), compressed: true };
    } catch {
      return { keyword, text: "", compressed: true };
    }
  }
  if (type === "iTXt") {
    const compressed = data[nul + 1] === 1;
    let p = nul + 3;
    const langEnd = data.indexOf(0, p);
    if (langEnd < 0) return null;
    p = langEnd + 1;
    const transEnd = data.indexOf(0, p);
    if (transEnd < 0) return null;
    const payload = data.subarray(transEnd + 1);
    try {
      const textBytes = compressed ? unzlibSync(payload) : payload;
      return { keyword, text: new TextDecoder().decode(textBytes), compressed };
    } catch {
      return { keyword, text: "", compressed };
    }
  }
  return null;
}

export function decodePng(bytes: Uint8Array): DecodedPng {
  const chunks = readPngChunks(bytes);
  const ihdr = chunks.find((c) => c.type === "IHDR");
  if (!ihdr || ihdr.data.length < 13) throw new Error("PNGのIHDRがありません");
  const width = readU32BE(ihdr.data, 0);
  const height = readU32BE(ihdr.data, 4);
  const bitDepth = ihdr.data[8] ?? 0;
  const colorType = ihdr.data[9] ?? 0;
  const interlace = ihdr.data[12] ?? 0;
  const paletteChunk = chunks.find((c) => c.type === "PLTE");
  const trnsChunk = chunks.find((c) => c.type === "tRNS");
  const idat = chunks.filter((c) => c.type === "IDAT").map((c) => c.data);
  if (idat.length === 0) throw new Error("PNGのIDATがありません");

  const pixels = decodeImageData(
    idat,
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    paletteChunk?.data ?? null,
    trnsChunk?.data ?? null,
  );

  let icc: Uint8Array | undefined;
  const iccp = chunks.find((c) => c.type === "iCCP");
  if (iccp) {
    const nul = iccp.data.indexOf(0);
    if (nul >= 0) {
      try {
        icc = unzlibSync(iccp.data.subarray(nul + 2));
      } catch {
        icc = undefined;
      }
    }
  }

  let cicp: CicpInfo | undefined;
  const cicpChunk = chunks.find((c) => c.type === "cICP");
  if (cicpChunk && cicpChunk.data.length >= 4) {
    cicp = {
      primaries: cicpChunk.data[0] ?? 0,
      transfer: cicpChunk.data[1] ?? 0,
      matrix: cicpChunk.data[2] ?? 0,
      fullRange: (cicpChunk.data[3] ?? 0) === 1,
    };
  }

  const exifChunk = chunks.find((c) => c.type === "eXIf");
  const textChunks = chunks
    .map((c) => (c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt" ? parseTextChunk(c.type, c.data) : null))
    .filter((v): v is { keyword: string; text: string; compressed?: boolean } => !!v);
  const xmp = textChunks.find((t) => t.keyword === "XML:com.adobe.xmp")?.text;
  const gama = chunks.find((c) => c.type === "gAMA");
  const actl = chunks.find((c) => c.type === "acTL");
  const fctlCount = chunks.filter((c) => c.type === "fcTL").length;

  return {
    width,
    height,
    bitDepth: pixels.bitDepth,
    channels: pixels.channels,
    data: pixels.data,
    icc,
    cicp,
    masteringDisplay: chunks.find((c) => c.type === "mDCv")?.data.slice(),
    contentLight: chunks.find((c) => c.type === "cLLi")?.data.slice(),
    exif: exifChunk?.data.slice(),
    xmp,
    textChunks,
    gamma: gama && gama.data.length >= 4 ? readU32BE(gama.data, 0) / 100000 : undefined,
    sourceBitDepth: bitDepth,
    colorType,
    interlaced: interlace === 1,
    chunks,
    animated: !!actl || fctlCount > 1,
    frameCount: actl ? readU32BE(actl.data, 0) : 1,
  };
}

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const len: number[] = [];
  writeU32BE(len, data.length);
  out.set(len, 0);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out[8 + data.length] = (crc >>> 24) & 0xff;
  out[9 + data.length] = (crc >>> 16) & 0xff;
  out[10 + data.length] = (crc >>> 8) & 0xff;
  out[11 + data.length] = crc & 0xff;
  return out;
}

function colorTypeOf(channels: number): number {
  if (channels === 1) return 0;
  if (channels === 2) return 4;
  if (channels === 3) return 2;
  return 6;
}

function packRows(image: RasterImage): Uint8Array {
  const { width, height, channels, bitDepth, data } = image;
  const stride = width * channels * (bitDepth / 8);
  const raw = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    raw[rowStart] = 0;
    if (bitDepth === 8) {
      raw.set((data as Uint8Array).subarray(y * stride, y * stride + stride), rowStart + 1);
    } else {
      const src = data as Uint16Array;
      let o = rowStart + 1;
      const base = y * width * channels;
      for (let i = 0; i < width * channels; i++) {
        const v = src[base + i] ?? 0;
        raw[o++] = (v >>> 8) & 0xff;
        raw[o++] = v & 0xff;
      }
    }
  }
  return raw;
}

function textChunk(keyword: string, text: string): Uint8Array {
  const key = keyword.slice(0, 79);
  const payload = new Uint8Array(key.length + 1 + text.length);
  for (let i = 0; i < key.length; i++) payload[i] = key.charCodeAt(i) & 0xff;
  for (let i = 0; i < text.length; i++) payload[key.length + 1 + i] = text.charCodeAt(i) & 0xff;
  return chunkBytes("tEXt", payload);
}

function itxtChunk(keyword: string, text: string): Uint8Array {
  const key = new TextEncoder().encode(keyword);
  const body = new TextEncoder().encode(text);
  const payload = new Uint8Array(key.length + 5 + body.length);
  payload.set(key, 0);
  payload[key.length] = 0;
  payload[key.length + 1] = 0;
  payload[key.length + 2] = 0;
  payload[key.length + 3] = 0;
  payload[key.length + 4] = 0;
  payload.set(body, key.length + 5);
  return chunkBytes("iTXt", payload);
}

export function encodePng(image: RasterImage): Uint8Array {
  const ihdr = new Uint8Array(13);
  const w: number[] = [];
  writeU32BE(w, image.width);
  writeU32BE(w, image.height);
  ihdr.set(w, 0);
  ihdr[8] = image.bitDepth;
  ihdr[9] = colorTypeOf(image.channels);
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const parts: Uint8Array[] = [new Uint8Array(PNG_SIG), chunkBytes("IHDR", ihdr)];

  if (image.cicp) {
    parts.push(
      chunkBytes(
        "cICP",
        new Uint8Array([image.cicp.primaries, image.cicp.transfer, image.cicp.matrix, image.cicp.fullRange ? 1 : 0]),
      ),
    );
  }
  if (image.masteringDisplay) parts.push(chunkBytes("mDCv", image.masteringDisplay));
  if (image.contentLight) parts.push(chunkBytes("cLLi", image.contentLight));
  if (image.icc) {
    const name = encodeLatin1Name("ICC Profile");
    const compressed = zlibSync(image.icc);
    const payload = new Uint8Array(name.length + 2 + compressed.length);
    payload.set(name, 0);
    payload[name.length] = 0;
    payload[name.length + 1] = 0;
    payload.set(compressed, name.length + 2);
    parts.push(chunkBytes("iCCP", payload));
  } else if (image.gamma) {
    const g = new Uint8Array(4);
    const gv = Math.round(image.gamma * 100000);
    g[0] = (gv >>> 24) & 0xff;
    g[1] = (gv >>> 16) & 0xff;
    g[2] = (gv >>> 8) & 0xff;
    g[3] = gv & 0xff;
    parts.push(chunkBytes("gAMA", g));
  }

  const compressed = zlibSync(packRows(image), { level: 6 });
  parts.push(chunkBytes("IDAT", compressed));

  if (image.exif) parts.push(chunkBytes("eXIf", image.exif));
  if (image.xmp) parts.push(itxtChunk("XML:com.adobe.xmp", image.xmp));
  if (image.textChunks) {
    for (const chunk of image.textChunks) {
      if (chunk.keyword === "XML:com.adobe.xmp") continue;
      parts.push(textChunk(chunk.keyword, chunk.text));
    }
  }
  parts.push(chunkBytes("IEND", new Uint8Array()));
  return concatBytes(parts);
}

function encodeLatin1Name(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function pngHasChunk(bytes: Uint8Array, type: string): boolean {
  return readPngChunks(bytes).some((c) => c.type === type);
}
