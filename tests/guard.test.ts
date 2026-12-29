import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { convertOne } from "../src/convert/pipeline";
import { inspectBytes } from "../src/inspect";
import { allowedFormats, blockReasonFor, decisionsFor, predictStatus } from "../src/policy/convertPolicy";
import { ffmpeg, read, solidPng, tempDir } from "./helpers";

describe("double guard", () => {
  it("never offers lossy outputs", () => {
    const info = inspectBytes(solidPng({}), "a.png");
    const ids = decisionsFor(info).map((d) => d.id);
    expect(ids).toEqual(["png", "tiff", "webp-lossless", "bmp"]);
    expect(ids.join(",")).not.toMatch(/jpeg|lossy|avif/);
  });

  it("blocks SVG rasterization in UI policy and at execution", async () => {
    const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>`);
    const info = inspectBytes(svg, "a.svg");
    expect(allowedFormats(info)).toEqual([]);
    expect(predictStatus(info, "png").status).toBe("blocked");
    await expect(convertOne(svg, "a.svg", "png")).rejects.toThrow(/SVG|ベクター/);
  });

  it("hides and blocks >8-bit or HDR to 8-bit formats", async () => {
    const deep = solidPng({ bitDepth: 16, channels: 3 });
    const info = inspectBytes(deep, "deep.png");
    expect(allowedFormats(info)).toEqual(["png", "tiff"]);
    expect(blockReasonFor(info, "webp-lossless")).toMatch(/ビット深度/);
    await expect(convertOne(deep, "deep.png", "webp-lossless")).rejects.toThrow(/ビット深度|8ビット/);

    const hdr = solidPng({
      bitDepth: 16,
      channels: 3,
      cicp: { primaries: 9, transfer: 16, matrix: 9, fullRange: true },
    });
    const hdrInfo = inspectBytes(hdr, "hdr.png");
    expect(allowedFormats(hdrInfo)).toEqual(["png"]);
    await expect(convertOne(hdr, "hdr.png", "tiff")).rejects.toThrow(/HDR/);
  });

  it("blocks animation frame stripping in the converter tab", async () => {
    const dir = tempDir();
    const gif = join(dir, "anim.gif");
    const apng = join(dir, "anim.png");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=10x10:rate=2", "-frames:v", "3", gif]);
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=10x10:rate=2", "-frames:v", "3", "-f", "apng", apng]);
    for (const [path, name] of [[gif, "anim.gif"], [apng, "anim.png"]] as const) {
      const bytes = read(path);
      const info = inspectBytes(bytes, name);
      expect(info.animated).toBe(true);
      expect(predictStatus(info, "png").detail).toMatch(/フレーム切り出し/);
      await expect(convertOne(bytes, name, "png")).rejects.toThrow(/フレーム切り出し/);
    }
  });

  it("blocks Ultra HDR JPEG instead of dropping the gain map", async () => {
    const dir = tempDir();
    const jpg = join(dir, "a.jpg");
    ffmpeg(["-f", "lavfi", "-i", "color=c=white:s=8x8", "-frames:v", "1", jpg]);
    const raw = read(jpg);
    const extra = new TextEncoder().encode("hdrgm:GainMap");
    const bytes = new Uint8Array(raw.length + extra.length);
    bytes.set(raw, 0);
    bytes.set(extra, raw.length);
    const info = inspectBytes(bytes, "ultra.jpg");
    expect(info.format).toBe("jpeg-ultra-hdr");
    await expect(convertOne(bytes, "ultra.jpg", "png")).rejects.toThrow(/HDR|ゲインマップ/);
  });
});
