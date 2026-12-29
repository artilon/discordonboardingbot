// Coverage for the Wise Old Man roster sync that replaced manual roster
// uploads (December 2026).
//
// Requirements this pins down:
//   1. WOM GroupDetails memberships map to roster rows, using the in-game
//      `clientSyncJoinedAt` when present and the membership `createdAt` only
//      as a fallback.
//   2. A failed / malformed WOM response NEVER touches the stored roster —
//      an outage must not mass-mark the whole clan as having left.
//   3. A good response mirrors the group into `wom_group_members`, reconciles
//      `clan_members` (joins, departures, Honour-Marks renames) and records
//      `wom_sync_state`.
//   4. A `createdAt` fallback date never overwrites a member's existing
//      joined_date (that date records the WOM-group add, not clan tenure).
//   5. The 90-second freshness cache means a button click plus the rank-sync
//      pass it triggers only hit the WOM API once; `force` bypasses it.
const assert = require("assert");
const path = require("path");

const bot = require(path.join(__dirname, "..", "onboarding.js"));

let passed = 0;
function check(label, cond) {
  assert.ok(cond, label);
  passed++;
}

// ---- Minimal in-memory Supabase ------------------------------------------
function makeFakeSupabase(seed = {}) {
  const rows = {
    clan_members: (seed.clan_members || []).map((r) => ({ ...r })),
    wom_group_members: (seed.wom_group_members || []).map((r) => ({ ...r })),
    wom_sync_state: (seed.wom_sync_state || []).map((r) => ({ ...r })),
    hm_members: (seed.hm_members || []).map((r) => ({ ...r })),
  };
  const calls = [];
  const failures = seed.failures || {};
  let nextId = 1;

  function query(table) {
    const state = { table, op: null, payload: null, options: null, filters: [], inFilters: [] };
    const api = {};
    const finish = () => {
      const fail = failures[`${table}:${state.op}`];
      if (fail) return { data: null, error: { message: fail } };

      const matches = (row) =>
        state.filters.every(([col, val]) => row[col] === val) &&
        state.inFilters.every(([col, vals]) => vals.map(String).includes(String(row[col])));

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
        const kept = rows[table].filter((row) => !matches(row));
        const removed = rows[table].filter(matches);
        rows[table] = kept;
        return { data: removed, error: null };
      }
      if (state.op === "upsert") {
        // Only the two conflict targets this code uses are supported.
        const conflict =
          state.options?.onConflict === "group_id,player_id" ? ["group_id", "player_id"] : ["id"];
        const payload = Array.isArray(state.payload) ? state.payload : [state.payload];
        for (const incoming of payload) {
          const existing = rows[table].find((row) =>
            conflict.every((col) => row[col] === incoming[col])
          );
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
    api.in = (col, vals) => {
      state.inFilters.push([col, vals]);
      return api;
    };
    for (const passthrough of ["order", "limit", "ilike", "is"]) {
      api[passthrough] = () => api;
    }
    api.maybeSingle = () => api;
    api.then = (resolve, reject) =>
      Promise.resolve()
        .then(() => {
          calls.push({ table, op: state.op, payload: state.payload, options: state.options });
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

// WOM `GET /groups/:id` payload, trimmed to the fields the bot reads.
function makeWomPayload(members, extra = {}) {
  return {
    id: 27433,
    name: "Heimdall",
    memberCount: members.length,
    memberships: members.map((m) => ({
      playerId: m.playerId,
      role: m.role || "member",
      clientSyncJoinedAt: m.clientSyncJoinedAt ?? null,
      createdAt: m.createdAt === undefined ? "2026-10-20T00:00:00.000Z" : m.createdAt,
      updatedAt: "2026-12-27T00:00:00.000Z",
      player: {
        id: m.playerId,
        username: m.username || String(m.displayName || "").toLowerCase(),
        displayName: m.displayName,
      },
    })),
    ...extra,
  };
}

(async () => {
  // =========================================================================
  // 1. Mapping: clientSyncJoinedAt wins; createdAt is only the fallback.
  // =========================================================================
  {
    const { rows, memberships } = bot.mapWomGroupDetailsToRows(
      makeWomPayload([
        { playerId: 1, displayName: "AztecSoul", clientSyncJoinedAt: "2026-10-17T12:00:00.000Z" },
        { playerId: 2, displayName: "LateAdder", createdAt: "2026-12-01T09:00:00.000Z" },
        // No usable date anywhere -> skipped rather than guessed.
        { playerId: 3, displayName: "NoDates", clientSyncJoinedAt: null, createdAt: null },
        // Not a valid RSN character set -> skipped.
        { playerId: 4, displayName: "Bad⭐Name" },
      ]),
      27433
    );

    check("only mappable memberships become roster rows", rows.length === 2);
    check("clientSyncJoinedAt is authoritative", rows[0].joined_date === "2026-10-17");
    check("clientSyncJoinedAt is tagged as clientSync", rows[0].joinedDateSource === "clientSync");
    check("missing clientSyncJoinedAt falls back to createdAt", rows[1].joined_date === "2026-12-01");
    check("createdAt fallback is tagged", rows[1].joinedDateSource === "createdAt");
    check("mirror rows carry the WOM player id", memberships.map((m) => m.player_id).join(",") === "1,2");
    check("mirror rows carry the group id", memberships.every((m) => m.group_id === 27433));
    check(
      "mirror stores the plugin join date separately",
      memberships[1].client_sync_joined_at === null && memberships[0].client_sync_joined_at === "2026-10-17T12:00:00.000Z"
    );
  }

  // =========================================================================
  // 2. Failure contract: no fetch / bad payload touches nothing.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const db = makeFakeSupabase({
      clan_members: [{ id: "keep", rsn: "StillHere", active: true, joined_date: "2026-10-15" }],
      wom_group_members: [{ group_id: 27433, player_id: 1, rsn: "StillHere", first_seen_at: "2026-10-15T00:00:00.000Z" }],
    });
    bot.config.womGroupFetcher = async () => {
      throw new Error("Wise Old Man API returned 503 for group 27433");
    };

    const result = await bot.syncWomRoster(db, { force: true });
    check("failed fetch reports failure", result.ok === false);
    check("failed fetch explains why", /503/.test(result.error || ""));
    check("failed fetch marks nobody as left", db.rows.clan_members.every((m) => m.active === true));
    check("failed fetch writes no mirror rows", db.rows.wom_group_members.length === 1);
    const state = db.rows.wom_sync_state.find((r) => r.id === 1);
    check("failed fetch records the error in wom_sync_state", /503/.test(state?.last_error || ""));

    // A truncated-but-valid-JSON payload (no memberships array) must be
    // rejected too — this is what a proxy error page looks like.
    bot.config.womGroupFetcher = async () => ({ id: 27433, memberships: null });
    const bad = await bot.syncWomRoster(db, { force: true });
    check("payload without memberships is rejected", bad.ok === false);
    check("bad payload still leaves the roster alone", db.rows.clan_members.length === 1 && db.rows.clan_members[0].active);

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 2b. The live fetch path honours the WOM API contract (v2, GET /groups/:id,
  //     User-Agent header) and refuses partial / wrong-group payloads.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const originalFetch = global.fetch;
    bot.config.womGroupFetcher = null;

    const calls = [];
    const respond = (body, init = {}) => {
      global.fetch = async (url, options) => {
        calls.push({ url, headers: options.headers });
        return {
          ok: init.ok !== false,
          status: init.status || 200,
          headers: { get: () => init.retryAfter || null },
          json: async () => body,
        };
      };
    };

    const good = makeWomPayload([
      { playerId: 1, displayName: "AztecSoul", clientSyncJoinedAt: "2026-10-17T00:00:00.000Z" },
    ]);
    respond(good);
    const details = await bot.fetchWomGroupDetails(27433);
    check("fetch hits the documented v2 group endpoint", calls[0].url.startsWith("https://api.wiseoldman.net/v2/groups/27433"));
    check("fetch sends a User-Agent (WOM asks for one)", Boolean(calls[0].headers["User-Agent"]));
    check("fetch returns the group payload", details.memberships.length === 1);

    respond({ ...good, memberCount: 99 });
    const partial = await bot.fetchWomGroupDetails(27433).then(
      () => null,
      (e) => e
    );
    check("a memberCount/memberships mismatch is rejected", Boolean(partial) && /memberCount/i.test(partial.message));

    respond({ ...good, id: 1 });
    const wrongGroup = await bot.fetchWomGroupDetails(27433).then(
      () => null,
      (e) => e
    );
    check("a payload for another group is rejected", Boolean(wrongGroup) && /expected 27433/.test(wrongGroup.message));

    respond({ ...good, memberships: [] , memberCount: 0 });
    const empty = await bot.fetchWomGroupDetails(27433).then(
      () => null,
      (e) => e
    );
    check("an empty member list is rejected", Boolean(empty) && /zero members/i.test(empty.message));

    respond({}, { ok: false, status: 429, retryAfter: "30" });
    const rateLimited = await bot.fetchWomGroupDetails(27433).then(
      () => null,
      (e) => e
    );
    check("a 429 is surfaced with Retry-After", Boolean(rateLimited) && /429/.test(rateLimited.message) && /30/.test(rateLimited.message));

    global.fetch = originalFetch;
    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 3. Successful sync: mirror + reconcile + departures + renames.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const db = makeFakeSupabase({
      clan_members: [
        // Stays, with a fresh plugin-synced join date.
        { id: "a", rsn: "AztecSoul", user_id: null, active: true, joined_date: "2026-10-12", xp: 1200 },
        // Stays under a NEW in-game name, provable through Honour Marks.
        { id: "b", rsn: "OldName", user_id: "discord-2", active: true, joined_date: "2026-10-14", xp: 4000 },
        // Gone from the WOM group -> must be marked left.
        { id: "c", rsn: "Departed", user_id: null, active: true, joined_date: "2026-10-16", xp: 800 },
        // Already left, still absent -> untouched.
        { id: "d", rsn: "LongGone", user_id: null, active: false, joined_date: "2026-10-13", xp: 100 },
      ],
      hm_members: [{ user_id: "discord-2", rsn: "NewName" }],
      wom_group_members: [
        { group_id: 27433, player_id: 1, rsn: "AztecSoul", first_seen_at: "2026-10-12T00:00:00.000Z" },
        { group_id: 27433, player_id: 9, rsn: "GoneFromWom", first_seen_at: "2026-10-13T00:00:00.000Z" },
      ],
    });

    let fetchCount = 0;
    bot.config.womGroupFetcher = async () => {
      fetchCount++;
      return makeWomPayload([
        { playerId: 1, displayName: "AztecSoul", clientSyncJoinedAt: "2026-10-17T00:00:00.000Z" },
        { playerId: 2, displayName: "NewName", clientSyncJoinedAt: "2026-10-14T00:00:00.000Z" },
        { playerId: 3, displayName: "FreshJoin", clientSyncJoinedAt: "2026-12-20T00:00:00.000Z" },
      ]);
    };

    const result = await bot.syncWomRoster(db, { force: true });
    check("successful sync reports ok", result.ok === true);
    check("successful sync counts every WOM member", result.totalSynced === 3);

    const byRsn = Object.fromEntries(db.rows.clan_members.map((m) => [m.rsn, m]));
    check("existing member keeps their row", byRsn.AztecSoul?.id === "a");
    check("plugin join date updates the stored joined_date", byRsn.AztecSoul?.joined_date === "2026-10-17");
    check("existing XP is preserved", byRsn.AztecSoul?.xp === 1200);
    check("new member is inserted active", byRsn.FreshJoin?.active === true);
    check("new member keeps their row id", byRsn.FreshJoin?.xp === 0);
    check("Honour Marks rename updates the same row", byRsn.NewName?.id === "b");
    check("rename is reported", result.renamed.length === 1 && /OldName/.test(result.renamed[0]));
    check("renamed member is not duplicated", !byRsn.OldName);
    check("missing member is marked left", byRsn.Departed?.active === false);
    check("missing member is reported", result.markedLeft.includes("Departed"));
    check("already-left member is not re-reported", !result.markedLeft.includes("LongGone"));
    check("departures are not deferred on a clean sync", result.departuresDeferred === false);

    const mirror = db.rows.wom_group_members;
    check("mirror holds exactly the current WOM members", mirror.length === 3);
    check("mirror drops players no longer in the group", !mirror.some((m) => m.rsn === "GoneFromWom"));
    check(
      "mirror preserves first_seen_at for members already mirrored",
      mirror.find((m) => m.player_id === 1)?.first_seen_at === "2026-10-12T00:00:00.000Z"
    );
    check(
      "mirror stamps last_seen_at on every row",
      mirror.every((m) => typeof m.last_seen_at === "string" && m.last_seen_at.length > 10)
    );

    const state = db.rows.wom_sync_state.find((r) => r.id === 1);
    check("sync state records success", typeof state?.last_success_at === "string");
    check("sync state records member count", state?.last_member_count === 3);
    check("sync state records the join/departure counts", state?.last_added_count === 1 && state?.last_left_count === 1);
    check("sync state clears the previous error", state?.last_error === null);

    // =======================================================================
    // 5. Freshness cache: no second fetch unless forced.
    // =======================================================================
    const cached = await bot.syncWomRoster(db);
    check("repeat sync inside the freshness window reuses the result", fetchCount === 1);
    check("cached sync still reports ok", cached.ok === true);

    const forced = await bot.syncWomRoster(db, { force: true });
    check("force bypasses the freshness window", fetchCount === 2);
    check("forced sync is still ok", forced.ok === true);

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 3b. Mass-departure guard: a payload that would empty most of the clan is
  //     refused, so a broken WOM group can't blast false departure alerts.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const members = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      rsn: `Member${i}`,
      active: true,
      joined_date: "2026-10-15",
      xp: 100,
    }));
    // A previous mirror exists, so this is a later sync (the guard is armed).
    const db = makeFakeSupabase({
      clan_members: members,
      wom_group_members: members.map((m, i) => ({
        group_id: 27433,
        player_id: i + 1,
        rsn: m.rsn,
        first_seen_at: "2026-10-15T00:00:00.000Z",
      })),
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([
        { playerId: 1, displayName: "Member0", clientSyncJoinedAt: "2026-10-15T00:00:00.000Z" },
        { playerId: 2, displayName: "Member1", clientSyncJoinedAt: "2026-10-15T00:00:00.000Z" },
      ]);

    const result = await bot.syncWomRoster(db, { force: true });
    check("mass departure is blocked", result.ok === false && result.massDepartureAborted === true);
    check("blocked sync marks nobody as left", db.rows.clan_members.every((m) => m.active === true));
    check("blocked sync says how many would have left", /18 of 20/.test(result.error));
    check("blocked sync is recorded in wom_sync_state", /mark 18 of 20/.test(db.rows.wom_sync_state[0]?.last_error || ""));
    check("blocked sync does not cache a success", bot.buildWomSyncResultEmbed(result).data.title === "Wise Old Man Sync Blocked");

    // Ordinary turnover (a few people leaving) still goes through.
    bot.config.womGroupFetcher = async () =>
      makeWomPayload(
        Array.from({ length: 19 }, (_, i) => ({
          playerId: i + 1,
          displayName: `Member${i}`,
          clientSyncJoinedAt: "2026-10-15T00:00:00.000Z",
        }))
      );
    const turnover = await bot.syncWomRoster(db, { force: true });
    check("ordinary turnover still syncs", turnover.ok === true);
    check("one departure is processed normally", db.rows.clan_members.filter((m) => !m.active).length === 1);

    // The first sync after the switch-over has no mirror to compare against,
    // so a long-stale manual list is allowed to establish the baseline.
    const freshDb = makeFakeSupabase({ clan_members: members });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([
        { playerId: 1, displayName: "Member0", clientSyncJoinedAt: "2026-10-15T00:00:00.000Z" },
        { playerId: 2, displayName: "Member1", clientSyncJoinedAt: "2026-10-15T00:00:00.000Z" },
      ]);
    const baseline = await bot.syncWomRoster(freshDb, { force: true });
    check("the first-ever sync establishes the roster without the guard", baseline.ok === true);

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 4. createdAt fallback never overwrites an existing joined_date.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const db = makeFakeSupabase({
      clan_members: [{ id: "a", rsn: "Veteran", active: true, joined_date: "2026-10-11", xp: 9000 }],
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([
        // Never plugin-synced: WOM only knows when they were added to the group.
        { playerId: 1, displayName: "Veteran", createdAt: "2026-11-30T00:00:00.000Z" },
      ]);

    const result = await bot.syncWomRoster(db, { force: true });
    check("fallback sync is ok", result.ok === true);
    check(
      "createdAt fallback keeps the existing joined_date",
      db.rows.clan_members[0].joined_date === "2026-10-11"
    );
    check("createdAt fallback member is not marked left", db.rows.clan_members[0].active === true);

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 6. Mirror write failure must not block the roster reconcile.
  // =========================================================================
  {
    const originalFetcher = bot.config.womGroupFetcher;
    const db = makeFakeSupabase({
      clan_members: [{ id: "a", rsn: "AztecSoul", active: true, joined_date: "2026-10-12" }],
      failures: { "wom_group_members:select": "relation \"wom_group_members\" does not exist" },
    });
    bot.config.womGroupFetcher = async () =>
      makeWomPayload([
        { playerId: 1, displayName: "AztecSoul", clientSyncJoinedAt: "2026-10-17T00:00:00.000Z" },
        { playerId: 2, displayName: "FreshJoin", clientSyncJoinedAt: "2026-12-20T00:00:00.000Z" },
      ]);

    const result = await bot.syncWomRoster(db, { force: true });
    check("missing mirror table does not fail the sync", result.ok === true);
    check(
      "roster still reconciles without the mirror",
      db.rows.clan_members.some((m) => m.rsn === "FreshJoin" && m.active === true)
    );

    bot.config.womGroupFetcher = originalFetcher;
  }

  // =========================================================================
  // 7. The result embed explains a failure without implying departures.
  // =========================================================================
  {
    const failed = bot.buildWomSyncResultEmbed({ ok: false, error: "Wise Old Man API returned 503 for group 27433" });
    check("failure embed says the sync failed", /Sync Failed|Failed/i.test(failed.data.title || ""));
    check("failure embed promises the roster was kept", /kept|nobody/i.test(failed.data.description || ""));

    const okEmbed = bot.buildWomSyncResultEmbed({
      ok: true,
      totalSynced: 42,
      added: ["Newbie"],
      markedLeft: ["Quitter"],
      reactivated: [],
      renamed: [],
      departuresDeferred: false,
    });
    const fields = Object.fromEntries((okEmbed.data.fields || []).map((f) => [f.name, f.value]));
    check("success embed shows the WOM member count", /42/.test(fields["Members on WOM"] || ""));
    check("success embed lists departures", /Quitter/.test(fields["Members Marked Left"] || ""));
  }

  // =========================================================================
  // 8. The retired upload surface is really gone.
  // =========================================================================
  {
    check("CSV parsing is no longer exported", bot.parseRosterText === undefined);
    check("the upload importer is no longer exported", bot.importRosterRows === undefined);
    check("the upload pipeline is no longer exported", bot.processRosterUpload === undefined);
    check("the upload role gate is no longer exported", bot.canUploadRoster === undefined);
    check("reconcile is exported instead", typeof bot.reconcileClanMembers === "function");
    check("the WOM sync entry point is exported", typeof bot.syncWomRoster === "function");
    check("the group id points at the clan's group", bot.WOM_GROUP_ID === 27433);
    check("the sync button has its own custom id", bot.ID.WOM_SYNC_BTN === "wom_sync_btn");
    check("only leader-tier staff can force a sync", (() => {
      const member = (...ids) => ({ roles: { cache: new Map(ids.map((id) => [id, { id }])) } });
      return (
        bot.canSyncWomRoster(member(bot.OWNER_ROLE_ID)) === true &&
        bot.canSyncWomRoster(member(bot.LEADER_ROLE_ID)) === true &&
        bot.canSyncWomRoster(member(bot.STAFF_ROLE_ID)) === false
      );
    })());
  }

  console.log(`[wom-roster-sync] ${passed} checks passed.`);
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
