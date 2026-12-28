import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Single-file JSON persistence. Deliberately boring: one process, in-memory
 * state, atomic replace (write tmp -> fsync -> rename) with mode 0600,
 * because queued payloads are user content. This is sized for Sevyn's
 * current scale (one KVM box); it is not a horizontally-scalable store.
 *
 * Only hashes of tokens/credentials are stored (see tokens.js). Message
 * payloads are stored verbatim so offline devices can receive them later.
 *
 * A corrupt state file fails startup loudly instead of being wiped.
 */

export function emptyState() {
  return {
    version: 1,
    seq: 0,
    // deviceHash -> { createdAt, lastSeenAt, platform, metadata,
    //                 apps: { [appId]: { expoTokenHash, registeredAt, lastSeenAt } } }
    devices: {},
    // [{ id, deviceHash, appId, title, body, data, ..., seq, createdAt, expiresAt }]
    queue: [],
    // ticketId -> { id, deviceHash, appId, status, error, message, createdAt, updatedAt }
    receipts: {},
    // dedupeHash -> { ticketId, createdAt }
    dedupe: {},
  };
}

export class JsonStore {
  constructor(file) {
    this.file = file;
    this.state = emptyState();
    this.dirty = false;
    this.saveTimer = null;
  }

  load() {
    if (!existsSync(this.file)) {
      this.state = emptyState();
      return this.state;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (err) {
      throw new Error(
        `Push relay state file ${this.file} is unreadable/corrupt (${err.message}). ` +
          "Refusing to start and wipe it; inspect or restore it manually.",
      );
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.devices !== "object") {
      throw new Error(
        `Push relay state file ${this.file} has an unsupported shape/version. Refusing to start.`,
      );
    }
    this.state = { ...emptyState(), ...parsed };
    return this.state;
  }

  /** Synchronous durable save. Used before responding to register/send/ack. */
  save() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(this.state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    // Best-effort directory fsync so the rename itself is durable.
    try {
      const dirFd = openSync(dir, "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // Some filesystems don't support directory fsync; the rename stands.
    }
    this.dirty = false;
  }

  /** Debounced save for high-frequency, low-stakes mutations (lastSeen). */
  scheduleSave(delayMs = 250) {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.dirty) {
        try {
          this.save();
        } catch (err) {
          console.error(
            JSON.stringify({ event: "state_save_failed", error: String(err?.message || err) }),
          );
        }
      }
    }, delayMs);
    this.saveTimer.unref?.();
  }

  flush() {
    if (this.dirty || this.saveTimer) this.save();
  }
}
