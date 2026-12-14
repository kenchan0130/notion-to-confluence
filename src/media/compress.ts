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

/**
 * Re-encodes a video to H.264/AAC MP4 under `maxBytes` (at most 1280 pixels wide), written to
 * `output` atomically. Needs `ffmpeg` and `ffprobe` on PATH. A result that is still too large
 * is removed.
 */
export async function compressVideo(input: string, output: string, maxBytes: number): Promise<CompressResult> {
  let duration: number;
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", input]);
    duration = Number(stdout.trim());
  } catch (e) {
    const missing = (e as { code?: unknown }).code === "ENOENT";
    return { ok: false, reason: missing ? "ffmpeg is not installed (ffprobe not found on PATH)" : `ffprobe could not read it (${(e as Error).message})` };
  }
  const kbps = videoKbpsFor(duration, maxBytes);
  if (!kbps) return { ok: false, reason: `too long (${Math.round(duration)} s) to fit at a watchable bitrate` };
  await mkdir(dirname(output), { recursive: true });
  const part = `${output}.part.mp4`;
  try {
    await run(
      "ffmpeg",
      [
        ...["-y", "-v", "error", "-i", input],
        ...["-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "medium"],
        ...["-b:v", `${kbps}k`, "-maxrate", `${Math.round(kbps * 1.5)}k`, "-bufsize", `${kbps * 2}k`],
        ...["-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`, "-movflags", "+faststart", part],
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (e) {
    await rm(part, { force: true });
    const missing = (e as { code?: unknown }).code === "ENOENT";
    return { ok: false, reason: missing ? "ffmpeg is not installed (not found on PATH)" : `ffmpeg failed (${(e as Error).message.split("\n")[0]})` };
  }
  const { size } = await stat(part);
  if (size > maxBytes) {
    await rm(part, { force: true });
    return { ok: false, reason: `still ${Math.round(size / 1024 / 1024)} MB after compressing` };
  }
  await rename(part, output);
  return { ok: true };
}
