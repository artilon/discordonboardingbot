#!/usr/bin/env node
/**
 * SPOTIFY NOW PLAYING — local server for the stream overlay.
 * ==========================================================================
 * Connects to YOUR Spotify account once (OAuth), then polls what you're
 * listening to and pushes it to the overlay page over Server-Sent Events.
 * Your stream can't hear Spotify, but viewers can see the track.
 *
 *   node twitch-overlay/spotify/spotify-server.js
 *
 * Setup (one time, ~3 minutes — see README.md for the full walkthrough):
 *   1. Create a free app at https://developer.spotify.com/dashboard
 *      and add this redirect URI:  http://127.0.0.1:7392/callback
 *   2. Copy spotify-config.json.example to spotify-config.json and paste
 *      in your Client ID and Client Secret.
 *   3. Open http://127.0.0.1:7392/login and approve. Done — the refresh
 *      token is saved to spotify-tokens.json, so you only do this once.
 *
 * OBS Browser Source ->  http://127.0.0.1:7392/   (not Local file)
 *
 * Endpoints:
 *   GET /              the overlay page (what OBS shows)
 *   GET /login         start the Spotify connect flow
 *   GET /callback      Spotify redirects here after you approve
 *   GET /api/now       current track as JSON (handy for testing)
 *   GET /status        { connected: true/false }
 *   GET /events        Server-Sent Events stream (what the overlay listens to)
 *
 * Env vars:
 *   SPOTIFY_PORT=7392          port to listen on
 *   SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET   (override the config file)
 *   SPOTIFY_REDIRECT_URI       must match the one in your Spotify dashboard
 *   SPOTIFY_DEMO=1             fake rotating tracks, no Spotify needed
 *                              (for previewing the overlay's look)
 *
 * No dependencies — plain node:http + global fetch (Node 18+).
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.SPOTIFY_PORT || 7392);
const HOST = process.env.SPOTIFY_HOST || "0.0.0.0";
const DEMO = process.env.SPOTIFY_DEMO === "1";
const CONFIG_FILE = process.env.SPOTIFY_CONFIG_FILE || path.join(__dirname, "spotify-config.json");
const TOKENS_FILE = process.env.SPOTIFY_TOKENS_FILE || path.join(__dirname, "spotify-tokens.json");
const REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`;
const SCOPES = "user-read-currently-playing user-read-playback-state";
const POLL_MS = 5000;

/* ---------- config + tokens ---------- */
let config = { clientId: "", clientSecret: "" };
try {
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  config.clientId = raw.clientId || raw.client_id || "";
  config.clientSecret = raw.clientSecret || raw.client_secret || "";
} catch {}
if (process.env.SPOTIFY_CLIENT_ID) config.clientId = process.env.SPOTIFY_CLIENT_ID;
if (process.env.SPOTIFY_CLIENT_SECRET) config.clientSecret = process.env.SPOTIFY_CLIENT_SECRET;

let tokens = null;
try {
  tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, "utf8"));
} catch {}

function saveTokens() {
  try {
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2));
  } catch (err) {
    console.error("[spotify] could not save tokens:", err.message);
  }
}

/* ---------- Spotify Web API ---------- */
async function tokenRequest(body) {
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(config.clientId + ":" + config.clientSecret).toString("base64"),
    },
    body: new URLSearchParams(body).toString(),
  });
  if (!res.ok) throw new Error("token request failed: HTTP " + res.status);
  return res.json();
}

async function getAccessToken() {
  if (tokens && tokens.accessToken && Date.now() < tokens.expiresAt - 30000) {
    return tokens.accessToken;
  }
  if (!tokens || !tokens.refreshToken) return null;
  const data = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refreshToken });
  tokens.accessToken = data.access_token;
  tokens.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  saveTokens();
  return tokens.accessToken;
}

function normalize(data) {
  const item = data.item;
  if (!item || data.currently_playing_type === "ad") {
    return { playing: false, connected: true };
  }
  const isEpisode = item.type === "episode";
  const artists = isEpisode
    ? [item.show && item.show.publisher].filter(Boolean)
    : (item.artists || []).map((a) => a.name);
  const images = isEpisode ? item.images || [] : (item.album && item.album.images) || [];
  const art = images.length ? (images.find((i) => i.width >= 300) || images[images.length - 1]).url : null;
  return {
    playing: !!data.is_playing,
    connected: true,
    type: item.type,
    title: item.name,
    artists,
    album: isEpisode ? (item.show && item.show.name) : (item.album && item.album.name),
    art,
    progressMs: data.progress_ms || 0,
    durationMs: item.duration_ms || 0,
    uri: item.uri,
    at: Date.now(),
  };
}

async function fetchNowPlaying() {
  const at = await getAccessToken();
  if (!at) return { playing: false, connected: false };
  const call = (token) =>
    fetch("https://api.spotify.com/v1/me/player/currently-playing", {
      headers: { Authorization: "Bearer " + token },
    });
  let res = await call(at);
  if (res.status === 401) {
    // token expired between checks — refresh once and retry
    tokens.accessToken = null;
    saveTokens();
    const fresh = await getAccessToken();
    if (!fresh) return { playing: false, connected: true };
    res = await call(fresh);
  }
  if (res.status === 204) return { playing: false, connected: true };
  if (!res.ok) return { playing: false, connected: true, error: res.status };
  return normalize(await res.json());
}

/* ---------- demo mode: fake tracks so the overlay can be previewed ---------- */
const DEMO_TRACKS = [
  { title: "Midnight Run", artists: ["The Longships"], album: "Northbound", art: null, durationMs: 214000, uri: "demo:1" },
  { title: "Gold in the Deep", artists: ["Fjord & Flame"], album: "Ember Tides", art: null, durationMs: 187000, uri: "demo:2" },
  { title: "Rune of the North", artists: ["Hearthstone Choir", "V. Skald"], album: "Saga", art: null, durationMs: 243000, uri: "demo:3" },
];
let demoIndex = 0;
let demoStartedAt = Date.now();

function demoNowPlaying() {
  const track = DEMO_TRACKS[demoIndex % DEMO_TRACKS.length];
  const elapsed = Date.now() - demoStartedAt;
  if (elapsed > track.durationMs) {
    demoIndex += 1;
    demoStartedAt = Date.now();
    return demoNowPlaying();
  }
  return {
    playing: true,
    connected: true,
    type: "track",
    title: track.title,
    artists: track.artists,
    album: track.album,
    art: track.art,
    progressMs: elapsed,
    durationMs: track.durationMs,
    uri: track.uri,
    at: Date.now(),
  };
}

/* ---------- Server-Sent Events fan-out ---------- */
const clients = new Set();
let current = { playing: false, connected: false };

function broadcast(state) {
  current = state;
  const frame = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of clients) {
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

async function poll() {
  try {
    broadcast(DEMO ? demoNowPlaying() : await fetchNowPlaying());
  } catch (err) {
    console.error("[spotify] poll failed:", err.message);
  }
}

/* ---------- static files ---------- */
const FILES = {
  "/": ["spotify.html", "text/html; charset=utf-8"],
  "/spotify.html": ["spotify.html", "text/html; charset=utf-8"],
};

function serveFile(res, name, contentType) {
  fs.readFile(path.join(__dirname, name), (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found: " + name);
      return;
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(buf);
  });
}

const json = (res, code, body) => {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(body));
};

const html = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
};

const CONNECTED_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Spotify connected</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f14;color:#f5ecd8;
font-family:ui-sans-serif,system-ui,sans-serif;text-align:center}
h1{font-family:Georgia,serif;color:#f0c96b}code{background:#161d27;padding:2px 8px;border-radius:6px}</style></head>
<body><div><h1>Spotify connected</h1><p>Your now-playing overlay is live.<br>
Point an OBS Browser Source at <code>http://127.0.0.1:${PORT}/</code> and play something.</p>
<p style="opacity:.6">You can close this tab.</p></div></body></html>`;

const ERROR_PAGE = (msg) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Spotify connect failed</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f14;color:#f5ecd8;
font-family:ui-sans-serif,system-ui,sans-serif;text-align:center}
h1{font-family:Georgia,serif;color:#ff8a7a}code{background:#161d27;padding:2px 8px;border-radius:6px}</style></head>
<body><div><h1>Couldn't connect Spotify</h1><p>${msg}</p>
<p style="opacity:.6">Check spotify-config.json and the redirect URI in your Spotify dashboard,<br>
then try <code>http://127.0.0.1:${PORT}/login</code> again.</p></div></body></html>`;

/* ---------- HTTP server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const route = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (FILES[route]) {
    const [name, type] = FILES[route];
    return serveFile(res, name, type);
  }

  if (route === "/login") {
    if (DEMO) return html(res, 200, ERROR_PAGE("Demo mode is on — no Spotify connection needed."));
    if (!config.clientId || !config.clientSecret) {
      return html(res, 500, ERROR_PAGE("Missing Client ID / Secret. Copy spotify-config.json.example to spotify-config.json and fill it in."));
    }
    const state = crypto.randomBytes(16).toString("hex");
    const auth = new URL("https://accounts.spotify.com/authorize");
    auth.searchParams.set("client_id", config.clientId);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("redirect_uri", REDIRECT_URI);
    auth.searchParams.set("scope", SCOPES);
    auth.searchParams.set("state", state);
    res.writeHead(302, { Location: auth.toString() });
    res.end();
    return;
  }

  if (route === "/callback") {
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    if (error) return html(res, 400, ERROR_PAGE("Spotify said: " + error));
    if (!code) return html(res, 400, ERROR_PAGE("No code came back from Spotify."));
    try {
      const data = await tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
      });
      tokens = {
        refreshToken: data.refresh_token,
        accessToken: data.access_token,
        expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
      };
      saveTokens();
      console.log("[spotify] connected — refresh token saved");
      poll();
      return html(res, 200, CONNECTED_PAGE);
    } catch (err) {
      console.error("[spotify] callback failed:", err.message);
      return html(res, 500, ERROR_PAGE(err.message));
    }
  }

  if (route === "/api/now") {
    return json(res, 200, current);
  }

  if (route === "/status") {
    return json(res, 200, { connected: !!(DEMO || (tokens && tokens.refreshToken)), demo: DEMO });
  }

  if (route === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(`retry: 1000\ndata: ${JSON.stringify(current)}\n\n`);
    clients.add(res);
    const beat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(beat);
      }
    }, 25_000);
    req.on("close", () => {
      clearInterval(beat);
      clients.delete(res);
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, HOST, () => {
  console.log(`[spotify] listening on port ${PORT}`);
  console.log(`[spotify] overlay   http://127.0.0.1:${PORT}/`);
  console.log(`[spotify] connect   http://127.0.0.1:${PORT}/login`);
  console.log(`[spotify] now api   http://127.0.0.1:${PORT}/api/now`);
  if (DEMO) console.log("[spotify] DEMO MODE — fake tracks, no Spotify needed");
  else if (!tokens || !tokens.refreshToken) {
    console.log("[spotify] not connected yet — open the /login link above once");
  } else {
    console.log("[spotify] connected — polling every " + POLL_MS / 1000 + "s");
  }
  poll();
  setInterval(poll, POLL_MS);
});
