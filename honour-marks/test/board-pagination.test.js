const assert = require('assert');
const { createFakeSupabase } = require('./fake-supabase');
const members = Array.from({ length: 23 }, (_, i) => ({ user_id: `u${i}`, guild_id: 'g', rsn: `Name${String(i).padStart(2, '0')}`, display_name: `Name${String(i).padStart(2, '0')}` }));
const fake = createFakeSupabase({
  hm_members: members,
  hm_member_totals: members.map((m, i) => ({ ...m, total_earned: 10000 - i * 100, balance: 20 })),
  clan_members: members.map(m => ({ ...m, active: true, confirmed_rank: 'Steel' })),
  hm_quests: members.map((m, i) => ({ id: i, ...m, quest_type: 'daily', tree: 'production', expires_at: '2027-01-01', baseline: { skills: {} }, targets: { skills: { crafting: 10000 } } })),
  hm_party_quests: [{ id: 100, guild_id: 'g', size: 'pool', tree: 'production', members: members.map(m => m.user_id), baseline: {}, targets: { skills: { crafting: 100000 } }, expires_at: '2027-01-01' }],
});
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { getSupabase: () => fake } };
const jagex = require('../src/jagex');
const jagexPath = require.resolve('../src/jagex');
require.cache[jagexPath].exports = { ...jagex, fetchHiscores: async () => ({ skills: { crafting: { experience: 2000 } }, bosses: {} }) };
const { renderDatabase, renderQuestBoard, syncPanel, moveBoardPage } = require('../src/panels');
(async () => {
  const leaderboard = await renderDatabase('g');
  assert.equal(leaderboard.length, 3);
  assert.equal((leaderboard[0].embed.data.description.match(/\*\*#\d+/g) || []).length, 10);
  assert.ok(leaderboard[1].embed.data.description.includes('#11 — <:steel:1561542523946537030> Name10'));
  assert.ok(leaderboard[2].embed.data.description.includes('#23 —'));
  const quests = await renderQuestBoard('g');
  assert.equal(quests.length, 6); // 3 solo + 3 participant pages
  for (const page of quests) {
    const desc = page.embed.data.description;
    assert.ok((desc.match(/<@u\d+>/g) || []).length <= 10);
    assert.ok(desc.length <= 4096);
  }
  assert.ok(quests[0].embed.data.description.indexOf('Name00') < quests[0].embed.data.description.indexOf('Name09'));
  assert.ok(quests[5].embed.data.description.includes('<@u22>'));
  const store = new Map();
  let sends = 0, deletes = 0;
  const channel = {
    id: 'channel', messages: { fetch: async id => store.get(id) || null },
    send: async payload => {
      const message = { id: `msg${++sends}`, ...payload,
        edit: async update => Object.assign(message, update),
        delete: async () => { deletes++; store.delete(message.id); },
      };
      store.set(message.id, message); return message;
    },
  };
  // Simulate old multi-post ledger entries: surplus must be cleaned.
  const old = await channel.send({});
  fake.db.hm_panels = [{ guild_id: 'g', panel_key: 'database', page_index: 1, channel_id: 'channel', message_id: old.id }];
  await syncPanel('g', channel, 'database', leaderboard);
  assert.equal(deletes, 1);
  assert.equal(store.size, 1);
  const message = [...store.values()][0];
  assert.ok(message.embeds[0].data.description.includes('#1 —'));
  moveBoardPage('g', 'database', 1);
  await syncPanel('g', channel, 'database', leaderboard);
  assert.ok(message.embeds[0].data.description.includes('#11 —'));
  assert.equal(store.size, 1);
  moveBoardPage('g', 'database', 999);
  await syncPanel('g', channel, 'database', leaderboard);
  assert.equal(message.components.at(-1).components[2].data.disabled, true);
  await syncPanel('g', channel, 'database', leaderboard.slice(0, 1));
  assert.equal(message.components.at(-1).components[0].data.disabled, true);
  assert.equal(store.size, 1);
  console.log('[board-pagination] pagination, rank emoji, pool names and single-post checks passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
