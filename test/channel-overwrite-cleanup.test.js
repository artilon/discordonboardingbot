const assert = require('node:assert/strict');
const { OverwriteType } = require('discord.js');
const { EXCLUDED_CHANNEL_OVERWRITE_USER_ID: target, cleanupExcludedChannelOverwrites } = require('../channel-overwrite-cleanup');
const bot = require('../onboarding');
let checks = 0;
function check(value, label) { assert.ok(value, label); checks++; }
function channel(id, include = true, fail = false) {
  const cache = new Map([['other-member', { id: 'other-member', type: OverwriteType.Member }], ['role', { id: 'role', type: OverwriteType.Role }]]);
  if (include) cache.set(target, { id: target, type: OverwriteType.Member });
  return { id, permissionOverwrites: { cache, async delete(id) {
    if (fail) throw new Error('Missing Permissions');
    cache.delete(id);
  }, async edit() { throw new Error('Excluded user must never be re-added'); } } };
}
async function main() {
  const logs = [];
  const log = { log: text => logs.push(text), error: text => logs.push(text) };
  const channels = new Map([
    ['category', channel('category')], ['unmanaged', channel('unmanaged')],
    ['manual', channel('manual')], ['failed', channel('failed', true, true)],
    ['clean', channel('clean', false)], ['thread-like', { id: 'thread-like' }], ['null', null],
  ]);
  const guild = { id: 'guild', channels: { fetch: async () => channels } };
  const result = await cleanupExcludedChannelOverwrites(guild, log);
  check(result.removed === 3 && result.failed === 1, 'all channels scanned and failures reported');
  for (const id of ['category', 'unmanaged', 'manual']) {
    const cache = channels.get(id).permissionOverwrites.cache;
    check(!cache.has(target), `${id}: target removed`);
    check(cache.has('other-member') && cache.has('role'), `${id}: others untouched`);
  }
  check(logs.some(line => line.includes('channel=failed')), 'failure identifies channel');
  const again = await cleanupExcludedChannelOverwrites(guild, log);
  check(again.removed === 0, 'repeat cleanup is idempotent');
  channels.set('failed', channel('failed'));
  check((await cleanupExcludedChannelOverwrites(guild, log)).removed === 1, 'failed channel retried next pass');
  for (const helper of [bot.setMemberChannelAllow, bot.setMemberChannelBlock]) {
    const ch = channel('re-add');
    await helper(ch, target, true, 'test');
    check(!ch.permissionOverwrites.cache.has(target), 'helper removes existing target instead of readding');
    await helper(ch, target, true, 'test');
    check(!ch.permissionOverwrites.cache.has(target), 'helper never adds missing target');
  }
  const pending = { id: target, guild: { channels: { cache: channels } }, roles: { cache: { has: id => [bot.CLAN_MEMBER_ROLE_ID, bot.UNVERIFIED_ROLE_ID].includes(id) } } };
  pending.guild.channels.cache = new Map([['clean', channel('clean', false)]]);
  await bot.syncPendingOnboardingAccessForMember(pending);
  check(!pending.guild.channels.cache.get('clean').permissionOverwrites.cache.has(target), 'pending nickname gate does not readd target');
  const failedFetch = await cleanupExcludedChannelOverwrites({ id: 'guild', channels: { fetch: async () => { throw new Error('offline'); } } }, log);
  check(failedFetch.failed === 1, 'channel fetch failure not reported as successful cleanup');
  console.log(`[channel-overwrite-cleanup] ${checks} checks passed.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
