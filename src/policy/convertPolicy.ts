import type { Inspection, OutputFormatId, StatusReport } from "../core/types";
import { OUTPUT_FORMATS, statusLabel } from "../core/types";
import { isAnimatedImage, isVideoFormat } from "../inspect";

export type FormatDecision = {
  id: OutputFormatId;
  label: string;
  allowed: boolean;
  reason: string | null;
  predicted: StatusReport;
};

function droppedFor(info: Inspection, target: OutputFormatId): string[] {
  const dropped: string[] = [];
  const meta = info.metadata;
  if (target === "png") {
    return dropped;
  }
  if (target === "tiff") {
    if (meta.xmp) dropped.push("XMP");
    if (meta.text) dropped.push("テキストチャンク");
    if (info.color.cicp) dropped.push("cICP");
    if (info.color.masteringDisplay) dropped.push("mDCv");
    if (info.color.contentLight) dropped.push("cLLi");
    if (meta.exif) dropped.push("Exif");
    return dropped;
  }
  if (target === "webp-lossless") {
    if (meta.text) dropped.push("テキストチャンク");
    if (info.color.cicp) dropped.push("cICP");
    if (info.color.masteringDisplay) dropped.push("mDCv");
    if (info.color.contentLight) dropped.push("cLLi");
    return dropped;
  }
  // BMP
  if (meta.exif) dropped.push("Exif");
  if (meta.xmp) dropped.push("XMP");
  if (meta.icc) dropped.push("ICCプロファイル");
  if (meta.text) dropped.push("テキストチャンク");
  if (info.color.cicp) dropped.push("cICP");
  if (info.color.masteringDisplay) dropped.push("mDCv");
  if (info.color.contentLight) dropped.push("cLLi");
  return dropped;
}

function report(status: StatusReport["status"], detail: string, dropped: string[], blockReason: string | null): StatusReport {
  return { status, label: statusLabel(status), detail, droppedMetadata: dropped, blockReason };
}

export function blockReasonFor(info: Inspection, target?: OutputFormatId): string | null {
  if (info.format === "unknown") return "ファイルの中身から形式を判定できませんでした。拡張子ではなくバイナリを見ています。";
  if (info.vector || info.format === "svg") {
    return "SVGはベクター形式です。ラスタライズすると画素が新しく作られるため、無劣化変換では扱いません。";
  }
  if (isVideoFormat(info.format)) {
    return "動画ファイルです。フレームの切り出しは「無劣化フレーム切り出し」タブで行ってください。";
  }
  if (isAnimatedImage(info.format) || info.animated) {
    return "アニメーション画像です。このタブでは先頭フレームだけを抜き出しません。フレームが必要な場合は「無劣化フレーム切り出し」タブを使ってください。";
  }
  if (info.format === "jpeg-ultra-hdr" || (info.format === "jpeg" && info.hdr)) {
    return "Ultra HDR / ゲインマップ付きJPEGです。HDR情報を落とさずに静止画へ焼き直せないため停止しました。";
  }
  if (info.format === "jpeg" && (info.bitDepth ?? 8) > 8) {
    return `${info.bitDepth}ビットJPEGです。8ビットへ落とさずに復号できる経路がないため停止しました。`;
  }
  if (info.format === "jpeg" && info.jpeg?.components === 4) {
    return "CMYK JPEGです。色成分を落とさずに復号できる経路がないため停止しました。";
  }
  if (info.format === "avif" || info.format === "heif" || info.format === "jxl") {
    if ((info.bitDepth ?? 8) > 8 || info.hdr) {
      return `${info.formatLabel}は高ビット深度またはHDRです。ブラウザ内でそれを保証して復号できないため停止しました。`;
    }
    return `${info.formatLabel}は、画素・色・ビット深度を保証して復号できる経路がこの環境にないため停止しました。`;
  }
  if (info.format === "bmp" && info.losslessEncoding === false) {
    return "圧縮BMPは、画素を保証して展開できないため停止しました。";
  }
  if (info.format === "tiff" && info.notes.some((n) => n.includes("圧縮TIFF"))) {
    return "圧縮TIFFは、この変換経路では無圧縮TIFFだけを画素保証して読めます。";
  }
  if (info.format === "tiff" && info.colorModel.startsWith("Photometric")) {
    return "このTIFFの色表現は、無劣化でRGBへ確定できないため停止しました。";
  }

  if (!target) return null;

  const depth = info.bitDepth ?? 8;
  if ((target === "webp-lossless" || target === "bmp") && depth > 8) {
    return `${depth}ビットの入力を、8ビットしか持てない${target === "bmp" ? "BMP" : "WebP"}へ変換するとビット深度が落ちるため停止しました。`;
  }
  if ((target === "webp-lossless" || target === "bmp" || target === "tiff") && info.hdr) {
    return `HDR情報（${info.hdrReasons.join("、") || "HDR"}）を${OUTPUT_FORMATS.find((f) => f.id === target)?.label}へ無劣化で残せないため停止しました。PNGを選んでください。`;
  }
  if (target === "bmp" && info.hasAlpha) {
    return "BMPは透明度を確実に保持できないため、アルファ付き画像の出力先から外しています。";
  }
  if (target === "bmp" && info.color.icc) {
    return "BMPはICCプロファイルを保持できないため、色を落とさない出力先から外しています。";
  }
  return null;
}

export function predictStatus(info: Inspection, target: OutputFormatId): StatusReport {
  const blocked = blockReasonFor(info, target);
  if (blocked) return report("blocked", blocked, [], blocked);
  const dropped = droppedFor(info, target);
  if (dropped.length === 0) {
    return report(
      "complete",
      "画素、ビット深度、色/HDR、透明度、メタデータをこの出力形式へ無劣化で残せます。",
      [],
      null,
    );
  }
  return report(
    "pixels-only",
    `画素・ビット深度・色・透明度は無劣化です。次のメタデータはこの形式へ引き継げません: ${dropped.join("、")}。`,
    dropped,
    null,
  );
}

export function decisionsFor(info: Inspection): FormatDecision[] {
  return OUTPUT_FORMATS.map((format) => {
    const predicted = predictStatus(info, format.id);
    return {
      id: format.id,
      label: format.label,
      allowed: predicted.status !== "blocked",
      reason: predicted.blockReason,
      predicted,
    };
  });
}

export function allowedFormats(info: Inspection): OutputFormatId[] {
  return decisionsFor(info).filter((d) => d.allowed).map((d) => d.id);
}
