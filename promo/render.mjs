// 逐帧渲染：node render.mjs --lang zh --fmt h [--fps 60] [--workers 4] [--snap 1,5.9,12]
// --snap 只导出指定时间点的静帧到 out/snap/，用于检查画面。
import { chromium } from "playwright-core";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const arg = (k, d) => {
  const i = process.argv.indexOf("--" + k);
  return i > 0 ? process.argv[i + 1] : d;
};
const lang = arg("lang", "zh"), fmt = arg("fmt", "h");
const fps = Number(arg("fps", 60)), workers = Number(arg("workers", 4));
const total = Math.round(54 * fps);
if (!["zh", "en"].includes(lang) || !["h", "v"].includes(fmt))
  throw new Error("请选择 --lang zh/en 和 --fmt h/v。");
if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(workers) || workers < 1)
  throw new Error("帧率必须能生成至少一帧，并行数必须为正整数。");
const root = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(root, "out");
mkdirSync(path.join(out, "snap"), { recursive: true });
const [W, H] = fmt === "v" ? [1080, 1920] : [1920, 1080];
const url = new URL(process.env.ZMATRIX_VIDEO_URL ?? pathToFileURL(path.join(root, "video", "index.html")));
url.searchParams.set("lang", lang);
url.searchParams.set("fmt", fmt);

const browser = await chromium.launch({ channel: "chrome", executablePath: process.env.ZMATRIX_CHROME_PATH, headless: true, args: ["--disable-checker-imaging", "--force-color-profile=srgb", "--allow-file-access-from-files"] });
const open = async (a = 0, b = 54) => {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("PAGEERR", e.message));
  await page.goto(url + `&a=${a}&b=${b}`);
  await page.evaluate(() => window.ready);
  // 预热：每张截图都至少显示一次，保证解码完成
  for (const t of (x => x.filter((t) => t > a - 0.5 && t < b + 0.5))([11, 13.5, 14.5, 16.5, 17.5, 19.2, 19.7, 20.2, 21, 25.2, 25.7, 26.2, 26.7, 27.2, 27.7, 28.5, 33, 35, 37.5, 39, 40.5, 43, 45])) {
    await page.evaluate((t) => window.renderAt(t), t);
    await page.screenshot({ type: "jpeg", quality: 30 }).catch(() => {});
  }
  return page;
};

// 截图偶发失败（Unable to capture screenshot）时重试
const grab = async (page, opts) => {
  for (let i = 0; ; i++) {
    try {
      return await page.screenshot(opts);
    } catch (e) {
      if (i >= 6) throw e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
};

const snap = arg("snap");
if (snap) {
  const page = await open();
  for (const t of snap.split(",").map(Number)) {
    await page.evaluate((t) => window.renderAt(t), t);
    await page.screenshot({ path: path.join(out, "snap", `${lang}_${fmt}_${t.toFixed(2).padStart(5, "0")}.png`) });
  }
  await browser.close();
  process.exit(0);
}

const lanes = Math.min(total, workers);
const temporary = mkdtempSync(path.join(out, "seg_"));
const t0 = Date.now();
const renderSegment = async (_, w) => {
  const a = Math.floor(total * w / lanes), b = Math.floor(total * (w + 1) / lanes);
  const name = `segment-${w}.mp4`;
  const seg = path.join(temporary, name);
  const page = await open(a / fps, b / fps);
  const ff = spawn("ffmpeg", ["-v", "error", "-y", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-", "-c:v", "libx264", "-preset", "slow", "-crf", "15", "-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-vf", "scale=in_range=full:out_range=tv:out_color_matrix=bt709", seg], { stdio: ["pipe", "inherit", "inherit"] });
  async function* frames() {
    for (let f = a; f < b; f++) {
      await page.evaluate((t) => window.renderAt(t), f / fps);
      yield await grab(page, { type: "jpeg", quality: 97 });
      if (w === 0 && (f - a) % 120 === 0) console.log(`${lang}/${fmt} ${Math.round(((f - a) / (b - a)) * 100)}%  ${Math.round((Date.now() - t0) / 1000)}s`);
    }
  }
  try {
    const [[code, signal]] = await Promise.all([once(ff, "close"), pipeline(frames(), ff.stdin)]);
    if (code !== 0) throw new Error(`ffmpeg 分段 ${w} 失败（${signal ?? code}）。`);
    return name;
  } finally {
    if (ff.exitCode === null && ff.signalCode === null) ff.kill();
    await page.context().close();
  }
};
try {
  const results = await Promise.allSettled(Array.from({ length: lanes }, renderSegment));
  const segs = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  const list = path.join(temporary, "list.txt");
  writeFileSync(list, segs.map((s) => `file '${s}'`).join("\n"));
  const name = `zMatrix-promo-${lang}-${fmt === "v" ? "vertical-1080x1920" : "landscape-1920x1080"}.mp4`;
  const audio = path.join(root, "audio", "soundtrack.wav");
  const args = ["-v", "error", "-y", "-f", "concat", "-i", list];
  if (existsSync(audio)) args.push("-i", audio, "-c:a", "aac", "-b:a", "256k", "-shortest");
  args.push("-c:v", "copy", "-movflags", "+faststart", path.join(temporary, name));
  execFileSync("ffmpeg", args, { stdio: "inherit" });
  renameSync(path.join(temporary, name), path.join(out, name));
  console.log("done", name, `${Math.round((Date.now() - t0) / 1000)}s`);
} finally {
  await browser.close();
  rmSync(temporary, { recursive: true, force: true });
}
