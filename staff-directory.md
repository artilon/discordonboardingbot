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
