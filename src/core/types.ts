export type DetectedFormat =
  | "png"
  | "apng"
  | "jpeg"
  | "jpeg-ultra-hdr"
  | "webp-lossless"
  | "webp-lossy"
  | "webp-animated"
  | "gif"
  | "gif-animated"
  | "bmp"
  | "tiff"
  | "avif"
  | "avif-animated"
  | "heif"
  | "jxl"
  | "svg"
  | "mp4"
  | "webm"
  | "mov"
  | "mkv"
  | "unknown";

export type CicpInfo = {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
};

export type MetadataPresence = {
  exif: boolean;
  xmp: boolean;
  icc: boolean;
  text: boolean;
  iptc: boolean;
};

export type Inspection = {
  format: DetectedFormat;
  formatLabel: string;
  mime: string;
  width: number | null;
  height: number | null;
  bitDepth: number | null;
  bitsPerChannel: number[] | null;
  colorModel: string;
  hasAlpha: boolean;
  animated: boolean;
  frameCount: number | null;
  vector: boolean;
  losslessEncoding: boolean | null;
  hdr: boolean;
  hdrReasons: string[];
  color: {
    icc: boolean;
    iccBytes: number;
    cicp: CicpInfo | null;
    primaries: string | null;
    transfer: string | null;
    masteringDisplay: boolean;
    contentLight: boolean;
    gamma: boolean;
  };
  metadata: MetadataPresence;
  jpeg?: {
    progressive: boolean;
    sofMarker: number;
    components: number;
    adobeTransform: number | null;
  };
  notes: string[];
  extensionMismatch: boolean;
  fileName: string;
  fileSize: number;
};

export type PreservationStatus = "complete" | "pixels-only" | "blocked";

export type StatusReport = {
  status: PreservationStatus;
  label: string;
  detail: string;
  droppedMetadata: string[];
  blockReason: string | null;
};

export type OutputFormatId = "png" | "tiff" | "webp-lossless" | "bmp";

export type RasterImage = {
  width: number;
  height: number;
  bitDepth: 8 | 16;
  channels: 1 | 2 | 3 | 4;
  data: Uint8Array | Uint16Array;
  icc?: Uint8Array;
  cicp?: CicpInfo;
  masteringDisplay?: Uint8Array;
  contentLight?: Uint8Array;
  exif?: Uint8Array;
  xmp?: string;
  textChunks?: { keyword: string; text: string; compressed?: boolean }[];
  gamma?: number;
};

export const OUTPUT_FORMATS: { id: OutputFormatId; label: string; extension: string; mime: string }[] = [
  { id: "png", label: "PNG", extension: "png", mime: "image/png" },
  { id: "tiff", label: "TIFF（無圧縮）", extension: "tif", mime: "image/tiff" },
  { id: "webp-lossless", label: "WebP ロスレス", extension: "webp", mime: "image/webp" },
  { id: "bmp", label: "BMP（無圧縮）", extension: "bmp", mime: "image/bmp" },
];

export function statusLabel(status: PreservationStatus): string {
  if (status === "complete") return "完全保持";
  if (status === "pixels-only") return "ピクセル無劣化（メタデータ一部/全部なし）";
  return "変換不可（停止）";
}
