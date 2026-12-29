import { ascii, readU16BE, readU32BE } from "../core/bytes";

export type Box = { type: string; start: number; header: number; size: number; end: number };

export function readBoxes(bytes: Uint8Array, start = 0, end = bytes.length): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      const high = readU32BE(bytes, offset + 8);
      const low = readU32BE(bytes, offset + 12);
      size = high * 2 ** 32 + low;
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) break;
    boxes.push({ type, start: offset, header, size, end: offset + size });
    offset += size;
  }
  return boxes;
}

function findBoxes(bytes: Uint8Array, type: string, start = 0, end = bytes.length): Box[] {
  const found: Box[] = [];
  const walk = (from: number, to: number) => {
    for (const box of readBoxes(bytes, from, to)) {
      if (box.type === type) found.push(box);
      if (["moov", "trak", "mdia", "minf", "stbl", "meta", "iprp", "ipco", "moof", "traf"].includes(box.type)) {
        const inner = box.type === "meta" ? box.start + box.header + 4 : box.start + box.header;
        walk(inner, box.end);
      }
    }
  };
  walk(start, end);
  return found;
}

export type IsobmffImageInfo = {
  brand: string;
  compatible: string[];
  width: number | null;
  height: number | null;
  bitDepth: number | null;
  hasAlpha: boolean;
  animated: boolean;
  icc: Uint8Array | null;
  cicp: { primaries: number; transfer: number; matrix: number; fullRange: boolean } | null;
  hdr: boolean;
  hdrReasons: string[];
};

export function isIsobmff(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp";
}

export function inspectIsobmffImage(bytes: Uint8Array): IsobmffImageInfo {
  const ftyp = readBoxes(bytes)[0];
  const brand = ftyp ? ascii(bytes, ftyp.start + 8, 4) : "";
  const compatible: string[] = [];
  if (ftyp) {
    for (let o = ftyp.start + 16; o + 4 <= ftyp.end; o += 4) compatible.push(ascii(bytes, o, 4));
  }
  let width: number | null = null;
  let height: number | null = null;
  let bitDepth: number | null = null;
  let hasAlpha = false;
  let animated = compatible.includes("avis") || brand === "avis";
  let icc: Uint8Array | null = null;
  let cicp: IsobmffImageInfo["cicp"] = null;
  const hdrReasons: string[] = [];

  const ispe = findBoxes(bytes, "ispe")[0];
  if (ispe) {
    width = readU32BE(bytes, ispe.start + ispe.header + 4);
    height = readU32BE(bytes, ispe.start + ispe.header + 8);
  }
  const pixi = findBoxes(bytes, "pixi")[0];
  if (pixi) {
    const channels = bytes[pixi.start + pixi.header + 4] ?? 0;
    const depths: number[] = [];
    for (let i = 0; i < channels; i++) depths.push(bytes[pixi.start + pixi.header + 5 + i] ?? 0);
    bitDepth = depths.length ? Math.max(...depths) : null;
    if (channels >= 4) hasAlpha = true;
  }
  if (findBoxes(bytes, "auxC").length || findBoxes(bytes, "auxl").length) hasAlpha = true;
  if (findBoxes(bytes, "avis").length) animated = true;

  for (const colr of findBoxes(bytes, "colr")) {
    const kind = ascii(bytes, colr.start + colr.header, 4);
    if (kind === "nclx" || kind === "nclc") {
      const primaries = readU16BE(bytes, colr.start + colr.header + 4);
      const transfer = readU16BE(bytes, colr.start + colr.header + 6);
      const matrix = readU16BE(bytes, colr.start + colr.header + 8);
      const fullRange = kind === "nclx" ? ((bytes[colr.start + colr.header + 10] ?? 0) & 0x80) !== 0 : true;
      cicp = { primaries, transfer, matrix, fullRange };
      if (transfer === 16) hdrReasons.push("PQ（SMPTE ST 2084）");
      if (transfer === 18) hdrReasons.push("HLG");
      if (primaries === 9) hdrReasons.push("BT.2020");
    } else if (kind === "prof" || kind === "rICC") {
      icc = bytes.subarray(colr.start + colr.header + 4, colr.end).slice();
    }
  }
  if (findBoxes(bytes, "clli").length) hdrReasons.push("cLLi");
  if (findBoxes(bytes, "mdcv").length) hdrReasons.push("mDCv");

  return {
    brand,
    compatible,
    width,
    height,
    bitDepth,
    hasAlpha,
    animated,
    icc,
    cicp,
    hdr: hdrReasons.length > 0 || (bitDepth !== null && bitDepth > 8),
    hdrReasons,
  };
}

export function looksLikeHeifBrand(brand: string, compatible: string[]): boolean {
  const all = [brand, ...compatible];
  return all.some((b) => ["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heif"].includes(b));
}

export function looksLikeAvifBrand(brand: string, compatible: string[]): boolean {
  const all = [brand, ...compatible];
  return all.some((b) => ["avif", "avis", "avio"].includes(b));
}
