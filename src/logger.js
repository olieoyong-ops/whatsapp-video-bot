export function maskIdentifier(id) {
  if (!id || typeof id !== "string") return "***";
  if (id.length <= 4) return "***";
  return `***${id.slice(-4)}`;
}

function sanitizeMeta(meta = {}) {
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    const lower = k.toLowerCase();
    if (lower.includes("token") || lower.includes("secret") || lower.includes("authorization")) {
      out[k] = "[REDACTED]";
    } else if (lower.includes("phone") || lower === "from" || lower === "sender" || lower === "to") {
      out[k] = maskIdentifier(String(v));
    } else {
      out[k] = v;
    }
  }
  return out;
}

export const logger = {
  info(msg, meta) {
    console.log(JSON.stringify({ level: "info", ts: new Date().toISOString(), msg, ...sanitizeMeta(meta) }));
  },
  warn(msg, meta) {
    console.warn(JSON.stringify({ level: "warn", ts: new Date().toISOString(), msg, ...sanitizeMeta(meta) }));
  },
  error(msg, meta) {
    console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), msg, ...sanitizeMeta(meta) }));
  },
};
