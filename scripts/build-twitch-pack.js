#!/usr/bin/env node
/**
 * Builds the downloadable Twitch pack: a zip a streamer can unzip anywhere,
 * plus a single-file copy of the overlay that needs no sibling `vendor/` folder.
 *
 *   node scripts/build-twitch-pack.js
 *
 * Writes:
 *   ../odinheim-twitch-pack/               (working copy, outside the repo)
 *   ../odinheim-twitch-pack.zip            (hand this to a human)
 *
 * Not committed — the zip is a build artifact. Re-run any time the overlay or
 * panel changes.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "twitch-overlay");
const OUT = path.resolve(ROOT, "..", "odinheim-twitch-pack");
const ZIP = path.resolve(ROOT, "..", "odinheim-twitch-pack.zip");

const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const copy = (rel, destRel = rel) => {
  const dest = path.join(OUT, destRel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(SRC, rel), dest);
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.rmSync(ZIP, { force: true });
fs.mkdirSync(OUT, { recursive: true });

/* ---- 1. the folder version, as-is ---- */
copy("index.html");
copy("vendor/qrcode.js");
copy("preview.html");
copy("README.md");
copy("panel/panel-640x200.png");
copy("panel/panel-320x100.png");
copy("panel/make-panel.py");
copy("vendor/qrcode.min.js");
copy("counter/counter-server.js");
copy("counter/counter.html");
copy("counter/control.html");
copy("counter/demo.html");
copy("counter/hotkeys.ps1");
copy("counter/run-hotkeys.bat");
copy("counter/test-keys.bat");
copy("counter/README.md");
copy("spotify/spotify-server.js");
copy("spotify/spotify.html");
copy("spotify/run-spotify.bat");
copy("spotify/spotify-config.json.example");
copy("spotify/README.md");
copy("christmas-tree/tree.html");
copy("christmas-tree/tree-server.js");
copy("christmas-tree/run-tree.bat");
copy("christmas-tree/README.md");
copy("christmas-tree/current-subs.txt.example", "christmas-tree/current-subs.txt");

/* ---- 2. single-file overlay: same page with the QR encoder inlined ---- */
const indexHtml = read("index.html");
// Prefer the minified encoder: the single-file overlay is small enough to copy
// and paste into Notepad, which is the fallback when a download button is blocked.
const hasMin = fs.existsSync(path.join(SRC, "vendor/qrcode.min.js"));
const qrcodeJs = hasMin ? read("vendor/qrcode.min.js") : read("vendor/qrcode.js");
const tag = '<script src="vendor/qrcode.js"></script>';
if (!indexHtml.includes(tag)) throw new Error("overlay no longer references vendor/qrcode.js — update the inliner");

// NOTE: replacement is a *function* on purpose. qrcode.js contains `$&`, `$'`
// and friends, which String.replace would expand as replacement patterns and
// silently cripple the file — that bug shipped once already.
const single = indexHtml.replace(tag, () =>
  "<!-- QR encoder (qrcode-generator 2.0.4, MIT, Kazuhiko Arase) inlined so this\n" +
  "     file works on its own with no folder next to it. -->\n" +
  "<script>\n" + qrcodeJs + "\n</script>"
);
// point the drag-me-around hint at the file itself, not the folder
const singleNamed = single.replace(
  "See README.md in this folder",
  "See README.md in this pack"
);
if (!/var qrcode\s*=\s*function/.test(singleNamed) || singleNamed.split("</script>").length < 3) {
  throw new Error("inlined overlay looks broken — check the replacement in build-twitch-pack.js");
}
fs.writeFileSync(path.join(OUT, "odinheim-overlay-single-file.html"), singleNamed);

// Same file inside the repo, so cloning or "Download ZIP" on GitHub gets it too.
const DIST = path.join(SRC, "dist");
fs.mkdirSync(DIST, { recursive: true });
fs.writeFileSync(path.join(DIST, "odinheim-overlay-single-file.html"), singleNamed);

/* ---- 3. START-HERE.txt: the shortest possible path to "it's working" ---- */
fs.writeFileSync(
  path.join(OUT, "START-HERE.txt"),
  `ODINHEIM TWITCH PACK — read this first
======================================

What's in here  (all paths are relative to this unzipped folder)
----------------------------------------------------------------
odinheim-overlay-single-file.html   The pop-up overlay. ONE file. Use this one.
index.html + vendor/                The same overlay as a two-file page. Identical
                                    result; only useful if you'd rather edit
                                    something smaller than the 76 KB single file.
preview.html                        Mock stream + fake chat, to see it in context.
panel/panel-640x200.png             The clickable panel image for your channel page.
panel/make-panel.py                 Redraws that image with different wording.
counter/counter-server.js            TOA DRY COUNTER (chests since purple): run this with
counter/counter.html                 node, then point an OBS Browser Source at
counter/hotkeys.ps1                  http://127.0.0.1:7391/  Windows: double-click
counter/run-hotkeys.bat              run-hotkeys.bat (keeps the window open).
counter/test-keys.bat                If a key does nothing, run test-keys.bat.
counter/README.md                    Numpad + = chest, - = undo, 0 = PURPLE.
                                     Numpad + = chest, Numpad - = undo,
                                     Numpad 0 = PURPLE (banks streak, resets to 0).
spotify/spotify-server.js            SPOTIFY NOW PLAYING: run with node, then
spotify/spotify.html                 point an OBS Browser Source at
spotify/run-spotify.bat              http://127.0.0.1:7392/  Windows: double-click
spotify/spotify-config.json.example  run-spotify.bat. One-time Spotify connect
spotify/README.md                    at http://127.0.0.1:7392/login (free, ~3 min).
christmas-tree/run-tree.bat           CHRISTMAS TREE: double-click, then add an OBS
christmas-tree/tree.html              Browser Source at http://127.0.0.1:7393/
christmas-tree/tree-server.js         Twitch/Kick/StreamElements event listener.
christmas-tree/current-subs.txt       Paste current subscriber names, one per line.
christmas-tree/README.md              Connect Streamer.bot and test the tree.
README.md                           Full setup notes, troubleshooting, and the rules
                                    about what Twitch does and doesn't allow.

DO THIS FIRST (2 minutes)
-------------------------
1. Double-click odinheim-overlay-single-file.html. A card pops up and disappears
   after ~14 seconds. That's the overlay working. It loops if you refresh.
2. Open that file in a text editor (Notepad / TextEdit / VS Code) and change one
   line near the top:

       LINK: "https://discord.gg/odinheim",

   to your clan's real invite. Save. Refresh the page — the QR code updates
   itself to the new link. (Set the invite to "Expire After: Never" in Discord
   or you'll be streaming a dead QR in a month.)

ADD IT TO OBS
-------------
1. In your scene, click + under Sources, pick "Browser", OK.
2. Tick "Local file" -> Browse -> pick odinheim-overlay-single-file.html.
3. Width 1920, Height 1080.
4. UNTICK "Shutdown source when not visible".
5. UNTICK "Refresh browser when scene becomes active".
6. Leave the background colour alone (transparent is what makes it float).

Popping it while live: right-click the source -> "Interact", then click the card
or press D. Esc hides it. Right-click -> "Refresh page" also pops it.

ADD THE PANEL (30 seconds)
--------------------------
On twitch.tv/yourname -> About section -> Edit Panels -> + -> Image ->
upload panel/panel-640x200.png -> paste your invite into the panel's LINK field
(that's what makes it clickable) -> Save.

WHY THIS AND NOT A CLICKABLE POP-UP?
------------------------------------
Viewers can't click anything drawn on your video - Twitch sends them video
pixels, and Twitch's rules forbid links inside video-overlay extensions. The QR
code is the workaround (a phone camera always works), and the panel is the one
place on your channel that is genuinely clickable. README.md explains it.

Questions the README answers: customising text/colours, moving the card,
auto-popping every N minutes, channel-point triggers, blurry card, QR not
scanning, card popping on its own.
`
);

/* ---- 4. zip it ---- */
execFileSync("zip", ["-r", "-q", path.basename(ZIP), path.basename(OUT)], {
  cwd: path.dirname(OUT),
  stdio: "inherit",
});

const kb = (p) => (fs.statSync(p).size / 1024).toFixed(0) + " KB";
console.log("pack dir:", OUT);
console.log("zip     :", ZIP, "(" + kb(ZIP) + ")");
console.log("in-repo :", path.join(SRC, "dist/odinheim-overlay-single-file.html"),
            "(" + kb(path.join(SRC, "dist/odinheim-overlay-single-file.html")) + ")");
