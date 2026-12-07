"use strict";
const assert = require('assert');
const { createFakeSupabase } = require('./fake-supabase');
const fake = createFakeSupabase({
  hm_balances: [{ guild_id: 'g', user_id: 'u', balance: 1300 }],
  clan_members: [{ id: 1, rsn: 'Player', user_id: 'u', active: true, tenure_xp: 5000, bonus_xp: 2500, xp: 7500 }],
  hm_members: [{ guild_id: 'g', user_id: 'u', rsn: 'Player' }],
  pending_rank_xp: [
    { guild_id: 'g', user_id: 'u', amount: 2500, consumed_at: null },
    { guild_id: 'g', user_id: 'u', amount: 99999, consumed_at: 'already-consumed' },
  ],
});
const db = { from(table) {
  const query = fake.from(table);
  if (table === 'hm_alert_deliveries') {
    const insert = query.insert;
    query.insert = row => {
      if ((fake.db[table] || []).some(r => r.guild_id === row.guild_id && r.user_id === row.user_id && r.event_key === row.event_key)) {
        return Promise.resolve({ error: { code: '23505' } });
      }
      return insert(row);
    };
  }
  return query;
} };
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { getSupabase: () => db } };
const alerts = require('../src/alerts');
let sends = [], blocked = false, refreshes = 0;
const roles = new Set([alerts.HM_ALERT_ROLE_ID]);
const member = { id: 'u', roles: {
  cache: roles,
  add: async role => roles.add(role),
  remove: async role => roles.delete(role),
}, send: async payload => {
  if (blocked) throw new Error('Cannot send messages to this user');
  sends.push(payload);
} };
const guild = { members: { fetch: async argument => {
  if (argument) { assert.equal(argument.force, true); refreshes++; return member; }
  return new Map([['u', member]]);
} }, roles: { fetch: async () => ({ editable: true }) } };
alerts.initAlerts({ guilds: { fetch: async () => guild } });
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`  ok - ${name}`); }
(async () => {
  const event = { guildId: 'g', userId: 'u', eventKey: 'solo:1', name: 'Daily Crafting', hm: 300, rankXp: 2500 };
  await check('opted-in user gets one DM with post-award totals and queued XP', async () => {
    await alerts.notifyCompletion(event);
    assert.equal(sends.length, 1);
    const fields = sends[0].embeds[0].fields;
    assert.equal(fields[0].value, '300 HM');
    assert.equal(fields[1].value, '1,300 HM');
    assert.equal(fields[2].value, '2,500 Rank XP');
    assert.match(fields[3].value, /10,000 Rank XP to Mithril/);
    assert.ok(refreshes >= 2);
  });
  await check('durable receipt suppresses duplicates after notifier reinitialization', async () => {
    alerts.initAlerts({ guilds: { fetch: async () => guild } });
    await alerts.notifyCompletion(event);
    assert.equal(sends.length, 1);
  });
  await check('dropping role prevents new completion DMs', async () => {
    roles.clear();
    await alerts.notifyCompletion({ ...event, eventKey: 'solo:2' });
    assert.equal(sends.length, 1);
    assert.equal(fake.db.hm_alert_deliveries.length, 1);
    roles.add(alerts.HM_ALERT_ROLE_ID);
  });
  await check('blocked DMs are recorded without throwing or affecting rewards', async () => {
    blocked = true;
    await alerts.notifyCompletion({ ...event, eventKey: 'bounty:1' });
    assert.equal(fake.db.hm_alert_deliveries.find(r => r.event_key === 'bounty:1').status, 'failed');
    blocked = false;
  });
  await check('missing roster link is explicit rather than invented next-rank XP', async () => {
    const payload = alerts.buildAlert(event, { balance: 5, rankTotal: null });
    assert.match(payload.embeds[0].fields[3].value, /Unavailable/);
    const max = alerts.buildAlert(event, { balance: 5, rankTotal: 1045000 });
    assert.match(max.embeds[0].fields[3].value, /Maximum rank/);
  });
  await check('clan completion DMs describe the boost with zero direct rewards', async () => {
    await alerts.notifyClanCompletion('g', { created_at: 'start', quest_type: 'skill_xp' }, { kind: 'rank_xp', expiresAt: new Date('2026-12-01') });
    const embed = sends.at(-1).embeds[0];
    assert.match(embed.description, /no direct HM or Rank XP/);
    assert.equal(embed.fields[0].value, '0 HM');
    assert.equal(embed.fields[2].value, '0 Rank XP');
  });
  await check('toggle button drops and picks up the existing role', async () => {
    let reply;
    const interaction = { guildId: 'g', guild, user: { id: 'u' },
      deferReply: async payload => assert.equal(payload.flags, 64),
      editReply: async payload => { reply = payload.content; },
    };
    await alerts.handleAlertToggle(interaction);
    assert.equal(roles.has(alerts.HM_ALERT_ROLE_ID), false);
    assert.match(reply, /disabled/);
    await alerts.handleAlertToggle(interaction);
    assert.equal(roles.has(alerts.HM_ALERT_ROLE_ID), true);
    assert.match(reply, /enabled/);
  });
  await check('claim panel has five valid buttons including the alert toggle', async () => {
    const { renderClaimPanel } = require('../src/panels');
    const panel = renderClaimPanel()[0];
    assert.equal(panel.components[0].components.length, 5);
    assert.equal(panel.components[0].components[4].data.custom_id, 'hm_toggle_alerts');
    assert.equal(panel.components[0].components[4].data.label, "Receive DM's On/Off");
    assert.ok(panel.embed.data.description.length <= 4096);
  });
  await check('actual solo and pool payout paths send personal reward amounts', async () => {
    const { completeSoloQuest, completePartyQuest } = require('../src/progress');
    const { config } = require('../src/config');
    const solo = { id: 100, guild_id: 'g', user_id: 'u', quest_type: 'daily', tree: 'production', difficulty: 'normal', hm_reward: 100, targets: { skills: { crafting: 1000 } } };
    fake.db.hm_quests = [solo];
    const start = sends.length;
    const result = await completeSoloQuest(solo, { guildId: 'g', userId: 'u', memberRsn: 'Player' });
    assert.ok(result.ok);
    assert.equal(sends.length, start + 1);
    assert.equal(sends.at(-1).embeds[0].fields[0].value, '100 HM');
    assert.equal(sends.at(-1).embeds[0].fields[2].value, `${config.rankXp.quest_solo_daily.toLocaleString()} Rank XP`);
    const pool = { id: 101, guild_id: 'g', size: 'pool', tree: 'production', difficulty: 'normal', hm_reward: 613, members: ['u'], targets: { skills: { crafting: 350000 } } };
    fake.db.hm_party_quests = [pool];
    await completePartyQuest(pool, null);
    assert.equal(sends.length, start + 2);
    assert.equal(sends.at(-1).embeds[0].fields[0].value, '613 HM');
    assert.equal(sends.at(-1).embeds[0].fields[2].value, `${config.rankXp.quest_party_pool.toLocaleString()} Rank XP`);
    await completePartyQuest(pool, null);
    assert.equal(sends.length, start + 2);
  });
  await check('bounty payout hook DMs actual awards only after credits succeed', async () => {
    // index.js logs in at module scope. Execute its exact payout primitive
    // with injected dependencies rather than a parallel implementation.
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    const start = source.indexOf('async function completeBountyAcceptance(');
    const end = source.indexOf('// ── Interaction: slash commands', start);
    const { creditHm, getMember } = require('../src/quests');
    const make = credit => new Function('getSupabase', 'getMember', 'creditHm', 'notifyCompletion', 'logEvent',
      source.slice(start, end) + '\nreturn completeBountyAcceptance;')(() => db, getMember, credit, alerts.notifyCompletion, () => {});
    fake.db.hm_bounty_acceptances = [{ id: 200, user_id: 'u' }];
    const bounty = { id: 200, guild_id: 'g', title: 'Craft supplies', hm_reward: 375, rank_xp_reward: 1125 };
    const count = sends.length;
    assert.equal(await make(creditHm)(bounty, { id: 200, user_id: 'u' }, 1), true);
    assert.equal(sends.length, count + 1);
    assert.equal(sends.at(-1).embeds[0].fields[0].value, '375 HM');
    assert.equal(sends.at(-1).embeds[0].fields[2].value, '1,125 Rank XP');
    assert.equal(await make(async () => ({ ok: false }))({ ...bounty, id: 201 }, { id: 201, user_id: 'u' }, 1), false);
    assert.equal(sends.length, count + 1);
  });
  console.log(`[alerts] ${passed} checks passed.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
