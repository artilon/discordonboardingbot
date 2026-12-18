const { OverwriteType } = require('discord.js');
const EXCLUDED_CHANNEL_OVERWRITE_USER_ID = '450456228955422721';

// Explicit owner-requested exception, not a general change to onboarding.
function isExcludedChannelOverwriteUser(userId) {
  return userId === EXCLUDED_CHANNEL_OVERWRITE_USER_ID;
}
async function removeExcludedChannelOverwrite(channel) {
  const manager = channel.permissionOverwrites;
  if (!manager) return false;
  const overwrite = manager.cache.get(EXCLUDED_CHANNEL_OVERWRITE_USER_ID);
  if (!overwrite || overwrite.type !== OverwriteType.Member) return false;
  await manager.delete(EXCLUDED_CHANNEL_OVERWRITE_USER_ID, 'Owner requested removal of this user from all channel permission overwrites');
  return true;
}
async function cleanupExcludedChannelOverwrites(guild, log = console) {
  let channels;
  try {
    // Fresh channel list includes categories and channels outside the privacy
    // configuration, without depending on a full guild-member fetch.
    channels = await guild.channels.fetch();
  } catch (error) {
    log.error(`[OverwriteCleanup] Cannot fetch channels guild=${guild.id}: ${error.message}`);
    return { removed: 0, failed: 1 };
  }
  let removed = 0, failed = 0;
  for (const channel of channels.values()) {
    if (!channel) continue;
    try {
      if (await removeExcludedChannelOverwrite(channel)) {
        removed++;
        log.log(`[OverwriteCleanup] Removed user=${EXCLUDED_CHANNEL_OVERWRITE_USER_ID} guild=${guild.id} channel=${channel.id}`);
      }
    } catch (error) {
      failed++;
      log.error(`[OverwriteCleanup] Failed user=${EXCLUDED_CHANNEL_OVERWRITE_USER_ID} guild=${guild.id} channel=${channel.id}: ${error.message}`);
    }
  }
  log.log(`[OverwriteCleanup] guild=${guild.id} user=${EXCLUDED_CHANNEL_OVERWRITE_USER_ID} removed=${removed} failed=${failed}`);
  return { removed, failed };
}
module.exports = { EXCLUDED_CHANNEL_OVERWRITE_USER_ID, isExcludedChannelOverwriteUser, removeExcludedChannelOverwrite, cleanupExcludedChannelOverwrites };
