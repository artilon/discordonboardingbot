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
- `public.wom_sync_state` — one-row sync status.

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

Polling cost is ~48 requests/day at the 30-minute cadence, far inside the
unauthenticated limits. Only the public read endpoint is used — the bot never
calls the `verificationCode`-protected mutation endpoints.

## Tests

`test/wom-roster-sync.test.js` covers membership mapping, joined-date
authority, the fetch/validation contract (including `memberCount` mismatches,
wrong-group payloads, empty lists and 429s), the mirror upsert/delete, joins,
renames, departures, the mass-departure guard, the 90-second freshness cache,
and the removal of the upload surface. `test/rank-sync-resilience-and-rename.test.js`
covers reconcile edge cases (conflict deferral, missing migration, idempotent
re-runs, per-member error isolation).
