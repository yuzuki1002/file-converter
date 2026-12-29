import { expect, test } from "@playwright/test";
import { encodePng } from "../src/codecs/png";
import { unzipSync } from "fflate";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

function solidPng(): Buffer {
  const data = new Uint8Array(4 * 3 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 20;
    data[i + 1] = 40;
    data[i + 2] = 60;
    data[i + 3] = i % 8 === 0 ? 255 : 80;
  }
  return Buffer.from(encodePng({ width: 4, height: 3, bitDepth: 8, channels: 4, data }));
}

test("both tabs load and convert plus extract without console errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "無劣化スタジオ" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /無劣化画像変換/ })).toBeVisible();
  await expect(page.getByRole("tab", { name: /無劣化フレーム切り出し/ })).toBeVisible();

  const dir = mkdtempSync(join(tmpdir(), "e2e-"));
  const pngPath = join(dir, "sample.png");
  writeFileSync(pngPath, solidPng());
  await page.locator('input[type="file"]').first().setInputFiles(pngPath);
  await expect(page.getByText("実際の形式")).toBeVisible();
  await expect(page.getByText("完全保持")).toBeVisible();
  await expect(page.getByLabel("変換不可ファイルに閲覧用の代替可逆画像（_sdr8bit 等）を原本と併せて同梱する")).not.toBeChecked();

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "無劣化で変換する" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.png$/);

  await page.getByRole("tab", { name: /無劣化フレーム切り出し/ }).click();
  const gifPath = join(dir, "anim.gif");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=size=16x16:rate=3", "-frames:v", "3", gifPath], { stdio: "pipe" });
  await page.locator('input[type="file"]').first().setInputFiles(gifPath);
  await expect(page.getByText(/3フレーム/)).toBeVisible({ timeout: 15000 });
  await expect(page.locator("select").nth(1)).toContainText("PNG");
  await page.getByRole("button", { name: "次のフレーム" }).click();
  const frameDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "無劣化で切り出す" }).click();
  const frame = await frameDownload;
  expect(frame.suggestedFilename()).toMatch(/frame-0001\.png$/);

  const mp4Path = join(dir, "clip.mp4");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=size=32x24:rate=5", "-frames:v", "5", "-pix_fmt", "yuv420p", mp4Path], { stdio: "pipe" });
  await page.locator('input[type="file"]').first().setInputFiles(mp4Path);
  await expect(page.getByText(/clip\.mp4/)).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("MP4 · 5フレーム · 5.000 fps · 8ビット")).toBeVisible({ timeout: 20000 });
  const videoDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "無劣化で切り出す" }).click();
  const videoFrame = await videoDownload;
  expect(videoFrame.suggestedFilename()).toMatch(/\.png$/);

  expect(errors, errors.join("\n")).toEqual([]);
});

test("sidecar zip and blocked original packaging stay lossless in the browser", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  const dir = mkdtempSync(join(tmpdir(), "e2e-pack-"));
  const exif = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const meta = encodePng({
    width: 2,
    height: 2,
    bitDepth: 8,
    channels: 3,
    data: new Uint8Array(2 * 2 * 3).fill(40),
    exif,
    xmp: "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"></x:xmpmeta>",
  });
  const metaPath = join(dir, "meta.png");
  writeFileSync(metaPath, meta);

  await page.goto("/");
  await page.locator('input[type="file"]').first().setInputFiles(metaPath);
  await expect(page.getByText("実際の形式")).toBeVisible();
  await page.getByRole("button", { name: "TIFF（無圧縮）" }).click();
  await expect(page.getByText("ピクセル無劣化（メタデータ一部/全部なし）")).toBeVisible();
  const imageDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "無劣化で変換する" }).click();
  expect((await imageDownload).suggestedFilename()).toMatch(/\.tif$/);
  await expect(page.getByRole("link", { name: "ZIPを保存" })).toBeVisible();
  const zipDownload = page.waitForEvent("download");
  await page.getByRole("link", { name: "ZIPを保存" }).click();
  const zipPath = join(dir, "meta.zip");
  await (await zipDownload).saveAs(zipPath);
  const packed = unzipSync(new Uint8Array(readFileSync(zipPath)));
  expect(packed["meta.tif"]).toBeTruthy();
  expect(Array.from(packed["sidecars/meta.exif"] ?? [])).toEqual(Array.from(exif));
  expect(new TextDecoder().decode(packed["sidecars/meta.xmp"])).toContain("xmpmeta");
  expect(packed["sidecars/meta.json"]).toBeTruthy();

  await page.getByRole("button", { name: "取り除く" }).click();
  const deep = new Uint16Array(2 * 2 * 3).fill(40000);
  const deepPath = join(dir, "deep.png");
  writeFileSync(deepPath, encodePng({ width: 2, height: 2, bitDepth: 16, channels: 3, data: deep }));
  const okPath = join(dir, "ok.png");
  writeFileSync(okPath, solidPng());
  await page.locator('input[type="file"]').first().setInputFiles([okPath, deepPath]);
  await page.getByRole("button", { name: "WebP ロスレス" }).click();
  await expect(page.getByText("変換不可（停止）")).toBeVisible();
  await expect(page.getByLabel("変換不可ファイルに閲覧用の代替可逆画像（_sdr8bit 等）を原本と併せて同梱する")).not.toBeChecked();
  const batchDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "無劣化形式へ変換してからZIPにする" }).click();
  const batchPath = join(dir, "batch.zip");
  await (await batchDownload).saveAs(batchPath);
  const batch = unzipSync(new Uint8Array(readFileSync(batchPath)));
  expect(batch["ok.webp"]).toBeTruthy();
  expect(Array.from(batch["originals/deep.png"] ?? [])).toEqual(Array.from(readFileSync(deepPath)));
  expect(batch["viewing/deep_sdr8bit.png"]).toBeUndefined();
  expect(new TextDecoder().decode(batch["report.txt"])).toContain("deep.png");

  await page.getByLabel("変換不可ファイルに閲覧用の代替可逆画像（_sdr8bit 等）を原本と併せて同梱する").check();
  const viewingDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "無劣化形式へ変換してからZIPにする" }).click();
  const viewingPath = join(dir, "viewing.zip");
  await (await viewingDownload).saveAs(viewingPath);
  const viewingZip = unzipSync(new Uint8Array(readFileSync(viewingPath)));
  expect(Array.from(viewingZip["originals/deep.png"] ?? [])).toEqual(Array.from(readFileSync(deepPath)));
  expect(viewingZip["viewing/deep_sdr8bit.png"]?.[0]).toBe(137);
  expect(viewingZip["deep.webp"]).toBeUndefined();

  expect(errors, errors.join("\n")).toEqual([]);
});
