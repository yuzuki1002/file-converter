import {
  ALL_FORMATS,
  BlobSource,
  Input,
  VideoSampleSink,
  type VideoSample,
} from "mediabunny";
import type { CicpInfo, Inspection, RasterImage } from "../core/types";
import { inspectBytes, isVideoFormat } from "../inspect";
import { rotateRaster, yuvToRaster, type Plane } from "./yuv";

export type VideoInspection = {
  inspection: Inspection;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  frameCount: number;
  duration: number;
  frameRate: number | null;
  codec: string | null;
  codecParameter: string | null;
  bitDepth: number;
  hdr: boolean;
  hasAlpha: boolean;
  rotation: number;
  flip: boolean;
  color: {
    primaries: string | null;
    transfer: string | null;
    matrix: string | null;
    fullRange: boolean | null;
  };
  cicp: CicpInfo | null;
  timestamps: number[];
  keyframes: boolean[];
  containerMetadata: string[];
  canDecode: boolean;
  blockReason: string | null;
};

function primariesCode(value: string | null | undefined): number {
  if (value === "bt2020") return 9;
  if (value === "smpte432" || value === "display-p3") return 12;
  if (value === "bt470bg" || value === "smpte170m") return 5;
  return 1;
}
function transferCode(value: string | null | undefined): number {
  if (value === "pq") return 16;
  if (value === "hlg") return 18;
  if (value === "iec61966-2-1") return 13;
  if (value === "linear") return 8;
  return 1;
}
function matrixCode(value: string | null | undefined): number {
  if (value === "bt2020-ncl" || value === "bt2020") return 9;
  if (value === "smpte170m" || value === "bt470bg") return 5;
  if (value === "rgb") return 0;
  return 1;
}

export function bitDepthFromCodec(codec: string | null, parameter: string | null): number {
  const text = `${codec ?? ""} ${parameter ?? ""}`.toLowerCase();
  if (/\b(12|012)\b/.test(text) || text.includes(".12") || text.endsWith("12")) {
    if (text.includes("av01") || text.includes("vp09") || text.includes("hev") || text.includes("hvc")) return 12;
  }
  if (text.includes("avc1.6e") || text.includes("avc1.6f") || text.includes("avc1.7a") || text.includes("avc3.6e")) return 10;
  if (text.includes("hev1.2") || text.includes("hvc1.2") || text.includes("main 10") || text.includes("main10")) return 10;
  if (text.includes("vp09.02") || text.includes("vp09.03") || text.includes("vp9.2")) return 10;
  const av1 = /av01\.\d\.\d{2}[mh]\.(\d{2})/.exec(text);
  if (av1) return Number(av1[1]);
  const vp9 = /vp09\.\d{2}\.\d{2}\.(\d{2})/.exec(text);
  if (vp9) return Number(vp9[1]);
  return 8;
}

async function openVideo(bytes: Uint8Array) {
  const blob = new Blob([bytes.slice()]);
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  const track = await input.getPrimaryVideoTrack();
  if (!track) {
    input.dispose();
    throw new Error("動画トラックが見つかりません");
  }
  return { input, track };
}

export async function inspectVideo(bytes: Uint8Array, fileName: string): Promise<VideoInspection> {
  const inspection = inspectBytes(bytes, fileName);
  if (!isVideoFormat(inspection.format) && inspection.format !== "unknown") {
    // Still try if container looks like media.
  }
  const { input, track } = await openVideo(bytes);
  try {
    const codec = await track.getCodec();
    const codecParameter = await track.getCodecParameterString();
    const color = await track.getColorSpace();
    const hdr = await track.hasHighDynamicRange();
    const hasAlpha = await track.canBeTransparent();
    const rotation = await track.getRotation();
    const flip = await track.getFlip();
    const width = await track.getCodedWidth();
    const height = await track.getCodedHeight();
    const displayWidth = await track.getDisplayWidth();
    const displayHeight = await track.getDisplayHeight();
    const canDecode = typeof VideoDecoder !== "undefined" ? await track.canDecode() : false;
    const stats = await track.computeFrameRateMetrics({ targetPacketCount: 512 }).catch(() => null);
    const duration = (await input.computeDuration().catch(() => null)) ?? 0;
    const tags = await input.getMetadataTags().catch(() => ({}) as { date?: Date; creationTime?: Date | null; raw?: Record<string, unknown>; title?: string });
    const audio = await input.getPrimaryAudioTrack();

    const sinkPackets = await collectTimestamps(track);
    const bitDepth = bitDepthFromCodec(codec, codecParameter);
    const cicp: CicpInfo = {
      primaries: primariesCode(color.primaries),
      transfer: transferCode(color.transfer),
      matrix: matrixCode(color.matrix),
      fullRange: color.fullRange ?? false,
    };

    const containerMetadata: string[] = [];
    if (audio) containerMetadata.push("音声トラック");
    if (tags.date || tags.creationTime) containerMetadata.push("記録日時");
    const raw = ("raw" in tags && tags.raw ? tags.raw : {}) as Record<string, unknown>;
    const rawKeys = Object.keys(raw).join(" ").toLowerCase();
    if (rawKeys.includes("gps") || rawKeys.includes("location") || rawKeys.includes("xyz")) containerMetadata.push("GPS");
    if (rawKeys.includes("timecode") || rawKeys.includes("tmcd")) containerMetadata.push("タイムコード");
    if (tags.title) containerMetadata.push("タイトル");

    let blockReason: string | null = null;
    if (typeof VideoDecoder === "undefined") {
      blockReason = "このブラウザはWebCodecsのVideoDecoderに対応していないため、動画フレームを画素のまま取り出せません。";
    } else if (!canDecode) {
      blockReason = `このブラウザはコーデック ${codecParameter ?? codec ?? "不明"} を復号できないため停止しました。`;
    } else if (rotation % 90 !== 0) {
      blockReason = "直角以外の回転情報が付いているため、補間なしでは表示向きにできません。";
    }

    inspection.width = width;
    inspection.height = height;
    inspection.bitDepth = bitDepth;
    inspection.hdr = hdr || cicp.transfer === 16 || cicp.transfer === 18;
    inspection.hasAlpha = hasAlpha;
    inspection.frameCount = sinkPackets.timestamps.length;
    inspection.color.primaries = color.primaries ?? null;
    inspection.color.transfer = color.transfer ?? null;
    inspection.color.cicp = cicp;
    if (inspection.hdr) {
      if (cicp.transfer === 16) inspection.hdrReasons.push("PQ");
      if (cicp.transfer === 18) inspection.hdrReasons.push("HLG");
    }

    return {
      inspection,
      width,
      height,
      displayWidth,
      displayHeight,
      frameCount: sinkPackets.timestamps.length,
      duration,
      frameRate: stats?.bestGuessFrameRate ?? null,
      codec,
      codecParameter,
      bitDepth,
      hdr: inspection.hdr,
      hasAlpha,
      rotation,
      flip,
      color: {
        primaries: color.primaries ?? null,
        transfer: color.transfer ?? null,
        matrix: color.matrix ?? null,
        fullRange: color.fullRange ?? null,
      },
      cicp,
      timestamps: sinkPackets.timestamps,
      keyframes: sinkPackets.keyframes,
      containerMetadata,
      canDecode,
      blockReason,
    };
  } finally {
    input.dispose();
  }
}

async function collectTimestamps(track: Awaited<ReturnType<Input["getPrimaryVideoTrack"]>> & object) {
  const { EncodedPacketSink } = await import("mediabunny");
  const sink = new EncodedPacketSink(track);
  const timestamps: number[] = [];
  const keyframes: boolean[] = [];
  for await (const packet of sink.packets()) {
    timestamps.push(packet.timestamp);
    keyframes.push(packet.type === "key");
  }
  // Presentation order
  const order = timestamps.map((t, i) => ({ t, i, k: keyframes[i]! })).sort((a, b) => a.t - b.t || a.i - b.i);
  return { timestamps: order.map((o) => o.t), keyframes: order.map((o) => o.k) };
}

function bitDepthOfFormat(format: string | null): number {
  if (!format) return 0;
  if (format.includes("P12")) return 12;
  if (format.includes("P10")) return 10;
  return 8;
}

async function sampleToRaster(sample: VideoSample, video: VideoInspection): Promise<RasterImage> {
  const format = sample.format;
  if (!format) {
    throw new Error(
      "デコーダーがフレーム形式を公開していません。8ビットsRGBへ黙って落とすことはしないため、この動画の切り出しを停止しました。",
    );
  }
  const frameDepth = bitDepthOfFormat(format);
  if (video.bitDepth > 8 && frameDepth < video.bitDepth) {
    throw new Error(
      `${video.bitDepth}ビット動画なのに、デコーダーが${frameDepth || 8}ビット相当のフレームしか返さないため停止しました。`,
    );
  }
  if ((video.hdr || video.bitDepth > 8) && frameDepth <= 8 && !format.startsWith("RGB") && !format.startsWith("BGR")) {
    throw new Error("HDRまたは高ビット深度のフレームをフル精度で取り出せないため停止しました。");
  }
  if (video.hasAlpha && !format.includes("A") && format !== "RGBA" && format !== "BGRA") {
    throw new Error("透明度付き動画ですが、アルファ平面を取り出せないため停止しました。");
  }

  const size = sample.allocationSize();
  const buffer = new Uint8Array(size);
  const layout = await sample.copyTo(buffer);
  const planes: Plane[] = layout.map((plane) => ({
    data: buffer.subarray(plane.offset, plane.offset + plane.stride * (plane.stride ? Math.ceil((size - plane.offset) / plane.stride) : 0)),
    stride: plane.stride,
  }));
  // Use coded size; copyTo without rect uses visible rect. Prefer visible dimensions from sample.
  const width = sample.codedWidth ? sample.visibleRect?.width ?? video.width : video.width;
  const height = sample.visibleRect?.height ?? video.height;
  void width;

  const raster = yuvToRaster({
    width: sample.visibleRect?.width ?? video.width,
    height: sample.visibleRect?.height ?? video.height,
    format,
    planes: rebuildPlanes(buffer, layout, format, sample.visibleRect?.height ?? video.height),
    bitDepth: (frameDepth || 8) as 8 | 10 | 12,
    fullRange: video.color.fullRange ?? format.startsWith("RGB") ?? false,
    matrix: video.cicp?.matrix,
    cicp: video.cicp ?? undefined,
  });
  void planes;
  void height;
  return rotateRaster(raster, video.rotation, video.flip);
}

function rebuildPlanes(
  buffer: Uint8Array,
  layout: { offset: number; stride: number }[],
  format: string,
  height: number,
): Plane[] {
  const subsampleY = format.startsWith("I420") || format === "NV12" ? 2 : 1;
  return layout.map((plane, index) => {
    const rows = index === 0 || format.startsWith("I444") || format.startsWith("RGB") || format.startsWith("BGR") || format.includes("A") && index === layout.length - 1
      ? height
      : Math.ceil(height / subsampleY);
    const length = plane.stride * rows;
    return { data: buffer.subarray(plane.offset, plane.offset + length), stride: plane.stride };
  });
}

export async function extractVideoFrames(
  bytes: Uint8Array,
  fileName: string,
  indices: number[],
): Promise<{ video: VideoInspection; frames: { index: number; timestamp: number; image: RasterImage }[] }> {
  const video = await inspectVideo(bytes, fileName);
  if (video.blockReason) throw new Error(video.blockReason);
  const { input, track } = await openVideo(bytes);
  try {
    const sink = new VideoSampleSink(track, { hardwareAcceleration: "prefer-software" });
    const frames: { index: number; timestamp: number; image: RasterImage }[] = [];
    const wanted = [...new Set(indices)].sort((a, b) => a - b);
    for (const index of wanted) {
      if (index < 0 || index >= video.timestamps.length) throw new Error(`フレーム番号 ${index} は範囲外です`);
      const timestamp = video.timestamps[index]!;
      const sample = await sink.getSample(timestamp);
      if (!sample) throw new Error(`フレーム ${index} を復号できませんでした`);
      try {
        // Guard again on the actual decoded sample.
        if ((video.hdr || video.bitDepth > 8) && sample.format && bitDepthOfFormat(sample.format) <= 8) {
          throw new Error("復号結果が8ビットに落ちているため、HDR/高ビット深度フレームの書き出しを停止しました。");
        }
        const image = await sampleToRaster(sample, video);
        frames.push({ index, timestamp, image });
      } finally {
        sample.close();
      }
    }
    return { video, frames };
  } finally {
    input.dispose();
  }
}
