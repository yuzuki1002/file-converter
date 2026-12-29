import { ascii, indexOfBytes, latin1, readU16BE, startsWith } from "../core/bytes";

export type JpegInspection = {
  width: number;
  height: number;
  bitDepth: number;
  components: number;
  progressive: boolean;
  sofMarker: number;
  icc: Uint8Array | null;
  exif: Uint8Array | null;
  xmp: string | null;
  adobeTransform: number | null;
  ultraHdr: boolean;
  gainMapHints: string[];
};

export function isJpeg(bytes: Uint8Array): boolean {
  return startsWith(bytes, [0xff, 0xd8, 0xff]);
}

export function inspectJpeg(bytes: Uint8Array): JpegInspection {
  if (!isJpeg(bytes)) throw new Error("JPEGではありません");
  let offset = 2;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let components = 0;
  let progressive = false;
  let sofMarker = 0;
  const iccParts: { seq: number; data: Uint8Array }[] = [];
  let iccCount = 0;
  let exif: Uint8Array | null = null;
  let xmp: string | null = null;
  let adobeTransform: number | null = null;
  const gainMapHints: string[] = [];
  let sawMpf = false;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    let marker = bytes[offset + 1] ?? 0;
    offset += 2;
    while (marker === 0xff && offset < bytes.length) marker = bytes[offset++] ?? 0;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = readU16BE(bytes, offset);
    const start = offset + 2;
    const end = offset + length;
    if (end > bytes.length) break;
    const payload = bytes.subarray(start, end);

    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      sofMarker = marker;
      progressive = marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce;
      bitDepth = payload[0] ?? 8;
      height = readU16BE(payload, 1);
      width = readU16BE(payload, 3);
      components = payload[5] ?? 0;
    } else if (marker === 0xe1) {
      if (ascii(payload, 0, 4) === "Exif" && payload[4] === 0 && payload[5] === 0) {
        exif = payload.subarray(6);
      } else {
        const text = latin1(payload);
        if (text.startsWith("http://ns.adobe.com/xap/1.0/")) {
          const xmlStart = text.indexOf("<");
          xmp = xmlStart >= 0 ? text.slice(xmlStart) : text;
        }
      }
    } else if (marker === 0xe2) {
      if (ascii(payload, 0, 11) === "ICC_PROFILE") {
        const seq = payload[12] ?? 1;
        iccCount = payload[13] ?? 1;
        iccParts.push({ seq, data: payload.subarray(14) });
      } else if (ascii(payload, 0, 3) === "MPF") {
        sawMpf = true;
        gainMapHints.push("MPF（複数画像）");
      }
    } else if (marker === 0xee) {
      if (ascii(payload, 0, 5) === "Adobe" && payload.length >= 12) adobeTransform = payload[11] ?? null;
    }
    offset = end;
  }

  const blob = latin1(bytes.subarray(0, Math.min(bytes.length, 512 * 1024)));
  if (blob.includes("hdrgm:") || blob.includes("GainMap") || blob.includes("HDRGainMap")) {
    gainMapHints.push("ゲインマップ記述");
  }
  if (blob.includes("Item:Semantic") && blob.includes("GainMap")) gainMapHints.push("GainMapセマンティクス");
  if (indexOfBytes(bytes, new TextEncoder().encode("urn:iso:std:iso:ts:21496")) >= 0) {
    gainMapHints.push("ISO 21496-1");
  }
  const ultraHdr = gainMapHints.length > 0 || (sawMpf && (blob.includes("hdrgm") || blob.includes("GainMap")));

  let icc: Uint8Array | null = null;
  if (iccParts.length) {
    iccParts.sort((a, b) => a.seq - b.seq);
    const total = iccParts.reduce((n, p) => n + p.data.length, 0);
    icc = new Uint8Array(total);
    let o = 0;
    for (const part of iccParts) {
      icc.set(part.data, o);
      o += part.data.length;
    }
    void iccCount;
  }

  return {
    width,
    height,
    bitDepth,
    components,
    progressive,
    sofMarker,
    icc,
    exif,
    xmp,
    adobeTransform,
    ultraHdr,
    gainMapHints,
  };
}
