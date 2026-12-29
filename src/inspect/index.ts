import { extensionOf, latin1, readU32BE, startsWith } from "../core/bytes";
import type { DetectedFormat, Inspection } from "../core/types";
import { inspectBmp, isBmp } from "../codecs/bmp";
import { decodeGif, isGif } from "../codecs/gif";
import { isPng, readPngChunks } from "../codecs/png";
import { inspectTiff, isTiff } from "../codecs/tiff";
import { inspectJpeg, isJpeg } from "./jpeg";
import { inspectWebp, isWebp } from "./webp";
import { inspectIsobmffImage, isIsobmff, looksLikeAvifBrand, looksLikeHeifBrand } from "./isobmff";

const FORMAT_LABEL: Record<DetectedFormat, string> = {
  png: "PNG",
  apng: "APNG（アニメーションPNG）",
  jpeg: "JPEG",
  "jpeg-ultra-hdr": "Ultra HDR JPEG",
  "webp-lossless": "WebP（ロスレス）",
  "webp-lossy": "WebP（非可逆）",
  "webp-animated": "アニメーションWebP",
  gif: "GIF",
  "gif-animated": "アニメーションGIF",
  bmp: "BMP",
  tiff: "TIFF",
  avif: "AVIF",
  "avif-animated": "アニメーションAVIF",
  heif: "HEIF/HEIC",
  jxl: "JPEG XL",
  svg: "SVG",
  mp4: "MP4",
  webm: "WebM",
  mov: "QuickTime MOV",
  mkv: "Matroska",
  unknown: "不明",
};

const FORMAT_MIME: Record<DetectedFormat, string> = {
  png: "image/png",
  apng: "image/apng",
  jpeg: "image/jpeg",
  "jpeg-ultra-hdr": "image/jpeg",
  "webp-lossless": "image/webp",
  "webp-lossy": "image/webp",
  "webp-animated": "image/webp",
  gif: "image/gif",
  "gif-animated": "image/gif",
  bmp: "image/bmp",
  tiff: "image/tiff",
  avif: "image/avif",
  "avif-animated": "image/avif",
  heif: "image/heif",
  jxl: "image/jxl",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  unknown: "application/octet-stream",
};

const EXT_FORMAT: Record<string, DetectedFormat[]> = {
  png: ["png", "apng"],
  apng: ["apng", "png"],
  jpg: ["jpeg", "jpeg-ultra-hdr"],
  jpeg: ["jpeg", "jpeg-ultra-hdr"],
  jpe: ["jpeg", "jpeg-ultra-hdr"],
  webp: ["webp-lossless", "webp-lossy", "webp-animated"],
  gif: ["gif", "gif-animated"],
  bmp: ["bmp"],
  tif: ["tiff"],
  tiff: ["tiff"],
  avif: ["avif", "avif-animated"],
  heic: ["heif"],
  heif: ["heif"],
  jxl: ["jxl"],
  svg: ["svg"],
  mp4: ["mp4", "mov"],
  m4v: ["mp4"],
  webm: ["webm"],
  mov: ["mov", "mp4"],
  mkv: ["mkv"],
};

function cicpNames(primaries: number, transfer: number): { primaries: string; transfer: string } {
  const p =
    primaries === 1
      ? "BT.709"
      : primaries === 9
        ? "BT.2020"
        : primaries === 11
          ? "Display P3"
          : primaries === 12
            ? "Display P3（D65）"
            : `原色コード ${primaries}`;
  const t =
    transfer === 1 || transfer === 6 || transfer === 14 || transfer === 15
      ? "BT.709系"
      : transfer === 8
        ? "リニア"
        : transfer === 13
          ? "sRGB"
          : transfer === 16
            ? "PQ"
            : transfer === 18
              ? "HLG"
              : `伝達コード ${transfer}`;
  return { primaries: p, transfer: t };
}

function emptyInspection(fileName: string, fileSize: number): Inspection {
  return {
    format: "unknown",
    formatLabel: FORMAT_LABEL.unknown,
    mime: FORMAT_MIME.unknown,
    width: null,
    height: null,
    bitDepth: null,
    bitsPerChannel: null,
    colorModel: "不明",
    hasAlpha: false,
    animated: false,
    frameCount: null,
    vector: false,
    losslessEncoding: null,
    hdr: false,
    hdrReasons: [],
    color: {
      icc: false,
      iccBytes: 0,
      cicp: null,
      primaries: null,
      transfer: null,
      masteringDisplay: false,
      contentLight: false,
      gamma: false,
    },
    metadata: { exif: false, xmp: false, icc: false, text: false, iptc: false },
    notes: [],
    extensionMismatch: false,
    fileName,
    fileSize,
  };
}

function isSvg(bytes: Uint8Array): boolean {
  const head = latin1(bytes.subarray(0, Math.min(bytes.length, 512))).trimStart();
  return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg")) || head.startsWith("<!DOCTYPE svg");
}

function isJxl(bytes: Uint8Array): boolean {
  if (startsWith(bytes, [0xff, 0x0a])) return true;
  return startsWith(bytes, [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
}

function isEbml(bytes: Uint8Array): boolean {
  return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
}

function ebmlDocType(bytes: Uint8Array): string | null {
  const limit = Math.min(bytes.length, 4096);
  const text = latin1(bytes.subarray(0, limit));
  if (text.includes("webm")) return "webm";
  if (text.includes("matroska")) return "mkv";
  return null;
}

export function inspectBytes(input: ArrayBuffer | Uint8Array, fileName = "untitled"): Inspection {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const info = emptyInspection(fileName, bytes.length);
  const ext = extensionOf(fileName);

  try {
    if (isPng(bytes)) {
      const chunks = readPngChunks(bytes);
      const ihdr = chunks.find((c) => c.type === "IHDR")!.data;
      const bitDepth = ihdr[8] ?? 8;
      const colorType = ihdr[9] ?? 0;
      const animated = chunks.some((c) => c.type === "acTL");
      const actl = chunks.find((c) => c.type === "acTL");
      info.format = animated ? "apng" : "png";
      info.width = readU32BE(ihdr, 0);
      info.height = readU32BE(ihdr, 4);
      info.bitDepth = bitDepth;
      info.bitsPerChannel = [bitDepth];
      info.colorModel =
        colorType === 0 ? "グレースケール" : colorType === 2 ? "RGB" : colorType === 3 ? "パレット" : colorType === 4 ? "グレースケール+α" : "RGBA";
      info.hasAlpha = colorType === 4 || colorType === 6 || chunks.some((c) => c.type === "tRNS");
      info.animated = animated;
      info.frameCount = animated && actl ? readU32BE(actl.data, 0) : 1;
      info.losslessEncoding = true;
      const iccp = chunks.find((c) => c.type === "iCCP");
      const cicp = chunks.find((c) => c.type === "cICP");
      info.color.icc = !!iccp;
      info.color.iccBytes = iccp ? iccp.data.length : 0;
      info.metadata.icc = !!iccp;
      if (cicp && cicp.data.length >= 4) {
        info.color.cicp = {
          primaries: cicp.data[0] ?? 0,
          transfer: cicp.data[1] ?? 0,
          matrix: cicp.data[2] ?? 0,
          fullRange: (cicp.data[3] ?? 0) === 1,
        };
        const names = cicpNames(info.color.cicp.primaries, info.color.cicp.transfer);
        info.color.primaries = names.primaries;
        info.color.transfer = names.transfer;
        if (info.color.cicp.transfer === 16) info.hdrReasons.push("PQ（cICP）");
        if (info.color.cicp.transfer === 18) info.hdrReasons.push("HLG（cICP）");
        if (info.color.cicp.primaries === 9) info.hdrReasons.push("BT.2020（cICP）");
      }
      info.color.masteringDisplay = chunks.some((c) => c.type === "mDCv");
      info.color.contentLight = chunks.some((c) => c.type === "cLLi");
      info.color.gamma = chunks.some((c) => c.type === "gAMA");
      if (info.color.masteringDisplay) info.hdrReasons.push("mDCv");
      if (info.color.contentLight) info.hdrReasons.push("cLLi");
      info.hdr =
        info.hdrReasons.length > 0 ||
        (bitDepth > 8 && (info.color.cicp?.transfer === 16 || info.color.cicp?.transfer === 18));
      if (bitDepth > 8) info.notes.push(`${bitDepth}ビットのPNGです`);
      info.metadata.exif = chunks.some((c) => c.type === "eXIf");
      info.metadata.text = chunks.some((c) => c.type === "tEXt" || c.type === "zTXt" || c.type === "iTXt");
      info.metadata.xmp = chunks.some((c) => {
        if (c.type !== "iTXt" && c.type !== "tEXt") return false;
        return latin1(c.data.subarray(0, 32)).includes("XML:com.adobe.xmp");
      });
    } else if (isJpeg(bytes)) {
      const jpeg = inspectJpeg(bytes);
      info.format = jpeg.ultraHdr ? "jpeg-ultra-hdr" : "jpeg";
      info.width = jpeg.width;
      info.height = jpeg.height;
      info.bitDepth = jpeg.bitDepth;
      info.bitsPerChannel = [jpeg.bitDepth];
      info.colorModel = jpeg.components === 1 ? "グレースケール" : jpeg.components === 4 ? "CMYK/YCCK" : "YCbCr/RGB";
      info.losslessEncoding = false;
      info.color.icc = !!jpeg.icc;
      info.color.iccBytes = jpeg.icc?.length ?? 0;
      info.metadata.icc = !!jpeg.icc;
      info.metadata.exif = !!jpeg.exif;
      info.metadata.xmp = !!jpeg.xmp;
      info.jpeg = {
        progressive: jpeg.progressive,
        sofMarker: jpeg.sofMarker,
        components: jpeg.components,
        adobeTransform: jpeg.adobeTransform,
      };
      if (jpeg.bitDepth > 8) info.notes.push(`${jpeg.bitDepth}ビットJPEGです`);
      if (jpeg.ultraHdr) {
        info.hdr = true;
        info.hdrReasons.push(...jpeg.gainMapHints, "Ultra HDR / ゲインマップ");
      }
      if (jpeg.components === 4) info.notes.push("4成分JPEGです");
    } else if (isWebp(bytes)) {
      const webp = inspectWebp(bytes);
      info.format = webp.animated ? "webp-animated" : webp.lossless ? "webp-lossless" : "webp-lossy";
      info.width = webp.width;
      info.height = webp.height;
      info.bitDepth = 8;
      info.colorModel = webp.hasAlpha ? "RGBA" : "RGB";
      info.hasAlpha = webp.hasAlpha;
      info.animated = webp.animated;
      info.frameCount = webp.frameCount;
      info.losslessEncoding = webp.lossless;
      info.color.icc = !!webp.icc;
      info.color.iccBytes = webp.icc?.length ?? 0;
      info.metadata.icc = !!webp.icc;
      info.metadata.exif = !!webp.exif;
      info.metadata.xmp = !!webp.xmp;
    } else if (isGif(bytes)) {
      const gif = decodeGif(bytes);
      info.format = gif.frames.length > 1 ? "gif-animated" : "gif";
      info.width = gif.width;
      info.height = gif.height;
      info.bitDepth = 8;
      info.colorModel = "パレット";
      info.hasAlpha = gif.frames.some((f) => f.transparentIndex !== null);
      info.animated = gif.frames.length > 1;
      info.frameCount = gif.frames.length;
      info.losslessEncoding = true;
    } else if (isBmp(bytes)) {
      const bmp = inspectBmp(bytes);
      info.format = "bmp";
      info.width = bmp.width;
      info.height = bmp.height;
      info.bitDepth = bmp.bitCount >= 24 ? 8 : bmp.bitCount;
      info.colorModel = bmp.bitCount === 32 ? "BGRA" : "BGR";
      info.hasAlpha = bmp.hasAlpha;
      info.frameCount = 1;
      info.losslessEncoding = bmp.compression === 0 || bmp.compression === 3;
      if (bmp.compression !== 0 && bmp.compression !== 3) info.notes.push("圧縮BMPです");
    } else if (isTiff(bytes)) {
      const tiff = inspectTiff(bytes);
      info.format = "tiff";
      info.width = tiff.width;
      info.height = tiff.height;
      info.bitDepth = Math.max(...tiff.bitsPerSample);
      info.bitsPerChannel = tiff.bitsPerSample;
      info.colorModel = tiff.photometric === 1 ? "グレースケール" : tiff.photometric === 2 ? "RGB" : `Photometric ${tiff.photometric}`;
      info.hasAlpha = tiff.hasAlpha;
      info.frameCount = 1;
      info.losslessEncoding = tiff.compression === 1 || tiff.compression === 5 || tiff.compression === 8 || tiff.compression === 32946;
      info.color.icc = !!tiff.icc;
      info.color.iccBytes = tiff.icc?.length ?? 0;
      info.metadata.icc = !!tiff.icc;
      if ((info.bitDepth ?? 0) > 8) info.notes.push(`${info.bitDepth}ビットTIFFです`);
      if (tiff.compression !== 1) info.notes.push("圧縮TIFFです");
    } else if (isJxl(bytes)) {
      info.format = "jxl";
      info.notes.push("JPEG XLの詳細なビット深度は、コンテナ先頭のシグネチャから形式のみ確定しています");
      info.losslessEncoding = null;
      // Best-effort: look for a following jxlc/jxlp is not bit depth. Leave unknown unless we find a hint.
      info.bitDepth = null;
    } else if (isIsobmff(bytes)) {
      const iso = inspectIsobmffImage(bytes);
      const brands = [iso.brand, ...iso.compatible];
      if (looksLikeAvifBrand(iso.brand, iso.compatible)) {
        info.format = iso.animated ? "avif-animated" : "avif";
        info.animated = iso.animated;
      } else if (looksLikeHeifBrand(iso.brand, iso.compatible)) {
        info.format = "heif";
      } else if (brands.some((b) => b.startsWith("qt") || b === "qt  ")) {
        info.format = "mov";
      } else {
        info.format = "mp4";
      }
      info.width = iso.width;
      info.height = iso.height;
      info.bitDepth = iso.bitDepth;
      info.hasAlpha = iso.hasAlpha;
      info.animated = info.animated || iso.animated;
      info.frameCount = info.animated ? null : 1;
      info.color.icc = !!iso.icc;
      info.color.iccBytes = iso.icc?.length ?? 0;
      info.metadata.icc = !!iso.icc;
      info.color.cicp = iso.cicp;
      if (iso.cicp) {
        const names = cicpNames(iso.cicp.primaries, iso.cicp.transfer);
        info.color.primaries = names.primaries;
        info.color.transfer = names.transfer;
      }
      info.hdr = iso.hdr;
      info.hdrReasons = iso.hdrReasons;
      if (info.format === "mp4" || info.format === "mov") {
        info.notes.push("動画コンテナです。フレーム切り出しタブで扱います");
      }
    } else if (isEbml(bytes)) {
      const doc = ebmlDocType(bytes);
      info.format = doc === "webm" ? "webm" : "mkv";
      info.notes.push("動画コンテナです。フレーム切り出しタブで扱います");
    } else if (isSvg(bytes)) {
      info.format = "svg";
      info.vector = true;
      info.losslessEncoding = true;
      info.colorModel = "ベクター";
      info.notes.push("SVGはベクター形式です");
      const text = latin1(bytes.subarray(0, Math.min(bytes.length, 4000)));
      const wm = /width=["']([\d.]+)/.exec(text);
      const hm = /height=["']([\d.]+)/.exec(text);
      if (wm) info.width = Number(wm[1]);
      if (hm) info.height = Number(hm[1]);
    } else {
      info.notes.push("対応する画像・動画シグネチャを検出できませんでした");
    }
  } catch (error) {
    info.notes.push(error instanceof Error ? error.message : "解析中にエラーが発生しました");
  }

  info.formatLabel = FORMAT_LABEL[info.format];
  info.mime = FORMAT_MIME[info.format];
  const expected = EXT_FORMAT[ext];
  info.extensionMismatch = !!ext && !!expected && !expected.includes(info.format) && info.format !== "unknown";
  if (!expected && ext && info.format !== "unknown") {
    // Unknown extension is not necessarily a mismatch if the content is recognized.
    info.extensionMismatch = false;
  }
  if (ext && expected && info.format !== "unknown" && !expected.includes(info.format)) info.extensionMismatch = true;
  if (ext && !expected && info.format !== "unknown") {
    const knownExts = Object.keys(EXT_FORMAT);
    if (!knownExts.includes(ext)) info.extensionMismatch = true;
  }
  return info;
}

export function isVideoFormat(format: DetectedFormat): boolean {
  return format === "mp4" || format === "webm" || format === "mov" || format === "mkv";
}

export function isAnimatedImage(format: DetectedFormat): boolean {
  return format === "apng" || format === "gif-animated" || format === "webp-animated" || format === "avif-animated";
}

export { FORMAT_LABEL };
