import { inspectBytes } from "../inspect";
import { blockReasonFor, predictStatus } from "../policy/convertPolicy";
import type { Inspection, OutputFormatId, StatusReport } from "../core/types";
import { OUTPUT_FORMATS } from "../core/types";
import { decodeStillImage } from "../codecs/decodeStill";
import { encodeRaster } from "./encode";
import {
  DEFAULT_PACKAGE_OPTIONS,
  packageConversionZip,
  shouldPackageZip,
  type PackageOptions,
} from "./packageZip";

export type ConvertedFile = {
  fileName: string;
  outputName: string;
  bytes: Uint8Array;
  inspection: Inspection;
  status: StatusReport;
};

export type SkippedFile = {
  fileName: string;
  inspection: Inspection;
  status: StatusReport;
};

export type BatchResult = {
  converted: ConvertedFile[];
  skipped: SkippedFile[];
  zip: Uint8Array | null;
  zipName: string | null;
  viewingCopies: string[];
  packagedOriginals: boolean;
};

function replaceExt(name: string, ext: string): string {
  const base = name.replace(/\.[^.]+$/, "");
  return `${base || "image"}.${ext}`;
}

export async function convertOne(
  bytes: Uint8Array,
  fileName: string,
  target: OutputFormatId,
): Promise<ConvertedFile> {
  const inspection = inspectBytes(bytes, fileName);
  const blocked = blockReasonFor(inspection, target);
  if (blocked) {
    const error = new Error(blocked) as Error & { status: StatusReport; inspection: Inspection };
    error.status = predictStatus(inspection, target);
    error.inspection = inspection;
    throw error;
  }
  // Double guard: re-inspect and refuse again immediately before decode/encode.
  const again = inspectBytes(bytes, fileName);
  const blockedAgain = blockReasonFor(again, target);
  if (blockedAgain) throw new Error(blockedAgain);

  const raster = await decodeStillImage(bytes, fileName);
  if (raster.width !== (again.width ?? raster.width) || raster.height !== (again.height ?? raster.height)) {
    throw new Error("復号後の解像度が検査結果と一致しないため停止しました");
  }
  if ((again.bitDepth ?? raster.bitDepth) > 8 && raster.bitDepth < 16 && target !== "png" && target !== "tiff") {
    throw new Error("高ビット深度を8ビット形式へ落とす変換は実行しません");
  }
  if (again.hdr && target !== "png") {
    throw new Error("HDRを保持できない出力形式への変換は実行しません");
  }

  const output = await encodeRaster(raster, target);
  const format = OUTPUT_FORMATS.find((f) => f.id === target)!;
  return {
    fileName,
    outputName: replaceExt(fileName, format.extension),
    bytes: output,
    inspection: again,
    status: predictStatus(again, target),
  };
}

export async function convertBatch(
  files: { name: string; bytes: Uint8Array }[],
  target: OutputFormatId,
  options: PackageOptions = DEFAULT_PACKAGE_OPTIONS,
): Promise<BatchResult> {
  const converted: ConvertedFile[] = [];
  const skipped: SkippedFile[] = [];
  const convertedSources: Uint8Array[] = [];
  const skippedSources: Uint8Array[] = [];
  for (const file of files) {
    const inspection = inspectBytes(file.bytes, file.name);
    const status = predictStatus(inspection, target);
    if (status.status === "blocked") {
      skipped.push({ fileName: file.name, inspection, status });
      skippedSources.push(file.bytes);
      continue;
    }
    try {
      converted.push(await convertOne(file.bytes, file.name, target));
      convertedSources.push(file.bytes);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "変換を停止しました";
      skipped.push({
        fileName: file.name,
        inspection,
        status: {
          status: "blocked",
          label: "変換不可（停止）",
          detail: reason,
          droppedMetadata: [],
          blockReason: reason,
        },
      });
      skippedSources.push(file.bytes);
    }
  }

  let zip: Uint8Array | null = null;
  let zipName: string | null = null;
  let viewingCopies: string[] = [];
  if (shouldPackageZip(files.length, converted, skipped.length, options)) {
    const packaged = await packageConversionZip(
      converted.map((item, index) => ({
        fileName: item.fileName,
        outputName: item.outputName,
        bytes: item.bytes,
        status: item.status,
        sourceBytes: convertedSources[index]!,
      })),
      skipped.map((item, index) => ({
        fileName: item.fileName,
        sourceBytes: skippedSources[index]!,
        status: item.status,
      })),
      target,
      options,
    );
    zip = packaged.zip;
    zipName = packaged.zipName;
    viewingCopies = packaged.viewingCopies;
  }

  return {
    converted,
    skipped,
    zip,
    zipName,
    viewingCopies,
    packagedOriginals: !!zip && options.includeBlockedOriginals && skipped.length > 0,
  };
}
