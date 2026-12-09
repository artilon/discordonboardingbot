# Standalone Honour Marks: dependency audit and release plan

Status: planning only. No standalone executable, database migration, deployment,
or public release is created by this document. Odinheim runtime code and data
are unchanged. Findings are based on the current checkout, not a live audit.

## Agreed direction

Build a separate Honour Marks product with a useful free tier and a proposed
$5 USD per Discord server per month subscription unlocking all Premium features.
Clan Rank XP stays optional and defaults off even on subscribed servers.
The subscription goal supersedes the original self-hosted-first distribution
recommendation: use a hosted, inviteable public bot for enforceable entitlements.
Self-hosted distribution is no longer the primary paid-product plan and must
not be described as reliably paywall-enforceable if operators can edit the code.
Keep Odinheim's working deployment separate throughout the extraction; the
existing bot is not yet multi-tenant safe. Billing provider, hosting, Discord
monetization requirements and distribution/license choices still need review.

The first implementation should live in a clearly separate package, leaving
`honour-marks/` and root `onboarding.js` operationally unchanged. A new public
repository/application/database is the release destination, not an automatic
replacement for this repository or its Discord application. Creating that
repository and selecting its license require owner approval.

## Subscription scope — approved feature split

One subscription covers one Discord server, not individual members. Premium
means all currently defined Premium features; it does not require every member
to pay or enable optional features. No checkout, charges, entitlement service
or feature enforcement exists in this documentation-only PR.

| Free | Premium — proposed $5 USD/server/month |
|---|---|
| Registration and account linking | Optional internal clan Rank XP and configurable rank ladder |
| Daily, weekly and monthly solo quests | Clan-wide pool objectives and reward boosts |
| Standard shared pool/party quests | Rotating bounty board |
| HM currency, inventory, Item Tier 1 and Perk Tiers 1–2 | Automatic daily skip-token benefit; Item Tiers 2–3 and Perk Tiers 3–5 |
| HM leaderboard and progress checking | Custom quest targets, rewards and difficulty configuration |
| Completion DMs and basic logs | Advanced clan statistics and configurable branding |
| Setup, admin delegation, permissions, account corrections, export/deletion | Future designated Premium gameplay additions, documented when released |

Standard shared pool/party quests and the clan-wide pool objective are distinct:
only the latter is subscription-gated. Keep standard per-quest difficulty
choices free; Premium customization means operator editing of rules/rewards,
not removing the ordinary gameplay difficulty selector.

### Item and perk purchase tier caps

Approved public-product purchase limits:

- Free servers may buy **Item Tier 1** and **Perk Tiers 1–2**, subject to the
  usual price, progression and feature-capability checks. This supersedes the
  earlier proposal limiting both product types to Tier 1.
- Premium servers may purchase higher tiers using HM at the normal prices.
  Premium unlocks eligibility; it does not give items/perks away for free or
  bypass sequential upgrade requirements.
- The current item system has Tiers 1–3; the current perk system has Tiers 1–5.
  Therefore **Item Tiers 2–3 and Perk Tiers 3–5 require a subscription**.
  Perk Tier 2 remains available without a subscription.
  Boost tiers and consumables are separate product
  types; this change alone does not add a new tier restriction to those.
- Enforce the cap in purchase services and at final confirmation, not just
  disabled buttons. Recheck the guild entitlement before debiting HM; a
  subscription ending after the shop was opened must not permit a locked
  upgrade or charge HM for a rejected purchase.
- On lapse, retain higher-tier ownership records and purchase history; no
  confiscation, tier reset or automatic refund. The approved restriction is
  on **new purchases/upgrades**, not retroactive removal of owned HM-related
  benefits. Existing Rank-XP-only effects still follow rank-mode/lapse rules.
  Explicitly document retained benefits so this is not sold as a recurring
  rental of already-purchased HM items/perks.
- On renewal, continue from saved ownership, without requiring repurchase of
  tiers already owned. Apply these rules to every item slot and perk category.

### Daily skip token

Automatic daily skip-token grants are Premium-only. Centralize this entitlement
check for the scheduled grant and every other route that can invoke the daily
benefit. No free daily allowance is implied. Persist grants per guild/user/reset
period so scheduler overlap, restarts and subscription changes cannot duplicate
a grant or backfill unsubscribed days.

On lapse, stop new automatic grants but preserve inventory. Already-owned
skip tokens remain usable under the normal skip rules; do not confiscate or
silently expire them. The basic quest skip/cancellation rules are otherwise
unchanged. This subscription benefit does not authorize unrelated token grants
or create an extra daily grant when a subscription is renewed mid-day.

### Subscription lifecycle and enforcement

- Server-side capabilities must guard buttons, slash commands, shop purchases,
  background generation/grants and direct service calls, not merely hide UI.
- Expiry stops creation of new Premium quests/bounties and new daily skip-token
  grants. Already-active quests can finish and pay the reward terms committed
  when they started, including their committed Rank XP. Expired quests retain
  their documented partial-credit rules; do not retroactively invent rewards.
- Pause new Rank XP accrual for newly started work after lapse; keep earned XP,
  balances, inventory, history and rank settings. Read access, recovery, export,
  existing-quest collection and administrative safety controls stay available.
- Disable purchase/activation of new Rank-XP-only benefits when that capability
  is off. Preserve owned purchases; existing effects on grandfathered active
  quests need explicit tested handling. No silent conversion into HM.
- Preserve clan boosts already awarded through their recorded expiry. Do not
  start a new Premium clan objective after subscription lapse. Keep Premium
  configuration saved for resubscription; use documented free defaults for new
  free-tier work, not hidden paid customization that remains inadvertently active.
- Billing/entitlement records are guild-scoped and separate from player HM.
  Verify webhook authenticity, deduplicate events and handle out-of-order events;
  never accept a member-supplied Premium flag or client-only check.
- Payment-provider and Discord monetization eligibility/requirements must be
  verified before implementation. Cancellation, effective expiry, refunds,
  payment failure, outage/grace policy and server ownership transfer require
  documented decisions. Do not grant cross-server access based on a payer ID.
- Show clear upgrade/status information to authorized admins without spamming
  players. No billing rollout or pricing changes to Odinheim are authorized by
  this public-product plan.

## Verified blockers

| Area | Evidence in this checkout | Required extraction work |
|---|---|---|
| Packaging | `honour-marks/package.json`, index.js and src/ already separate the HM executable from Heimdall | Extract runtime, tests and clean install schema into the standalone distribution; do not ship production env files or datasets |
| Server defaults | `src/config.js` has Odinheim fallback HM/Clan Member role IDs and bounty channel ID despite its generic configuration comment | Remove private defaults; store per-guild bindings; missing setup must fail visibly, never target Odinheim |
| Permissions | `index.js` has hardcoded FORCE_COMPLETE_USER_ID | Replace personal bypass with explicit server-admin authorization and audit logging; scope every object lookup to guild |
| User identities | `schema.sql` keys hm_members by user_id; `quests.js:getMember(userId)` reads without guild | Composite guild/user identity and required guildId at all member query boundaries |
| Economy | hm_balances, hm_quest_counts, hm_prestige, hm_tutorial_progress have user-only primary keys | Composite guild/user keys, matching foreign keys, filters, upserts, constraints and views |
| Shop | hm_perks keyed (user_id,tree); hm_items keyed (user_id,tree,slot); hm_inventory unique (user_id,tree,boost_tier); shop.js has user-only reads/refunds | Include guild_id in every identity, read, debit, refund, uniqueness constraint and cache |
| Rank XP | src/xpqueue.js writes pending_rank_xp; bounty payout writes that table directly in index.js | One optional rank-reward adapter used by every payout path, including duplicate/payout-missing checks |
| Heimdall reads/writes | src/alerts.js and panels.js read clan_members; index.js account-change flow writes clan_members | Remove all mandatory Heimdall table dependencies from HM-only mode; isolate any future compatibility adapter |
| Rank economy dependencies | src/shop.js, quests.js, progress.js, clanpool.js and panels.js include XP boosts/items/rewards and the clan boost coin flip | Explicit policy for XP-disabled shops, perks and clan rewards; do not sell effects that do nothing |
| DMs | src/alerts.js uses fixed role 1579328918048084088; delivery receipt table already includes guild/user/event | Configure/create alert role per guild; render HM-only DMs without rank fields; retain opt-out and duplicate protection |
| Branding | src/panels.js has Odinheim emoji IDs, rank emojis and media URLs in this repository; src/shop.js includes prestige branding | Neutral configurable defaults and assets with established redistribution rights; no private emoji dependency |
| Setup/commands | src/setup.js and src/register.js provide useful setup and command-scope reconciliation | Test new guild onboarding, partial setup recovery, uninstall, and both development/global command registration |
| Background work | index.js loops over guilds for panels, expiry, bounties and clan pool | Isolate per-guild errors, bound work and outbound concurrency; avoid one failed guild stopping all others |
| Existing schema | schema.sql contains historical alterations and data backfills | New versioned install/migration scripts for a NEW database, not instructions to run historical scripts against Odinheim |
| Licensing | No repository license file found in the inspected root/second-level paths | Owner chooses code license; audit media and dependencies separately before redistribution |

This is a dependency inventory, not proof every unsafe query is enumerated.
Implementation must inventory every table, index, view, RPC, query, cache,
component ID handler, timer and idempotency key before claiming isolation.

## Product scope for the first release

Retain registration, solo quests, pool/party quests, bounties, HM currency,
shop, inventory, prestige, clan objectives/boosts, guide, leaderboard, logging,
and opt-in completion DMs. No Heimdall onboarding, tickets, voice management,
stream alerts, roster tenure ladder or weekly recap in the HM-only package.

Do not redesign existing bounty rewards during extraction. Any changed
player-facing bounty behavior still needs examples and approval first.

### Server-member HM administrator selection in `/setup`

Required standalone setup feature: an **HM Admins** option opens a private
Discord user-select member picker, so the operator selects existing members
of the server running setup rather than copying IDs or choosing users from
another server. Expose **Add HM Admins**, **Remove HM Admins**, and **View HM
Admins** controls, with pagination if the saved list exceeds one selector.
The removal picker must be restricted to currently delegated admins, or reject
selections not in that list without changing anything else.

- Only the server owner or a member with Discord Administrator permission may
  manage delegations or change this security setting. Re-fetch and check those
  permissions on every click, not only when opening setup. A delegated HM admin
  cannot appoint or remove other admins unless separately authorized by their
  Discord owner/Administrator status.
- Bootstrap permission always remains with the current server owner and Discord
  Administrators, so deleting a delegation cannot lock the server out. Do not
  require a hardcoded operator identity, an Odinheim role, or an existing
  delegated admin to perform first setup.
- Before saving, fetch every selected ID from the interaction's own guild and
  reject departed/non-member accounts and bots. Validate the complete selection
  before writes; a failed validation must not partially grant access. Reject
  DMs, cross-guild component reuse, and unauthorized/stale setup controls.
- Save an idempotent delegation per `(guild_id, user_id)` in a dedicated
  configuration table, with who granted it and when. Persist across restarts;
  never store this authorization only in a message or in global user settings.
- HM administration grants the bot's approved administrative operations only.
  It does not grant Discord Administrator, Manage Roles, channel permissions,
  force-completion of arbitrary quests, or access to another guild. Define and
  test the administrative command/action permission matrix before enabling it;
  especially sensitive operations stay owner/Discord-Administrator restricted
  unless explicitly approved. Discord permissions can still prevent bot actions.
- Re-fetch server membership for delegated-admin commands; leaving the server
  invalidates and removes that guild's delegation. Rejoining requires a fresh
  grant. Other guild delegations for that user remain untouched.
- Report additions/removals privately and audit actor, target and guild without
  public pings. Explicit confirmation shows the chosen members before grants
  or removals are committed; final confirmation revalidates authorization and
  targets. No password/token entry is part of this feature.

Example flow: `/setup` → **HM Admins** → **Add HM Admins** → select server
members → review selected members → **Confirm** → save → private result.
Removing access follows the same review/confirmation flow. This is a required
part of the standalone implementation, not a modification to Odinheim's
current `/setup` behavior in this planning PR.

### Rank mode contract

- `disabled` is the default. No query/write to clan_members or pending_rank_xp,
  no rank emoji lookup, and no rank fields in panels, guides, shop descriptions
  or DMs. HM awards/completions remain successful with no rank tables present.
- `internal` is proposed optional mode: a configurable per-guild XP ladder,
  guild/user balance and idempotent award ledger, independent of tenure and
  Discord roles. Enabling it must not imply automatic in-game promotions.
- A Heimdall/external adapter is a later opt-in integration, not required for
  the first public release and not permission to share Odinheim's database.
- All awards use the same adapter. Disabled mode explicitly returns a skipped
  result, not a failed payout or a fictional positive Rank XP award.
- UI capabilities come from mode, not scattered checks. Account changes in
  HM-only mode update HM identity without touching external roster records.

**Economy policy:** in HM-only mode, hide
Rank-XP-only purchases and boosts by default; retain meaningful HM benefits.
Clan objectives should select only enabled reward kinds (HM boost when Rank XP
is off). Document any impact on mixed-effect items/prestige. Do not silently
convert disabled XP effects into extra HM or alter Odinheim's economy.

## Safety architecture

1. Repository/service functions require guildId for every server-owned object.
   Resolving a quest by ID alone is insufficient; verify guild and actor/member
   eligibility before any mutation, even for forged/stale component IDs.
2. Use composite keys and database constraints as well as query filters.
   A service-role connection bypasses RLS: RLS alone is not tenant isolation.
3. Guild-scoped transactions/idempotency keys for credits, debits and completion
   claims. Audit creditHm's separate balance/ledger writes and party/solo
   delete-before-payout flows before claiming crash-safe rewards.
4. No test or installer uses production tokens, URLs, user IDs or live tables.
   Separate Discord application, test guilds, database and environment files.
5. Validate setup permissions/role hierarchy. Never request Administrator as
   the default convenience permission; document required channel/role access
   and member intent requirements, and surface failure reasons.
6. Keep hiscores concurrency/cache/retry protections; test burst behavior.
   DMs stay opt-in; closed DMs must not fail payouts. Delivery reservations are
   best effort, not an exactly-once delivery guarantee from Discord.
7. Bound and redact logs; document retention/export/delete behavior, owner
   support contact and privacy terms. Do not ship unrestricted public RPCs or
   anon-key write access to the economy.

## Phased implementation with exit criteria

### Phase 1 — separate package and clean boot

Create the standalone package in a separate directory, with Node 22+, lockfile,
neutral configuration, example env, no secrets, clean SQL installation and
operator README. Add startup validation and a migration version check. Include
the server-member HM administrator picker, persistent delegation table and
owner/Discord-Administrator bootstrap described above.

Exit: boots against a fresh test database/application, completes setup in a
test guild, and makes no request to Odinheim IDs/assets/database by default.
Odinheim runtime/package files remain unchanged.

### Phase 2 — guild-scoped persistence

Refactor identities, balances, counters, inventory, boosts, prestige, completion
history and leaderboard views together. Include guild in mutation filters,
onConflict targets and idempotency semantics. Add atomic payout/shop primitives.

Exit: same Discord user in test guild A and B has independent RSNs, balances,
quests, purchases, skips, prestige and alerts. A cross-guild object ID cannot be
read, joined, cancelled, completed, refunded, force-completed or reset.

### Phase 3 — optional rank mode and capability-aware economy/UI

Implement HM-only mode first; then the approved internal rank mode. Replace
all direct rank queue/roster dependencies including bounty self-heal checks,
account-change code, guide, rank emojis, DMs and clan boost selection.

Exit: complete solo, pool and bounty payouts with rank tables entirely absent;
no rank-related failure, field or useless shop purchase appears. Enabled mode
awards once, reports truthful next-tier progress and reaches max rank cleanly.

### Phase 4 — operator package and acceptance pilot

Document Discord application creation/invitation, intents, bot hierarchy,
Supabase installation, migrations, backup/restore, Windows PM2 and generic
Node hosting, upgrades and troubleshooting. Supply health checks and secret
handling instructions. No paid service is mandatory for a small pilot; free
plans still have quotas and availability limits, not unlimited hosting.

Exit: an operator follows the documentation from scratch without the author
manually repairing the DB. Exercise two test guilds and restart/failure cases.
Check asset/license/privacy readiness before calling it a public release.

### Phase 5 — release gate

Owner approves name/license and destination repository. Prepare a tagged
release only after clean-install, isolation and entitlement tests pass.
The hosted public launch additionally requires the subscription lifecycle,
provider compliance and capacity gates described above. No unlimited-clan or
zero-operating-cost promise is made. A private self-hosted test deployment may
validate extraction, but is not the proposed paid distribution model.

## Required regression matrix

- Fresh DB install, rerun installer, supported upgrade and restore.
- Two guilds, same user, separate registrations/shops/quests/DM subscriptions.
- Cross-guild malicious/stale IDs denied before mutation; role change rechecked.
- Role pickup/drop, alert toggle, setup failure and channel deletion recovery.
- HM admin picker lists/selects only the setup guild's members; add/remove/list
  persist through restart; repeated grants do not duplicate; non-member and bot
  selections fail without partial grants; final confirmation rechecks the actor.
- Delegated HM admins cannot delegate; owner/Discord Administrators retain
  bootstrap access; leaving revokes delegation and rejoining does not restore it;
  the same user in another guild gains no authority there. Test forged component
  IDs, DMs, revoked permissions, and unauthorized removals.
- Solo, pool/party, bounty and clan completions; cancellations/expiry; no payout
  duplication after retries, concurrency, interruption or delivery failures.
- Hiscores timeout/404/429/invalid data; preserve baselines and accurate errors.
- Rank disabled without Heimdall tables; enabled/configured ladder; no-op
  benefits hidden and truthful disabled-mode clan rewards.
- Panel pagination, guide/embed budgets, rank projections and no public pings.
- Free servers can purchase Item Tier 1 and Perk Tiers 1–2, but not Item
  Tiers 2–3 or Perk Tiers 3–5; subscribed servers can upgrade sequentially
  through Item Tier 3 and Perk Tier 5. Reject
  stale-button upgrades after expiry without debiting HM. Retain prior ownership
  and permitted benefits through lapse and renewal; no duplicate charges.
- Free/Premium feature matrix enforced across interactions, services and timers;
  daily token grants deduplicate per guild/user/reset; no unsubscribed backfill.
- Subscription lapse preserves tokens and active quest rewards; renewals do not
  double-grant; existing inventory remains usable; no cross-guild entitlement.
- Duplicate/out-of-order billing events, forged webhooks, provider outage and
  cancellation/refund scenarios follow the agreed entitlement policy.
- Background guild failure does not block other guilds; fresh registration and
  bot restart cannot replay old awards or leak settings/data between guilds.

## Immediate next step

Review the updated Premium scope, then choose the billing/hosting approach
after verifying Discord and provider requirements. Build Phase 1 separately,
followed by guild isolation, optional Rank XP and centralized capabilities.
Keep payment activation gated on lifecycle and entitlement tests. No production SQL or restart is necessary
for this documentation-only PR.
