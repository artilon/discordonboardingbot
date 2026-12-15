# Odinheim Christmas Tree overlay

A transparent OBS Browser Source with a bare evergreen tree. When Streamer.bot receives a Twitch or Kick follow/sub/bits event, or a StreamElements tip, it animates a name ornament onto a branch. Ornaments stay up during the stream; after the tree fills, the oldest ornaments are gently replaced.

No subscription or paid service is needed. The page connects directly to Streamer.bot running on the same PC. StreamElements is used only as the tip-event source.

## 1. Start the local overlay

1. Keep the folder together after unzipping.
2. Double-click `run-tree.bat` and leave the black window open while live.
3. The OBS Browser Source URL will be `http://127.0.0.1:7393/`.

If Windows says Node is missing, install the free Node.js LTS version once, then double-click the file again.

## Add people who are already subscribed

In the same `christmas-tree` folder, open `current-subs.txt` in Notepad and put one existing subscriber's display name on each line. Save it; blank lines and lines starting with `#` are ignored. If you only see `current-subs.txt.example`, make a copy and name the copy `current-subs.txt` first.

The overlay reads that list whenever it loads. After editing, right-click its OBS Browser Source and choose **Refresh** (you do not need to restart the server). Those names appear quietly as ornaments; new follows/subs/tips still animate in as they happen. The tree has room for **28 named ornaments** at once; if the list has more than 28 names, it shows the last 28 lines.

## 2. Connect Streamer.bot

Install/open Streamer.bot (free), then connect the platform accounts you stream on:

- **Twitch:** `Platforms` → `Twitch` → log in as your broadcaster account.
- **Kick:** `Platforms` → `Kick` → log in. For Kick events, also sign in to the Streamer.bot website inside the app and connect the same Kick account under the website's Connections/Integrations. Kick event delivery requires Streamer.bot 1.0.0 or newer.
- **StreamElements tips:** `Integrations` → `StreamElements` → `Connect to StreamElements` → log in and approve it. This only listens for tip events; you do not need a paid StreamElements plan.

In Streamer.bot, open `Servers/Clients` (under Settings), enable the **WebSocket Server**, and leave its port at **8080**. The overlay subscribes automatically to follows, subscriptions, gift subs, Twitch Bits, Kick follows/subs/Kicks, and StreamElements tips. You do not need to create separate actions.

If you turned on WebSocket password protection, set the overlay URL to `http://127.0.0.1:7393/?password=YOUR_PASSWORD` and replace `YOUR_PASSWORD` with that WebSocket password. (The page stays local on your computer.)

## 3. Add it in OBS

1. In OBS, add **Sources** → **+** → **Browser**.
2. Name it `Christmas Tree`.
3. Set URL to `http://127.0.0.1:7393/`.
4. Set width `1920` and height `1080`; keep the background transparent.
5. Leave the server window and Streamer.bot running while you stream.

The little status pill in the lower-right says whether Streamer.bot is connected. The tree starts bare. No ornament is added until an event arrives.

## Preview / test

For a visual-only preview, use this in a browser or temporary OBS Browser Source:

`http://127.0.0.1:7393/?demo=1`

Click the `DEMO • click to test` pill to place a sample ornament. Remove `?demo=1` for your live source so real alerts connect.

## Notes

- Tips appear only if your StreamElements account is connected in Streamer.bot and the tip is received by StreamElements.
- Follow/sub/cheer events come from the platform account connected in Streamer.bot. Kick's API can sometimes deliver events with a delay.
- Names are drawn as text (not HTML), limited to 24 characters, and no tip message is displayed.
- The names in `current-subs.txt` are restored each time the Browser Source loads. Live event ornaments are temporary and clear on reload; there is no account or event data uploaded by this overlay.
- The server is bound to `127.0.0.1` only, so it is not exposed to the internet.
