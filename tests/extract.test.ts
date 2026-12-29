import { describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { join } from "node:path";
import { extractFrames } from "../src/extract/pipeline";
import { extractOutputFormats } from "../src/policy/extractPolicy";
import { decodePng } from "../src/codecs/png";
import { inspectBytes } from "../src/inspect";
import { ffmpeg, read, tempDir } from "./helpers";

describe("frame extraction", () => {
  it("offers lossless still formats for animation frames and hides unsafe ones", () => {
    const gif = extractOutputFormats({ bitDepth: 8, hdr: false, hasAlpha: true }).map((f) => f.id);
    expect(gif).toEqual(["png", "tiff", "webp-lossless"]);
    const hdr = extractOutputFormats({ bitDepth: 10, hdr: true, hasAlpha: false }).map((f) => f.id);
    expect(hdr).toEqual(["png"]);
  });

  it("extracts a single GIF frame as lossless PNG", async () => {
    const dir = tempDir();
    const gif = join(dir, "anim.gif");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=16x16:rate=3", "-frames:v", "3", gif]);
    const bytes = read(gif);
    expect(inspectBytes(bytes, "anim.gif").animated).toBe(true);
    const result = await extractFrames({
      bytes,
      fileName: "anim.gif",
      target: "png",
      mode: "single",
      frameIndex: 1,
    });
    expect(result.status.status).not.toBe("blocked");
    expect(result.frames).toHaveLength(1);
    const png = decodePng(result.frames[0]!.bytes);
    expect(png.width).toBe(16);
    expect(png.height).toBe(16);
  });

  it("extracts a frame range into a ZIP of lossless images", async () => {
    const dir = tempDir();
    const gif = join(dir, "anim.gif");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=14x14:rate=4", "-frames:v", "4", gif]);
    const result = await extractFrames({
      bytes: read(gif),
      fileName: "anim.gif",
      target: "png",
      mode: "range",
      start: 0,
      end: 2,
      step: 1,
    });
    expect(result.frames).toHaveLength(3);
    expect(result.zip).toBeTruthy();
    const unzipped = unzipSync(result.zip!);
    expect(Object.keys(unzipped)).toHaveLength(3);
    for (const name of Object.keys(unzipped)) {
      const png = decodePng(unzipped[name]!);
      expect(png.width).toBe(14);
    }
  });

  it("extracts animated WebP frames", async () => {
    const dir = tempDir();
    const webp = join(dir, "anim.webp");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=16x12:rate=3", "-frames:v", "3", "-c:v", "libwebp_anim", "-lossless", "1", webp]);
    const bytes = read(webp);
    expect(inspectBytes(bytes, "anim.webp").format).toBe("webp-animated");
    const result = await extractFrames({
      bytes,
      fileName: "anim.webp",
      target: "png",
      mode: "range",
      start: 0,
      end: 1,
      step: 1,
    });
    expect(result.frames).toHaveLength(2);
    const png = decodePng(result.frames[0]!.bytes);
    expect(png.width).toBe(16);
    expect(png.height).toBe(12);
  });

  it("extracts APNG frames", async () => {
    const dir = tempDir();
    const apng = join(dir, "anim.png");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=12x10:rate=2", "-frames:v", "3", "-f", "apng", apng]);
    const result = await extractFrames({
      bytes: read(apng),
      fileName: "anim.png",
      target: "png",
      mode: "all",
    });
    expect(result.frames.length).toBeGreaterThanOrEqual(2);
    const png = decodePng(result.frames[0]!.bytes);
    expect(png.width).toBe(12);
    expect(png.height).toBe(10);
  });

  it("blocks extraction when lossless preservation cannot be guaranteed", async () => {
    const still = await extractFrames({
      bytes: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
      fileName: "a.svg",
      target: "png",
      mode: "single",
      frameIndex: 0,
    });
    expect(still.status.status).toBe("blocked");

    const dir = tempDir();
    const gif = join(dir, "anim.gif");
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=8x8:rate=2", "-frames:v", "2", gif]);
    // Force a fake 10-bit HDR decision by asking BMP for alpha GIF frames: GIF frames are RGBA.
    const bmp = await extractFrames({
      bytes: read(gif),
      fileName: "anim.gif",
      target: "bmp",
      mode: "single",
      frameIndex: 0,
    });
    // GIF compositing uses alpha, so BMP must be refused.
    expect(bmp.status.status).toBe("blocked");
    expect(bmp.status.blockReason).toMatch(/BMP|透明/);
  });
});
