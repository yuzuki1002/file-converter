import { describe, expect, it } from "vitest";
import { convertOne } from "../src/convert/pipeline";
import { decodePng } from "../src/codecs/png";
import { decodeTiff } from "../src/codecs/tiff";
import { decodeStillImage } from "../src/codecs/decodeStill";
import { inspectBytes } from "../src/inspect";
import { maxAbsDiff, pixelsEqual } from "../src/codecs/pixels";
import { join } from "node:path";
import { FAKE_EXIF, FAKE_ICC, ffmpeg, read, solidPng, tempDir } from "./helpers";

describe("lossless conversion round trip", () => {
  it("preserves 8-bit pixels and non-premultiplied alpha through PNG and TIFF", async () => {
    const src = solidPng({ bitDepth: 8, channels: 4, value: 200 });
    const original = decodePng(src);

    const png = await convertOne(src, "alpha.png", "png");
    const pngDecoded = decodePng(png.bytes);
    expect(pixelsEqual(original, pngDecoded)).toBe(true);
    // Transparent-ish pixels must keep original RGB, not premultiplied values.
    const data = pngDecoded.data as Uint8Array;
    expect(data[4]).toBe(200);
    expect(data[7]).toBe(40);

    const tiff = await convertOne(src, "alpha.png", "tiff");
    const tiffDecoded = decodeTiff(tiff.bytes);
    expect(tiffDecoded.width).toBe(original.width);
    expect(tiffDecoded.channels).toBe(4);
    expect(maxAbsDiff(
      { ...original, data: original.data },
      { ...tiffDecoded, channels: 4 },
    )).toBe(0);
  });

  it("preserves 16-bit samples", async () => {
    const src = solidPng({ bitDepth: 16, channels: 3, value: 51234 });
    const original = decodePng(src);
    expect(original.bitDepth).toBe(16);
    expect((original.data as Uint16Array)[0]).toBe(51234);

    const png = await convertOne(src, "deep.png", "png");
    const again = decodePng(png.bytes);
    expect(again.bitDepth).toBe(16);
    expect(pixelsEqual(original, again)).toBe(true);

    const tiff = await convertOne(src, "deep.png", "tiff");
    const tiffDecoded = decodeTiff(tiff.bytes);
    expect(tiffDecoded.bitDepth).toBe(16);
    expect((tiffDecoded.data as Uint16Array)[0]).toBe(51234);
  });

  it("preserves ICC, cICP, and Exif on PNG output", async () => {
    const src = solidPng({
      icc: FAKE_ICC,
      exif: FAKE_EXIF,
      cicp: { primaries: 9, transfer: 16, matrix: 9, fullRange: true },
      bitDepth: 16,
      channels: 3,
    });
    const out = await convertOne(src, "meta.png", "png");
    const decoded = decodePng(out.bytes);
    expect(decoded.icc && Array.from(decoded.icc)).toEqual(Array.from(FAKE_ICC));
    expect(decoded.cicp).toEqual({ primaries: 9, transfer: 16, matrix: 9, fullRange: true });
    expect(decoded.exif && Array.from(decoded.exif)).toEqual(Array.from(FAKE_EXIF));
    const info = inspectBytes(out.bytes, "meta.png");
    expect(info.color.icc).toBe(true);
    expect(info.metadata.exif).toBe(true);
    expect(info.hdr).toBe(true);
  });

  it("converts JPEG to PNG without changing decoded pixels", async () => {
    const dir = tempDir();
    const jpg = join(dir, "photo.jpg");
    ffmpeg(["-f", "lavfi", "-i", "color=c=0x224466:s=10x8", "-frames:v", "1", jpg]);
    const bytes = read(jpg);
    const decoded = await decodeStillImage(bytes, "photo.jpg");
    const out = await convertOne(bytes, "photo.jpg", "png");
    const png = decodePng(out.bytes);
    expect(png.width).toBe(10);
    expect(png.height).toBe(8);
    const src = decoded.data as Uint8Array;
    const dst = png.data as Uint8Array;
    expect(png.channels).toBe(decoded.channels);
    expect(maxAbsDiff(decoded, { ...png, channels: decoded.channels, data: dst })).toBe(0);
    void src;
  });

  it("round-trips WebP lossless pixels exactly", async () => {
    const src = solidPng({ channels: 4, value: 77 });
    const original = await decodeStillImage(src, "a.png");
    const webp = await convertOne(src, "a.png", "webp-lossless");
    const decoded = await decodeStillImage(webp.bytes, "a.webp");
    expect(decoded.width).toBe(original.width);
    expect(decoded.height).toBe(original.height);
    // Compare RGBA
    const a = original.data as Uint8Array;
    const b = decoded.data as Uint8Array;
    expect(decoded.channels).toBe(4);
    for (let i = 0; i < original.width * original.height; i++) {
      expect(b[i * 4]).toBe(a[i * 4]);
      expect(b[i * 4 + 1]).toBe(a[i * 4 + 1]);
      expect(b[i * 4 + 2]).toBe(a[i * 4 + 2]);
      expect(b[i * 4 + 3]).toBe(a[i * 4 + 3]);
    }
  });
});
