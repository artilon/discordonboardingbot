# Stream alert viewer peaks

Heimdall's Twitch and Kick alert viewer counts now show the highest valid
non-negative count observed during the current platform stream session.
For example, samples 10, 15, 12 display 10, 15, 15. A missing count or zero
cannot lower an existing peak. New sessions reset the count, including a
confirmed offline-to-live transition even when a provider reuses an ID.

This applies to single-platform alerts and each platform independently in a
combined Twitch/Kick alert. A new peak triggers a combined update without
waiting for the preview-image refresh interval. Title/game/image refreshes
and combined-to-single transitions preserve the surviving platform's peak.
Ended alerts remain as historical messages under the existing alert behavior.

These are polling-observed peaks, not guaranteed platform analytics peaks.
The bot cannot measure increases between polls or while offline. On restart,
when the existing startup search adopts a live alert, its displayed viewer
count is recovered (single Viewers field or each combined platform line).
If the message cannot be found/read, its previous peak cannot be recovered.
Startup still uses the existing alert-search/session-recovery behavior; this
change does not add a durable stream-history database or a new recovery index.

No SQL or Honour Marks changes. After approved merge:

```powershell
cd C:\Users\artil\OneDrive\Documents\Odinheim\discordonboardingbot
git pull
pm2 restart heimdall
pm2 logs heimdall --lines 100 --nostream
```

Verify during a stream that a lower API sample does not lower the displayed
count, an increased count raises it, and the next stream starts fresh. No
claim of live deployment is made by the automated tests.

Tests: `node test/stream-peak-viewers.test.js` plus the Twitch, Kick and combined
live-alert regression tests. All use fake API/Discord objects, no live posts.
