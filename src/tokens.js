import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Token handling.
 *
 * Nothing secret is ever persisted in plaintext:
 *  - the device credential ("device token") is stored only as its SHA-256 hash;
 *  - the Expo-shaped push token handed to senders is stored only as its
 *    SHA-256 hash (lookup is by hash);
 *  - sender keys live only in the process environment and are compared by
 *    hash with a constant-time comparison.
 *
 * The Expo-shaped token is derived deterministically from the device
 * credential hash + app id, so a device re-registering with the same
 * credential gets the same push token back (no token churn on every boot),
 * while the derivation is one-way: knowing the push token reveals nothing
 * about the device credential.
 */

export function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function hashEquals(aHex, bHex) {
  const a = Buffer.from(String(aHex), "hex");
  const b = Buffer.from(String(bHex), "hex");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/** Constant-time check of a presented secret against a stored SHA-256 hex. */
export function secretMatchesHash(presented, storedHashHex) {
  if (typeof presented !== "string" || presented.length === 0) return false;
  return hashEquals(sha256Hex(presented), storedHashHex);
}

export function generateDeviceCredential() {
  return randomBytes(32).toString("base64url");
}

/**
 * ExponentPushToken[sevyn-<id>] — the `sevyn-` prefix is what lets a sender
 * backend (e.g. Tokrah's) route SevynOS tokens to this relay and real Expo
 * tokens to Expo, while still passing Expo token-format validation.
 */
export function deriveExpoToken(deviceCredentialHash, appId) {
  const digest = createHash("sha256")
    .update(`sevyn-expo-v1:${appId}:${deviceCredentialHash}`, "utf8")
    .digest("base64url");
  return `ExponentPushToken[sevyn-${digest.slice(0, 32)}]`;
}

const SEVYN_TOKEN_RE =
  /^(?:ExponentPushToken|ExpoPushToken)\[sevyn-([A-Za-z0-9_-]{16,64})\]$/;

/** Returns the canonical token string, or null if not a Sevyn relay token. */
export function parseSevynToken(token) {
  if (typeof token !== "string") return null;
  const match = SEVYN_TOKEN_RE.exec(token.trim());
  if (!match) return null;
  return `ExponentPushToken[sevyn-${match[1]}]`;
}

export function isSevynToken(token) {
  return parseSevynToken(token) !== null;
}

export function expoTokenHash(token) {
  const canonical = parseSevynToken(token);
  return canonical ? sha256Hex(canonical) : null;
}
