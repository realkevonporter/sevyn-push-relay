/**
 * Configuration from environment variables only. No secrets in code, ever:
 * sender keys arrive via PUSH_RELAY_SENDER_KEYS (on the KVM box that is the
 * systemd EnvironmentFile at /etc/sevyn-push-relay/env, mode 0600).
 */

function intFromEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name}: expected a non-negative integer`);
  }
  return value;
}

function boolFromEnv(env, name, fallback = false) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

/**
 * PUSH_RELAY_SENDER_KEYS accepts either:
 *   - a comma-separated list of keys (unscoped: may send to any app), or
 *   - a JSON object mapping appId -> key (or appId -> [keys]); "*" = any app.
 *     e.g. {"tokrah":"<key>"} scopes that key to tokens registered for
 *     appId "tokrah" only. A scoped key used for another app's token gets
 *     Expo's MismatchedSenderId error.
 * Returns a Map<appId, string[]>.
 */
export function parseSenderKeys(raw) {
  const scopes = new Map();
  if (!raw || !String(raw).trim()) return scopes;
  const text = String(raw).trim();
  const add = (appId, key) => {
    if (typeof key !== "string" || key.length === 0) return;
    if (!scopes.has(appId)) scopes.set(appId, []);
    scopes.get(appId).push(key);
  };
  if (text.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("PUSH_RELAY_SENDER_KEYS is not valid JSON");
    }
    for (const [appId, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) value.forEach((key) => add(appId, key));
      else add(appId, value);
    }
  } else {
    for (const key of text.split(",")) add("*", key.trim());
  }
  return scopes;
}

export function loadConfig(env = process.env) {
  return {
    host: env.HOST || "127.0.0.1",
    port: intFromEnv(env, "PORT", 8791),
    dataFile:
      env.PUSH_RELAY_DATA_FILE || "./data/state.json",
    senderKeys: parseSenderKeys(env.PUSH_RELAY_SENDER_KEYS),
    // Fail closed: with no sender keys configured, send/receipts return 503
    // unless this is explicitly turned on for local development.
    allowUnauthenticatedSend: boolFromEnv(
      env,
      "PUSH_RELAY_ALLOW_UNAUTHENTICATED_SEND",
    ),
    // Optional abuse friction for device registration (header
    // X-Registration-Key). Not a real secret if embedded in an open-source
    // client; leave unset unless you have a private distribution channel.
    registrationKey: env.PUSH_RELAY_REGISTRATION_KEY || null,

    defaultTtlSeconds: intFromEnv(env, "PUSH_RELAY_DEFAULT_TTL_SECONDS", 604800), // 7 days
    maxTtlSeconds: intFromEnv(env, "PUSH_RELAY_MAX_TTL_SECONDS", 2419200), // 28 days, like FCM
    maxQueuePerDeviceApp: intFromEnv(env, "PUSH_RELAY_MAX_QUEUE_PER_DEVICE", 100),
    maxDevices: intFromEnv(env, "PUSH_RELAY_MAX_DEVICES", 100000),
    deviceStaleDays: intFromEnv(env, "PUSH_RELAY_DEVICE_STALE_DAYS", 90),
    receiptRetentionDays: intFromEnv(env, "PUSH_RELAY_RECEIPT_RETENTION_DAYS", 7),
    dedupeWindowHours: intFromEnv(env, "PUSH_RELAY_DEDUPE_WINDOW_HOURS", 24),
    pollMaxTimeoutSeconds: intFromEnv(env, "PUSH_RELAY_POLL_MAX_TIMEOUT_SECONDS", 55),
    pollDefaultTimeoutSeconds: intFromEnv(env, "PUSH_RELAY_POLL_DEFAULT_TIMEOUT_SECONDS", 25),
    maxBodyBytes: intFromEnv(env, "PUSH_RELAY_MAX_BODY_BYTES", 1024 * 1024),
    maxMessageBytes: intFromEnv(env, "PUSH_RELAY_MAX_MESSAGE_BYTES", 4096), // Expo's limit
    maxBatchMessages: intFromEnv(env, "PUSH_RELAY_MAX_BATCH_MESSAGES", 100), // Expo's limit
    sendRatePerMinute: intFromEnv(env, "PUSH_RELAY_SEND_RATE_PER_MINUTE", 600),
    registerRatePerMinute: intFromEnv(env, "PUSH_RELAY_REGISTER_RATE_PER_MINUTE", 120),
  };
}
