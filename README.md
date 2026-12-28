# sevyn-push-relay

Push notification relay for SevynOS. Node.js standard library only — zero
dependencies.

SevynOS devices have no APNs/FCM. This relay is the missing middle:

```
app backend (e.g. Tokrah)                SevynOS device daemon
        |                                          |
        |  POST /--/api/v2/push/send               |  POST /v1/devices/register
        |  (Expo-shaped, Bearer sender key)        |  -> ExponentPushToken[sevyn-...]
        v                                          |
  +--------------------------------------------------------------+
  |  sevyn-push-relay                                            |
  |  queue per device+app · TTL · collapse · dedupe · receipts   |
  +--------------------------------------------------------------+
        ^                                          |
        |  POST /--/api/v2/push/getReceipts        |  GET /v1/devices/poll (long-poll)
        |                                          |  POST /v1/devices/ack
```

Delivery is **at-least-once** on the `/v1` surface: poll returns queued
messages without deleting them; ack deletes them. Unacked messages are
redelivered on the next poll until they expire. Devices must dedupe by
message `id` if a notification must display exactly once. The compat
surface (`POST /register`, `POST /poll`, below) instead **drains**:
fetch + ack are atomic, so a notification is returned exactly once.

## Tokens

Registering returns `ExponentPushToken[sevyn-<32 chars>]`. The Expo shape is
deliberate: existing Expo push backends validate and store it unchanged, and
the `sevyn-` prefix lets a backend route SevynOS tokens to this relay and
real Expo tokens to Expo:

```js
const isSevynToken = (t) => /^ExponentPushToken\[sevyn-/.test(t);
// sevyn -> POST https://push.sevynos.org/--/api/v2/push/send  (Bearer <sender key>)
// other -> POST https://exp.host/--/api/v2/push/send           (Bearer <Expo access token>)
```

The token is derived one-way from the device credential + app id, so
re-registering with the same credential returns the same token (no churn on
every boot), and knowing the push token reveals nothing about the device
credential. Each app on a device gets a distinct token.

**Nothing secret is stored in plaintext.** The state file holds only SHA-256
hashes of device credentials and push tokens; sender keys live only in the
process environment and are compared by hash in constant time. Queued
message payloads *are* stored (offline delivery requires it) in a `0600`
state file — treat that file as user content.

## Device API (SevynOS daemon)

### `POST /v1/devices/register`

```json
{ "deviceToken": "<device-generated secret, >=32 random bytes, base64url>",
  "appId": "tokrah", "platform": "sevynos" }
```

`deviceToken` is the device credential: the device generates it once,
persists it in its own secure storage, and presents it as
`Authorization: Bearer <deviceToken>` for poll/ack/unregister. Response:

```json
{ "data": { "expoPushToken": "ExponentPushToken[sevyn-...]", "appId": "tokrah" } }
```

If `deviceToken` is omitted, the relay generates a credential and returns it
once as `data.deviceCredential`; the device must persist it (losing it means
a fresh registration and a new push token). `appId` defaults to `"default"`.

Re-register on every boot / network change: it refreshes `lastSeenAt`
(devices unseen for `PUSH_RELAY_DEVICE_STALE_DAYS`, default 90, are pruned
and their tokens start returning `DeviceNotRegistered`).

### `GET /v1/devices/poll?timeout=25&appId=tokrah` (or `POST` with JSON body)

Long-poll with `Authorization: Bearer <deviceToken>`. Returns immediately if
messages are queued, otherwise holds up to `timeout` seconds (default 25,
max 55) and wakes the instant a message arrives. Omit `appId` to receive
all apps' messages for the device in one poll. High-priority messages come
first, then FIFO.

```json
{ "data": { "messages": [
  { "id": "...", "appId": "tokrah", "title": "...", "body": "...",
    "data": {}, "priority": "high", "collapseId": "chat-1",
    "createdAt": "...", "expiresAt": "...", "deliveryCount": 1 }
], "serverTime": "..." } }
```

Client loop: poll → display → ack → poll again. On network error, back off
with jitter (e.g. 1s → 60s cap) and re-register before resuming.

### `POST /v1/devices/ack`

`{ "ids": ["..."] }` → `{ "data": { "acked": [...], "unknown": [...] } }`.
Idempotent: re-acking an acked id reports it under `acked`.

### `POST /v1/devices/unregister`

Bearer device credential, optional `{ "appId": "tokrah" }` to drop one app
only; without it the whole device is removed. Queued messages' receipts
become `DeviceNotRegistered`, so senders prune the token. (`DELETE
/v1/devices` is an alias.)

## Compat API (shipped SevynOS client)

The SevynOS client merged in PR #863 speaks a simpler contract. These
endpoints share the same device registry and deterministic token derivation
as `/v1` — `deviceToken` is the device credential, and registering the same
`deviceToken` + `appId` on either surface returns the identical
`ExponentPushToken[sevyn-...]`. Errors are `{ "ok": false, "code": "...",
"error": "..." }` with a 4xx status.

### `POST /register`

```json
{ "appId": "tokrah", "deviceToken": "<device credential>", "platform": "sevyn" }
→ { "ok": true, "expoPushToken": "ExponentPushToken[sevyn-...]", "appId": "tokrah" }
```

`deviceToken` is required (16–512 chars); unlike `/v1` there is no
server-generated-credential mode. Re-registering is idempotent and returns
the same token. The registration rate limit and optional
`PUSH_RELAY_REGISTRATION_KEY` apply here too.

### `POST /poll`

```json
{ "appId": "tokrah", "deviceToken": "<device credential>" }
→ { "ok": true, "notifications": [
    { "id": "...", "title": "...", "body": "...",
      "dataB64": "<base64 of the UTF-8 JSON encoding of data>",
      "data": {}, "ts": 1735689600000 } ] }
```

**Drain semantics:** fetch + ack happen atomically and are persisted before
the response is sent, so a drained notification is never returned again —
by `/poll` or `/v1` — even across a relay restart, and its sender receipt
becomes `ok`. This is at-most-once: if the response is lost in transit the
notification is gone (the `/v1` poll+ack loop remains at-least-once for
clients that need it). `title`/`body` default to `""`, `data` to `{}`,
`ts` is the enqueue time in epoch milliseconds. Omit `appId` to drain all
of the device's apps; optional `limit` (default 50, max 100) caps the
batch, high-priority first, then FIFO. An unknown `deviceToken`, or an
`appId` never registered for that device, returns `401` with `ok: false` —
re-register via `POST /register` (same token) and poll again.

## Sender API (Expo-compatible)

Both endpoints require `Authorization: Bearer <sender key>` — the same shape
as an Expo access token. Keys can be scoped per app (see Configuration); a
scoped key used for another app's token gets `MismatchedSenderId`. With no
keys configured the relay **fails closed**: send/receipts return `503`.

### `POST /--/api/v2/push/send`

Single message object or array (max 100 after expanding `to` arrays), same
fields as Expo: `to`, `title`, `subtitle`, `body`, `data`, `sound`, `badge`,
`channelId`, `categoryId`, `priority` (`default|normal|high`), `ttl`
(seconds), `expiration` (unix seconds), `mutableContent`,
`_contentAvailable`, `displayInForeground`. Message limit 4096 bytes
(`MessageTooBig`), per Expo.

Extensions (ignored by Expo, honored here):

- `collapseId` (aliases `collapseKey`, `collapse_key`): a newer queued
  message with the same collapse id for the same device+app supersedes the
  older one.
- `dedupeKey` (alias `idempotencyKey`, or an `Idempotency-Key` header):
  retrying a send with the same key returns the original ticket id and does
  not enqueue a duplicate (24h window by default).

TTL: default 7 days, max 28 days (clamped). `ttl: 0` is deliver-now-or-drop:
delivered only if the device is actively long-polling (with a 60s ack grace),
otherwise it expires immediately.

Response is Expo's ticket array, HTTP 200 even with per-message errors:

```json
{ "data": [
  { "status": "ok", "id": "..." },
  { "status": "error", "message": "...", "details": { "error": "DeviceNotRegistered" } }
] }
```

Error codes: `DeviceNotRegistered` (unknown/stale/unregistered token, or a
non-`sevyn-` token misrouted here — prune it), `MismatchedSenderId`,
`MessageTooBig`, `MessageRateExceeded` (device queue full),
`ValidationError` (extension). Request-level failures (bad JSON, batch too
large, rate limit) use Expo's `{ "errors": [{ "code", "message" }] }`
envelope with a 4xx status.

### `POST /--/api/v2/push/getReceipts`

`{ "ids": ["..."] }` (max 1000) → `{ "data": { "<id>": { "status": "ok" } } }`.

**Divergence from Expo, deliberately:** a receipt is `ok` only after the
device **acks** (Expo's `ok` means APNs/FCM accepted it). While a message is
queued/unacked the id is **absent** from `data` — Expo's "not ready yet"
shape — so senders should retry later, as they already do. Terminal errors:
`DeviceNotRegistered`, plus two extension codes: `MessageExpired` (TTL ran
out before ack) and `MessageDropped` (superseded via `collapseId`). Receipts
are retained 7 days by default. `/--/api/v2/push/receipts` is an alias.

### `GET /healthz`

`{ "status": "ok", "devices": n, "queued": n, "senderAuthConfigured": bool, ... }`
— counts only, no token material.

## Configuration

Environment variables only; see `.env.example`. Highlights:

| Variable | Default | Meaning |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `8791` | Bind address. Keep loopback; Caddy fronts it. |
| `PUSH_RELAY_DATA_FILE` | `./data/state.json` | State file (atomic replace, `0600`). |
| `PUSH_RELAY_SENDER_KEYS` | *(empty → 503)* | Comma list (unscoped) or JSON `{"tokrah":"<key>"}` (app-scoped). |
| `PUSH_RELAY_ALLOW_UNAUTHENTICATED_SEND` | off | Local dev only. Never in production. |
| `PUSH_RELAY_DEFAULT_TTL_SECONDS` | `604800` (7d) | When a message sets no `ttl`. |
| `PUSH_RELAY_MAX_QUEUE_PER_DEVICE` | `100` | Per device+app queue cap. |
| `PUSH_RELAY_DEVICE_STALE_DAYS` | `90` | Prune devices unseen this long. |
| `PUSH_RELAY_SEND_RATE_PER_MINUTE` | `600` | Per sender key. |
| `PUSH_RELAY_REGISTER_RATE_PER_MINUTE` | `120` | Per source IP. |

Generate sender keys with `openssl rand -hex 32`. One key per sending
backend, scoped to its appId.

## Run locally

```sh
PUSH_RELAY_SENDER_KEYS='{"tokrah":"dev-key-0123456789"}' npm start
npm test   # 34 tests, node:test, no dependencies to install
```

## Deploy (KVM box)

Target: `45.77.162.169`, Node 24, Caddy in front, relay on
`127.0.0.1:8791`, code at `/opt/sevyn-push-relay`, running as user
`sevyn-push`, public name `push.sevynos.org`.

1. **DNS first:** create A record `push.sevynos.org → 45.77.162.169`.
   Caddy cannot get a certificate until it resolves.
2. Create the user and directories:
   ```sh
   useradd --system --home /opt/sevyn-push-relay --shell /usr/sbin/nologin sevyn-push
   mkdir -p /opt/sevyn-push-relay /etc/sevyn-push-relay
   ```
3. Copy this repo to `/opt/sevyn-push-relay` (owned by root or `sevyn-push`;
   the service only reads its code). No `npm install` — zero dependencies.
4. Write `/etc/sevyn-push-relay/env` from `.env.example` with a real
   generated sender key, `PUSH_RELAY_DATA_FILE=/var/lib/sevyn-push-relay/state.json`,
   mode `0600`. **The sender key is a secret: it goes in this file and in the
   sending backend's secret store, nowhere else — not in git, not in chat.**
5. Install the unit: `cp deploy/sevyn-push-relay.service /etc/systemd/system/`
   (verify `command -v node` matches `ExecStart`), then
   `systemctl daemon-reload && systemctl enable --now sevyn-push-relay`.
6. Add `deploy/Caddyfile.snippet` to the Caddyfile and reload Caddy.
7. Verify:
   ```sh
   curl -s http://127.0.0.1:8791/healthz
   curl -s https://push.sevynos.org/healthz
   journalctl -u sevyn-push-relay -f
   ```
8. Point the sending backend at it: route `ExponentPushToken[sevyn-...]`
   tokens to `https://push.sevynos.org/--/api/v2/push/send` with the sender
   key as Bearer; keep real Expo tokens going to Expo. Do the same split for
   `getReceipts`, and prune tokens on `DeviceNotRegistered` exactly as with
   Expo receipts.

Backups: the state file is the whole database. Snapshot
`/var/lib/sevyn-push-relay/state.json` with the box's normal backup; losing
it means devices re-register (same tokens, since derivation is
deterministic) and queued messages are dropped.

## Design limits (honest list)

- **Single process, single box.** In-memory state + one JSON file, saved
  synchronously on register/send/ack. Right-sized for Sevyn's current scale;
  horizontal scaling would need a real database and a shared wake-up bus.
- **Polling, not a persistent socket.** Long-poll wake-up is immediate while
  the device holds a poll open; a device that is asleep/offline gets queued
  delivery on next poll, bounded by TTL. There is no APNs-style wake radio —
  on SevynOS hardware the daemon owns that policy.
- **Registration is open** (rate-limited per IP). Anyone can register a
  device credential and receive a token, but they can only receive pushes
  addressed to that token, and sending requires a sender key. Optional
  `PUSH_RELAY_REGISTRATION_KEY` adds friction if a private channel exists to
  distribute it; a key embedded in an open-source client is not a secret.
- Payloads are stored in plaintext in the state file (hashed tokens, `0600`,
  hardened systemd unit). End-to-end encrypted payloads are the app's job:
  put ciphertext in `data` if the content is sensitive.
