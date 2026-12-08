const assert = require('assert');
const bot = require('../onboarding');
const { createFakeSupabase } = require('../honour-marks/test/fake-supabase');
(async () => {
  const members = Array.from({ length: 6 }, (_, i) => ({ rsn: `Player${i + 1}`, user_id: `u${i + 1}`, active: true, xp: 100 }));
  const baseline = bot.getRecapWindowByIndex(0);
  const window = bot.getRecapWindowByIndex(1);
  const db = createFakeSupabase({ clan_members: members, weekly_recap_snapshots: members.map(m => ({ week_key: baseline.weekKey, rsn: m.rsn, skills: {}, activities: {}, rank_xp: 0 })) });
  bot.config.supabase = db;
  const nicknames = new Map(members.map(m => [m.user_id, { id: m.user_id, displayName: `Nick ${m.rsn}`, user: { bot: false } }]));
  bot.client.guilds.cache.set('guild', { members: { fetch: async () => nicknames } });
  const posted = [];
  bot.client.channels.fetch = async () => ({ isTextBased: () => true, send: async payload => { posted.push(payload); return { id: 'recap' }; } });
  bot.config.hiscoreFetcher = async rsn => {
    const i = Number(rsn.replace('Player', ''));
    return {
      skills: Object.entries({ Attack: 10, Defence: 20, Strength: 30, Hitpoints: 10000, Magic: 40, Ranged: 50, Prayer: 60,
        Mining: 300, Crafting: 200, Firemaking: 100, Runecraft: 50, Sailing: 25, Slayer: 10 }).map(([name, xp]) => ({ name, xp: xp * i })),
      activities: [{ name: 'Zulrah', score: 40 * i }, { name: 'Vorkath', score: 30 * i }, { name: 'Giant Mole', score: 20 * i }, { name: 'Kraken', score: 10 * i }],
    };
  };
  const result = await bot.runWeeklyRecap(window);
  assert.equal(result.data.slayers.length, 5);
  assert.equal(result.data.skillers.length, 5);
  assert.equal(result.data.slayers[0].name, 'Nick Player6');
  assert.equal(result.data.slayers[0].amount, 10210 * 6); // all seven combat skills, including HP
  assert.equal(result.data.skillers[0].amount, 685 * 6); // includes Slayer, Sailing and Runecraft
  assert.equal(result.data.xpGainers[0].amount, (10210 + 685) * 6);
  assert.deepEqual(result.data.mostTrainedSkills.map(e => e.name), ['Mining', 'Crafting', 'Firemaking']);
  assert.deepEqual(result.data.mostKilledBosses.map(e => e.name), ['Zulrah', 'Vorkath', 'Giant Mole']);
  assert.equal(result.data.mostTrainedSkills[0].amount, 300 * 21);
  assert.equal(result.data.mostKilledBosses[0].amount, 40 * 21);
  const fields = posted[0].embeds[0].data.fields;
  assert.ok(fields.find(f => f.name.includes('Top 5 Combat Earners')).value.includes('Nick Player6'));
  assert.ok(fields.find(f => f.name.includes('Top 5 Skillers')).value.includes('4,110'));
  assert.equal(fields.find(f => f.name.includes('Most Trained Skills')).value.split('\n').length, 3);
  assert.equal(fields.find(f => f.name.includes('Most Killed Bosses')).value.split('\n').length, 3);
  assert.ok(posted[0].embeds[0].length <= 6000);
  const replay = await bot.repostWeeklyRecap(window);
  assert.deepEqual(replay.data, result.data);
  assert.deepEqual(posted[1].embeds[0].data.fields, fields);
  const acc = bot.newRecapAccumulator();
  bot.accumulateRecapGains(acc, 'New', null, { skills: { Attack: 999 }, activities: {} });
  assert.equal(acc.slayers.length + acc.skillers.length, 0);
  bot.accumulateRecapGains(acc, 'Reset', { skills: { Hitpoints: 100, Mining: 100 } }, { skills: { Hitpoints: 50, Mining: 50 }, activities: {} });
  assert.equal(acc.slayers.length + acc.skillers.length, 0);
  console.log('[weekly-recap-categories] 19 checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
