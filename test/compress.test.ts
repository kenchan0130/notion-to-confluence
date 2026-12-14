import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compressVideo, isVideoFile, videoKbpsFor } from "../src/media/compress.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("videoKbpsFor", () => {
  it("leaves room for audio and a margin under the limit", () => {
    // 1000 s into 100 MB: 0.9 * 100 MiB * 8 / 1000 / 1000 s ≈ 755 kbit/s, minus 96 for audio.
    expect(videoKbpsFor(1000, 100 * 1024 * 1024)).toBe(658);
  });

  it("gives up when the video would be too poor to watch", () => {
    expect(videoKbpsFor(10_000, 100 * 1024 * 1024)).toBeUndefined();
    expect(videoKbpsFor(0, 100 * 1024 * 1024)).toBeUndefined();
  });
});

describe("isVideoFile", () => {
  it("goes by the extension", () => {
    expect(isVideoFile("files/a.MP4")).toBe(true);
    expect(isVideoFile("files/a.mov")).toBe(true);
    expect(isVideoFile("files/a.pdf")).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg)("compressVideo (needs ffmpeg)", () => {
  it("makes a video fit under the limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-video-"));
    try {
      const input = join(dir, "in.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=1920x1080:rate=30", "-f", "lavfi", "-i", "sine=duration=3", "-vf", "noise=alls=60:allf=t", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "10", "-c:a", "aac", "-shortest", input]);
      const limit = 1024 * 1024;
      expect((await stat(input)).size).toBeGreaterThan(limit);
      const out = join(dir, "out", "video.mp4");
      expect(await compressVideo(input, out, limit)).toEqual({ ok: true });
      expect((await stat(out)).size).toBeLessThanOrEqual(limit);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
