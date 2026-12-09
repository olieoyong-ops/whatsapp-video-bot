import crypto from "node:crypto";

export function verifyWebhookSignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !signatureHeader || !Buffer.isBuffer(rawBody)) {
    return false;
  }
  const prefix = "sha256=";
  if (!signatureHeader.startsWith(prefix)) {
    return false;
  }
  const receivedHex = signatureHeader.slice(prefix.length);
  const expectedHex = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");

  const receivedBuf = Buffer.from(receivedHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (receivedBuf.length !== expectedBuf.length || receivedBuf.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(receivedBuf, expectedBuf);
}

export function isAuthorizedSender(sender, ownerAllowlist) {
  if (!ownerAllowlist || ownerAllowlist.size === 0) {
    return false;
  }
  const candidates = [sender?.phoneNumber, sender?.bsuid]
    .filter(Boolean)
    .map((v) => String(v).trim().replace(/^\+/, ""));
  return candidates.some((id) => ownerAllowlist.has(id));
}

export class MessageDeduplicator {
  constructor(ttlMs = 15 * 60 * 1000) {
    this.ttlMs = ttlMs;
    this.seen = new Map();
  }

  has(messageId) {
    this.prune();
    return this.seen.has(messageId);
  }

  markSeen(messageId) {
    this.prune();
    if (this.seen.has(messageId)) {
      return false;
    }
    this.seen.set(messageId, Date.now() + this.ttlMs);
    return true;
  }

  prune() {
    const now = Date.now();
    for (const [id, expiresAt] of this.seen.entries()) {
      if (expiresAt <= now) {
        this.seen.delete(id);
      }
    }
  }
}
