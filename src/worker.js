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

      const parts = result.outputs;
      if (parts.length > 1) {
        await metaClient
          .sendTextMessage(
            job.sender,
            `Video is large, so I split it into ${parts.length} HD parts under WhatsApp's 16 MB limit:`
          )
          .catch((err) => logger.warn("Split notice failed", { jobId: job.jobId, error: err.message }));
      }

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const uploadedMediaId = await metaClient.uploadMedia(part.outputPath, "video/mp4");
        let caption;
        if (parts.length > 1) {
          caption = i === 0 && job.caption ? `Part ${i + 1}/${parts.length} — ${job.caption}` : `Part ${i + 1}/${parts.length}`;
        } else if (job.caption) {
          caption = job.caption;
        }
        await metaClient.sendVideoMessage(job.sender, uploadedMediaId, caption);
      }

      logger.info("Completed video job", {
        jobId: job.jobId,
        strategy: result.strategy,
        partCount: parts.length,
        inputBytes,
        outputBytes: parts.reduce((sum, p) => sum + p.output.sizeBytes, 0),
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
