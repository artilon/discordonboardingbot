const assert = require('assert');
const bot = require('../onboarding.js');
(async () => {
  let removed = 0;
  let writes = 0;
  let failure = null;
  bot.client.channels.fetch = async () => ({
    isTextBased: () => true,
    messages: { fetch: async () => {
      if (failure) throw failure;
      return { delete: async () => { removed++; } };
    } },
  });
  const db = { from: () => ({ update: () => ({ eq: async () => { writes++; return { error: null }; } }) }) };
  const row = () => ({ id: 1, pending_alert_type: 'member_left', pending_alert_message_id: 'old' });
  let member = row();
  await bot.clearObsoleteStaffAlert(db, member);
  assert.equal(removed, 1);
  assert.equal(writes, 1);
  assert.equal(member.pending_alert_message_id, null);
  failure = { code: 50013, message: 'Missing permissions' };
  member = row();
  await assert.rejects(bot.clearObsoleteStaffAlert(db, member));
  assert.equal(writes, 1);
  assert.equal(member.pending_alert_message_id, 'old');
  failure = { code: 10008 };
  await bot.clearObsoleteStaffAlert(db, member);
  assert.equal(writes, 2);
  assert.equal(member.pending_alert_type, null);
  console.log('[obsolete-staff-alert] 8 checks passed.');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
