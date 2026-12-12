#!/usr/bin/env node
/**
 * Tests for the Spotify now-playing server (twitch-overlay/spotify/).
 * Runs the real server in DEMO mode (fake tracks, no Spotify account needed)
 * on a free port and exercises the HTTP surface.
 *
 *   node test/twitch-spotify.test.js
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const SERVER = path.join(__dirname, "..", "twitch-overlay", "spotify", "spotify-server.js");

let checks = 0;
const check = (name, fn) => {
  fn();
  checks += 1;
  console.log("  ok -", name);
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const waitFor = async (fn, timeoutMs = 8000) => {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for server");
    await new Promise((r) => setTimeout(r, 100));
  }
};

(async () => {
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spotify-test-"));
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      SPOTIFY_PORT: String(port),
      SPOTIFY_DEMO: "1",
      SPOTIFY_TOKENS_FILE: path.join(tmp, "tokens.json"),
      SPOTIFY_CONFIG_FILE: path.join(tmp, "config.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));

  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => {
      const r = await fetch(base + "/status");
      return r.ok;
    });

    const status = await (await fetch(base + "/status")).json();
    check("demo mode reports connected", () => {
      assert.equal(status.connected, true);
      assert.equal(status.demo, true);
    });

    const now = await (await fetch(base + "/api/now")).json();
    check("demo mode serves a fake track", () => {
      assert.equal(now.playing, true);
      assert.ok(now.title);
      assert.ok(Array.isArray(now.artists) && now.artists.length > 0);
      assert.ok(now.durationMs > 0);
      assert.ok(Number.isFinite(now.progressMs));
    });

    const overlay = await (await fetch(base + "/")).text();
    check("overlay page is served at /", () => {
      assert.ok(overlay.includes("now playing") || overlay.includes("Now playing"));
      assert.ok(overlay.includes("/events"));
    });

    const login = await fetch(base + "/login");
    check("login in demo mode explains itself instead of redirecting", async () => {
      assert.equal(login.status, 200);
      const body = await login.text();
      assert.ok(body.includes("Demo mode"));
    });

    // SSE: connect, expect an immediate state frame
    const sse = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no SSE frame")), 5000);
      fetch(base + "/events")
        .then((r) => {
          assert.equal(r.headers.get("content-type"), "text/event-stream");
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          const pump = () =>
            reader.read().then(({ done, value }) => {
              if (done) return;
              buf += dec.decode(value, { stream: true });
              const m = buf.match(/data: (.+)\n/);
              if (m) {
                clearTimeout(timer);
                resolve(JSON.parse(m[1]));
              } else {
                pump();
              }
            });
          pump();
        })
        .catch(reject);
    });
    check("SSE sends the current state on connect", () => {
      assert.equal(sse.connected, true);
      assert.ok(sse.title);
    });

    const missing = await fetch(base + "/nope");
    check("unknown routes 404", () => assert.equal(missing.status, 404));
  } finally {
    child.kill("SIGTERM");
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\ntwitch spotify: ${checks} checks passed`);
})().catch((err) => {
  console.error("twitch spotify: FAILED —", err.message);
  process.exit(1);
});
