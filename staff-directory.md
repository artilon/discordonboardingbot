# Live clan structure post

Heimdall maintains one bot-owned message in thread `1561818865107865731`.
It leaves other thread posts untouched and does not ping members.

The five separate sections are Owners, Co-Owners, Leaders, Staff, and Jr Staff,
in that order. Members with multiple hierarchy roles appear only under their
highest role. Entries are member mentions, sorted by Discord display name.
Verified orientation roles are not used as hierarchy roles.

Updates are debounced for three seconds after Discord member updates, joins,
and departures. A five-minute refresh fetches the full guild roster to repair
missed events. Updates edit the same message; a restart recovers it from its
bot-author ID and unique footer. A manually deleted post is recreated.

The bot needs View Channel, Read Message History, Send Messages in Threads,
Embed Links, and access to the thread. It will attempt to unarchive the thread
when needed; locked/inaccessible threads may require staff action. Errors are
logged under `[StaffDirectory]` and retried on later events/refreshes.

No SQL, new environment settings, role assignments, or channel permission
changes are required. If membership ever exceeds single-message embed limits,
the bot logs an error instead of truncating the directory or posting more messages.

## In-game-only Staff and Jr Staff

Run `scripts/clan-manual-staff.sql` in Supabase SQL Editor before deploying this
version. It is one idempotent transaction. Entries live in a dedicated table,
not in embeds or clan XP records, and survive restarts. Without this table the
directory logs a database error instead of publishing a misleading empty list.
The bot uses its existing service-role connection; RLS blocks public access.

Owners, Co-Owners and Leaders can use the following guild slash commands:

- `/clan-staff add rsn:Example rank:Staff` — add an in-game-only Staff entry.
- `/clan-staff add rsn:Example rank:Jr Staff` — add or change the entry to Jr Staff.
- `/clan-staff remove rsn:Example` — remove only that manual entry.
- `/clan-staff list` — view saved manual entries privately.

Names are case-insensitive for add/remove, with a single saved entry per name
per guild. Add updates the rank of an existing entry rather than duplicating it.
Names accept 1–12 ASCII letters, digits, spaces, underscores and hyphens.
Commands re-check the caller's current server roles; other members cannot use
them to modify the directory. Replies are private and do not ping anyone.
Changes request an immediate refresh; the five-minute refresh is also a fallback.

The post uses the supplied Owner, Co-Owner, Leader, Staff and Jr Staff emojis.
The supplied in-game emojis label manual entries as **In Game Staff** and
**In Game Jr. Staff** inside the respective Staff and Jr Staff sections,
preserving one post and the existing chain of command.
These commands never grant Discord roles or change clan XP. If a manually
listed person later joins Discord and receives a Staff/Jr Staff role, remove
their manual entry to avoid listing them twice; manual RSNs cannot reliably
be matched to Discord display names.
