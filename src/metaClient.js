import fs from "node:fs/promises";
import path from "node:path";

export class MetaApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "MetaApiError";
    this.status = status;
    this.body = body;
  }
}

export function createMetaClient(config, fetchImpl = fetch) {
  const baseUrl = `https://graph.facebook.com/${config.graphApiVersion}`;

  function buildRecipientField(recipient) {
    if (recipient.phoneNumber) {
      return { to: recipient.phoneNumber };
    }
    if (recipient.bsuid) {
      return { recipient: recipient.bsuid };
    }
    throw new Error("Missing recipient phoneNumber or bsuid");
  }

  async function requestJson(url, options = {}) {
    const res = await fetchImpl(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${config.whatsappToken}`,
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new MetaApiError(`Meta API error (${res.status})`, res.status, data);
    }
    return data;
  }

  return {
    async sendTextMessage(recipient, text) {
      return requestJson(`${baseUrl}/${config.phoneNumberId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          ...buildRecipientField(recipient),
          type: "text",
          text: { body: text },
        }),
      });
    },

    async getMediaMetadata(mediaId) {
      const qs = new URLSearchParams({ phone_number_id: config.phoneNumberId });
      return requestJson(`${baseUrl}/${encodeURIComponent(mediaId)}?${qs.toString()}`);
    },

    async downloadMedia(mediaUrl, destPath, maxBytes = config.maxInputBytes) {
      const res = await fetchImpl(mediaUrl, {
        headers: { Authorization: `Bearer ${config.whatsappToken}` },
      });
      if (!res.ok) {
        throw new MetaApiError(`Media download failed (${res.status})`, res.status);
      }
      const contentLength = Number(res.headers.get("content-length") || 0);
      if (contentLength > maxBytes) {
        throw new Error(`Inbound video exceeds max allowed size (${maxBytes} bytes)`);
      }
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > maxBytes) {
        throw new Error(`Inbound video exceeds max allowed size (${maxBytes} bytes)`);
      }
      await fs.writeFile(destPath, Buffer.from(arrayBuf));
      return arrayBuf.byteLength;
    },

    async uploadMedia(filePath, mimeType = "video/mp4") {
      const bytes = await fs.readFile(filePath);
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("type", mimeType);
      form.append("file", new Blob([bytes], { type: mimeType }), path.basename(filePath));

      const res = await fetchImpl(`${baseUrl}/${config.phoneNumberId}/media`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.whatsappToken}` },
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.id) {
        throw new MetaApiError(`Media upload failed (${res.status})`, res.status, data);
      }
      return data.id;
    },

    async sendVideoMessage(recipient, mediaId, caption) {
      const videoPayload = caption ? { id: mediaId, caption } : { id: mediaId };
      return requestJson(`${baseUrl}/${config.phoneNumberId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          ...buildRecipientField(recipient),
          type: "video",
          video: videoPayload,
        }),
      });
    },
  };
}
