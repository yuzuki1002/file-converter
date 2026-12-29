import { zipSync } from "fflate";
import { inspectBytes, isAnimatedImage, isVideoFormat } from "../inspect";
import type { OutputFormatId, RasterImage, StatusReport } from "../core/types";
import { statusLabel } from "../core/types";
import { encodeRaster } from "../convert/encode";
import { extractAnimationFrames, inspectAnimation } from "./animation";
import { extractVideoFrames, inspectVideo, type VideoInspection } from "./video";

export type ExtractMode = "single" | "range" | "indices" | "all";

export type ExtractRequest = {
  bytes: Uint8Array;
  fileName: string;
  target: OutputFormatId;
  mode: ExtractMode;
  frameIndex?: number;
  start?: number;
  end?: number;
  step?: number;
  indices?: number[];
};

export type ExtractedFrame = {
  index: number;
  name: string;
  bytes: Uint8Array;
  image: RasterImage;
};

export type ExtractResult = {
  frames: ExtractedFrame[];
  zip: Uint8Array | null;
  zipName: string | null;
  status: StatusReport;
  notes: string[];
  video?: VideoInspection;
};

function selectIndices(count: number, req: ExtractRequest): number[] {
  if (req.mode === "single") {
    const index = req.frameIndex ?? 0;
    if (index < 0 || index >= count) throw new Error("指定したフレーム番号が範囲外です");
    return [index];
  }
  if (req.mode === "all") return Array.from({ length: count }, (_, i) => i);
  if (req.mode === "indices") {
    const indices = [...new Set(req.indices ?? [])].sort((a, b) => a - b);
    if (!indices.length) throw new Error("切り出すフレームが選ばれていません");
    for (const index of indices) {
      if (index < 0 || index >= count) throw new Error(`フレーム番号 ${index} は範囲外です`);
    }
    return indices;
  }
  const start = req.start ?? 0;
  const end = req.end ?? count - 1;
  const step = req.step ?? 1;
  if (step < 1) throw new Error("ステップは1以上にしてください");
  if (start < 0 || end >= count || start > end) throw new Error("フレーム範囲が不正です");
  const out: number[] = [];
  for (let i = start; i <= end; i += step) out.push(i);
  return out;
}

function guardTarget(image: RasterImage, target: OutputFormatId, hdr: boolean): string | null {
  if ((target === "webp-lossless" || target === "bmp") && image.bitDepth > 8) {
    return "高ビット深度のフレームを8ビット形式へ落とすことはできません";
  }
  if (hdr && target !== "png") {
    return "HDRフレームは、HDR情報を残せるPNG以外へは書き出しません";
  }
  if (target === "bmp" && (image.channels === 2 || image.channels === 4)) {
    return "透明度付きフレームはBMPへ書き出しません";
  }
  return null;
}

export async function extractFrames(req: ExtractRequest): Promise<ExtractResult> {
  const info = inspectBytes(req.bytes, req.fileName);
  const notes: string[] = [];
  let images: { index: number; image: RasterImage }[] = [];
  let video: VideoInspection | undefined;
  let hdr = info.hdr;

  if (isVideoFormat(info.format)) {
    video = await inspectVideo(req.bytes, req.fileName);
    if (video.blockReason) {
      return {
        frames: [],
        zip: null,
        zipName: null,
        status: {
          status: "blocked",
          label: statusLabel("blocked"),
          detail: video.blockReason,
          droppedMetadata: [],
          blockReason: video.blockReason,
        },
        notes,
        video,
      };
    }
    hdr = video.hdr;
    const indices = selectIndices(video.frameCount, req);
    const extracted = await extractVideoFrames(req.bytes, req.fileName, indices);
    images = extracted.frames.map((f) => ({ index: f.index, image: f.image }));
    if (video.containerMetadata.length) {
      notes.push(`静止画へは引き継がない動画メタデータ: ${video.containerMetadata.join("、")}`);
    } else {
      notes.push("音声・記録日時・GPS・タイムコードなどのコンテナ情報は静止画へは引き継ぎません。");
    }
  } else if (isAnimatedImage(info.format) || info.format === "gif" || info.format === "png" || info.format.startsWith("webp")) {
    if (info.format === "avif-animated" || info.format === "avif") {
      const reason = "アニメーションAVIFは、全フレームのビット深度と色を保証して復号できないため停止しました。";
      return {
        frames: [],
        zip: null,
        zipName: null,
        status: { status: "blocked", label: statusLabel("blocked"), detail: reason, droppedMetadata: [], blockReason: reason },
        notes,
      };
    }
    const anim = await inspectAnimation(req.bytes, req.fileName);
    const all = await extractAnimationFrames(req.bytes, req.fileName);
    const indices = selectIndices(all.length, req);
    images = indices.map((index) => ({ index, image: all[index]! }));
    notes.push(`アニメーション ${anim.kind.toUpperCase()} から ${indices.length} フレームを合成済み画素として切り出しました。`);
    notes.push("フレーム遅延やループ回数などのアニメーション制御情報は、静止画へは引き継ぎません。");
  } else {
    const reason = "このファイルは動画でもアニメーション画像でもないため、フレーム切り出しの対象外です。";
    return {
      frames: [],
      zip: null,
      zipName: null,
      status: { status: "blocked", label: statusLabel("blocked"), detail: reason, droppedMetadata: [], blockReason: reason },
      notes,
    };
  }

  const frames: ExtractedFrame[] = [];
  for (const item of images) {
    const blocked = guardTarget(item.image, req.target, hdr || !!item.image.cicp && (item.image.cicp.transfer === 16 || item.image.cicp.transfer === 18));
    if (blocked) {
      return {
        frames: [],
        zip: null,
        zipName: null,
        status: { status: "blocked", label: statusLabel("blocked"), detail: blocked, droppedMetadata: [], blockReason: blocked },
        notes,
        video,
      };
    }
    const bytes = await encodeRaster(item.image, req.target);
    const ext = req.target === "tiff" ? "tif" : req.target === "webp-lossless" ? "webp" : req.target;
    const base = req.fileName.replace(/\.[^.]+$/, "") || "frame";
    frames.push({
      index: item.index,
      name: `${base}-frame-${String(item.index).padStart(4, "0")}.${ext}`,
      bytes,
      image: item.image,
    });
  }

  let zip: Uint8Array | null = null;
  let zipName: string | null = null;
  if (frames.length > 1) {
    const entries: Record<string, Uint8Array> = {};
    for (const frame of frames) entries[frame.name] = frame.bytes;
    zip = zipSync(entries, { level: 0 });
    zipName = `${req.fileName.replace(/\.[^.]+$/, "") || "frames"}-lossless-frames.zip`;
  }

  const dropped = req.target === "png" ? [] : ["動画/アニメーション由来の制御メタデータ"];
  const status: StatusReport =
    dropped.length === 0
      ? {
          status: "complete",
          label: statusLabel("complete"),
          detail: "切り出したフレームの画素・ビット深度・色情報を、選んだ無劣化形式で保持しました。",
          droppedMetadata: [],
          blockReason: null,
        }
      : {
          status: "pixels-only",
          label: statusLabel("pixels-only"),
          detail: "画素は無劣化です。静止画形式へ載らない制御メタデータがあります。",
          droppedMetadata: dropped,
          blockReason: null,
        };

  return { frames, zip, zipName, status, notes, video };
}
