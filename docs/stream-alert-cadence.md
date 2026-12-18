# Stream alert check cadence

Twitch and Kick each use an independent adaptive polling loop:

1. First scheduled check is five minutes after loop startup (no immediate poll).
2. While offline, keep checking every five minutes.
3. When live is detected, keep the existing initial-alert behavior, then schedule
   the next check fifteen minutes later.
4. After that check, check every thirty minutes for the rest of that session.
5. An observed offline state resets discovery to five minutes. A new stream ID
   seen without an offline sample starts the fifteen-minute follow-up again.

Example: if live is detected at 12:05, subsequent checks are at approximately
12:20, 12:50, 13:20, etc. Delays are measured after each completed API check,
so network time can shift the exact wall-clock times. This is not the different
schedule of five, fifteen and thirty minutes measured from the actual go-live.
Discovery can take up to about five minutes; it is not an exact five-minute
hold from the moment the broadcaster starts streaming.

API errors retry after five minutes without treating the stream as ended or
advancing the successful-check cadence. Timers do not overlap, and stopping or
restarting a loop cannot leave an in-flight callback creating an extra timer.

Startup priming still checks whether an already-live stream exists and can
recover its prior alert, without posting a new alert for a stream that began
while Heimdall was offline. Its first scheduled refresh is five minutes later,
then fifteen, then thirty. Schedule phase is not persisted across bot restarts.

Checks edit the existing alert only as needed (title/game/observed viewer peak
changes or preview refresh due); they do not post repeated notifications.
Combined Twitch/Kick alerts can be edited when either platform checks, since
these loops have independent phases. The five-minute image refresh setting is
an eligibility threshold during a poll, not an independent editing timer.

Viewer peaks remain the highest count observed by Heimdall. Longer intervals
can miss short peaks or entire short sessions, and detecting that a stream has
ended can take up to thirty minutes. Nothing changes platform analytics.

No SQL or Honour Marks restart. After authorized merge, pull and restart only
`heimdall`, then inspect PM2 logs and a live session to verify the cadence.

Automated tests: `test/stream-poll-scheduler.test.js` uses fake timers for the
5/15/30 progression, offline reset, new IDs, errors, restart and stop-during-poll.
Existing Twitch, Kick, combined-alert and peak-viewer tests remain applicable.
