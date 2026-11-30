// Regression coverage for: "when someone updates their server nickname
// with the bot, their XP in the database doesn't follow to the new name."
//
// Root cause: clan_members rows are matched by RSN, so a rename orphaned
// the old row (tenure + bonus XP) and started the member at 0 under the
// new name. Fixed by moveClanXpOnRename(): after the nickname is set, the
// member's clan_members row is renamed in place (same row, same XP) — or,
// collisions are refused without touching either record.
const assert = require("assert");
const path = require("path");

const bot = require(path.join(__dirname, "..", "onboarding.js"));

let passed = 0;
function check(label, cond) {
  assert.ok(cond, label);
  passed++;
}

// Minimal stateful fake: select("*") returns every row; update(patch).eq
// applies the patch to rows matching the id. That's all the XP move uses.
function makeClanMembersFake(rows) {
  const state = rows.map((r) => ({ ...r }));
  return {
    state,
    from(table) {
      if (table !== "clan_members") {
        return {
          select: () => Promise.resolve({ data: [], error: null }),
          update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }),
        };
      }
      return {
        select: () => Promise.resolve({ data: state.map((r) => ({ ...r })), error: null }),
        update: (patch) => ({
          eq: (col, val) =>
            Promise.resolve().then(() => {
              for (const r of state) {
                if (String(r[col]) === String(val)) Object.assign(r, patch);
              }
              return { data: null, error: null };
            }),
        }),
      };
    },
  };
}

(async () => {
  // 1. Rename in place: no row under the new name yet.
  {
    const fake = makeClanMembersFake([
      { id: 1, rsn: "Old Name", user_id: "u1", joined_date: "2025-01-01", bonus_xp: 5000, weeks_awarded: 3, months_awarded: 1, years_awarded: 0, active: true },
    ]);
    bot.config.supabase = fake;
    await bot.moveClanXpOnRename("u1", "New Name", "Old Name");
    const row = fake.state[0];
    check("rename in place: rsn updated", row.rsn === "New Name");
    check("rename in place: bonus XP kept", row.bonus_xp === 5000);
    check("rename in place: still active", row.active === true);
    check("rename in place: no extra rows", fake.state.length === 1);
  }

  // Existing destination rows must never trigger a non-atomic merge.
  {
    const fake = makeClanMembersFake([
      { id: 1, rsn: "Old Name", user_id: "u1", bonus_xp: 5000 },
      { id: 2, rsn: "New Name", user_id: null, bonus_xp: 200 },
    ]);
    bot.config.supabase = fake;
    await assert.rejects(bot.moveClanXpOnRename("u1", "New Name", "Old Name"), /staff review/);
    check("collision leaves XP untouched", fake.state[0].bonus_xp === 5000 && fake.state[1].bonus_xp === 200);
  }

  // 3. Fallback by previous nickname for an unlinked row.
  {
    const fake = makeClanMembersFake([
      { id: 1, rsn: "Old Name", user_id: null, joined_date: "2025-01-01", bonus_xp: 700, weeks_awarded: 0, months_awarded: 0, years_awarded: 0, active: true },
    ]);
    bot.config.supabase = fake;
    await bot.moveClanXpOnRename("u9", "New Name", "Old Name");
    check("fallback: unlinked row renamed and linked", fake.state[0].user_id === "u9" && fake.state[0].rsn === "New Name" && fake.state[0].bonus_xp === 700);
  }

  // 4. Clash with a different user's row: leave both alone.
  {
    const fake = makeClanMembersFake([
      { id: 1, rsn: "Old Name", user_id: "u1", joined_date: "2025-01-01", bonus_xp: 5000, weeks_awarded: 0, months_awarded: 0, years_awarded: 0, active: true },
      { id: 2, rsn: "New Name", user_id: "someone-else", joined_date: "2026-11-01", bonus_xp: 900, weeks_awarded: 0, months_awarded: 0, years_awarded: 0, active: true },
    ]);
    bot.config.supabase = fake;
    await assert.rejects(bot.moveClanXpOnRename("u1", "New Name", "Old Name"), /staff review/);
    check("foreign clash: both rows untouched", fake.state[0].rsn === "Old Name" && fake.state[0].bonus_xp === 5000 && fake.state[1].bonus_xp === 900);
  }

  // 5. Same name (case-insensitive): no-op.
  {
    const fake = makeClanMembersFake([
      { id: 1, rsn: "Same Name", user_id: "u1", joined_date: "2025-01-01", bonus_xp: 5000, weeks_awarded: 0, months_awarded: 0, years_awarded: 0, active: true },
    ]);
    bot.config.supabase = fake;
    await bot.moveClanXpOnRename("u1", "same name", "Same Name");
    check("same name: untouched", fake.state[0].rsn === "same name" && fake.state[0].bonus_xp === 5000);
  }

  // 6. No row at all: no throw, no change.
  {
    const fake = makeClanMembersFake([]);
    bot.config.supabase = fake;
    await bot.moveClanXpOnRename("ghost", "New Name", "Old Name");
    check("no row: nothing happens, no throw", fake.state.length === 0);
  }

  // Supabase reports errors as values, not rejected promises.
  bot.config.supabase = { from: () => ({ select: async () => ({ data: null, error: new Error("read failed") }) }) };
  await assert.rejects(bot.moveClanXpOnRename("u1", "New", "Old"), /read failed/);
  passed++;
  bot.config.supabase = { from: () => ({
    select: async () => ({ data: [{ id: 1, rsn: "Old", user_id: "u1" }], error: null }),
    update: () => ({ eq: async () => ({ error: new Error("write failed") }) }),
  }) };
  await assert.rejects(bot.moveClanXpOnRename("u1", "New", "Old"), /write failed/);
  passed++;
  const ambiguous = makeClanMembersFake([
    { id: 1, rsn: "Old", user_id: "u1", bonus_xp: 100 },
    { id: 2, rsn: "Other", user_id: "u1", bonus_xp: 200 },
  ]);
  bot.config.supabase = ambiguous;
  await assert.rejects(bot.moveClanXpOnRename("u1", "New", "Old"), /Multiple clan rows/);
  check("ambiguous identity leaves both rows untouched", ambiguous.state[0].rsn === "Old" && ambiguous.state[1].rsn === "Other");

  console.log(`\n[nickname-xp-move] ${passed} checks passed.`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
