import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class VideoProcessingError extends Error {
  constructor(message, userMessage) {
    super(message);
    this.name = "VideoProcessingError";
    this.userMessage = userMessage;
  }
}

function parseFps(rateStr) {
  if (!rateStr || typeof rateStr !== "string") return 0;
  const [num, den] = rateStr.split("/").map(Number);
  if (!num || !den) return 0;
  return Number((num / den).toFixed(3));
}

export async function probeVideo(filePath, timeoutMs = 30_000) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { timeout: timeoutMs, maxBuffer: 5 * 1024 * 1024 }
    ));
  } catch (err) {
    throw new VideoProcessingError(
      `ffprobe failed: ${err.message}`,
      "I could not read that video file. Please check that it is a valid, uncorrupted video and try again."
    );
  }

  const parsed = JSON.parse(stdout || "{}");
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  if (!videoStream) {
    throw new VideoProcessingError(
      "No video stream found",
      "That file does not contain a valid video stream."
    );
  }

  const audioStream = streams.find((s) => s.codec_type === "audio") || null;
  const stat = await fs.stat(filePath);
  const duration = Number(parsed.format?.duration || videoStream.duration || 0);
  const fps = parseFps(videoStream.avg_frame_rate) || parseFps(videoStream.r_frame_rate) || 30;

  return {
    container: String(parsed.format?.format_name || ""),
    sizeBytes: stat.size,
    durationSeconds: duration,
    videoCodec: String(videoStream.codec_name || ""),
    videoProfile: String(videoStream.profile || ""),
    hasBFrames: Number(videoStream.has_b_frames || 0) > 0,
    pixFmt: String(videoStream.pix_fmt || ""),
    width: Number(videoStream.width || 0),
    height: Number(videoStream.height || 0),
    fps,
    hasAudio: Boolean(audioStream),
    audioCodec: audioStream ? String(audioStream.codec_name || "") : null,
  };
}

function isAlreadyWhatsappOptimal(probe, targetMaxBytes) {
  const isMp4 = probe.container.includes("mp4");
  const isH264Safe =
    probe.videoCodec === "h264" &&
    !probe.hasBFrames &&
    (probe.videoProfile.toLowerCase().includes("main") ||
      probe.videoProfile.toLowerCase().includes("baseline")) &&
    probe.pixFmt === "yuv420p";
  const isAudioSafe = !probe.hasAudio || probe.audioCodec === "aac";
  return isMp4 && isH264Safe && isAudioSafe && probe.sizeBytes <= targetMaxBytes;
}

function buildEncodeArgs(inputPath, outputPath, probe, attempt) {
  const args = ["-y", "-i", inputPath];

  // Video codec: H.264 Main without B-frames for Android + iOS WhatsApp compatibility
  args.push(
    "-c:v",
    "libx264",
    "-profile:v",
    "main",
    "-bf",
    "0",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    attempt.preset,
    "-crf",
    String(attempt.crf)
  );

  // Optional downscale only as a later fallback; never upscale
  if (attempt.maxEdge) {
    const maxDim = Math.max(probe.width, probe.height);
    if (maxDim > attempt.maxEdge) {
      args.push(
        "-vf",
        `scale='if(gte(iw,ih),min(${attempt.maxEdge},iw),-2)':'if(gte(iw,ih),-2,min(${attempt.maxEdge},ih))'`
      );
    }
  }

  if (attempt.maxFps && probe.fps > attempt.maxFps) {
    args.push("-r", String(attempt.maxFps));
  }

  if (probe.hasAudio) {
    args.push("-c:a", "aac", "-b:a", attempt.audioBitrate, "-ac", "2");
  } else {
    args.push("-an");
  }

  args.push("-movflags", "+faststart", outputPath);
  return args;
}

export async function optimizeVideo(inputPath, workDir, options = {}) {
  const targetMaxBytes = options.targetMaxBytes || 15 * 1024 * 1024;
  const maxDurationSeconds = options.maxDurationSeconds || 300;
  const ffmpegTimeoutMs = options.ffmpegTimeoutMs || 240_000;

  const source = await probeVideo(inputPath);
  if (source.durationSeconds > maxDurationSeconds) {
    throw new VideoProcessingError(
      `Duration ${source.durationSeconds}s exceeds ${maxDurationSeconds}s`,
      `This video is too long (${Math.round(source.durationSeconds)}s). The current limit is ${maxDurationSeconds}s.`
    );
  }

  const outputPath = path.join(workDir, "optimized.mp4");

  if (isAlreadyWhatsappOptimal(source, targetMaxBytes)) {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", inputPath, "-c", "copy", "-movflags", "+faststart", outputPath],
      { timeout: ffmpegTimeoutMs }
    );
    const validated = await probeVideo(outputPath);
    if (validated.sizeBytes <= targetMaxBytes) {
      return { outputPath, source, output: validated, strategy: "fast-path-remux", attempt: 0 };
    }
  }

  const ladder = [
    { crf: 20, preset: options.preset || "medium", audioBitrate: "128k", maxEdge: null, maxFps: null },
    { crf: 24, preset: options.preset || "medium", audioBitrate: "128k", maxEdge: null, maxFps: null },
    { crf: 28, preset: "fast", audioBitrate: "96k", maxEdge: 1280, maxFps: 30 },
    { crf: 31, preset: "fast", audioBitrate: "64k", maxEdge: 720, maxFps: 24 },
  ];

  let lastProbe = null;
  for (let i = 0; i < ladder.length; i++) {
    const attempt = ladder[i];
    const args = buildEncodeArgs(inputPath, outputPath, source, attempt);
    await execFileAsync("ffmpeg", args, { timeout: ffmpegTimeoutMs, maxBuffer: 10 * 1024 * 1024 });
    lastProbe = await probeVideo(outputPath);
    if (lastProbe.sizeBytes > 0 && lastProbe.sizeBytes <= targetMaxBytes) {
      return {
        outputPath,
        source,
        output: lastProbe,
        strategy: `crf-${attempt.crf}`,
        attempt: i + 1,
      };
    }
  }

  throw new VideoProcessingError(
    `Output size ${lastProbe?.sizeBytes} exceeds target ${targetMaxBytes}`,
    "This video cannot be compressed under WhatsApp's 16 MB limit without severe quality loss. Try trimming it into a shorter clip first."
  );
}
