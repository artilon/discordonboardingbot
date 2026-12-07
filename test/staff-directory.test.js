const assert = require('assert');
const { EventEmitter } = require('events');
const { buildDirectory, startStaffDirectory, RANKS, MARKER } = require('../staff-directory');
const member = (id, ranks) => ({ id, displayName: id, guild: { id: 'guild' }, roles: { cache: new Set(ranks.map(i => RANKS[i][1])) } });
(async () => {
  const members = new Map([
    ['owner', member('owner', [0, 2, 3])],
    ['co', member('co', [1])],
    ['leader', member('leader', [2])],
    ['junior', member('junior', [4])],
    ['normal', member('normal', [])],
  ]);
  let payload = buildDirectory(members);
  assert.deepEqual(payload.embeds[0].fields.map(f => f.name), RANKS.map(r => r[0]));
  assert.equal(payload.embeds[0].fields[0].value, '<@owner>');
  assert.equal(payload.embeds[0].fields[2].value, '<@leader>');
  assert.ok(payload.embeds[0].fields[3].value.includes('<:ingame_staff:1561542372213661777>'));
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.ok(!JSON.stringify(payload).includes('<@normal>'));
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  let sent = 0, edited = 0, fetched = 0, unarchived = 0;
  let post = { id: 'post', author: { id: 'bot' }, embeds: [{ footer: { text: MARKER } }],
    edit: async p => { edited++; payload = p; return post; } };
  const thread = {
    isThread: () => true,
    archived: true,
    setArchived: async () => { unarchived++; thread.archived = false; },
    guild: { id: 'guild', members: { cache: members, fetch: async () => { fetched++; } } },
    messages: { fetch: async query => {
      if (typeof query === 'object') return new Map([['post', post]]);
      if (!post) throw Object.assign(new Error('gone'), { code: 10008 });
      return post;
    } },
    send: async p => { sent++; payload = p; post = { id: 'new', edit: async () => post }; return post; },
  };
  client.channels = { fetch: async () => thread };
  const directory = startStaffDirectory(client, { debounceMs: 1 });
  try {
    await new Promise(setImmediate);
    assert.equal(sent, 0); // restart recovery edits the existing post
    assert.equal(edited, 1);
    assert.equal(fetched, 1);
    assert.equal(unarchived, 1);
    await directory.sync();
    assert.equal(edited, 1); // unchanged does not edit
    members.delete('leader');
    client.emit('guildMemberRemove', member('leader', [2]));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(edited, 2);
    assert.equal(payload.embeds[0].fields[2].value, 'None currently assigned.');
    post = null;
    await directory.sync();
    assert.equal(sent, 1);
    assert.equal(client.listenerCount('guildMemberUpdate'), 1);
  } finally { directory.stop(); }
  assert.equal(client.listenerCount('guildMemberUpdate'), 0);
  console.log('[staff-directory] 16 checks passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
