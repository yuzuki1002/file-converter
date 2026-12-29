import { ascii, latin1, readU16BE } from "../core/bytes";
import { decodePng, isPng, readPngChunks } from "../codecs/png";
import { inspectTiff, isTiff } from "../codecs/tiff";
import { inspectJpeg, isJpeg } from "../inspect/jpeg";
import { isWebp, readWebpChunks } from "../inspect/webp";
import { unzlibSync } from "fflate";
import type { OutputFormatId } from "../core/types";

export type RawMetadata = {
  exif: Uint8Array | null;
  xmp: Uint8Array | null;
  icc: Uint8Array | null;
};

const EMPTY: RawMetadata = { exif: null, xmp: null, icc: null };

export function extractRawMetadata(bytes: Uint8Array): RawMetadata {
  try {
    if (isPng(bytes)) return extractPngMetadata(bytes);
    if (isJpeg(bytes)) return extractJpegMetadata(bytes);
    if (isWebp(bytes)) return extractWebpMetadata(bytes);
    if (isTiff(bytes)) {
      const tiff = inspectTiff(bytes);
      return { exif: null, xmp: null, icc: tiff.icc?.slice() ?? null };
    }
  } catch {
    return EMPTY;
  }
  return EMPTY;
}

function extractPngMetadata(bytes: Uint8Array): RawMetadata {
  const png = decodePng(bytes);
  return {
    exif: png.exif?.slice() ?? null,
    xmp: pngXmpBytes(bytes) ?? (png.xmp ? new TextEncoder().encode(png.xmp) : null),
    icc: png.icc?.slice() ?? null,
  };
}

function pngXmpBytes(bytes: Uint8Array): Uint8Array | null {
  for (const chunk of readPngChunks(bytes)) {
    if (chunk.type !== "iTXt" && chunk.type !== "tEXt" && chunk.type !== "zTXt") continue;
    const nul = chunk.data.indexOf(0);
    if (nul < 0) continue;
    const keyword = latin1(chunk.data.subarray(0, nul));
    if (keyword !== "XML:com.adobe.xmp") continue;
    if (chunk.type === "tEXt") return chunk.data.subarray(nul + 1).slice();
    if (chunk.type === "zTXt") {
      try {
        return unzlibSync(chunk.data.subarray(nul + 2));
      } catch {
        return null;
      }
    }
    const compressed = chunk.data[nul + 1] === 1;
    let p = nul + 3;
    const langEnd = chunk.data.indexOf(0, p);
    if (langEnd < 0) return null;
    p = langEnd + 1;
    const transEnd = chunk.data.indexOf(0, p);
    if (transEnd < 0) return null;
    const payload = chunk.data.subarray(transEnd + 1);
    if (!compressed) return payload.slice();
    try {
      return unzlibSync(payload);
    } catch {
      return null;
    }
  }
  return null;
}

function extractJpegMetadata(bytes: Uint8Array): RawMetadata {
  const jpeg = inspectJpeg(bytes);
  return {
    exif: jpeg.exif?.slice() ?? null,
    xmp: jpegXmpBytes(bytes) ?? (jpeg.xmp ? new TextEncoder().encode(jpeg.xmp) : null),
    icc: jpeg.icc?.slice() ?? null,
  };
}

function jpegXmpBytes(bytes: Uint8Array): Uint8Array | null {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    let marker = bytes[offset + 1] ?? 0;
    offset += 2;
    while (marker === 0xff && offset < bytes.length) marker = bytes[offset++] ?? 0;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = readU16BE(bytes, offset);
    const start = offset + 2;
    const end = offset + length;
    if (end > bytes.length) break;
    const payload = bytes.subarray(start, end);
    if (marker === 0xe1 && ascii(payload, 0, 4) !== "Exif") {
      const header = "http://ns.adobe.com/xap/1.0/";
      if (latin1(payload.subarray(0, header.length)) === header) {
        let xml = header.length;
        if (payload[xml] === 0) xml++;
        return payload.subarray(xml).slice();
      }
    }
    offset += length;
  }
  return null;
}

function extractWebpMetadata(bytes: Uint8Array): RawMetadata {
  const chunks = readWebpChunks(bytes);
  const icc = chunks.find((c) => c.type === "ICCP")?.data.slice() ?? null;
  const exif = chunks.find((c) => c.type === "EXIF")?.data.slice() ?? null;
  const xmp = chunks.find((c) => c.type === "XMP ")?.data.slice() ?? null;
  return { exif, xmp, icc };
}

export function targetDrops(target: OutputFormatId): { exif: boolean; xmp: boolean; icc: boolean; text: boolean } {
  if (target === "png") return { exif: false, xmp: false, icc: false, text: false };
  if (target === "tiff") return { exif: true, xmp: true, icc: false, text: true };
  if (target === "webp-lossless") return { exif: false, xmp: false, icc: false, text: true };
  return { exif: true, xmp: true, icc: true, text: true };
}

export function safeBaseName(fileName: string): string {
  const base = fileName.split(/[/\\]/).pop() ?? "image";
  return base.replace(/\.[^.]+$/, "") || "image";
}

export function safeFileName(fileName: string): string {
  return fileName.split(/[/\\]/).pop() || "original";
}
