import { randomUUID } from "node:crypto";
import {
  deriveExpoToken,
  expoTokenHash,
  generateDeviceCredential,
  parseSevynToken,
  secretMatchesHash,
  sha256Hex,
} from "./tokens.js";

/**
 * Sevyn push relay.
 *
 * Two surfaces:
 *  1. Device surface (SevynOS daemon): register / long-poll / ack / unregister.
 *     The device holds a secret device credential; it registers it (per app)
 *     and receives an ExponentPushToken[sevyn-...] to hand to app backends.
 *     Delivery is at-least-once: poll returns queued messages without
 *     deleting them, ack deletes them. Unacked messages are redelivered on
 *     the next poll until they expire.
 *  2. Sender surface (Expo-compatible): POST /--/api/v2/push/send and
 *     POST /--/api/v2/push/getReceipts, authenticated with a sender key as
 *     `Authorization: Bearer <key>` (the same shape as an Expo access token),
 *     so an existing Expo push backend can route sevyn- tokens here.
 *  3. Compat surface for the shipped SevynOS client (PR #863):
 *     POST /register { appId, deviceToken, platform: "sevyn" }
 *       -> { ok: true, expoPushToken }
 *     POST /poll { appId, deviceToken }
 *       -> { ok: true, notifications: [{ id, title, body, dataB64, data, ts }] }
 *     Same device registry and deterministic tokens as /v1 (deviceToken is
 *     the device credential), but poll drains: fetch + ack happen atomically
 *     in one synchronous step, persisted before responding, so a drained
 *     notification is never returned again (at-most-once on this surface,
 *     unlike the at-least-once /v1 poll+ack loop).
 *
 * Receipt semantics (documented divergence from Expo): a receipt reports
 * "ok" only after the device acks, is absent while queued/unacked (Expo's
 * "not ready yet" shape), and reports an error after expiry
 * (MessageExpired), collapse-supersede (MessageDropped), or device removal
 * (DeviceNotRegistered — the code senders already prune tokens on).
 */

const APP_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PRIORITIES = new Set(["default", "normal", "high"]);
const MESSAGE_FIELDS = [
  "title",
  "subtitle",
  "body",
  "data",
  "sound",
  "badge",
  "channelId",
  "categoryId",
  "priority",
  "mutableContent",
  "_contentAvailable",
  "displayInForeground",
];

class FixedWindowRateLimiter {
  constructor(now) {
    this.now = now;
    this.buckets = new Map();
  }
  /** Returns true if allowed. */
  take(key, limit, cost = 1) {
    if (!limit || limit <= 0) return true;
    const windowStart = Math.floor(this.now() / 60000);
    const bucketKey = `${key}:${windowStart}`;
    const used = this.buckets.get(bucketKey) || 0;
    if (used + cost > limit) return false;
    this.buckets.set(bucketKey, used + cost);
    if (this.buckets.size > 10000) {
      for (const k of this.buckets.keys()) {
        if (!k.endsWith(`:${windowStart}`)) this.buckets.delete(k);
      }
    }
    return true;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { errors: [{ code, message }] });
}

/** Compat-surface error shape: { ok: false, code, error }. */
function sendCompatError(res, status, code, message) {
  sendJson(res, status, { ok: false, code, error: message });
}

function bearerToken(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error("Request body too large");
      err.status = 413;
      err.code = "PAYLOAD_TOO_LARGE";
      throw err;
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const err = new Error("Request body is not valid JSON");
    err.status = 400;
    err.code = "VALIDATION_ERROR";
    throw err;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createRelay({ config, store, now = Date.now, logger = null }) {
  const log =
    logger ||
    ((event, fields = {}) =>
      console.log(JSON.stringify({ ts: new Date(now()).toISOString(), event, ...fields })));
  const startedAt = now();
  const state = store.state;
  const rateLimiter = new FixedWindowRateLimiter(now);
  // expoTokenHash -> { deviceHash, appId }
  const expoIndex = new Map();
  // deviceHash -> Set<{ appId: string|null, resolve: () => void }>
  const waiters = new Map();

  function rebuildIndex() {
    expoIndex.clear();
    for (const [deviceHash, device] of Object.entries(state.devices)) {
      for (const [appId, app] of Object.entries(device.apps || {})) {
        expoIndex.set(app.expoTokenHash, { deviceHash, appId });
      }
    }
  }
  rebuildIndex();

  function wakeDevice(deviceHash) {
    const set = waiters.get(deviceHash);
    if (!set) return;
    for (const waiter of [...set]) waiter.resolve();
  }

  function hasActiveWaiter(deviceHash, appId) {
    const set = waiters.get(deviceHash);
    if (!set) return false;
    for (const waiter of set) {
      if (!waiter.appId || waiter.appId === appId) return true;
    }
    return false;
  }

  function dropQueuedWhere(predicate, receiptStatus, error, message) {
    let changed = false;
    state.queue = state.queue.filter((queued) => {
      if (!predicate(queued)) return true;
      changed = true;
      const receipt = state.receipts[queued.id];
      if (receipt && receipt.status === "queued") {
        receipt.status = receiptStatus;
        receipt.error = error;
        receipt.message = message;
        receipt.updatedAt = now();
      }
      return false;
    });
    return changed;
  }

  function removeDevice(deviceHash, reason) {
    const device = state.devices[deviceHash];
    if (!device) return false;
    for (const app of Object.values(device.apps || {})) {
      expoIndex.delete(app.expoTokenHash);
    }
    delete state.devices[deviceHash];
    dropQueuedWhere(
      (queued) => queued.deviceHash === deviceHash,
      "device-not-registered",
      "DeviceNotRegistered",
      reason,
    );
    wakeDevice(deviceHash);
    return true;
  }

  /** Expire messages, prune receipts/dedupe/stale devices. Returns counts. */
  function sweep() {
    const nowMs = now();
    let changed = false;
    changed =
      dropQueuedWhere(
        (queued) => queued.expiresAt <= nowMs,
        "expired",
        "MessageExpired",
        "Message expired before the device acknowledged it.",
      ) || changed;

    const receiptCutoff = nowMs - config.receiptRetentionDays * 86400000;
    for (const [id, receipt] of Object.entries(state.receipts)) {
      if (receipt.updatedAt < receiptCutoff) {
        delete state.receipts[id];
        changed = true;
      }
    }
    const dedupeCutoff = nowMs - config.dedupeWindowHours * 3600000;
    for (const [key, entry] of Object.entries(state.dedupe)) {
      if (entry.createdAt < dedupeCutoff) {
        delete state.dedupe[key];
        changed = true;
      }
    }
    const staleCutoff = nowMs - config.deviceStaleDays * 86400000;
    for (const [deviceHash, device] of Object.entries(state.devices)) {
      if (device.lastSeenAt < staleCutoff) {
        removeDevice(deviceHash, "Device registration is stale and was pruned.");
        changed = true;
      }
    }
    if (changed) store.scheduleSave();
    return { queued: state.queue.length, devices: Object.keys(state.devices).length };
  }

  // ---- auth -------------------------------------------------------------

  /**
   * Returns { scopes: Set<string>, identity: string } for a valid sender,
   * { misconfigured: true } when no keys are configured and unauthenticated
   * sending is not explicitly allowed, or null for a bad/missing key.
   */
  function authenticateSender(req) {
    const presented = bearerToken(req);
    if (config.senderKeys.size === 0) {
      if (config.allowUnauthenticatedSend) {
        return { scopes: new Set(["*"]), identity: "unauthenticated" };
      }
      return { misconfigured: true };
    }
    if (!presented) return null;
    const scopes = new Set();
    for (const [appId, keys] of config.senderKeys.entries()) {
      for (const key of keys) {
        if (secretMatchesHash(presented, sha256Hex(key))) scopes.add(appId);
      }
    }
    if (scopes.size === 0) return null;
    return { scopes, identity: sha256Hex(presented).slice(0, 16) };
  }

  function senderMayAccess(sender, appId) {
    return sender.scopes.has("*") || sender.scopes.has(appId);
  }

  /** Returns { deviceHash, device } or null. */
  function authenticateDevice(req) {
    const presented = bearerToken(req);
    if (!presented) return null;
    const deviceHash = sha256Hex(presented);
    const device = state.devices[deviceHash];
    if (!device) return null;
    return { deviceHash, device };
  }

  // ---- device surface ---------------------------------------------------

  /** Rate limit + optional registration key. Returns an error or null. */
  function checkRegistrationGate(req) {
    const ip = req.socket.remoteAddress || "unknown";
    if (!rateLimiter.take(`register:${ip}`, config.registerRatePerMinute)) {
      return { status: 429, code: "RATE_LIMITED", message: "Too many registration requests." };
    }
    if (config.registrationKey) {
      const presented = req.headers["x-registration-key"];
      if (!secretMatchesHash(presented || "", sha256Hex(config.registrationKey))) {
        return { status: 401, code: "UNAUTHORIZED", message: "Invalid registration key." };
      }
    }
    return null;
  }

  /**
   * Shared registration core for /v1/devices/register and compat /register:
   * deviceToken is the device credential, and the Expo token is derived
   * deterministically from it + appId, so both surfaces (and re-registration
   * after a relay restart/prune) yield the identical token.
   * Returns { expoPushToken, appId, generated, deviceCredential? } or
   * { error: { status, code, message } }.
   */
  function registerDevice({ appId: rawAppId, deviceToken, platform: rawPlatform, metadata: rawMetadata, allowGenerateCredential }) {
    const appId = rawAppId === undefined ? "default" : rawAppId;
    if (typeof appId !== "string" || !APP_ID_RE.test(appId)) {
      return { error: { status: 400, code: "VALIDATION_ERROR", message: "appId must match [A-Za-z0-9._-]{1,64}." } };
    }
    let deviceCredential = deviceToken;
    let generated = false;
    if (deviceCredential === undefined || deviceCredential === null) {
      if (!allowGenerateCredential) {
        return { error: { status: 400, code: "VALIDATION_ERROR", message: "deviceToken is required." } };
      }
      // Server-generated mode: returned exactly once; the device must
      // persist it. Losing it means a fresh registration (and a new token).
      deviceCredential = generateDeviceCredential();
      generated = true;
    } else if (
      typeof deviceCredential !== "string" ||
      deviceCredential.length < 16 ||
      deviceCredential.length > 512
    ) {
      return {
        error: {
          status: 400,
          code: "VALIDATION_ERROR",
          message:
            "deviceToken must be a string of 16-512 characters (generate at least 32 random bytes).",
        },
      };
    }
    const platform =
      typeof rawPlatform === "string" ? rawPlatform.slice(0, 64) : undefined;
    const metadata = isPlainObject(rawMetadata) ? rawMetadata : undefined;
    if (metadata && JSON.stringify(metadata).length > 2048) {
      return { error: { status: 400, code: "VALIDATION_ERROR", message: "metadata is too large (max 2048 bytes)." } };
    }

    sweep();
    const deviceHash = sha256Hex(deviceCredential);
    const nowMs = now();
    let device = state.devices[deviceHash];
    if (!device) {
      if (Object.keys(state.devices).length >= config.maxDevices) {
        return { error: { status: 503, code: "CAPACITY", message: "Device registry is full." } };
      }
      device = {
        createdAt: nowMs,
        lastSeenAt: nowMs,
        platform,
        metadata,
        apps: {},
      };
      state.devices[deviceHash] = device;
    }
    device.lastSeenAt = nowMs;
    if (platform) device.platform = platform;
    if (metadata) device.metadata = metadata;

    const expoPushToken = deriveExpoToken(deviceHash, appId);
    const tokenHash = expoTokenHash(expoPushToken);
    const existingApp = device.apps[appId];
    device.apps[appId] = {
      expoTokenHash: tokenHash,
      registeredAt: existingApp?.registeredAt ?? nowMs,
      lastSeenAt: nowMs,
    };
    expoIndex.set(tokenHash, { deviceHash, appId });
    store.save();
    log("device_registered", { appId, generatedCredential: generated });
    return {
      expoPushToken,
      appId,
      generated,
      ...(generated ? { deviceCredential } : {}),
    };
  }

  async function handleRegister(req, res) {
    const gate = checkRegistrationGate(req);
    if (gate) return sendError(res, gate.status, gate.code, gate.message);
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isPlainObject(body)) {
      return sendError(res, 400, "VALIDATION_ERROR", "Body must be a JSON object.");
    }
    const result = registerDevice({
      appId: body.appId,
      deviceToken: body.deviceToken,
      platform: body.platform,
      metadata: body.metadata,
      allowGenerateCredential: true,
    });
    if (result.error) {
      return sendError(res, result.error.status, result.error.code, result.error.message);
    }
    return sendJson(res, 200, {
      data: {
        expoPushToken: result.expoPushToken,
        appId: result.appId,
        ...(result.generated ? { deviceCredential: result.deviceCredential } : {}),
      },
    });
  }

  /** Compat: POST /register { appId, deviceToken, platform: "sevyn" }. */
  async function handleCompatRegister(req, res) {
    const gate = checkRegistrationGate(req);
    if (gate) return sendCompatError(res, gate.status, gate.code, gate.message);
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isPlainObject(body)) {
      return sendCompatError(res, 400, "VALIDATION_ERROR", "Body must be a JSON object.");
    }
    const result = registerDevice({
      appId: body.appId,
      deviceToken: body.deviceToken,
      platform: body.platform,
      allowGenerateCredential: false,
    });
    if (result.error) {
      return sendCompatError(res, result.error.status, result.error.code, result.error.message);
    }
    return sendJson(res, 200, {
      ok: true,
      expoPushToken: result.expoPushToken,
      appId: result.appId,
    });
  }

  function publicMessage(queued) {
    const { deviceHash, expoTokenHash: _hash, seq, ...rest } = queued;
    return {
      ...rest,
      createdAt: new Date(queued.createdAt).toISOString(),
      expiresAt: new Date(queued.expiresAt).toISOString(),
    };
  }

  function collectForDevice(deviceHash, appId, limit) {
    return state.queue
      .filter(
        (queued) =>
          queued.deviceHash === deviceHash && (!appId || queued.appId === appId),
      )
      .sort((a, b) => {
        const rank = (m) => (m.priority === "high" ? 0 : 1);
        return rank(a) - rank(b) || a.seq - b.seq;
      })
      .slice(0, limit);
  }

  async function handlePoll(req, res, url) {
    const auth = authenticateDevice(req);
    if (!auth) {
      return sendError(res, 401, "UNAUTHORIZED", "Unknown device credential.");
    }
    let params = {};
    if (req.method === "POST") {
      params = await readJsonBody(req, config.maxBodyBytes);
      if (!isPlainObject(params)) params = {};
    }
    const appId = params.appId || url.searchParams.get("appId") || null;
    if (appId !== null && !APP_ID_RE.test(appId)) {
      return sendError(res, 400, "VALIDATION_ERROR", "Invalid appId.");
    }
    const requestedTimeout = Number(
      params.timeout ?? url.searchParams.get("timeout") ?? config.pollDefaultTimeoutSeconds,
    );
    const timeoutSeconds = Math.min(
      Math.max(Number.isFinite(requestedTimeout) ? requestedTimeout : 0, 0),
      config.pollMaxTimeoutSeconds,
    );
    const requestedLimit = Number(params.limit ?? url.searchParams.get("limit") ?? 50);
    const limit = Math.min(
      Math.max(Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 50, 1),
      100,
    );

    auth.device.lastSeenAt = now();
    if (appId && auth.device.apps[appId]) auth.device.apps[appId].lastSeenAt = now();
    store.scheduleSave();

    const deadline = Date.now() + timeoutSeconds * 1000;
    let messages = [];
    for (;;) {
      sweep();
      // The device may have been unregistered/pruned while we waited.
      if (!state.devices[auth.deviceHash]) {
        return sendError(res, 401, "UNAUTHORIZED", "Device is no longer registered.");
      }
      messages = collectForDevice(auth.deviceHash, appId, limit);
      if (messages.length > 0) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const woke = await new Promise((resolve) => {
        const waiter = {
          appId,
          resolve: () => {
            clearTimeout(timer);
            cleanup();
            resolve(true);
          },
        };
        const timer = setTimeout(() => {
          cleanup();
          resolve(false);
        }, remainingMs);
        timer.unref?.();
        const cleanup = () => {
          const set = waiters.get(auth.deviceHash);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) waiters.delete(auth.deviceHash);
          }
          res.removeListener("close", onClose);
        };
        const onClose = () => {
          clearTimeout(timer);
          cleanup();
          resolve(false);
        };
        // res (not req) 'close': fires when the client goes away mid-poll.
        res.once("close", onClose);
        if (!waiters.has(auth.deviceHash)) waiters.set(auth.deviceHash, new Set());
        waiters.get(auth.deviceHash).add(waiter);
      });
      if (!woke) break;
      if (res.writableEnded || res.destroyed) return;
    }

    if (messages.length > 0) {
      const nowMs = now();
      for (const message of messages) {
        message.deliveredAt = nowMs;
        message.deliveryCount = (message.deliveryCount || 0) + 1;
      }
      store.scheduleSave();
    }
    if (res.writableEnded) return;
    return sendJson(res, 200, {
      data: {
        messages: messages.map(publicMessage),
        serverTime: new Date(now()).toISOString(),
      },
    });
  }

  async function handleAck(req, res) {
    const auth = authenticateDevice(req);
    if (!auth) {
      return sendError(res, 401, "UNAUTHORIZED", "Unknown device credential.");
    }
    const body = await readJsonBody(req, config.maxBodyBytes);
    const ids = Array.isArray(body?.ids)
      ? body.ids
      : typeof body?.id === "string"
        ? [body.id]
        : null;
    if (!ids || ids.length > 100 || ids.some((id) => typeof id !== "string")) {
      return sendError(res, 400, "VALIDATION_ERROR", "Provide { ids: string[] } (max 100).");
    }
    auth.device.lastSeenAt = now();
    const acked = [];
    const unknown = [];
    let changed = false;
    for (const id of ids) {
      const index = state.queue.findIndex(
        (queued) => queued.id === id && queued.deviceHash === auth.deviceHash,
      );
      if (index >= 0) {
        state.queue.splice(index, 1);
        const receipt = state.receipts[id];
        if (receipt) {
          receipt.status = "acked";
          receipt.error = undefined;
          receipt.message = undefined;
          receipt.updatedAt = now();
        }
        acked.push(id);
        changed = true;
      } else if (
        state.receipts[id]?.deviceHash === auth.deviceHash &&
        state.receipts[id]?.status === "acked"
      ) {
        acked.push(id); // idempotent re-ack
      } else {
        unknown.push(id);
      }
    }
    if (changed) store.save();
    else store.scheduleSave();
    log("device_ack", { acked: acked.length, unknown: unknown.length });
    return sendJson(res, 200, { data: { acked, unknown } });
  }

  /**
   * Compat: POST /poll { appId, deviceToken } -> { ok: true, notifications }.
   *
   * Drain semantics: fetch + ack atomically. There is no await between
   * collecting the messages, removing them from the queue, marking their
   * receipts acked, and persisting — and the state is saved synchronously
   * before responding — so a drained notification is never returned again,
   * by this surface or /v1, even across a relay restart. (If the response
   * itself is lost the notification is gone: at-most-once, as the shipped
   * client expects; /v1 poll+ack remains at-least-once.)
   *
   * Notification shape: { id, title, body, dataB64, data, ts } where data
   * is the sender's data object ({} if none), dataB64 is base64 of its
   * UTF-8 JSON encoding, and ts is the enqueue time in epoch milliseconds.
   * Omitting appId drains all of the device's apps.
   */
  async function handleCompatPoll(req, res) {
    const body = await readJsonBody(req, config.maxBodyBytes);
    if (!isPlainObject(body)) {
      return sendCompatError(res, 400, "VALIDATION_ERROR", "Body must be a JSON object.");
    }
    const appId = body.appId === undefined || body.appId === null ? null : body.appId;
    if (appId !== null && (typeof appId !== "string" || !APP_ID_RE.test(appId))) {
      return sendCompatError(res, 400, "VALIDATION_ERROR", "Invalid appId.");
    }
    const requestedLimit = Number(body.limit ?? 50);
    const limit = Math.min(
      Math.max(Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 50, 1),
      100,
    );
    // deviceToken is the device credential; Bearer is accepted as a fallback.
    const deviceToken =
      typeof body.deviceToken === "string" && body.deviceToken.length > 0
        ? body.deviceToken
        : bearerToken(req);
    if (!deviceToken) {
      return sendCompatError(
        res,
        401,
        "UNAUTHORIZED",
        "deviceToken is required. Register first via POST /register.",
      );
    }
    const deviceHash = sha256Hex(deviceToken);
    const device = state.devices[deviceHash];
    if (!device) {
      // Failed-auth attempts are rate-limited per IP; successful polls are
      // not (clients poll frequently, possibly behind shared NAT).
      const ip = req.socket.remoteAddress || "unknown";
      if (!rateLimiter.take(`compat-poll-fail:${ip}`, config.registerRatePerMinute)) {
        return sendCompatError(res, 429, "RATE_LIMITED", "Too many failed poll attempts.");
      }
      return sendCompatError(
        res,
        401,
        "UNAUTHORIZED",
        "Unknown device credential. Register first via POST /register.",
      );
    }
    const nowMs = now();
    device.lastSeenAt = nowMs;
    if (appId && device.apps[appId]) device.apps[appId].lastSeenAt = nowMs;
    sweep();
    if (!state.devices[deviceHash]) {
      return sendCompatError(
        res,
        401,
        "UNAUTHORIZED",
        "Device is no longer registered. Register again via POST /register.",
      );
    }
    if (appId && !device.apps[appId]) {
      store.scheduleSave();
      return sendCompatError(
        res,
        401,
        "UNAUTHORIZED",
        "App is not registered for this device. Register first via POST /register.",
      );
    }

    // --- atomic drain: no awaits from here to the response ---
    const messages = collectForDevice(deviceHash, appId, limit);
    const notifications = messages.map((queued) => {
      const data = queued.data ?? {};
      return {
        id: queued.id,
        title: queued.title ?? "",
        body: queued.body ?? "",
        dataB64: Buffer.from(JSON.stringify(data), "utf8").toString("base64"),
        data,
        ts: queued.createdAt,
      };
    });
    if (messages.length > 0) {
      const drainedIds = new Set(messages.map((queued) => queued.id));
      const previousQueue = state.queue;
      const previousReceipts = messages
        .map((queued) => state.receipts[queued.id])
        .filter(Boolean)
        .map((receipt) => [receipt, { ...receipt }]);
      state.queue = state.queue.filter((queued) => !drainedIds.has(queued.id));
      for (const queued of messages) {
        queued.deliveredAt = nowMs;
        queued.deliveryCount = (queued.deliveryCount || 0) + 1;
        const receipt = state.receipts[queued.id];
        if (receipt) {
          receipt.status = "acked";
          receipt.error = undefined;
          receipt.message = undefined;
          receipt.updatedAt = nowMs;
        }
      }
      try {
        // Persist before responding: drained means drained, even if the
        // process dies right after this response.
        store.save();
      } catch (err) {
        // Roll back so a failed save cannot silently drop notifications;
        // they stay queued for the next poll.
        state.queue = previousQueue;
        for (const [receipt, snapshot] of previousReceipts) {
          Object.assign(receipt, snapshot);
        }
        log("compat_poll_save_failed", { error: String(err?.message || err) });
        return sendCompatError(res, 500, "INTERNAL_ERROR", "Internal error.");
      }
    } else {
      store.scheduleSave();
    }
    log("compat_poll", { appId, drained: notifications.length });
    return sendJson(res, 200, { ok: true, notifications });
  }

  async function handleUnregister(req, res, url) {
    const auth = authenticateDevice(req);
    if (!auth) {
      return sendError(res, 401, "UNAUTHORIZED", "Unknown device credential.");
    }
    let appId = url.searchParams.get("appId");
    if (req.method === "POST") {
      const body = await readJsonBody(req, config.maxBodyBytes);
      if (isPlainObject(body) && typeof body.appId === "string") appId = body.appId;
    }
    if (appId) {
      const app = auth.device.apps[appId];
      if (app) {
        expoIndex.delete(app.expoTokenHash);
        delete auth.device.apps[appId];
        dropQueuedWhere(
          (queued) => queued.deviceHash === auth.deviceHash && queued.appId === appId,
          "device-not-registered",
          "DeviceNotRegistered",
          "Device unregistered this app.",
        );
      }
      if (Object.keys(auth.device.apps).length === 0) {
        delete state.devices[auth.deviceHash];
      }
    } else {
      removeDevice(auth.deviceHash, "Device unregistered.");
    }
    store.save();
    wakeDevice(auth.deviceHash);
    log("device_unregistered", { appId: appId || null });
    return sendJson(res, 200, { data: { unregistered: true, appId: appId || null } });
  }

  // ---- sender surface (Expo-compatible) ---------------------------------

  function ticketError(message, error) {
    return { status: "error", message, details: { error } };
  }

  function validateMessage(message) {
    for (const field of ["title", "subtitle", "body", "channelId", "categoryId"]) {
      if (message[field] !== undefined && typeof message[field] !== "string") {
        return `${field} must be a string.`;
      }
    }
    if (message.data !== undefined && !isPlainObject(message.data)) {
      return "data must be an object.";
    }
    if (message.priority !== undefined && !PRIORITIES.has(message.priority)) {
      return "priority must be one of default|normal|high.";
    }
    if (
      message.badge !== undefined &&
      (!Number.isInteger(message.badge) || message.badge < 0)
    ) {
      return "badge must be a non-negative integer.";
    }
    if (
      message.ttl !== undefined &&
      (!Number.isInteger(message.ttl) || message.ttl < 0)
    ) {
      return "ttl must be a non-negative integer (seconds).";
    }
    if (
      message.expiration !== undefined &&
      (!Number.isInteger(message.expiration) || message.expiration < 0)
    ) {
      return "expiration must be a non-negative integer (unix seconds).";
    }
    const collapseId = message.collapseId ?? message.collapseKey ?? message.collapse_key;
    if (
      collapseId !== undefined &&
      (typeof collapseId !== "string" || collapseId.length === 0 || collapseId.length > 128)
    ) {
      return "collapseId must be a string of 1-128 characters.";
    }
    const dedupeKey = message.dedupeKey ?? message.idempotencyKey;
    if (
      dedupeKey !== undefined &&
      (typeof dedupeKey !== "string" || dedupeKey.length === 0 || dedupeKey.length > 256)
    ) {
      return "dedupeKey must be a string of 1-256 characters.";
    }
    return null;
  }

  async function handleSend(req, res) {
    const sender = authenticateSender(req);
    if (sender?.misconfigured) {
      return sendError(
        res,
        503,
        "NOT_CONFIGURED",
        "Sender authentication is not configured on this relay.",
      );
    }
    if (!sender) {
      return sendError(res, 401, "UNAUTHORIZED", "Invalid or missing sender key.");
    }
    const body = await readJsonBody(req, config.maxBodyBytes);
    const messages = Array.isArray(body) ? body : isPlainObject(body) ? [body] : null;
    if (!messages || messages.length === 0) {
      return sendError(
        res,
        400,
        "VALIDATION_ERROR",
        "Body must be a message object or a non-empty array of messages.",
      );
    }
    // Expand `to` arrays, preserving order for tickets.
    const expanded = [];
    for (const message of messages) {
      if (!isPlainObject(message)) {
        expanded.push({ message: null, to: null });
        continue;
      }
      const recipients = Array.isArray(message.to) ? message.to : [message.to];
      if (recipients.length === 0) expanded.push({ message, to: null });
      for (const to of recipients) expanded.push({ message, to });
    }
    if (expanded.length > config.maxBatchMessages) {
      return sendError(
        res,
        400,
        "VALIDATION_ERROR",
        `Too many messages: max ${config.maxBatchMessages} per request (after expanding "to").`,
      );
    }
    if (!rateLimiter.take(`send:${sender.identity}`, config.sendRatePerMinute, expanded.length)) {
      return sendError(res, 429, "RATE_LIMITED", "Sender rate limit exceeded.");
    }

    sweep();
    const nowMs = now();
    const headerDedupeKey = req.headers["idempotency-key"];
    const tickets = [];
    let mutated = false;

    for (const { message, to } of expanded) {
      if (!message) {
        tickets.push(ticketError("Message must be an object.", "ValidationError"));
        continue;
      }
      const canonicalToken = parseSevynToken(to);
      if (!canonicalToken) {
        tickets.push(
          ticketError(
            "Push token is not a Sevyn relay token (ExponentPushToken[sevyn-...]). " +
              "Route real Expo tokens to Expo, not this relay.",
            "DeviceNotRegistered",
          ),
        );
        continue;
      }
      const tokenHash = expoTokenHash(canonicalToken);
      const registration = expoIndex.get(tokenHash);
      if (!registration || !state.devices[registration.deviceHash]) {
        tickets.push(
          ticketError("Device is not registered with this relay.", "DeviceNotRegistered"),
        );
        continue;
      }
      const { deviceHash, appId } = registration;
      if (!senderMayAccess(sender, appId)) {
        tickets.push(
          ticketError(
            "Sender key is not authorized for this token's app.",
            "MismatchedSenderId",
          ),
        );
        continue;
      }
      const validationError = validateMessage(message);
      if (validationError) {
        tickets.push(ticketError(validationError, "ValidationError"));
        continue;
      }
      if (Buffer.byteLength(JSON.stringify(message), "utf8") > config.maxMessageBytes) {
        tickets.push(
          ticketError(
            `Message exceeds ${config.maxMessageBytes} bytes.`,
            "MessageTooBig",
          ),
        );
        continue;
      }

      const dedupeKey = message.dedupeKey ?? message.idempotencyKey ?? headerDedupeKey;
      let dedupeHash = null;
      if (typeof dedupeKey === "string" && dedupeKey.length > 0) {
        dedupeHash = sha256Hex(`dedupe:${sender.identity}:${tokenHash}:${dedupeKey}`);
        const existing = state.dedupe[dedupeHash];
        if (existing) {
          tickets.push({ status: "ok", id: existing.ticketId });
          continue;
        }
      }

      const collapseId =
        message.collapseId ?? message.collapseKey ?? message.collapse_key ?? null;
      if (collapseId) {
        mutated =
          dropQueuedWhere(
            (queued) =>
              queued.deviceHash === deviceHash &&
              queued.appId === appId &&
              queued.collapseId === collapseId,
            "dropped",
            "MessageDropped",
            "Superseded by a newer message with the same collapseId.",
          ) || mutated;
      }

      const queuedForDeviceApp = state.queue.filter(
        (queued) => queued.deviceHash === deviceHash && queued.appId === appId,
      ).length;
      if (queuedForDeviceApp >= config.maxQueuePerDeviceApp) {
        tickets.push(
          ticketError("Device queue is full.", "MessageRateExceeded"),
        );
        continue;
      }

      const ttlSeconds = Math.min(
        message.ttl ?? config.defaultTtlSeconds,
        config.maxTtlSeconds,
      );
      let expiresAt = nowMs + ttlSeconds * 1000;
      if (message.expiration !== undefined) {
        expiresAt = Math.min(expiresAt, message.expiration * 1000);
      }
      const ttlZero = ttlSeconds === 0 && message.expiration === undefined;
      if (ttlZero && hasActiveWaiter(deviceHash, appId)) {
        // Deliver-now-or-drop, and the device is listening: give it a short
        // grace window to ack.
        expiresAt = nowMs + 60000;
      }

      const id = randomUUID();
      const receipt = {
        id,
        deviceHash,
        appId,
        status: "queued",
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      state.receipts[id] = receipt;
      if (dedupeHash) state.dedupe[dedupeHash] = { ticketId: id, createdAt: nowMs };
      mutated = true;

      if (expiresAt <= nowMs) {
        receipt.status = "expired";
        receipt.error = "MessageExpired";
        receipt.message =
          "Message expired before delivery (ttl 0 with no device listening, or past expiration).";
        tickets.push({ status: "ok", id });
        continue;
      }

      const queued = { id, deviceHash, appId, expoTokenHash: tokenHash };
      for (const field of MESSAGE_FIELDS) {
        if (message[field] !== undefined) queued[field] = message[field];
      }
      if (collapseId) queued.collapseId = collapseId;
      queued.seq = ++state.seq;
      queued.createdAt = nowMs;
      queued.expiresAt = expiresAt;
      queued.deliveryCount = 0;
      state.queue.push(queued);
      wakeDevice(deviceHash);
      tickets.push({ status: "ok", id });
    }

    if (mutated) store.save();
    const ok = tickets.filter((ticket) => ticket.status === "ok").length;
    log("push_send", { tickets: tickets.length, ok, errors: tickets.length - ok });
    return sendJson(res, 200, { data: tickets });
  }

  async function handleReceipts(req, res) {
    const sender = authenticateSender(req);
    if (sender?.misconfigured) {
      return sendError(
        res,
        503,
        "NOT_CONFIGURED",
        "Sender authentication is not configured on this relay.",
      );
    }
    if (!sender) {
      return sendError(res, 401, "UNAUTHORIZED", "Invalid or missing sender key.");
    }
    const body = await readJsonBody(req, config.maxBodyBytes);
    const ids = isPlainObject(body) ? body.ids : null;
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some((id) => typeof id !== "string")) {
      return sendError(res, 400, "VALIDATION_ERROR", "Provide { ids: string[] } (max 1000).");
    }
    sweep();
    const data = {};
    for (const id of ids) {
      const receipt = state.receipts[id];
      // Unknown, still-queued, or another app's receipt: absent, matching
      // Expo's "receipt not ready / not found" shape. Senders retry later.
      if (!receipt || receipt.status === "queued") continue;
      if (!senderMayAccess(sender, receipt.appId)) continue;
      if (receipt.status === "acked") {
        data[id] = { status: "ok" };
      } else {
        data[id] = {
          status: "error",
          message: receipt.message || "Delivery failed.",
          details: { error: receipt.error || "DeviceNotRegistered" },
        };
      }
    }
    return sendJson(res, 200, { data });
  }

  // ---- routing ------------------------------------------------------------

  async function handler(req, res) {
    try {
      const url = new URL(req.url, "http://relay.local");
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (path === "/healthz" && req.method === "GET") {
        return sendJson(res, 200, {
          status: "ok",
          service: "sevyn-push-relay",
          uptimeSeconds: Math.floor((now() - startedAt) / 1000),
          devices: Object.keys(state.devices).length,
          queued: state.queue.length,
          senderAuthConfigured: config.senderKeys.size > 0,
        });
      }
      if (path === "/" && req.method === "GET") {
        return sendJson(res, 200, {
          service: "sevyn-push-relay",
          endpoints: [
            "POST /register",
            "POST /poll",
            "POST /v1/devices/register",
            "GET|POST /v1/devices/poll",
            "POST /v1/devices/ack",
            "POST /v1/devices/unregister",
            "POST /--/api/v2/push/send",
            "POST /--/api/v2/push/getReceipts",
            "GET /healthz",
          ],
        });
      }
      if (path === "/register" && req.method === "POST") {
        return await handleCompatRegister(req, res);
      }
      if (path === "/poll" && req.method === "POST") {
        return await handleCompatPoll(req, res);
      }
      if (path === "/v1/devices/register" && req.method === "POST") {
        return await handleRegister(req, res);
      }
      if (path === "/v1/devices/poll" && (req.method === "GET" || req.method === "POST")) {
        return await handlePoll(req, res, url);
      }
      if (path === "/v1/devices/ack" && req.method === "POST") {
        return await handleAck(req, res);
      }
      if (
        (path === "/v1/devices/unregister" && req.method === "POST") ||
        (path === "/v1/devices" && req.method === "DELETE")
      ) {
        return await handleUnregister(req, res, url);
      }
      if (path === "/--/api/v2/push/send" && req.method === "POST") {
        return await handleSend(req, res);
      }
      if (
        (path === "/--/api/v2/push/getReceipts" || path === "/--/api/v2/push/receipts") &&
        req.method === "POST"
      ) {
        return await handleReceipts(req, res);
      }
      const knownPaths = new Set([
        "/healthz",
        "/",
        "/register",
        "/poll",
        "/v1/devices/register",
        "/v1/devices/poll",
        "/v1/devices/ack",
        "/v1/devices/unregister",
        "/v1/devices",
        "/--/api/v2/push/send",
        "/--/api/v2/push/getReceipts",
        "/--/api/v2/push/receipts",
      ]);
      if (knownPaths.has(path)) {
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed for this endpoint.");
      }
      return sendError(res, 404, "NOT_FOUND", "Unknown endpoint.");
    } catch (err) {
      if (res.writableEnded) return;
      const status = err.status || 500;
      if (status >= 500) log("request_failed", { error: String(err?.message || err) });
      return sendError(
        res,
        status,
        err.code || "INTERNAL_ERROR",
        status >= 500 ? "Internal error." : err.message,
      );
    }
  }

  function close() {
    for (const set of waiters.values()) {
      for (const waiter of [...set]) waiter.resolve();
    }
    waiters.clear();
    store.flush();
  }

  return { handler, sweep, close, state };
}
