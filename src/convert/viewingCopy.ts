import { decodePng, encodePng, isPng } from "../codecs/png";
import { decodeBmp, inspectBmp, isBmp } from "../codecs/bmp";
import { decodeGifFirstFrame, isGif } from "../codecs/gif";
import { decodeTiff, inspectTiff, isTiff } from "../codecs/tiff";
import { inspectBytes } from "../inspect";
import type { RasterImage } from "../core/types";
import { decodeJpegRgba, decodeWebpRgba } from "../codecs/wasm";
import { rgbaFromImageLike } from "../codecs/pixels";

function toViewingRaster(image: RasterImage): RasterImage {
  const count = image.width * image.height * image.channels;
  const data = new Uint8Array(count);
  if (image.bitDepth === 16) {
    const src = image.data as Uint16Array;
    for (let i = 0; i < count; i++) data[i] = (src[i] ?? 0) >> 8;
  } else {
    data.set(image.data as Uint8Array);
  }
  return {
    width: image.width,
    height: image.height,
    bitDepth: 8,
    channels: image.channels,
    data,
  };
}

async function decodeNative(bytes: Uint8Array, fileName: string): Promise<RasterImage | null> {
  const info = inspectBytes(bytes, fileName);
  if (info.vector || info.format === "svg" || info.format === "unknown") return null;
  try {
    if (isPng(bytes) && (info.format === "png" || info.format === "apng")) return decodePng(bytes);
    if (isBmp(bytes) && (inspectBmp(bytes).compression === 0 || inspectBmp(bytes).compression === 3)) return decodeBmp(bytes);
    if (isGif(bytes)) return decodeGifFirstFrame(bytes);
    if (isTiff(bytes) && inspectTiff(bytes).compression === 1) return decodeTiff(bytes);
    if (info.format === "jpeg" || info.format === "jpeg-ultra-hdr") {
      if ((info.bitDepth ?? 8) !== 8 || info.jpeg?.components === 4) return null;
      return rgbaFromImageLike(await decodeJpegRgba(bytes));
    }
    if (info.format === "webp-lossless" || info.format === "webp-lossy" || info.format === "webp-animated") {
      return rgbaFromImageLike(await decodeWebpRgba(bytes));
    }
  } catch {
    return null;
  }
  return null;
}

async function decodeWithBrowser(bytes: Uint8Array, mime: string): Promise<RasterImage | null> {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") return null;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const bitmap = await createImageBitmap(new Blob([copy], { type: mime || "application/octet-stream" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      bitmap.close();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    bitmap.close();
    return {
      width: image.width,
      height: image.height,
      bitDepth: 8,
      channels: 4,
      data: new Uint8Array(image.data),
    };
  } catch {
    return null;
  }
}

export async function makeViewingCopy(bytes: Uint8Array, fileName: string): Promise<Uint8Array | null> {
  const info = inspectBytes(bytes, fileName);
  if (info.vector || info.format === "svg") return null;
  const native = await decodeNative(bytes, fileName);
  const image = native ?? (await decodeWithBrowser(bytes, info.mime));
  if (!image) return null;
  return encodePng(toViewingRaster(image));
}
