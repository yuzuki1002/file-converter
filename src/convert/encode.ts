import type { OutputFormatId, RasterImage } from "../core/types";
import { encodeBmp } from "../codecs/bmp";
import { encodePng } from "../codecs/png";
import { toRgba8 } from "../codecs/pixels";
import { encodeTiff } from "../codecs/tiff";
import { encodeWebpLossless } from "../codecs/wasm";
import { attachWebpMetadata } from "../codecs/webpContainer";

export async function encodeRaster(image: RasterImage, target: OutputFormatId): Promise<Uint8Array> {
  if (target === "png") return encodePng(image);
  if (target === "tiff") return encodeTiff(image);
  if (target === "bmp") return encodeBmp(image);
  if (image.bitDepth !== 8) throw new Error("WebPロスレスは8ビット以外を書き出せません");
  const rgba = toRgba8(image);
  const encoded = await encodeWebpLossless(rgba);
  return attachWebpMetadata(encoded, {
    icc: image.icc,
    exif: image.exif,
    xmp: image.xmp,
    width: image.width,
    height: image.height,
    hasAlpha: image.channels === 2 || image.channels === 4,
  });
}
