import crypto from "node:crypto";
import http from "node:http";
import { loadConfig } from "./config.js";
import { logger } from "./logger.js";
import { createMetaClient } from "./metaClient.js";
import { JobQueue } from "./queue.js";
import { isAuthorizedSender, MessageDeduplicator, verifyWebhookSignature } from "./security.js";
import { createVideoJobHandler } from "./worker.js";

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Webhook payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function extractVideoMessages(payload) {
  const extracted = [];
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change?.field !== "messages") continue;
      const messages = Array.isArray(change?.value?.messages) ? change.value.messages : [];
      for (const msg of messages) {
        if (msg?.type === "video" && msg?.video?.id) {
          extracted.push({
            messageId: msg.id,
            sender: {
              phoneNumber: msg.from || null,
              bsuid: msg.from_user_id || null,
            },
            mediaId: msg.video.id,
            fallbackUrl: msg.video.url || null,
            mimeType: msg.video.mime_type || "video/mp4",
            caption: msg.video.caption || "",
          });
        }
      }
    }
  }
  return extracted;
}

export function createApp({ config, metaClient, queue, dedup }) {
  const startedAt = Date.now();

  return async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          queue: queue.stats(),
        })
      );
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/webhook") {
      const mode = reqUrl.searchParams.get("hub.mode");
      const token = reqUrl.searchParams.get("hub.verify_token");
      const challenge = reqUrl.searchParams.get("hub.challenge") || "";

      if (mode === "subscribe" && config.verifyToken && token === config.verifyToken) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(challenge);
        return;
      }
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/webhook") {
      let rawBody;
      try {
        rawBody = await readRawBody(req);
      } catch {
        res.writeHead(413, { "Content-Type": "text/plain" });
        res.end("Payload too large");
        return;
      }

      const signature = req.headers["x-hub-signature-256"];
      if (!verifyWebhookSignature(rawBody, signature, config.appSecret)) {
        logger.warn("Rejected webhook with invalid signature");
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Invalid signature");
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Invalid JSON");
        return;
      }

      const videoMessages = extractVideoMessages(payload);
      for (const item of videoMessages) {
        if (!isAuthorizedSender(item.sender, config.ownerAllowlist)) {
          logger.warn("Blocked unauthorized sender", {
            sender: item.sender.phoneNumber || item.sender.bsuid,
            messageId: item.messageId,
          });
          continue;
        }
        if (!dedup.markSeen(item.messageId)) {
          logger.info("Skipped duplicate webhook message", { messageId: item.messageId });
          continue;
        }
        queue.enqueue({
          jobId: crypto.randomUUID(),
          ...item,
        });
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ received: true }));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const metaClient = createMetaClient(config);
  const dedup = new MessageDeduplicator();
  const workerHandler = createVideoJobHandler({ config, metaClient });
  const queue = new JobQueue(config.workerConcurrency, workerHandler);
  const app = createApp({ config, metaClient, queue, dedup });

  const server = http.createServer(app);
  server.listen(config.port, () => {
    logger.info("WhatsApp Video Optimizer server listening", { port: config.port });
  });
}
