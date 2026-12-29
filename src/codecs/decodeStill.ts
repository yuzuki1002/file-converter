import { inspectBytes } from "../inspect";
import { inspectJpeg } from "../inspect/jpeg";
import type { RasterImage } from "../core/types";
import { decodeBmp } from "./bmp";
import { decodeGifFirstFrame } from "./gif";
import { decodePng } from "./png";
import { rgbaFromImageLike } from "./pixels";
import { decodeTiff } from "./tiff";
import { decodeJpegRgba, decodeWebpRgba } from "./wasm";

export async function decodeStillImage(bytes: Uint8Array, fileName = "image"): Promise<RasterImage> {
  const info = inspectBytes(bytes, fileName);
  if (info.vector) throw new Error("SVGなどのベクター形式はラスタライズしません");
  if (info.animated) throw new Error("アニメーション画像の単一フレーム切り出しは、フレーム切り出しタブで行います");

  if (info.format === "png") {
    const png = decodePng(bytes);
    return {
      width: png.width,
      height: png.height,
      bitDepth: png.bitDepth,
      channels: png.channels,
      data: png.data,
      icc: png.icc,
      cicp: png.cicp,
      masteringDisplay: png.masteringDisplay,
      contentLight: png.contentLight,
      exif: png.exif,
      xmp: png.xmp,
      textChunks: png.textChunks,
      gamma: png.gamma,
    };
  }
  if (info.format === "jpeg" || info.format === "jpeg-ultra-hdr") {
    const jpeg = inspectJpeg(bytes);
    if (jpeg.bitDepth !== 8) throw new Error(`${jpeg.bitDepth}ビットJPEGは、ブラウザ内でビット深度を落とさずに復号できません`);
    if (jpeg.components === 4) throw new Error("CMYK JPEGは、色を落とさずに復号できる経路がありません");
    if (jpeg.ultraHdr) throw new Error("Ultra HDR JPEGのゲインマップを無劣化で保持できないため停止しました");
    const decoded = rgbaFromImageLike(await decodeJpegRgba(bytes));
    decoded.icc = jpeg.icc ?? undefined;
    decoded.exif = jpeg.exif ?? undefined;
    decoded.xmp = jpeg.xmp ?? undefined;
    if (jpeg.components === 1) {
      const gray = new Uint8Array(decoded.width * decoded.height);
      const src = decoded.data as Uint8Array;
      for (let i = 0; i < gray.length; i++) gray[i] = src[i * 4] ?? 0;
      return { ...decoded, channels: 1, data: gray };
    }
    // JPEG has no alpha; keep RGB to avoid inventing an alpha channel.
    const rgb = new Uint8Array(decoded.width * decoded.height * 3);
    const src = decoded.data as Uint8Array;
    for (let i = 0, s = 0, d = 0; i < decoded.width * decoded.height; i++, s += 4, d += 3) {
      rgb[d] = src[s] ?? 0;
      rgb[d + 1] = src[s + 1] ?? 0;
      rgb[d + 2] = src[s + 2] ?? 0;
    }
    return { ...decoded, channels: 3, data: rgb };
  }
  if (info.format === "webp-lossless" || info.format === "webp-lossy") {
    const decoded = rgbaFromImageLike(await decodeWebpRgba(bytes));
    const { inspectWebp } = await import("../inspect/webp");
    const webp = inspectWebp(bytes);
    decoded.icc = webp.icc ?? undefined;
    decoded.exif = webp.exif ?? undefined;
    decoded.xmp = webp.xmp ?? undefined;
    if (!webp.hasAlpha) {
      const rgb = new Uint8Array(decoded.width * decoded.height * 3);
      const src = decoded.data as Uint8Array;
      let opaque = true;
      for (let i = 0; i < decoded.width * decoded.height; i++) {
        if ((src[i * 4 + 3] ?? 255) !== 255) opaque = false;
      }
      if (opaque) {
        for (let i = 0, s = 0, d = 0; i < decoded.width * decoded.height; i++, s += 4, d += 3) {
          rgb[d] = src[s] ?? 0;
          rgb[d + 1] = src[s + 1] ?? 0;
          rgb[d + 2] = src[s + 2] ?? 0;
        }
        return { ...decoded, channels: 3, data: rgb };
      }
    }
    return decoded;
  }
  if (info.format === "gif") return decodeGifFirstFrame(bytes);
  if (info.format === "bmp") return decodeBmp(bytes);
  if (info.format === "tiff") {
    const tiff = decodeTiff(bytes);
    return tiff;
  }
  if (info.format === "avif" || info.format === "heif" || info.format === "jxl") {
    throw new Error(`${info.formatLabel}は、ビット深度とHDRを保証して復号できる経路がこの環境にないため停止しました`);
  }
  throw new Error(`${info.formatLabel}はこの変換経路では扱えません`);
}
