import { describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { convertBatch } from "../src/convert/pipeline";
import { buildSidecars } from "../src/convert/packageZip";
import { extractRawMetadata } from "../src/convert/metadata";
import { DEFAULT_PACKAGE_OPTIONS } from "../src/convert/packageZip";
import { decodePng } from "../src/codecs/png";
import { inspectTiff } from "../src/codecs/tiff";
import { predictStatus } from "../src/policy/convertPolicy";
import { inspectBytes } from "../src/inspect";
import { FAKE_EXIF, FAKE_ICC, solidPng } from "./helpers";

const SAMPLE_XMP = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>sidecar</dc:title></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

describe("metadata sidecars and blocked-file packaging", () => {
  it("extracts raw Exif, XMP, and ICC sidecars plus a restore summary when the target drops metadata", async () => {
    const src = solidPng({
      channels: 3,
      icc: FAKE_ICC,
      exif: FAKE_EXIF,
      xmp: SAMPLE_XMP,
    });
    const raw = extractRawMetadata(src);
    expect(raw.exif && bytesEqual(raw.exif, FAKE_EXIF)).toBe(true);
    expect(raw.icc && bytesEqual(raw.icc, FAKE_ICC)).toBe(true);
    expect(raw.xmp && new TextDecoder().decode(raw.xmp)).toBe(SAMPLE_XMP);

    const result = await convertBatch([{ name: "meta.png", bytes: src }], "tiff");
    expect(result.converted).toHaveLength(1);
    expect(result.converted[0]?.status.status).toBe("pixels-only");
    expect(result.zip).toBeTruthy();
    const zip = unzipSync(result.zip!);
    expect(zip["meta.tif"]).toBeTruthy();
    expect(zip["sidecars/meta.exif"] && bytesEqual(zip["sidecars/meta.exif"]!, FAKE_EXIF)).toBe(true);
    expect(zip["sidecars/meta.xmp"] && new TextDecoder().decode(zip["sidecars/meta.xmp"]!)).toBe(SAMPLE_XMP);
    expect(zip["sidecars/meta.icc"]).toBeUndefined();
    expect(inspectTiff(zip["meta.tif"]!).icc && bytesEqual(inspectTiff(zip["meta.tif"]!).icc!, FAKE_ICC)).toBe(true);

    const summary = JSON.parse(new TextDecoder().decode(zip["sidecars/meta.json"]!));
    expect(summary.pixelsLossless).toBe(true);
    expect(summary.extractedSidecars.map((item: { kind: string }) => item.kind).sort()).toEqual(["exif", "xmp"]);
    expect(summary.examples.join(" ")).toMatch(/exiftool/);
    expect(summary.preservedInOutput).toContain("ICCプロファイル");

    const bmpStatus = predictStatus(inspectBytes(src, "meta.png"), "bmp");
    expect(bmpStatus.status).toBe("blocked");
    const iccSidecars = buildSidecars(
      src,
      "meta.png",
      "meta.bmp",
      "bmp",
      {
        status: "pixels-only",
        label: "ピクセル無劣化（メタデータ一部/全部なし）",
        detail: "ICC drop fixture",
        droppedMetadata: ["Exif", "XMP", "ICCプロファイル"],
        blockReason: null,
      },
    );
    expect(iccSidecars["sidecars/meta.icc"] && bytesEqual(iccSidecars["sidecars/meta.icc"]!, FAKE_ICC)).toBe(true);
    expect(iccSidecars["sidecars/meta.exif"] && bytesEqual(iccSidecars["sidecars/meta.exif"]!, FAKE_EXIF)).toBe(true);
    expect(iccSidecars["sidecars/meta.xmp"] && new TextDecoder().decode(iccSidecars["sidecars/meta.xmp"]!)).toBe(SAMPLE_XMP);
    const iccSummary = JSON.parse(new TextDecoder().decode(iccSidecars["sidecars/meta.json"]!));
    expect(iccSummary.extractedSidecars.map((item: { kind: string }) => item.kind).sort()).toEqual(["exif", "icc", "xmp"]);
  });

  it("packages blocked originals byte-for-byte with a reason report", async () => {
    const blocked = solidPng({ bitDepth: 16, channels: 3, value: 40000 });
    const ok = solidPng({ channels: 3, value: 90 });
    const result = await convertBatch(
      [
        { name: "deep.png", bytes: blocked },
        { name: "ok.png", bytes: ok },
      ],
      "webp-lossless",
    );
    expect(result.converted.map((item) => item.fileName)).toEqual(["ok.png"]);
    expect(result.skipped.map((item) => item.fileName)).toEqual(["deep.png"]);
    expect(result.zip).toBeTruthy();
    const zip = unzipSync(result.zip!);
    expect(zip["ok.webp"]).toBeTruthy();
    expect(zip["originals/deep.png"] && bytesEqual(zip["originals/deep.png"]!, blocked)).toBe(true);
    expect(zip["deep.webp"]).toBeUndefined();
    expect(zip["deep.png"]).toBeUndefined();
    const report = JSON.parse(new TextDecoder().decode(zip["report.json"]!));
    expect(report.blocked[0].file).toBe("deep.png");
    expect(report.blocked[0].reason).toMatch(/ビット深度|8ビット/);
    expect(report.blocked[0].originalPath).toBe("originals/deep.png");
    expect(report.blocked[0].viewingCopy).toBeNull();
    const text = new TextDecoder().decode(zip["report.txt"]!);
    expect(text).toContain("deep.png");
    expect(text).toMatch(/ビット深度|8ビット/);
    expect(Object.keys(zip).some((name) => name.startsWith("viewing/"))).toBe(false);
  });

  it("keeps the viewing-copy toggle off by default and, when on, adds a suffixed lossless PNG beside the original", async () => {
    expect(DEFAULT_PACKAGE_OPTIONS.includeViewingCopies).toBe(false);
    const blocked = solidPng({ bitDepth: 16, channels: 3, value: 51234 });

    const off = await convertBatch([{ name: "deep.png", bytes: blocked }], "webp-lossless");
    const offZip = unzipSync(off.zip!);
    expect(off.viewingCopies).toEqual([]);
    expect(offZip["originals/deep.png"] && bytesEqual(offZip["originals/deep.png"]!, blocked)).toBe(true);
    expect(Object.keys(offZip).some((name) => name.includes("sdr8bit") || name.startsWith("viewing/"))).toBe(false);

    const on = await convertBatch(
      [{ name: "deep.png", bytes: blocked }],
      "webp-lossless",
      { includeBlockedOriginals: true, includeViewingCopies: true },
    );
    const onZip = unzipSync(on.zip!);
    expect(on.converted).toHaveLength(0);
    expect(onZip["originals/deep.png"] && bytesEqual(onZip["originals/deep.png"]!, blocked)).toBe(true);
    expect(onZip["deep.webp"]).toBeUndefined();
    expect(onZip["deep.png"]).toBeUndefined();
    const viewing = onZip["viewing/deep_sdr8bit.png"];
    expect(viewing).toBeTruthy();
    expect(viewing![0]).toBe(137);
    expect(viewing![1]).toBe(80);
    expect(viewing![2]).toBe(78);
    expect(viewing![3]).toBe(71);
    const preview = decodePng(viewing!);
    expect(preview.bitDepth).toBe(8);
    expect(preview.width).toBe(4);
    expect(on.viewingCopies).toEqual(["viewing/deep_sdr8bit.png"]);
    const report = JSON.parse(new TextDecoder().decode(onZip["report.json"]!));
    expect(report.includeViewingCopies).toBe(true);
    expect(report.blocked[0].viewingCopy).toBe("viewing/deep_sdr8bit.png");
    expect(report.blocked[0].viewingCopyNote).toMatch(/閲覧用/);
    expect(report.blocked[0].originalPath).toBe("originals/deep.png");
    expect(new TextDecoder().decode(onZip["report.txt"]!)).toContain("viewing/deep_sdr8bit.png");
  });
});
