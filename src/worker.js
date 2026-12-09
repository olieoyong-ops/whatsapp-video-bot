import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { logger } from "./logger.js";
import { optimizeVideo, VideoProcessingError } from "./videoProcessor.js";

export function createVideoJobHandler({ config, metaClient }) {
  return async function handleVideoJob(job) {
    const startMs = Date.now();
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `wa-opt-${job.jobId}-`));
    const inputPath = path.join(workDir, "source.bin");

    logger.info("Starting video job", {
      jobId: job.jobId,
      messageId: job.messageId,
      sender: job.sender.phoneNumber || job.sender.bsuid,
    });

    try {
      await metaClient
        .sendTextMessage(job.sender, "Video received, optimizing for WhatsApp Status now...")
        .catch((err) => logger.warn("Ack message failed", { jobId: job.jobId, error: err.message }));

      const meta = await metaClient.getMediaMetadata(job.mediaId);
      const downloadUrl = meta.url || job.fallbackUrl;
      if (!downloadUrl) {
        throw new Error("No media download URL returned by Meta");
      }

      const inputBytes = await metaClient.downloadMedia(downloadUrl, inputPath, config.maxInputBytes);

      const result = await optimizeVideo(inputPath, workDir, {
        targetMaxBytes: config.targetMaxBytes,
        maxDurationSeconds: config.maxDurationSeconds,
        ffmpegTimeoutMs: config.ffmpegTimeoutMs,
      });

      const uploadedMediaId = await metaClient.uploadMedia(result.outputPath, "video/mp4");
      const summaryCaption = job.caption ? job.caption : undefined;
      await metaClient.sendVideoMessage(job.sender, uploadedMediaId, summaryCaption);

      logger.info("Completed video job", {
        jobId: job.jobId,
        strategy: result.strategy,
        inputBytes,
        outputBytes: result.output.sizeBytes,
        durationMs: Date.now() - startMs,
      });
    } catch (err) {
      logger.error("Video job failed", {
        jobId: job.jobId,
        error: err.message,
        durationMs: Date.now() - startMs,
      });

      const userReply =
        err instanceof VideoProcessingError
          ? err.userMessage
          : "Sorry, I couldn't optimize that video right now. Please try again with a shorter or standard MP4/MOV video.";

      await metaClient
        .sendTextMessage(job.sender, userReply)
        .catch((sendErr) => logger.warn("Failure reply failed", { jobId: job.jobId, error: sendErr.message }));
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch((rmErr) => {
        logger.warn("Temp cleanup failed", { jobId: job.jobId, error: rmErr.message });
      });
    }
  };
}
