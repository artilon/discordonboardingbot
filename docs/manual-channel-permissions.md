# Owner-controlled channel permissions

Confirmed owner: `351190870416031744`.

After deployment, a channel permission-overwrite create, update or delete by
this user permanently transfers that channel to manual permission control.
A permission-overwrites change on the channel audit entry is also recognized.
Renaming a channel does not transfer control. Edits by other admins or bots do
not opt a channel out. Editing a category's permissions also exempts its direct
children, whether synced or not (existing channel privacy automation only
manages Discord categories and their direct children).

All Heimdall recurring overwrite writers respect the exemption: static privacy,
Send Polls grants, nickname onboarding blocks/cleanup and orientation allows/
cleanup. Role assignment, quest logic, messages and other bots are unchanged.
On manually controlled channels you are responsible for access restrictions,
including hiding orientation after acceptance and nickname verification gates.
Existing member overwrites are not removed when transferring control: inspect
these along with role overwrites when configuring the channel yourself.

## Required deployment setup

- Grant Heimdall **View Audit Log** in the server. No Administrator permission
  is required. The bot requests GuildModeration for audit-log Gateway events;
  this is not a privileged-intent toggle.
- After approved merge, pull and restart **heimdall only**. No SQL.
- Wait until startup is complete, then make your channel permission edits.
- Look for `[ManualPermissions] Owner override: ... channel=...` in PM2 logs.
- Check that the role overwrite survives a privacy sync and a restart.

State is atomically saved to `data/manual-channel-permissions.json` under the
repository directory. It is ignored by Git and survives normal git pulls and
PM2 restarts. Back up this file; use persistent disk when moving deployments.
Unreadable/corrupt/unwritable state or unavailable audit logs pause permission
automation rather than risk overwriting owner changes. Fix the logged problem
and restart after storage failures; do not delete state as routine maintenance.

The first installation starts tracking at startup, not old edits which were
already reverted. Audit scanning is paginated from a persisted checkpoint to
recover edits made during downtime, within Discord's audit retention. A bot
outage beyond available audit history cannot reconstruct expired entries.
There is no new UI for restoring automation in this patch. To restore a channel,
stop Heimdall, back up the state file, remove that channel's key from the guild's
`channels` object, and restart. If its category is manual, that category must
also be restored before the child can become automated again.

Live channel-overwrite changes invalidate the audit cache and briefly pause
writes to give the audit entry time to arrive. Audit results are shared across
writes for five seconds; audit events immediately persist owner exemptions.
As with any remote API integration, an already-in-flight overwrite request
cannot be recalled when an owner edits at precisely the same moment. If an
edit races an in-flight sync, wait for the owner-override log and reapply it;
subsequent syncs leave that channel alone. Audit delivery is not instantaneous.

Tests cover owner vs other actors, overwrite create/update/delete, category
inheritance, restart, paginated offline recovery, quiet period, audit failure
and corrupt state. Existing orientation/onboarding/privacy regressions remain
separate. Tests do not perform real Discord permission edits.
