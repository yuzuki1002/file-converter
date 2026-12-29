import type { RasterImage } from "../core/types";

export function rgbaFromImageLike(image: { data: Uint8ClampedArray | Uint8Array; width: number; height: number }): RasterImage {
  return {
    width: image.width,
    height: image.height,
    bitDepth: 8,
    channels: 4,
    data: new Uint8Array(image.data),
  };
}

export function toRgba8(image: RasterImage): { width: number; height: number; data: Uint8ClampedArray } {
  if (image.bitDepth !== 8) throw new Error("8ビット画像だけをこの経路で扱えます");
  const src = image.data as Uint8Array;
  const out = new Uint8ClampedArray(image.width * image.height * 4);
  for (let i = 0, p = 0; i < image.width * image.height; i++) {
    const s = i * image.channels;
    if (image.channels === 1) {
      out[p++] = src[s] ?? 0;
      out[p++] = src[s] ?? 0;
      out[p++] = src[s] ?? 0;
      out[p++] = 255;
    } else if (image.channels === 2) {
      out[p++] = src[s] ?? 0;
      out[p++] = src[s] ?? 0;
      out[p++] = src[s] ?? 0;
      out[p++] = src[s + 1] ?? 0;
    } else if (image.channels === 3) {
      out[p++] = src[s] ?? 0;
      out[p++] = src[s + 1] ?? 0;
      out[p++] = src[s + 2] ?? 0;
      out[p++] = 255;
    } else {
      out[p++] = src[s] ?? 0;
      out[p++] = src[s + 1] ?? 0;
      out[p++] = src[s + 2] ?? 0;
      out[p++] = src[s + 3] ?? 0;
    }
  }
  return { width: image.width, height: image.height, data: out };
}

export function pixelsEqual(a: RasterImage, b: RasterImage): boolean {
  if (a.width !== b.width || a.height !== b.height || a.channels !== b.channels || a.bitDepth !== b.bitDepth) return false;
  if (a.data.length !== b.data.length) return false;
  for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) return false;
  return true;
}

export function maxAbsDiff(a: RasterImage, b: RasterImage): number {
  if (a.data.length !== b.data.length) return Number.POSITIVE_INFINITY;
  let max = 0;
  for (let i = 0; i < a.data.length; i++) max = Math.max(max, Math.abs((a.data[i] ?? 0) - (b.data[i] ?? 0)));
  return max;
}

export function cloneRaster(image: RasterImage): RasterImage {
  return {
    ...image,
    data: image.data.slice() as Uint8Array | Uint16Array,
    icc: image.icc?.slice(),
    exif: image.exif?.slice(),
    masteringDisplay: image.masteringDisplay?.slice(),
    contentLight: image.contentLight?.slice(),
    textChunks: image.textChunks?.map((t) => ({ ...t })),
  };
}
