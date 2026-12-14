import { execFile } from "node:child_process";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** File extensions taken for videos that ffmpeg can make smaller. */
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"]);

export function isVideoFile(path: string): boolean {
  return VIDEO_EXTENSIONS.has(extname(path).toLowerCase());
}

/** Audio bitrate of a compressed video, in kbit/s. */
const AUDIO_KBPS = 96;
/** Below this a video is no longer worth watching: give up instead. */
const MIN_VIDEO_KBPS = 150;
/** Share of the limit to aim at: the encoder's average bitrate overshoots a little. */
const TARGET_SHARE = 0.9;

/**
 * The video bitrate (kbit/s) that brings a video of `durationSec` under `maxBytes`, with
 * AUDIO_KBPS of audio; undefined when that would leave less than MIN_VIDEO_KBPS.
 */
export function videoKbpsFor(durationSec: number, maxBytes: number): number | undefined {
  if (!(durationSec > 0)) return undefined;
  const totalKbps = (maxBytes * TARGET_SHARE * 8) / 1000 / durationSec;
  const video = Math.floor(totalKbps - AUDIO_KBPS);
  return video >= MIN_VIDEO_KBPS ? video : undefined;
}

export interface CompressResult {
  ok: boolean;
  /** Why it did not work, for the report. */
  reason?: string;
}

/** Longest an encode may take; a stuck ffmpeg must not hold a page write for ever. */
const ENCODE_TIMEOUT_MS = 2 * 60 * 60_000;

/**
 * Re-encodes a video to H.264 (8-bit 4:2:0, High profile, which every browser plays) and AAC
 * in MP4, at most 1280 pixels wide, under `maxBytes`, written to `output` atomically. Needs
 * `ffmpeg` and `ffprobe` on PATH. The average bitrate can overshoot: a result still too large
 * is encoded once more at a bitrate lowered in proportion. Never throws.
 */
export async function compressVideo(input: string, output: string, maxBytes: number): Promise<CompressResult> {
  let duration: number;
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", input], { timeout: 60_000 });
    duration = Number(stdout.trim());
  } catch (e) {
    const missing = (e as { code?: unknown }).code === "ENOENT";
    return { ok: false, reason: missing ? "ffmpeg is not installed (ffprobe not found on PATH)" : `ffprobe could not read it (${firstLine(e)})` };
  }
  let kbps = videoKbpsFor(duration, maxBytes);
  if (!kbps) return { ok: false, reason: `too long (${Math.round(duration)} s) to fit at a watchable bitrate` };
  const part = `${output}.part.mp4`;
  try {
    await mkdir(dirname(output), { recursive: true });
    for (let attempt = 1; ; attempt++) {
      await run(
        "ffmpeg",
        [
          ...["-y", "-v", "error", "-i", input],
          ...["-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p", "-profile:v", "high"],
          ...["-b:v", `${kbps}k`, "-maxrate", `${Math.round(kbps * 1.5)}k`, "-bufsize", `${kbps * 2}k`],
          ...["-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`, "-movflags", "+faststart", part],
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: ENCODE_TIMEOUT_MS },
      );
      const { size } = await stat(part);
      if (size <= maxBytes) break;
      const lower = Math.floor(kbps * (maxBytes / size) * TARGET_SHARE);
      if (attempt >= 2 || lower < MIN_VIDEO_KBPS) {
        await rm(part, { force: true });
        return { ok: false, reason: `still ${Math.round(size / 1024 / 1024)} MB after compressing` };
      }
      kbps = lower;
    }
    await rename(part, output);
    return { ok: true };
  } catch (e) {
    await rm(part, { force: true }).catch(() => undefined);
    const missing = (e as { code?: unknown }).code === "ENOENT" && (e as { path?: unknown }).path === "ffmpeg";
    return { ok: false, reason: missing ? "ffmpeg is not installed (not found on PATH)" : `ffmpeg failed (${firstLine(e)})` };
  }
}

function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0]!;
}
