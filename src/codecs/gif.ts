import { ascii, readU16LE, startsWith } from "../core/bytes";
import type { RasterImage } from "../core/types";

export function isGif(bytes: Uint8Array): boolean {
  return startsWith(bytes, "GIF87a") || startsWith(bytes, "GIF89a");
}

export type GifFrame = {
  left: number;
  top: number;
  width: number;
  height: number;
  delayCs: number;
  disposal: number;
  transparentIndex: number | null;
  interlaced: boolean;
  indices: Uint8Array;
  palette: Uint8Array;
};

export type GifFile = {
  width: number;
  height: number;
  frames: GifFrame[];
  loopCount: number | null;
};

function readSubBlocks(bytes: Uint8Array, offset: number): { data: Uint8Array; next: number } {
  const parts: Uint8Array[] = [];
  let total = 0;
  while (offset < bytes.length) {
    const size = bytes[offset++] ?? 0;
    if (size === 0) break;
    parts.push(bytes.subarray(offset, offset + size));
    total += size;
    offset += size;
  }
  const data = new Uint8Array(total);
  let o = 0;
  for (const part of parts) {
    data.set(part, o);
    o += part.length;
  }
  return { data, next: offset };
}

function lzwDecode(minCodeSize: number, data: Uint8Array, expected: number): Uint8Array {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = end + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const firstChar = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  for (let i = 0; i < clear; i++) {
    prefix[i] = -1;
    suffix[i] = i;
    firstChar[i] = i;
  }
  const out = new Uint8Array(expected);
  let outPos = 0;
  let bitBuf = 0;
  let bitCount = 0;
  let dataPos = 0;
  let prev = -1;

  const readCode = (): number => {
    while (bitCount < codeSize) {
      if (dataPos >= data.length) return end;
      bitBuf |= (data[dataPos++] ?? 0) << bitCount;
      bitCount += 8;
    }
    const code = bitBuf & ((1 << codeSize) - 1);
    bitBuf >>= codeSize;
    bitCount -= codeSize;
    return code;
  };

  const emit = (code: number): number => {
    let stackPos = 0;
    let walk = code;
    while (walk >= 0 && stackPos < stack.length) {
      stack[stackPos++] = suffix[walk]!;
      walk = prefix[walk]!;
    }
    const first = stack[stackPos - 1] ?? 0;
    while (stackPos > 0 && outPos < expected) out[outPos++] = stack[--stackPos]!;
    return first;
  };

  while (outPos < expected) {
    const code = readCode();
    if (code === end) break;
    if (code === clear) {
      codeSize = minCodeSize + 1;
      nextCode = end + 1;
      prev = -1;
      continue;
    }
    let first = 0;
    if (prev < 0) {
      if (code >= clear) throw new Error("GIFのLZWデータが壊れています");
      first = emit(code);
    } else if (code < nextCode) {
      first = emit(code);
      if (nextCode < 4096) {
        prefix[nextCode] = prev;
        suffix[nextCode] = first;
        firstChar[nextCode] = firstChar[prev]!;
        nextCode++;
        if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
      }
    } else if (code === nextCode) {
      first = firstChar[prev]!;
      if (nextCode < 4096) {
        prefix[nextCode] = prev;
        suffix[nextCode] = first;
        firstChar[nextCode] = firstChar[prev]!;
        nextCode++;
        if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
      }
      emit(code < 4096 ? code : prev);
    } else {
      throw new Error("GIFのLZWデータが壊れています");
    }
    prev = code;
    void first;
  }
  return out;
}

function deinterlace(indices: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(indices.length);
  const starts = [0, 4, 2, 1];
  const steps = [8, 8, 4, 2];
  let src = 0;
  for (let pass = 0; pass < 4; pass++) {
    for (let y = starts[pass]!; y < height; y += steps[pass]!) {
      out.set(indices.subarray(src, src + width), y * width);
      src += width;
    }
  }
  return out;
}

export function decodeGif(bytes: Uint8Array): GifFile {
  if (!isGif(bytes)) throw new Error("GIFではありません");
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  const packed = bytes[10] ?? 0;
  const gctFlag = (packed & 0x80) !== 0;
  const gctSize = 1 << ((packed & 7) + 1);
  let offset = 13;
  let globalPalette = new Uint8Array(0);
  if (gctFlag) {
    globalPalette = new Uint8Array(bytes.subarray(offset, offset + gctSize * 3));
    offset += gctSize * 3;
  }
  const frames: GifFrame[] = [];
  let delayCs = 0;
  let disposal = 0;
  let transparentIndex: number | null = null;
  let loopCount: number | null = null;

  while (offset < bytes.length) {
    const introducer = bytes[offset++] ?? 0;
    if (introducer === 0x3b) break;
    if (introducer === 0x21) {
      const label = bytes[offset++] ?? 0;
      if (label === 0xf9) {
        const blockSize = bytes[offset++] ?? 0;
        const flags = bytes[offset] ?? 0;
        disposal = (flags >> 2) & 7;
        transparentIndex = flags & 1 ? (bytes[offset + 3] ?? 0) : null;
        delayCs = readU16LE(bytes, offset + 1);
        offset += blockSize;
        if ((bytes[offset] ?? 0) === 0) offset++;
      } else if (label === 0xff) {
        const blockSize = bytes[offset++] ?? 0;
        const app = ascii(bytes, offset, Math.min(11, blockSize));
        offset += blockSize;
        const sub = readSubBlocks(bytes, offset);
        offset = sub.next;
        if (app.startsWith("NETSCAPE") && sub.data.length >= 3) loopCount = readU16LE(sub.data, 1);
      } else {
        const sub = readSubBlocks(bytes, offset);
        offset = sub.next;
      }
      continue;
    }
    if (introducer !== 0x2c) throw new Error("GIFのブロック構造を解釈できません");
    const left = readU16LE(bytes, offset);
    const top = readU16LE(bytes, offset + 2);
    const fw = readU16LE(bytes, offset + 4);
    const fh = readU16LE(bytes, offset + 6);
    const ipacked = bytes[offset + 8] ?? 0;
    offset += 9;
    let palette = globalPalette;
    if (ipacked & 0x80) {
      const size = 1 << ((ipacked & 7) + 1);
      palette = new Uint8Array(bytes.subarray(offset, offset + size * 3));
      offset += size * 3;
    }
    const minCodeSize = bytes[offset++] ?? 0;
    const sub = readSubBlocks(bytes, offset);
    offset = sub.next;
    let indices = lzwDecode(minCodeSize, sub.data, fw * fh);
    if (ipacked & 0x40) indices = deinterlace(indices, fw, fh);
    frames.push({
      left,
      top,
      width: fw,
      height: fh,
      delayCs,
      disposal,
      transparentIndex,
      interlaced: (ipacked & 0x40) !== 0,
      indices,
      palette: palette.slice(),
    });
    delayCs = 0;
    disposal = 0;
    transparentIndex = null;
  }

  return { width, height, frames, loopCount };
}

function drawFrame(
  canvas: Uint8ClampedArray,
  canvasW: number,
  canvasH: number,
  frame: GifFrame,
): void {
  for (let y = 0; y < frame.height; y++) {
    const dy = frame.top + y;
    if (dy < 0 || dy >= canvasH) continue;
    for (let x = 0; x < frame.width; x++) {
      const dx = frame.left + x;
      if (dx < 0 || dx >= canvasW) continue;
      const index = frame.indices[y * frame.width + x] ?? 0;
      if (frame.transparentIndex !== null && index === frame.transparentIndex) continue;
      const p = index * 3;
      const o = (dy * canvasW + dx) * 4;
      canvas[o] = frame.palette[p] ?? 0;
      canvas[o + 1] = frame.palette[p + 1] ?? 0;
      canvas[o + 2] = frame.palette[p + 2] ?? 0;
      canvas[o + 3] = 255;
    }
  }
}

export function compositeGifFrames(gif: GifFile): RasterImage[] {
  const canvas = new Uint8ClampedArray(gif.width * gif.height * 4);
  const previous = new Uint8ClampedArray(canvas.length);
  const out: RasterImage[] = [];
  let prevDisposal = 0;
  let prevFrame: GifFrame | null = null;

  for (const frame of gif.frames) {
    if (prevFrame) {
      if (prevDisposal === 2) {
        for (let y = 0; y < prevFrame.height; y++) {
          const dy = prevFrame.top + y;
          if (dy < 0 || dy >= gif.height) continue;
          for (let x = 0; x < prevFrame.width; x++) {
            const dx = prevFrame.left + x;
            if (dx < 0 || dx >= gif.width) continue;
            const o = (dy * gif.width + dx) * 4;
            canvas[o] = 0;
            canvas[o + 1] = 0;
            canvas[o + 2] = 0;
            canvas[o + 3] = 0;
          }
        }
      } else if (prevDisposal === 3) {
        canvas.set(previous);
      }
    }
    previous.set(canvas);
    drawFrame(canvas, gif.width, gif.height, frame);
    out.push({
      width: gif.width,
      height: gif.height,
      bitDepth: 8,
      channels: 4,
      data: new Uint8Array(canvas),
    });
    prevDisposal = frame.disposal;
    prevFrame = frame;
  }
  return out;
}

export function decodeGifFirstFrame(bytes: Uint8Array): RasterImage {
  const gif = decodeGif(bytes);
  const frames = compositeGifFrames(gif);
  if (!frames[0]) throw new Error("GIFにフレームがありません");
  return frames[0];
}
