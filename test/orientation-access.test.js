const assert = require('assert/strict');
const { PermissionFlagsBits: P } = require('discord.js');
const bot = require('../onboarding');
const channelId = '1559995329825472542';
const userId = '1315551094268760095';
let passed = 0;
function check(value, message) { assert.ok(value, message); passed++; }
function fixture(roleIds, options = {}) {
  const roles = new Set(roleIds);
  const overwrites = new Map();
  const actions = [];
  const channel = { id: channelId, permissionOverwrites: {
    cache: overwrites,
    async edit(id, perms) {
      actions.push('access');
      overwrites.set(id, { allow: { has: bit => bit === P.ViewChannel && perms.ViewChannel === true }, deny: { has: bit => bit === P.ViewChannel && perms.ViewChannel === false } });
    },
    async delete(id) { actions.push('hide'); overwrites.delete(id); },
  } };
  const guild = { channels: { cache: new Map([[channelId, channel]]) }, members: {} };
  const member = { id: userId, guild, roles: { cache: { has: id => roles.has(id) }, async add(id) {
    actions.push('grant');
    if (options.failGrant) throw new Error('Missing Permissions');
    if (!options.missingAfterGrant) roles.add(id);
  } } };
  guild.members.fetch = async opts => {
    assert.deepEqual(opts, { user: userId, force: true });
    actions.push('fetch');
    if (options.failFetch) throw new Error('fetch failed');
    return member;
  };
  const interaction = { customId: 'orient_staff', user: { id: userId }, guild,
    // Deliberately stale payload: decisions must use the force-fetched member.
    member: { roles: [] },
    async deferReply() { actions.push('defer'); },
    async editReply(payload) { actions.push('reply'); interaction.result = payload.embeds[0].toJSON(); },
  };
  bot.client.channels.fetch = async id => { assert.equal(id, channelId); return channel; };
  return { member, interaction, roles, overwrites, actions };
}
async function main() {
  for (const baseRole of [bot.JR_STAFF_ROLE_ID, bot.STAFF_ROLE_ID, bot.LEADER_ROLE_ID]) {
    const f = fixture([baseRole]);
    await bot.syncOrientationAccessForMember(f.member);
    check(f.overwrites.get(userId)?.allow.has(P.ViewChannel), 'pending staff sees orientation');
    await bot.syncPendingOnboardingAccessForMember(f.member);
    check(f.overwrites.get(userId)?.allow.has(P.ViewChannel), 'generic cleanup preserves orientation allow');
    await bot.syncPendingOnboardingAccessForMember(f.member);
    check(f.overwrites.get(userId)?.allow.has(P.ViewChannel), 'repeated heartbeat is safe');
  }
  const pending = fixture([bot.JR_STAFF_ROLE_ID, bot.CLAN_MEMBER_ROLE_ID, bot.UNVERIFIED_ROLE_ID]);
  await bot.syncPendingOnboardingAccessForMember(pending.member);
  check(pending.overwrites.get(userId)?.deny.has(P.ViewChannel), 'nickname gate still blocks pending nickname');
  await bot.syncOrientationAccessForMember(pending.member);
  check(!pending.overwrites.get(userId)?.allow.has(P.ViewChannel), 'orientation cannot bypass nickname gate');

  for (const baseRole of [bot.JR_STAFF_ROLE_ID, bot.STAFF_ROLE_ID, bot.LEADER_ROLE_ID]) {
    const f = fixture([baseRole]);
    await bot.syncPendingOnboardingAccessForMember(f.member);
    f.actions.length = 0;
    f.interaction.customId = baseRole === bot.LEADER_ROLE_ID ? 'orient_leader' : 'orient_staff';
    await bot.onOrientationAccept(f.interaction);
    const verified = baseRole === bot.LEADER_ROLE_ID ? bot.VERIFIED_LEADER_ROLE_ID : bot.VERIFIED_STAFF_ROLE_ID;
    check(f.roles.has(verified) && f.roles.has(baseRole), 'correct verified role added; base role retained');
    check(!f.overwrites.has(userId), 'orientation hidden after verified assignment');
    check(f.actions.indexOf('grant') < f.actions.indexOf('reply') && f.actions.indexOf('reply') < f.actions.indexOf('hide'), 'handler confirms before removing access');
  }
  for (const [baseRole, button, guidance] of [
    [bot.JR_STAFF_ROLE_ID, 'orient_leader', 'I Accept Staff/Jr. Staff Role'],
    [bot.LEADER_ROLE_ID, 'orient_staff', 'I Accept Leader Role'],
  ]) {
    const f = fixture([baseRole]);
    f.interaction.customId = button;
    await bot.syncPendingOnboardingAccessForMember(f.member);
    f.actions.length = 0;
    await bot.onOrientationAccept(f.interaction);
    check(f.interaction.result.description.includes(guidance), 'wrong button points to correct button');
    check(!f.actions.includes('grant') && !f.actions.includes('hide') && f.overwrites.has(userId), 'wrong button changes no roles or access');
  }
  for (const options of [{ failGrant: true }, { missingAfterGrant: true }, { failFetch: true }]) {
    const f = fixture([bot.JR_STAFF_ROLE_ID], options);
    await bot.syncPendingOnboardingAccessForMember(f.member);
    await bot.onOrientationAccept(f.interaction);
    check(f.overwrites.has(userId) && !f.actions.includes('hide'), 'failure does not remove orientation access');
    check(f.interaction.result.title !== 'Role accepted', 'failure never reports success');
  }
  const unqualified = fixture([]);
  await bot.onOrientationAccept(unqualified.interaction);
  check(!unqualified.actions.includes('grant'), 'unqualified member denied');
  const already = fixture([bot.JR_STAFF_ROLE_ID, bot.VERIFIED_STAFF_ROLE_ID]);
  await bot.onOrientationAccept(already.interaction);
  check(already.interaction.result.title === 'Already accepted' && !already.actions.includes('grant'), 'repeat acceptance does not grant again');
  console.log(`[orientation-access] ${passed} checks passed.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
