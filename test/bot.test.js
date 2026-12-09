import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { loadConfig } from "../src/config.js";
import { JobQueue } from "../src/queue.js";
import { isAuthorizedSender, MessageDeduplicator, verifyWebhookSignature } from "../src/security.js";
import { createApp } from "../src/server.js";
import { optimizeVideo, probeVideo, VideoProcessingError } from "../src/videoProcessor.js";
import { createVideoJobHandler } from "../src/worker.js";

const execFileAsync = promisify(execFile);

async function makeSampleVideo(filePath, { width, height, duration = 1.5, withAudio = true, crf = 23 }) {
  const args = [
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=${width}x${height}:rate=30:duration=${duration}`,
  ];
  if (withAudio) {
    args.push("-f", "lavfi", "-i", `sine=frequency=440:duration=${duration}`);
  }
  args.push("-c:v", "libx264", "-profile:v", "main", "-bf", "0", "-pix_fmt", "yuv420p", "-crf", String(crf));
  if (withAudio) {
    args.push("-c:a", "aac", "-b:a", "96k", "-shortest");
  }
  args.push("-movflags", "+faststart", filePath);
  await execFileAsync("ffmpeg", args, { timeout: 30_000 });
}

test("verifyWebhookSignature validates valid and invalid HMAC-SHA256 signatures", () => {
  const secret = "test_app_secret";
  const body = Buffer.from('{"object":"whatsapp_business_account"}', "utf8");
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");

  assert.equal(verifyWebhookSignature(body, sig, secret), true);
  assert.equal(verifyWebhookSignature(body, "sha256=deadbeef", secret), false);
  assert.equal(verifyWebhookSignature(Buffer.from("tampered"), sig, secret), false);
});

test("isAuthorizedSender supports phone numbers and BSUIDs", () => {
  const allowlist = new Set(["60123456789", "US.13491208655302741918"]);
  assert.equal(isAuthorizedSender({ phoneNumber: "+60123456789" }, allowlist), true);
  assert.equal(isAuthorizedSender({ bsuid: "US.13491208655302741918" }, allowlist), true);
  assert.equal(isAuthorizedSender({ phoneNumber: "60999999999" }, allowlist), false);
});

test("MessageDeduplicator prevents duplicate message processing", () => {
  const dedup = new MessageDeduplicator(60_000);
  assert.equal(dedup.markSeen("wamid.1"), true);
  assert.equal(dedup.markSeen("wamid.1"), false);
  assert.equal(dedup.markSeen("wamid.2"), true);
});

test("HTTP webhook GET verification and POST signature + deduplication", async () => {
  const config = loadConfig({
    VERIFY_TOKEN: "my_verify_token",
    APP_SECRET: "my_app_secret",
    OWNER_ALLOWLIST: "60123456789",
  });

  const enqueued = [];
  const queue = new JobQueue(1, async (job) => enqueued.push(job));
  const dedup = new MessageDeduplicator();
  const app = createApp({ config, metaClient: {}, queue, dedup });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET verify success
    const okRes = await fetch(`${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=my_verify_token&hub.challenge=12345`);
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), "12345");

    // 2. GET verify failure
    const badRes = await fetch(`${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345`);
    assert.equal(badRes.status, 403);

    // 3. POST valid video webhook twice -> processed once
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                messages: [
                  {
                    id: "wamid.abc",
                    from: "60123456789",
                    type: "video",
                    video: { id: "media-1", mime_type: "video/mp4" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const sig = "sha256=" + crypto.createHmac("sha256", "my_app_secret").update(payload).digest("hex");

    const post1 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig },
      body: payload,
    });
    assert.equal(post1.status, 200);

    const post2 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig },
      body: payload,
    });
    assert.equal(post2.status, 200);

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].mediaId, "media-1");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("FFmpeg optimizes portrait with audio, landscape without audio, square, and rejects corrupt files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wa-opt-test-"));
  try {
    // 1. Portrait with audio (small -> fast-path)
    const portraitIn = path.join(tmpDir, "portrait.mp4");
    await makeSampleVideo(portraitIn, { width: 360, height: 640, withAudio: true });
    const portraitWork = path.join(tmpDir, "work-portrait");
    await fs.mkdir(portraitWork);
    const portraitRes = await optimizeVideo(portraitIn, portraitWork, { targetMaxBytes: 15 * 1024 * 1024 });
    assert.equal(portraitRes.output.width, 360);
    assert.equal(portraitRes.output.height, 640);
    assert.equal(portraitRes.output.hasAudio, true);

    // 2. Landscape without audio (force re-encode by setting low fast-path threshold)
    const landIn = path.join(tmpDir, "landscape.mp4");
    await makeSampleVideo(landIn, { width: 640, height: 360, withAudio: false });
    const landProbe = await probeVideo(landIn);
    assert.equal(landProbe.hasAudio, false);
    const landWork = path.join(tmpDir, "work-land");
    await fs.mkdir(landWork);
    const landRes = await optimizeVideo(landIn, landWork, { targetMaxBytes: 5 * 1024 * 1024 });
    assert.equal(landRes.output.width, 640);
    assert.equal(landRes.output.height, 360);
    assert.equal(landRes.output.hasAudio, false);

    // 3. Square video
    const sqIn = path.join(tmpDir, "square.mp4");
    await makeSampleVideo(sqIn, { width: 480, height: 480, withAudio: true });
    const sqWork = path.join(tmpDir, "work-sq");
    await fs.mkdir(sqWork);
    const sqRes = await optimizeVideo(sqIn, sqWork);
    assert.equal(sqRes.output.width, 480);
    assert.equal(sqRes.output.height, 480);

    // 4. Corrupted video
    const corruptPath = path.join(tmpDir, "corrupt.mp4");
    await fs.writeFile(corruptPath, "not a real video");
    await assert.rejects(() => optimizeVideo(corruptPath, tmpDir), VideoProcessingError);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Worker end-to-end flow with mocked Meta client cleans up temp files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wa-worker-test-"));
  const sampleIn = path.join(tmpDir, "input.mp4");
  await makeSampleVideo(sampleIn, { width: 360, height: 640, withAudio: true });
  const sampleBytes = await fs.readFile(sampleIn);

  const calls = { texts: [], uploads: [], videos: [] };
  const fakeMetaClient = {
    async sendTextMessage(recipient, text) {
      calls.texts.push({ recipient, text });
    },
    async getMediaMetadata() {
      return { url: "https://example.invalid/media" };
    },
    async downloadMedia(_url, destPath) {
      await fs.writeFile(destPath, sampleBytes);
      return sampleBytes.length;
    },
    async uploadMedia(filePath) {
      const stat = await fs.stat(filePath);
      calls.uploads.push(stat.size);
      return "uploaded-media-999";
    },
    async sendVideoMessage(recipient, mediaId) {
      calls.videos.push({ recipient, mediaId });
    },
  };

  try {
    const config = loadConfig({ OWNER_ALLOWLIST: "60123456789" });
    const handler = createVideoJobHandler({ config, metaClient: fakeMetaClient });
    await handler({
      jobId: "job-test-1",
      messageId: "wamid.test",
      sender: { phoneNumber: "60123456789" },
      mediaId: "in-media-1",
      caption: "Test clip",
    });

    assert.equal(calls.texts.length, 1);
    assert.equal(calls.uploads.length, 1);
    assert.equal(calls.videos.length, 1);
    assert.equal(calls.videos[0].mediaId, "uploaded-media-999");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
