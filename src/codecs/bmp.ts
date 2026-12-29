import { readI32LE, readU16LE, readU32LE } from "../core/bytes";
import type { RasterImage } from "../core/types";

export function isBmp(bytes: Uint8Array): boolean {
  return bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d;
}

export type BmpInfo = {
  width: number;
  height: number;
  bitCount: number;
  compression: number;
  hasAlpha: boolean;
};

export function inspectBmp(bytes: Uint8Array): BmpInfo {
  if (!isBmp(bytes)) throw new Error("BMPではありません");
  const dib = readU32LE(bytes, 14);
  if (dib < 40) throw new Error("未対応のBMPヘッダーです");
  const width = readI32LE(bytes, 18);
  const heightRaw = readI32LE(bytes, 22);
  const bitCount = readU16LE(bytes, 28);
  const compression = readU32LE(bytes, 30);
  return {
    width: Math.abs(width),
    height: Math.abs(heightRaw),
    bitCount,
    compression,
    hasAlpha: bitCount === 32,
  };
}

export function decodeBmp(bytes: Uint8Array): RasterImage {
  const info = inspectBmp(bytes);
  if (info.compression !== 0 && info.compression !== 3) {
    throw new Error("圧縮BMPは無劣化デコードの対象外です");
  }
  const offset = readU32LE(bytes, 10);
  const heightRaw = readI32LE(bytes, 22);
  const topDown = heightRaw < 0;
  const width = info.width;
  const height = info.height;
  const bitCount = info.bitCount;
  if (![8, 24, 32].includes(bitCount)) throw new Error("このBMPのビット深度には対応していません");

  let palette: Uint8Array | null = null;
  if (bitCount === 8) {
    const dib = readU32LE(bytes, 14);
    const paletteOffset = 14 + dib;
    palette = bytes.subarray(paletteOffset, offset);
  }

  const rowSize = Math.floor((bitCount * width + 31) / 32) * 4;
  const channels: 1 | 3 | 4 = bitCount === 8 ? 3 : bitCount === 24 ? 3 : 4;
  const data = new Uint8Array(width * height * channels);

  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const row = offset + srcY * rowSize;
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * channels;
      if (bitCount === 8) {
        const idx = bytes[row + x] ?? 0;
        const p = idx * 4;
        data[dst] = palette?.[p + 2] ?? 0;
        data[dst + 1] = palette?.[p + 1] ?? 0;
        data[dst + 2] = palette?.[p] ?? 0;
      } else if (bitCount === 24) {
        const p = row + x * 3;
        data[dst] = bytes[p + 2] ?? 0;
        data[dst + 1] = bytes[p + 1] ?? 0;
        data[dst + 2] = bytes[p] ?? 0;
      } else {
        const p = row + x * 4;
        data[dst] = bytes[p + 2] ?? 0;
        data[dst + 1] = bytes[p + 1] ?? 0;
        data[dst + 2] = bytes[p] ?? 0;
        data[dst + 3] = bytes[p + 3] ?? 0;
      }
    }
  }

  return { width, height, bitDepth: 8, channels, data };
}

export function encodeBmp(image: RasterImage): Uint8Array {
  if (image.bitDepth !== 8) throw new Error("BMPは8ビットのみ書き出せます");
  const hasAlpha = image.channels === 2 || image.channels === 4;
  const bitCount = hasAlpha ? 32 : 24;
  const rowSize = Math.floor((bitCount * image.width + 31) / 32) * 4;
  const pixelSize = rowSize * image.height;
  const offset = 54;
  const out = new Uint8Array(offset + pixelSize);
  out[0] = 0x42;
  out[1] = 0x4d;
  const fileSize = out.length;
  out[2] = fileSize & 0xff;
  out[3] = (fileSize >>> 8) & 0xff;
  out[4] = (fileSize >>> 16) & 0xff;
  out[5] = (fileSize >>> 24) & 0xff;
  out[10] = offset;
  out[14] = 40;
  const w = image.width;
  const h = image.height;
  out[18] = w & 0xff;
  out[19] = (w >>> 8) & 0xff;
  out[20] = (w >>> 16) & 0xff;
  out[21] = (w >>> 24) & 0xff;
  out[22] = h & 0xff;
  out[23] = (h >>> 8) & 0xff;
  out[24] = (h >>> 16) & 0xff;
  out[25] = (h >>> 24) & 0xff;
  out[26] = 1;
  out[28] = bitCount;
  const data = image.data as Uint8Array;
  for (let y = 0; y < image.height; y++) {
    const srcY = image.height - 1 - y;
    const row = offset + y * rowSize;
    for (let x = 0; x < image.width; x++) {
      const src = (srcY * image.width + x) * image.channels;
      let r = 0,
        g = 0,
        b = 0,
        a = 255;
      if (image.channels === 1) {
        r = g = b = data[src] ?? 0;
      } else if (image.channels === 2) {
        r = g = b = data[src] ?? 0;
        a = data[src + 1] ?? 0;
      } else {
        r = data[src] ?? 0;
        g = data[src + 1] ?? 0;
        b = data[src + 2] ?? 0;
        a = image.channels === 4 ? (data[src + 3] ?? 0) : 255;
      }
      if (hasAlpha) {
        const p = row + x * 4;
        out[p] = b;
        out[p + 1] = g;
        out[p + 2] = r;
        out[p + 3] = a;
      } else {
        const p = row + x * 3;
        out[p] = b;
        out[p + 1] = g;
        out[p + 2] = r;
      }
    }
  }
  return out;
}
