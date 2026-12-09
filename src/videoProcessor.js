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

function isAlreadyWhatsappOptimal(probe) {
  const isMp4 = probe.container.includes("mp4");
  const isH264Safe =
    probe.videoCodec === "h264" &&
    !probe.hasBFrames &&
    (probe.videoProfile.toLowerCase().includes("main") ||
      probe.videoProfile.toLowerCase().includes("baseline")) &&
    probe.pixFmt === "yuv420p";
  const isAudioSafe = !probe.hasAudio || probe.audioCodec === "aac";
  return isMp4 && isH264Safe && isAudioSafe;
}

function buildEncodeArgs(inputPath, outputPath, probe, crf, preset = "medium") {
  const gop = Math.max(15, Math.round(probe.fps || 30));
  const args = [
    "-y",
    "-i",
    inputPath,
    "-c:v",
    "libx264",
    "-profile:v",
    "main",
    "-bf",
    "0",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(gop),
    "-keyint_min",
    String(gop),
    "-sc_threshold",
    "0",
    "-preset",
    preset,
    "-crf",
    String(crf),
  ];

  if (probe.hasAudio) {
    args.push("-c:a", "aac", "-b:a", "128k", "-ac", "2");
  } else {
    args.push("-an");
  }

  args.push("-movflags", "+faststart", outputPath);
  return args;
}

async function splitVideoIntoParts(sourceMp4, workDir, segmentSeconds, ffmpegTimeoutMs) {
  const splitDir = path.join(workDir, `split-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  await fs.mkdir(splitDir, { recursive: true });
  const pattern = path.join(splitDir, "part_%03d.mp4");

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i",
      sourceMp4,
      "-c",
      "copy",
      "-map",
      "0",
      "-f",
      "segment",
      "-segment_time",
      String(segmentSeconds),
      "-reset_timestamps",
      "1",
      "-segment_format_options",
      "movflags=+faststart",
      pattern,
    ],
    { timeout: ffmpegTimeoutMs, maxBuffer: 10 * 1024 * 1024 }
  );

  const files = (await fs.readdir(splitDir)).filter((f) => f.endsWith(".mp4")).sort();
  const parts = [];
  for (const file of files) {
    const fullPath = path.join(splitDir, file);
    const probe = await probeVideo(fullPath);
    parts.push({ outputPath: fullPath, output: probe });
  }
  return parts;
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

  const masterPath = path.join(workDir, "optimized.mp4");

  // 1. Produce a single high-quality WhatsApp-compatible master MP4 first
  let strategy = "crf-20";
  if (isAlreadyWhatsappOptimal(source) && source.sizeBytes <= targetMaxBytes) {
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", inputPath, "-c", "copy", "-movflags", "+faststart", masterPath],
      { timeout: ffmpegTimeoutMs }
    );
    strategy = "fast-path-remux";
  } else {
    const args = buildEncodeArgs(inputPath, masterPath, source, 20, options.preset || "medium");
    await execFileAsync("ffmpeg", args, { timeout: ffmpegTimeoutMs, maxBuffer: 10 * 1024 * 1024 });
  }

  let masterProbe = await probeVideo(masterPath);

  // 2. If already under targetMaxBytes, return as a single video
  if (masterProbe.sizeBytes <= targetMaxBytes) {
    return {
      outputPath: masterPath,
      output: masterProbe,
      outputs: [{ outputPath: masterPath, output: masterProbe }],
      source,
      strategy,
      partCount: 1,
    };
  }

  // 3. If slightly over (within 15%), try one clean CRF 23 pass before splitting
  if (masterProbe.sizeBytes <= targetMaxBytes * 1.15) {
    const args23 = buildEncodeArgs(inputPath, masterPath, source, 23, options.preset || "medium");
    await execFileAsync("ffmpeg", args23, { timeout: ffmpegTimeoutMs, maxBuffer: 10 * 1024 * 1024 });
    masterProbe = await probeVideo(masterPath);
    if (masterProbe.sizeBytes <= targetMaxBytes) {
      return {
        outputPath: masterPath,
        output: masterProbe,
        outputs: [{ outputPath: masterPath, output: masterProbe }],
        source,
        strategy: "crf-23",
        partCount: 1,
      };
    }
  }

  // 4. Auto-split into HD parts so every segment fits safely under targetMaxBytes
  const safetyBudget = targetMaxBytes * 0.85;
  let estimatedParts = Math.max(2, Math.ceil(masterProbe.sizeBytes / safetyBudget));
  for (let retry = 0; retry < 3; retry++) {
    const segmentSeconds = Math.max(1, Math.floor(masterProbe.durationSeconds / estimatedParts));
    const parts = await splitVideoIntoParts(masterPath, workDir, segmentSeconds, ffmpegTimeoutMs);
    const allFit = parts.length > 0 && parts.every((p) => p.output.sizeBytes <= targetMaxBytes);
    if (allFit) {
      return {
        outputPath: parts[0].outputPath,
        output: parts[0].output,
        outputs: parts,
        source,
        strategy: `${strategy}-split-${parts.length}`,
        partCount: parts.length,
      };
    }
    estimatedParts += Math.max(1, Math.ceil(estimatedParts * 0.5));
  }

  throw new VideoProcessingError(
    `Could not split video into parts under ${targetMaxBytes} bytes`,
    "This video could not be split into small enough parts for WhatsApp. Try sending a shorter clip."
  );
}
