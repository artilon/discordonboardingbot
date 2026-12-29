# Wise Old Man roster sync

The clan member list is no longer uploaded by hand. It is synced from the
clan's Wise Old Man group:

> https://wiseoldman.net/groups/27433 — group id `27433`

Leaders keep that group current with the Wise Old Man RuneLite plugin (the
plugin's "Update group" button), and the bot mirrors whatever the group says.

## What the bot does

1. **Fetch** — during every rank sync (roughly every 30 minutes) the bot calls
   `GET https://api.wiseoldman.net/v2/groups/27433` and reads the
   `memberships` array from the returned *GroupDetails*.
2. **Mirror** — `public.wom_group_members` is brought to exactly the fetched
   membership list: one row per current WOM member, keyed by
   `(group_id, player_id)`. `first_seen_at` is preserved across syncs;
   `last_seen_at` is stamped on every sync; rows for players who are no longer
   in the group are deleted. `public.wom_sync_state` (single row, `id = 1`)
   records the last attempt/success, member count, added/left counts and the
   last error so staff can see at a glance whether the mirror is current.
3. **Reconcile** — `public.clan_members` stays the XP/rank system of record.
   It is reconciled from the same payload:
   - exact RSN match → that row is kept and its joined date refreshed;
   - no exact match but the name belongs to a member linked in Honour Marks
     (`hm_members.user_id`) → treated as an **in-game rename**: the same row is
     updated in place, so tenure and XP are preserved;
   - unknown name → new member inserted as active, Bronze, 0 XP;
   - previously active member missing from the group → marked
     `active = false`, which triggers the usual departure log entry and the
     normal two-step staff departure alert.
4. **Refresh** — the permanent Rank List / Growth Chart message is rebuilt in
   the same pass, so joins, departures and renames show up there too.

### In-game name changes (renames) and server nicknames

Wise Old Man's `playerId` is the stable RuneScape-account id behind a
membership, so **the same `playerId` returning under a different display name
is a confirmed in-game rename** — no honour-system registration and no manual
matching required.

On a confirmed rename the bot, in one pass:

1. **Moves the member's `clan_members` row** to the new name. Tenure XP, bonus
   XP and weekly/monthly/yearly award counters carry over, and the old name is
   never marked as "left".
2. **Records the old name** in `public.wom_player_name_history`
   (`group_id, player_id, rsn, first_seen_at, last_seen_at`), so every name a
   player has held is auditable even if the rename happened between two distant
   syncs.
3. **Re-points queued Honour Marks XP** in `pending_rank_xp` from the old RSN to
   the new one, and updates `hm_members.rsn` for the linked Discord account, so
   Honour Marks displays and any RSN-keyed path stay correct.
4. **Sets their Discord server nickname** to the new in-game name.

Separately, every active clan member's nickname is enforced to match their
in-game name — **no exemptions, staff and leaders included**. The pass only
calls Discord for names that are actually wrong, so steady state costs nothing.
Members are matched, in order, by linked Discord account (`clan_members.user_id`
or the Honour Marks link), by a nickname already equal to the in-game name, or
by the *previous* in-game name that a rename just confirmed.

Only the clan's own server is touched: the guild is resolved from the Staff
Alert channel (or `NICKNAME_SYNC_GUILD_ID`), so a bot that also sits in another
server can't start renaming people there.

**Names the bot can't match are skipped quietly.** Most of them are alts or clan
members who aren't in the Discord server, so they are not an error and are not
alerts: the pass records them in its report, logs a single `[WomSync] Nickname
sync: X updated, Y skipped, Z queued` line, and moves on. Staff Alerts stays
reserved for **rank-ups and departures** only.

That includes missing/ambiguous Discord matches, role-hierarchy or
missing-permission rejections, server owners (Discord never lets a bot rename
them) and names over Discord's 32-character nickname limit. A member that fails
isn't retried for `NICKNAME_RETRY_COOLDOWN_MS`, and the manual
**Sync from Wise Old Man** result shows only a count ("Names with no Discord
match (skipped)").

If you ever want a running report in Staff Alerts again, set
`NICKNAME_SYNC_ALERTS=true`: it posts the same changes/anomalies summary and
pings `STAFF_ANOMALY_PING_USER_ID` (default: the server-logs owner), suppressing
an identical set for `NICKNAME_ANOMALY_REPEAT_MS`.

Discord throttles nickname edits far more tightly than other endpoints, so each
pass applies at most `NICKNAME_SYNC_MAX_PER_PASS` changes (default 5), spaces
them out, and stops immediately on a 429 with a backoff — the rest stay queued
for later passes and are counted in the alert footer / sync result.

### Joined dates

`clientSyncJoinedAt` (the in-game clan join date WOM records when a leader
syncs the group from the plugin) is authoritative and is what the tenure ladder
uses. `createdAt` (when the player was added to the WOM group) is only a
fallback: for a brand-new member it seeds `joined_date`, but it never
overwrites the joined date already stored for an existing member.

## Failure and safety behaviour

- **A WOM outage changes nothing.** A non-200 response, timeout, invalid JSON,
  a payload with no `memberships`, a `memberCount` that disagrees with the
  membership list, or a payload for a different group id all abort the sync
  before anything is written. Nobody is ever marked as having left because the
  fetch failed.
- **Mass-departure guard.** If one sync would mark 10+ members (and at least
  half of an active roster of 20+) as having left, the roster is left untouched
  and the error is recorded/shown instead — that pattern means the WOM group was
  emptied, re-created, or only partially read, not that the clan emptied out.
  For a genuine mass exit, set `WOM_ALLOW_MASS_DEPARTURES=true` for one sync,
  then unset it. The guard is armed from the second successful sync onward: the
  first sync after the switch-over has no mirror to compare against and simply
  establishes the baseline.
- The mirror write is best-effort: if `wom_group_members` doesn't exist yet, the
  sync logs loudly and still reconciles `clan_members`.
- Tenure/rank processing continues regardless of a WOM failure.

## Rank List button

The old **Upload Roster** button is gone. The Rank List message now carries
**Sync from Wise Old Man** (Owner / Co-Owner / Leader only), which forces a
fresh fetch immediately instead of waiting for the next scheduled sync. A
successful sync inside the previous 90 seconds is reused, so the button plus the
rank-sync pass it triggers only hits the WOM API once.

Clicks on stale Rank List messages that still show the retired upload button get
an explanation instead of silence, and the message is edited to the new layout
the next time the Rank List is refreshed. The `/upload-roster` slash command is
deleted from each guild on startup.

## Database setup

Run the Wise Old Man section of `supabase_schema.sql` (it is idempotent):

- `public.wom_group_members` — the mirror.
- `public.wom_player_name_history` — every in-game name each WOM player has been
  seen under (this is what proves a rename).
- `public.wom_sync_state` — one-row sync status, including
  `last_renamed_count`, `last_nickname_changes` and `last_nickname_anomalies`.

The retired `public.roster_upload` table is no longer created or read. Existing
databases can drop it once the WOM sync has run cleanly:

```sql
drop table if exists public.roster_upload;
```

## Configuration (all optional)

| Variable | Default | Purpose |
| --- | --- | --- |
| `WOM_GROUP_ID` | `27433` | Group to sync if the clan ever moves to a new group. |
| `WOM_API_BASE` | `https://api.wiseoldman.net/v2` | API base URL. |
| `WOM_API_KEY` | — | Sent as `x-api-key`; raises the rate limit from 20/min, 500/hr, 3,000/day to 100/min, 20,000/day. |
| `WOM_USER_AGENT` | `Heimdall-Discord-Bot` | Sent as `User-Agent` (WOM expects one). |
| `WOM_ALLOW_MASS_DEPARTURES` | unset | Bypass the mass-departure guard for one genuine mass exit. |
| `STAFF_ANOMALY_PING_USER_ID` | server-logs owner | Who gets pinged when the sync needs a human. |
| `NICKNAME_SYNC_GUILD_ID` | auto (Staff Alert channel's guild) | Server whose nicknames are enforced. |
| `NICKNAME_SYNC_MAX_PER_PASS` | `5` | Nickname edits per sync pass (Discord rate limits are strict). |
| `NICKNAME_SYNC_SPACING_MS` | `2000` | Delay between nickname edits inside a pass. |
| `NICKNAME_RETRY_COOLDOWN_MS` | `6h` | How long before a member the bot couldn't rename is retried. |
| `NICKNAME_ANOMALY_REPEAT_MS` | `6h` | How long an identical opt-in anomaly report is suppressed. |
| `NICKNAME_SYNC_ALERTS` | off | Post nickname/rename anomalies to Staff Alerts (off — that channel is for rank-ups and departures). |

Polling cost is ~48 requests/day at the 30-minute cadence, far inside the
unauthenticated limits. Only the public read endpoint is used — the bot never
calls the `verificationCode`-protected mutation endpoints.

## Tests

`test/wom-rename-and-nickname-sync.test.js` covers confirmed renames (stable
`playerId`), tenure/XP carry-over, collision deferral, `pending_rank_xp`
rewrites, `hm_members.rsn` upkeep, the name-history trail, nickname enforcement
for every active member, resolution by old nickname for unlinked members, the
single-server restriction, anomaly reporting with the owner ping, anomaly
suppression/cooldowns, per-pass caps and 429 backoff.

`test/wom-roster-sync.test.js` covers membership mapping, joined-date
authority, the fetch/validation contract (including `memberCount` mismatches,
wrong-group payloads, empty lists and 429s), the mirror upsert/delete, joins,
renames, departures, the mass-departure guard, the 90-second freshness cache,
and the removal of the upload surface. `test/rank-sync-resilience-and-rename.test.js`
covers reconcile edge cases (conflict deferral, missing migration, idempotent
re-runs, per-member error isolation).
