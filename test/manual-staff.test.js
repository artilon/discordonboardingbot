const assert = require('assert');
const { buildDirectory, handleManualStaffCommand, RANKS, MANUAL_COMMAND } = require('../staff-directory');
(async () => {
  const payload = buildDirectory(new Map(), [{ rsn: 'Offline One', rank: 'staff' }, { rsn: 'Offline Two', rank: 'jrstaff' }]);
  assert.ok(payload.embeds[0].fields[3].value.includes('`Offline One`'));
  assert.ok(payload.embeds[0].fields[4].value.includes('`Offline Two`'));
  assert.ok(payload.embeds[0].fields[4].value.includes('<:ingame_jrstaff:1561542308233744434>'));
  assert.ok(payload.embeds[0].fields[3].value.includes('**In Game Staff**'));
  assert.ok(payload.embeds[0].fields[4].value.includes('**In Game Jr. Staff**'));
  assert.ok(!JSON.stringify(payload).includes('In-game only'));
  assert.equal(payload.embeds[0].fields.length, 5);
  assert.equal(MANUAL_COMMAND.options.length, 3);
  const state = [];
  const db = { from(table) {
    assert.equal(table, 'clan_manual_staff');
    return {
      upsert: async row => {
        const index = state.findIndex(r => r.guild_id === row.guild_id && r.rsn_key === row.rsn_key);
        if (index === -1) state.push(row); else state[index] = row;
        return { error: null };
      },
      delete: () => ({ eq: (_g, guild) => ({ eq: async (_k, key) => {
        const index = state.findIndex(r => r.guild_id === guild && r.rsn_key === key);
        if (index !== -1) state.splice(index, 1);
        return { error: null };
      } }) }),
      select: () => ({ eq: async () => ({ data: state, error: null }) }),
    };
  } };
  let allowed = true, refreshed = 0, reply;
  const guild = { id: 'g', members: { fetch: async () => ({ roles: { cache: new Set(allowed ? [RANKS[0][1]] : []) } }) } };
  const client = { channels: { fetch: async () => ({ guild }) } };
  const interaction = (action, rsn = 'Offline One', rank = 'staff') => ({
    guild, user: { id: 'admin' },
    options: { getSubcommand: () => action, getString: key => key === 'rsn' ? rsn : rank },
    deferReply: async p => assert.equal(p.flags, 64),
    editReply: async p => { reply = p.content; },
  });
  const run = async (action, rsn, rank, refresh = async () => { refreshed++; }) =>
    handleManualStaffCommand(interaction(action, rsn, rank), client, () => db, refresh);
  await run('add');
  assert.equal(state.length, 1);
  assert.equal(refreshed, 1);
  await run('add', 'offline one', 'jrstaff');
  assert.equal(state.length, 1);
  assert.equal(state[0].rank, 'jrstaff');
  await run('list');
  assert.match(reply, /offline one/);
  allowed = false;
  await run('remove');
  assert.equal(state.length, 1);
  assert.match(reply, /Only Owners/);
  allowed = true;
  await run('add', '@everyone');
  assert.equal(state.length, 1);
  assert.match(reply, /valid in-game name/);
  await run('add', 'Offline Two', 'staff', async () => { throw new Error('Discord unavailable'); });
  assert.equal(state.length, 2);
  assert.match(reply, /Entry saved/);
  await run('remove', 'OFFLINE ONE');
  assert.equal(state.length, 1);
  assert.equal(state[0].rsn, 'Offline Two');
  console.log('[manual-staff] checks passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
