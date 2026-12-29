import { useEffect, useRef, useState } from "react";
import { inspectBytes, isAnimatedImage, isVideoFormat } from "../inspect";
import { decisionsFor, predictStatus } from "../policy/convertPolicy";
import { extractOutputFormats } from "../policy/extractPolicy";
import type { Inspection, OutputFormatId, StatusReport } from "../core/types";
import { OUTPUT_FORMATS } from "../core/types";
import type { AnimationInfo } from "../extract/animation";
import type { VideoInspection } from "../extract/video";

type Tab = "convert" | "extract";

type LoadedFile = {
  id: string;
  file: File;
  bytes: Uint8Array;
  inspection: Inspection;
  open: boolean;
};

type ConvertOutcome = {
  name: string;
  status: StatusReport;
  url?: string;
  downloadName?: string;
};

function downloadBlob(bytes: BlobPart, name: string, mime: string) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function InspectionDrawer({ info }: { info: Inspection }) {
  return (
    <div className="drawer">
      <div><span>実際の形式</span>{info.formatLabel}</div>
      <div><span>ファイル名の拡張子</span>{info.fileName.includes(".") ? info.fileName.split(".").pop() : "なし"}{info.extensionMismatch ? "（中身と不一致）" : ""}</div>
      <div><span>解像度</span>{info.width && info.height ? `${info.width} × ${info.height}` : "不明"}</div>
      <div><span>ビット深度</span>{info.bitDepth ? `${info.bitDepth}ビット` : "不明"}</div>
      <div><span>色</span>{info.colorModel}{info.color.primaries ? ` / ${info.color.primaries}` : ""}{info.color.transfer ? ` / ${info.color.transfer}` : ""}</div>
      <div><span>HDR</span>{info.hdr ? info.hdrReasons.join("、") || "あり" : "なし"}</div>
      <div><span>透明度</span>{info.hasAlpha ? "あり" : "なし"}</div>
      <div><span>アニメーション</span>{info.animated ? `あり（${info.frameCount ?? "?"}フレーム）` : "なし"}</div>
      <div><span>ICC</span>{info.color.icc ? `あり（${info.color.iccBytes}バイト）` : "なし"}</div>
      <div><span>cICP</span>{info.color.cicp ? `原色${info.color.cicp.primaries} / 伝達${info.color.cicp.transfer}` : "なし"}</div>
      <div><span>Exif</span>{info.metadata.exif ? "あり" : "なし"}</div>
      <div><span>XMP</span>{info.metadata.xmp ? "あり" : "なし"}</div>
      <div><span>テキスト</span>{info.metadata.text ? "あり" : "なし"}</div>
      <div><span>ベクター</span>{info.vector ? "はい" : "いいえ"}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: StatusReport }) {
  return <span className={`badge ${status.status}`}>{status.label}</span>;
}

export function App() {
  const [tab, setTab] = useState<Tab>("convert");
  return (
    <div className="app">
      <header className="hero">
        <div>
          <p className="eyebrow">LOSSLESS STUDIO</p>
          <h1>無劣化スタジオ</h1>
          <p className="lead">
            ファイルはブラウザの外へ出しません。中身のバイナリを見て、画素・ビット深度・色・透明度を落とさない処理だけを行います。
            できない変換は選択肢から外し、実行時にも止めます。
          </p>
        </div>
      </header>

      <div className="tabs" role="tablist" aria-label="機能の切り替え">
        <button
          role="tab"
          aria-selected={tab === "convert"}
          className={`tab ${tab === "convert" ? "active-convert" : ""}`}
          onClick={() => setTab("convert")}
        >
          <strong>無劣化画像変換</strong>
          <span>静止画を、画質を落とさない形式だけへ変換します。アニメーションのコマ抜きはしません。</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === "extract"}
          className={`tab ${tab === "extract" ? "active-extract" : ""}`}
          onClick={() => setTab("extract")}
        >
          <strong>無劣化フレーム切り出し</strong>
          <span>動画やアニメーションから、1枚または複数枚のフレームを無劣化画像として取り出します。</span>
        </button>
      </div>

      {tab === "convert" ? <ConvertPanel /> : <ExtractPanel />}
      <p className="footer-note">
        変換と切り出しはすべてこの端末の中で行います。容量を小さくするための非可逆変換や、画質を落とす代替案は出しません。
      </p>
    </div>
  );
}

function ConvertPanel() {
  const [files, setFiles] = useState<LoadedFile[]>([]);
  const [target, setTarget] = useState<OutputFormatId>("png");
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<ConvertOutcome[]>([]);
  const [zipUrl, setZipUrl] = useState<string | null>(null);
  const [zipNote, setZipNote] = useState<string | null>(null);
  const [includeBlockedOriginals, setIncludeBlockedOriginals] = useState(true);
  const [includeViewingCopies, setIncludeViewingCopies] = useState(false);
  const selectable = OUTPUT_FORMATS.filter((format) =>
    files.length === 0 ? true : files.some((file) => decisionsFor(file.inspection).some((d) => d.id === format.id && d.allowed)),
  );
  useEffect(() => {
    if (selectable.length && !selectable.some((format) => format.id === target)) setTarget(selectable[0]!.id);
  }, [selectable, target]);
  const [over, setOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  async function addFiles(list: FileList | File[]) {
    const next: LoadedFile[] = [];
    for (const file of Array.from(list)) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      next.push({
        id: `${file.name}-${file.size}-${crypto.randomUUID()}`,
        file,
        bytes,
        inspection: inspectBytes(bytes, file.name),
        open: true,
      });
    }
    setFiles((prev) => [...prev, ...next]);
    setOutcomes([]);
    setZipUrl(null);
    setZipNote(null);
  }

  async function run() {
    setBusy(true);
    setOutcomes([]);
    setZipUrl(null);
    setZipNote(null);
    try {
      const worker = new Worker(new URL("../workers/convert.worker.ts", import.meta.url), { type: "module" });
      const result = await new Promise<any>((resolve, reject) => {
        worker.onmessage = (event) => {
          if (event.data.ok) resolve(event.data.result);
          else reject(new Error(event.data.error));
        };
        worker.onerror = () => reject(new Error("変換ワーカーでエラーが発生しました"));
        worker.postMessage({
          id: 1,
          kind: "batch",
          target,
          options: {
            includeBlockedOriginals,
            includeViewingCopies: includeBlockedOriginals && includeViewingCopies,
          },
          files: files.map((f) => ({ name: f.file.name, buffer: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) })),
        });
      });
      worker.terminate();

      const next: ConvertOutcome[] = [];
      for (const item of result.converted) {
        const blob = new Blob([item.bytes], { type: OUTPUT_FORMATS.find((f) => f.id === target)?.mime });
        next.push({
          name: item.fileName,
          status: item.status,
          url: URL.createObjectURL(blob),
          downloadName: item.outputName,
        });
      }
      for (const item of result.skipped) {
        next.push({ name: item.fileName, status: item.status });
      }
      setOutcomes(next);
      const singleSuccess = result.converted.length === 1 && result.skipped.length === 0 && files.length === 1;
      if (result.zip) {
        const url = URL.createObjectURL(new Blob([result.zip], { type: "application/zip" }));
        setZipUrl(url);
        const notes: string[] = [];
        if (result.converted.some((item: { status: StatusReport }) => item.status.status === "pixels-only")) {
          notes.push("画素は無劣化のまま、出力形式へ埋め込めなかったメタデータは sidecars/ に生バイトで保存しています。");
        }
        if (result.skipped.length > 0 && includeBlockedOriginals) {
          notes.push("変換できないファイルは originals/ に無加工のまま入れ、理由は report.json と report.txt に書いています。");
        }
        if (result.viewingCopies?.length) {
          notes.push("閲覧用の _sdr8bit.png は viewing/ にあり、ビット深度やHDRが落ちた確認用です。原本の代わりではありません。");
        } else if (includeViewingCopies && result.skipped.length > 0) {
          notes.push("閲覧用コピーは作成していません。原本はそのまま残しています。");
        }
        setZipNote(notes.join(" "));
        if (!singleSuccess) {
          downloadBlob(result.zip, result.zipName ?? "lossless-converted.zip", "application/zip");
        }
      }
      if (singleSuccess) {
        const only = result.converted[0];
        downloadBlob(only.bytes, only.outputName, OUTPUT_FORMATS.find((f) => f.id === target)?.mime ?? "application/octet-stream");
      }
    } catch (error) {
      setOutcomes([{ name: "処理", status: { status: "blocked", label: "変換不可（停止）", detail: error instanceof Error ? error.message : "失敗しました", droppedMetadata: [], blockReason: error instanceof Error ? error.message : "失敗しました" } }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="無劣化画像変換">
      <div
        className={`drop ${over ? "over" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); void addFiles(e.dataTransfer.files); }}
      >
        <strong>静止画をドロップ</strong>
        <p>PNG / JPEG / WebP / GIF / BMP / TIFF など。判定は拡張子ではなく中身で行います。</p>
        <div className="row" style={{ justifyContent: "center", marginTop: 12 }}>
          <button className="btn" onClick={() => inputRef.current?.click()}>ファイルを選ぶ</button>
          <input ref={inputRef} type="file" multiple hidden onChange={(e) => e.target.files && void addFiles(e.target.files)} />
        </div>
      </div>

      <div className="toolbar">
        <div>
          <div className="meta">出力形式（無劣化のみ）</div>
          <div className="formats">
            {OUTPUT_FORMATS.map((format) => {
              const allowed = selectable.some((item) => item.id === format.id);
              return (
                <button
                  key={format.id}
                  className={`chip ${target === format.id ? "active" : ""}`}
                  disabled={!allowed}
                  title={allowed ? format.label : "読み込んだファイルでは、この形式へ無劣化変換できません"}
                  onClick={() => setTarget(format.id)}
                >
                  {format.label}
                </button>
              );
            })}
          </div>
        </div>
        <button className="btn primary" disabled={!files.length || busy} onClick={() => void run()}>
          {busy ? "変換中…" : files.length > 1 ? "無劣化形式へ変換してからZIPにする" : "無劣化で変換する"}
        </button>
      </div>

      <div className="options">
        <label className="check">
          <input
            type="checkbox"
            checked={includeBlockedOriginals}
            onChange={(e) => {
              setIncludeBlockedOriginals(e.target.checked);
              if (!e.target.checked) setIncludeViewingCopies(false);
            }}
          />
          変換できないファイルの原本を、無加工のまま ZIP に同梱する
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={includeViewingCopies}
            disabled={!includeBlockedOriginals}
            onChange={(e) => setIncludeViewingCopies(e.target.checked)}
          />
          変換不可ファイルに閲覧用の代替可逆画像（_sdr8bit 等）を原本と併せて同梱する
        </label>
        <p className="notice">
          閲覧用コピーは初期状態でオフです。オンにした場合でも、原本は置き換えません。閲覧用PNGはビット深度やHDRが落ちることがあり、無劣化変換の成果物ではありません。
        </p>
      </div>

      {files.map((file) => {
        const predicted = predictStatus(file.inspection, target);
        const decisions = decisionsFor(file.inspection);
        return (
          <article className="file" key={file.id}>
            <div className="file-head">
              <div>
                <h3>{file.file.name}</h3>
                <div className="meta">{file.inspection.formatLabel} · {(file.file.size / 1024).toFixed(1)} KB</div>
              </div>
              <StatusBadge status={predicted} />
            </div>
            <p className={`notice ${predicted.status === "blocked" ? "block" : ""}`}>{predicted.detail}</p>
            <div className="row">
              <button className="btn" onClick={() => setFiles((prev) => prev.map((f) => f.id === file.id ? { ...f, open: !f.open } : f))}>
                {file.open ? "検査結果を閉じる" : "検査結果を見る"}
              </button>
              <button className="btn" onClick={() => setFiles((prev) => prev.filter((f) => f.id !== file.id))}>取り除く</button>
            </div>
            {file.open && <InspectionDrawer info={file.inspection} />}
            <div className="notice">
              選べる出力: {decisions.filter((d) => d.allowed).map((d) => d.label).join("、") || "なし"}
              {decisions.some((d) => !d.allowed) && (
                <> ／ 除外: {decisions.filter((d) => !d.allowed).map((d) => `${d.label}（${d.reason}）`).join(" ")}</>
              )}
            </div>
          </article>
        );
      })}

      {outcomes.length > 0 && (
        <div className="file">
          <h3>変換結果</h3>
          {outcomes.map((item) => (
            <div key={item.name + item.status.label} className="notice">
              <StatusBadge status={item.status} /> {item.name} — {item.status.detail}
              {item.url && item.downloadName && (
                <> <a href={item.url} download={item.downloadName}>保存</a></>
              )}
            </div>
          ))}
          {zipUrl && (
            <p className="notice">
              <a href={zipUrl} download="lossless-converted.zip">ZIPを保存</a>
              {zipNote ? ` ${zipNote}` : " 無劣化の出力と、必要なサイドカーまたは原本をまとめています。"}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function ExtractPanel() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [fileName, setFileName] = useState("");
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [animation, setAnimation] = useState<AnimationInfo | null>(null);
  const [video, setVideo] = useState<VideoInspection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frameIndex, setFrameIndex] = useState(0);
  const [mode, setMode] = useState<"single" | "range" | "indices" | "all">("single");
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [step, setStep] = useState(1);
  const [picked, setPicked] = useState<number[]>([]);
  const [target, setTarget] = useState<OutputFormatId>("png");
  const [busy, setBusy] = useState(false);
  const [resultText, setResultText] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const frameCount = video?.frameCount ?? animation?.frameCount ?? 0;

  async function load(file: File) {
    setError(null);
    setResultText(null);
    setPreview(null);
    const data = new Uint8Array(await file.arrayBuffer());
    setBytes(data);
    setFileName(file.name);
    const info = inspectBytes(data, file.name);
    setInspection(info);
    setAnimation(null);
    setVideo(null);
    try {
      const worker = new Worker(new URL("../workers/extract.worker.ts", import.meta.url), { type: "module" });
      const payload = await new Promise<any>((resolve, reject) => {
        worker.onmessage = (event) => event.data.ok ? resolve(event.data) : reject(new Error(event.data.error));
        worker.onerror = () => reject(new Error("検査ワーカーでエラーが発生しました"));
        worker.postMessage({ id: 1, kind: "inspect", name: file.name, buffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
      });
      worker.terminate();
      setInspection(payload.inspection);
      if (payload.video) {
        setVideo(payload.video);
        setEnd(Math.max(0, payload.video.frameCount - 1));
        if (payload.video.blockReason) setError(payload.video.blockReason);
      }
      if (payload.animation) {
        setAnimation(payload.animation);
        setEnd(Math.max(0, payload.animation.frameCount - 1));
      }
      setFrameIndex(0);
      setPicked([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "検査に失敗しました");
    }
  }

  async function run() {
    if (!bytes) return;
    setBusy(true);
    setResultText(null);
    try {
      const worker = new Worker(new URL("../workers/extract.worker.ts", import.meta.url), { type: "module" });
      const result = await new Promise<any>((resolve, reject) => {
        worker.onmessage = (event) => event.data.ok ? resolve(event.data.result) : reject(new Error(event.data.error));
        worker.onerror = () => reject(new Error("切り出しワーカーでエラーが発生しました"));
        worker.postMessage({
          id: 2,
          kind: "extract",
          request: {
            buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            fileName,
            target,
            mode,
            frameIndex,
            start,
            end,
            step,
            indices: picked,
          },
        });
      });
      worker.terminate();
      if (result.status.status === "blocked") {
        setError(result.status.blockReason);
        setResultText(result.status.detail);
        return;
      }
      if (result.zip) {
        downloadBlob(result.zip, result.zipName ?? "frames.zip", "application/zip");
      } else if (result.frames[0]) {
        const mime = OUTPUT_FORMATS.find((f) => f.id === target)?.mime ?? "application/octet-stream";
        downloadBlob(result.frames[0].bytes, result.frames[0].name, mime);
        if (target === "png" || target === "webp-lossless" || target === "bmp") {
          setPreview(URL.createObjectURL(new Blob([result.frames[0].bytes], { type: mime })));
        }
      }
      setResultText(`${result.status.label}: ${result.status.detail} ${result.notes.join(" ")}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "切り出しに失敗しました");
    } finally {
      setBusy(false);
    }
  }

  const allowed = inspection
    ? extractOutputFormats({
        bitDepth: video?.bitDepth ?? inspection.bitDepth ?? 8,
        hdr: video?.hdr ?? inspection.hdr,
        hasAlpha: video?.hasAlpha ?? inspection.hasAlpha,
      })
    : OUTPUT_FORMATS;
  useEffect(() => {
    if (allowed.length && !allowed.some((format) => format.id === target)) setTarget(allowed[0]!.id);
  }, [allowed, target]);

  return (
    <section className="panel" aria-label="無劣化フレーム切り出し">
      <div
        className={`drop ${over ? "over" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); const file = e.dataTransfer.files[0]; if (file) void load(file); }}
      >
        <strong>動画またはアニメーションをドロップ</strong>
        <p>GIF / APNG / アニメーションWebP / MP4 / WebM / MOV など。1ファイルずつ扱います。</p>
        <div className="row" style={{ justifyContent: "center", marginTop: 12 }}>
          <button className="btn" onClick={() => inputRef.current?.click()}>ファイルを選ぶ</button>
          <input ref={inputRef} type="file" hidden onChange={(e) => e.target.files?.[0] && void load(e.target.files[0])} />
        </div>
      </div>

      {inspection && (
        <article className="file">
          <div className="file-head">
            <div>
              <h3>{fileName}</h3>
              <div className="meta">
                {inspection.formatLabel}
                {frameCount ? ` · ${frameCount}フレーム` : ""}
                {video?.frameRate ? ` · ${video.frameRate.toFixed(3)} fps` : ""}
                {video ? ` · ${video.bitDepth}ビット` : ""}
              </div>
            </div>
            {error ? <span className="badge blocked">変換不可（停止）</span> : <span className="badge complete">検査済み</span>}
          </div>
          <InspectionDrawer info={inspection} />
          {video && (
            <p className="notice">
              コーデック {video.codecParameter ?? video.codec ?? "不明"} ／
              色 {video.color.primaries ?? "不明"} / {video.color.transfer ?? "不明"} ／
              回転 {video.rotation}° ／
              {video.hdr ? "HDR" : "SDR"}
              {video.containerMetadata.length ? ` ／ 静止画へ残らない情報: ${video.containerMetadata.join("、")}` : ""}
            </p>
          )}
          {error && <p className="notice block">{error}</p>}
        </article>
      )}

      {frameCount > 0 && !error && (
        <>
          <div className="controls">
            <label className="field">切り出し方
              <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                <option value="single">1フレーム</option>
                <option value="range">範囲（開始・終了・間隔）</option>
                <option value="indices">番号を選ぶ</option>
                <option value="all">すべて</option>
              </select>
            </label>
            <label className="field">出力形式
              <select value={target} onChange={(e) => setTarget(e.target.value as OutputFormatId)}>
                {allowed.map((format) => <option key={format.id} value={format.id}>{format.label}</option>)}
              </select>
            </label>
            {mode === "single" && (
              <label className="field">フレーム番号（0始まり）
                <input type="number" min={0} max={Math.max(0, frameCount - 1)} value={frameIndex} onChange={(e) => setFrameIndex(Number(e.target.value))} />
              </label>
            )}
            {mode === "range" && (
              <>
                <label className="field">開始<input type="number" value={start} onChange={(e) => setStart(Number(e.target.value))} /></label>
                <label className="field">終了<input type="number" value={end} onChange={(e) => setEnd(Number(e.target.value))} /></label>
                <label className="field">間隔<input type="number" min={1} value={step} onChange={(e) => setStep(Number(e.target.value))} /></label>
              </>
            )}
          </div>

          {mode === "single" && (
            <div style={{ marginTop: 12 }}>
              <input
                type="range"
                min={0}
                max={Math.max(0, frameCount - 1)}
                value={frameIndex}
                onChange={(e) => setFrameIndex(Number(e.target.value))}
              />
              <div className="row">
                <button className="btn" onClick={() => setFrameIndex((v) => Math.max(0, v - 1))}>前のフレーム</button>
                <button className="btn" onClick={() => setFrameIndex((v) => Math.min(frameCount - 1, v + 1))}>次のフレーム</button>
                <span className="meta">
                  {frameIndex + 1} / {frameCount}
                  {video ? ` · ${video.timestamps[frameIndex]?.toFixed(3) ?? "?"} 秒` : ""}
                  {video?.keyframes[frameIndex] ? " · キーフレーム" : video ? " · 差分フレーム" : ""}
                  {animation ? ` · ${animation.delaysMs[frameIndex] ?? 0} ms` : ""}
                </span>
              </div>
            </div>
          )}

          {mode === "indices" && (
            <div className="frames">
              {Array.from({ length: frameCount }, (_, i) => (
                <label key={i}>
                  <input
                    type="checkbox"
                    checked={picked.includes(i)}
                    onChange={(e) => setPicked((prev) => e.target.checked ? [...prev, i] : prev.filter((n) => n !== i))}
                  /> {i}
                </label>
              ))}
            </div>
          )}

          <div className="toolbar">
            <p className="notice">1枚なら画像を、複数枚なら無劣化形式へ書き出してからZIPにします。縮小や非可逆出力はしません。</p>
            <button className="btn extract" disabled={busy} onClick={() => void run()}>{busy ? "切り出し中…" : "無劣化で切り出す"}</button>
          </div>
        </>
      )}

      {preview && <img className="preview" src={preview} alt="切り出したフレームの表示用プレビュー" />}
      {resultText && <p className="notice">{resultText}</p>}
      {inspection && !isVideoFormat(inspection.format) && !isAnimatedImage(inspection.format) && inspection.format !== "gif" && (
        <p className="notice">静止画の形式変換は「無劣化画像変換」タブを使ってください。</p>
      )}
    </section>
  );
}
