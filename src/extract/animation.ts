import { inspectBytes } from "../inspect";
import { decodeGif, compositeGifFrames } from "../codecs/gif";
import { decodePng, readPngChunks, encodePng } from "../codecs/png";
import { concatBytes, readU32BE } from "../core/bytes";
import type { RasterImage } from "../core/types";
import { decodeWebpRgba } from "../codecs/wasm";
import { rgbaFromImageLike } from "../codecs/pixels";
import { inspectWebp } from "../inspect/webp";
import { extractWebpFrameBitstream } from "../codecs/webpContainer";

export type AnimationInfo = {
  kind: "gif" | "apng" | "webp";
  width: number;
  height: number;
  frameCount: number;
  delaysMs: number[];
};

function crcIgnore(): void {}

function buildPngFromFrame(ihdrSource: Uint8Array, frameData: Uint8Array, width: number, height: number, chunks: { type: string; data: Uint8Array }[]): Uint8Array {
  // Reuse original IHDR fields but override width/height for the frame.
  const ihdr = ihdrSource.slice();
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  const image: RasterImage = {
    width,
    height,
    bitDepth: 8,
    channels: 4,
    data: new Uint8Array(width * height * 4),
  };
  void image;
  const parts: Uint8Array[] = [];
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  parts.push(sig);
  const pushChunk = (type: string, data: Uint8Array) => {
    // encode via a tiny PNG then steal? Use encodePng only for pixels. Here assemble manually with crc from png module by encoding empty? 
    // Simpler: write using encode path after decode. We'll construct bytes with zlib already in frameData as fdAT/IDAT payload.
    const out = new Uint8Array(12 + data.length);
    out[0] = (data.length >>> 24) & 0xff;
    out[1] = (data.length >>> 16) & 0xff;
    out[2] = (data.length >>> 8) & 0xff;
    out[3] = data.length & 0xff;
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    // CRC
    const crc = crc32(out.subarray(4, 8 + data.length));
    out[8 + data.length] = (crc >>> 24) & 0xff;
    out[9 + data.length] = (crc >>> 16) & 0xff;
    out[10 + data.length] = (crc >>> 8) & 0xff;
    out[11 + data.length] = crc & 0xff;
    parts.push(out);
  };
  pushChunk("IHDR", ihdr);
  for (const type of ["PLTE", "tRNS", "iCCP", "cICP"]) {
    const found = chunks.find((c) => c.type === type);
    if (found) pushChunk(type, found.data);
  }
  pushChunk("IDAT", frameData);
  pushChunk("IEND", new Uint8Array());
  void encodePng;
  return concatBytes(parts);
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i] ?? 0;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

type ApngFrame = {
  width: number;
  height: number;
  x: number;
  y: number;
  delayMs: number;
  dispose: number;
  blend: number;
  data: Uint8Array;
};

function parseApng(bytes: Uint8Array): { width: number; height: number; frames: ApngFrame[]; ihdr: Uint8Array; chunks: { type: string; data: Uint8Array }[] } {
  const chunks = readPngChunks(bytes);
  const ihdr = chunks.find((c) => c.type === "IHDR")!.data;
  const width = readU32BE(ihdr, 0);
  const height = readU32BE(ihdr, 4);
  const frames: ApngFrame[] = [];
  let current: ApngFrame | null = null;
  let seenFctl = false;
  let idat: Uint8Array[] = [];
  let defaultIsFrame = false;

  const flushIdatAsDefault = () => {
    if (!defaultIsFrame || idat.length === 0) return;
    const data = concatBytes(idat);
    if (current && frames.length === 0) current.data = data;
    else if (!current) {
      frames.push({
        width,
        height,
        x: 0,
        y: 0,
        delayMs: 0,
        dispose: 0,
        blend: 0,
        data,
      });
    }
    idat = [];
  };

  for (const chunk of chunks) {
    if (chunk.type === "fcTL") {
      flushIdatAsDefault();
      if (current && current.data.length) frames.push(current);
      seenFctl = true;
      const seq = readU32BE(chunk.data, 0);
      void seq;
      current = {
        width: readU32BE(chunk.data, 4),
        height: readU32BE(chunk.data, 8),
        x: readU32BE(chunk.data, 12),
        y: readU32BE(chunk.data, 16),
        delayMs: Math.round(((readU16(chunk.data, 20) || 0) * 1000) / (readU16(chunk.data, 22) || 100)),
        dispose: chunk.data[24] ?? 0,
        blend: chunk.data[25] ?? 0,
        data: new Uint8Array(),
      };
      if (frames.length === 0 && idat.length === 0) defaultIsFrame = true;
    } else if (chunk.type === "IDAT") {
      idat.push(chunk.data);
      if (current && !current.data.length && seenFctl && defaultIsFrame) {
        // default image belongs to first fcTL if fcTL appears before IDAT
      }
    } else if (chunk.type === "fdAT") {
      if (!current) throw new Error("APNGのfdATに対応するfcTLがありません");
      const piece = chunk.data.subarray(4);
      current.data = current.data.length ? concatBytes([current.data, piece]) : piece.slice();
    }
  }
  if (current) {
    if (!current.data.length && idat.length) current.data = concatBytes(idat);
    if (current.data.length) frames.push(current);
  } else if (idat.length) {
    frames.push({ width, height, x: 0, y: 0, delayMs: 0, dispose: 0, blend: 0, data: concatBytes(idat) });
  }
  void crcIgnore;
  return { width, height, frames, ihdr, chunks };
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function over(dst: Uint8Array, dw: number, src: RasterImage, x0: number, y0: number, blend: boolean): void {
  const srcData = src.data as Uint8Array;
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      const si = (y * src.width + x) * src.channels;
      let r = 0,
        g = 0,
        b = 0,
        a = 255;
      if (src.channels === 1) r = g = b = srcData[si] ?? 0;
      else if (src.channels === 2) {
        r = g = b = srcData[si] ?? 0;
        a = srcData[si + 1] ?? 0;
      } else if (src.channels === 3) {
        r = srcData[si] ?? 0;
        g = srcData[si + 1] ?? 0;
        b = srcData[si + 2] ?? 0;
      } else {
        r = srcData[si] ?? 0;
        g = srcData[si + 1] ?? 0;
        b = srcData[si + 2] ?? 0;
        a = srcData[si + 3] ?? 255;
      }
      if (src.bitDepth === 16) {
        const s16 = src.data as Uint16Array;
        const i = (y * src.width + x) * src.channels;
        r = Math.round(((s16[i] ?? 0) * 255) / 65535);
        g = src.channels > 2 ? Math.round(((s16[i + 1] ?? 0) * 255) / 65535) : r;
        b = src.channels > 2 ? Math.round(((s16[i + 2] ?? 0) * 255) / 65535) : r;
        a = src.channels === 2 || src.channels === 4 ? Math.round(((s16[i + src.channels - 1] ?? 0) * 255) / 65535) : 255;
      }
      const di = ((y0 + y) * dw + (x0 + x)) * 4;
      if (!blend || a === 255) {
        dst[di] = r;
        dst[di + 1] = g;
        dst[di + 2] = b;
        dst[di + 3] = a;
      } else if (a !== 0) {
        const da = dst[di + 3] ?? 0;
        const outA = a + Math.round((da * (255 - a)) / 255);
        const blendChan = (sc: number, dc: number) =>
          outA === 0 ? 0 : Math.round((sc * a + dc * da * (255 - a) / 255) / outA);
        dst[di] = blendChan(r, dst[di] ?? 0);
        dst[di + 1] = blendChan(g, dst[di + 1] ?? 0);
        dst[di + 2] = blendChan(b, dst[di + 2] ?? 0);
        dst[di + 3] = outA;
      }
    }
  }
}

function clearRect(dst: Uint8Array, dw: number, x0: number, y0: number, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const di = ((y0 + y) * dw + (x0 + x)) * 4;
      dst[di] = 0;
      dst[di + 1] = 0;
      dst[di + 2] = 0;
      dst[di + 3] = 0;
    }
  }
}

export async function inspectAnimation(bytes: Uint8Array, fileName: string): Promise<AnimationInfo> {
  const info = inspectBytes(bytes, fileName);
  if (info.format === "gif" || info.format === "gif-animated") {
    const gif = decodeGif(bytes);
    return {
      kind: "gif",
      width: gif.width,
      height: gif.height,
      frameCount: gif.frames.length,
      delaysMs: gif.frames.map((f) => f.delayCs * 10),
    };
  }
  if (info.format === "apng" || info.format === "png") {
    const apng = parseApng(bytes);
    if (apng.frames.length <= 1 && info.format !== "apng") throw new Error("このPNGはアニメーションではありません");
    return {
      kind: "apng",
      width: apng.width,
      height: apng.height,
      frameCount: apng.frames.length,
      delaysMs: apng.frames.map((f) => f.delayMs),
    };
  }
  if (info.format === "webp-animated" || info.format.startsWith("webp")) {
    const webp = inspectWebp(bytes);
    if (!webp.animated) throw new Error("このWebPはアニメーションではありません");
    const frames = webp.chunks.filter((c) => c.type === "ANMF");
    return {
      kind: "webp",
      width: webp.width,
      height: webp.height,
      frameCount: frames.length,
      delaysMs: frames.map((f) => (f.data[12] ?? 0) | ((f.data[13] ?? 0) << 8) | ((f.data[14] ?? 0) << 16)),
    };
  }
  throw new Error("アニメーション画像として読めません");
}

export async function extractAnimationFrames(bytes: Uint8Array, fileName: string): Promise<RasterImage[]> {
  const info = inspectBytes(bytes, fileName);
  if (info.format === "avif-animated") {
    throw new Error("アニメーションAVIFは、全フレームをビット深度どおりに復号できる保証がないため停止しました");
  }
  if (info.format === "gif" || info.format === "gif-animated") {
    return compositeGifFrames(decodeGif(bytes));
  }
  if (info.format === "png" || info.format === "apng") {
    const apng = parseApng(bytes);
    if ((apng.ihdr[8] ?? 8) > 8) {
      throw new Error("16ビットAPNGは、合成時にビット深度を落とさずに扱えないため停止しました");
    }
    const canvas = new Uint8Array(apng.width * apng.height * 4);
    const previous = new Uint8Array(canvas.length);
    const out: RasterImage[] = [];
    let prev: ApngFrame | null = null;
    for (const frame of apng.frames) {
      if (prev) {
        if (prev.dispose === 1) clearRect(canvas, apng.width, prev.x, prev.y, prev.width, prev.height);
        else if (prev.dispose === 2) canvas.set(previous);
      }
      previous.set(canvas);
      const pngBytes = buildPngFromFrame(apng.ihdr, frame.data, frame.width, frame.height, apng.chunks);
      const decoded = decodePng(pngBytes);
      over(canvas, apng.width, decoded, frame.x, frame.y, frame.blend === 1);
      out.push({
        width: apng.width,
        height: apng.height,
        bitDepth: 8,
        channels: 4,
        data: canvas.slice(),
        icc: decoded.icc,
        cicp: decoded.cicp,
      });
      prev = frame;
    }
    return out;
  }
  if (info.format.startsWith("webp")) {
    const webp = inspectWebp(bytes);
    const frames = webp.chunks.filter((c) => c.type === "ANMF");
    if (!frames.length) throw new Error("アニメーションWebPのフレームがありません");
    const canvas = new Uint8Array(webp.width * webp.height * 4);
    const out: RasterImage[] = [];
    let prevDispose = false;
    let prevRect = { x: 0, y: 0, w: 0, h: 0 };
    for (const frame of frames) {
      if (prevDispose) clearRect(canvas, webp.width, prevRect.x, prevRect.y, prevRect.w, prevRect.h);
      const parsed = extractWebpFrameBitstream(frame.data);
      const decoded = rgbaFromImageLike(await decodeWebpRgba(parsed.bitstream));
      over(canvas, webp.width, decoded, parsed.x, parsed.y, parsed.blend);
      out.push({
        width: webp.width,
        height: webp.height,
        bitDepth: 8,
        channels: 4,
        data: canvas.slice(),
        icc: webp.icc ?? undefined,
      });
      prevDispose = parsed.dispose;
      prevRect = { x: parsed.x, y: parsed.y, w: parsed.width, h: parsed.height };
    }
    return out;
  }
  throw new Error("この形式のアニメーション切り出しには対応していません");
}
