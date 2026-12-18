const fs = require('node:fs');
const path = require('node:path');
const { AuditLogEvent } = require('discord.js');

// Owner edits transfer the whole channel to manual control, rather than
// trying to merge potentially contradictory per-role permission rules.
function createManualPermissionGuard({ ownerId, file, now = Date.now, log = console } = {}) {
  let data;
  let broken = false;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.version !== 1 || !data.guilds || typeof data.guilds !== 'object') throw new Error('Invalid manual permission state');
    for (const value of Object.values(data.guilds)) {
      if (!Number.isFinite(value.since) || !value.channels || typeof value.channels !== 'object') throw new Error('Invalid guild permission state');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') { broken = true; log.error(`[ManualPermissions] Cannot load state; automation paused: ${error.message}`); }
    data = { version: 1, guilds: {} };
  }
  const flights = new Map();
  const refreshed = new Map();
  const dirty = new Map();
  const quietUntil = new Map();
  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch (error) {
      broken = true;
      throw new Error(`Cannot persist manual permissions; automation paused: ${error.message}`);
    }
  }
  function state(guildId) {
    if (!data.guilds[guildId]) {
      // First installation starts now: old, already-reverted changes are not
      // treated as approved current overrides. Persist before any bot writes.
      data.guilds[guildId] = { since: now(), channels: {} };
      save();
    }
    return data.guilds[guildId];
  }
  function ownerPermissionEdit(entry) {
    if ((entry.executorId || entry.executor?.id) !== ownerId) return false;
    if ([AuditLogEvent.ChannelOverwriteCreate, AuditLogEvent.ChannelOverwriteUpdate, AuditLogEvent.ChannelOverwriteDelete].includes(entry.action)) return true;
    return entry.action === AuditLogEvent.ChannelUpdate && (entry.changes || []).some(change => change.key === 'permission_overwrites');
  }
  function remember(guildId, entry) {
    if (!ownerPermissionEdit(entry)) return;
    const s = state(guildId);
    if (entry.createdTimestamp < s.since) return;
    const channelId = entry.targetId || entry.target?.id;
    if (!channelId || s.channels[channelId]) return;
    s.channels[channelId] = { by: ownerId, at: entry.createdTimestamp };
    save();
    log.log(`[ManualPermissions] Owner override: guild=${guildId} channel=${channelId}; bot permission writes disabled`);
  }
  async function refresh(guild) {
    if (broken) throw new Error('Manual permission storage unavailable');
    const generation = dirty.get(guild.id) || 0;
    const s = state(guild.id);
    // Scan all actions, not just one overwrite type. Paginate back to the
    // persisted checkpoint to recover edits made while the bot was offline.
    const cutoff = s.since;
    const started = now();
    let before;
    for (;;) {
      const result = await guild.fetchAuditLogs({ limit: 100, ...(before ? { before } : {}) });
      const entries = [...result.entries.values()];
      if (!entries.length) break;
      for (const entry of entries) remember(guild.id, entry);
      const oldest = entries[entries.length - 1];
      if (entries.length < 100 || oldest.createdTimestamp < cutoff) break;
      if (oldest.id === before) throw new Error('Audit pagination did not advance');
      before = oldest.id;
    }
    // Overlap covers delayed audit entries on subsequent refreshes.
    s.since = Math.max(cutoff, started - 60_000);
    save();
    if ((dirty.get(guild.id) || 0) === generation) refreshed.set(guild.id, now());
  }
  async function canManage(channel) {
    try {
      if (broken || !channel.guild) return false;
      const guild = channel.guild;
      if (now() < (quietUntil.get(guild.id) || 0)) return false;
      if (!refreshed.has(guild.id) || now() - refreshed.get(guild.id) >= 5000) {
        if (!flights.has(guild.id)) flights.set(guild.id, refresh(guild).finally(() => flights.delete(guild.id)));
        await flights.get(guild.id);
      }
      const channels = state(guild.id).channels;
      return !channels[channel.id] && !channels[channel.parentId];
    } catch (error) {
      log.error(`[ManualPermissions] Permission automation paused for guild=${channel.guild?.id}: ${error.message}`);
      return false;
    }
  }
  return {
    initialize(guildId) { if (!broken) { try { state(guildId); } catch (error) { broken = true; log.error(`[ManualPermissions] ${error.message}`); } } },
    canManage,
    invalidate(guildId) { quietUntil.set(guildId, now() + 5000); dirty.set(guildId, (dirty.get(guildId) || 0) + 1); refreshed.delete(guildId); },
    onAudit(entry, guild) { try { remember(guild.id, entry); } catch (error) { broken = true; log.error(`[ManualPermissions] ${error.message}`); } },
  };
}
module.exports = { createManualPermissionGuard };
