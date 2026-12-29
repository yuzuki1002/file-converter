import { zipSync } from "fflate";
import type { OutputFormatId, StatusReport } from "../core/types";
import { extractRawMetadata, safeBaseName, safeFileName, targetDrops } from "./metadata";
import { makeViewingCopy } from "./viewingCopy";

export type PackageOptions = {
  includeBlockedOriginals: boolean;
  includeViewingCopies: boolean;
};

export const DEFAULT_PACKAGE_OPTIONS: PackageOptions = {
  includeBlockedOriginals: true,
  includeViewingCopies: false,
};

export type PackagedConversion = {
  fileName: string;
  outputName: string;
  bytes: Uint8Array;
  status: StatusReport;
  sourceBytes: Uint8Array;
};

export type PackagedSkip = {
  fileName: string;
  sourceBytes: Uint8Array;
  status: StatusReport;
};

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

function textBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function uniquePath(entries: Record<string, Uint8Array>, path: string): string {
  if (!entries[path]) return path;
  const dot = path.lastIndexOf(".");
  const stem = dot >= 0 ? path.slice(0, dot) : path;
  const ext = dot >= 0 ? path.slice(dot) : "";
  let n = 2;
  let next = `${stem}-${n}${ext}`;
  while (entries[next]) {
    n++;
    next = `${stem}-${n}${ext}`;
  }
  return next;
}

export function buildSidecars(
  sourceBytes: Uint8Array,
  fileName: string,
  outputName: string,
  target: OutputFormatId,
  status: StatusReport,
): Record<string, Uint8Array> {
  if (status.status !== "pixels-only") return {};
  const raw = extractRawMetadata(sourceBytes);
  const drops = targetDrops(target);
  const base = safeBaseName(outputName);
  const entries: Record<string, Uint8Array> = {};
  const extracted: { kind: string; file: string; bytes: number; restore: string }[] = [];

  const add = (kind: "exif" | "xmp" | "icc", data: Uint8Array | null, dropped: boolean) => {
    if (!dropped || !data || data.length === 0) return;
    const file = `sidecars/${base}.${kind}`;
    entries[file] = data;
    const restore =
      kind === "exif"
        ? `exiftool -TagsFromFile sidecars/${base}.exif -all:all ${outputName}`
        : kind === "xmp"
          ? `exiftool -TagsFromFile sidecars/${base}.xmp -xmp:all ${outputName}`
          : `exiftool "-icc_profile<=sidecars/${base}.icc" ${outputName}`;
    extracted.push({ kind, file, bytes: data.length, restore });
  };

  add("exif", raw.exif, drops.exif);
  add("xmp", raw.xmp, drops.xmp);
  add("icc", raw.icc, drops.icc);

  const preserved = [
    "画素",
    "ビット深度",
    "透明度",
    drops.icc ? null : raw.icc ? "ICCプロファイル" : "色",
    drops.exif ? null : raw.exif ? "Exif" : null,
    drops.xmp ? null : raw.xmp ? "XMP" : null,
  ].filter((item): item is string => !!item);

  const summary = {
    source: fileName,
    output: outputName,
    status: status.label,
    pixelsLossless: true,
    colorAndBitDepthPreserved: true,
    preservedInOutput: preserved,
    droppedFromOutput: status.droppedMetadata,
    extractedSidecars: extracted,
    restoreHint:
      "出力画像の画素は無劣化です。出力形式へ埋め込めなかったメタデータは、元ファイルから取り出した生バイトをサイドカーとして保存しています。復元には ExifTool などの標準ツールを使えます。",
    examples: extracted.map((item) => item.restore),
  };
  entries[`sidecars/${base}.json`] = jsonBytes(summary);
  return entries;
}

export function shouldPackageZip(
  fileCount: number,
  converted: { status: StatusReport }[],
  skippedCount: number,
  options: PackageOptions,
): boolean {
  if (fileCount > 1) return true;
  if (converted.length > 1) return true;
  if (converted.some((item) => item.status.status === "pixels-only")) return true;
  if (skippedCount > 0 && options.includeBlockedOriginals) return true;
  return false;
}

export async function packageConversionZip(
  converted: PackagedConversion[],
  skipped: PackagedSkip[],
  target: OutputFormatId,
  options: PackageOptions = DEFAULT_PACKAGE_OPTIONS,
): Promise<{ zip: Uint8Array; zipName: string; viewingCopies: string[] }> {
  const entries: Record<string, Uint8Array> = {};
  const used = new Set<string>();

  for (const item of converted) {
    let name = item.outputName;
    let i = 2;
    while (used.has(name)) {
      name = item.outputName.replace(/(\.[^.]+)$/, `-${i}$1`);
      i++;
    }
    used.add(name);
    entries[name] = item.bytes;
    const sidecars = buildSidecars(item.sourceBytes, item.fileName, name, target, item.status);
    for (const [path, data] of Object.entries(sidecars)) {
      entries[uniquePath(entries, path)] = data;
    }
  }

  const viewingCopies: string[] = [];
  const blockedReport: {
    file: string;
    reason: string;
    originalIncluded: boolean;
    originalPath: string | null;
    viewingCopy: string | null;
    viewingCopyNote: string | null;
  }[] = [];

  if (skipped.length > 0) {
    for (const item of skipped) {
      const originalName = safeFileName(item.fileName);
      let originalPath: string | null = null;
      if (options.includeBlockedOriginals) {
        originalPath = uniquePath(entries, `originals/${originalName}`);
        entries[originalPath] = item.sourceBytes;
      }

      let viewingPath: string | null = null;
      let viewingNote: string | null = null;
      if (options.includeViewingCopies && options.includeBlockedOriginals) {
        const preview = await makeViewingCopy(item.sourceBytes, item.fileName);
        if (preview) {
          viewingPath = uniquePath(entries, `viewing/${safeBaseName(item.fileName)}_sdr8bit.png`);
          entries[viewingPath] = preview;
          viewingCopies.push(viewingPath);
          viewingNote =
            "閲覧用の可逆PNGです。ビット深度やHDRは原本より落ちている場合があり、無劣化変換の成果物ではありません。原本は originals/ に無加工で保存しています。";
        } else {
          viewingNote = "閲覧用画像はこの環境では復号できなかったため、原本だけを保存しました。";
        }
      } else if (options.includeViewingCopies && !options.includeBlockedOriginals) {
        viewingNote = "閲覧用画像は原本の同梱が有効なときだけ作成します。";
      }

      blockedReport.push({
        file: item.fileName,
        reason: item.status.blockReason ?? item.status.detail,
        originalIncluded: !!originalPath,
        originalPath,
        viewingCopy: viewingPath,
        viewingCopyNote: viewingNote,
      });
    }

    const report = {
      title: "変換不可ファイルの報告",
      losslessPolicy: "非可逆形式への変換、原本の置き換え、黙った画質低下は行っていません。",
      includeBlockedOriginals: options.includeBlockedOriginals,
      includeViewingCopies: options.includeViewingCopies,
      blocked: blockedReport,
    };
    entries["report.json"] = jsonBytes(report);
    const lines = [
      "変換不可ファイルの報告",
      "非可逆形式への変換、原本の置き換え、黙った画質低下は行っていません。",
      `原本の同梱: ${options.includeBlockedOriginals ? "あり" : "なし"}`,
      `閲覧用コピー: ${options.includeViewingCopies ? "利用者が明示的に有効化" : "オフ"}`,
      "",
      ...blockedReport.flatMap((item) => [
        `ファイル: ${item.file}`,
        `理由: ${item.reason}`,
        `原本: ${item.originalPath ?? "同梱していません"}`,
        `閲覧用コピー: ${item.viewingCopy ?? "作成していません"}`,
        item.viewingCopyNote ?? "",
        "",
      ]),
    ];
    entries["report.txt"] = textBytes(lines.join("\n"));
  }

  return { zip: zipSync(entries, { level: 0 }), zipName: "lossless-converted.zip", viewingCopies };
}
