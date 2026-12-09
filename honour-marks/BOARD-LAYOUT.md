# HM leaderboard and quest-board layout

Both boards use one persistent public post with Previous / Page N of M / Next
controls. Navigation is shared by all viewers, not private. Page selection is
kept in memory per guild/board through refreshes and resets after restart.
The panel ledger removes older continuation posts on the next successful sync.

Leaderboard entries use a name-first block: lifetime HM position and confirmed
clan-rank emoji, earned/held HM, solo counts, pool/party counts and bounties.
Ranking remains lifetime HM earned. Clan emojis use the same IDs as Heimdall;
they represent confirmed in-game clan rank, not eligible rank or HM position.
Identity lookup prefers a unique linked active clan record, then an exact
case-insensitive unlinked RSN. Missing/ambiguous ranks have no guessed emoji.

Solo quests are alphabetical by registered display name (RSN/user ID fallback).
Daily, Weekly and Monthly stay together beneath each name. Each target's
progress appears on its own line, with overall progress and expiry below.
Pool quests have separate pages, one quest per page, with participant mentions
on separate lines. More than ten participants continue on additional pages
with shared quest details repeated; each page shows at most ten names.
Quest actions and the pool join selector remain accessible on every page.

Pages contain up to ten member blocks and may contain fewer to fit Discord's
embed description limit. No original 25-solo-member/15-pool-quest display cap
is retained. All underlying active rows are rendered across pages. Reward,
progress and payout behavior is unchanged. The existing refresh cadence and
manual controls still apply. No SQL migration is required.
