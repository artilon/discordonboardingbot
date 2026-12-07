"use strict";

const THREAD_ID = "1561818865107865731";
const MARKER = "Odinheim • live chain of command";
const RANKS = [
  ["<:owner:1561542923080826910> Owners", "1546401420453085204"],
  ["<:coowner:1561543009957453974> Co-Owners", "1559998510110347274"],
  ["<:leader:1561542138427080705> Leaders", "1546401937883402293"],
  ["<:staff:1561542505177157746> Staff", "1546402959049359360"],
  ["<:jrstaff:1561542118508339210> Jr Staff", "1546403383752134656"],
];

function buildDirectory(members, manual = []) {
  const groups = RANKS.map(() => []);
  for (const member of members.values()) {
    const rank = RANKS.findIndex(([, id]) => member.roles.cache.has(id));
    if (rank !== -1) groups[rank].push(member);
  }
  const embeds = [{
    title: "Clan Structure — Chain of Command",
    description: "Owners / Co-Owners → Leaders → Staff → Jr Staff\n\nMembers appear under their highest role. Updates automatically after role changes and every five minutes.",
    fields: RANKS.map(([name], index) => {
      const sorted = groups[index].sort((a, b) =>
        (a.displayName || a.id).localeCompare(b.displayName || b.id) || a.id.localeCompare(b.id));
      let value = sorted.map(m => `<@${m.id}>`).join("\n") || "None currently assigned.";
      if (index === 3 || index === 4) {
        const role = index === 3 ? "staff" : "jrstaff";
        const emoji = index === 3 ? "<:ingame_staff:1561542372213661777>" : "<:ingame_jrstaff:1561542308233744434>";
        const names = manual.filter(m => m.rank === role).sort((a, b) => a.rsn.localeCompare(b.rsn));
        const label = index === 3 ? "In Game Staff" : "In Game Jr. Staff";
        value += `\n\n${emoji} **${label}**\n` + (names.map(m => `\`${m.rsn}\``).join("\n") || "None currently assigned.");
      }
      return { name, value, inline: false };
    }),
    footer: { text: MARKER },
  }];
  // Never silently omit staff or spill into another post on Discord limits.
  if (embeds[0].fields.some(f => f.value.length > 1024) ||
      JSON.stringify(embeds).length > 5800) {
    throw new Error("Staff directory exceeds single-post limits; no update sent");
  }
  return { embeds, allowedMentions: { parse: [] } };
}

function startStaffDirectory(client, { refreshMs = 5 * 60 * 1000, debounceMs = 3000, getSupabase } = {}) {
  let thread;
  let post;
  let lastPayload;
  let running = false;
  let queued = false;
  let needsRefresh = false;
  let debounce;
  let stopped = false;
  const report = error => console.error("[StaffDirectory] Update failed:", error.message);

  async function findPost() {
    let before;
    // Recover only our marked post, including when buried behind discussion.
    while (true) {
      const batch = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      for (const message of batch.values()) {
        if (message.author?.id === client.user.id &&
            message.embeds?.some(e => e.footer?.text === MARKER)) return message;
      }
      if (batch.size < 100) return null;
      before = batch.last().id;
    }
  }

  async function sync(refresh = false) {
    if (stopped) return;
    needsRefresh ||= refresh;
    if (running) { queued = true; return; }
    running = true;
    try {
      do {
        queued = false;
        const fetchMembers = needsRefresh;
        needsRefresh = false;
        thread = await client.channels.fetch(THREAD_ID);
        if (!thread?.isThread?.()) throw new Error("Configured channel is not an accessible thread");
        if (thread.archived) await thread.setArchived(false, "Refresh live staff directory");
        if (fetchMembers) await thread.guild.members.fetch();
        const db = getSupabase?.();
        let manual = [];
        if (getSupabase) {
          if (!db) throw new Error("Staff directory database unavailable");
          const result = await db.from("clan_manual_staff").select("rsn,rank").eq("guild_id", thread.guild.id);
          if (result.error) throw result.error;
          manual = result.data || [];
        }
        const payload = buildDirectory(thread.guild.members.cache, manual);
        const serialized = JSON.stringify(payload);
        if (!post) post = await findPost();
        if (post) {
          // Fetch even if unchanged, to detect manual deletion.
          try { post = await thread.messages.fetch(post.id); }
          catch (error) {
            if (Number(error.code) !== 10008) throw error;
            post = null;
          }
        }
        if (!post) {
          post = await thread.send(payload);
          lastPayload = serialized;
        } else if (serialized !== lastPayload) {
          post = await post.edit(payload);
          lastPayload = serialized;
        }
      } while (queued && !stopped);
    } finally { running = false; }
  }

  function schedule(member) {
    if (stopped || (thread && member.guild.id !== thread.guild.id)) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => sync().catch(report), debounceMs);
    debounce.unref?.();
  }
  const onUpdate = (_old, member) => schedule(member);
  client.on("guildMemberUpdate", onUpdate);
  client.on("guildMemberAdd", schedule);
  client.on("guildMemberRemove", schedule);
  const interval = setInterval(() => sync(true).catch(report), refreshMs);
  interval.unref?.();
  const onCommand = async interaction => {
    if (!interaction.isChatInputCommand?.() || interaction.commandName !== "clan-staff") return;
    await handleManualStaffCommand(interaction, client, getSupabase, () => sync()).catch(report);
  };
  client.on("interactionCreate", onCommand);
  if (getSupabase) registerManualStaffCommand(client).catch(report);
  sync(true).catch(report);
  return {
    sync,
    stop() {
      stopped = true;
      clearTimeout(debounce);
      clearInterval(interval);
      client.off("interactionCreate", onCommand);
      client.off("guildMemberUpdate", onUpdate);
      client.off("guildMemberAdd", schedule);
      client.off("guildMemberRemove", schedule);
    },
  };
}

const MANUAL_COMMAND = {
  name: "clan-staff", description: "Manage in-game-only staff in the clan structure post",
  options: [
    { type: 1, name: "add", description: "Add or update an in-game-only staff member", options: [
      { type: 3, name: "rsn", description: "Exact in-game name", required: true, min_length: 1, max_length: 12 },
      { type: 3, name: "rank", description: "In-game rank", required: true, choices: [{ name: "Staff", value: "staff" }, { name: "Jr Staff", value: "jrstaff" }] },
    ] },
    { type: 1, name: "remove", description: "Remove an in-game-only entry (does not change Discord roles)", options: [
      { type: 3, name: "rsn", description: "Exact in-game name", required: true, min_length: 1, max_length: 12 },
    ] },
    { type: 1, name: "list", description: "List the manually added in-game-only staff" },
  ],
};
async function registerManualStaffCommand(client) {
  const thread = await client.channels.fetch(THREAD_ID);
  if (!thread?.isThread?.()) throw new Error("Directory thread unavailable for command registration");
  await thread.guild.commands.create(MANUAL_COMMAND);
}
async function handleManualStaffCommand(interaction, client, getSupabase, refresh) {
  await interaction.deferReply({ flags: 64 });
  let saved = false;
  try {
    const thread = await client.channels.fetch(THREAD_ID);
    if (!interaction.guild || interaction.guild.id !== thread.guild.id) throw new Error("Use this command in the clan server.");
    const member = await interaction.guild.members.fetch(interaction.user.id);
    if (!RANKS.slice(0, 3).some(([, role]) => member.roles.cache.has(role))) throw new Error("Only Owners, Co-Owners and Leaders can manage this list.");
    const db = getSupabase?.();
    if (!db) throw new Error("Staff directory database unavailable.");
    const action = interaction.options.getSubcommand();
    const guild_id = thread.guild.id;
    if (action === "list") {
      const { data, error } = await db.from("clan_manual_staff").select("rsn,rank").eq("guild_id", guild_id);
      if (error) throw error;
      return await interaction.editReply({ content: (data || []).map(r => `${r.rank}: ${r.rsn}`).join("\n").slice(0, 1900) || "No in-game-only staff entries.", allowedMentions: { parse: [] } });
    }
    const rsn = interaction.options.getString("rsn", true).trim();
    if (!/^[a-zA-Z0-9 _-]{1,12}$/.test(rsn)) throw new Error("Enter a valid in-game name (1–12 letters, numbers, spaces, underscores or hyphens).");
    const rsn_key = rsn.toLowerCase();
    let result;
    if (action === "add") {
      const rank = interaction.options.getString("rank", true);
      if (!["staff", "jrstaff"].includes(rank)) throw new Error("Choose Staff or Jr Staff.");
      result = await db.from("clan_manual_staff").upsert({ guild_id, rsn_key, rsn, rank, updated_by: interaction.user.id, updated_at: new Date().toISOString() }, { onConflict: "guild_id,rsn_key" });
    } else if (action === "remove") {
      result = await db.from("clan_manual_staff").delete().eq("guild_id", guild_id).eq("rsn_key", rsn_key);
    } else throw new Error("Unknown action.");
    if (result.error) throw result.error;
    saved = true;
    await refresh();
    await interaction.editReply({ content: action === "add" ? `Saved in-game-only entry: ${rsn}. Discord roles were not changed.` : `Removed any in-game-only entry for ${rsn}. Discord roles were not changed.`, allowedMentions: { parse: [] } });
  } catch (error) {
    console.error("[StaffDirectory] Manual command:", error.message);
    await interaction.editReply({ content: saved ? "Entry saved, but the directory refresh failed. The next periodic refresh will retry." : `Could not update/read the list: ${String(error.message).slice(0, 1500)}`, allowedMentions: { parse: [] } });
  }
}

module.exports = { THREAD_ID, MARKER, RANKS, buildDirectory, startStaffDirectory, handleManualStaffCommand, MANUAL_COMMAND };
