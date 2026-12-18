# Targeted channel permission cleanup: 450456228955422721

Owner requested removal of this user's personal permission entry from every
channel. This does not remove server roles, kick/ban the user, unlink their
identity, or change XP or balances.

The pending nickname gate can create a personal deny on every channel when a
member has Clan Member plus Unverified. A permission-list entry is not proof
of granted access. The affected user's live roles were not available during
this change, so this is a code-path explanation, not a verified live diagnosis.

## Behavior

- On Heimdall startup and each privacy sync, fetch the guild channel list and
  remove only member overwrites for 450456228955422721, including categories,
  unmanaged channels and channels previously placed under manual control.
- This explicitly requested cleanup overrides the manual-channel guard only
  for that user. Other members and role overwrites are not deleted by cleanup.
- Generic onboarding/orientation allow/block helpers remove any existing entry
  for this user rather than writing an allow or deny. Other members retain
  the existing onboarding gates. Static privacy sync no longer preserves this
  user's stale member overwrite.
- Removal is idempotent and logged per channel, with removed/failed totals.
  Failure on one channel does not stop cleanup elsewhere. Failures retry at
  the next privacy sync/startup. Channels without overwrite support are skipped.
- This is a standing exception: manually adding this user as a member overwrite
  later will be undone by the next cleanup. Their visibility now depends on
  roles, @everyone and normal Discord permissions (including Administrator).
  In particular, nickname-gate per-member restrictions no longer apply to them.
- Existing ticket/compliment channels are included as requested. Removing a
  personal ticket allow may remove their ticket access unless roles grant it.
  Ticket creation itself retains its existing privacy contract; if this user
  opens a new ticket, its personal allow will be removed by the next cleanup.
- This only controls Heimdall. Other bots or humans can still write overwrites;
  the periodic cleanup removes them again but is not a real-time Discord ban
  on creating such entries. It does not modify thread membership.

## After authorized merge

No SQL; restart only Heimdall:

```powershell
cd C:\Users\artil\OneDrive\Documents\Odinheim\discordonboardingbot
git pull
pm2 restart heimdall
pm2 logs heimdall --lines 150 --nostream
```

Inspect `[OverwriteCleanup]` logs. `failed=0` is required; individual errors
identify channels still needing attention. The bot needs channel visibility
and permission to manage those overwrites. Verify in Discord that the user's
member entry is gone, other entries remain, and the entry does not return at
the next sync. Do not claim live cleanup merely because the PR merged.

Automated coverage: `node test/channel-overwrite-cleanup.test.js`, plus existing
pending-onboarding, orientation, manual-permission and privacy regression tests.
