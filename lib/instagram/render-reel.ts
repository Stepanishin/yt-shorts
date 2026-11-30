/**
 * Instagram Reel renderer (1080x1920, ~15s):
 * blurred photo background, cropped photo on top with slow zoom, red headline
 * box, 4-5 text beats shown one by one (3s each), "Brillo Latino" badge.
 * Bottom ~20% is kept free for Instagram's caption/UI overlay.
 */
import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { uploadVideoToSpaces } from "@/lib/storage/spaces-client";
import type { SubjectBox } from "./content";

const W = 1080;
const H = 1920;
const FPS = 30;
const PHOTO_TOP = 60;
const PHOTO_MAX_H = 820;
const BEAT_SECONDS = 3;
const START_DELAY = 0.2;
const BADGE_Y = 1380;
const FONT = "Arial, 'Liberation Sans', 'DejaVu Sans', sans-serif";

export interface RenderReelOptions {
  imageUrl: string;
  headline: string;
  beats: string[];
  subjectBox?: SubjectBox | null;
  audioUrl?: string;
  audioStart?: number;
  jobId: string;
  handle?: string; // e.g. "@brillolatino_oficial"
  brand?: string; // e.g. "BRILLO LATINO"
  upload?: boolean; // default true; false keeps the local file only
}

export interface RenderReelResult {
  videoUrl: string; // Spaces URL (or local path when upload=false)
  localPath: string;
  duration: number;
}

function ffmpegEnv(): NodeJS.ProcessEnv {
  // DigitalOcean apt buildpack keeps ffmpeg's shared libs outside default paths
  const bases = ["/layers/digitalocean_apt/apt", "/app/.apt"];
  const subs = ["usr/lib/x86_64-linux-gnu", "usr/lib", "lib/x86_64-linux-gnu", "lib",
    "usr/lib/x86_64-linux-gnu/pulseaudio", "usr/lib/x86_64-linux-gnu/blas", "usr/lib/x86_64-linux-gnu/lapack"];
  const extra = bases.flatMap((b) => subs.map((s) => `${b}/${s}`)).filter((p) => fsSync.existsSync(p));
  const ld = [...extra, ...(process.env.LD_LIBRARY_PATH || "").split(":")].filter(Boolean);
  return { ...process.env, LD_LIBRARY_PATH: [...new Set(ld)].join(":") };
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: ffmpegEnv() });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-1500)}`))
    );
  });
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Decides how to scale/crop the photo so every face stays in frame. */
export function computePhotoLayout(w: number, h: number, box: SubjectBox | null | undefined) {
  const b = box ?? { x0: 0.15, x1: 0.85, y0: 0.05, y1: 0.6 };
  // Box is the union of head boxes; pad for the slow zoom (~2.5% per side).
  const pad = 0.05;
  const need = Math.min(1, b.x1 - b.x0 + 2 * pad);
  const cxFrac = (b.x0 + b.x1) / 2;
  const cyFrac = (b.y0 + b.y1) / 2;

  let scaledW: number, scaledH: number, cropX = 0, cropY = 0, photoH: number;
  const wAtMaxH = (w * PHOTO_MAX_H) / h;

  if (wAtMaxH >= W) {
    // Landscape-ish: fill height when faces fit, otherwise shrink until they do
    scaledW = need * wAtMaxH <= W ? wAtMaxH : W / need;
    scaledH = (h * scaledW) / w;
    photoH = Math.min(PHOTO_MAX_H, scaledH);
    cropX = clamp(cxFrac * scaledW - W / 2, 0, scaledW - W);
  } else {
    // Portrait-ish: fill width, crop vertically around faces (bias to top)
    scaledW = W;
    scaledH = (h * W) / w;
    photoH = PHOTO_MAX_H;
    cropY = clamp(cyFrac * scaledH - PHOTO_MAX_H * 0.45, 0, scaledH - PHOTO_MAX_H);
  }
  return {
    scaledW: even(scaledW),
    scaledH: even(scaledH),
    cropX: even(cropX),
    cropY: even(cropY),
    photoH: even(photoH),
  };
}

type Ctx = import("canvas").CanvasRenderingContext2D;

function wrap(ctx: Ctx, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Largest font size (from max down to min) that fits text in maxLines. */
function fit(ctx: Ctx, text: string, maxWidth: number, maxLines: number, max: number, min: number) {
  for (let size = max; size >= min; size -= 2) {
    ctx.font = `bold ${size}px ${FONT}`;
    const lines = wrap(ctx, text, maxWidth);
    if (lines.length <= maxLines) return { size, lines };
  }
  ctx.font = `bold ${min}px ${FONT}`;
  return { size: min, lines: wrap(ctx, text, maxWidth).slice(0, maxLines) };
}

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function headlinePng(text: string, out: string): Promise<number> {
  const { createCanvas } = await import("canvas");
  const probe = createCanvas(10, 10).getContext("2d");
  const { size, lines } = fit(probe, text.toUpperCase(), 900, 2, 70, 44);
  const lineH = Math.round(size * 1.18);
  const boxH = lines.length * lineH + 56;
  const canvas = createCanvas(W, boxH);
  const ctx = canvas.getContext("2d");
  roundRect(ctx, 60, 0, 960, boxH, 22);
  ctx.fillStyle = "rgba(214,40,57,0.96)";
  ctx.fill();
  ctx.font = `bold ${size}px ${FONT}`;
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, W / 2, 28 + lineH * i + lineH / 2));
  await fs.writeFile(out, canvas.toBuffer("image/png"));
  return boxH;
}

async function beatPng(text: string, color: string, out: string) {
  const { createCanvas } = await import("canvas");
  const probe = createCanvas(10, 10).getContext("2d");
  const { size, lines } = fit(probe, text, 960, 3, 66, 44);
  const lineH = Math.round(size * 1.25);
  const canvas = createCanvas(W, lines.length * lineH + 20);
  const ctx = canvas.getContext("2d");
  ctx.font = `bold ${size}px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.round(size * 0.16);
  ctx.strokeStyle = "rgba(0,0,0,0.85)";
  ctx.fillStyle = color;
  lines.forEach((l, i) => {
    ctx.strokeText(l, W / 2, 10 + i * lineH);
    ctx.fillText(l, W / 2, 10 + i * lineH);
  });
  await fs.writeFile(out, canvas.toBuffer("image/png"));
}

async function badgePng(brand: string, handle: string, out: string) {
  const { createCanvas } = await import("canvas");
  const canvas = createCanvas(W, 120);
  const ctx = canvas.getContext("2d");
  roundRect(ctx, 270, 4, 540, 112, 18);
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(255,210,63,0.9)";
  ctx.stroke();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#FFD23F";
  ctx.font = `bold 44px ${FONT}`;
  ctx.fillText(brand, W / 2, 42);
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold 30px ${FONT}`;
  ctx.fillText(handle, W / 2, 88);
  await fs.writeFile(out, canvas.toBuffer("image/png"));
}

export async function renderInstagramReel(opts: RenderReelOptions): Promise<RenderReelResult> {
  const {
    imageUrl, headline, beats, subjectBox, audioUrl, audioStart = 0, jobId,
    handle = "@brillolatino_oficial", brand = "BRILLO LATINO", upload = true,
  } = opts;
  if (beats.length === 0) throw new Error("renderInstagramReel: no beats");

  const dir = path.join(process.env.NODE_ENV === "production" ? "/tmp" : process.cwd(), "tmp-ig", jobId);
  await fs.mkdir(dir, { recursive: true });
  const p = (name: string) => path.join(dir, name);

  try {
    // 1. Photo → PNG (normalizes webp/avif), read dimensions
    const res = await fetch(imageUrl, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Image download failed ${res.status}: ${imageUrl}`);
    await fs.writeFile(p("src"), Buffer.from(await res.arrayBuffer()));
    await run("ffmpeg", ["-v", "error", "-y", "-i", p("src"), "-frames:v", "1", p("photo.png")]);
    const [iw, ih] = (await run("ffprobe", ["-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height", "-of", "csv=p=0", p("photo.png")]))
      .trim().split(",").map(Number);
    const L = computePhotoLayout(iw, ih, subjectBox);

    // 2. Text overlays
    const headH = await headlinePng(headline, p("headline.png"));
    const headY = PHOTO_TOP + L.photoH - 90;
    const beatsY = headY + headH + 50;
    for (let i = 0; i < beats.length; i++) {
      await beatPng(beats[i], i === beats.length - 1 ? "#FFD23F" : "#ffffff", p(`beat${i}.png`));
    }
    await badgePng(brand, handle, p("badge.png"));

    // 3. Compose
    const duration = +(START_DELAY + beats.length * BEAT_SECONDS + 0.3).toFixed(2);
    const T = String(duration);
    const frames = Math.round(duration * FPS);
    const zoomStep = (0.05 / frames).toFixed(6);

    const args = ["-v", "error", "-y",
      "-loop", "1", "-framerate", String(FPS), "-t", T, "-i", p("photo.png"), // 0 bg
      "-loop", "1", "-framerate", String(FPS), "-t", T, "-i", p("photo.png"), // 1 fg
      "-loop", "1", "-framerate", String(FPS), "-t", T, "-i", p("headline.png"), // 2
      "-loop", "1", "-framerate", String(FPS), "-t", T, "-i", p("badge.png"), // 3
    ];
    beats.forEach((_, i) => args.push("-loop", "1", "-framerate", String(FPS), "-t", T, "-i", p(`beat${i}.png`)));
    const audioIdx = 4 + beats.length;
    if (audioUrl) {
      args.push("-ss", String(audioStart), "-t", T, "-i", audioUrl);
    } else {
      args.push("-f", "lavfi", "-t", T, "-i", "anullsrc=r=44100:cl=stereo");
    }

    const f: string[] = [];
    f.push(`[0]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},gblur=sigma=40,eq=brightness=-0.32:saturation=0.8,setsar=1[bg]`);
    f.push(`[1]scale=${L.scaledW * 2}:${L.scaledH * 2},crop=${W * 2}:${L.photoH * 2}:${L.cropX * 2}:${L.cropY * 2},` +
      `zoompan=z='1+${zoomStep}*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${L.photoH}:fps=${FPS},setsar=1[fg]`);
    f.push(`color=black:s=${W}x320,format=rgba,geq=r=0:g=0:b=0:a='255*pow(Y/H\\,1.4)'[grad]`);
    f.push(`[bg][fg]overlay=0:${PHOTO_TOP}[v0]`);
    f.push(`[v0][grad]overlay=0:${PHOTO_TOP + L.photoH - 320}:shortest=1[v1]`);
    f.push(`[v1][2]overlay=0:${headY}[v2]`);
    f.push(`[v2][3]overlay=0:${BADGE_Y}[v3]`);
    let last = "v3";
    beats.forEach((_, i) => {
      const s = +(START_DELAY + i * BEAT_SECONDS).toFixed(2);
      const e = +(s + BEAT_SECONDS).toFixed(2);
      f.push(`[${4 + i}]format=rgba,fade=t=in:st=${s}:d=0.3:alpha=1,fade=t=out:st=${(e - 0.25).toFixed(2)}:d=0.25:alpha=1[b${i}]`);
      f.push(`[${last}][b${i}]overlay=0:${beatsY}:enable='between(t,${s},${e})'[v${4 + i}]`);
      last = `v${4 + i}`;
    });
    f.push(`[${last}]format=yuv420p[v]`);
    f.push(`[${audioIdx}]afade=t=in:d=0.5,afade=t=out:st=${(duration - 1).toFixed(2)}:d=1[a]`);

    const outPath = p(`reel_${jobId}.mp4`);
    args.push("-filter_complex", f.join(";"), "-map", "[v]", "-map", "[a]", "-t", T,
      "-r", String(FPS), "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-movflags", "+faststart", outPath);
    await run("ffmpeg", args);

    let videoUrl = outPath;
    if (upload) {
      videoUrl = await uploadVideoToSpaces({ filePath: outPath, fileName: `instagram/reel_${jobId}.mp4` });
    }
    return { videoUrl, localPath: outPath, duration };
  } finally {
    if (upload) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
