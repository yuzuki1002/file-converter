/// <reference lib="webworker" />
import { extractFrames, type ExtractRequest } from "../extract/pipeline";
import { inspectAnimation } from "../extract/animation";
import { inspectVideo } from "../extract/video";
import { inspectBytes, isVideoFormat } from "../inspect";

type Request =
  | { id: number; kind: "inspect"; name: string; buffer: ArrayBuffer }
  | { id: number; kind: "extract"; request: Omit<ExtractRequest, "bytes"> & { buffer: ArrayBuffer } };

self.onmessage = async (event: MessageEvent<Request>) => {
  const msg = event.data;
  try {
    if (msg.kind === "inspect") {
      const bytes = new Uint8Array(msg.buffer);
      const inspection = inspectBytes(bytes, msg.name);
      if (isVideoFormat(inspection.format)) {
        const video = await inspectVideo(bytes, msg.name);
        self.postMessage({ id: msg.id, ok: true, inspection: video.inspection, video });
        return;
      }
      const animation = await inspectAnimation(bytes, msg.name);
      self.postMessage({ id: msg.id, ok: true, inspection, animation });
      return;
    }
    const result = await extractFrames({ ...msg.request, bytes: new Uint8Array(msg.request.buffer) });
    const transfers: ArrayBuffer[] = [];
    const frames = result.frames.map((frame) => {
      transfers.push(frame.bytes.buffer as ArrayBuffer);
      return { index: frame.index, name: frame.name, bytes: frame.bytes.buffer };
    });
    let zip: ArrayBuffer | null = null;
    if (result.zip) {
      zip = result.zip.buffer as ArrayBuffer;
      transfers.push(zip);
    }
    self.postMessage(
      {
        id: msg.id,
        ok: true,
        result: { frames, zip, zipName: result.zipName, status: result.status, notes: result.notes, video: result.video },
      },
      transfers,
    );
  } catch (error) {
    self.postMessage({ id: msg.id, ok: false, error: error instanceof Error ? error.message : "切り出しに失敗しました" });
  }
};
