import decodeWebp, { init as initWebpDecode } from "@jsquash/webp/decode";
import encodeWebp, { init as initWebpEncode } from "@jsquash/webp/encode";
import decodeJpeg, { init as initJpegDecode } from "@jsquash/jpeg/decode";

type ImageLike = { data: Uint8ClampedArray | Uint8Array; width: number; height: number };

let ready: Promise<void> | null = null;

async function nodeWasm(rel: string): Promise<WebAssembly.Module> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const url = await import("node:url");
  const root = path.dirname(url.fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(root, "../../node_modules", rel),
    path.resolve(process.cwd(), "node_modules", rel),
  ];
  for (const candidate of candidates) {
    try {
      const buf = await fs.readFile(candidate);
      return await WebAssembly.compile(buf);
    } catch {
      // try next
    }
  }
  throw new Error(`WASMを読み込めません: ${rel}`);
}

async function browserUrl(loader: () => Promise<{ default: string }>): Promise<string> {
  const mod = await loader();
  return mod.default;
}

export function ensureCodecs(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      const isNode =
        typeof process !== "undefined" &&
        process.release?.name === "node" &&
        typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === "undefined";
      if (isNode) {
        const [webpDec, webpEnc, webpEncSimd, jpegDec] = await Promise.all([
          nodeWasm("@jsquash/webp/codec/dec/webp_dec.wasm"),
          nodeWasm("@jsquash/webp/codec/enc/webp_enc.wasm"),
          nodeWasm("@jsquash/webp/codec/enc/webp_enc_simd.wasm"),
          nodeWasm("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"),
        ]);
        await initWebpDecode(webpDec);
        try {
          await initWebpEncode(webpEncSimd);
        } catch {
          await initWebpEncode(webpEnc);
        }
        await initJpegDecode(jpegDec);
        return;
      }

      const [webpDecUrl, webpEncUrl, webpEncSimdUrl, jpegDecUrl] = await Promise.all([
        browserUrl(() => import("@jsquash/webp/codec/dec/webp_dec.wasm?url")),
        browserUrl(() => import("@jsquash/webp/codec/enc/webp_enc.wasm?url")),
        browserUrl(() => import("@jsquash/webp/codec/enc/webp_enc_simd.wasm?url")),
        browserUrl(() => import("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm?url")),
      ]);
      await initWebpDecode({
        locateFile: (file: string) => (file.endsWith(".wasm") ? webpDecUrl : file),
      });
      await initWebpEncode({
        locateFile: (file: string) => {
          if (file.includes("simd")) return webpEncSimdUrl;
          if (file.endsWith(".wasm")) return webpEncUrl;
          return file;
        },
      });
      await initJpegDecode({
        locateFile: (file: string) => (file.endsWith(".wasm") ? jpegDecUrl : file),
      });
    })();
  }
  return ready;
}

export async function decodeWebpRgba(bytes: Uint8Array): Promise<ImageLike> {
  await ensureCodecs();
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return decodeWebp(copy);
}

export async function encodeWebpLossless(image: ImageLike): Promise<Uint8Array> {
  await ensureCodecs();
  const data =
    image.data instanceof Uint8ClampedArray ? image.data : new Uint8ClampedArray(image.data);
  const buffer = await encodeWebp(
    { data, width: image.width, height: image.height } as ImageData,
    {
      lossless: 1,
      exact: 1,
      quality: 100,
      near_lossless: 100,
      alpha_quality: 100,
    },
  );
  return new Uint8Array(buffer);
}

export async function decodeJpegRgba(bytes: Uint8Array): Promise<ImageLike> {
  await ensureCodecs();
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return decodeJpeg(copy, { preserveOrientation: false });
}
