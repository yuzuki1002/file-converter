import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePng } from "../src/codecs/png";
import type { RasterImage } from "../src/core/types";

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "lossless-"));
}

export function ffmpeg(args: string[]): void {
  execFileSync("ffmpeg", ["-y", ...args], { stdio: "pipe" });
}

export function read(path: string): Uint8Array {
  return new Uint8Array(readFileSync(path));
}

export function write(path: string, bytes: Uint8Array): void {
  writeFileSync(path, bytes);
}

export function solidPng(opts: {
  width?: number;
  height?: number;
  bitDepth?: 8 | 16;
  channels?: 1 | 2 | 3 | 4;
  value?: number;
  icc?: Uint8Array;
  cicp?: RasterImage["cicp"];
  exif?: Uint8Array;
  xmp?: string;
}): Uint8Array {
  const width = opts.width ?? 4;
  const height = opts.height ?? 3;
  const bitDepth = opts.bitDepth ?? 8;
  const channels = opts.channels ?? 4;
  const count = width * height * channels;
  const data = bitDepth === 16 ? new Uint16Array(count) : new Uint8Array(count);
  const value = opts.value ?? (bitDepth === 16 ? 40000 : 180);
  for (let i = 0; i < count; i++) data[i] = i % channels === channels - 1 && channels % 2 === 0 ? (bitDepth === 16 ? 65535 : 255) : value;
  // Make alpha vary so premultiplication bugs show up.
  if (channels === 4 || channels === 2) {
    for (let p = 0; p < width * height; p++) {
      data[p * channels + channels - 1] = p % 2 === 0 ? (bitDepth === 16 ? 65535 : 255) : (bitDepth === 16 ? 12000 : 40);
    }
  }
  return encodePng({
    width,
    height,
    bitDepth,
    channels,
    data,
    icc: opts.icc,
    cicp: opts.cicp,
    exif: opts.exif,
    xmp: opts.xmp,
  });
}

export const FAKE_ICC = (() => {
  const icc = new Uint8Array(128);
  icc[0] = 0;
  icc[1] = 0;
  icc[2] = 0;
  icc[3] = 128;
  icc[36] = 0x61;
  icc[37] = 0x63;
  icc[38] = 0x73;
  icc[39] = 0x70;
  return icc;
})();

export const FAKE_EXIF = (() => {
  // Minimal little-endian TIFF header so the blob is recognizable as Exif payload.
  return new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
})();
