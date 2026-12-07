"use strict";

const THREAD_ID = "1561818865107865731";
const MARKER = "Odinheim • live chain of command";
const RANKS = [
  ["Owners", "1546401420453085204"],
  ["Co-Owners", "1559998510110347274"],
  ["Leaders", "1546401937883402293"],
  ["Staff", "1546402959049359360"],
  ["Jr Staff", "1546403383752134656"],
];

function buildDirectory(members) {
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
      const value = sorted.map(m => `<@${m.id}>`).join("\n") || "None currently assigned.";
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

function startStaffDirectory(client, { refreshMs = 5 * 60 * 1000, debounceMs = 3000 } = {}) {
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
        const payload = buildDirectory(thread.guild.members.cache);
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
  sync(true).catch(report);
  return {
    sync,
    stop() {
      stopped = true;
      clearTimeout(debounce);
      clearInterval(interval);
      client.off("guildMemberUpdate", onUpdate);
      client.off("guildMemberAdd", schedule);
      client.off("guildMemberRemove", schedule);
    },
  };
}

module.exports = { THREAD_ID, MARKER, RANKS, buildDirectory, startStaffDirectory };
