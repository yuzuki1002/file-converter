import type { CicpInfo, RasterImage } from "../core/types";

export type Plane = { data: Uint8Array; stride: number };

function clamp(v: number, max: number): number {
  if (v < 0) return 0;
  if (v > max) return max;
  return v;
}

function coeffs(matrix: number | undefined): { kr: number; kb: number } {
  if (matrix === 9 || matrix === 10) return { kr: 0.2627, kb: 0.0593 };
  if (matrix === 5 || matrix === 6) return { kr: 0.299, kb: 0.114 };
  return { kr: 0.2126, kb: 0.0722 };
}

export function yuvToRaster(opts: {
  width: number;
  height: number;
  format: string;
  planes: Plane[];
  bitDepth: 8 | 10 | 12;
  fullRange: boolean;
  matrix?: number;
  cicp?: CicpInfo;
  icc?: Uint8Array;
}): RasterImage {
  const { width, height, format, planes, bitDepth, fullRange } = opts;
  const outDepth: 8 | 16 = bitDepth > 8 ? 16 : 8;
  const maxOut = outDepth === 16 ? 65535 : 255;
  const shift = bitDepth > 8 ? 16 - bitDepth : 0;
  const hasAlpha = format.includes("A");
  const channels: 3 | 4 = hasAlpha ? 4 : 3;
  const data = outDepth === 16 ? new Uint16Array(width * height * channels) : new Uint8Array(width * height * channels);

  const readSample = (plane: Plane, x: number, y: number, bytesPer: number): number => {
    const o = y * plane.stride + x * bytesPer;
    if (bytesPer === 1) return plane.data[o] ?? 0;
    return (plane.data[o] ?? 0) | ((plane.data[o + 1] ?? 0) << 8);
  };

  const bytesPer = bitDepth > 8 ? 2 : 1;
  const subsampleX = format.startsWith("I444") || format.startsWith("RGB") || format.startsWith("BGR") ? 1 : 2;
  const subsampleY = format.startsWith("I420") || format.startsWith("NV12") ? 2 : 1;

  if (format === "RGBA" || format === "RGBX" || format === "BGRA" || format === "BGRX") {
    const plane = planes[0]!;
    const bgra = format.startsWith("BGR");
    const alpha = format.endsWith("A");
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = y * plane.stride + x * 4;
        const c0 = plane.data[o] ?? 0;
        const c1 = plane.data[o + 1] ?? 0;
        const c2 = plane.data[o + 2] ?? 0;
        const a = plane.data[o + 3] ?? 255;
        const di = (y * width + x) * (alpha ? 4 : 3);
        data[di] = bgra ? c2 : c0;
        data[di + 1] = c1;
        data[di + 2] = bgra ? c0 : c2;
        if (alpha) data[di + 3] = a;
      }
    }
    return { width, height, bitDepth: 8, channels: format.endsWith("A") ? 4 : 3, data: data as Uint8Array, cicp: opts.cicp, icc: opts.icc };
  }

  const yPlane = planes[0]!;
  const uPlane = format === "NV12" ? planes[1]! : planes[1]!;
  const vPlane = format === "NV12" ? planes[1]! : planes[2]!;
  const aPlane = hasAlpha ? planes[format === "NV12" ? 2 : 3] : undefined;
  const { kr, kb } = coeffs(opts.matrix);
  const kg = 1 - kr - kb;

  const maxCode = (1 << bitDepth) - 1;
  const yOffset = fullRange ? 0 : 16 << (bitDepth - 8);
  const cOffset = 128 << (bitDepth - 8);
  const yScale = fullRange ? 1 : maxCode / ((219 << (bitDepth - 8)) || 1);
  const cScale = fullRange ? 1 : maxCode / ((224 << (bitDepth - 8)) || 1);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let Y = readSample(yPlane, x, y, bytesPer);
      let U: number;
      let V: number;
      const cx = Math.floor(x / subsampleX);
      const cy = Math.floor(y / subsampleY);
      if (format === "NV12") {
        const o = cy * uPlane.stride + cx * 2;
        U = uPlane.data[o] ?? 0;
        V = uPlane.data[o + 1] ?? 0;
      } else {
        U = readSample(uPlane, cx, cy, bytesPer);
        V = readSample(vPlane, cx, cy, bytesPer);
      }
      const yf = (Y - yOffset) * yScale;
      const uf = (U - cOffset) * cScale;
      const vf = (V - cOffset) * cScale;
      let r = yf + 2 * (1 - kr) * vf;
      let b = yf + 2 * (1 - kb) * uf;
      let g = yf - (2 * (1 - kb) * kb * uf) / kg - (2 * (1 - kr) * kr * vf) / kg;
      const scaleOut = maxOut / maxCode;
      r = clamp(Math.round(r * scaleOut), maxOut);
      g = clamp(Math.round(g * scaleOut), maxOut);
      b = clamp(Math.round(b * scaleOut), maxOut);
      const di = (y * width + x) * channels;
      data[di] = r;
      data[di + 1] = g;
      data[di + 2] = b;
      if (hasAlpha && aPlane) {
        let a = readSample(aPlane, x, y, bytesPer);
        data[di + 3] = clamp(Math.round(a * scaleOut), maxOut);
      } else if (hasAlpha) {
        data[di + 3] = maxOut;
      }
      void shift;
    }
  }

  return {
    width,
    height,
    bitDepth: outDepth,
    channels,
    data,
    cicp: opts.cicp,
    icc: opts.icc,
  };
}

export function rotateRaster(image: RasterImage, rotation: number, flip: boolean): RasterImage {
  const rot = ((rotation % 360) + 360) % 360;
  if (rot === 0 && !flip) return image;
  if (![0, 90, 180, 270].includes(rot)) {
    throw new Error("直角以外の回転は画素を補間するため、無劣化切り出しでは適用できません");
  }
  const srcW = image.width;
  const srcH = image.height;
  const swap = rot === 90 || rot === 270;
  const dstW = swap ? srcH : srcW;
  const dstH = swap ? srcW : srcH;
  const channels = image.channels;
  const dst = image.bitDepth === 16 ? new Uint16Array(dstW * dstH * channels) : new Uint8Array(dstW * dstH * channels);
  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      let dx = x;
      let dy = y;
      if (rot === 90) {
        dx = srcH - 1 - y;
        dy = x;
      } else if (rot === 180) {
        dx = srcW - 1 - x;
        dy = srcH - 1 - y;
      } else if (rot === 270) {
        dx = y;
        dy = srcW - 1 - x;
      }
      if (flip) dx = dstW - 1 - dx;
      const si = (y * srcW + x) * channels;
      const di = (dy * dstW + dx) * channels;
      for (let c = 0; c < channels; c++) dst[di + c] = image.data[si + c] ?? 0;
    }
  }
  return { ...image, width: dstW, height: dstH, data: dst };
}
