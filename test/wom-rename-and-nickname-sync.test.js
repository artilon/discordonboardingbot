// Coverage for automatic in-game-name tracking (Wise Old Man confirmed
// renames) and the Discord server-nickname enforcement that goes with it.
//
// Requirements pinned down here:
//   1. WOM `playerId` is stable across an in-game rename, so the mirror diff
//      reports `{ from, to }` and the rename is CONFIRMED — no Honour Marks
//      link and no manual hunting required.
//   2. A confirmed rename carries the existing clan_members row over to the new
//      name: tenure XP, bonus XP and awards are preserved and the old name is
//      never marked as "left".
//   3. If the new name already belongs to a different clan row, nothing is
//      merged — the name is deferred for staff review instead.
//   4. Queued Honour Marks rank XP follows the member (old rsn -> new rsn) and
//      hm_members.rsn is kept current so HM displays don't go stale.
//   5. Every active clan member's server nickname is forced to match their
//      in-game name — no exemptions, including staff/leaders.
//   6. Anything the bot cannot fix (no Discord match, ambiguity, role
//      hierarchy, server owner, >32 chars, rate limit) is reported to Staff
//      Alerts with a ping to the configured owner, and is not retried in a
//      tight loop.
const assert = require("assert");
const path = require("path");

const bot = require(path.join(__dirname, "..", "onboarding.js"));

let passed = 0;
function check(label, cond) {
  assert.ok(cond, label);
  passed++;
}

// ---- minimal in-memory Supabase ------------------------------------------
function makeFakeSupabase(seed = {}) {
  const rows = {
    clan_members: (seed.clan_members || []).map((r) => ({ ...r })),
    wom_group_members: (seed.wom_group_members || []).map((r) => ({ ...r })),
    wom_sync_state: (seed.wom_sync_state || []).map((r) => ({ ...r })),
    wom_player_name_history: (seed.wom_player_name_history || []).map((r) => ({ ...r })),
    hm_members: (seed.hm_members || []).map((r) => ({ ...r })),
    pending_rank_xp: (seed.pending_rank_xp || []).map((r) => ({ ...r })),
  };
  const calls = [];
  const failures = seed.failures || {};
  let nextId = 1;

  function query(table) {
    const state = { table, op: null, payload: null, options: null, filters: [], inFilters: [], isFilters: [] };
    const api = {};
    const matches = (row) =>
      state.filters.every(([col, val]) => String(row[col]) === String(val)) &&
      state.inFilters.every(([col, vals]) => vals.map(String).includes(String(row[col]))) &&
      state.isFilters.every(([col, val]) => (val === null ? row[col] == null : String(row[col]) === String(val)));

    const finish = () => {
      const fail = failures[`${table}:${state.op}`];
      if (fail) return { data: null, error: { message: fail } };
      if (state.op === "insert") {
        const row = { id: `new-${nextId++}`, ...state.payload };
        rows[table].push(row);
        return { data: [row], error: null };
      }
      if (state.op === "update") {
        const touched = rows[table].filter(matches);
        touched.forEach((row) => Object.assign(row, state.payload));
        return { data: touched, error: null };
      }
      if (state.op === "delete") {
        rows[table] = rows[table].filter((row) => !matches(row));
        return { data: null, error: null };
      }
      if (state.op === "upsert" && table === "wom_sync_state" && seed.rejectSyncStateColumns) {
        const payload = Array.isArray(state.payload) ? state.payload : [state.payload];
        const newColumns = ["last_renamed_count", "last_nickname_sync_at", "last_nickname_changes", "last_nickname_anomalies"];
        if (payload.some((p) => newColumns.some((col) => col in p))) {
          return { data: null, error: { message: "column \"last_renamed_count\" does not exist" } };
        }
      }
      if (state.op === "upsert") {
        const conflict =
          state.options?.onConflict === "group_id,player_id"
            ? ["group_id", "player_id"]
            : state.options?.onConflict === "group_id,player_id,rsn"
              ? ["group_id", "player_id", "rsn"]
              : ["id"];
        const payload = Array.isArray(state.payload) ? state.payload : [state.payload];
        for (const incoming of payload) {
          const existing = rows[table].find((row) => conflict.every((col) => String(row[col]) === String(incoming[col])));
          if (existing) Object.assign(existing, incoming);
          else rows[table].push({ ...incoming });
        }
        return { data: null, error: null };
      }
      return { data: rows[table].filter(matches).map((row) => ({ ...row })), error: null };
    };

    api.select = () => {
      state.op = "select";
      return api;
    };
    api.insert = (payload) => {
      state.op = "insert";
      state.payload = payload;
      return api;
    };
    api.update = (payload) => {
      state.op = "update";
      state.payload = payload;
      return api;
    };
    api.upsert = (payload, options) => {
      state.op = "upsert";
      state.payload = payload;
      state.options = options || null;
      return api;
    };
    api.delete = () => {
      state.op = "delete";
      return api;
    };
    api.eq = (col, val) => {
      state.filters.push([col, val]);
      return api;
    };
    api.is = (col, val) => {
      state.isFilters.push([col, val]);
      return api;
    };
    api.in = (col, vals) => {
      state.inFilters.push([col, vals]);
      return api;
    };
    for (const passthrough of ["order", "limit", "ilike"]) api[passthrough] = () => api;
    api.maybeSingle = () => api;
    api.then = (resolve, reject) =>
      Promise.resolve()
        .then(() => {
          calls.push({ table, op: state.op, payload: state.payload });
          return finish();
        })
        .then(resolve, reject);
    return api;
  }

  return {
    from(table) {
      if (!rows[table]) rows[table] = [];
      return query(table);
    },
    rows,
    calls,
  };
}

function makeWomPayload(members) {
  return {
    id: 27433,
    name: "Heimdall",
    memberCount: members.length,
    memberships: members.map((m) => ({
      playerId: m.playerId,
      role: "member",
      clientSyncJoinedAt: m.clientSyncJoinedAt ?? null,
      createdAt: m.createdAt || "2026-10-20T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      player: { id: m.playerId, username: String(m.displayName).toLowerCase(), displayName: m.displayName },
    })),
  };
}

// ---- fake Discord --------------------------------------------------------
function makeFakeGuildMember(id, nickname, opts = {}) {
  const gm = {
    id,
    nickname,
    user: { username: opts.username || nickname || `user${id}`, bot: false },
    setNicknameCalls: [],
    setNicknameError: opts.setNicknameError || null,
    async setNickname(name, reason) {
      if (gm.setNicknameError) throw gm.setNicknameError;
      gm.setNicknameCalls.push({ name, reason });
      gm.nickname = name;
    },
  };
  return gm;
}

function makeFakeGuild(members, opts = {}) {
  const cache = new Map(members.map((m) => [m.id, m]));
  return {
    id: opts.id || "guild-1",
    ownerId: opts.ownerId || "owner-id",
    memberCount: members.length,
    members: {
      cache,
      fetch: async () => cache,
    },
  };
}

function attachGuild(guild) {
  bot.client.guilds.cache.set(guild.id, guild);
}

function detachGuilds() {
  bot.client.guilds.cache.clear();
}

(async () => {
  // Nickname edits normally pause briefly between members (Discord's nickname
  // rate limit); the tests don't need that wait.
  bot.config.nicknameSyncSpacingMs = 0;

  // =========================================================================
  // 1. A stable playerId under a new displayName is a confirmed rename, and
  //    the member's existing row (with all their XP) follows them.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const db = makeFakeSupabase({
      clan_members: [
        { id: "a", rsn: "OldName", user_id: null, active: true, joined_date: "2026-10-12", xp: 1200, bonus_xp: 500 },
      ],
      wom_group_members: [
        { group_id: 27433, player_id: 777, rsn: "OldName", first_seen_at: "2026-10-12T00:00:00.000Z" },
      ],
      hm_members: [{ user_id: "discord-777", rsn: "OldName" }],
      pending_rank_xp: [{ id: 1, rsn: "OldName", user_id: "discord-777", amount: 250, consumed_at: null }],
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([{ playerId: 777, displayName: "NewName", clientSyncJoinedAt: "2026-10-12T00:00:00.000Z" }]);

    const result = await bot.syncWomRoster(db, { force: true });
    check("rename sync is ok", result.ok === true);
    check("WOM confirms the rename", (result.womRenames || []).some((r) => r.from === "OldName" && r.to === "NewName"));

    const row = db.rows.clan_members.find((m) => m.id === "a");
    check("the same clan row is carried over", row?.rsn === "NewName");
    check("tenure XP survives the rename", row?.xp === 1200);
    check("bonus XP survives the rename", row?.bonus_xp === 500);
    check("the old name is not marked as left", row?.active === true);
    check("no duplicate row was created", db.rows.clan_members.length === 1);
    check("the rename is reported", (result.renamed || []).some((r) => /OldName/.test(r) && /NewName/.test(r)));

    const queued = db.rows.pending_rank_xp[0];
    check("queued Honour Marks XP follows the new name", queued.rsn === "NewName");

    const hm = db.rows.hm_members[0];
    check("hm_members.rsn is kept current", hm.rsn === "NewName");

    const history = db.rows.wom_player_name_history.map((h) => h.rsn).sort();
    check("every seen name is recorded in the name history", history.join(",") === "NewName,OldName");
    check(
      "name history is keyed by the stable WOM player id",
      db.rows.wom_player_name_history.every((h) => h.player_id === 777)
    );

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 2. A rename that would collide with a DIFFERENT member's row is never
  //    merged automatically.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const db = makeFakeSupabase({
      clan_members: [
        { id: "a", rsn: "OldName", user_id: null, active: true, joined_date: "2026-10-12", xp: 1200 },
        { id: "b", rsn: "TakenName", user_id: null, active: true, joined_date: "2026-10-13", xp: 999 },
      ],
      wom_group_members: [
        { group_id: 27433, player_id: 777, rsn: "OldName", first_seen_at: "2026-10-12T00:00:00.000Z" },
        { group_id: 27433, player_id: 888, rsn: "TakenName", first_seen_at: "2026-10-13T00:00:00.000Z" },
      ],
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([
        { playerId: 777, displayName: "TakenName", clientSyncJoinedAt: "2026-10-12T00:00:00.000Z" },
        { playerId: 888, displayName: "TakenName", clientSyncJoinedAt: "2026-10-13T00:00:00.000Z" },
      ]);

    const result = await bot.syncWomRoster(db, { force: true });
    check("a colliding rename is deferred instead of merged", result.departuresDeferred === true || result.ok === false);
    const a = db.rows.clan_members.find((m) => m.id === "a");
    const b = db.rows.clan_members.find((m) => m.id === "b");
    check("the colliding rename leaves both rows untouched", a.rsn === "OldName" && b.rsn === "TakenName");
    check("both members' XP is intact", a.xp === 1200 && b.xp === 999);

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 3. A rename updates the Discord nickname from the OLD name to the new one.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const gm = makeFakeGuildMember("discord-777", "OldName");
    const guild = makeFakeGuild([gm]);
    attachGuild(guild);

    const db = makeFakeSupabase({
      clan_members: [{ id: "a", rsn: "OldName", user_id: "discord-777", active: true, joined_date: "2026-10-12" }],
      wom_group_members: [{ group_id: 27433, player_id: 777, rsn: "OldName", first_seen_at: "2026-10-12T00:00:00.000Z" }],
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([{ playerId: 777, displayName: "NewName", clientSyncJoinedAt: "2026-10-12T00:00:00.000Z" }]);

    const sentAlerts = [];
    const originalChannels = bot.client.channels.fetch;
    bot.client.channels.fetch = async () => ({
      isTextBased: () => true,
      send: async (payload) => {
        sentAlerts.push(payload);
        return { id: `m-${sentAlerts.length}` };
      },
    });

    const result = await bot.syncWomRoster(db, { force: true });
    check("a routine sync posts no staff alert at all", sentAlerts.length === 0);
    bot.client.channels.fetch = originalChannels;
    check("nickname was changed", gm.nickname === "NewName");
    check("nickname change is reported in the sync result", (result.nicknameChanges || []).length === 1);
    check("nickname reason mentions the confirmed rename", /rename/i.test(gm.setNicknameCalls[0]?.reason || ""));
    check("sync state records the rename count", db.rows.wom_sync_state[0]?.last_renamed_count === 1);

    detachGuilds();
    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 4. Any active member whose nickname doesn't match gets corrected — no
  //    exemptions, including staff/leaders. Already-correct names cost no call.
  // =========================================================================
  {
    const leader = makeFakeGuildMember("discord-leader", "Totally Different Nick");
    const correct = makeFakeGuildMember("discord-ok", "AlreadyRight");
    const guild = makeFakeGuild([leader, correct]);
    attachGuild(guild);

    const db = makeFakeSupabase({
      clan_members: [
        { id: "1", rsn: "LeaderInGame", user_id: "discord-leader", active: true },
        { id: "2", rsn: "AlreadyRight", user_id: "discord-ok", active: true },
        { id: "3", rsn: "LeftTheClan", user_id: "discord-gone", active: false },
      ],
    });

    const report = await bot.syncClanMemberNicknames(db, {});
    check("the mis-matching member is renamed", leader.nickname === "LeaderInGame");
    check("an already-correct nickname is left alone", correct.setNicknameCalls.length === 0);
    check("inactive members are ignored", report.checked === 2);
    check("no anomalies for a clean pass", report.anomalies.length === 0);

    detachGuilds();
  }

  // =========================================================================
  // 5. Nicknames that resolve by old in-game name (no linked Discord account).
  // =========================================================================
  {
    const gm = makeFakeGuildMember("discord-555", "OldSchoolName");
    const guild = makeFakeGuild([gm]);
    attachGuild(guild);

    const db = makeFakeSupabase({
      clan_members: [{ id: "1", rsn: "OldSchoolName", user_id: null, active: true }],
    });
    const report = await bot.syncClanMemberNicknames(db, {
      renames: [{ playerId: 555, from: "OldSchoolName", to: "BrandNewName" }],
    });
    check("an unlinked member is found by their old nickname", gm.nickname === "BrandNewName");
    check("that rename is reported", report.changes.some((c) => c.previousRsn === "OldSchoolName"));

    detachGuilds();
  }

  // =========================================================================
  // 6. Anomalies: unresolved, ambiguous, server owner, over-long name,
  //    hierarchy rejection — all reported to Staff Alerts with a ping.
  // =========================================================================
  {
    const ownerGm = makeFakeGuildMember("owner-id", "OwnerNick");
    const longNameGm = makeFakeGuildMember("discord-long", "Whatever");
    const hierarchyGm = makeFakeGuildMember("discord-hierarchy", "Blocked", {
      setNicknameError: Object.assign(new Error("Missing Permissions"), { code: 50013 }),
    });
    const dupeA = makeFakeGuildMember("discord-dupe-a", "TwinName");
    const dupeB = makeFakeGuildMember("discord-dupe-b", "TwinName");
    const guild = makeFakeGuild([ownerGm, longNameGm, hierarchyGm, dupeA, dupeB], { ownerId: "owner-id" });
    attachGuild(guild);

    const longName = "A".repeat(40);
    const db = makeFakeSupabase({
      clan_members: [
        { id: "1", rsn: "OwnerInGame", user_id: "owner-id", active: true },
        { id: "2", rsn: longName, user_id: "discord-long", active: true },
        { id: "3", rsn: "BlockedInGame", user_id: "discord-hierarchy", active: true },
        { id: "4", rsn: "GhostMember", user_id: null, active: true },
        { id: "5", rsn: "TwinName", user_id: null, active: true },
      ],
    });

    const sent = [];
    const originalChannelFetch = bot.client.channels.fetch;
    bot.client.channels.fetch = async () => ({
      isTextBased: () => true,
      send: async (payload) => {
        sent.push(payload);
        return { id: `msg-${sent.length}` };
      },
    });

    const report = await bot.syncClanMemberNicknames(db, {});
    check("an unresolved name is recorded in the report, not thrown", (report.anomalies || []).length > 0);
    check("the bot does not post a staff alert for unmatched names", sent.length === 0);
    check("nickname alerts are off by default", bot.config.nicknameSyncAlerts === false);

    // Opt-in report (NICKNAME_SYNC_ALERTS=true) still works if ever wanted.
    bot.config.nicknameSyncAlerts = true;
    const report2 = await bot.syncClanMemberNicknames(db, {});
    await bot.reportNicknameSyncToStaff(report2);
    check("the opt-in report is posted when explicitly requested", sent.length === 1);
    check(
      "the opt-in report pings the configured owner",
      String(sent[0]?.content || "").includes(bot.STAFF_ANOMALY_PING_USER_ID)
    );
    // Identical anomaly set right after -> suppressed (no spam every pass).
    await bot.reportNicknameSyncToStaff(report2);
    check("a repeated identical anomaly set is not re-posted", sent.length === 1);
    bot.config.nicknameSyncAlerts = false;

    // Cooldown: the failing member isn't retried immediately either.
    const before = hierarchyGm.setNicknameCalls.length;
    const second = await bot.syncClanMemberNicknames(db, {});
    check("a failed member is not retried inside the cooldown", hierarchyGm.setNicknameCalls.length === before);
    check("cooldown-suppressed members aren't re-reported as new anomalies", !second.anomalies.some((a) => a.rsn === "BlockedInGame"));

    bot.client.channels.fetch = originalChannelFetch;
    detachGuilds();
  }

  // =========================================================================
  // 7. Nickname changes are capped per pass (Discord rate limits) and the rest
  //    are queued rather than lost.
  // =========================================================================
  {
    const members = Array.from({ length: 6 }, (_, i) => makeFakeGuildMember(`discord-${i}`, `OldNick${i}`));
    const guild = makeFakeGuild([...members]);
    attachGuild(guild);

    const db = makeFakeSupabase({
      clan_members: Array.from({ length: 6 }, (_, i) => ({
        id: String(i),
        rsn: `InGame${i}`,
        user_id: `discord-${i}`,
        active: true,
      })),
    });

    const report = await bot.syncClanMemberNicknames(db, {});
    check(`at most ${bot.NICKNAME_SYNC_MAX_PER_PASS} nicknames change in one pass`, report.changes.length === bot.NICKNAME_SYNC_MAX_PER_PASS);
    check("the remainder are queued for later passes", report.pending === 6 - bot.NICKNAME_SYNC_MAX_PER_PASS);

    detachGuilds();
  }

  // =========================================================================
  // 7b. Only the clan's server is touched, even when the bot is in others.
  // =========================================================================
  {
    detachGuilds();
    const clanMember = makeFakeGuildMember("discord-clan", "WrongNick");
    const otherMember = makeFakeGuildMember("discord-other", "WrongNick");
    const clanGuild = makeFakeGuild([clanMember], { id: "guild-clan" });
    const otherGuild = makeFakeGuild([otherMember], { id: "guild-other" });
    attachGuild(clanGuild);
    attachGuild(otherGuild);
    // The Staff Alert channel identifies which server is the clan's.
    bot.client.channels.cache.set(bot.STAFF_ALERT_CHANNEL_ID, {
      id: bot.STAFF_ALERT_CHANNEL_ID,
      guildId: "guild-clan",
      isTextBased: () => true,
    });

    const db = makeFakeSupabase({ clan_members: [{ id: "1", rsn: "ClanName", user_id: "discord-clan", active: true }] });
    await bot.syncClanMemberNicknames(db, {});
    check("the clan server's member is renamed", clanMember.nickname === "ClanName");
    check("members of an unrelated server are never touched", otherMember.nickname === "WrongNick");

    bot.client.channels.cache.delete(bot.STAFF_ALERT_CHANNEL_ID);
    detachGuilds();
  }

  // =========================================================================
  // 8. Rate limiting stops the pass instead of hammering Discord.
  // =========================================================================
  {
    const first = makeFakeGuildMember("discord-rate-1", "OldA");
    const second = makeFakeGuildMember("discord-rate-2", "OldB", {
      setNicknameError: Object.assign(new Error("Rate limited"), { status: 429, rawError: { retry_after: 30 } }),
    });
    const guild = makeFakeGuild([first, second]);
    attachGuild(guild);

    const db = makeFakeSupabase({
      clan_members: [
        { id: "1", rsn: "NameA", user_id: "discord-rate-1", active: true },
        { id: "2", rsn: "NameB", user_id: "discord-rate-2", active: true },
      ],
    });

    const report = await bot.syncClanMemberNicknames(db, {});
    check("the 429 marks the pass as rate limited", report.rateLimited === true);
    check("a rate limit is not treated as a member anomaly", !report.anomalies.some((a) => a.userId === "discord-rate-2"));

    // Backoff: an immediate second pass makes no Discord calls at all.
    const again = await bot.syncClanMemberNicknames(db, {});
    check("the next pass respects the rate-limit backoff", again.rateLimited === true && again.changes.length === 0);

    detachGuilds();
  }

  // =========================================================================
  // 8b. A database created before the rename/nickname columns still gets a
  //     working status row (the whole upsert isn't silently dropped).
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    detachGuilds();
    const db = makeFakeSupabase({
      rejectSyncStateColumns: true,
      clan_members: [{ id: "a", rsn: "Steady", active: true, joined_date: "2026-10-12" }],
      wom_group_members: [{ group_id: 27433, player_id: 1, rsn: "Steady", first_seen_at: "2026-10-12T00:00:00.000Z" }],
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([{ playerId: 1, displayName: "Steady", clientSyncJoinedAt: "2026-10-12T00:00:00.000Z" }]);

    const result = await bot.syncWomRoster(db, { force: true });
    check("sync still succeeds without the newer status columns", result.ok === true);
    check(
      "the status row is still written in its older shape",
      typeof db.rows.wom_sync_state[0]?.last_success_at === "string"
    );

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 9. No guilds cached (unit tests / startup) is a no-op, not a failure.
  // =========================================================================
  {
    detachGuilds();
    const db = makeFakeSupabase({ clan_members: [{ id: "1", rsn: "Anyone", active: true }] });
    const report = await bot.syncClanMemberNicknames(db, {});
    check("no guilds is a clean skip", report.ok === true && report.skipped);
  }

  console.log(`[wom-rename-and-nickname-sync] ${passed} checks passed.`);
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
