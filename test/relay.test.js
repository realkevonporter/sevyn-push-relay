import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createRelay } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { JsonStore } from "../src/store.js";

const SENDER_KEY = "test-sender-key-0123456789abcdef";
const DEVICE_TOKEN = "device-credential-0123456789abcdef0123456789";

let ctx;

async function startRelay({ env = {}, now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sevyn-push-relay-"));
  const dataFile = join(dir, "state.json");
  const config = loadConfig({
    PUSH_RELAY_DATA_FILE: dataFile,
    PUSH_RELAY_SENDER_KEYS: JSON.stringify({ tokrah: SENDER_KEY }),
    ...env,
  });
  const store = new JsonStore(dataFile);
  store.load();
  const relay = createRelay({ config, store, now, logger: () => {} });
  const server = createServer(relay.handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { dir, dataFile, config, store, relay, server, base };
}

async function stopRelay(c) {
  c.relay.close();
  await new Promise((resolve) => c.server.close(resolve));
  rmSync(c.dir, { recursive: true, force: true });
}

beforeEach(async () => {
  ctx = await startRelay();
});
afterEach(async () => {
  await stopRelay(ctx);
});

async function req(c, path, { method = "POST", token, body, headers = {} } = {}) {
  const res = await fetch(`${c.base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // leave null; assertions on status/text will surface it
  }
  return { status: res.status, json, text };
}

async function register(c, overrides = {}) {
  const res = await req(c, "/v1/devices/register", {
    body: { deviceToken: DEVICE_TOKEN, appId: "tokrah", platform: "sevynos", ...overrides },
  });
  assert.equal(res.status, 200, res.text);
  return res.json.data;
}

async function send(c, message, token = SENDER_KEY) {
  return req(c, "/--/api/v2/push/send", { token, body: message });
}

test("register returns an ExponentPushToken[sevyn-...] and is deterministic per app", async () => {
  const first = await register(ctx);
  assert.match(first.expoPushToken, /^ExponentPushToken\[sevyn-[A-Za-z0-9_-]{32}\]$/);
  assert.equal(first.appId, "tokrah");
  assert.equal(first.deviceCredential, undefined);

  const again = await register(ctx);
  assert.equal(again.expoPushToken, first.expoPushToken);

  const otherApp = await register(ctx, { appId: "messages" });
  assert.notEqual(otherApp.expoPushToken, first.expoPushToken);
});

test("register without a deviceToken generates a credential returned once", async () => {
  const res = await req(ctx, "/v1/devices/register", { body: { appId: "tokrah" } });
  assert.equal(res.status, 200);
  assert.ok(res.json.data.deviceCredential.length >= 32);
  assert.match(res.json.data.expoPushToken, /^ExponentPushToken\[sevyn-/);

  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: res.json.data.deviceCredential,
  });
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.json.data.messages, []);
});

test("register rejects short device tokens and bad appIds", async () => {
  const short = await req(ctx, "/v1/devices/register", {
    body: { deviceToken: "short", appId: "tokrah" },
  });
  assert.equal(short.status, 400);
  const badApp = await req(ctx, "/v1/devices/register", {
    body: { deviceToken: DEVICE_TOKEN, appId: "bad app!" },
  });
  assert.equal(badApp.status, 400);
});

test("full flow: send -> poll -> redeliver until ack -> receipt ok", async () => {
  const { expoPushToken } = await register(ctx);

  const sent = await send(ctx, {
    to: expoPushToken,
    title: "Hello",
    body: "World",
    data: { chatId: "42" },
    sound: "default",
    priority: "high",
  });
  assert.equal(sent.status, 200, sent.text);
  const [ticket] = sent.json.data;
  assert.equal(ticket.status, "ok");
  assert.ok(ticket.id);

  // Receipt is absent (not ready) before ack, Expo-style.
  const early = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: SENDER_KEY,
    body: { ids: [ticket.id] },
  });
  assert.deepEqual(early.json.data, {});

  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.equal(poll.status, 200);
  assert.equal(poll.json.data.messages.length, 1);
  const message = poll.json.data.messages[0];
  assert.equal(message.id, ticket.id);
  assert.equal(message.title, "Hello");
  assert.equal(message.body, "World");
  assert.deepEqual(message.data, { chatId: "42" });
  assert.equal(message.appId, "tokrah");
  assert.equal(message.deviceHash, undefined);

  // At-least-once: unacked message is redelivered.
  const repoll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.equal(repoll.json.data.messages.length, 1);
  assert.equal(repoll.json.data.messages[0].deliveryCount, 2);

  const ack = await req(ctx, "/v1/devices/ack", {
    token: DEVICE_TOKEN,
    body: { ids: [ticket.id] },
  });
  assert.deepEqual(ack.json.data, { acked: [ticket.id], unknown: [] });

  // Idempotent re-ack.
  const reack = await req(ctx, "/v1/devices/ack", {
    token: DEVICE_TOKEN,
    body: { ids: [ticket.id, "nope"] },
  });
  assert.deepEqual(reack.json.data, { acked: [ticket.id], unknown: ["nope"] });

  const after = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.deepEqual(after.json.data.messages, []);

  const receipt = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: SENDER_KEY,
    body: { ids: [ticket.id, "unknown-id"] },
  });
  assert.deepEqual(receipt.json.data, { [ticket.id]: { status: "ok" } });
});

test("long-poll wakes when a message is sent", async () => {
  const { expoPushToken } = await register(ctx);
  const polling = req(ctx, "/v1/devices/poll?timeout=5", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await send(ctx, { to: expoPushToken, title: "wake up" });
  const poll = await polling;
  assert.equal(poll.status, 200);
  assert.equal(poll.json.data.messages.length, 1);
  assert.equal(poll.json.data.messages[0].title, "wake up");
});

test("send requires a valid sender key; receipts too", async () => {
  const { expoPushToken } = await register(ctx);
  assert.equal((await send(ctx, { to: expoPushToken }, null)).status, 401);
  assert.equal((await send(ctx, { to: expoPushToken }, "wrong-key")).status, 401);
  const receipts = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: "wrong-key",
    body: { ids: [] },
  });
  assert.equal(receipts.status, 401);
});

test("send fails closed (503) when no sender keys are configured", async () => {
  const bare = await startRelay({ env: { PUSH_RELAY_SENDER_KEYS: "" } });
  try {
    const { expoPushToken } = await register(bare);
    const res = await send(bare, { to: expoPushToken, title: "x" });
    assert.equal(res.status, 503);
    const health = await req(bare, "/healthz", { method: "GET" });
    assert.equal(health.json.senderAuthConfigured, false);
  } finally {
    await stopRelay(bare);
  }
});

test("scoped sender key cannot push to another app's token (MismatchedSenderId)", async () => {
  const { expoPushToken } = await register(ctx, { appId: "messages" });
  const res = await send(ctx, { to: expoPushToken, title: "x" });
  assert.equal(res.status, 200);
  assert.equal(res.json.data[0].status, "error");
  assert.equal(res.json.data[0].details.error, "MismatchedSenderId");
});

test("unknown and non-sevyn tokens get DeviceNotRegistered tickets", async () => {
  await register(ctx);
  const res = await send(ctx, [
    { to: "ExponentPushToken[sevyn-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA]", title: "x" },
    { to: "ExponentPushToken[realExpoToken1234567890]", title: "x" },
    { to: "garbage", title: "x" },
  ]);
  assert.equal(res.status, 200);
  for (const ticket of res.json.data) {
    assert.equal(ticket.status, "error");
    assert.equal(ticket.details.error, "DeviceNotRegistered");
  }
});

test("batch send expands `to` arrays and preserves ticket order", async () => {
  const a = await register(ctx);
  const b = await req(ctx, "/v1/devices/register", {
    body: { deviceToken: "another-device-credential-0123456789", appId: "tokrah" },
  });
  const res = await send(ctx, [
    { to: [a.expoPushToken, b.json.data.expoPushToken], title: "both" },
    { to: a.expoPushToken, title: "just a" },
  ]);
  assert.equal(res.json.data.length, 3);
  assert.ok(res.json.data.every((ticket) => ticket.status === "ok"));
  assert.equal(new Set(res.json.data.map((t) => t.id)).size, 3);
});

test("batch over the Expo limit is a request-level 400", async () => {
  const { expoPushToken } = await register(ctx);
  const res = await send(
    ctx,
    Array.from({ length: 101 }, () => ({ to: expoPushToken, title: "x" })),
  );
  assert.equal(res.status, 400);
});

test("oversized message gets MessageTooBig; invalid fields get ValidationError", async () => {
  const { expoPushToken } = await register(ctx);
  const big = await send(ctx, { to: expoPushToken, body: "x".repeat(5000) });
  assert.equal(big.json.data[0].details.error, "MessageTooBig");
  const bad = await send(ctx, { to: expoPushToken, priority: "urgent" });
  assert.equal(bad.json.data[0].details.error, "ValidationError");
});

test("collapseId supersedes the queued message; its receipt says MessageDropped", async () => {
  const { expoPushToken } = await register(ctx);
  const first = await send(ctx, { to: expoPushToken, title: "old", collapseId: "chat-1" });
  const second = await send(ctx, { to: expoPushToken, title: "new", collapseId: "chat-1" });
  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.equal(poll.json.data.messages.length, 1);
  assert.equal(poll.json.data.messages[0].title, "new");

  const receipts = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: SENDER_KEY,
    body: { ids: [first.json.data[0].id, second.json.data[0].id] },
  });
  assert.equal(
    receipts.json.data[first.json.data[0].id].details.error,
    "MessageDropped",
  );
  assert.equal(receipts.json.data[second.json.data[0].id], undefined);
});

test("dedupeKey returns the original ticket and enqueues once", async () => {
  const { expoPushToken } = await register(ctx);
  const message = { to: expoPushToken, title: "once", dedupeKey: "msg-123" };
  const first = await send(ctx, message);
  const retry = await send(ctx, message);
  assert.equal(retry.json.data[0].id, first.json.data[0].id);
  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.equal(poll.json.data.messages.length, 1);

  // Idempotency-Key header works too.
  const headerMessage = { to: expoPushToken, title: "header once" };
  const h1 = await req(ctx, "/--/api/v2/push/send", {
    token: SENDER_KEY,
    body: headerMessage,
    headers: { "idempotency-key": "hdr-1" },
  });
  const h2 = await req(ctx, "/--/api/v2/push/send", {
    token: SENDER_KEY,
    body: headerMessage,
    headers: { "idempotency-key": "hdr-1" },
  });
  assert.equal(h2.json.data[0].id, h1.json.data[0].id);
});

test("ttl 0 with nobody listening expires; receipt says MessageExpired", async () => {
  const { expoPushToken } = await register(ctx);
  const res = await send(ctx, { to: expoPushToken, title: "now or never", ttl: 0 });
  assert.equal(res.json.data[0].status, "ok");
  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.deepEqual(poll.json.data.messages, []);
  const receipts = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: SENDER_KEY,
    body: { ids: [res.json.data[0].id] },
  });
  assert.equal(receipts.json.data[res.json.data[0].id].details.error, "MessageExpired");
});

test("ttl 0 while the device is long-polling is delivered", async () => {
  const { expoPushToken } = await register(ctx);
  const polling = req(ctx, "/v1/devices/poll?timeout=5", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await send(ctx, { to: expoPushToken, title: "instant", ttl: 0 });
  const poll = await polling;
  assert.equal(poll.json.data.messages.length, 1);
  assert.equal(poll.json.data.messages[0].title, "instant");
});

test("messages expire after their TTL (injected clock)", async () => {
  let nowMs = Date.now();
  const clocked = await startRelay({ now: () => nowMs });
  try {
    const { expoPushToken } = await register(clocked);
    const res = await send(clocked, { to: expoPushToken, title: "short", ttl: 60 });
    nowMs += 61_000;
    const poll = await req(clocked, "/v1/devices/poll?timeout=0", {
      method: "GET",
      token: DEVICE_TOKEN,
    });
    assert.deepEqual(poll.json.data.messages, []);
    const receipts = await req(clocked, "/--/api/v2/push/getReceipts", {
      token: SENDER_KEY,
      body: { ids: [res.json.data[0].id] },
    });
    assert.equal(
      receipts.json.data[res.json.data[0].id].details.error,
      "MessageExpired",
    );
  } finally {
    await stopRelay(clocked);
  }
});

test("stale devices are pruned and then report DeviceNotRegistered", async () => {
  let nowMs = Date.now();
  const clocked = await startRelay({ now: () => nowMs });
  try {
    const { expoPushToken } = await register(clocked);
    nowMs += 91 * 86400000;
    const res = await send(clocked, { to: expoPushToken, title: "anyone there?" });
    assert.equal(res.json.data[0].details.error, "DeviceNotRegistered");
  } finally {
    await stopRelay(clocked);
  }
});

test("unregister kills the token; queued receipts say DeviceNotRegistered", async () => {
  const { expoPushToken } = await register(ctx);
  const sent = await send(ctx, { to: expoPushToken, title: "queued" });
  const unreg = await req(ctx, "/v1/devices/unregister", {
    token: DEVICE_TOKEN,
    body: {},
  });
  assert.equal(unreg.status, 200);

  const after = await send(ctx, { to: expoPushToken, title: "hello?" });
  assert.equal(after.json.data[0].details.error, "DeviceNotRegistered");

  const receipts = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: SENDER_KEY,
    body: { ids: [sent.json.data[0].id] },
  });
  assert.equal(
    receipts.json.data[sent.json.data[0].id].details.error,
    "DeviceNotRegistered",
  );

  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.equal(poll.status, 401);
});

test("poll/ack reject unknown device credentials", async () => {
  await register(ctx);
  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: "not-a-device-credential-0123456789",
  });
  assert.equal(poll.status, 401);
  const ack = await req(ctx, "/v1/devices/ack", {
    token: "not-a-device-credential-0123456789",
    body: { ids: [] },
  });
  assert.equal(ack.status, 401);
});

test("queue cap returns MessageRateExceeded", async () => {
  const capped = await startRelay({ env: { PUSH_RELAY_MAX_QUEUE_PER_DEVICE: "2" } });
  try {
    const { expoPushToken } = await register(capped);
    await send(capped, { to: expoPushToken, title: "1" });
    await send(capped, { to: expoPushToken, title: "2" });
    const third = await send(capped, { to: expoPushToken, title: "3" });
    assert.equal(third.json.data[0].details.error, "MessageRateExceeded");
  } finally {
    await stopRelay(capped);
  }
});

test("sender rate limit returns 429", async () => {
  const limited = await startRelay({ env: { PUSH_RELAY_SEND_RATE_PER_MINUTE: "2" } });
  try {
    const { expoPushToken } = await register(limited);
    assert.equal((await send(limited, { to: expoPushToken, title: "1" })).status, 200);
    assert.equal((await send(limited, { to: expoPushToken, title: "2" })).status, 200);
    assert.equal((await send(limited, { to: expoPushToken, title: "3" })).status, 429);
  } finally {
    await stopRelay(limited);
  }
});

test("state persists across restart and stores no raw tokens or keys", async () => {
  const { expoPushToken } = await register(ctx);
  const sent = await send(ctx, { to: expoPushToken, title: "durable", body: "payload" });
  assert.equal(sent.json.data[0].status, "ok");

  const onDisk = readFileSync(ctx.dataFile, "utf8");
  assert.ok(!onDisk.includes(DEVICE_TOKEN), "device credential must not be stored raw");
  assert.ok(!onDisk.includes(expoPushToken), "expo token must not be stored raw");
  assert.ok(!onDisk.includes(SENDER_KEY), "sender key must not be stored");

  // Restart against the same data file.
  const { dataFile, dir } = ctx;
  ctx.relay.close();
  await new Promise((resolve) => ctx.server.close(resolve));
  const config = loadConfig({
    PUSH_RELAY_DATA_FILE: dataFile,
    PUSH_RELAY_SENDER_KEYS: JSON.stringify({ tokrah: SENDER_KEY }),
  });
  const store = new JsonStore(dataFile);
  store.load();
  const relay = createRelay({ config, store, logger: () => {} });
  const server = createServer(relay.handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  ctx = { dir, dataFile, config, store, relay, server, base: `http://127.0.0.1:${server.address().port}` };

  const poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.equal(poll.json.data.messages.length, 1);
  assert.equal(poll.json.data.messages[0].title, "durable");
  // Re-registering after restart returns the same token.
  const again = await register(ctx);
  assert.equal(again.expoPushToken, expoPushToken);
});

test("healthz and unknown routes", async () => {
  const health = await req(ctx, "/healthz", { method: "GET" });
  assert.equal(health.status, 200);
  assert.equal(health.json.status, "ok");
  assert.equal(health.json.senderAuthConfigured, true);
  const missing = await req(ctx, "/nope", { method: "GET" });
  assert.equal(missing.status, 404);
  const wrongMethod = await req(ctx, "/--/api/v2/push/send", { method: "GET" });
  assert.equal(wrongMethod.status, 405);
});

test("invalid JSON is a 400, oversized body is a 413", async () => {
  const bad = await fetch(`${ctx.base}/--/api/v2/push/send`, {
    method: "POST",
    headers: { authorization: `Bearer ${SENDER_KEY}`, "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(bad.status, 400);
  const huge = await fetch(`${ctx.base}/--/api/v2/push/send`, {
    method: "POST",
    headers: { authorization: `Bearer ${SENDER_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ to: "x", body: "y".repeat(1100000) }),
  });
  assert.equal(huge.status, 413);
});

// ---- compat surface (SevynOS client, PR #863): POST /register, POST /poll ----

async function compatRegister(c, overrides = {}) {
  return req(c, "/register", {
    body: { appId: "tokrah", deviceToken: DEVICE_TOKEN, platform: "sevyn", ...overrides },
  });
}

async function compatPoll(c, overrides = {}) {
  return req(c, "/poll", {
    body: { appId: "tokrah", deviceToken: DEVICE_TOKEN, ...overrides },
  });
}

test("compat register returns { ok, expoPushToken } deterministically, matching /v1", async () => {
  const first = await compatRegister(ctx);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.ok, true);
  assert.match(first.json.expoPushToken, /^ExponentPushToken\[sevyn-[A-Za-z0-9_-]{32}\]$/);

  const again = await compatRegister(ctx);
  assert.equal(again.json.ok, true);
  assert.equal(again.json.expoPushToken, first.json.expoPushToken);

  // Same device credential + app via /v1 yields the identical token:
  // the two surfaces share one registry and one derivation.
  const v1 = await register(ctx);
  assert.equal(v1.expoPushToken, first.json.expoPushToken);

  const otherApp = await compatRegister(ctx, { appId: "messages" });
  assert.equal(otherApp.json.ok, true);
  assert.notEqual(otherApp.json.expoPushToken, first.json.expoPushToken);
});

test("compat register rejects missing/short deviceToken and bad appId with ok:false", async () => {
  const missing = await req(ctx, "/register", { body: { appId: "tokrah", platform: "sevyn" } });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.ok, false);

  const short = await compatRegister(ctx, { deviceToken: "short" });
  assert.equal(short.status, 400);
  assert.equal(short.json.ok, false);

  const badApp = await compatRegister(ctx, { appId: "bad app!" });
  assert.equal(badApp.status, 400);
  assert.equal(badApp.json.ok, false);
});

test("compat flow: Expo send -> poll drains once -> second poll empty, dataB64 roundtrips", async () => {
  const { json: registered } = await compatRegister(ctx);
  const data = { chatId: "42", nested: { deep: [1, 2, 3] }, text: "héllo ✓" };
  const before = Date.now();
  const sent = await send(ctx, {
    to: registered.expoPushToken,
    title: "Hello",
    body: "World",
    data,
    priority: "high",
  });
  assert.equal(sent.status, 200, sent.text);
  const [ticket] = sent.json.data;
  assert.equal(ticket.status, "ok");

  const poll = await compatPoll(ctx);
  assert.equal(poll.status, 200, poll.text);
  assert.equal(poll.json.ok, true);
  assert.equal(poll.json.notifications.length, 1);
  const [notification] = poll.json.notifications;
  assert.deepEqual(Object.keys(notification).sort(), ["body", "data", "dataB64", "id", "title", "ts"]);
  assert.equal(notification.id, ticket.id);
  assert.equal(notification.title, "Hello");
  assert.equal(notification.body, "World");
  assert.deepEqual(notification.data, data);
  // dataB64 is base64 of the UTF-8 JSON encoding of data.
  assert.deepEqual(
    JSON.parse(Buffer.from(notification.dataB64, "base64").toString("utf8")),
    data,
  );
  assert.equal(typeof notification.ts, "number");
  assert.ok(notification.ts >= before && notification.ts <= Date.now());

  // Drain semantics: never returned again, on either surface.
  const second = await compatPoll(ctx);
  assert.equal(second.json.ok, true);
  assert.deepEqual(second.json.notifications, []);
  const v1Poll = await req(ctx, "/v1/devices/poll?timeout=0", {
    method: "GET",
    token: DEVICE_TOKEN,
  });
  assert.deepEqual(v1Poll.json.data.messages, []);

  // The drain acked it: the sender's receipt is ok.
  const receipt = await req(ctx, "/--/api/v2/push/getReceipts", {
    token: SENDER_KEY,
    body: { ids: [ticket.id] },
  });
  assert.deepEqual(receipt.json.data, { [ticket.id]: { status: "ok" } });
});

test("compat poll defaults title/body to empty strings and data to {} (dataB64 of {})", async () => {
  const { json: registered } = await compatRegister(ctx);
  await send(ctx, { to: registered.expoPushToken });
  const poll = await compatPoll(ctx);
  assert.equal(poll.json.notifications.length, 1);
  const [notification] = poll.json.notifications;
  assert.equal(notification.title, "");
  assert.equal(notification.body, "");
  assert.deepEqual(notification.data, {});
  assert.equal(notification.dataB64, Buffer.from("{}", "utf8").toString("base64"));
});

test("compat poll on a registered device with nothing queued is ok and empty", async () => {
  await compatRegister(ctx);
  const poll = await compatPoll(ctx);
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.json, { ok: true, notifications: [] });
});

test("compat poll rejects unknown deviceToken and unregistered app with 401 ok:false", async () => {
  await compatRegister(ctx);
  const unknown = await compatPoll(ctx, { deviceToken: "not-a-device-credential-0123456789" });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.json.ok, false);

  const missing = await req(ctx, "/poll", { body: { appId: "tokrah" } });
  assert.equal(missing.status, 401);
  assert.equal(missing.json.ok, false);

  const wrongApp = await compatPoll(ctx, { appId: "messages" });
  assert.equal(wrongApp.status, 401);
  assert.equal(wrongApp.json.ok, false);
});

test("compat poll drains only the requested app, leaving other apps queued", async () => {
  const unscoped = await startRelay({
    env: { PUSH_RELAY_SENDER_KEYS: "unscoped-sender-key-0123456789" },
  });
  try {
    const tokrah = await compatRegister(unscoped);
    const messages = await compatRegister(unscoped, { appId: "messages" });
    await send(unscoped, { to: tokrah.json.expoPushToken, title: "for tokrah" }, "unscoped-sender-key-0123456789");
    await send(unscoped, { to: messages.json.expoPushToken, title: "for messages" }, "unscoped-sender-key-0123456789");

    const poll = await compatPoll(unscoped);
    assert.deepEqual(poll.json.notifications.map((n) => n.title), ["for tokrah"]);

    const other = await compatPoll(unscoped, { appId: "messages" });
    assert.deepEqual(other.json.notifications.map((n) => n.title), ["for messages"]);

    assert.deepEqual((await compatPoll(unscoped)).json.notifications, []);
    assert.deepEqual((await compatPoll(unscoped, { appId: "messages" })).json.notifications, []);
  } finally {
    await stopRelay(unscoped);
  }
});

test("concurrent compat polls drain a notification exactly once", async () => {
  const { json: registered } = await compatRegister(ctx);
  await send(ctx, { to: registered.expoPushToken, title: "only once" });
  const [a, b] = await Promise.all([compatPoll(ctx), compatPoll(ctx)]);
  assert.equal(a.json.ok, true);
  assert.equal(b.json.ok, true);
  assert.equal(a.json.notifications.length + b.json.notifications.length, 1);
  assert.deepEqual((await compatPoll(ctx)).json.notifications, []);
});

test("compat endpoints are POST-only", async () => {
  assert.equal((await req(ctx, "/register", { method: "GET" })).status, 405);
  assert.equal((await req(ctx, "/poll", { method: "GET" })).status, 405);
});
