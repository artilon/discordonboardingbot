"use strict";
const { getSupabase } = require("./db");
const { getRankForXp, getNextRankTier } = require("./ranks");

const HM_ALERT_ROLE_ID = "1579328918048084088";
let client;
function initAlerts(discordClient) { client = discordClient; }

function questName(quest) {
  const targets = [...Object.keys(quest.targets?.skills || {}), ...Object.keys(quest.targets?.bosses || {})]
    .map(key => key.replace(/_/g, " ")).join(", ");
  return `${quest.quest_type || quest.size || ""} ${quest.tree || ""}${targets ? ` — ${targets}` : ""}`.trim();
}

async function checked(query) {
  const result = await query;
  if (result.error) throw result.error;
  return result.data;
}

async function readTotals(db, guildId, userId) {
  const balance = await checked(db.from("hm_balances").select("balance").eq("guild_id", guildId).eq("user_id", userId).maybeSingle());
  let rows = await checked(db.from("clan_members").select("*").eq("user_id", userId).eq("active", true));
  if (!rows?.length) {
    const identity = await checked(db.from("hm_members").select("rsn").eq("guild_id", guildId).eq("user_id", userId).maybeSingle());
    if (identity?.rsn) {
      // Exact case-insensitive match; do not guess between duplicate records.
      rows = await checked(db.from("clan_members").select("*").ilike("rsn", identity.rsn).eq("active", true));
      rows = (rows || []).filter(row => String(row.rsn).toLowerCase() === identity.rsn.toLowerCase() && (!row.user_id || String(row.user_id) === String(userId)));
    }
  }
  if (rows?.length !== 1) return { balance: Number(balance?.balance) || 0, rankTotal: null };
  const pending = await checked(db.from("pending_rank_xp").select("amount").eq("guild_id", guildId).eq("user_id", userId).is("consumed_at", null));
  const row = rows[0];
  const tenure = Number(row.tenure_xp) > 0 ? Number(row.tenure_xp) : Math.max(0, (Number(row.xp) || 0) - (Number(row.bonus_xp) || 0));
  const stored = tenure + (Number(row.bonus_xp) || 0);
  return { balance: Number(balance?.balance) || 0, rankTotal: stored + (pending || []).reduce((n, r) => n + (Number(r.amount) || 0), 0) };
}

function buildAlert({ name, hm, rankXp, note }, totals) {
  let progress = "Unavailable — no unique active clan roster record is linked to your account.";
  if (totals.rankTotal != null) {
    const next = getNextRankTier(getRankForXp(totals.rankTotal).name);
    progress = next ? `${Math.max(0, next.xpNeeded - totals.rankTotal).toLocaleString()} Rank XP to ${next.name}` : "Maximum rank reached";
  }
  return {
    embeds: [{
      title: "HM Quest Completed",
      description: `${name}${note ? `\n\n${note}` : ""}`.slice(0, 4000),
      fields: [
        { name: "HM awarded", value: `${Number(hm).toLocaleString()} HM`, inline: true },
        { name: "New HM balance", value: `${totals.balance.toLocaleString()} HM`, inline: true },
        { name: "Rank XP awarded", value: `${Number(rankXp).toLocaleString()} Rank XP`, inline: true },
        { name: "Next rank", value: progress },
      ],
      footer: { text: "Rank progress includes queued XP at lookup time; Heimdall applies it to the ladder. Toggle HM Alerts on the HM role pickup post to unsubscribe." },
    }],
    allowedMentions: { parse: [] },
  };
}

// Delivery is independent of payouts. A durable unique reservation prevents
// duplicate completion DMs on retries/restarts. Failed/blocked deliveries are
// recorded, not retried blindly (Discord cannot guarantee exactly-once sends).
async function notifyCompletion({ guildId, userId, eventKey, name, hm = 0, rankXp = 0, note }) {
  if (!client) return;
  try {
    const guild = await client.guilds.fetch(guildId);
    const member = await guild.members.fetch({ user: userId, force: true });
    if (!member.roles.cache.has(HM_ALERT_ROLE_ID)) return;
    const db = getSupabase();
    if (!db) throw new Error("Database unavailable");
    const totals = await readTotals(db, guildId, userId);
    const payload = buildAlert({ name, hm, rankXp, note }, totals);
    const { error } = await db.from("hm_alert_deliveries").insert({ guild_id: guildId, user_id: userId, event_key: eventKey, status: "attempting" });
    if (error?.code === "23505") return;
    if (error) throw error;
    let status = "sent";
    try {
      // Re-fetch before delivery so a dropped role is respected.
      const current = await guild.members.fetch({ user: userId, force: true });
      if (current.roles.cache.has(HM_ALERT_ROLE_ID)) await current.send(payload);
      else status = "opted_out";
    } catch (sendError) {
      status = "failed";
      console.warn(`[HMAlerts] DM failed for ${userId} (${eventKey}):`, sendError.message);
    }
    await checked(db.from("hm_alert_deliveries").update({ status }).eq("guild_id", guildId).eq("user_id", userId).eq("event_key", eventKey));
  } catch (error) {
    console.warn(`[HMAlerts] ${eventKey} for ${userId}:`, error.message);
  }
}

async function notifyClanCompletion(guildId, quest, boost) {
  if (!client) return;
  try {
    const guild = await client.guilds.fetch(guildId);
    const members = await guild.members.fetch();
    for (const member of members.values()) {
      if (!member.roles.cache.has(HM_ALERT_ROLE_ID) || member.user?.bot) continue;
      await notifyCompletion({
        guildId, userId: member.id,
        eventKey: `clan:${quest.created_at}:${quest.quest_type}`,
        name: `Clan quest — ${quest.quest_type.replace(/_/g, " ")}`,
        hm: 0, rankXp: 0,
        note: `Clan reward: +5% ${boost.kind === "hm_gain" ? "HM" : "Rank XP"} on eligible future completions until ${boost.expiresAt.toISOString()}. This quest awards no direct HM or Rank XP.`,
      });
    }
  } catch (error) { console.warn("[HMAlerts] Clan completion:", error.message); }
}

const toggles = new Set();
async function handleAlertToggle(interaction) {
  await interaction.deferReply({ flags: 64 });
  const key = `${interaction.guildId}:${interaction.user.id}`;
  if (toggles.has(key)) return interaction.editReply({ content: "Your HM Alerts role change is already processing." });
  toggles.add(key);
  try {
    const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    const role = await interaction.guild.roles.fetch(HM_ALERT_ROLE_ID);
    if (!role || !role.editable) throw new Error("The bot needs Manage Roles and a role above HM Alerts.");
    if (member.roles.cache.has(HM_ALERT_ROLE_ID)) {
      await member.roles.remove(HM_ALERT_ROLE_ID, "Member opted out of HM completion DMs");
      return await interaction.editReply({ content: "HM Alerts disabled. You will no longer receive quest completion DMs." });
    }
    await member.roles.add(HM_ALERT_ROLE_ID, "Member opted into HM completion DMs");
    await interaction.editReply({ content: "HM Alerts enabled. Quest completion summaries will be sent to your Discord DMs. Allow direct messages from server members; press this button again to turn alerts off." });
  } catch (error) {
    await interaction.editReply({ content: `Could not change HM Alerts: ${String(error.message).slice(0, 1500)}`, allowedMentions: { parse: [] } });
  } finally { toggles.delete(key); }
}

module.exports = { HM_ALERT_ROLE_ID, initAlerts, notifyCompletion, notifyClanCompletion, handleAlertToggle, buildAlert, readTotals, questName };
