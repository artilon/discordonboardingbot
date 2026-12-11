# Staff orientation access regression

## Confirmed code defect

The privacy heartbeat calls the orientation gate followed by the pending
nickname gate. For a nickname-verified member still awaiting staff orientation,
the first call created a personal View Channel allow on 1559995329825472542.
The second call unconditionally deleted it as part of generic cleanup. The
member could therefore lose orientation access without receiving any verified
role, independently of whether an acceptance button was clicked.

The reported member's historical button click is not established by the
provided log tail. Rate-limited member-list requests can also delay heartbeat
repairs; they do not establish which button was clicked or whether a grant
failed. Those separate rate-limit issues are not changed in this patch.

## Behavior after this patch

- Generic cleanup maintains orientation access for pending Staff/Jr. Staff or
  Leaders rather than deleting the orientation gate's temporary allow.
- Pending nickname verification still takes precedence over orientation.
- Button handling defers privately and force-fetches current member roles.
- A Jr. Staff/Staff member clicking the Leader button gets guidance to use
  "I Accept Staff/Jr. Staff Role"; no role or overwrite changes occur in that
  denial path. The reverse guidance exists for Leaders clicking Staff.
- Correct Staff/Jr. Staff acceptance adds 1559997317325656094. Leader acceptance
  adds the existing Verified Leader role. Base roles are never removed.
- The handler force-fetches again to verify the grant, replies with confirmation,
  then reconciles orientation access. Concurrent role-change reconciliation can
  also hide orientation once the verified role is present.
- Fetch/grant/verification failures return a private error; the handler does not
  intentionally remove orientation access. Entry/denial/success/error logging
  identifies the member and relevant button or grant.

## Deployment and live check (after authorized merge)

No SQL. Restart only Heimdall, not Honour Marks:

```powershell
cd C:\Users\artil\OneDrive\Documents\Odinheim\discordonboardingbot
git pull
pm2 restart heimdall
pm2 logs heimdall --lines 100 --nostream
```

For member 1315551094268760095, confirm their Jr. Staff role is still present
and nickname onboarding is complete. Startup privacy reconciliation should
restore orientation access; inspect logs if it does not. Do not remove base
roles or grant unrelated access to work around the gate.

Have them try the Leader button: expect private guidance, no verified role,
and orientation still visible. Then try Staff/Jr. Staff: expect Verified Staff
1559997317325656094 and staff-channel access. Inspect logs and Discord roles;
absence of an error alone is not evidence of success. Check Heimdall has Manage
Roles and is above the verified roles in the role hierarchy if Discord rejects
the grant. Never reset the member's XP or identity as part of this repair.

Automated regression: `node test/orientation-access.test.js` (32 checks), plus
existing privacy and pending-onboarding tests. Tests use fake Discord objects;
live access and role grants still require the above verification.
