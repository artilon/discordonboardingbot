# Optional quest-completion DMs

The HM role pickup panel has an **Receive DM's On/Off** button. It toggles the
existing Discord role `1579328918048084088` independently of the HM access role.
Members may subscribe/unsubscribe at any time. The bot needs Manage Roles and
its highest role must be above HM Alerts. The role must not be integration-managed.
The current guild member is fetched before sending, so dropping the role stops
future notices. Role changes made by staff are respected too.

Completed solo (daily/weekly/monthly), party, pool and bounty payouts send each
opted-in recipient a Discord **direct message**, not a public channel message
or ephemeral interaction reply. Includes quest identity/targets, their actual
HM and Rank XP award amounts, current spendable HM balance, and remaining Rank
XP to the next tier. Personal/Prestige/clan modifiers are represented by the
actual payout amounts, never recalculated for the notification. All party
participants are paid before attempting their DMs.

Rank progress uses stored tenure + bonus XP plus unconsumed Rank XP awards,
not the award amount added a second time. It is a lookup-time projection while
Heimdall owns the actual ladder; queue consumption and concurrent awards can
briefly change that snapshot. At max rank it says so. Missing or ambiguous
active clan identity is explicitly unavailable, never treated as zero XP.

Clan-wide quest completions notify opted-in server members about the awarded
+5% HM or Rank XP boost and its expiry. These quests do not directly pay HM or
Rank XP: the DM explicitly shows zero direct awards, not a fabricated reward.
This feature does not alter any reward rules. Expired/cancelled quests and
staff currency grants are not quest completions and do not send these DMs.

Members must permit DMs from server members. Discord may reject delivery;
failures are logged under `[HMAlerts]` and never roll back quest payouts.
A durable unique receipt reserves one delivery attempt per guild/user/event
across retries and restarts. Failed/blocked sends and interrupted attempts are
not blindly retried, avoiding duplicate DMs after ambiguous network failures.
Dropping/reclaiming the role does not replay past completions.

## Deployment

1. Run **all of `hm-alerts.sql`** in Supabase SQL Editor as one idempotent block.
   This creates the service-role-only delivery receipts table; it is also
   included in schema.sql for new installations.
2. Pull the merged code and restart **honour-marks only**.
3. The existing role panel refreshes with the new fifth button. Subscribe,
   complete a quest and verify delivery. Closed DMs should log a failure without
   affecting balances or quest completion.

No new token or environment variable is needed. No existing DM is sent as a
migration or subscription test. No historical completion backfill is performed.
