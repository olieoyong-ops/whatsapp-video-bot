export function loadConfig(env = process.env) {
  const allowlistRaw = env.OWNER_ALLOWLIST || "";
  const ownerAllowlist = new Set(
    allowlistRaw
      .split(",")
      .map((s) => s.trim().replace(/^\+/, ""))
      .filter(Boolean)
  );

  return {
    port: Number(env.PORT || 8080),
    whatsappToken: env.WHATSAPP_TOKEN || "",
    phoneNumberId: env.PHONE_NUMBER_ID || "",
    verifyToken: env.VERIFY_TOKEN || "",
    appSecret: env.APP_SECRET || "",
    graphApiVersion: env.GRAPH_API_VERSION || "v27.0",
    ownerAllowlist,
    targetMaxBytes: Number(env.TARGET_MAX_BYTES || 15 * 1024 * 1024),
    maxInputBytes: Number(env.MAX_INPUT_BYTES || 100 * 1024 * 1024),
    maxDurationSeconds: Number(env.MAX_DURATION_SECONDS || 300),
    ffmpegTimeoutMs: Number(env.FFMPEG_TIMEOUT_MS || 240_000),
    workerConcurrency: Math.max(1, Number(env.WORKER_CONCURRENCY || 2)),
  };
}
