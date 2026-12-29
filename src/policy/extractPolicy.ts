import type { Inspection, OutputFormatId } from "../core/types";
import { OUTPUT_FORMATS } from "../core/types";

export function extractOutputFormats(info: {
  bitDepth: number | null;
  hdr: boolean;
  hasAlpha: boolean;
}): { id: OutputFormatId; label: string }[] {
  const depth = info.bitDepth ?? 8;
  return OUTPUT_FORMATS.filter((format) => {
    if ((format.id === "webp-lossless" || format.id === "bmp") && depth > 8) return false;
    if (info.hdr && format.id !== "png") return false;
    if (format.id === "bmp" && info.hasAlpha) return false;
    return true;
  }).map((format) => ({ id: format.id, label: format.label }));
}

export function extractFormatAllowed(info: Pick<Inspection, "bitDepth" | "hdr" | "hasAlpha">, target: OutputFormatId): boolean {
  return extractOutputFormats(info).some((format) => format.id === target);
}
