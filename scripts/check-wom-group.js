// Diagnostics for the Wise Old Man roster sync.
//
// Run this on the SAME host/env as the bot so it exercises the same network
// path, credentials and User-Agent:
//
//   node scripts/check-wom-group.js            # uses WOM_GROUP_ID, or 27433
//   node scripts/check-wom-group.js 27433 --raw
//
// It prints exactly what the bot would see from
// GET https://api.wiseoldman.net/v2/groups/<id> — status code, error text,
// member count, and the first few memberships with the join dates the sync
// uses. Nothing is written anywhere; this is read-only.
require("dotenv").config();

const GROUP_ID = Number(process.argv[2]) || Number(process.env.WOM_GROUP_ID) || 27433;
const API_BASE = (process.env.WOM_API_BASE || "https://api.wiseoldman.net/v2").replace(/\/+$/, "");
const API_KEY = process.env.WOM_API_KEY || null;
const USER_AGENT = process.env.WOM_USER_AGENT || "Heimdall-Discord-Bot";
const RAW = process.argv.includes("--raw");

(async () => {
  const url = `${API_BASE}/groups/${GROUP_ID}`;
  const headers = { "Content-Type": "application/json", "User-Agent": USER_AGENT };
  if (API_KEY) headers["x-api-key"] = API_KEY;

  console.log(`GET ${url}`);
  console.log(`headers: User-Agent="${USER_AGENT}"${API_KEY ? ", x-api-key=<set>" : " (no x-api-key — 20/min, 500/hr, 3,000/day limit)"}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res;
  try {
    res = await fetch(url, { headers, signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    console.error(`\nFAILED before any response: ${err.message}`);
    console.error(
      "That is a DNS/TLS/egress problem on this host, not a bot bug. " +
        "Check the host can reach api.wiseoldman.net (curl -sS -o /dev/null -w '%{http_code}' " +
        `${API_BASE}/groups/${GROUP_ID}).`
    );
    process.exit(2);
  }
  clearTimeout(timer);

  console.log(`\nHTTP ${res.status} ${res.statusText || ""}`);
  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after");
    console.error(`Rate limited${retryAfter ? ` — Retry-After: ${retryAfter}s` : ""}. Wait and retry.`);
    process.exit(3);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`Request failed. Body (first 500 chars): ${body.slice(0, 500)}`);
    console.error(
      res.status === 404
        ? `Wise Old Man has no public group ${GROUP_ID}. Check https://wiseoldman.net/groups/${GROUP_ID} in a browser — ` +
            "a group that was deleted or made private returns 404 here."
        : "The bot treats any non-200 as \"keep the previous roster\" and writes nothing."
    );
    process.exit(1);
  }

  const data = await res.json().catch((err) => {
    console.error(`Response was not valid JSON: ${err.message}`);
    process.exit(1);
  });

  if (RAW) {
    console.log("\nRaw payload:\n" + JSON.stringify(data, null, 2));
  }

  const memberships = Array.isArray(data.memberships) ? data.memberships : null;
  console.log(`group id: ${data.id}  name: ${data.name ?? "(none)"}`);
  console.log(`memberCount (as WOM reports it): ${data.memberCount}`);
  console.log(`memberships array length: ${memberships ? memberships.length : "MISSING (payload rejected by the bot)"}`);

  if (!memberships || memberships.length === 0) {
    console.log(
      "\nNo memberships in the response. The bot refuses to sync an empty list, so " +
        "wom_group_members will stay at 0 rows. Open the group page and confirm it shows members — " +
        "if it doesn't, a leader needs to run the Wise Old Man RuneLite plugin's group update."
    );
    process.exit(0);
  }

  if (data.memberCount !== undefined && Number(data.memberCount) !== memberships.length) {
    console.log(
      `\nMISMATCH: memberCount ${data.memberCount} vs ${memberships.length} membership(s). ` +
        "The bot rejects this payload as partial and writes nothing."
    );
  }

  const withSync = memberships.filter((m) => m.clientSyncJoinedAt).length;
  console.log(`members with clientSyncJoinedAt (authoritative join date): ${withSync}/${memberships.length}`);

  console.log("\nfirst 10 memberships:");
  for (const m of memberships.slice(0, 10)) {
    const name = m.player?.displayName || m.player?.username || "(no name on membership)";
    console.log(
      `  playerId=${m.playerId ?? m.player?.id}  ${name}  role=${m.role}  ` +
        `clientSyncJoinedAt=${m.clientSyncJoinedAt ?? "-"}  createdAt=${m.createdAt ?? "-"}`
    );
  }
  console.log("\nOK — the bot should mirror this list on its next successful sync.");
})().catch((err) => {
  console.error("Unexpected error:", err);
  process.exit(1);
});
