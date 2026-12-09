"use strict";
const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
} = require("discord.js");
const { getSupabase, getConfigValue, setConfigValue } = require("./db");
const { getRankForXp, formatRankProgress, buildProgressBar, RANK_TIERS } = require("./ranks");
const {
  TREES, TREE_BY_KEY, PARTY_SIZES, PARTY_DIFFICULTY, SOLO_SKILL_DIFFICULTY, SOLO_SKILL_DIFFICULTIES, SOLO_SKILL_XP,
  LFG_EXPIRY_HOURS, MAX_ACTIVE_PARTY_QUESTS, SOLO_QUEST_PERIOD_CAP, treeKind, getMember,
} = require("./quests");
const { SKILL_LABELS, bossLabel, fetchHiscores, diffProgress } = require("./jagex");
const { checkPartyQuest } = require("./progress");
const { PRESTIGE_COST, PRESTIGE_HM_BONUS_PCT, PRESTIGE_RANK_XP_BONUS_PCT, PRESTIGE_EMOJI, isPrestiged, getPrestigedSet } = require("./shop");
const {
  CLAN_QUEST_LABELS, CLAN_QUEST_EMOJI, CLAN_BOOST_PCT, CLAN_BOOST_LABELS,
  ensureClanQuest, getActiveClanBoost, peekClanQuestProgress,
} = require("./clanpool");

/** Pretty label for a hand-picked target key (skill or boss/raid/minigame). */
function pickLabel(tree, key) {
  return treeKind(tree) === "skill" ? (SKILL_LABELS[key] || key) : bossLabel(key);
}

const COLOR = {
  main: 0xb8860b,
  gold: 0xd4af37,
  ok: 0x2ecc71,
  warn: 0xe67e22,
  bad: 0xe74c3c,
};

const HM_EMOJI = "<:hm:1565236821330493512>";

// Branding images, served straight out of this (public) repo via GitHub's raw
// content CDN — Discord just needs a plain public URL for setImage/
// setThumbnail, it doesn't fetch these through the bot at all. Swapping either
// file at the same path keeps the URL (and every embed using it) working;
// renaming the file or changing branches requires updating these constants.
const MEDIA_BASE_URL = "https://raw.githubusercontent.com/artilon/discordonboardingbot/main/honour-marks/media";
const HM_ICON_URL = `${MEDIA_BASE_URL}/hm-icon.png`; // small "profile" image — top-right thumbnail
const MIMIR_SHOP_BANNER_URL = `${MEDIA_BASE_URL}/mimir-shop-banner.jpg`; // wide banner under the description

/**
 * THE EMBED LIMIT, SOLVED
 * =======================
 * A Discord embed description is capped at 4,096 chars and a message at 6,000.
 * Naively dumping a member database into one embed truncates silently once the
 * clan grows. The original bot's answer was to chunk into N embeds and then
 * track "part 1..10" message IDs by hand, which drifted and left orphans.
 *
 * Here every panel is a PURE FUNCTION of the database that returns an array of
 * page payloads. `syncPanel` reconciles that array against the `hm_panels`
 * ledger:
 *
 *   page exists, message exists  -> edit in place
 *   page exists, message gone    -> repost at the same index
 *   page added                   -> post
 *   page removed                 -> delete the stale message
 *
 * So growth is automatic and shrinkage cleans up after itself. Page count never
 * drifts, and a manual delete by a moderator self-heals on the next refresh.
 */

const DESC_BUDGET = 3800; // safety margin under 4096

/** Splits entry lines into as few embed descriptions as possible. */
function chunkLines(lines, header = "", budget = DESC_BUDGET) {
  const chunks = [];
  let current = [];
  let len = header.length;

  for (const line of lines) {
    if (current.length && len + line.length + 1 > budget) {
      chunks.push(current);
      current = [];
      len = 0;
    }
    current.push(line);
    len += line.length + 1;
  }
  if (current.length || chunks.length === 0) chunks.push(current);
  return chunks;
}

const boardPages = new Map();
function moveBoardPage(guildId, panelKey, direction) {
  const key = `${guildId}:${panelKey}`;
  boardPages.set(key, Math.max(0, (boardPages.get(key) || 0) + direction));
}
function paginateBlocks(blocks, header = "") {
  const pages = [];
  for (let i = 0; i < blocks.length; i += 10) {
    pages.push(...chunkLines(blocks.slice(i, i + 10), header));
  }
  return pages.length ? pages : [[]];
}
function navigation(panelKey, index, count) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`hm_board:${panelKey}:prev`).setLabel("Previous").setStyle(ButtonStyle.Secondary).setDisabled(index === 0),
    new ButtonBuilder().setCustomId(`hm_board:${panelKey}:label`).setLabel(`Page ${index + 1} of ${count}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(`hm_board:${panelKey}:next`).setLabel("Next").setStyle(ButtonStyle.Secondary).setDisabled(index >= count - 1)
  );
}

function buildPanelComponents(panelKey, pageIndex, pageCount) {
  const rows = [];

  if (panelKey === "quest_board" && pageIndex === 0) {
    // Shop & Inventory now lives only in the dedicated shop channel, and
    // Looking For Group has been replaced by the permanent open-teams panel
    // below the board — so this is down to one row of four.
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("hm_quest_start").setLabel("📋 Start a Solo Quest").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId("hm_pool_start").setLabel("🏊 Start a Pool Quest").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId("hm_check").setLabel("✅ Check Quests & Collect").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId("hm_guide_open").setLabel("📖 How This Works").setStyle(ButtonStyle.Secondary)
      )
    );
  }

  if (panelKey === "database" && pageCount > 1) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId("hm_db_page")
          .setLabel(`Page ${pageIndex + 1} of ${pageCount}`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder().setCustomId("hm_db_refresh").setLabel("🔄 Refresh").setStyle(ButtonStyle.Primary)
      )
    );
  }

  return rows;
}

// ── Database panel ───────────────────────────────────────────────────────────
/**
 * The member database, styled as a leaderboard: ranked #1 downward by total
 * HM EARNED over the member's lifetime (not current balance — someone who's
 * spent a lot in the shop shouldn't look like they've contributed less).
 * Each line still shows everything the plain database view did (HM held,
 * HM earned, and every quest type completed) — this only changes the sort
 * order and adds the rank number, it's still the same underlying record.
 * Reads the `hm_member_totals` view so the numbers can't drift from the ledger.
 */
const CLAN_RANK_EMOJI = {"Bronze": "<:bronze:1561542018038104135>", "Steel": "<:steel:1561542523946537030>", "Black": "<:black:1561542000799649894>", "Mithril": "<:mithril:1561542215031988234>", "Adamant": "<:adamant:1561541980402618510>", "Rune": "<:rune:1561542461183102996>", "Dragon": "<:dragon:1561542060631130204>", "Sapphire": "<:sapphire:1561542479465943132>", "Emerald": "<:emerald:1561542095075024896>", "Ruby": "<:ruby:1561542439272063056>", "Diamond": "<:diamond:1561542040876228792>", "Dragonstone": "<:dragonstone:1561542078612246598>", "Onyx": "<:onyx:1561542393709199470>", "Zenyte": "<:zenyte:1561542547799674910>", "Legacy": "<:legacy:1561542158346100776>"};

async function renderDatabase(guildId) {
  const supabase = getSupabase();
  if (!supabase) return [emptyPage("🏆 Honour Marks Leaderboard", "Database unavailable.")];

  const { data, error } = await supabase
    .from("hm_member_totals")
    .select("*")
    .eq("guild_id", guildId);

  if (error) return [emptyPage("🏆 Honour Marks Leaderboard", `Couldn't load: ${error.message}`)];

  const rows = (data || [])
    .filter((r) => r.rsn)
    .sort((a, b) => (Number(b.total_earned) || 0) - (Number(a.total_earned) || 0));

  if (!rows.length) {
    return [
      emptyPage(
        "🏆 Honour Marks Leaderboard",
        "_No registered members yet._\n\nUse `/register` to link your RuneScape name and appear here."
      ),
    ];
  }

  const prestiged = await getPrestigedSet(rows.map((r) => r.user_id));
  const { data: clanRows, error: rankError } = await supabase.from("clan_members").select("rsn,user_id,confirmed_rank,active");
  if (rankError) console.warn("[HMLeaderboard] Rank lookup failed:", rankError.message);
  const rankEmoji = (row) => {
    const active = (clanRows || []).filter(m => m.active !== false);
    const linked = active.filter(m => m.user_id && String(m.user_id) === String(row.user_id));
    const matches = linked.length ? linked : active.filter(m => !m.user_id && String(m.rsn || "").toLowerCase() === row.rsn.toLowerCase());
    return matches.length === 1 ? (CLAN_RANK_EMOJI[matches[0].confirmed_rank] || "") : "";
  };

  // Rank numbers are assigned here, before chunking into pages, so they
  // keep counting up correctly across page boundaries (#1 on page 1, but
  // whatever comes next — #26, say — correctly continues on page 2).
  const lines = rows.map((r, i) => {
    const total = (Number(r.solo_daily) || 0) + (Number(r.solo_weekly) || 0) +
      (Number(r.solo_monthly) || 0) + (Number(r.duo) || 0) + (Number(r.trio) || 0) + (Number(r.quad) || 0);
    const prestigeTag = prestiged.has(r.user_id) ? ` ${PRESTIGE_EMOJI}` : "";
    return (
      `**#${i + 1} — ${rankEmoji(r) ? `${rankEmoji(r)} ` : ""}${r.rsn}**${prestigeTag}\n` +
      `Earned: **${(Number(r.total_earned) || 0).toLocaleString()} HM** • Balance: **${(Number(r.balance) || 0).toLocaleString()} HM**\n` +
      `Solo: Daily ${r.solo_daily || 0} · Weekly ${r.solo_weekly || 0} · Monthly ${r.solo_monthly || 0}\n` +
      `Group: Pool ${r.pool || 0} · Duo ${r.duo || 0} · Trio ${r.trio || 0} · Quad ${r.quad || 0}\n` +
      `Bounties: ${r.bounty || 0}\n`
    );
  });

  const totalHm = rows.reduce((s, r) => s + (Number(r.balance) || 0), 0);
  const totalQuests = rows.reduce(
    (s, r) => s + (Number(r.solo_daily) || 0) + (Number(r.solo_weekly) || 0) +
      (Number(r.solo_monthly) || 0) + (Number(r.duo) || 0) + (Number(r.trio) || 0) + (Number(r.quad) || 0),
    0
  );
  const totalBounties = rows.reduce((s, r) => s + (Number(r.bounty) || 0), 0);

  const header =
    `**Members:** \`${rows.length}\` • **HM in circulation:** \`${totalHm.toLocaleString()}\` • ` +
    `**Quests completed:** \`${totalQuests}\` • **Bounties completed:** \`${totalBounties}\`\n` +
    `Ranked by total HM earned — most earned at the top. Rank emoji = confirmed clan rank. Use Previous/Next; at most 10 names per page.\n\n`;

  const chunks = paginateBlocks(lines, header);

  return chunks.map((chunk, i) => {
    const embed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setTitle(i === 0 ? "🏆 Honour Marks Leaderboard" : "🏆 Honour Marks Leaderboard (cont'd)")
      .setDescription((i === 0 ? header : "") + chunk.join("\n"))
      .setThumbnail(HM_ICON_URL)
      .setFooter({ text: `Odinheim • ${chunks.length > 1 ? `Part ${i + 1}/${chunks.length} • ` : ""}Updated` })
      .setTimestamp();
    // Banner only on page 1 — repeating a big image on every "cont'd" page
    // would just push the actual member rows further down each time.
    if (i === 0) embed.setImage(MIMIR_SHOP_BANNER_URL);
    return { embed, components: [], paged: true };
  });
}

// ── Quest board ──────────────────────────────────────────────────────────────
/** Target key -> pretty label, read straight off a quest's `targets` column. */
function targetLabelsFromTargets(targets) {
  const labels = [];
  for (const key of Object.keys(targets?.skills || {})) labels.push(SKILL_LABELS[key] || key);
  for (const key of Object.keys(targets?.bosses || {})) labels.push(bossLabel(key));
  return labels;
}

/** Renders `diffProgress(...).parts` as a compact "label: gained/needed unit (pct%)" line. */
function formatProgressParts(parts) {
  if (!parts?.length) return "no targets set";
  return parts
    .map((p) => {
      const unit = p.kind === "skill" ? "XP" : "KC";
      return `${p.label}: \`${Math.floor(p.gained).toLocaleString()}/${p.needed.toLocaleString()}\` ${unit} (${Math.floor(p.pct)}%)`;
    })
    .join(" • ");
}

// A member's own quests always read Daily, then Weekly, then Monthly within
// their group, regardless of which actually expires soonest — "in order"
// means this fixed, predictable order, not another expiry sort.
const SOLO_QUEST_TYPE_ORDER = { daily: 0, weekly: 1, monthly: 2 };

/**
 * Groups a flat list of solo quest rows (however the DB returned them) by
 * owner, with each owner's own quests sorted Daily -> Weekly -> Monthly.
 * The board used to just sort every quest from every member by whichever
 * happened to expire soonest, which scattered one person's Daily, Weekly and
 * Monthly across the whole list instead of keeping them together. Groups
 * are still ordered by whichever member has something expiring soonest, so
 * the board still roughly reads "who needs attention soonest" at a glance —
 * it's just that each person's own quests no longer get split apart to do
 * that.
 *
 * @returns {Array<[userId: string, quests: object[]]>}
 */
function groupSoloQuestsByUser(quests) {
  const byUser = new Map();
  for (const q of quests) {
    if (!byUser.has(q.user_id)) byUser.set(q.user_id, []);
    byUser.get(q.user_id).push(q);
  }
  for (const list of byUser.values()) {
    list.sort((a, b) => (SOLO_QUEST_TYPE_ORDER[a.quest_type] ?? 99) - (SOLO_QUEST_TYPE_ORDER[b.quest_type] ?? 99));
  }
  return [...byUser.entries()].sort(([, a], [, b]) => {
    const soonestA = Math.min(...a.map((q) => new Date(q.expires_at).getTime()));
    const soonestB = Math.min(...b.map((q) => new Date(q.expires_at).getTime()));
    return soonestA - soonestB;
  });
}

/**
 * Builds one member's whole board entry: their name once, then every one of
 * their active solo quests listed underneath it (Daily, Weekly, Monthly, in
 * that order) instead of repeating their mention once per quest. Progress is
 * computed with the same pure `fetchHiscores` + `diffProgress` primitives
 * the "Check Quests & Collect" button uses — deliberately NOT
 * `checkSoloQuests`, which also deletes and pays out finished quests. The
 * board only ever displays; collecting still requires a manual check, per
 * the documented design.
 */
async function formatSoloQuestGroup(userId, quests) {
  const prestigeTag = (await isPrestiged(userId).catch(() => false)) ? ` ${PRESTIGE_EMOJI}` : "";
  const member = await getMember(userId).catch(() => null);
  const snap = member?.rsn ? await fetchHiscores(member.rsn).catch(() => null) : null;

  const lines = [`**${member?.display_name || member?.rsn || "Member"}** — <@${userId}>${prestigeTag}`];
  for (const q of quests) {
    const targetLabels = targetLabelsFromTargets(q.targets).join(", ") || "?";
    const expiresAt = `<t:${Math.floor(new Date(q.expires_at).getTime() / 1000)}:R>`;
    const typeLabel = q.quest_type.charAt(0).toUpperCase() + q.quest_type.slice(1);
    lines.push(`**${typeLabel} — ${q.tree}**\n${targetLabels}`);

    if (!member?.rsn) {
      lines.push(`      ┗ _not registered — progress unavailable_ • ends ${expiresAt}`);
      continue;
    }
    if (!snap) {
      lines.push(`      ┗ _progress unavailable right now_ • ends ${expiresAt}`);
      continue;
    }
    const progress = diffProgress(q.baseline, snap, q.targets);
    const bar = buildProgressBar(progress.totalPct / 100);
    lines.push(`${formatProgressParts(progress.parts).split(" • ").join("\n")}\n${bar} **${Math.floor(progress.totalPct)}%** • ends ${expiresAt}\n`);
  }
  return lines.join("\n");
}

/**
 * Same as above but for a team quest. `checkPartyQuest` itself has no side
 * effects — it only sums each member's gains and returns the progress; the
 * caller decides separately whether to call `completePartyQuest` to pay out.
 * The board never does that, so reusing it here is still display-only.
 */
async function formatTeamQuestLine(q) {
  const targetLabels = targetLabelsFromTargets(q.targets).join(", ") || "?";
  const expiresAt = `<t:${Math.floor(new Date(q.expires_at).getTime() / 1000)}:R>`;
  const prestiged = await getPrestigedSet(q.members).catch(() => new Set());
  const membersMention = q.members.map((m) => `<@${m}>${prestiged.has(m) ? ` ${PRESTIGE_EMOJI}` : ""}`).join(", ");
  const sizeLabel = q.size === "pool" ? "Pool" : q.size;
  const head = `**${sizeLabel} — ${q.tree}**\n${targetLabels}\n**Members**\n${membersMention.split(", ").join("\n")}`;

  const evaluated = await checkPartyQuest(q).catch((error) => {
    console.warn(`[QuestBoard] Quest ${q.id}: progress evaluation failed:`, error.message);
    return { error: "Progress evaluation failed; please try again shortly." };
  });
  if (!evaluated || evaluated.error || !evaluated.progress) {
    return `${head}\n   ┗ ${evaluated?.error || "Progress unavailable right now."} • ends ${expiresAt}`;
  }
  const { progress } = evaluated;
  const bar = buildProgressBar(progress.totalPct / 100);
  return `${head}\n\n${formatProgressParts(progress.parts).split(" • ").join("\n")}\nTeam progress: ${bar} **${Math.floor(progress.totalPct)}%** • ends ${expiresAt}\n`;
}

async function renderQuestBoard(guildId, setup = {}) {
  const supabase = getSupabase();
  if (!supabase) return [emptyPage("📜 Quest Board", "Database unavailable.")];
  const shopCh = setup.channels?.shop ? `<#${setup.channels.shop}>` : "the Shop";

  const { data: activeQuests } = await supabase
    .from("hm_quests")
    .select("*")
    .eq("guild_id", guildId)
    .order("expires_at", { ascending: true });

  const { data: activeTeams } = await supabase
    .from("hm_party_quests")
    .select("*")
    .eq("guild_id", guildId)
    .order("expires_at", { ascending: true });

  const soloBlocks = [];
  const groups = groupSoloQuestsByUser(activeQuests || []);
  const namedGroups = await Promise.all(groups.map(async ([uid, quests]) => {
    const member = await getMember(uid).catch(() => null);
    return { uid, quests, name: member?.display_name || member?.rsn || uid };
  }));
  namedGroups.sort((a, b) => a.name.localeCompare(b.name) || a.uid.localeCompare(b.uid));
  for (const group of namedGroups) soloBlocks.push(await formatSoloQuestGroup(group.uid, group.quests));
  const poolBlocks = [];
  for (const quest of activeTeams || []) {
    const rendered = await formatTeamQuestLine(quest);
    const mentions = rendered.split("**Members**\n")[1]?.split("\n\n")[0];
    const memberLines = mentions?.split("\n").filter(line => line.includes("<@")) || [];
    if (memberLines.length <= 10) poolBlocks.push(rendered);
    else {
      // Repeat the shared quest details while showing only ten participants.
      for (let i = 0; i < memberLines.length; i += 10) {
        poolBlocks.push(rendered.replace(memberLines.join("\n"), memberLines.slice(i, i + 10).join("\n")));
      }
    }
  }
  const header = `Earn ${HM_EMOJI} **Honour Marks** and Rank XP from quests. Spend HM in ${shopCh}.\nNames are alphabetical; Daily → Weekly → Monthly stay together. Use Previous/Next for more.\n\n`;
  const chunks = [];
  if (soloBlocks.length) chunks.push(...paginateBlocks(soloBlocks, header).map(blocks => ["**Solo Quests In Progress**", ...blocks]));
  if (poolBlocks.length) chunks.push(...poolBlocks.map(block => ["**Pool Quests In Progress**", block]));
  if (!chunks.length) chunks.push(["_No quests in progress right now._ Press **Start a Solo Quest** to begin."]);

  // Join select for active pool quests (open to everyone — no fixed team).
  const poolQuests = (activeTeams || []).filter((q) => q.size === "pool");
  const joinRow = poolQuests.length
    ? new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId("hm_join_pool")
          .setPlaceholder("Join a pool quest…")
          .addOptions(
            poolQuests.slice(0, 25).map((q) => {
              const tree = TREE_BY_KEY[q.tree];
              const diff = PARTY_DIFFICULTY[q.difficulty] || PARTY_DIFFICULTY.easy;
              return new StringSelectMenuOptionBuilder()
                .setLabel(`Pool • ${diff.label} • ${tree?.label || q.tree} (${q.members.length} in)`)
                .setDescription("Anyone can join — your progress counts toward the shared total")
                .setValue(String(q.id))
                .setEmoji("🏊");
            })
          )
      )
    : null;

  return chunks.map((chunk, i) => {
    const embed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setTitle(i === 0 ? "📜 Quest Board" : "📜 Quest Board (cont'd)")
      .setDescription((i === 0 ? header : "") + chunk.join("\n"))
      .setThumbnail(HM_ICON_URL)
      .setFooter({ text: `Odinheim • Honour Marks${chunks.length > 1 ? ` • Part ${i + 1}/${chunks.length}` : ""}` })
      .setTimestamp();
    // Banner only on page 1 — see renderDatabase for why.
    if (i === 0) embed.setImage(MIMIR_SHOP_BANNER_URL);
    const components = buildPanelComponents("quest_board", i, chunks.length);
    if (i === 0 && joinRow) components.push(joinRow);
    return { embed, components, paged: true };
  });
}

// ── Looking For Group ────────────────────────────────────────────────────────
/**
 * The real, permanent replacement for the old "not live yet" LFG button.
 * Every open (recruiting) team listing is shown here with who's already in
 * it and how many slots are left. The dropdown joins one; joining the last
 * slot converts it into a real team quest automatically (see
 * `joinOpenTeam` in src/quests.js) and it drops off this list.
 */
async function renderOpenTeams(guildId) {
  const supabase = getSupabase();
  if (!supabase) return [emptyPage("🔍 Looking For Group", "Database unavailable.")];

  const cutoff = new Date(Date.now() - LFG_EXPIRY_HOURS * 3600000).toISOString();
  const { data } = await supabase
    .from("hm_lfg_posts")
    .select("*")
    .eq("guild_id", guildId)
    .gte("created_at", cutoff)
    .order("created_at", { ascending: true });

  const open = (data || []).slice(0, 25);
  const lines = [];

  if (open.length) {
    for (const p of open) {
      const tree = TREE_BY_KEY[p.categories?.[0]];
      const diff = PARTY_DIFFICULTY[p.difficulty] || PARTY_DIFFICULTY.easy;
      const expected = PARTY_SIZES[p.team_size] || p.members.length;
      const need = Math.max(expected - p.members.length, 0);
      const expiresAt = Math.floor(new Date(p.created_at).getTime() / 1000) + LFG_EXPIRY_HOURS * 3600;
      const pickedTargets = Array.isArray(p.picks) && p.picks.length
        ? ` — 🎯 **${p.picks.map((k) => pickLabel(p.categories?.[0], k)).join(", ")}**`
        : "";
      lines.push(
        `• **${p.team_size} • ${diff.emoji} ${diff.label}** ${tree ? `${tree.emoji} ${tree.label}` : p.categories?.[0] || "?"}${pickedTargets} — ` +
        `${p.members.map((m) => `<@${m}>`).join(", ")} ` +
        `(needs **${need}** more) — expires <t:${expiresAt}:R>`
      );
    }
  } else {
    lines.push(
      "_No open teams right now._ Team quest listings appear here when someone posts one."
    );
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("🔍 Looking For Group")
    .setDescription(
      "Open team listings below are still recruiting. Pick one from the dropdown to join — " +
      "the moment a listing fills every slot it starts for real, automatically, with the same " +
      `rewards as any other team quest. An unfilled listing expires after ${LFG_EXPIRY_HOURS} hours.\n\n` +
      lines.join("\n").slice(0, DESC_BUDGET)
    )
    .setFooter({ text: "Odinheim • Honour Marks" })
    .setTimestamp();

  const components = [];
  if (open.length) {
    components.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId("hm_lfg_join")
          .setPlaceholder("Join an open team…")
          .addOptions(
            open.map((p) => {
              const tree = TREE_BY_KEY[p.categories?.[0]];
              const diff = PARTY_DIFFICULTY[p.difficulty] || PARTY_DIFFICULTY.easy;
              const expected = PARTY_SIZES[p.team_size] || p.members.length;
              return new StringSelectMenuOptionBuilder()
                .setLabel(`${p.team_size} • ${diff.label} • ${tree?.label || p.categories?.[0]} (${p.members.length}/${expected})`)
                .setDescription(`${expected - p.members.length} slot(s) open`)
                .setValue(String(p.id))
                .setEmoji(tree?.emoji || "🔍");
            })
          )
      )
    );
  }
  // "Cancel My Listing" used to live here, but this panel is one shared
  // message for the whole server — every viewer sees the same buttons, so it
  // had to stay visible even for someone with no listing to cancel. It now
  // lives on the (personal, ephemeral) Inventory view instead, where it only
  // shows up for a member who actually has one open.

  return [{ embed, components }];
}

// ── Clan Pool ────────────────────────────────────────────────────────────────
/**
 * The one shared monthly clan quest, plus any currently-running clan-wide
 * reward boost — both always visible here, including the boost's remaining
 * time, so nobody has to ask a staff member what's active. Read-only: the
 * quest and boost are both driven entirely by `checkClanQuestProgress`
 * (src/clanpool.js) on a timer in index.js, never by anything clicked here.
 */
async function renderClanPool(guildId) {
  const supabase = getSupabase();
  if (!supabase) return [emptyPage("🏆 Clan Pool", "Database unavailable.")];

  const quest = await ensureClanQuest(guildId).catch(() => null);
  const boost = await getActiveClanBoost(guildId).catch(() => null);

  const lines = [];
  if (quest) {
    const label = CLAN_QUEST_LABELS[quest.quest_type] || quest.quest_type;
    const emoji = CLAN_QUEST_EMOJI[quest.quest_type] || "🏆";
    const baselineCount = Object.keys(quest.baselines || {}).length;
    const target = Number(quest.target) || 0;
    const progress = await peekClanQuestProgress(guildId, quest).catch(() => 0);
    const ratio = target > 0 ? Math.min(1, progress / target) : 0;
    const bar = buildProgressBar(ratio);
    const pct = Math.min(100, Math.floor(ratio * 100));
    lines.push(
      `${emoji} **${label}** — target **${target.toLocaleString()}**\n` +
      `┗ ${bar} **${pct}%** — \`${progress.toLocaleString()} / ${target.toLocaleString()}\`\n` +
      `┗ Tracking **${baselineCount}** registered member${baselineCount === 1 ? "" : "s"}. ` +
      `Everyone's gains since the quest started count toward the shared total.`
    );
  } else {
    lines.push("_No active Clan Pool quest right now — one will start automatically._");
  }

  lines.push("");
  if (boost) {
    const label = CLAN_BOOST_LABELS[boost.kind] || boost.kind;
    const expiresAt = Math.floor(new Date(boost.expires_at).getTime() / 1000);
    lines.push(`🔥 **Active clan-wide boost:** ${label} — ends <t:${expiresAt}:R>`);
  } else {
    lines.push("_No clan-wide boost active right now._ One is awarded automatically the moment the Clan Pool quest completes.");
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle("🏆 Clan Pool")
    .setDescription(
      "One shared monthly quest the WHOLE clan works toward together. The moment it's finished, a new one " +
      `starts right away — there's never a gap. Completing it also awards a clan-wide boost (${CLAN_BOOST_PCT}%, ` +
      "up to 1 week) that applies to EVERY member automatically, no activation needed.\n\n" +
      lines.join("\n")
    )
    .setFooter({ text: "Odinheim • Honour Marks" })
    .setTimestamp();

  return [{ embed, components: [] }];
}

// ── Role self-service ────────────────────────────────────────────────────────
/**
 * The claim panel.
 *
 * Two buttons rather than one toggle: this message is shared by the whole
 * server, so its components cannot differ per viewer. A single button whose
 * label changed based on who was looking would be impossible, and a toggle
 * button labelled generically hides what it currently does. Two explicit
 * buttons name both actions and are correct for every member at once.
 */
function renderClaimPanel(setup = {}) {
  const roleMention = setup.honourMarksRoleId ? `<@&${setup.honourMarksRoleId}>` : "**Honour Marks**";
  const unlocked = [
    setup.channels?.guide ? `<#${setup.channels.guide}>` : null,
    setup.channels?.quests ? `<#${setup.channels.quests}>` : null,
    setup.channels?.shop ? `<#${setup.channels.shop}>` : null,
    setup.channels?.database ? `<#${setup.channels.database}>` : null,
  ].filter(Boolean).join(", ");

  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle("🎖️ Honour Marks Role")
    .setDescription(
      `Claim the ${roleMention} role to unlock the guide, quest board, shop and database, or drop it any time.\n\n` +
      `**Claim Role** — unlocks ${unlocked || "the Honour Marks channels"} so you can start earning Honour Marks ` +
      `from quests.\n\n` +
      `**Drop Role** — removes the role again. You can come back here and claim it whenever you like.\n\n` +
      `**Register RuneScape Name** — links your RuneScape name to your Discord account so the bot knows whose ` +
      `hiscores to check. Required before you can start a quest. Pressing it opens a small popup asking for your ` +
      `exact in-game name — no slash commands needed.\n\n` +
      `**Change Tracked Account** — switched to a brand-new account? Move your Honour Marks and ` +
      `rank tracking to your new account name. Your old account is saved as a backup in case you ever swap back.\n\n` +
      `**Receive DM's On/Off** — toggle <@&1579328918048084088> to receive Discord DMs after solo, party, pool and bounty payouts: quest, HM awarded, new HM balance, Rank XP awarded, and XP to your next rank (including queued XP). Clan completions announce their boost, with no direct HM/XP payout. Allow server-member DMs. Toggle again to stop.\n\n` +
      `_These channels are read-only. Everything you do happens through buttons on their panels._`
    )
    .setThumbnail(HM_ICON_URL)
    .setImage(MIMIR_SHOP_BANNER_URL)
    .setFooter({ text: "Odinheim • Honour Marks" });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("hm_claim_role")
      .setLabel("Claim Role")
      .setEmoji("🎖️")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId("hm_drop_role")
      .setLabel("Drop Role")
      .setEmoji("✅")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("hm_register_open")
      .setLabel("Register RuneScape Name")
      .setEmoji("📝")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId("hm_change_account")
      .setLabel("Change Tracked Account")
      .setEmoji("🔁")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("hm_toggle_alerts")
      .setLabel("Receive DM's On/Off")
      .setStyle(ButtonStyle.Secondary)
  );

  return [{ embed, components: [row] }];
}

// ── Shop ─────────────────────────────────────────────────────────────────────
/**
 * The public shop panel is an overview, not the full catalogue — Discord's
 * embed limit and DESC_BUDGET don't leave room for a full explanation of
 * every tier of every perk here. The buttons below open an ephemeral reply
 * (see handleShopPerks/Boosts/Consumables in index.js) with the complete,
 * first-timer-friendly breakdown of every single purchase, its cost, exactly
 * what it does and doesn't do, and whether it stacks.
 */
async function renderShop(guildId) {
  const perkLines = TREES.map((t) => `${t.emoji} **${t.label}** — 5 tiers, +5% HM each (max +25%)`);
  const boostLines = [
    "T1 — 750 HM — ×1.5 quest completion XP for 1 week",
    "T2 — 2,250 HM — ×2.0 quest completion XP for 2 weeks",
    "T3 — 7,500 HM — ×2.5 quest completion XP for 1 week",
  ];

  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle("🛒 Honour Marks Shop")
    .setDescription(
      `New here? Press **📖 How This Works** on the quest board first — it explains what ${HM_EMOJI} Honour Marks ` +
      `even are. This panel is just the price list; press a button below for the full explanation of each item.\n\n` +
      `**🎖️ Perks — permanent** — once bought, a perk never expires or gets used up. ` +
      `Each tier adds +5% more ${HM_EMOJI} HM from every quest you finish in that one category (stacks up to +25% at tier 5).\n` +
      `${perkLines.join("\n")}\n\n` +
      `**🗃️ Items — permanent, 3 slots per category** — unlike Perks, Items change what a quest actually ` +
      `asks of you: **Quest & Threshold Reduction** lowers the requirement, **Clan Chat XP Bonus** raises the ` +
      `**Rank XP** paid out, and **Quest Expansion** adds extra targets (or extra %) for proportionally more ` +
      `reward. Press **🗃️ Items** for the full per-category price list.\n\n` +
      `**⚡ Boosts — temporary, Quest Completion XP only** — a boost does nothing to HM. ` +
      `While one is running, every quest you FINISH (not one that times out) in that category pays extra **Rank XP** — ` +
      `the XP that counts toward your actual clan rank. Buy it here, then open **Inventory** to switch it on whenever you want the clock to start.\n` +
      `${boostLines.join("\n")}\n\n` +
      `**🎫 Consumables — one-time use, spent the moment you use them**\n` +
      `🎫 **Quest Skip Token** (4 ${HM_EMOJI}) — cancel an active solo quest, no penalty\n` +
      `🎯 **Quest Choice Token** (50 ${HM_EMOJI}) — hand-pick your next quest's target\n\n` +
      `${PRESTIGE_EMOJI} **Prestige — permanent, one-time, account-wide** (${PRESTIGE_COST.toLocaleString()} ${HM_EMOJI}) — ` +
      `+${PRESTIGE_RANK_XP_BONUS_PCT}% Rank XP and +${PRESTIGE_HM_BONUS_PCT}% HM on EVERY quest you finish, solo or team, forever. ` +
      `Unlike a Perk, it isn't per-category — it applies everywhere at once, and there's only one tier. ` +
      `A Prestiged member shows ${PRESTIGE_EMOJI} next to their name on the quest board and in the database.`
    )
    .setThumbnail(HM_ICON_URL)
    .setImage(MIMIR_SHOP_BANNER_URL)
    .setFooter({ text: "Odinheim • Honour Marks Shop" })
    .setTimestamp();

  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("hm_shop_perks").setLabel("🎖️ Perks").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("hm_shop_items").setLabel("🗃️ Items").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("hm_shop_boosts").setLabel("⚡ Boosts").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("hm_shop_consumables").setLabel("🎫 Consumables").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("hm_inventory").setLabel("🎒 Inventory").setStyle(ButtonStyle.Secondary)
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("hm_buy_prestige").setLabel(`${PRESTIGE_EMOJI} Buy Prestige`).setStyle(ButtonStyle.Success)
    ),
  ];

  return [{ embed, components: rows }];
}

// ── Guide ────────────────────────────────────────────────────────────────────
// The guide used to be posted as one separate message PER section (up to
// ~18 of them) — reading it meant scrolling past a wall of giant embeds, and
// the "📖 How This Works" button just dumped every single one into one
// ephemeral reply at once. Both are now a single message with a dropdown
// (see GUIDE_MENU_SELECT_ID / GUIDE_PAGE_SELECT_ID below): pick a category,
// see just that page.
const GUIDE_MENU_SELECT_ID = "hm_guide_menu_select"; // lives on the permanent, SHARED channel panel
const GUIDE_PAGE_SELECT_ID = "hm_guide_page_select"; // lives on a per-user EPHEMERAL guide reply

/**
 * The guide's raw content: one `{short, title, body}` entry per category, in
 * the order they appear in the dropdown. A pure function of `setup` (channel
 * IDs only) so it has no UI baked in — `renderGuidePage` below turns one
 * entry into an actual embed + dropdown.
 */
function buildGuideSections(setup = {}) {
  const claimCh = setup.channels?.claim ? `<#${setup.channels.claim}>` : "**the role channel**";
  const questsCh = setup.channels?.quests ? `<#${setup.channels.quests}>` : "**the quest board**";
  const shopCh = setup.channels?.shop ? `<#${setup.channels.shop}>` : "**the shop**";
  const dbCh = setup.channels?.database ? `<#${setup.channels.database}>` : "**the database channel**";
  const bountyCh = setup.channels?.bounty ? `<#${setup.channels.bounty}>` : "**the bounty board**";

  const rankLadder = RANK_TIERS.map((t) => `${t.name} — ${t.xpNeeded.toLocaleString()} XP`).join(" • ");

  const sections = [
    {
      short: "The Basics",
      title: "📖 What Is Honour Marks?",
      body:
        `**Honour Marks** is this clan's optional quest-and-reward system, layered on top of OSRS itself. You do ` +
        `something in-game (train a skill, kill a boss, clear a raid, finish a minigame), tell the bot you're done, ` +
        `and it checks the **real OSRS hiscores** for your linked account to confirm it actually happened. Every ` +
        `quest you finish pays out two completely separate things at the same time:\n\n` +
        `${HM_EMOJI} **Honour Marks (HM)** — a spendable currency. It does nothing by itself; it just sits in your ` +
        `balance until you spend it in the Shop. It is **not** part of your clan rank.\n\n` +
        `🏅 **Rank XP** — a small amount of progress toward your actual clan rank, the one shown on the member ` +
        `list by Heimdall (the other bot). This runs *alongside* the XP you earn automatically just from being a ` +
        `member over time (tenure XP) — the two add together for your total, but neither affects how the other ` +
        `is earned.\n\n` +
        `Nothing here is required. Your clan rank still climbs on its own from tenure alone even if you never ` +
        `touch a single quest — this whole system is a bonus for people who want extra rewards for playing.\n\n` +
        `**This guide is long on purpose** — it's meant to answer every question before you have to ask it, from ` +
        `your very first click to the exact numbers behind every quest type. What's in it, in order:\n` +
        `1. The Basics (this page) • 2. Your First 10 Minutes • 3. Solo Quests In Detail • ` +
        `4. Boss PvM, Raids & Minigames Explained • 5. Pool Quests Step By Step • ` +
        `5b. Pool Quests — Requirements & Rewards • 5c. Bounty Quests, The Simple Version • ` +
        `6. Looking For Group Step By Step • 7. Checking Progress & Collecting Rewards • ` +
        `8. Shop: Perks • 8b. Shop: Items • 8c. Shop: Prestige • 9. Boss PvM Safety Check • ` +
        `10. Weighted Skill Rolls • 11. Shop: Boosts • 12. Shop: Consumables • 13. Your Inventory • ` +
        `14. The Clan Pool (Monthly Clan-Wide Quest) • 15. How This Affects Your Clan Rank • ` +
        `16. Commands & Where To Look Things Up • 17. Troubleshooting & FAQ.\n\n` +
        `**Finding members:** The HM leaderboard and quest board show up to 10 names per page with Previous/Next buttons. These public pages are shared. Solo names are alphabetical, with Daily/Weekly/Monthly together; pool participant lists continue on separate pages. Leaderboard rank emojis show confirmed clan rank, not lifetime HM position.\n\n` +
        `If you only read one more page right now, make it the next one.`,
    },
    {
      short: "Getting Started",
      title: "🚀 Step 1: Your First 10 Minutes",
      body:
        `**Step 1 — Claim the role.** Go to ${claimCh} and press **🎖️ Claim Role**. This instantly unlocks ` +
        `${questsCh} (the quest board), ${shopCh} (the shop) and ${dbCh} (everyone's stats) — you can't see or ` +
        `use any of them beforehand. Changed your mind later? Press **✅ Drop Role** in that same channel any ` +
        `time; nothing you've earned is ever lost, it just hides the channels again until you claim it back.\n\n` +
        `**Optional — HM Alerts.** Toggle **Receive DM's On/Off** in ${claimCh} for completion DMs with your rewards, HM balance and next-rank XP (including queued XP). Clan quests announce a boost, not a direct payout. Allow server DMs; toggle again to unsubscribe.\n\n` +
        `**Step 2 — Link your RuneScape account.** In ${claimCh}, press **📝 Register RuneScape Name** and type ` +
        `your exact in-game name into the popup (or type \`/register\` anywhere in the server if you prefer slash ` +
        `commands — both do the exact same thing). This is required and deliberately separate from your Discord ` +
        `nickname — nicknames can be changed, denied, or shared with someone else, so the bot needs your real RSN ` +
        `to know whose hiscores to check. It immediately looks your name up on the real OSRS hiscores before ` +
        `saving it, so:\n` +
        `• Spell it **exactly** right — capitalization doesn't matter, but spacing and special characters do.\n` +
        `• Your hiscores profile must **not** be set to private, or the lookup fails and registration is refused.\n` +
        `• One RuneScape account per Discord account.\n\n` +
        `**Step 3 — Start your first quest.** Open ${questsCh} and press **📋 Start a Solo Quest**. You'll be ` +
        `asked to pick a length (Daily, Weekly or Monthly) and then a category (Gathering, Production, Combat, ` +
        `Utility, Boss PvM, Raids or Minigames). The moment you confirm, the bot reads your hiscores **right ` +
        `now** and saves that as your "baseline" — only progress made *after* this exact moment counts, so ` +
        `starting a quest with 1,000 Zulrah kills already banked doesn't give you a head start on a fresh one.\n\n` +
        `**Step 4 — Just play.** There's nothing else to click, no tracker to keep open. Play OSRS completely ` +
        `normally.\n\n` +
        `**Step 5 — Come back and press ✅ Check Quests & Collect.** This is the one manual step in the whole ` +
        `system — the bot does **not** watch you live, it only checks your hiscores the moment you press this ` +
        `button. Press it as often as you like with zero downside; if you've hit the target it pays you right ` +
        `then, and if you haven't it just shows your current percentage.\n\n` +
        `That's genuinely the entire loop. Everything from here on is detail on exactly how each piece works.`,
    },
    {
      short: "Solo Quests",
      title: "📜 Step 2: Solo Quests, In Detail",
      body:
        `You can hold **one Daily, one Weekly, and one Monthly solo quest at the same time** — they don't compete ` +
        `with each other, and each can be in a different category if you want. As soon as a slot is **cancelled**, ` +
        `you can immediately start a new quest of that same type for free.\n\n` +
        `**Completing** one counts against that type's cap for the period, though: up to ` +
        `**${SOLO_QUEST_PERIOD_CAP.daily} Daily**, **${SOLO_QUEST_PERIOD_CAP.weekly} Weekly**, or ` +
        `**${SOLO_QUEST_PERIOD_CAP.monthly} Monthly** before that type locks until the next reset — once you ` +
        `hit it, you'll need to wait even with no active quest of that type.\n\n` +
        `**Durations**, counted from the moment you start (not from any clock reset): Daily = 1 day, ` +
        `Weekly = 7 days, Monthly = 30 days.\n\n` +
        `**Picking a target.** After you choose a category, the bot normally rolls a random skill or boss from ` +
        `it for you. If you own a 🎯 Quest Choice Token (Page 13), you'll instead be offered a choice between ` +
        `hand-picking the exact target yourself or rolling randomly anyway. **Raids are the one exception** — ` +
        `you always pick exactly which raid yourself, for free, with no random option and no token needed ` +
        `(see Page 4 for why).\n\n` +
        `**Boss PvM and Raids always show a confirm/cancel preview before the quest actually starts** — once ` +
        `your target is picked (randomly or by hand), the bot shows you exactly what it rolled and you must ` +
        `press ✅ Confirm before anything is saved. Pressing ✖ Cancel costs nothing — no HM, no Skip Token — ` +
        `and simply sends you back to pick a category again. This exists specifically so no one gets quietly ` +
        `assigned a boss they can't actually do yet (see Page 4).\n\n` +
        `**Skilling quests have a difficulty picker**, exactly like pool quests: after choosing a Gathering, ` +
        `Production, Combat, or Utility category, you pick 🟢 **Easy** (1 skill), 🟡 **Medium** (2 skills), ` +
        `🔴 **Hard** (3 skills), or 🟣 **Extreme** (4 skills). Each tier up raises the XP needed **per skill** ` +
        `by 25% over the last, and scales the HM + Rank XP reward up by the exact same multiplier (1×/2×/3×/4×) ` +
        `— so Extreme asks for 4x the targets at 1.75x the XP each, for 4x the reward. Boss PvM, Raids, and ` +
        `Minigame quests don't have a difficulty picker — they stay a single flat target regardless of length.\n\n` +
        `**Exact requirements**, by category type and length — when a quest needs more than one target, EACH ` +
        `one individually needs the full amount shown below; they are never split or added together:\n\n` +
        `**Skill categories** (Gathering, Production, Combat, Utility) — XP needed in EACH skill, by tier:\n` +
        `• Daily — 🟢 12,500 • 🟡 15,625 • 🔴 18,750 • 🟣 21,875\n` +
        `• Weekly — 🟢 50,000 • 🟡 62,500 • 🔴 75,000 • 🟣 87,500\n` +
        `• Monthly — 🟢 100,000 • 🟡 125,000 • 🔴 150,000 • 🟣 175,000\n\n` +
        `**Boss PvM** — kill count on one boss (see Page 4 for which ones are possible):\n` +
        `• Daily — 15 KC • Weekly — 40 KC • Monthly — 100 KC\n\n` +
        `**Raids** — clears of one raid (any difficulty mode counts the same):\n` +
        `• Daily — 3 clears • Weekly — 8 clears • Monthly — 20 clears\n\n` +
        `**Minigames** — completions of one minigame:\n` +
        `• Daily — 5 completions • Weekly — 15 completions • Monthly — 40 completions\n\n` +
        `**Rewards** (before a Perk/Item/Prestige bonus, see Pages 8, 8b & 8c) — Boss PvM, Raids, and ` +
        `Minigames are always the flat Easy-tier number below; a skilling quest's reward scales up with ` +
        `whichever difficulty you picked (🟡 2×, 🔴 3×, 🟣 4× the 🟢 numbers shown):\n` +
        `• Daily — 50 ${HM_EMOJI} + 100 Rank XP (🟢) • Weekly — 150 ${HM_EMOJI} + 250 Rank XP (🟢) • ` +
        `Monthly — 400 ${HM_EMOJI} + 750 Rank XP (🟢)\n\n` +
        `**If time runs out before you finish**, the quest is removed automatically with no penalty beyond ` +
        `losing the slot. You still get paid ${HM_EMOJI} HM for the percentage of the target you actually ` +
        `reached (e.g. 40% progress = 40% of the HM reward, rounded), but **zero Rank XP** — Rank XP only pays ` +
        `out for a quest you actually finish in time.`,
    },
    {
      short: "Boss, Raids & Minigames",
      title: "🦴 Step 3: Boss PvM, Raids & Minigames Explained",
      body:
        `**Boss PvM quests** are assigned from a pool of farmable, non-slayer-locked bosses — starting one rolls ` +
        `ONE of these at random (or you hand-pick it with a Quest Choice Token):\n\n` +
        `Commander Zilyana, General Graardor, Kree'Arra, K'ril Tsutsaroth, Callisto, Artio, Venenatis, Spindel, ` +
        `Vet'ion, Calvar'ion, Chaos Elemental, Chaos Fanatic, King Black Dragon, Scorpia, Duke Sucellus, The ` +
        `Leviathan, The Whisperer, Vardorvis, Zulrah, Vorkath, Phantom Muspah, Nex, Corporeal Beast, Kalphite ` +
        `Queen, Giant Mole, Sarachnis, Scurrius, Zalcano, Barrows Chests, Lunar Chests, Obor, Bryophyta, Crazy ` +
        `Archaeologist, Deranged Archaeologist, Amoxliatl, Doom of Mokhaiotl, The Hueycoatl, The Royal Titans, ` +
        `Mad Angel, Maggot King, Yama, TzTok-Jad (the regular Fight Caves), The Nightmare, The Gauntlet, and ` +
        `Dagannoth Kings.\n\n` +
        `**Three of those are "grouped" targets** — killing ANY of the variants counts toward the same total, ` +
        `you never need to split kills between them:\n` +
        `• **Dagannoth Kings** — Prime, Rex, and Supreme all count together.\n` +
        `• **The Gauntlet** — the normal Gauntlet and the Corrupted Gauntlet count together.\n` +
        `• **The Nightmare** — The Nightmare and Phosani's Nightmare count together.\n\n` +
        `**Never randomly assigned** — too slayer-locked, one-time, or swingy for a fair timed quest. Killing ` +
        `these is never wasted effort for your own OSRS goals, they just never count toward a Boss PvM quest: ` +
        `Abyssal Sire, Alchemical Hydra, Araxxor, Cerberus, Grotesque Guardians, Kraken, Shellbane Gryphon, ` +
        `Thermonuclear Smoke Devil, Skotizo, Hespori, Mimic, Sol Heredit (Fortis Colosseum), and TzKal-Zuk (the ` +
        `Inferno) — note that regular TzTok-Jad (the Fight Caves) IS in the pool above; it's only the Inferno ` +
        `version that's excluded.\n\n` +
        `**Raids** are always one of Chambers of Xeric, Theatre of Blood, or Tombs of Amascut. Any difficulty ` +
        `mode (Normal, Challenge Mode / Hard Mode / Expert Mode) counts identically toward the same clear count. ` +
        `**Unlike Boss PvM, a Raid is never rolled at random** — the three raids are different enough encounters ` +
        `that a random pick could easily land on one you or your team can't actually do. Starting (or posting) ` +
        `a Raids quest always stops first and asks exactly which raid you want, for free, whether or not you ` +
        `own a 🎯 Quest Choice Token — the token stays untouched either way, since there's nothing left to spend ` +
        `it on once you're always choosing anyway.\n\n` +
        `**Minigames** are rolled from: Guardians of the Rift, Wintertodt, Tempoross, Soul Wars, and Last Man ` +
        `Standing. One completion = one full round, as counted by the OSRS hiscores for that activity.\n\n` +
        `**Confirm or cancel, before anything starts.** Because a random Boss PvM (or hand-picked Raids) roll ` +
        `used to sometimes hand someone a fight they genuinely couldn't do yet, both now stop and show you ` +
        `exactly what was picked before saving anything — you get a ✅ Confirm button to actually start it and ` +
        `a ✖ Cancel button that costs absolutely nothing (no HM, no Skip Token) and just returns you to picking ` +
        `a category again, as many times as you want. For a **solo** quest this preview is shown to you alone; ` +
        `for a **team** quest, it's shown only to whoever is CREATING the team, before teammates are picked or ` +
        `the listing is posted — once confirmed, that target is locked in for the whole team. Skill and ` +
        `Minigame quests skip this step entirely and start the instant you finish picking, same as always.\n\n` +
        `All of this applies to BOTH solo and pool quests — pool quests draw from exactly the same pools, just ` +
        `with higher combined targets split across more people (Page 5).`,
    },
    {
      short: "Pool Quests",
      title: "🏊 Step 4: Pool Quests, Step By Step",
      body:
        `A pool quest shares ONE or more targets across **everyone who wants to help** — there's no fixed ` +
        `team, so nobody is ever the odd one out. Anyone in the clan can join and contribute, and everyone's ` +
        `gains are summed together toward each shared target, so it finishes faster the more people are ` +
        `pulling their weight. It always runs for **14 days**, and pays **every contributor the full ` +
        `reward**, not a split share. You can be on up to **${MAX_ACTIVE_PARTY_QUESTS} pool quests at once** — ` +
        `starting or joining a 4th is blocked until one of the others finishes or expires.\n\n` +
        `**Starting one, step by step:**\n` +
        `1. Open ${questsCh} and press **🏊 Start a Pool Quest**. You're the first member of the pool.\n` +
        `2. Pick a difficulty: 🟢 **Easy** (1 target), 🟡 **Medium** (2 targets), or 🔴 **Hard** (3 targets). ` +
        `Difficulty sets how MANY targets the pool needs, and scales up ${HM_EMOJI} HM and Rank XP to match — ` +
        `Medium pays double Easy's reward, Hard pays triple. Pick Easy any time you just want one quick, ` +
        `simple target instead of juggling several at once.\n` +
        `3. Pick a category — the same seven choices as solo quests. The bot rolls the target(s) at random ` +
        `and the pool quest starts immediately.\n\n` +
        `**Joining someone else's pool quest:**\n` +
        `1. Open ${questsCh} and use the **"Join a pool quest…"** dropdown under the board.\n` +
        `2. Pick the pool quest you want — each option shows the category, difficulty, and how many people ` +
        `are already in.\n` +
        `3. You're added immediately with a fresh baseline, so only progress you make **after** joining ` +
        `counts. There's no limit to how many people can be in a pool — the more, the faster it finishes.\n\n` +
        `Once a pool quest is running, press **Check Quests & Collect** on the quest board to see the combined ` +
        `progress and collect when it's done.`,
    },
    {
      short: "Pool Quest Rewards",
      title: "🏊 Step 4b: Pool Quests — Requirements & Rewards",
      body:
        `**Per-target requirement** — the pool's combined gains must reach the full amount on EACH target, ` +
        `same "never split or summed together across targets" rule as solo quests. Difficulty only changes ` +
        `how many of these targets the quest has (1/2/3), never the amount per target. Pool requirements are ` +
        `a regular trio team's total increased by 1.75x:\n\n` +
        `**Skill categories** — 350,000 combined XP per skill.\n` +
        `**Boss PvM** — 438 combined KC per boss.\n` +
        `**Raids** — 53 combined clears per raid. A Hard raids quest means all 3 raids (Chambers of Xeric, ` +
        `Theatre of Blood, Tombs of Amascut).\n` +
        `**Minigames** — 219 combined per minigame.\n\n` +
        `**Rewards per contributor** (everyone who contributed gets the full amount, it is NOT split between ` +
        `you) — base amount at Easy, then doubled at Medium and tripled at Hard:\n` +
        `• **Pool** — Easy 613 ${HM_EMOJI} + 2,100 Rank XP • Medium 1,226 ${HM_EMOJI} + 4,200 Rank XP • ` +
        `Hard 1,839 ${HM_EMOJI} + 6,300 Rank XP\n\n` +
        `A pool quest that runs out of time is simply cancelled for everyone — unlike solo quests there is no ` +
        `partial HM payout, and no one can cancel it early themselves (a Skip Token only works on solo quests).`,
    },
    {
      short: "Bounty Quests",
      title: "📜 Step 4c: Bounty Quests — The Simple Version",
      body:
        `Bounties are special quests posted by NPCs in ${bountyCh}: an NPC posts a request, you take it, ` +
        `you do the work, you get paid. Here's how it works, step by step:\\n\\n` +
        `**Step 1 — Open the bounty board.** You'll see 5 bounties at a time, each posted by an NPC asking ` +
        `for help. The board always holds the same mix — 2 skilling, 1 slayer, 1 boss and 1 raid — ` +
        `so it never floods with one kind. Every bounty is randomly **solo** or **collective**, and ` +
        `the post says which one at the top.\\n\\n` +
        `**Step 2 — Read the request.** Every bounty tells you exactly what it needs, right on the post. ` +
        `Nothing is hidden — if it says "gain 50,000 Mining XP and 50,000 Smithing XP", that's the whole job.\\n\\n` +
        `**Step 3 — Press Accept Bounty.** That's it. You don't need a team or tell anyone. Lots of people ` +
        `can accept the same bounty at once, and you can accept as many as you want. The only ` +
        `thing you need is a **server nickname** (the name Heimdall sets to match your RuneScape name) — ` +
        `it's how you show up on the board. No popup: the board just updates to show you're hunting.\\n\\n` +
        `**Step 4 — Play the game normally.** The bot watches your hiscores and checks your progress ` +
        `every 5 minutes on its own — you don't have to report anything, just play. Want to check ` +
        `sooner? Press **Check Progress** on the bounty post to refresh your progress (and finish ` +
        `the bounty) right away.\\n\\n` +
        `**Solo bounties** track only you — your progress, your finish, your payout.\\n\\n` +
        `**Collective bounties** pool everyone together: every hunter's progress adds into one shared ` +
        `total, and the bounty finishes when the whole crew hits the target. The target starts small ` +
        `and grows as more hunters join, so a small crew is never handed a huge target ` +
        `(boss kills / skill XP / raid clears):\\n` +
        `• 2 hunters — 375 / 25,000 / 3\\n` +
        `• 3–6 hunters — 625 / 40,000 / 4\\n` +
        `• 7–11 hunters — 875 / 60,000 / 5\\n` +
        `• 12–18 hunters — 1,125 / 85,000 / 6\\n` +
        `• 19–30 hunters — 1,375 / 115,000 / 7\\n\\n` +
        `If someone joins mid-bounty, the target grows to match the new crew size — the post updates ` +
        `to show the new numbers. Everyone who actually contributed gets paid when it finishes; ` +
        `accepting and never lifting a finger pays nothing.\\n\\n` +
        `**Step 5 — Get paid.** When the bounty finishes, the HM and Rank XP land in your account on ` +
        `their own. Bounties pay **2.5 times** what a normal quest of the same scale pays:\\n` +
        `• Solo bounty — 375 ${HM_EMOJI} + 3,750 Rank XP\\n` +
        `• Collective bounty — grows with the crew (2 hunters: 625 HM / 6,250 XP · 3–6: 875 / 8,750 · ` +
        `7–11: 1,125 / 11,250 · 12–18: 1,375 / 13,750 · 19+: 1,625 / 16,250)\\n\\n` +
        `**The 4 kinds of bounties:**\\n` +
        `• **Artisan** — train two paired skills (e.g. Mining + Smithing). The NPC's job tells you which two.\\n` +
        `• **Mercenary** — kill creatures: always Slayer + Prayer + Hitpoints + one combat skill. The creature is never named — just grind slayer tasks.\\n` +
        `• **Boss Contract** — kill bosses: a number of boss kills in general, one specific boss, or three at once.\\n` +
        `• **Raid Delver** — clear a raid. The bounty picks which one.\\n\\n` +
        `**The rules, in plain words:**\\n` +
        `• New bounties appear every **3 hours**, so the board is always fresh.\\n` +
        `• A bounty with hunters can stay up for up to **96 hours** (4 days) from the last accept.\\n` +
        `• If time runs out first, the bounty expires and nobody gets paid — don't leave it to the last minute.\\n` +
        `• Finished bounties also count toward your clan quests, the same as any other quest.\\n` +
        `• Your bounty completions show on the leaderboard in ${dbCh} as a **Bounty** count, with the clan-wide total in the header.\\n\\n` +
        `If you can read a post and press a button, you can do bounties. That's genuinely all there is to it.`,
    },
    {
      short: "Looking For Group",
      title: "🔍 Step 5: Looking For Group (Team Quests Only)",
      body:
        `The **Looking For Group** board is a second panel that appears under the quest board — but only ` +
        `when there's an open team quest listing to fill. It lists every team quest that's currently ` +
        `recruiting, with the category, size, difficulty, and who's already joined, so you always know what ` +
        `you're signing up for before you join.\n\n` +
        `**Pool quests don't use this board.** A pool quest (Page 5) is open to everyone — you just join it ` +
        `straight from the quest board, no listing needed. The LFG board only shows up if someone posts a ` +
        `regular team quest listing.\n\n` +
        `**Joining a listing, step by step:**\n` +
        `1. Open the LFG board and use the **"Join an open team…"** dropdown.\n` +
        `2. Pick the listing you want — each option shows the category, size, difficulty, and how many of its ` +
        `slots are already filled.\n` +
        `3. You're added immediately. If that was the last empty slot, the quest **starts automatically for ` +
        `every member right then** — no extra confirmation step, and everyone gets a private confirmation ` +
        `message. If it still needs more people, you'll just see how many more are needed and the listing ` +
        `stays open for others to join.\n\n` +
        `**Expiry.** An open listing that never fills disappears after **24 hours**. Nothing is lost — whoever ` +
        `posted it can simply post again.\n\n` +
        `**Cancelling early.** Open **🎒 Inventory** — if you currently have a listing open, a **🗑️ Cancel My ` +
        `Open Listing** button appears there. This only cancels a listing YOU personally posted.`,
    },
    {
      short: "Checking & Collecting",
      title: "✅ Step 6: Checking Progress & Collecting Rewards",
      body:
        `**✅ Check Quests & Collect** on the quest board is the one button that handles everything after ` +
        `you've started a quest:\n` +
        `1. It re-reads your hiscores right now.\n` +
        `2. For every active solo quest you have, it shows an embed with your current percentage toward each ` +
        `target.\n` +
        `3. Any quest whose target has been fully met is paid out — ${HM_EMOJI} HM and Rank XP — immediately, ` +
        `and removed.\n` +
        `4. If you're on a pool quest, it also shows the whole pool's combined progress (and pays everyone out ` +
        `if the team just finished).\n` +
        `5. If you own any 🎫 Quest Skip Tokens AND have an active solo quest, cancel buttons appear underneath ` +
        `so you can scrap a quest you don't want anymore (Page 13).\n\n` +
        `**How the percentage is calculated.** If a quest only has one target, the percentage shown is simply ` +
        `your progress toward it. If it has more than one target (e.g. a Monthly skill quest needs 2 skills), ` +
        `the percentage is the **average** across all of them — a quest only actually finishes once **every ` +
        `single target** individually hits 100%, so "75%" could mean one target is fully done and another is ` +
        `only half-way, not that you're three-quarters done evenly across both.\n\n` +
        `**Pressing Check costs nothing** and has no cooldown or limit — press it as often as you like, it ` +
        `simply does nothing extra if nothing has changed since last time.\n\n` +
        `**What if a quest's timer runs out before you press Check?** It's removed automatically by a background ` +
        `check that runs every few minutes — you don't need to notice it yourself. You're paid ${HM_EMOJI} HM ` +
        `for whatever percentage you'd reached (partial credit), but **zero Rank XP** either way.`,
    },
    {
      short: "Shop: Perks",
      title: "🎖️ Step 7: The Shop — Perks, Step By Step",
      body:
        `A **Perk** is a **permanent** upgrade to one quest category — once bought it never expires, is never ` +
        `used up, and can't be sold back. It makes every quest you finish in that one category pay more ` +
        `${HM_EMOJI} HM, forever. It does **nothing** to Rank XP, and a perk in one category has zero effect on ` +
        `any other category.\n\n` +
        `**5 tiers, bought in order** — you can't skip ahead, each purchase buys the next tier up from whatever ` +
        `you already own:\n` +
        `• Tier 1 — 1,750 HM → +5% HM\n• Tier 2 — 10,062 HM → +10% HM\n• Tier 3 — 24,150 HM → +15% HM\n` +
        `• Tier 4 — 48,300 HM → +20% HM\n• Tier 5 — 100,625 HM → +25% HM (maximum)\n\n` +
        `**Step by step — buying one:**\n` +
        `1. Open ${shopCh} and press **🎖️ Perks**.\n` +
        `2. A dropdown lists every category you haven't maxed out yet, showing its next tier's cost.\n` +
        `3. Pick one — it's bought **immediately** if you can afford it. There's no confirmation step after ` +
        `that, so make sure you picked the right category.\n` +
        `4. The upgrade applies instantly and automatically to every quest you finish in that category from ` +
        `then on — there's nothing to activate.\n\n` +
        `Perks stack separately per category — you could, for example, max out Combat (+25%) while owning ` +
        `nothing at all in Gathering.`,
    },
    {
      short: "Shop: Items",
      title: "🗃️ Step 7b: The Shop — Items, Step By Step",
      body:
        `**Items** are also **permanent**, like Perks, but each one changes something different about how a ` +
        `quest actually works instead of just paying more ${HM_EMOJI} HM. Every category has all **3 slots**, ` +
        `**3 tiers each**, bought in order, 9 purchases total per category:\n\n` +
        `**📉 Slot 1 — Quest & Threshold Reduction** — lowers the XP/KC/clears/completions a quest in that ` +
        `category asks for: -2% at T1, -5% at T2, -10% at T3. Prices: 600 / 1,400 / 5,000 HM. ` +
        `**Raids have a hard floor this can never go below**, no matter how much Reduction stacks on a ` +
        `team: **2 KC** for a Daily raid quest, **4 KC** for Weekly, **8 KC** for Monthly.\n\n` +
        `**💬 Slot 2 — Clan Chat XP Bonus** — raises the **Rank XP** (not HM — that's what Perks already do) a ` +
        `quest in that category pays: +2% / +5% / +10%. Prices: 900 / 1,750 / 10,062 HM.\n\n` +
        `**📜 Slot 3 — Quest Expansion** — this one works differently depending on the category:\n` +
        `• **Gathering, Production, Combat, Utility, Boss PvM** — adds extra full-requirement targets: ` +
        `T1 adds 1 (2 total), T2 adds 2 (3 total), T3 adds 3 (4 total). Each extra target needs the FULL ` +
        `normal requirement, same as any other target.\n` +
        `• **Raids, Minigames** — these only ever have one target, so instead it adds +2% / +5% / +10% to ` +
        `that single target's requirement.\n\n` +
        `Either way, the quest's ${HM_EMOJI} HM and Rank XP pay out **exactly proportionally** more for the ` +
        `extra work — a 4-target Quest Expansion skill quest pays 4× what a normal 1-target quest of the same ` +
        `length pays, never a diminished rate.\n\n` +
        `Prices: Gathering/Production/Combat/Utility/Boss PvM — 5,000 / 15,000 / 35,000 HM. ` +
        `Raids/Minigames — 2,000 / 6,000 / 18,000 HM.\n\n` +
        `**Buying one:** open ${shopCh}, press **🗃️ Items**, and pick a purchase from the dropdown — it shows ` +
        `every slot across every category you haven't maxed, with its next tier's cost and effect. It's bought ` +
        `**immediately** if you can afford it, with no confirmation step.\n\n` +
        `**Pool quests:** every Item (and Perk) you own applies automatically to any pool quest you're on in ` +
        `that category too, and stacks with what your teammates own — if two of you each own +5% Clan Chat XP ` +
        `Bonus in Combat, the pool quest pays +10% total. The one exception is Quest Expansion's EXTRA-TARGET ` +
        `(not percentage) effect on skill/Boss PvM categories — a team uses whichever single member owns the ` +
        `**highest** tier, not everyone's added together, so a 4-person team can't stack up to an unreasonable ` +
        `16 required targets from one purchase each.\n\n` +
        `A Boss PvM Quest Expansion item also interacts with the boss safety check (next page) — if there ` +
        `aren't enough safe bosses to fill every extra target it asks for, you'll still get however many are ` +
        `safe, each needing proportionally more kills instead, so the total grind and reward stay the same.`,
    },
    {
      short: "Shop: Prestige",
      title: "🌟 Step 7c: The Shop — Prestige, Step By Step",
      body:
        `**Prestige** is a **one-time, permanent, account-wide** purchase — unlike a Perk or Item, it isn't ` +
        `bought per category, it's bought exactly **once ever** and then applies to absolutely every quest you ` +
        `finish, forever, in every category at the same time.\n\n` +
        `**Cost:** ${PRESTIGE_COST.toLocaleString()} ${HM_EMOJI}, paid once.\n\n` +
        `**What it does, the moment you buy it:**\n` +
        `• +${PRESTIGE_RANK_XP_BONUS_PCT}% Rank XP on every quest you finish from then on (solo or team).\n` +
        `• +${PRESTIGE_HM_BONUS_PCT}% ${HM_EMOJI} HM on every quest you finish from then on (solo or team).\n\n` +
        `**It stacks with everything else** — Perks, Items, Boosts, and Clan Pool boosts (Page 14) all still ` +
        `apply on top of Prestige exactly as normal; Prestige is simply one more multiplier in the mix, it ` +
        `never replaces or caps out any of the others.\n\n` +
        `**Buying it:** open ${shopCh} and press the **${PRESTIGE_EMOJI} Prestige** button — it's bought ` +
        `**immediately** if you can afford it, with no confirmation step, and can't be sold back or refunded.\n\n` +
        `**You'll always be shown as Prestiged afterward** — a ${PRESTIGE_EMOJI} tag appears right next to your ` +
        `name both on the quest board (next to any quest you have active) and in ${dbCh}, so everyone can see ` +
        `who's reached it at a glance. Buying it again once you already own it does nothing and isn't offered.`,
    },
    {
      short: "Boss Safety Check",
      title: "🛡️ How The Boss PvM Safety Check Works",
      body:
        `A random Boss PvM roll used to have zero regard for whether you could actually survive the fight — a ` +
        `brand-new account could get assigned Nex. This is the fix: the bot filters the boss pool down to ones ` +
        `your (or your whole team's) current stats can reasonably handle before rolling.\n\n` +
        `**How a boss qualifies for the random roll.** Each boss on the list has rough, community-sourced ` +
        `"recommended stats" (hitpoints, defence, prayer, and an attack style requirement). You qualify for a ` +
        `boss if **either**:\n` +
        `• your current hiscores stats clear every one of its recommended numbers, **or**\n` +
        `• you already have **any prior kill count** on it at all — proof you've already done it, regardless of ` +
        `what the recommendation says.\n\n` +
        `**Team quests** need **every single member** to individually qualify for a boss before it can be ` +
        `assigned — one under-levelled teammate is enough to rule a boss out for the whole group.\n\n` +
        `**If not enough bosses qualify.** Say a quest (or a Tier-3 Quest Expansion item) wants 4 Boss PvM ` +
        `targets but only 2 bosses are actually safe for everyone involved — you still get exactly those 2, ` +
        `just with the required kill count on each doubled, so the total expected grind (and the reward it ` +
        `pays) comes out the same as a full 4-target quest would have. If literally **nothing** on the whole ` +
        `list is safe yet, you still get exactly one boss — whichever has the lowest requirements overall — ` +
        `with its KC scaled up to cover the full target count by itself, rather than the quest failing to ` +
        `generate at all.\n\n` +
        `**This entire check is skipped for a hand-picked target.** If you spend a 🎯 Quest Choice Token to ` +
        `pick your own boss, that's an informed, intentional choice — the safety check never overrides or ` +
        `blocks it, even if your stats don't technically meet the recommendation.`,
    },
    {
      short: "Weighted Skill Rolls",
      title: "🎲 How Random Skill Rolls Are Weighted",
      body:
        `Random skill-quest rolls (Gathering, Production, Combat, Utility) don't pick with flat equal odds ` +
        `across every skill in the category — **lower-level skills are weighted to come up more often**, so ` +
        `the bot stops repeatedly handing you a skill you've already maxed while the one you actually still ` +
        `need to train almost never gets rolled.\n\n` +
        `**The rough idea:** a skill's chance of being picked goes up the lower its level is. A level 1 skill ` +
        `is roughly 99 times as likely to be picked as a level 99 skill in the same category — but a maxed, ` +
        `level 99 skill still always has a small, genuinely nonzero chance of coming up. It's never fully ` +
        `excluded, it's just rare.\n\n` +
        `**Quests needing more than one skill** (a Monthly quest, or a Quest Expansion item asking for extra ` +
        `targets) roll each pick without repeats, still favouring whichever skills are lowest among whatever ` +
        `hasn't been picked yet for that quest.\n\n` +
        `**Team quests** weight each candidate skill by whichever team member's level in it is the **lowest** ` +
        `— so the roll favours training that's useful to the team as a whole, not just whoever's furthest ` +
        `behind on average.\n\n` +
        `**This weighting is skills only.** Boss PvM, Raids and Minigame rolls are unaffected — those are ` +
        `governed by the boss safety check (previous page) and plain random choice, respectively.\n\n` +
        `**Hand-picking with a 🎯 Quest Choice Token completely bypasses this** — once you're choosing your own ` +
        `target, there's nothing left to weight; every valid option in the category is shown and selectable.`,
    },
    {
      short: "Shop: Boosts",
      title: "⚡ Step 8: The Shop — Boosts, Step By Step",
      body:
        `A **Boost** is a **temporary multiplier on the Rank XP** a finished quest pays — it does **nothing** to ` +
        `${HM_EMOJI} HM, and it does **nothing** for a quest that expires instead of finishing. It only applies ` +
        `to quests in the one category you bought it for.\n\n` +
        `**3 tiers:**\n` +
        `• T1 — 750 HM → 1.5× Rank XP for 1 week\n• T2 — 2,250 HM → 2.0× Rank XP for 2 weeks\n` +
        `• T3 — 7,500 HM → 2.5× Rank XP for 1 week\n\n` +
        `**Step by step — buying and using one:**\n` +
        `1. Open ${shopCh} and press **⚡ Boosts**.\n` +
        `2. Pick a category + tier combination from the dropdown. It's bought immediately and placed in your ` +
        `**Inventory** — buying it does **not** start the clock.\n` +
        `3. When you're ready to actually use it, press **🎒 Inventory** (also in the shop channel).\n` +
        `4. Use the **"Activate a boost…"** dropdown to pick the one you want to start. The moment you activate ` +
        `it, the timer begins counting down for real.\n` +
        `5. From then until it expires, every quest you **finish** (not one that times out) in that category ` +
        `pays Rank XP multiplied by the boost's number — e.g. a normal 250 Rank XP Weekly quest under a 2.0× ` +
        `boost pays 500 instead.\n\n` +
        `**Buy ahead, activate when it matters.** There's no reason not to buy a boost the moment you have the ` +
        `HM for it, since it sits safely in your inventory doing nothing until you switch it on — line it up ` +
        `with a week you know you'll be grinding.\n\n` +
        `If you somehow have two active boosts for the same category at once, only the **stronger** one applies ` +
        `— they don't add together.`,
    },
    {
      short: "Shop: Consumables",
      title: "🎫 Step 9: The Shop — Consumables, Step By Step",
      body:
        `Consumables are **one-time use** — buying one just adds it to your **Inventory**, and it's spent the ` +
        `moment you actually use it. Buying it alone does nothing by itself.\n\n` +
        `**🎫 Quest Skip Token — 4 HM, or free once a day.** Instantly cancels one active **solo** quest. No ` +
        `reward, no penalty — it disappears and that slot is immediately free for a new quest. Doesn't work on ` +
        `team quests.\n\n` +
        `**Daily free grant.** Every midnight (America/Chicago time, the same reset clock as every other daily ` +
        `limit in this system), every registered member who does **not already own at least one** Quest Skip ` +
        `Token is automatically given exactly one, for free, with no action needed from you. Already own one ` +
        `(bought or from a previous day's grant)? You're simply skipped that night — tokens never pile up ` +
        `endlessly from the daily grant alone, though you can still buy more with HM on top of one you're ` +
        `holding.\n\n` +
        `Step by step (buying one manually, if you don't want to wait for the daily grant):\n` +
        `1. Buy it from **🎫 Consumables** in ${shopCh}.\n` +
        `2. Easiest: press **🎒 Inventory**, then **⏭️ Use Quest Skip Token** — that button only shows up when ` +
        `you own one, and takes you straight to the quest list below. You can also get there manually by going ` +
        `to the quest board and pressing **✅ Check Quests & Collect**.\n` +
        `3. A red **⏭️ Use Skip Token: [type]** button appears under the results for each active solo quest, as ` +
        `long as you own at least one token.\n` +
        `4. Press it to cancel that specific quest. If the cancel attempt itself somehow fails (the quest ` +
        `already finished or expired a moment earlier), your token is **automatically refunded** — you never ` +
        `lose one for nothing.\n\n` +
        `**🎯 Quest Choice Token — 50 HM.** Lets you hand-pick the exact skill or boss for your NEXT solo quest ` +
        `instead of letting the bot roll one at random.\n` +
        `Step by step:\n` +
        `1. Buy it from **🎫 Consumables**.\n` +
        `2. Easiest: press **🎒 Inventory**, then **🎯 Use Quest Choice Token** — that button only shows up when ` +
        `you own one, and jumps straight to starting a quest. You can also start one manually as normal (Start ` +
        `a Solo Quest → pick length → pick category).\n` +
        `3. Because you own a token, you'll be shown a choice: **🎯 Hand-pick (uses token)** or ` +
        `**🎲 Random (keep token)**.\n` +
        `4. Hand-pick opens a dropdown of every valid skill/boss for that category and length — select exactly ` +
        `as many as the quest needs (usually 1, sometimes 2 for a Monthly skill quest) and confirm.\n` +
        `5. Pressing Random instead keeps the token untouched for later — it's only spent if you actually use ` +
        `it to pick.\n` +
        `6. If the quest fails to create for any reason after you've spent the token (you already had one of ` +
        `that type, you'd already used that slot this period, a hiscores read failed, etc.), the token is ` +
        `**automatically refunded** and the error message confirms it.\n\n` +
        `**Pool quests work too — creator only.** Whoever creates a pool quest and picks its category can ` +
        `spend a Quest Choice Token on the team's shared target the same way, right after picking the ` +
        `category and before the team is finalized (Page 5). Teammates and anyone who later joins from the ` +
        `Looking For Group board never get this choice — only the creator — and for an open listing the pick ` +
        `is locked in and shown on the board (Page 6) before anyone joins. The refund rule is identical: if ` +
        `the team or listing fails to come together for any reason after the token is spent, it's ` +
        `automatically refunded to the creator.\n\n` +
        `Both tokens stack — you can own several of either at once.`,
    },
    {
      short: "Your Inventory",
      title: "🎒 Step 10: Your Inventory, Step By Step",
      body:
        `Press **🎒 Inventory** (in ${shopCh}) any time to see everything you currently hold, split into five ` +
        `sections:\n` +
        `• **Perks** — your current tier in every category you own one in.\n` +
        `• **Items** — your current tier (and slot) in every category you own one in.\n` +
        `• **Boosts owned** — boosts you've bought but not yet activated, sitting ready to go.\n` +
        `• **Consumables** — how many Skip Tokens and Choice Tokens you currently have.\n` +
        `• **Active boosts** — any boost currently running, and exactly when it expires.\n\n` +
        `Below those, buttons only appear when they're actually useful to you:\n` +
        `• If you own at least one un-activated boost, a dropdown labelled **"Activate a boost…"** lets you ` +
        `start its timer (see Page 9 for exactly what that does).\n` +
        `• If you own a Quest Skip Token, **⏭️ Use Quest Skip Token** jumps straight to cancelling an active ` +
        `solo quest (Page 9).\n` +
        `• If you own a Quest Choice Token, **🎯 Use Quest Choice Token** jumps straight to starting a quest so ` +
        `you can hand-pick its target (Page 9).\n` +
        `• If you currently have an open Looking For Group listing posted, **🗑️ Cancel My Open Listing** cancels ` +
        `it (Page 6) — this button only shows up for the member who actually has one open.\n\n` +
        `Your balance (${HM_EMOJI} HM) is shown at the top of this same screen. You can also check it any time ` +
        `with \`/hm balance\` without opening Inventory at all.`,
    },
    {
      short: "Clan Pool",
      title: "🏯 Step 13b: The Clan Pool — One Shared Monthly Quest",
      body:
        `The **Clan Pool** is separate from everything else in this guide so far — instead of one person or one ` +
        `small team, it's **one single quest the entire clan works toward together**, visible on the quest ` +
        `board at all times. There is always **exactly one** active, and the moment it's completed, a brand ` +
        `new one starts immediately — there's never a gap with none running.\n\n` +
        `**How your progress counts.** Every registered member's current total is snapshotted the moment a ` +
        `Clan Pool quest begins. From then on, the quest's progress is the **sum, across every tracked member, ` +
        `of how much their own total has grown since that snapshot** — you don't need to do anything to be ` +
        `counted, it's calculated from your hiscores automatically in the background. Register mid-quest and ` +
        `you're added in lazily at your current total the next time it checks, so only what you do from that ` +
        `point on counts toward it.\n\n` +
        `**The 4 possible quest types** — one is active at a time, chosen at random when a new one starts:\n` +
        `• 📈 **Total Skilling XP** — combined OSRS XP gained by the whole clan, any skill, added together.\n` +
        `• ☠️ **Total Boss PvM KC** — combined kills on the same Boss PvM pool used for Boss quests (Page 4), ` +
        `added together clan-wide.\n` +
        `• 🎮 **Total Minigame Completions** — combined completions across the same minigame pool as Minigame ` +
        `quests (Page 4), added together clan-wide.\n` +
        `• 📜 **Total HM Quests Completed** — combined count of finished Honour Marks quests, solo and team ` +
        `alike, by anyone in the clan.\n\n` +
        `**Targets scale up as the clan grows**, so it stays about as grindy-but-achievable at 50 members as it ` +
        `was at 20. Every quest's target is locked in fresh when it starts, based on how many members are ` +
        `registered right then — it never shifts again mid-quest even if people join or leave:\n` +
        `• Below 30 registered members — 1,000,000 total XP • 500 total Boss KC • 300 total minigame ` +
        `completions • 30 total HM quests completed.\n` +
        `• Every **10 more members** past that (30, 40, 50, ...), each target rises again: ` +
        `+250,000 XP • +25 Boss KC • +25 minigame completions • +5 HM quests completed, per step.\n` +
        `• Example: with 35 registered members (the first step, just past the 30 threshold), the targets are ` +
        `already 1,250,000 XP, 525 Boss KC, 325 minigame completions, and 35 HM quest completions; hitting 40 ` +
        `bumps it up another step on top of that.\n\n` +
        `**What happens when it's completed.** The moment the target is hit:\n` +
        `1. A coin flip picks ONE of 2 possible clan-wide boosts (below) to go live.\n` +
        `2. That boost starts running immediately and lasts **exactly 1 week** — the maximum length any Clan ` +
        `Pool boost can run.\n` +
        `3. If a different boost was already active, it's **replaced**, not stacked — only one Clan Pool boost ` +
        `runs at a time, clan-wide.\n` +
        `4. A brand new Clan Pool quest of a randomly chosen type begins right away.\n\n` +
        `**The 2 possible boosts** (same 5% either way, only the kind differs):\n` +
        `• **+5% HM clan-wide for completing quests** — every member's HM payout from finishing any quest is ` +
        `5% higher for the week it's active.\n` +
        `• **+5% Clan Chat Rank XP clan-wide** — every member's Rank XP payout from finishing any quest is 5% ` +
        `higher for the week it's active.\n` +
        `Both stack normally with Prestige (Page 8c), Perks, Items, and personal Boosts — they're all separate ` +
        `multipliers that apply together, nothing here caps out or replaces your own bonuses.\n\n` +
        `**Where to see it.** The quest board always shows the current Clan Pool quest (type, target, and ` +
        `combined progress so far) and, if one is running, the active boost with exactly how much time is left ` +
        `on it — you never need to ask, it's always visible to everyone.`,
    },
    {
      short: "Rank & XP",
      title: "🏅 How Any Of This Affects Your Clan Rank",
      body:
        `This system touches your **clan rank** in exactly one way: **Rank XP**, awarded for FINISHING a quest ` +
        `(never for a partial/expired one). It is completely separate from ${HM_EMOJI} Honour Marks, which only ` +
        `buys things in the Shop and has zero effect on rank.\n\n` +
        `**How your total rank XP is calculated:** \`rank XP = tenure XP + bonus XP\`\n` +
        `• **Tenure XP** — earned automatically just by being a member over time. Keeps accumulating whether or ` +
        `not you ever touch a quest.\n` +
        `• **Bonus XP** — everything this bot pays out: every quest completion (and any boosted amount from an ` +
        `active Boost).\n` +
        `These two numbers are simply added together — nothing here multiplies, replaces, or interferes with ` +
        `your tenure XP, and tenure XP doesn't change how quest Rank XP is earned either.\n\n` +
        `**Exactly how much Rank XP each quest pays**, before any Boost multiplier:\n` +
        `• Solo Daily — 100 • Solo Weekly — 250 • Solo Monthly — 750\n` +
        `• Team Duo — 750 (per member) • Team Trio — 1,200 (per member) • Team Quad — 2,000 (per member)\n\n` +
        `A Boost only ever multiplies the quest's own Rank XP number above — it never touches tenure XP, and ` +
        `it's capped at whichever single boost is strongest if you somehow have more than one active for the ` +
        `same category (Page 12).\n\n` +
        `**The full rank ladder**, in order — the same one Heimdall shows on the member list:\n${rankLadder}`,
    },
    {
      short: "Commands",
      title: "🗒️ Step 11: Commands & Where To Look Things Up",
      body:
        `**\`/register <rsn>\`** — links your RuneScape name to your Discord account. Required before you can do ` +
        `anything else. Staff can register someone else on their behalf with the optional \`member\` option. Don't ` +
        `like slash commands? Press **📝 Register RuneScape Name** in ${claimCh} instead — same thing, as a popup.\n\n` +
        `**\`/hm balance [member]\`** — shows your own ${HM_EMOJI} HM balance, or someone else's if you give the ` +
        `optional \`member\` option.\n\n` +
        `**\`/hm give\` and \`/hm take\`** — staff-only, used to manually adjust a member's HM balance with a ` +
        `logged reason. If your balance looks wrong, ask a staff member to check the log rather than trying ` +
        `these yourself — they won't work for a regular member anyway.\n\n` +
        `**\`/hm refresh\`** — forces every Honour Marks panel (quest board, LFG board, shop, database, this ` +
        `guide) to redraw immediately instead of waiting for the next automatic refresh. Handy if something ` +
        `looks out of date.\n\n` +
        `**${dbCh}** — a read-only, live-updating leaderboard ranked by total HM earned (most at the top), ` +
        `showing every registered member's HM and quest completion counts at a glance. It updates ` +
        `automatically as people complete quests; you don't need to do anything special to appear on it ` +
        `beyond registering and finishing at least one quest.\n\n` +
        `**Every Honour Marks channel is read-only for humans** — you can't post, start a thread, or react in ` +
        `${questsCh}, ${shopCh}, ${dbCh}, or this guide channel. Every single action in this whole system ` +
        `happens through a button or dropdown on a panel, never by typing in the channel.`,
    },
    {
      short: "FAQ",
      title: "❓ Step 12: Troubleshooting & Frequently Asked Questions",
      body:
        `**"\`/register\` says it can't find my hiscores."** Your profile is probably set to private on the OSRS ` +
        `hiscores, or your RSN is spelled slightly wrong (extra space, wrong character, etc). Double-check both ` +
        `and try again.\n\n` +
        `**"I started a quest but my existing boss KC / skill XP didn't count."** That's intentional — only ` +
        `progress made AFTER you start the quest counts. The bot snapshots your hiscores the instant you ` +
        `confirm a quest as your "baseline"; anything before that moment doesn't count toward it.\n\n` +
        `**"Can I change a quest's category or length after starting it?"** No — cancel it (with a Skip Token, ` +
        `for a solo quest) and start a fresh one instead. A pool quest can't be cancelled by anyone once started.\n\n` +
        `**"Why do I need to press Check Quests & Collect — can't it just pay me automatically?"** The bot ` +
        `deliberately doesn't watch your hiscores continuously, it only reads them when you ask, to keep ` +
        `hiscores lookups reasonable. There's no downside to pressing it often — do it whenever you remember.\n\n` +
        `**"My quest expired and I only got partial HM — where's the rest?"** By design. An expired (not ` +
        `finished) quest pays HM proportional to how close you got, and zero Rank XP, as a consolation rather ` +
        `than the full reward — only finishing the actual target in time pays everything.\n\n` +
        `**"Can I post two open Looking For Group listings at once, or join two?"** No — you can only be the ` +
        `poster of one open listing, or a joined member of one, at any given time. Cancel or complete one ` +
        `before starting or joining another.\n\n` +
        `**"I joined an open team listing but nothing happened."** Nothing happens until the LAST slot fills — ` +
        `you'll see how many more people are needed. The moment the final slot fills, it converts into a real ` +
        `quest automatically for everyone in it.\n\n` +
        `**"Does a Boost affect my HM, or a quest that times out?"** No to both — a Boost ONLY multiplies Rank ` +
        `XP, and ONLY for a quest you actually finish. Zero effect on Honour Marks or on an expired quest.\n\n` +
        `**"I bought a Quest Choice Token / Skip Token but it got used for nothing."** It shouldn't — both are ` +
        `automatically refunded if the action you tried to use them for fails. If you believe one was lost ` +
        `anyway, bring it to a staff member with the details so they can check the log.\n\n` +
        `**"Where do I see everyone else's progress?"** The quest board lists every currently active solo and ` +
        `pool quest clan-wide, and ${dbCh} shows a running leaderboard, ranked by total HM earned, of ` +
        `completions and balances for every registered member.\n\n` +
        `Still stuck on something this guide didn't cover? Ask in the server — if it comes up more than once, ` +
        `it probably belongs on this page.`,
    },
  ];

  return sections;
}

/** The dropdown itself: one option per guide category, in order. `selectedIndex`
 *  (if any) is marked as the pre-selected option so re-opening the same page
 *  (e.g. after navigating elsewhere and back) shows what's actually on screen. */
function guideSelectRow(sections, selectedIndex, customId) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder("Jump to a category…")
    .addOptions(
      sections.map((s, i) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(`${i + 1}. ${s.short}`.slice(0, 100))
          .setValue(String(i))
          .setDefault(i === selectedIndex)
      )
    );
  return new ActionRowBuilder().addComponents(menu);
}

/**
 * Builds one guide category as an actual page: its embed plus the dropdown
 * to jump anywhere else. `customId` decides what clicking the dropdown does
 * downstream (see GUIDE_MENU_SELECT_ID vs GUIDE_PAGE_SELECT_ID above) — this
 * function itself has no opinion on that, it just wires whichever id it's
 * given onto the menu.
 */
function renderGuidePage(setup, index, customId = GUIDE_PAGE_SELECT_ID) {
  const sections = buildGuideSections(setup);
  const i = Math.max(0, Math.min(index, sections.length - 1));
  const s = sections[i];
  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle(s.title)
    .setDescription(s.body.slice(0, DESC_BUDGET))
    .setFooter({ text: `Odinheim • Honour Marks — Page ${i + 1}/${sections.length}: ${s.short}` });
  return { embed, components: [guideSelectRow(sections, i, customId)] };
}

/**
 * The guide panel posted to the permanent guide channel. Used to be one
 * separate message per category (see the comment above GUIDE_MENU_SELECT_ID)
 * — now it's a single message showing the first category with a dropdown to
 * jump to any other one. That dropdown uses GUIDE_MENU_SELECT_ID rather than
 * GUIDE_PAGE_SELECT_ID because this message is shared by the whole server:
 * picking an option here must reply to the clicking member ephemerally
 * instead of editing this one shared message in place (which would yank the
 * page out from under everyone else currently reading it).
 */
function renderGuide(setup = {}) {
  return [renderGuidePage(setup, 0, GUIDE_MENU_SELECT_ID)];
}


function emptyPage(title, description) {
  return {
    embed: new EmbedBuilder().setColor(COLOR.main).setTitle(title).setDescription(description),
    components: [],
  };
}

// ── The ledger ───────────────────────────────────────────────────────────────
async function getPanelLedger(guildId, panelKey) {
  const supabase = getSupabase();
  if (!supabase) return [];
  const { data } = await supabase
    .from("hm_panels")
    .select("*")
    .eq("guild_id", guildId)
    .eq("panel_key", panelKey)
    .order("page_index", { ascending: true });
  return data || [];
}

/**
 * Reconciles a rendered panel against what's actually in the channel.
 * Returns { edited, posted, deleted } for logging.
 */
async function syncPanel(guildId, channel, panelKey, pages) {
  const supabase = getSupabase();
  if (!supabase || !channel) return { edited: 0, posted: 0, deleted: 0 };

  if (["database", "quest_board"].includes(panelKey) && pages[0]?.paged) {
    const key = `${guildId}:${panelKey}`;
    const index = Math.min(boardPages.get(key) || 0, pages.length - 1);
    boardPages.set(key, index);
    const page = pages[index];
    // Quest actions and pool join controls remain accessible on every page.
    const actions = panelKey === "quest_board" ? pages[0].components : [];
    pages = [{ ...page, components: [...actions, navigation(panelKey, index, pages.length)] }];
  }

  const ledger = await getPanelLedger(guildId, panelKey);
  const byIndex = new Map(ledger.map((r) => [r.page_index, r]));

  let edited = 0;
  let posted = 0;
  let deleted = 0;

  for (let i = 0; i < pages.length; i++) {
    const { embed, components } = pages[i];
    const row = byIndex.get(i);

    if (row) {
      const msg = await channel.messages.fetch(row.message_id).catch(() => null);
      if (msg) {
        // touch:false avoids bumping the message to the bottom of the channel,
        // which would scatter a multi-page panel out of order.
        await msg.edit({ embeds: [embed], components }).catch(() => {});
        edited += 1;
        continue;
      }
      // Not found in this channel. Either someone deleted it, OR this panel
      // was just reassigned to a different channel (e.g. splitting the guide
      // or shop out of the quests channel) — in which case the old copy is
      // still sitting, untouched, in whatever channel the ledger remembers.
      // Clean that one up so a channel reorganization doesn't leave stale
      // duplicate panels behind.
      if (row.channel_id && row.channel_id !== channel.id) {
        const oldChannel = await channel.client.channels.fetch(row.channel_id).catch(() => null);
        const oldMsg = oldChannel?.isTextBased?.() ? await oldChannel.messages.fetch(row.message_id).catch(() => null) : null;
        if (oldMsg) await oldMsg.delete().catch(() => {});
      }
      // Repost at the same index, in the (possibly new) channel.
      const reposted = await channel.send({ embeds: [embed], components }).catch(() => null);
      if (reposted) {
        await supabase.from("hm_panels").update({
          message_id: reposted.id,
          channel_id: channel.id,
          updated_at: new Date().toISOString(),
        }).eq("guild_id", guildId).eq("panel_key", panelKey).eq("page_index", i);
        posted += 1;
      }
      continue;
    }

    const sent = await channel.send({ embeds: [embed], components }).catch(() => null);
    if (sent) {
      await supabase.from("hm_panels").upsert(
        {
          guild_id: guildId,
          channel_id: channel.id,
          panel_key: panelKey,
          page_index: i,
          message_id: sent.id,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "guild_id,panel_key,page_index" }
      );
      posted += 1;
    }
  }

  // Surplus pages: the panel shrank. Delete them and clear the ledger rows.
  for (const row of ledger) {
    if (row.page_index < pages.length) continue;
    const msg = await channel.messages.fetch(row.message_id).catch(() => null);
    if (msg) await msg.delete().catch(() => {});
    await supabase.from("hm_panels").delete()
      .eq("guild_id", guildId).eq("panel_key", panelKey).eq("page_index", row.page_index);
    deleted += 1;
  }

  return { edited, posted, deleted };
}

module.exports = {
  COLOR, HM_EMOJI, DESC_BUDGET,
  chunkLines, buildPanelComponents, moveBoardPage, paginateBlocks, navigation,
  renderClaimPanel, renderGuide, renderGuidePage, buildGuideSections,
  GUIDE_MENU_SELECT_ID, GUIDE_PAGE_SELECT_ID,
  renderDatabase, renderQuestBoard, renderShop, renderOpenTeams, renderClanPool, emptyPage,
  getPanelLedger, syncPanel,
  getRankForXp, formatRankProgress,
  getConfigValue, setConfigValue,
};
