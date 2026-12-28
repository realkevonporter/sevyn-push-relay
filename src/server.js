import { createServer } from "node:http";
import { createRelay } from "./app.js";
import { loadConfig } from "./config.js";
import { JsonStore } from "./store.js";

const config = loadConfig();
const store = new JsonStore(config.dataFile);
store.load();
const relay = createRelay({ config, store });

const server = createServer(relay.handler);
// Long-polls hold up to pollMaxTimeoutSeconds; keep sockets alive past that.
server.headersTimeout = 65000;
server.requestTimeout = 120000;
server.keepAliveTimeout = 65000;

const sweepTimer = setInterval(() => {
  try {
    relay.sweep();
  } catch (err) {
    console.error(
      JSON.stringify({ event: "sweep_failed", error: String(err?.message || err) }),
    );
  }
}, 60000);
sweepTimer.unref();

server.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      event: "listening",
      host: config.host,
      port: config.port,
      senderAuthConfigured: config.senderKeys.size > 0,
      devices: Object.keys(relay.state.devices).length,
      queued: relay.state.queue.length,
    }),
  );
  if (config.senderKeys.size === 0 && !config.allowUnauthenticatedSend) {
    console.error(
      JSON.stringify({
        event: "sender_auth_not_configured",
        message:
          "PUSH_RELAY_SENDER_KEYS is empty: send/receipts will return 503 (fail closed).",
      }),
    );
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ event: "shutdown", signal }));
  clearInterval(sweepTimer);
  relay.close(); // resolves long-polls, flushes state
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
