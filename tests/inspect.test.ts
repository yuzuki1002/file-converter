import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { inspectBytes } from "../src/inspect";
import { encodeWebpLossless } from "../src/codecs/wasm";
import { FAKE_EXIF, FAKE_ICC, ffmpeg, read, solidPng, tempDir, write } from "./helpers";

describe("binary inspector", () => {
  it("detects 8-bit and 16-bit PNG, alpha, ICC, cICP, Exif", () => {
    const png8 = solidPng({ bitDepth: 8, channels: 4, icc: FAKE_ICC, exif: FAKE_EXIF });
    const a = inspectBytes(png8, "photo.png");
    expect(a.format).toBe("png");
    expect(a.bitDepth).toBe(8);
    expect(a.hasAlpha).toBe(true);
    expect(a.color.icc).toBe(true);
    expect(a.metadata.exif).toBe(true);
    expect(a.extensionMismatch).toBe(false);

    const png16 = solidPng({
      bitDepth: 16,
      channels: 3,
      cicp: { primaries: 9, transfer: 16, matrix: 9, fullRange: true },
    });
    const b = inspectBytes(png16, "hdr.bin");
    expect(b.format).toBe("png");
    expect(b.bitDepth).toBe(16);
    expect(b.hdr).toBe(true);
    expect(b.color.cicp?.transfer).toBe(16);
    expect(b.extensionMismatch).toBe(true);
  });

  it("detects APNG animation from chunks, not the extension", () => {
    const dir = tempDir();
    const out = join(dir, "anim.png");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=16x16:rate=2", "-frames:v", "3", "-f", "apng", out]);
    const info = inspectBytes(read(out), "anim.png");
    expect(info.format).toBe("apng");
    expect(info.animated).toBe(true);
    expect((info.frameCount ?? 0) >= 2).toBe(true);
  });

  it("distinguishes lossless and lossy WebP", async () => {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 10;
      rgba[i + 1] = 20;
      rgba[i + 2] = 30;
      rgba[i + 3] = i % 8 === 0 ? 255 : 90;
    }
    const lossless = await encodeWebpLossless({ data: rgba, width: 4, height: 4 });
    const info = inspectBytes(lossless, "a.webp");
    expect(info.format).toBe("webp-lossless");
    expect(info.losslessEncoding).toBe(true);

    const dir = tempDir();
    const src = join(dir, "src.png");
    const lossy = join(dir, "lossy.webp");
    write(src, solidPng({ channels: 3 }));
    ffmpeg(["-i", src, "-c:v", "libwebp", "-lossless", "0", "-q:v", "40", lossy]);
    const lossyInfo = inspectBytes(read(lossy), "lossy.webp");
    expect(lossyInfo.format).toBe("webp-lossy");
    expect(lossyInfo.losslessEncoding).toBe(false);
  });

  it("detects JPEG, Exif, and gain-map hints", () => {
    const dir = tempDir();
    const jpg = join(dir, "plain.jpg");
    ffmpeg(["-f", "lavfi", "-i", "color=c=0x336699:s=12x10", "-frames:v", "1", jpg]);
    const plain = inspectBytes(read(jpg), "plain.jpg");
    expect(plain.format).toBe("jpeg");
    expect(plain.bitDepth).toBe(8);
    expect(plain.width).toBe(12);

    const withExif = join(dir, "exif.jpg");
    ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=8x8", "-frames:v", "1", "-metadata", "comment=hello", withExif]);
    // Inject a minimal Exif APP1 so detection does not depend on encoder metadata layout.
    const raw = read(jpg);
    const exifPayload = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...FAKE_EXIF]);
    const app1 = new Uint8Array(4 + exifPayload.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    const len = exifPayload.length + 2;
    app1[2] = (len >> 8) & 0xff;
    app1[3] = len & 0xff;
    app1.set(exifPayload, 4);
    const injected = new Uint8Array(raw.length + app1.length);
    injected.set(raw.subarray(0, 2), 0);
    injected.set(app1, 2);
    injected.set(raw.subarray(2), 2 + app1.length);
    const exifInfo = inspectBytes(injected, "shot.jpg");
    expect(exifInfo.metadata.exif).toBe(true);

    const gain = new Uint8Array(injected.length + 32);
    gain.set(injected, 0);
    const marker = new TextEncoder().encode("hdrgm:GainMap");
    gain.set(marker, injected.length);
    const hdr = inspectBytes(gain, "ultra.jpg");
    expect(hdr.format).toBe("jpeg-ultra-hdr");
    expect(hdr.hdr).toBe(true);
  });

  it("detects GIF, BMP, SVG, and mismatched extensions", () => {
    const dir = tempDir();
    const gif = join(dir, "a.gif");
    const bmp = join(dir, "a.bmp");
    ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=6x6", "-frames:v", "1", gif]);
    ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=6x6", "-frames:v", "1", bmp]);
    expect(inspectBytes(read(gif), "a.gif").format).toBe("gif");
    expect(inspectBytes(read(bmp), "a.bmp").format).toBe("bmp");

    const svg = new TextEncoder().encode(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="8"></svg>`);
    const svgInfo = inspectBytes(svg, "icon.svg");
    expect(svgInfo.format).toBe("svg");
    expect(svgInfo.vector).toBe(true);

    const png = solidPng({});
    const mismatch = inspectBytes(png, "actually-png.jpg");
    expect(mismatch.format).toBe("png");
    expect(mismatch.extensionMismatch).toBe(true);
  });

  it("detects animated GIF", () => {
    const dir = tempDir();
    const out = join(dir, "anim.gif");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=12x12:rate=3", "-frames:v", "3", out]);
    const info = inspectBytes(read(out), "anim.gif");
    expect(info.format).toBe("gif-animated");
    expect(info.animated).toBe(true);
  });
});
