/// <reference lib="webworker" />
import { convertBatch, convertOne } from "../convert/pipeline";
import type { PackageOptions } from "../convert/packageZip";
import type { OutputFormatId } from "../core/types";

type Request =
  | { id: number; kind: "one"; name: string; buffer: ArrayBuffer; target: OutputFormatId }
  | {
      id: number;
      kind: "batch";
      files: { name: string; buffer: ArrayBuffer }[];
      target: OutputFormatId;
      options?: PackageOptions;
    };

function transferBytes(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const msg = event.data;
  try {
    if (msg.kind === "one") {
      const result = await convertOne(new Uint8Array(msg.buffer), msg.name, msg.target);
      const bytes = transferBytes(result.bytes);
      self.postMessage({ id: msg.id, ok: true, result: { ...result, bytes } }, [bytes]);
      return;
    }
    const result = await convertBatch(
      msg.files.map((f) => ({ name: f.name, bytes: new Uint8Array(f.buffer) })),
      msg.target,
      msg.options,
    );
    const transfers: ArrayBuffer[] = [];
    const converted = result.converted.map((item) => {
      const bytes = transferBytes(item.bytes);
      transfers.push(bytes);
      return { ...item, bytes };
    });
    let zip: ArrayBuffer | null = null;
    if (result.zip) {
      zip = transferBytes(result.zip);
      transfers.push(zip);
    }
    self.postMessage({ id: msg.id, ok: true, result: { ...result, converted, zip } }, transfers);
  } catch (error) {
    self.postMessage({ id: msg.id, ok: false, error: error instanceof Error ? error.message : "変換に失敗しました" });
  }
};
