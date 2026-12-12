# Spotify Now Playing overlay

Shows what you're listening to on Spotify on your stream. Your stream can't
hear Spotify, but viewers can see the track, artist, album art, and progress.

```
you listen on Spotify (any device)  ->  spotify-server.js  ->  OBS overlay
```

## One-time setup (~3 minutes, free)

Spotify's API needs a free developer app so the server can ask "what's
playing?" on your behalf. You only do this once.

1. Go to <https://developer.spotify.com/dashboard> and log in with your
   Spotify account.
2. **Create app** — name it anything (e.g. `Odinheim Now Playing`),
   description anything, tick the boxes, Create.
3. Copy the **Client ID** and **Client Secret**.
4. Click **Edit** on the app and add this **Redirect URI**, then Save:

   ```
   http://127.0.0.1:7392/callback
   ```

5. In this folder, copy `spotify-config.json.example` to
   `spotify-config.json` and paste in your ID and secret:

   ```json
   {
     "clientId": "your-id",
     "clientSecret": "your-secret"
   }
   ```

   (`spotify-config.json` is git-ignored — your secret never leaves your PC.)

6. Start the server: double-click `run-spotify.bat` (or
   `node spotify-server.js`). Leave the window open while you stream.
7. Open <http://127.0.0.1:7392/login> in your browser, log in to Spotify,
   and click **Agree**. You'll see "Spotify connected". The refresh token is
   saved to `spotify-tokens.json`, so you never have to do this again.

That's it. Free accounts work fine — Premium is only needed to *control*
playback, and this only *reads* what's playing.

## Add it to OBS

1. Sources → **+** → **Browser** → OK.
2. URL: `http://127.0.0.1:7392/` (a Local file will NOT work).
3. Width 1920, Height 1080.
4. Unticks: "Shutdown source when not visible" and "Refresh browser when
   scene becomes active".

Play something on Spotify (desktop app, phone, web — any device) and the
card shows the track, artist, album art, and a progress bar. Pause and it
says PAUSED; stop everything and it says "nothing playing".

## Overlay options

Append to the browser source URL:

| Param | Default | |
| --- | --- | --- |
| `&pos=pos-top-right` | `pos-bottom-left` | also `-bottom-right`, `-top-right`, `pos-center` |
| `&scale=1.3` | `1` | bigger card |
| `&art=false` | shown | hide the album art |
| `&hide-when-idle=true` | shown | hide the card when nothing is playing |
| `&eyebrow=LISTENING TO` | `Now playing` | small gold line on top |

e.g. `http://127.0.0.1:7392/?pos=pos-top-right&scale=1.2`

## Preview without connecting Spotify

Run the server in demo mode — fake tracks rotate every few minutes, no
Spotify needed:

```
set SPOTIFY_DEMO=1 && node spotify-server.js
```

## Troubleshooting

- **"Spotify not connected" on the overlay** — open
  `http://127.0.0.1:7392/login` and approve. If it errors, check that
  `spotify-config.json` has the right ID/secret and that the redirect URI in
  your Spotify dashboard is exactly `http://127.0.0.1:7392/callback`.
- **Card says "nothing playing"** — start playback on any Spotify device.
  The API only reports what's actually playing.
- **"Spotify blocked the request (403)"** — the account you connected at
  `/login` is not the account that owns the developer app, and it isn't on
  the app's allowlist. Spotify checks this on every API call. Fix it one of
  two ways:
  1. In the dashboard, open your app → **User Management** tab → **Add user**
     → enter the full name and email of the Spotify account that's playing
     music. (Up to 5 users. The app owner is always allowed.)
  2. Or reconnect while logged in as the app owner: open
     `http://127.0.0.1:7392/login` in a private/incognito window, log in
     with the account that created the app, and Agree.
  If it still 403s after that, Spotify is requiring the app owner to have
  Premium — in that case use StreamElements' free Spotify widget instead
  (their app is an established partner, so none of this applies).
- **Red dot** — the overlay lost the server. Start `spotify-server.js`
  (or double-click `run-spotify.bat`).
- **Port in use** — something else is on 7392. Set `SPOTIFY_PORT` and update
  the redirect URI in your Spotify dashboard to match.
