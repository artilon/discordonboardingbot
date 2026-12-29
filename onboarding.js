// ================= HEIMDALL — ONBOARDING + ORIENTATION + RANKING BOT =================
// Flow:
//   1. Member joins -> bot gives them the Unverified role.
//   2. Member finishes the Discord onboarding:
//        - they ended up with the Clan Member role -> bot @pings them in the onboarding channel
//        - they did NOT have the Clan Member role  -> no ping; bot just removes Unverified
//   3. A permanent embed in that channel has one button: "Update Server Nickname".
//   4. Button (only usable by members with the Clan Member role) -> popup asks for in-game
//      username -> two confirmations -> nickname is set.
//   5. Once the nickname is set, the bot gives the OSRS role, removes the Unverified role
//      and deletes that member's @ping. Only the permanent embed remains.
//   Roles the bot gives: Unverified (on join) and OSRS (only after the nickname is set).
//   Any other access role is handled elsewhere.
//
// Orientation (separate channel):
//   A permanent embed explains the chain of command and has two buttons:
//     - "I Accept Leader Role"          usable only by the Leader role      -> gives Verified Leader
//     - "I Accept Staff/Jr. Staff Role" usable only by the Staff or Jr. Staff role -> gives Verified Staff
//   These buttons ONLY ever add the verified role. They never remove any role.
//
// Clan Ranking System (Supabase-backed):
//   - Reads the clan member list from Wise Old Man (GET /v2/groups/<id>),
//     mirrors it into Supabase (`wom_group_members`), and reconciles it into
//     `clan_members` (RSN + joined_date). Leaders keep WOM current with the
//     RuneLite plugin; the bot polls WOM automatically (plus a manual
//     "Sync from Wise Old Man" button). A member who disappears from WOM is
//     marked as having left and alerted exactly like before.
//   - Automatically calculates time in clan from `joined_date` to current date and awards
//     progressive Rank XP for Weekly (2,500 x rank multiplier), Monthly (10,000), and Yearly (100,000)
//     tenure milestones.
//   - Posts XP awards, confirmed rank-ups (with the staff member who ranked them up), and
//     clan departures to the XP & Rank Log channel.
//   - Sends Rank-Up and Member-Left alerts to the Staff Alert channel with a 2-step confirmation
//     flow that auto-deletes the alert as soon as the 2nd confirmation is clicked.
//   - Maintains an auto-updated permanent Rank List in the Rank List channel.

require("dotenv").config();
if (typeof globalThis.WebSocket === "undefined") {
  try {
    globalThis.WebSocket = require("ws");
  } catch {}
}
const zlib = require("zlib");
const {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  Events,
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  GuildMemberFlags,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  SectionBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require("discord.js");
const { createClient } = require("@supabase/supabase-js");
const { isExcludedChannelOverwriteUser, removeExcludedChannelOverwrite, cleanupExcludedChannelOverwrites } = require("./channel-overwrite-cleanup");

// ================= CONFIG =================
const BOT_TOKEN = process.env.BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY;

// Twitch "went live" alert — all three must be set for it to activate.
// TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET come from a free app registered at
// https://dev.twitch.tv/console/apps (Client Type: Confidential). TWITCH_USERNAME
// is just the channel name from twitch.tv/<name>, not a display name or URL.
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
const TWITCH_USERNAME = process.env.TWITCH_USERNAME;

// Kick "went live" alert — same idea as the Twitch one above, posted
// independently to the same channel (so being live on both at once posts/
// updates two separate messages). KICK_CLIENT_ID / KICK_CLIENT_SECRET come
// from a free app registered at kick.com/settings/developer (requires 2FA
// enabled on the Kick account first). KICK_USERNAME is the channel slug from
// kick.com/<slug>, not a display name or URL.
const KICK_CLIENT_ID = process.env.KICK_CLIENT_ID;
const KICK_CLIENT_SECRET = process.env.KICK_CLIENT_SECRET;
const KICK_USERNAME = process.env.KICK_USERNAME;

// Optional: a RuneProfile API key (https://runeprofile.com, join their Discord
// to request one) raises the !pets lookup's rate limit from 30/min to
// 120/min. Not required — !pets works fine without it at low clan-chat volume.
const RUNEPROFILE_API_KEY = process.env.RUNEPROFILE_API_KEY || null;

// Wise Old Man roster sync — the clan member list now comes from WOM instead
// of manual CSV uploads. The bot polls GET /v2/groups/<id> (GroupDetails,
// which includes the full memberships list) and mirrors it into Supabase.
// Per the WOM API docs (https://docs.wiseoldman.net, current Dec 2026):
//   - Base URL is https://api.wiseoldman.net/v2; no auth is required for
//     public group details, but a User-Agent header is expected (without one
//     WOM may IP-ban the caller) and an optional `x-api-key` raises limits.
//   - Rate limits without a key are 20/min, 500/hr, 3,000/day. Polling once
//     per 30-minute rank sync (~48/day) is far inside those limits.
//   - Each membership carries `clientSyncJoinedAt` (the in-game clan join
//     date, set when a leader syncs via the RuneLite plugin) and `createdAt`
//     (when the player was added to the WOM group). The former is the
//     authoritative joined_date; the latter is only a fallback for members
//     who have never been plugin-synced.
// WOM_GROUP_ID defaults to the clan's group (27433); override via env if the
// group ever changes. WOM_API_KEY / WOM_USER_AGENT are optional.
const WOM_GROUP_ID = Number(process.env.WOM_GROUP_ID) || 27433;
const WOM_API_BASE = (process.env.WOM_API_BASE || "https://api.wiseoldman.net/v2").replace(/\/+$/, "");
const WOM_API_KEY = process.env.WOM_API_KEY || null;
const WOM_USER_AGENT = process.env.WOM_USER_AGENT || "Heimdall-Discord-Bot";
const WOM_FETCH_TIMEOUT_MS = 15000;
// After a successful WOM fetch, a second sync requested within this window
// reuses the fresh result instead of fetching again (so the manual
// "Sync from Wise Old Man" button + the rank-sync pass it triggers only ever
// hit the WOM API once). The 30-minute heartbeat always fetches fresh.
const WOM_SYNC_FRESHNESS_MS = 90 * 1000;
// Safety rail: a single sync that would mark this many members as having left
// (all of them at once, or over half an active roster of 20+) is treated as a
// suspicious payload rather than a real exodus — the roster is left untouched
// and staff are told to check the WOM group. Set
// WOM_ALLOW_MASS_DEPARTURES=true to bypass it for a genuine mass exit.
const WOM_MASS_DEPARTURE_MIN = 10;
const WOM_MASS_DEPARTURE_RATIO = 0.5;
const WOM_ALLOW_MASS_DEPARTURES = /^(1|true|yes)$/i.test(String(process.env.WOM_ALLOW_MASS_DEPARTURES || ""));
// Discord nickname enforcement. Every active clan member should be wearing
// their in-game name as their server nickname; there are no exemptions.
// Nickname edits are rate-limited far more harshly than ordinary API calls,
// so a pass applies at most this many changes, spaces them out, and stops
// immediately (with a backoff) if Discord answers 429.
const NICKNAME_SYNC_MAX_PER_PASS = Math.max(1, Number(process.env.NICKNAME_SYNC_MAX_PER_PASS) || 5);
const NICKNAME_SYNC_SPACING_MS = Math.max(0, Number(process.env.NICKNAME_SYNC_SPACING_MS) || 2000);
// A member the bot couldn't rename (missing permission, role hierarchy, guild
// owner, no Discord match, ambiguous match) isn't retried every single pass —
// staff get one alert and it's retried after this long.
const NICKNAME_RETRY_COOLDOWN_MS = Math.max(60_000, Number(process.env.NICKNAME_RETRY_COOLDOWN_MS) || 6 * 60 * 60 * 1000);
// Identical anomaly sets are only re-posted to Staff Alerts this often, so a
// permanently-unfixable member doesn't spam the channel every 30 minutes.
const NICKNAME_ANOMALY_REPEAT_MS = Math.max(60_000, Number(process.env.NICKNAME_ANOMALY_REPEAT_MS) || 6 * 60 * 60 * 1000);

const UNVERIFIED_ROLE_ID    = "1547278787815804928";
const CLAN_MEMBER_ROLE_ID   = "1546403975656505354";
const OSRS_ROLE_ID          = "1546412132822810744";
const ONBOARDING_CHANNEL_ID = "1546401367004811314";

// Orientation acknowledgement & leadership roles
const ORIENTATION_CHANNEL_ID   = "1559995329825472542";
const OWNER_ROLE_ID            = "1546401420453085204";
const CO_OWNER_ROLE_ID         = "1559998510110347274";
const LEADER_ROLE_ID           = "1546401937883402293";
const STAFF_ROLE_ID            = "1546402959049359360";
const JR_STAFF_ROLE_ID         = "1546403383752134656";
const VERIFIED_LEADER_ROLE_ID  = "1559994620442710097";
const VERIFIED_STAFF_ROLE_ID   = "1559997317325656094";

// Roles allowed to manage clan systems that need a leader's hand: forcing a
// Wise Old Man roster sync from the Rank List, and managing the Recruitment
// Drive leaderboard. (Manual roster uploads were retired in Dec 2026 — the
// roster now comes from Wise Old Man — but the same leader gate still applies
// to the manual WOM sync button.)
const STAFF_MANAGE_ROLE_IDS = [
  OWNER_ROLE_ID,
  CO_OWNER_ROLE_ID,
  VERIFIED_LEADER_ROLE_ID,
  LEADER_ROLE_ID,
];

// Ranking system channels
const STAFF_ALERT_CHANNEL_ID = "1561481869197840504";
const RANK_LIST_CHANNEL_ID   = "1561482413341679757";
const RANK_LOG_CHANNEL_ID    = "1561484125016428605";

// ================= SERVER PRIVACY (channel/category visibility) =================
// Roles granted during Discord's own native onboarding flow (not by the bot).
const CLAN_FRIEND_ROLE_ID    = "1559320122223493151";
const SOCIAL_CHATTER_ROLE_ID = "1546419961638035477";

// Categories this bot manages access to. OSRS_VOICE_CATEGORY_ID (defined further
// below) doubles as the "Clan Chat" category — the OSRS temp voice channels live
// in the same category as the rest of general clan chat.
const WELCOME_CATEGORY_ID     = "1546571345859575868";
const STAFF_AREA_CATEGORY_ID  = "1546415658458292394";
const SOCIAL_HUB_CATEGORY_ID  = "1546412771598532628";
const SERVER_LOGS_CATEGORY_ID = "1546419055064522812";

// Individual channels inside the categories above that need their own rule
// rather than the category's default.
const STAFF_CHAT_CHANNEL_ID   = "1546416935217139722";
const LEADER_CHANNEL_ID       = "1546416683684593724";
const OWNER_CHAT_CHANNEL_ID   = "1560000052435619901";
const CLAN_CHAT_CHANNEL_ID    = "1561154983120863303";

// The clan's general announcements channel -- doesn't live under any of the
// categories above, so it gets its own standalone static rule (see
// SERVER_PRIVACY_CATEGORIES; a plain channel ID works fine as a "category"
// key there since applyServerPrivacyCategory fetches it directly by ID).
const CLAN_ANNOUNCEMENTS_CHANNEL_ID = "1560034690340102164";

// #server-logs is restricted to this one Discord account specifically, not a
// role — so it stays private even if more people are ever given the Owner role.
const SERVER_LOGS_OWNER_USER_ID = "351190870416031744";
// Who gets pinged when the roster/rename/nickname sync needs a human.
const STAFF_ANOMALY_PING_USER_ID = process.env.STAFF_ANOMALY_PING_USER_ID || SERVER_LOGS_OWNER_USER_ID;

// ================= TICKETING SYSTEM =================
const TICKET_CONTACT_CHANNEL_ID    = "1546566171317506098"; // Permanent panel w/ the dropdown lives here
const TICKET_CATEGORY_ID           = "1546573889532993606"; // New ticket channels are created under this category
const TICKET_TRANSCRIPT_CHANNEL_ID = "1546574241909047406"; // Closed-ticket transcripts are posted here
// New-ticket alerts reuse the existing Staff Alert channel (STAFF_ALERT_CHANNEL_ID) —
// it's the same channel ID the clan already uses for rank-up/member-left alerts.
const TICKET_CLOSE_DELETE_DELAY_MS = 10 * 1000; // Ticket channel is deleted 10s after it's closed

const STAFF_APPLICATION_QUESTIONS = [
  "Why do you want to be on Staff?",
  "Do you have any issues with helping recruitment, events, or moderation?",
  "What new ideas/events could you come up with for us to do as a clan?",
  "Anything else you want to provide that may help your application?",
];

// Roles allowed to VIEW each ticket type's channel. The member who opened a
// ticket can always see their own channel regardless of this list.
//   - Co-Owners see every ticket type.
//   - Leaders see everything except reports made against a Leader/Staff member.
//   - Staff see member reports, help requests, and staff applications — not
//     reports made against a Leader/Staff member.
//   - Jr. Staff only see help requests and member reports.
const TICKET_TYPES = {
  help: {
    key: "help",
    label: "Need Help/Ask a Question",
    selectDescription: "General questions or need a hand with something",
    instructions: "Please detail your problem or question as much as you can. A staff member will be with you shortly.",
    allowedRoleIds: [CO_OWNER_ROLE_ID, LEADER_ROLE_ID, STAFF_ROLE_ID, JR_STAFF_ROLE_ID],
    isApplication: false,
  },
  report_member: {
    key: "report_member",
    label: "Report an Issue with Another Clan Member",
    selectDescription: "Report a problem involving a fellow clan member",
    instructions:
      "Please detail what the issue is, who it is about, and provide any screenshots or other evidence to support your report.",
    allowedRoleIds: [CO_OWNER_ROLE_ID, LEADER_ROLE_ID, STAFF_ROLE_ID, JR_STAFF_ROLE_ID],
    isApplication: false,
  },
  report_staff: {
    key: "report_staff",
    label: "Report an Issue with a Leader/Staff Member",
    selectDescription: "Report a problem involving a Leader or Staff member",
    instructions:
      "Please detail what the issue is, who it is about, and provide any screenshots or other evidence to support your report.\n\n" +
      "This ticket is only visible to Co-Owners.",
    allowedRoleIds: [CO_OWNER_ROLE_ID],
    isApplication: false,
  },
  apply_staff: {
    key: "apply_staff",
    label: "Apply for Staff",
    selectDescription: "Submit an application to join the Staff team",
    instructions: null, // Built separately from STAFF_APPLICATION_QUESTIONS
    allowedRoleIds: [CO_OWNER_ROLE_ID, LEADER_ROLE_ID, STAFF_ROLE_ID],
    isApplication: true,
  },
  compliment: {
    key: "compliment",
    label: "Give Compliment",
    selectDescription: "Say something nice about the clan or a specific clan member",
    instructions: null, // Built separately — see buildComplimentEmbed
    // NOTE: unlike the other types, compliments are visible to every Clan Member,
    // not just Leadership/Staff — see buildComplimentPermissionOverwrites, which
    // is used instead of buildTicketPermissionOverwrites for this type.
    allowedRoleIds: [CLAN_MEMBER_ROLE_ID],
    isApplication: false,
    isCompliment: true,
  },
};

const TICKET_TYPE_ORDER = ["help", "report_member", "report_staff", "apply_staff", "compliment"];

// OSRS Voice Hub — joining this channel immediately redirects the member into
// a brand-new temporary "OSRS Voice N" channel instead of letting them sit in the hub.
const OSRS_VOICE_HUB_CHANNEL_ID           = "1566285643200602123";
const OSRS_VOICE_CATEGORY_ID              = "1545654996928823377";
const OSRS_VOICE_PREFIX                   = "OSRS Voice";
const OSRS_VOICE_EMPTY_TIMEOUT_MS         = 2 * 60 * 1000; // Auto-delete 2 minutes after last person leaves
const OSRS_VOICE_INITIAL_EMPTY_TIMEOUT_MS = 60 * 1000;     // Safety net: delete if the member never actually joins

// Weekly Events (Skill of the Week & Boss of the Week)
const WEEKLY_EVENTS_CHANNEL_ID       = "1562600669796507760";
const WEEKLY_EVENT_POLL_INTERVAL_MS  = 2 * 60 * 60 * 1000; // Poll OSRS HiScores every 2 hours starting Friday 00:00 Central
const WEEKLY_EVENTS_TIMEZONE         = "America/Chicago";  // Central Time (CST/CDT)
const WEEKLY_EVENTS_ANCHOR_DATE      = { year: 2026, month: 10, day: 23 }; // Friday, Oct 23, 2026
const WEEKLY_EVENTS_ANCHOR_ISO       = "2026-10-23T00:00:00-05:00"; // First SOTW starts Friday, Oct 23, 2026 at 00:00 Central
const FRACTURED_ARCHIVES_UNLOCK_DATE = "2027-04-21"; // 6-month restriction from 2026-10-21

// Weekly HiScores Snapshot & Recap (posted every Sunday at 5:00 PM Central)
const WEEKLY_RECAP_CHANNEL_ID   = "1546413698979995678";
const WEEKLY_RECAP_HOUR         = 17; // 5:00 PM, 24h clock, America/Chicago
const WEEKLY_RECAP_ANCHOR_DATE  = { year: 2026, month: 11, day: 1 }; // First recap posts Sunday, Nov 1, 2026 at 17:00 Central

// In-chat OSRS stat lookups (!lvl / !kc / !pets / !log) only work in this channel.
// NOTE: this is the same ID as WEEKLY_RECAP_CHANNEL_ID (it already also
// carries rank-up congrats messages and Twitch live alerts) — confirmed
// intentional by the clan, who refer to it as "the OSRS discussion channel".
const OSRS_STATS_CHANNEL_ID = WEEKLY_RECAP_CHANNEL_ID;

// Recruitment Drive Event — everything (announcement, leaderboard, per-member
// evidence threads) lives in this single channel.
const RECRUITMENT_DRIVE_CHANNEL_ID   = "1567981016642097324";
const BOND_EMOJI = "<:bond:1569038231876407427>"; // custom server emoji shown next to Recruitment Drive rewards
const RECRUITMENT_DRIVE_FIRST_PRIZE_TEXT  = `3 Bonds ${BOND_EMOJI}`; // awarded to 1st place
const RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT = `2 Bonds ${BOND_EMOJI}`; // awarded to 2nd place
const RECRUITMENT_UPLOAD_WINDOW_MS   = 10 * 60 * 1000; // 10 minutes to post a screenshot after clicking the button
const RECRUITMENT_THREAD_AUTO_ARCHIVE_MINUTES = 10080; // 1 week — the max; new posts keep un-archiving it
// Start/end instants (America/Chicago) are computed further down, right after
// centralTimeToUtcMs() is defined — see RECRUITMENT_DRIVE_START_MS / _END_MS.
const RECRUITMENT_STAFF_ROLE_IDS = [
  OWNER_ROLE_ID,
  CO_OWNER_ROLE_ID,
  LEADER_ROLE_ID,
  STAFF_ROLE_ID,
  JR_STAFF_ROLE_ID,
];

const OSRS_SKILLS = [
  { name: "Attack",       hiscoreNames: ["Attack"] },
  { name: "Strength",     hiscoreNames: ["Strength"] },
  { name: "Defence",      hiscoreNames: ["Defence"] },
  { name: "Ranged",       hiscoreNames: ["Ranged"] },
  { name: "Prayer",       hiscoreNames: ["Prayer"] },
  { name: "Magic",        hiscoreNames: ["Magic"] },
  { name: "Hitpoints",    hiscoreNames: ["Hitpoints"] },
  { name: "Mining",       hiscoreNames: ["Mining"] },
  { name: "Fishing",      hiscoreNames: ["Fishing"] },
  { name: "Woodcutting",  hiscoreNames: ["Woodcutting"] },
  { name: "Farming",      hiscoreNames: ["Farming"] },
  { name: "Hunter",       hiscoreNames: ["Hunter"] },
  { name: "Sailing",      hiscoreNames: ["Sailing"] },
  { name: "Runecraft",    hiscoreNames: ["Runecraft", "Runecrafting"] },
  { name: "Construction", hiscoreNames: ["Construction"] },
  { name: "Herblore",     hiscoreNames: ["Herblore"] },
  { name: "Crafting",     hiscoreNames: ["Crafting"] },
  { name: "Fletching",    hiscoreNames: ["Fletching"] },
  { name: "Smithing",     hiscoreNames: ["Smithing"] },
  { name: "Cooking",      hiscoreNames: ["Cooking"] },
  { name: "Firemaking",   hiscoreNames: ["Firemaking"] },
  { name: "Agility",      hiscoreNames: ["Agility"] },
  { name: "Thieving",     hiscoreNames: ["Thieving"] },
  { name: "Slayer",       hiscoreNames: ["Slayer"] },
];

const OSRS_BOSSES = [
  // Raids (regular & challenge/hard/expert modes combined)
  { name: "Chambers of Xeric",                  hiscoreNames: ["Chambers of Xeric", "Chambers of Xeric: Challenge Mode"] },
  { name: "Theatre of Blood",                   hiscoreNames: ["Theatre of Blood", "Theatre of Blood: Hard Mode"] },
  { name: "Tombs of Amascut",                   hiscoreNames: ["Tombs of Amascut", "Tombs of Amascut: Expert Mode"] },
  {
    name: "The Fractured Archives",
    // The live Hiscores reports this one as singular ("The Fractured
    // Archive"), not plural like its in-game display name -- confirmed
    // directly against the real index_lite.json response.
    hiscoreNames: ["The Fractured Archives", "The Fractured Archive", "The Fractured Archives: Hard Mode", "The Fractured Archives: Challenge Mode", "Fractured Archives"],
    unlockAfter: FRACTURED_ARCHIVES_UNLOCK_DATE,
  },
  // God Wars Dungeon
  { name: "Commander Zilyana",                  hiscoreNames: ["Commander Zilyana"] },
  { name: "General Graardor",                   hiscoreNames: ["General Graardor"] },
  { name: "K'ril Tsutsaroth",                   hiscoreNames: ["K'ril Tsutsaroth"] },
  { name: "Kree'arra",                          hiscoreNames: ["Kree'arra"] },
  { name: "Nex",                                hiscoreNames: ["Nex"] },
  // Desert Treasure II
  { name: "Duke Sucellus",                      hiscoreNames: ["Duke Sucellus"] },
  { name: "The Leviathan",                      hiscoreNames: ["The Leviathan"] },
  { name: "The Whisperer",                      hiscoreNames: ["The Whisperer"] },
  { name: "Vardorvis",                          hiscoreNames: ["Vardorvis"] },
  // Wilderness Bosses (Solo & Multi combined)
  { name: "Callisto / Artio",                   hiscoreNames: ["Callisto", "Artio"] },
  { name: "Venenatis / Spindel",                hiscoreNames: ["Venenatis", "Spindel"] },
  { name: "Vet'ion / Calvar'ion",               hiscoreNames: ["Vet'ion", "Calvar'ion"] },
  { name: "Chaos Elemental",                    hiscoreNames: ["Chaos Elemental"] },
  { name: "Chaos Fanatic",                      hiscoreNames: ["Chaos Fanatic"] },
  { name: "Crazy Archaeologist",                hiscoreNames: ["Crazy Archaeologist"] },
  { name: "Scorpia",                            hiscoreNames: ["Scorpia"] },
  // Varlamore, Kourend & Newer Bosses
  { name: "Amoxliatl",                          hiscoreNames: ["Amoxliatl"] },
  { name: "Doom of Mokhaiotl",                  hiscoreNames: ["Doom of Mokhaiotl"] },
  { name: "The Hueycoatl",                      hiscoreNames: ["The Hueycoatl", "Hueycoatl"] },
  { name: "Moons of Peril",                     hiscoreNames: ["Lunar Chests", "Moons of Peril"] },
  { name: "Royal Titans",                       hiscoreNames: ["The Royal Titans", "Royal Titans"] },
  { name: "Sarachnis",                          hiscoreNames: ["Sarachnis"] },
  { name: "Yama",                               hiscoreNames: ["Yama"] },
  // Classic, World & Instanced Bosses
  { name: "Barrows",                            hiscoreNames: ["Barrows Chests", "Barrows"] },
  { name: "Bryophyta",                          hiscoreNames: ["Bryophyta"] },
  { name: "Brutus",                             hiscoreNames: ["Brutus"] },
  { name: "Corporeal Beast",                    hiscoreNames: ["Corporeal Beast"] },
  { name: "Dagannoth Kings",                    hiscoreNames: ["Dagannoth Prime", "Dagannoth Rex", "Dagannoth Supreme"] },
  { name: "Deranged Archaeologist",             hiscoreNames: ["Deranged Archaeologist"] },
  { name: "Giant Mole",                         hiscoreNames: ["Giant Mole"] },
  { name: "Kalphite Queen",                     hiscoreNames: ["Kalphite Queen"] },
  { name: "King Black Dragon",                  hiscoreNames: ["King Black Dragon"] },
  { name: "Obor",                               hiscoreNames: ["Obor"] },
  { name: "Phantom Muspah",                     hiscoreNames: ["Phantom Muspah"] },
  { name: "Scurrius",                           hiscoreNames: ["Scurrius"] },
  { name: "The Nightmare / Phosani's Nightmare", hiscoreNames: ["Nightmare", "The Nightmare", "Phosani's Nightmare"] },
  { name: "Vorkath",                            hiscoreNames: ["Vorkath"] },
  { name: "Zulrah",                             hiscoreNames: ["Zulrah"] },
  // Skilling, Gauntlet & Wave Bosses
  { name: "The Gauntlet / Corrupted Gauntlet",  hiscoreNames: ["The Gauntlet", "The Corrupted Gauntlet"] },
  { name: "Tempoross",                          hiscoreNames: ["Tempoross"] },
  { name: "Wintertodt",                         hiscoreNames: ["Wintertodt"] },
  { name: "Zalcano",                            hiscoreNames: ["Zalcano"] },
  { name: "TzTok-Jad",                          hiscoreNames: ["TzTok-Jad"] },
  { name: "TzKal-Zuk",                          hiscoreNames: ["TzKal-Zuk"] },
  { name: "Sol Heredit",                        hiscoreNames: ["Sol Heredit"] },
];

// ---- Weekly Recap boss/activity pools ----
// Raids get their own leaderboard category instead of being lumped in with regular PvM.
const RAID_NAMES = ["Chambers of Xeric", "Theatre of Blood", "Tombs of Amascut", "The Fractured Archives"];
const RAID_BOSS_ENTRIES = OSRS_BOSSES.filter((b) => RAID_NAMES.includes(b.name));

// The clan only tracks these three minigames for the "most popular minigame" category.
const OSRS_MINIGAMES = [
  { name: "Wintertodt",             hiscoreNames: ["Wintertodt"] },
  { name: "Guardians of the Rift",  hiscoreNames: ["Rifts closed", "Guardians of the Rift"] },
  { name: "Tempoross",              hiscoreNames: ["Tempoross"] },
];
const MINIGAME_NAMES = OSRS_MINIGAMES.map((m) => m.name);

// Regular PvM pool = every OSRS_BOSSES entry that isn't a raid or one of the tracked minigames.
const PVM_BOSS_ENTRIES = OSRS_BOSSES.filter(
  (b) => !RAID_NAMES.includes(b.name) && !MINIGAME_NAMES.includes(b.name)
);

// Clan creation date floor (join dates earlier than this are clamped to 2026-10-11)
const CLAN_CREATION_DATE = "2026-10-11";

// Tenure XP award amounts
const WEEKLY_BASE_XP  = 2500;   // Multiplied by current rank multiplier every 7 days
const MONTHLY_BASE_XP = 10000;  // Awarded every 30 days
const YEARLY_BASE_XP  = 100000; // Awarded every 365 days

// Rank progression table (Bronze -> Legacy)
const RANK_TIERS = [
  { name: "Bronze",      multiplier: 1,    xpNeeded: 0,       emoji: "<:bronze:1561542018038104135>" },
  { name: "Steel",       multiplier: 1,    xpNeeded: 2500,    emoji: "<:steel:1561542523946537030>" },
  { name: "Black",       multiplier: 1,    xpNeeded: 10000,   emoji: "<:black:1561542000799649894>" },
  { name: "Mithril",     multiplier: 1.5,  xpNeeded: 20000,   emoji: "<:mithril:1561542215031988234>" },
  { name: "Adamant",     multiplier: 1.5,  xpNeeded: 42500,   emoji: "<:adamant:1561541980402618510>" },
  { name: "Rune",        multiplier: 2,    xpNeeded: 65000,   emoji: "<:rune:1561542461183102996>" },
  { name: "Dragon",      multiplier: 2,    xpNeeded: 105000,  emoji: "<:dragon:1561542060631130204>" },
  { name: "Sapphire",    multiplier: 2.5,  xpNeeded: 155000,  emoji: "<:sapphire:1561542479465943132>" },
  { name: "Emerald",     multiplier: 2.5,  xpNeeded: 220000,  emoji: "<:emerald:1561542095075024896>" },
  { name: "Ruby",        multiplier: 3,    xpNeeded: 295000,  emoji: "<:ruby:1561542439272063056>" },
  { name: "Diamond",     multiplier: 3,    xpNeeded: 400000,  emoji: "<:diamond:1561542040876228792>" },
  { name: "Dragonstone", multiplier: 3.5,  xpNeeded: 500000,  emoji: "<:dragonstone:1561542078612246598>" },
  { name: "Onyx",        multiplier: 3.5,  xpNeeded: 655000,  emoji: "<:onyx:1561542393709199470>" },
  { name: "Zenyte",      multiplier: 4,    xpNeeded: 780000,  emoji: "<:zenyte:1561542547799674910>" },
  { name: "Legacy",      multiplier: null, xpNeeded: 1045000, emoji: "<:legacy:1561542158346100776>" },
];

// OSRS display names: max 12 characters (OSRS wiki, Account Management > Display name).
const RSN_MAX_LENGTH = 12;
const RSN_PATTERN    = /^[A-Za-z0-9 _-]+$/;

// How many recent channel messages to scan when looking for old messages.
const SCAN_PAGES_PERMANENT = 5; // 500 messages — finding the permanent embed
const SCAN_PAGES_PINGS     = 2; // 200 messages — finding a member's ping

// Runtime configuration
const config = {
  settleMs: 3000,
  rankSyncIntervalMs: 30 * 60 * 1000, // Check Supabase + tenure milestones every 30 minutes
  serverPrivacySyncIntervalMs: 30 * 60 * 1000, // Recheck channel/category permissions every 30 minutes
  rankUpAlertStaggerMs: 3000, // Space consecutive brand-new staff alerts apart instead of bursting a catch-up backlog
  weeklyEventPollIntervalMs: WEEKLY_EVENT_POLL_INTERVAL_MS,
  osrsVoiceEmptyTimeoutMs: OSRS_VOICE_EMPTY_TIMEOUT_MS,
  osrsVoiceInitialEmptyTimeoutMs: OSRS_VOICE_INITIAL_EMPTY_TIMEOUT_MS,
  multiplyMonthlyYearly: false,       // Weekly uses rank multiplier; Monthly & Yearly are flat bonuses
  growthChartRange: "all",            // "30d" | "6m" | "all"
  rankListPage: 0,                    // 0-indexed; which 20-member page of the Rank List is shown
  supabase: null,                     // Initialized on startup or injected for tests
  womGroupFetcher: null,              // Optional override for testing Wise Old Man group fetches (groupId) => GroupDetails
  nicknameSyncMaxPerPass: null,       // Defaults to NICKNAME_SYNC_MAX_PER_PASS; nickname changes applied per sync pass
  nicknameSyncSpacingMs: null,        // Defaults to NICKNAME_SYNC_SPACING_MS; delay between nickname edits
  nicknameSyncGuildId: null,          // Guild whose nicknames are enforced; resolved from the Staff Alert channel when unset
  nicknameSyncAlerts: /^(1|true|yes)$/i.test(String(process.env.NICKNAME_SYNC_ALERTS || "")), // Opt-in staff report; off by default so Staff Alerts stays rank-ups + departures only
  hiscoreFetcher: null,               // Optional override for testing OSRS HiScores fetches
  geMappingFetcher: null,             // Optional override for testing GE /mapping fetches
  geLatestPriceFetcher: null,         // Optional override for testing GE /latest price fetches
  dropRateFetcher: null,              // Optional override for testing OSRS Wiki drop-rate (Bucket API) fetches
  twitchPollIntervalMs: 5 * 60 * 1000,    // Initial/offline delay; live checks then use 15 and 30 minutes
  twitchStreamFetcher: null,          // Optional override for testing Twitch API fetches
  // Once the live alert is posted, the preview image is also refreshed on a
  // slower cadence even when the title hasn't changed, so a multi-hour
  // stream doesn't stay stuck showing its very first minute forever.
  twitchImageRefreshIntervalMs: 5 * 60 * 1000,
  // Remembers whether the last poll saw the channel live, which stream's
  // `id` we already alerted for, the actual Message object we posted for it
  // (so it can be kept up to date), and the title/game last shown on that
  // message — lets a continuous live session only ever trigger one NEW
  // alert post, while still editing that same post if the title/game
  // changes or enough time has passed to refresh the preview image.
  // `lastAlertMessage` is deliberately the live Message instance rather than
  // a channel/message id pair: editing a message you already hold a
  // reference to needs no extra permission beyond what posting it already
  // required, whereas re-fetching it by id on every poll would additionally
  // require "Read Message History" in that channel — a permission many
  // announcement-only channels intentionally don't grant bots, which would
  // otherwise silently break every update after the very first one.
  // Deliberately in-memory only (not persisted to Supabase): if the bot
  // restarts mid-stream, primeTwitchLiveState() tries to re-find the
  // existing alert message in the channel so updates can resume; if that
  // search fails (e.g. it scrolled out of the recent-message window, or was
  // deleted) the stream is simply left untouched until the next new session.
  twitchLiveState: {
    wasLive: false,
    lastAlertedStreamId: null,
    lastAlertMessage: null,
    lastTitle: null,
    lastGameName: null,
    lastThumbnailUrl: null,
    lastUserName: null,
    lastImageRefreshAt: 0,
  },
  // Same idea as the Twitch settings above, but for Kick — kept as a fully
  // separate poll/state so being live on both platforms at once tracks and
  // updates two independent alert messages.
  kickPollIntervalMs: 5 * 60 * 1000,
  kickStreamFetcher: null,            // Optional override for testing Kick API fetches
  kickImageRefreshIntervalMs: 5 * 60 * 1000,
  kickLiveState: {
    wasLive: false,
    lastAlertedStreamId: null,
    lastAlertMessage: null,
    lastTitle: null,
    lastGameName: null,
    lastThumbnailUrl: null,
    lastUserName: null,
    lastImageRefreshAt: 0,
  },
  // Combined Twitch+Kick alert state: when the clan is live on BOTH platforms
  // at once, the two single-platform alerts are replaced by one merged embed
  // (see reconcileLiveAlerts). `message` is the Discord Message object for
  // that combined alert (null when no combined alert is active);
  // `imagePlatform` records which platform went live first, since the
  // combined embed shows only that platform's preview image. The
  // `lastTwitch*`/`lastKick*` fields snapshot what the combined message
  // currently shows, so reconcile only edits it when something actually
  // changed (or the preview image is due a refresh). `dead` is set when the
  // combined message can no longer be edited (e.g. it was deleted) so the
  // bot stops trying for the rest of this combined session instead of
  // reposting every poll. In-memory only, same as the per-platform state.
  combinedLiveAlert: {
    message: null,
    imagePlatform: null,
    dead: false,
    lastEditAt: 0,
    lastTwitchTitle: null,
    lastTwitchGame: null,
    lastTwitchStreamId: null,
    lastKickTitle: null,
    lastKickGame: null,
    lastKickStreamId: null,
  },
};

// Component custom IDs
const ID = {
  START:    "nick_start",
  MODAL:    "nick_modal",
  INPUT:    "nick_input",
  CONFIRM1: "nick_c1",
  CONFIRM2: "nick_c2",
  CANCEL:   "nick_cancel",
  ORIENT_LEADER: "orient_leader",
  ORIENT_STAFF:  "orient_staff",
  // Ranking system custom IDs
  RANK_LIST_REFRESH: "rank_list_refresh",
  WOM_SYNC_BTN:      "wom_sync_btn",
  // Legacy manual-upload button. Kept ONLY so a click on a stale Rank List
  // message (posted before the WOM migration) gets a helpful "retired"
  // reply instead of silence. The button itself is no longer posted.
  ROSTER_UPLOAD_BTN: "roster_upload_btn",
  GROWTH_RANGE_30D:  "growth_range_30d",
  GROWTH_RANGE_6M:   "growth_range_6m",
  GROWTH_RANGE_ALL:  "growth_range_all",
  RANK_LIST_PAGE_PREV: "rank_list_page_prev",
  RANK_LIST_PAGE_NEXT: "rank_list_page_next",
  RANKUP_C1:         "rankup_c1",
  RANKUP_C2:         "rankup_c2",
  RANKUP_CANCEL:     "rankup_cancel",
  LEFT_C1:           "left_c1",
  LEFT_C2:           "left_c2",
  LEFT_CANCEL:       "left_cancel",
  // Ticketing system custom IDs
  TICKET_SELECT:        "ticket_select",
  TICKET_CONFIRM:       "ticket_confirm",
  TICKET_CANCEL:        "ticket_cancel",
  TICKET_CLOSE_C1:      "ticket_close_c1",
  TICKET_CLOSE_C2:      "ticket_close_c2",
  TICKET_CLOSE_CANCEL:  "ticket_close_cancel",
  TICKET_ACCEPT_C1:     "ticket_accept_c1",
  TICKET_ACCEPT_C2:     "ticket_accept_c2",
  TICKET_ACCEPT_CANCEL: "ticket_accept_cancel",
  TICKET_DENY_C1:       "ticket_deny_c1",
  TICKET_DENY_C2:       "ticket_deny_c2",
  TICKET_DENY_CANCEL:   "ticket_deny_cancel",
  TICKET_DENY_MODAL:        "ticket_deny_modal",
  TICKET_DENY_REASON_INPUT: "ticket_deny_reason_input",
  TICKET_ALERT_ACK:     "ticket_alert_ack",
  // Give Compliment sub-flow custom IDs
  TICKET_COMPLIMENT_TARGET:        "ticket_compliment_target",
  TICKET_COMPLIMENT_USER_SELECT:   "ticket_compliment_user_select",
  TICKET_COMPLIMENT_USER_CONFIRM:  "ticket_compliment_user_confirm",
  TICKET_COMPLIMENT_USER_CANCEL:   "ticket_compliment_user_cancel",
  TICKET_COMPLIMENT_MODAL_GENERAL: "ticket_compliment_modal_general",
  TICKET_COMPLIMENT_MODAL_MEMBER:  "ticket_compliment_modal_member",
  TICKET_COMPLIMENT_MESSAGE_INPUT: "ticket_compliment_message_input",
  // Recruitment Drive Event custom IDs
  RECRUITMENT_UPLOAD_BTN:    "recruitment_upload_btn",
  RECRUITMENT_CONFIRM_BONUS: "recruitment_confirm_bonus",
  RECRUITMENT_INFO_MODAL:        "recruitment_info_modal",
  RECRUITMENT_NAME_INPUT:        "recruitment_name_input",
  RECRUITMENT_JOINED_DISCORD_INPUT: "recruitment_joined_discord_input",
  RECRUITMENT_REMOVE_C1:         "recruitment_remove_c1",
  RECRUITMENT_REMOVE_C2:         "recruitment_remove_c2",
  RECRUITMENT_REMOVE_CANCEL:     "recruitment_remove_cancel",
  // Screenshot verification + Discord-join-bonus double confirm
  RECRUITMENT_VERIFY:            "recruitment_verify",
  RECRUITMENT_BONUS_C1:          "recruitment_bonus_c1",
  // Bot poll custom IDs (payload = poll message ID, extra = option index)
  POLL_VOTE:  "poll_vote",
  POLL_CLOSE: "poll_close",
  RECRUITMENT_BONUS_C2:          "recruitment_bonus_c2",
  RECRUITMENT_BONUS_CANCEL:      "recruitment_bonus_cancel",
  // Staff Alert channel "new screenshot" review tracker
  RECRUITMENT_ALERT_C1:          "recruitment_alert_c1",
  RECRUITMENT_ALERT_C2:          "recruitment_alert_c2",
  RECRUITMENT_ALERT_CANCEL:      "recruitment_alert_cancel",
};

const COLOR = {
  main: 0x2b6cb0,
  warn: 0xd69e2e,
  ok:   0x38a169,
  bad:  0xe53e3e,
  gold: 0xd69e2e,
};

// ================= CLIENT =================
const client = new Client({
  // GuildMembers and MessageContent are both privileged intents — each one must be
  // enabled in the Developer Portal (Bot tab -> Privileged Gateway Intents).
  //
  // MessageContent is required so the bot can actually see `message.content`
  // (and `message.attachments`) on normal guild messages — e.g. the `!lvl` /
  // `!kc` / `!pets` / `!log` stat commands in the OSRS stats channel. Without
  // it, Discord silently strips content from any guild message that doesn't
  // @-mention the bot and isn't a DM, which made those commands look like
  // the bot was just ignoring them.
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Channel],
});

function getSupabase() {
  if (config.supabase) return config.supabase;
  if (SUPABASE_URL && SUPABASE_KEY) {
    if (typeof globalThis.WebSocket === "undefined") {
      try {
        globalThis.WebSocket = require("ws");
      } catch {}
    }
    config.supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false },
      realtime: globalThis.WebSocket ? { transport: globalThis.WebSocket } : undefined,
    });
    return config.supabase;
  }
  return null;
}

// ================= HELPERS =================
function validateRsn(raw) {
  const name = String(raw ?? "").trim();
  if (!name) {
    return { ok: false, error: "You didn't enter a username." };
  }
  if (name.length > RSN_MAX_LENGTH) {
    return { ok: false, error: `In-game usernames can't be longer than ${RSN_MAX_LENGTH} characters (you entered ${name.length}).` };
  }
  if (!RSN_PATTERN.test(name)) {
    return { ok: false, error: "Usernames can only contain letters, numbers, spaces, hyphens (-) and underscores (_)." };
  }
  return { ok: true, name };
}

const encodeName = (name) => Buffer.from(String(name ?? ""), "utf8").toString("base64url");
const decodeName = (b64) => Buffer.from(String(b64 ?? ""), "base64url").toString("utf8");

function messageHasButton(message, customIds) {
  return (message.components || []).some((row) =>
    (row.components || []).some((c) => customIds.includes(c.customId))
  );
}

function messageHasStartButton(message) {
  return messageHasButton(message, [ID.START]);
}

function isPingFor(message, userId) {
  return (
    message.author?.id === client.user?.id &&
    typeof message.content === "string" &&
    message.content.includes(`<@${userId}>`) &&
    !messageHasStartButton(message)
  );
}

async function getChannelById(channelId, label = "Channel") {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.error(`[${label}] Channel ${channelId} not found or not text-based.`);
    return null;
  }
  return channel;
}

// Like getChannelById, but for categories/voice channels that aren't text-based
// (getChannelById intentionally rejects those so text-only code never gets one
// handed to it by mistake).
async function getAnyChannelById(channelId, label = "Channel") {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel) {
    console.error(`[${label}] Channel ${channelId} not found.`);
    return null;
  }
  return channel;
}

const getOnboardingChannel = () => getChannelById(ONBOARDING_CHANNEL_ID, "Onboarding");
const getStaffAlertChannel = () => getChannelById(STAFF_ALERT_CHANNEL_ID, "StaffAlert");
const getRankListChannel   = () => getChannelById(RANK_LIST_CHANNEL_ID, "RankList");
const getRankLogChannel    = () => getChannelById(RANK_LOG_CHANNEL_ID, "RankLog");
const getWeeklyRecapChannel = () => getChannelById(WEEKLY_RECAP_CHANNEL_ID, "WeeklyRecap");
// Same channel as the Weekly Recap (1546413698979995678) — it doubles as the
// clan's general public announcements channel, which is also where a
// Rank-Up congratulations post belongs.
const getClanAnnouncementsChannel = () => getChannelById(WEEKLY_RECAP_CHANNEL_ID, "ClanAnnouncements");

// Collect up to `pages` x 100 recent messages (newest first).
async function fetchRecentMessages(channel, pages) {
  const all = [];
  let before;
  for (let i = 0; i < pages; i++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch || batch.size === 0) break;
    all.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  return all;
}

// ================= RANKING MATH & DATE HELPERS =================
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function pad2(n) {
  return String(n).padStart(2, "0");
}

// Parses ISO dates (YYYY-MM-DD), OSRS dates (18-Oct-2026 / 18 Oct 2026), or US dates (MM/DD/YYYY)
// into a normalized YYYY-MM-DD string and UTC midnight timestamp.
function parseJoinedDate(raw) {
  if (!raw) return null;
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    const y = raw.getUTCFullYear();
    const m = raw.getUTCMonth() + 1;
    const d = raw.getUTCDate();
    return {
      iso: `${y}-${pad2(m)}-${pad2(d)}`,
      utcMs: Date.UTC(y, m - 1, d),
    };
  }

  const str = String(raw).trim();
  if (!str) return null;

  // 1. YYYY-MM-DD (or ISO timestamp starting with YYYY-MM-DD)
  const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const utcMs = Date.UTC(y, m - 1, d);
    if (!isNaN(utcMs)) return { iso: `${y}-${pad2(m)}-${pad2(d)}`, utcMs };
  }

  // 2. OSRS in-game format: DD-Mon-YYYY or DD Mon YYYY (e.g. "18-Oct-2026")
  const osrsMatch = str.match(/^(\d{1,2})[\s/-]([A-Za-z]+)[\s/-](\d{4})$/);
  if (osrsMatch) {
    const d = Number(osrsMatch[1]);
    const m = MONTH_MAP[osrsMatch[2].toLowerCase()];
    const y = Number(osrsMatch[3]);
    if (m) {
      const utcMs = Date.UTC(y, m - 1, d);
      if (!isNaN(utcMs)) return { iso: `${y}-${pad2(m)}-${pad2(d)}`, utcMs };
    }
  }

  // 3. MM/DD/YYYY
  const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slashMatch) {
    const m = Number(slashMatch[1]);
    const d = Number(slashMatch[2]);
    const y = Number(slashMatch[3]);
    const utcMs = Date.UTC(y, m - 1, d);
    if (!isNaN(utcMs)) return { iso: `${y}-${pad2(m)}-${pad2(d)}`, utcMs };
  }

  // Fallback Date.parse
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getUTCFullYear();
    const m = parsed.getUTCMonth() + 1;
    const d = parsed.getUTCDate();
    return {
      iso: `${y}-${pad2(m)}-${pad2(d)}`,
      utcMs: Date.UTC(y, m - 1, d),
    };
  }

  return null;
}

function getRankForXp(xp) {
  const numericXp = Number(xp) || 0;
  let current = RANK_TIERS[0];
  for (const tier of RANK_TIERS) {
    if (numericXp >= tier.xpNeeded) {
      current = tier;
    } else {
      break;
    }
  }
  return current;
}

function getNextRankTier(rankName) {
  const idx = getRankIndex(rankName);
  if (idx < 0 || idx >= RANK_TIERS.length - 1) return null;
  return RANK_TIERS[idx + 1];
}

function getRankIndex(rankName) {
  if (!rankName) return 0;
  const lower = String(rankName).trim().toLowerCase();
  const idx = RANK_TIERS.findIndex((t) => t.name.toLowerCase() === lower);
  return idx === -1 ? 0 : idx;
}

function getRankEmoji(rankName) {
  const tier = RANK_TIERS[getRankIndex(rankName)];
  return tier?.emoji || "";
}

function formatRankName(rankName, bold = true) {
  const tier = RANK_TIERS[getRankIndex(rankName)];
  const name = tier?.name || String(rankName || "Bronze");
  const emoji = tier?.emoji ? `${tier.emoji} ` : "";
  return bold ? `${emoji}**${name}**` : `${emoji}${name}`;
}

function formatMultiplier(mult) {
  return mult === null || mult === undefined ? "n/a" : `${mult}x`;
}

// ── Rank progress display ────────────────────────────────────────────────────
// The member list deliberately does NOT print a rank multiplier.
//
// Rank is now the sum of two independent XP streams: `tenure_xp` (replayed from
// the join date, and the only stream that ever applies a multiplier) and
// `bonus_xp` (flat Honour Marks quest XP, never multiplied). Because both feed
// the displayed rank, a member CAN rank up above their tenure tier — but their
// tenure awards still use the tenure-tier multiplier. Printing "Ruby (3x)" next
// to a member who is actually earning 2.5x on their weekly was a lie the embed
// could never fix.
//
// So we drop the multiplier from the member line entirely and show distance to
// the next rank instead. That is both accurate and the thing that actually
// motivates: a 100 XP quest visibly moves the bar.
const RANK_PROGRESS_SEGMENTS = 10;

function buildRankProgressBar(xp, nextTier) {
  const currentTier = getRankForXp(xp);
  if (!nextTier) return "▰".repeat(RANK_PROGRESS_SEGMENTS);

  const span = nextTier.xpNeeded - currentTier.xpNeeded;
  const into = Math.max(0, (Number(xp) || 0) - currentTier.xpNeeded);
  const ratio = span > 0 ? Math.min(1, into / span) : 1;
  const filled = Math.min(
    RANK_PROGRESS_SEGMENTS,
    Math.max(0, Math.round(ratio * RANK_PROGRESS_SEGMENTS))
  );
  return "▰".repeat(filled) + "▱".repeat(RANK_PROGRESS_SEGMENTS - filled);
}

/** e.g. `▰▰▰▱▱▱▱▱▱▱ 26% → Onyx (39,950 XP)` */
function formatRankProgress(xp, nextTierOverride = null) {
  const numericXp = Number(xp) || 0;
  const tier = getRankForXp(numericXp);
  const next = nextTierOverride || getNextRankTier(tier.name);

  if (!next) {
    return "▰▰▰▰▰▰▰▰▰▰ **Max rank reached**";
  }

  const span = next.xpNeeded - tier.xpNeeded;
  const into = Math.max(0, numericXp - tier.xpNeeded);
  const pct = span > 0 ? Math.min(100, Math.floor((into / span) * 100)) : 100;
  const remaining = Math.max(0, next.xpNeeded - numericXp);

  return `${buildRankProgressBar(numericXp, next)} ${pct}% → ${formatRankName(next.name)} (${remaining.toLocaleString()} XP)`;
}

/** Tenure-stream XP for a member row (safe to call before the split is applied). */
function getTenureRankXp(member = {}) {
  const tenureXp = Number(member.tenure_xp);
  const bonusXp = Number(member.bonus_xp) || 0;
  // Legacy rows (and rows written before the split) have no tenure_xp yet —
  // fall back to the stored total so nothing reads as 0 during/after migration.
  return Number.isFinite(tenureXp) && tenureXp > 0
    ? tenureXp
    : Math.max(0, (Number(member.xp) || 0) - bonusXp);
}

/** Total XP is the ONLY place the two streams meet: tenure + bonus. */
function getTotalRankXp(member = {}) {
  return getTenureRankXp(member) + (Number(member.bonus_xp) || 0);
}

function formatTenureDuration(days) {
  const d = Math.max(0, Math.floor(Number(days) || 0));
  const years = Math.floor(d / 365);
  const months = Math.floor((d % 365) / 30);
  const remDays = d - years * 365 - months * 30;
  const parts = [];
  if (years > 0) parts.push(`${years}y`);
  if (months > 0) parts.push(`${months}m`);
  if (remDays > 0 || parts.length === 0) parts.push(`${remDays}d`);
  const short = parts.join(" ");
  const total = `${d}d`;
  // Avoid "17d (17d)" for anything under a month — the two halves matched.
  return short === total ? total : `${short} (${total})`;
}

/**
 * Simulates a member's tenure day-by-day from `joinedDate` up to `asOfDate`.
 * Awards Weekly (every 7 days), Monthly (every 30 days), and Yearly (every 365 days) XP
 * using the progressive rank multiplier as they cross each rank threshold.
 */
function calculateTenureProgression(joinedDate, asOfDate = new Date(), prevAwards = {}) {
  const joined = parseJoinedDate(joinedDate);
  const asOf = parseJoinedDate(asOfDate) || parseJoinedDate(new Date());
  if (!joined || !asOf) {
    return {
      totalDays: 0,
      xp: 0,
      eligibleRank: RANK_TIERS[0],
      weeksAwarded: 0,
      monthsAwarded: 0,
      yearsAwarded: 0,
      newEvents: [],
    };
  }

  const totalDays = Math.max(0, Math.floor((asOf.utcMs - joined.utcMs) / MS_PER_DAY));
  const prevWeeks = Number(prevAwards.weeks_awarded ?? prevAwards.weeksAwarded ?? 0);
  const prevMonths = Number(prevAwards.months_awarded ?? prevAwards.monthsAwarded ?? 0);
  const prevYears = Number(prevAwards.years_awarded ?? prevAwards.yearsAwarded ?? 0);

  let xp = 0;
  const newEvents = [];

  for (let day = 1; day <= totalDays; day++) {
    const milestoneDateIso = new Date(joined.utcMs + day * MS_PER_DAY).toISOString().slice(0, 10);

    // 1. Weekly milestone (every 7 days)
    if (day % 7 === 0) {
      const weekIndex = day / 7;
      const rankBefore = getRankForXp(xp);
      const mult = rankBefore.multiplier ?? 4;
      const xpGained = Math.round(WEEKLY_BASE_XP * mult);
      xp += xpGained;
      const rankAfter = getRankForXp(xp);

      if (weekIndex > prevWeeks) {
        newEvents.push({
          type: "weekly",
          index: weekIndex,
          day,
          date: milestoneDateIso,
          xpGained,
          multiplier: mult,
          rankBefore: rankBefore.name,
          rankAfter: rankAfter.name,
          totalXpAfter: xp,
          reason: `Week #${weekIndex} clan tenure (${WEEKLY_BASE_XP.toLocaleString()} base × ${mult}x ${formatRankName(rankBefore.name)})`,
        });
      }
    }

    // 2. Monthly milestone (every 30 days)
    if (day % 30 === 0) {
      const monthIndex = day / 30;
      const rankBefore = getRankForXp(xp);
      const mult = config.multiplyMonthlyYearly ? (rankBefore.multiplier ?? 4) : 1;
      const xpGained = Math.round(MONTHLY_BASE_XP * mult);
      xp += xpGained;
      const rankAfter = getRankForXp(xp);

      if (monthIndex > prevMonths) {
        newEvents.push({
          type: "monthly",
          index: monthIndex,
          day,
          date: milestoneDateIso,
          xpGained,
          multiplier: mult,
          rankBefore: rankBefore.name,
          rankAfter: rankAfter.name,
          totalXpAfter: xp,
          reason: config.multiplyMonthlyYearly
            ? `Month #${monthIndex} clan tenure (${MONTHLY_BASE_XP.toLocaleString()} base × ${mult}x ${formatRankName(rankBefore.name)})`
            : `Month #${monthIndex} clan tenure bonus (+${MONTHLY_BASE_XP.toLocaleString()} XP)`,
        });
      }
    }

    // 3. Yearly milestone (every 365 days)
    if (day % 365 === 0) {
      const yearIndex = day / 365;
      const rankBefore = getRankForXp(xp);
      const mult = config.multiplyMonthlyYearly ? (rankBefore.multiplier ?? 4) : 1;
      const xpGained = Math.round(YEARLY_BASE_XP * mult);
      xp += xpGained;
      const rankAfter = getRankForXp(xp);

      if (yearIndex > prevYears) {
        newEvents.push({
          type: "yearly",
          index: yearIndex,
          day,
          date: milestoneDateIso,
          xpGained,
          multiplier: mult,
          rankBefore: rankBefore.name,
          rankAfter: rankAfter.name,
          totalXpAfter: xp,
          reason: config.multiplyMonthlyYearly
            ? `Year #${yearIndex} clan tenure (${YEARLY_BASE_XP.toLocaleString()} base × ${mult}x ${formatRankName(rankBefore.name)})`
            : `Year #${yearIndex} clan anniversary bonus (+${YEARLY_BASE_XP.toLocaleString()} XP)`,
        });
      }
    }
  }

  const eligibleRank = getRankForXp(xp);
  return {
    totalDays,
    xp,
    eligibleRank,
    weeksAwarded: Math.floor(totalDays / 7),
    monthsAwarded: Math.floor(totalDays / 30),
    yearsAwarded: Math.floor(totalDays / 365),
    newEvents,
  };
}

// ================= PERMANENT EMBEDS (ONBOARDING & ORIENTATION) =================
function buildPermanentMessage() {
  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("Welcome — Set Your Server Nickname")
    .setDescription(
      "To get started, your server nickname must match your **exact in-game username**. " +
      "Setting it for the first time **unlocks access to the rest of the Discord** — until then, you can only see this channel and Contact Us.\n\n" +
      "Click the button below, type your in-game username, and confirm it. " +
      "Double-check your spelling — no extra characters, no typos.\n\n" +
      "**Changed your in-game name?** Come back to this channel and update your nickname again. Your existing Rank XP and tenure follow your linked clan record. If the new name already has a separate record, contact staff to resolve it safely."
    );

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(ID.START)
      .setLabel("Update Server Nickname")
      .setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row] };
}

// Makes sure exactly one copy of a permanent embed exists in a channel.
// Stateless: it is found by its button custom IDs.
async function ensureEmbedMessage({ channelId, label, buttonIds, payload, what }) {
  const channel = await getChannelById(channelId, label);
  if (!channel) return;

  const recent = await fetchRecentMessages(channel, SCAN_PAGES_PERMANENT);
  const existing = recent.filter((m) => m.author?.id === client.user.id && messageHasButton(m, buttonIds));

  if (existing.length === 0) {
    await channel.send(payload);
    console.log(`[${label}] Posted ${what}.`);
    return;
  }

  // Keep the newest, refresh its content, remove any accidental duplicates.
  const [keep, ...dupes] = existing;
  await keep.edit(payload).catch((e) => console.warn(`[${label}] Could not refresh ${what}:`, e.message));
  for (const d of dupes) {
    await d.delete().catch(() => {});
  }
  console.log(`[${label}] ${what} present${dupes.length ? ` (removed ${dupes.length} duplicate(s))` : ""}.`);
}

async function ensurePermanentMessage() {
  return ensureEmbedMessage({
    channelId: ONBOARDING_CHANNEL_ID,
    label: "Onboarding",
    buttonIds: [ID.START],
    payload: buildPermanentMessage(),
    what: "permanent nickname embed",
  });
}

// ================= ORIENTATION EMBED =================
function buildOrientationMessage() {
  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("Leadership & Staff Orientation")
    .setDescription(
      "Please read this through, then press the button for your role to confirm you understand and accept your responsibilities.\n\n" +
      "**Chain of Command**\n" +
      "Owners > Leaders > Staff > Jr. Staff\n\n" +
      "Everyone should know who is responsible for what. This structure keeps questions and problems in the right hands, " +
      "so no one ends up handling a constant stream of requests alone. Staff and Jr. Staff are the first point of contact " +
      "for clan members. If something needs to go further up, Staff or Jr. Staff are the ones who bring it to the Leaders."
    )
    .addFields(
      {
        name: "Leaders",
        value:
          "Leaders keep the clan running smoothly and make the core decisions that shape its direction. " +
          "They interview candidates and carry out every promotion to Staff and Jr. Staff. " +
          "When a major issue is beyond what Staff or Jr. Staff can handle, Leaders use their own judgment to resolve it, " +
          "and only Owners can overrule a Leader's decision. " +
          "If you'd like to help shape the clan's future and growth, you're welcome to ask about becoming a Leader.",
      },
      {
        name: "Staff / Jr. Staff",
        value:
          "Staff and Jr. Staff handle the clan's day-to-day work. " +
          "Staff make sure Jr. Staff get the training they need to become full Staff, keep recruitment going, " +
          "and keep the clan chat and Discord relaxed and fun. " +
          "Both should be ready to answer questions and step in when problems come up. " +
          "Staff can remove members from the clan at their discretion; if no Staff or Leaders are online, " +
          "Jr. Staff can make recommendations on how to handle an issue. " +
          "Staff also interview anyone interested in becoming Jr. Staff and working toward Leader or Co-Owner, " +
          "and are free to host events as often as they like to keep the clan engaged.",
      }
    )
    .setFooter({ text: "Only the button matching your current role will work. Accepting never removes any of your existing roles." });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(ID.ORIENT_LEADER).setLabel("I Accept Leader Role").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(ID.ORIENT_STAFF).setLabel("I Accept Staff/Jr. Staff Role").setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row] };
}

async function ensureOrientationMessage() {
  return ensureEmbedMessage({
    channelId: ORIENTATION_CHANNEL_ID,
    label: "Orientation",
    buttonIds: [ID.ORIENT_LEADER, ID.ORIENT_STAFF],
    payload: buildOrientationMessage(),
    what: "orientation embed",
  });
}

// ================= TICKETING SYSTEM =================
// A permanent dropdown panel in the Contact Us channel lets a member pick a
// reason to reach out. After they confirm their pick, a private ticket
// channel is created under TICKET_CATEGORY_ID, visible only to the member
// and whichever roles are allowed to see that ticket type (TICKET_TYPES).
//
// Ticket state (who opened it, which type, when) is stored in the channel's
// topic as a small JSON blob rather than in a database — the channel itself
// is the only place that state needs to live, and it disappears exactly when
// the ticket does.
const TICKET_TOPIC_PREFIX = "HEIMDALL_TICKET::";

function encodeTicketTopic(data) {
  return `${TICKET_TOPIC_PREFIX}${JSON.stringify(data)}`;
}

function decodeTicketTopic(topic) {
  if (typeof topic !== "string" || !topic.startsWith(TICKET_TOPIC_PREFIX)) return null;
  try {
    const parsed = JSON.parse(topic.slice(TICKET_TOPIC_PREFIX.length));
    if (!parsed || typeof parsed !== "object" || !parsed.type || !parsed.openerId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function slugifyForChannelName(text) {
  const slug = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
  return slug || "member";
}

const TICKET_CHANNEL_NAME_SLUGS = {
  help: "help",
  report_member: "member-report",
  report_staff: "staff-report",
  apply_staff: "staff-app",
};

function buildTicketChannelName(type, user) {
  const typeSlug = TICKET_CHANNEL_NAME_SLUGS[type.key] || "ticket";
  const userSlug = slugifyForChannelName(user?.username || user?.tag || user?.id);
  return `ticket-${typeSlug}-${userSlug}`.slice(0, 90);
}

async function findOpenTicketChannel(guild, openerId, typeKey) {
  const channels = await guild.channels.fetch().catch(() => guild.channels.cache);
  for (const ch of channels.values()) {
    if (!ch || ch.parentId !== TICKET_CATEGORY_ID) continue;
    const meta = decodeTicketTopic(ch.topic);
    if (meta && meta.openerId === openerId && meta.type === typeKey) return ch;
  }
  return null;
}

function buildTicketPermissionOverwrites(guild, type, openerId) {
  const viewPerms = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
  ];

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }, // @everyone
    { id: openerId, allow: viewPerms },
  ];

  for (const roleId of type.allowedRoleIds) {
    overwrites.push({ id: roleId, allow: [...viewPerms, PermissionFlagsBits.ManageMessages] });
  }

  if (client.user?.id) {
    overwrites.push({
      id: client.user.id,
      allow: [...viewPerms, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages],
    });
  }

  return overwrites;
}

// ---- Permanent ticket panel (dropdown) ----
function buildTicketPanelMessage() {
  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("Contact Us")
    .setDescription(
      "Need something from Leadership or Staff? Pick the option below that best matches why you're reaching out, " +
      "confirm your choice, and a private ticket channel will be created just for you.\n\n" +
      "Only you and the roles who need to see that type of ticket will be able to see the channel."
    )
    .addFields(
      TICKET_TYPE_ORDER.map((key) => ({
        name: TICKET_TYPES[key].label,
        value: TICKET_TYPES[key].selectDescription,
      }))
    )
    .setFooter({ text: "Odinheim • Contact Us" });

  const select = new StringSelectMenuBuilder()
    .setCustomId(ID.TICKET_SELECT)
    .setPlaceholder("Select a reason for contacting us...")
    .addOptions(
      TICKET_TYPE_ORDER.map((key) => ({
        label: TICKET_TYPES[key].label,
        description: TICKET_TYPES[key].selectDescription,
        value: key,
      }))
    );

  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(select)] };
}

async function ensureTicketPanelMessage() {
  return ensureEmbedMessage({
    channelId: TICKET_CONTACT_CHANNEL_ID,
    label: "Tickets",
    buttonIds: [ID.TICKET_SELECT],
    payload: buildTicketPanelMessage(),
    what: "ticket panel embed",
  });
}

// ---- In-ticket opening message ----
function buildTicketOpeningMessage(type, openerId) {
  const lines = [`Opened by <@${openerId}>.`, ""];

  if (type.isApplication) {
    lines.push("Please answer the following questions. Try to be as honest and detailed as possible:", "");
    STAFF_APPLICATION_QUESTIONS.forEach((q, i) => lines.push(`**${i + 1}. ${q}**`));
  } else {
    lines.push(type.instructions);
  }

  const embed = new EmbedBuilder()
    .setColor(type.isApplication ? COLOR.gold : COLOR.main)
    .setTitle(type.label)
    .setDescription(lines.join("\n"))
    .setFooter({ text: "Odinheim Ticket System" })
    .setTimestamp();

  const components = [];
  if (type.isApplication) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(ID.TICKET_ACCEPT_C1).setLabel("Accept Application").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(ID.TICKET_DENY_C1).setLabel("Deny Application").setStyle(ButtonStyle.Secondary)
      )
    );
  }
  components.push(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(ID.TICKET_CLOSE_C1).setLabel("Close Ticket").setStyle(ButtonStyle.Danger)
    )
  );

  return { embeds: [embed], components };
}

// ---- Ticket-open alert (single confirmation, auto-deletes on click) ----
async function sendTicketOpenAlert(type, user, channel) {
  const alertChannel = await getStaffAlertChannel();
  if (!alertChannel) return;

  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("New Ticket Opened")
    .setDescription(`**${user.tag}** opened a **${type.label}** ticket: ${channel}`)
    .setFooter({ text: "Click Acknowledge to dismiss this alert." });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(ID.TICKET_ALERT_ACK).setLabel("Acknowledge").setStyle(ButtonStyle.Primary)
  );

  await alertChannel.send({ embeds: [embed], components: [row] }).catch((e) =>
    console.warn("[Tickets] Could not send ticket-open alert:", e.message)
  );
}

async function onTicketAlertAck(interaction) {
  await interaction.deferUpdate().catch(() => {});
  await interaction.message?.delete().catch((e) => console.warn("[Tickets] Could not delete ticket alert:", e.message));
}

// ---- Dropdown selection -> single confirmation -> channel creation ----
async function onTicketSelect(interaction) {
  const typeKey = interaction.values?.[0];
  const type = TICKET_TYPES[typeKey];
  if (!type) {
    return interaction.reply({ content: "That option isn't valid. Please try again.", flags: MessageFlags.Ephemeral });
  }

  // Compliments have their own multi-step flow (who it's for, then the
  // message) instead of the plain Confirm/Cancel used by the other types.
  if (type.isCompliment) {
    return onComplimentTypeSelected(interaction);
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("Confirm Your Ticket")
    .setDescription(
      `You selected **${type.label}**.\n\n` +
      "Click **Confirm** to open a private ticket channel, or **Cancel** to pick something else."
    );

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${ID.TICKET_CONFIRM}:${typeKey}`).setLabel("Confirm").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(ID.TICKET_CANCEL).setLabel("Cancel").setStyle(ButtonStyle.Danger)
  );

  return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
}

// ---- Give Compliment sub-flow ----
// Give Compliment -> General Clan / Specific Member -> (Specific Member only:
// pick + confirm a member) -> a modal asking what the compliment is about ->
// the compliment is posted in a brand-new private channel, THEN (only once
// the message is already there) the Clan Member role (and, for a specific
// member, that member) are pinged.
function buildComplimentUserSelectMessage({ warning = null } = {}) {
  const embed = new EmbedBuilder()
    .setColor(warning ? COLOR.bad : COLOR.warn)
    .setTitle("Pick a Member to Compliment")
    .setDescription(
      (warning ? `${warning}\n\n` : "") +
      "Use the menu below to pick the member you'd like to compliment. They need to have the Clan Member role."
    );

  const select = new UserSelectMenuBuilder()
    .setCustomId(ID.TICKET_COMPLIMENT_USER_SELECT)
    .setPlaceholder("Select a clan member...");

  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(select)] };
}

async function onComplimentTypeSelected(interaction) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("Give a Compliment")
    .setDescription("Who would you like to compliment?");

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${ID.TICKET_COMPLIMENT_TARGET}:general`).setLabel("General Clan").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`${ID.TICKET_COMPLIMENT_TARGET}:member`).setLabel("Specific Member").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(ID.TICKET_CANCEL).setLabel("Cancel").setStyle(ButtonStyle.Danger)
  );

  return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
}

function buildComplimentModal(kind, targetUserId = null) {
  const customId = kind === "general" ? ID.TICKET_COMPLIMENT_MODAL_GENERAL : `${ID.TICKET_COMPLIMENT_MODAL_MEMBER}:${targetUserId}`;
  const modal = new ModalBuilder()
    .setCustomId(customId)
    .setTitle(kind === "general" ? "Compliment the Clan" : "Compliment a Member");

  const input = new TextInputBuilder()
    .setCustomId(ID.TICKET_COMPLIMENT_MESSAGE_INPUT)
    .setLabel("What would you like to say?")
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(1)
    .setMaxLength(1500)
    .setRequired(true)
    .setPlaceholder("Explain what the compliment is about and who it's for.");

  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}

async function onTicketComplimentTarget(interaction, kind) {
  if (kind === "general") {
    return interaction.showModal(buildComplimentModal("general"));
  }
  if (kind === "member") {
    return interaction.update(buildComplimentUserSelectMessage());
  }
  return interaction.reply({ content: "That option isn't valid. Please try again.", flags: MessageFlags.Ephemeral });
}

async function onTicketComplimentUserSelect(interaction) {
  const targetUserId = interaction.values?.[0];
  if (!targetUserId) {
    return interaction.update(buildComplimentUserSelectMessage({ warning: "Please pick a member." }));
  }

  const targetMember = await interaction.guild.members.fetch(targetUserId).catch(() => null);
  if (!targetMember || !memberHasRole(targetMember, CLAN_MEMBER_ROLE_ID)) {
    return interaction.update(buildComplimentUserSelectMessage({ warning: "That member doesn't have the Clan Member role." }));
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("Confirm Your Selection")
    .setDescription(`You selected <@${targetUserId}>. Is this correct?`);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${ID.TICKET_COMPLIMENT_USER_CONFIRM}:${targetUserId}`).setLabel("Confirm").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(ID.TICKET_COMPLIMENT_USER_CANCEL).setLabel("Pick Someone Else").setStyle(ButtonStyle.Secondary)
  );

  return interaction.update({ embeds: [embed], components: [row] });
}

async function onTicketComplimentUserCancel(interaction) {
  return interaction.update(buildComplimentUserSelectMessage());
}

async function onTicketComplimentUserConfirm(interaction, targetUserId) {
  return interaction.showModal(buildComplimentModal("member", targetUserId));
}

function buildComplimentChannelName(kind, user) {
  const slug = slugifyForChannelName(user?.username || user?.tag || user?.id);
  return `compliment-${kind}-${slug}`.slice(0, 90);
}

function buildComplimentPermissionOverwrites(guild, extraUserIds = []) {
  const viewPerms = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
  ];

  const overwrites = [
    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }, // @everyone
    { id: CLAN_MEMBER_ROLE_ID, allow: viewPerms }, // Visible to every Clan Member, not just staff
  ];

  for (const userId of extraUserIds) {
    if (!overwrites.some((o) => o.id === userId)) {
      overwrites.push({ id: userId, allow: viewPerms });
    }
  }

  if (client.user?.id) {
    overwrites.push({
      id: client.user.id,
      allow: [...viewPerms, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages],
    });
  }

  return overwrites;
}

function buildComplimentEmbed({ giverId, kind, targetId, message }) {
  const isGeneral = kind === "general";
  return new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle(isGeneral ? "A Compliment for the Whole Clan" : "A Compliment for a Clan Member")
    .addFields(
      { name: "From", value: `<@${giverId}>`, inline: true },
      { name: "About", value: isGeneral ? "The whole clan" : `<@${targetId}>`, inline: true }
    )
    .addFields({ name: "Message", value: message.slice(0, 1024) })
    .addFields({
      name: "Thank You",
      value: `Thank you <@${giverId}> for taking the time to share this — we appreciate you just as much!`,
    })
    .setFooter({ text: "Odinheim Ticket System" })
    .setTimestamp();
}

async function createComplimentTicket(interaction, { kind, targetId, message }) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const guild = interaction.guild;
  const extraUserIds = [interaction.user.id];
  if (targetId) extraUserIds.push(targetId);

  let channel;
  try {
    channel = await guild.channels.create({
      name: buildComplimentChannelName(kind, interaction.user),
      type: ChannelType.GuildText,
      parent: TICKET_CATEGORY_ID,
      topic: encodeTicketTopic({
        type: "compliment",
        complimentKind: kind,
        openerId: interaction.user.id,
        openerTag: interaction.user.tag,
        targetId: targetId || null,
        openedAt: Date.now(),
      }),
      permissionOverwrites: buildComplimentPermissionOverwrites(guild, extraUserIds),
      reason: `Compliment ticket opened by ${interaction.user.tag}`,
    });
  } catch (err) {
    console.error(`[Tickets] Could not create compliment channel for ${interaction.user.id}:`, err.message);
    return interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("I couldn't share this")
          .setDescription("Something went wrong creating the channel. Please try again."),
      ],
    });
  }

  // Post the compliment itself first — no pings yet, so the content is
  // already there by the time anyone's notification brings them in.
  await channel
    .send({
      embeds: [buildComplimentEmbed({ giverId: interaction.user.id, kind, targetId, message })],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(ID.TICKET_CLOSE_C1).setLabel("Close Ticket").setStyle(ButtonStyle.Danger)
        ),
      ],
    })
    .catch((e) => console.warn("[Tickets] Could not post compliment message:", e.message));

  const pingContent =
    kind === "general"
      ? `<@&${CLAN_MEMBER_ROLE_ID}> a new compliment for the clan was just shared above!`
      : `<@&${CLAN_MEMBER_ROLE_ID}> <@${targetId}> you just received a compliment above!`;
  await channel.send({ content: pingContent }).catch((e) => console.warn("[Tickets] Could not send compliment ping:", e.message));

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.ok)
        .setTitle("Compliment Shared")
        .setDescription(`Thank you for sharing that — it's posted here: ${channel}`),
    ],
  });
}

async function onTicketComplimentModalGeneral(interaction) {
  const message = interaction.fields.getTextInputValue(ID.TICKET_COMPLIMENT_MESSAGE_INPUT);
  await createComplimentTicket(interaction, { kind: "general", targetId: null, message });
}

async function onTicketComplimentModalMember(interaction, targetUserId) {
  const message = interaction.fields.getTextInputValue(ID.TICKET_COMPLIMENT_MESSAGE_INPUT);

  // Re-check at submit time in case the role changed between confirming and submitting.
  const targetMember = await interaction.guild.members.fetch(targetUserId).catch(() => null);
  if (!targetMember || !memberHasRole(targetMember, CLAN_MEMBER_ROLE_ID)) {
    return interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("Couldn't Create Compliment")
          .setDescription("That member no longer has the Clan Member role. Please start over from the ticket panel."),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  await createComplimentTicket(interaction, { kind: "member", targetId: targetUserId, message });
}

async function onTicketCancel(interaction) {
  return interaction.update({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.warn)
        .setTitle("Cancelled")
        .setDescription("No ticket was created. Use the dropdown in the ticket panel whenever you're ready."),
    ],
    components: [],
  });
}

async function onTicketConfirm(interaction, typeKey) {
  const type = TICKET_TYPES[typeKey];
  if (!type) {
    return interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("Something went wrong")
          .setDescription("That ticket type is no longer valid. Please pick again from the ticket panel."),
      ],
      components: [],
    });
  }

  await interaction.deferUpdate();

  const guild = interaction.guild;
  const existing = await findOpenTicketChannel(guild, interaction.user.id, typeKey).catch(() => null);
  if (existing) {
    return interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.warn)
          .setTitle("You already have a ticket open")
          .setDescription(`You already have an open **${type.label}** ticket: ${existing}.`),
      ],
      components: [],
    });
  }

  let channel;
  try {
    channel = await guild.channels.create({
      name: buildTicketChannelName(type, interaction.user),
      type: ChannelType.GuildText,
      parent: TICKET_CATEGORY_ID,
      topic: encodeTicketTopic({
        type: typeKey,
        openerId: interaction.user.id,
        openerTag: interaction.user.tag,
        openedAt: Date.now(),
      }),
      permissionOverwrites: buildTicketPermissionOverwrites(guild, type, interaction.user.id),
      reason: `Ticket opened by ${interaction.user.tag} (${type.label})`,
    });
  } catch (err) {
    console.error(`[Tickets] Could not create ticket channel for ${interaction.user.id}:`, err.message);
    return interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("I couldn't open your ticket")
          .setDescription("Something went wrong creating the channel. Please try again, or reach out to a staff member directly."),
      ],
      components: [],
    });
  }

  await channel
    .send({ content: `<@${interaction.user.id}>`, ...buildTicketOpeningMessage(type, interaction.user.id) })
    .catch((e) => console.warn("[Tickets] Could not post ticket opening message:", e.message));

  await sendTicketOpenAlert(type, interaction.user, channel);

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.ok)
        .setTitle("Ticket Created")
        .setDescription(`Your ticket has been created: ${channel}`),
    ],
    components: [],
  });
}

// ---- Close / Accept / Deny authorization ----
function isTicketParticipant(member, meta) {
  if (!member || !meta) return false;
  if (member.id === meta.openerId) return true;
  return hasAnyRole(member, [CO_OWNER_ROLE_ID, LEADER_ROLE_ID, STAFF_ROLE_ID, JR_STAFF_ROLE_ID]);
}

function isTicketDecisionMaker(member, meta) {
  if (!member || !meta) return false;
  if (member.id === meta.openerId) return false; // Applicants can't decide their own application
  return hasAnyRole(member, [CO_OWNER_ROLE_ID, LEADER_ROLE_ID, STAFF_ROLE_ID, JR_STAFF_ROLE_ID]);
}

function ticketNotFoundEmbed() {
  return new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("Something went wrong")
    .setDescription("This doesn't look like an active ticket channel anymore.");
}

function ticketNotAllowedEmbed() {
  return new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("This isn't available to you")
    .setDescription("You don't have permission to do that in this ticket.");
}

// ---- Transcript generation & shared closing logic ----
async function buildChannelTranscript(channel) {
  const allMessages = [];
  let before;
  // Ticket channels are expected to be short-lived, but cap pagination at
  // 200 pages (20,000 messages) as a sane upper bound against an abused channel.
  for (let i = 0; i < 200; i++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch || batch.size === 0) break;
    allMessages.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  allMessages.reverse(); // oldest first

  if (allMessages.length === 0) return "(No messages were sent in this ticket.)";

  return allMessages
    .map((m) => {
      const ts = new Date(m.createdTimestamp).toISOString().replace("T", " ").slice(0, 19);
      const author = m.author ? `${m.author.tag} (${m.author.id})` : "Unknown";
      const content = m.content || "";
      const attachments = m.attachments?.size
        ? [...m.attachments.values()].map((a) => `[attachment: ${a.url}]`).join(" ")
        : "";
      return `[${ts}] ${author}: ${content}${attachments ? ` ${attachments}` : ""}`.trim();
    })
    .join("\n");
}

async function finalizeTicketClosure(channel, meta, closerUser, options = {}) {
  const type = TICKET_TYPES[meta.type] || { label: "Ticket" };
  const transcriptBody = await buildChannelTranscript(channel).catch((e) => {
    console.warn("[Tickets] Could not build transcript:", e.message);
    return "(Could not generate transcript.)";
  });

  const header =
    `Ticket Transcript\n` +
    `Channel: #${channel.name} (${channel.id})\n` +
    `Type: ${type.label}\n` +
    `Opened by: ${meta.openerTag || meta.openerId} (${meta.openerId})\n` +
    `Opened at: ${meta.openedAt ? new Date(meta.openedAt).toISOString() : "unknown"}\n` +
    `Closed by: ${closerUser.tag} (${closerUser.id})\n` +
    `Closed at: ${new Date().toISOString()}\n` +
    (options.decision ? `Decision: ${options.decision}\n` : "") +
    (options.reason ? `Reason: ${options.reason}\n` : "") +
    `\n----------------------------------------\n\n`;

  const fullTranscript = header + transcriptBody;
  const fileName = `transcript-${channel.name}.txt`;

  // Post to the transcript log channel
  const transcriptChannel = await getChannelById(TICKET_TRANSCRIPT_CHANNEL_ID, "TicketTranscript");
  if (transcriptChannel) {
    const summaryEmbed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setTitle(`Ticket Closed — ${type.label}`)
      .addFields(
        { name: "Opened By", value: `<@${meta.openerId}>`, inline: true },
        { name: "Closed By", value: `<@${closerUser.id}>`, inline: true },
        { name: "Channel", value: `#${channel.name}`, inline: true }
      );
    if (options.decision) summaryEmbed.addFields({ name: "Decision", value: options.decision, inline: true });
    if (options.reason) summaryEmbed.addFields({ name: "Reason", value: options.reason.slice(0, 1024), inline: false });

    await transcriptChannel
      .send({ embeds: [summaryEmbed], files: [new AttachmentBuilder(Buffer.from(fullTranscript, "utf8"), { name: fileName })] })
      .catch((e) => console.warn("[Tickets] Could not post transcript:", e.message));
  }

  // DM a copy to the member who opened the ticket
  try {
    const openerUser = await client.users.fetch(meta.openerId);
    const dmEmbed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setTitle(`Your Ticket Has Been Closed — ${type.label}`)
      .setDescription(
        `Your **${type.label}** ticket has been closed by **${closerUser.tag}**.` +
        (options.decision ? `\n\n**Decision:** ${options.decision}` : "") +
        (options.reason ? `\n**Reason:** ${options.reason}` : "") +
        `\n\nA full transcript is attached.`
      );
    await openerUser.send({
      embeds: [dmEmbed],
      files: [new AttachmentBuilder(Buffer.from(fullTranscript, "utf8"), { name: fileName })],
    });
  } catch (err) {
    console.warn(`[Tickets] Could not DM transcript to ${meta.openerId}:`, err.message);
  }

  await channel
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.warn)
          .setTitle("Ticket Closed")
          .setDescription("This channel will be deleted in 10 seconds."),
      ],
    })
    .catch(() => {});

  const deleteTimer = setTimeout(async () => {
    await channel.delete("Ticket closed").catch((e) =>
      console.warn(`[Tickets] Could not delete ticket channel ${channel.id}:`, e.message)
    );
  }, TICKET_CLOSE_DELETE_DELAY_MS);
  if (typeof deleteTimer.unref === "function") deleteTimer.unref();
}

// ---- Close Ticket (2-step confirmation) ----
async function onTicketCloseC1(interaction) {
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta) return interaction.reply({ embeds: [ticketNotFoundEmbed()], flags: MessageFlags.Ephemeral });
  if (!isTicketParticipant(interaction.member, meta)) {
    return interaction.reply({ embeds: [ticketNotAllowedEmbed()], flags: MessageFlags.Ephemeral });
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("Confirmation 1 of 2 — Close Ticket")
    .setDescription(
      "Are you sure you want to close this ticket? This will save a transcript, DM it to the member who opened it, " +
      "and delete this channel shortly after."
    );

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(ID.TICKET_CLOSE_C2).setLabel("Yes, Close Ticket (2/2)").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(ID.TICKET_CLOSE_CANCEL).setLabel("No, Go Back").setStyle(ButtonStyle.Secondary)
  );

  return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
}

async function onTicketCloseCancel(interaction) {
  return interaction.update({
    embeds: [new EmbedBuilder().setColor(COLOR.warn).setTitle("Cancelled").setDescription("The ticket was not closed.")],
    components: [],
  });
}

async function onTicketCloseC2(interaction) {
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta) return interaction.update({ embeds: [ticketNotFoundEmbed()], components: [] });
  if (!isTicketParticipant(interaction.member, meta)) {
    return interaction.update({ embeds: [ticketNotAllowedEmbed()], components: [] });
  }

  await interaction.update({
    embeds: [
      new EmbedBuilder().setColor(COLOR.ok).setTitle("Closing Ticket").setDescription("Saving the transcript and closing this ticket..."),
    ],
    components: [],
  });

  await finalizeTicketClosure(interaction.channel, meta, interaction.user, {});
}

// ---- Staff Application: Accept (2-step confirmation) ----
async function onTicketAcceptC1(interaction) {
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta || meta.type !== "apply_staff") return interaction.reply({ embeds: [ticketNotFoundEmbed()], flags: MessageFlags.Ephemeral });
  if (!isTicketDecisionMaker(interaction.member, meta)) {
    return interaction.reply({ embeds: [ticketNotAllowedEmbed()], flags: MessageFlags.Ephemeral });
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.ok)
    .setTitle("Confirmation 1 of 2 — Accept Application")
    .setDescription(`Are you sure you want to accept <@${meta.openerId}>'s staff application? This will grant them the Jr. Staff role.`);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(ID.TICKET_ACCEPT_C2).setLabel("Yes, Accept (2/2)").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(ID.TICKET_ACCEPT_CANCEL).setLabel("No, Go Back").setStyle(ButtonStyle.Secondary)
  );

  return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
}

async function onTicketAcceptCancel(interaction) {
  return interaction.update({
    embeds: [new EmbedBuilder().setColor(COLOR.warn).setTitle("Cancelled").setDescription("No decision was made on this application.")],
    components: [],
  });
}

async function onTicketAcceptC2(interaction) {
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta || meta.type !== "apply_staff") return interaction.update({ embeds: [ticketNotFoundEmbed()], components: [] });
  if (!isTicketDecisionMaker(interaction.member, meta)) {
    return interaction.update({ embeds: [ticketNotAllowedEmbed()], components: [] });
  }

  await interaction.update({
    embeds: [
      new EmbedBuilder().setColor(COLOR.ok).setTitle("Accepting Application").setDescription("Granting the Jr. Staff role and closing this ticket..."),
    ],
    components: [],
  });

  let roleGranted = true;
  try {
    const member = await interaction.guild.members.fetch(meta.openerId);
    await member.roles.add(JR_STAFF_ROLE_ID, `Staff application accepted by ${interaction.user.tag}`);
  } catch (err) {
    roleGranted = false;
    console.warn(`[Tickets] Could not grant Jr. Staff role to ${meta.openerId}:`, err.message);
    await interaction.channel
      .send({ content: "I couldn't automatically grant the Jr. Staff role (they may have left the server). Please add it manually." })
      .catch(() => {});
  }

  await finalizeTicketClosure(interaction.channel, meta, interaction.user, {
    decision: roleGranted ? "Accepted — Jr. Staff role granted" : "Accepted — role grant failed, add manually",
  });
}

// ---- Staff Application: Deny (2-step confirmation + reason modal) ----
async function onTicketDenyC1(interaction) {
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta || meta.type !== "apply_staff") return interaction.reply({ embeds: [ticketNotFoundEmbed()], flags: MessageFlags.Ephemeral });
  if (!isTicketDecisionMaker(interaction.member, meta)) {
    return interaction.reply({ embeds: [ticketNotAllowedEmbed()], flags: MessageFlags.Ephemeral });
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("Confirmation 1 of 2 — Deny Application")
    .setDescription(`Are you sure you want to deny <@${meta.openerId}>'s staff application?`);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(ID.TICKET_DENY_C2).setLabel("Yes, Deny (2/2)").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(ID.TICKET_DENY_CANCEL).setLabel("No, Go Back").setStyle(ButtonStyle.Secondary)
  );

  return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
}

async function onTicketDenyCancel(interaction) {
  return interaction.update({
    embeds: [new EmbedBuilder().setColor(COLOR.warn).setTitle("Cancelled").setDescription("No decision was made on this application.")],
    components: [],
  });
}

async function onTicketDenyC2(interaction) {
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta || meta.type !== "apply_staff") return interaction.update({ embeds: [ticketNotFoundEmbed()], components: [] });
  if (!isTicketDecisionMaker(interaction.member, meta)) {
    return interaction.update({ embeds: [ticketNotAllowedEmbed()], components: [] });
  }

  // The final confirmation opens a modal asking for the denial reason — a
  // modal must be the direct response to this click, so the ephemeral
  // confirmation message itself is simply left as-is behind it.
  const modal = new ModalBuilder().setCustomId(ID.TICKET_DENY_MODAL).setTitle("Denial Reason");
  const input = new TextInputBuilder()
    .setCustomId(ID.TICKET_DENY_REASON_INPUT)
    .setLabel("Why is this application being denied?")
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(1)
    .setMaxLength(1000)
    .setRequired(true)
    .setPlaceholder("This will be included in the DM sent to the applicant.");
  modal.addComponents(new ActionRowBuilder().addComponents(input));

  await interaction.showModal(modal);
}

async function onTicketDenyModalSubmit(interaction) {
  const reason = interaction.fields.getTextInputValue(ID.TICKET_DENY_REASON_INPUT);
  const meta = decodeTicketTopic(interaction.channel?.topic);
  if (!meta || meta.type !== "apply_staff") {
    return interaction.reply({ embeds: [ticketNotFoundEmbed()], flags: MessageFlags.Ephemeral });
  }
  if (!isTicketDecisionMaker(interaction.member, meta)) {
    return interaction.reply({ embeds: [ticketNotAllowedEmbed()], flags: MessageFlags.Ephemeral });
  }

  await interaction.reply({
    embeds: [
      new EmbedBuilder().setColor(COLOR.bad).setTitle("Denying Application").setDescription("Recording the denial reason and closing this ticket..."),
    ],
    flags: MessageFlags.Ephemeral,
  });

  await interaction.channel
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("Application Denied")
          .setDescription(`<@${meta.openerId}>'s staff application was denied by <@${interaction.user.id}>.`)
          .addFields({ name: "Reason", value: reason.slice(0, 1024) }),
      ],
    })
    .catch(() => {});

  await finalizeTicketClosure(interaction.channel, meta, interaction.user, { decision: "Denied", reason });
}

// ================= OSRS VOICE HUB (JOIN-TO-CREATE) =================
const tempVoiceDeleteTimers = new Map(); // channelId -> Timeout

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isManagedTempVoiceChannel(channel) {
  if (!channel || channel.type !== ChannelType.GuildVoice) return false;
  if (channel.parentId !== OSRS_VOICE_CATEGORY_ID) return false;
  const pattern = new RegExp(`^${escapeRegex(OSRS_VOICE_PREFIX)} \\d+$`, "i");
  return pattern.test(String(channel.name || "").trim());
}

function getNonBotVoiceMemberCount(channel) {
  if (!channel || !channel.members) return 0;
  if (typeof channel.members.filter === "function") {
    const filtered = channel.members.filter((m) => !m?.user?.bot);
    return typeof filtered.size === "number" ? filtered.size : (filtered.length || 0);
  }
  if (typeof channel.members.values === "function") {
    let count = 0;
    for (const m of channel.members.values()) {
      if (!m?.user?.bot) count++;
    }
    return count;
  }
  return 0;
}

function clearTempVoiceTimer(channelId) {
  const existing = tempVoiceDeleteTimers.get(channelId);
  if (existing) {
    clearTimeout(existing);
    tempVoiceDeleteTimers.delete(channelId);
  }
}

function scheduleTempVoiceDeletion(channel, customTimeoutMs = null) {
  if (!channel || !isManagedTempVoiceChannel(channel)) return;
  if (getNonBotVoiceMemberCount(channel) > 0) {
    clearTempVoiceTimer(channel.id);
    return;
  }
  if (tempVoiceDeleteTimers.has(channel.id)) return; // Countdown already running

  const timeoutMs = customTimeoutMs ?? (config.osrsVoiceEmptyTimeoutMs ?? OSRS_VOICE_EMPTY_TIMEOUT_MS);
  const timer = setTimeout(async () => {
    tempVoiceDeleteTimers.delete(channel.id);
    try {
      const fresh =
        (await channel.guild?.channels?.fetch?.(channel.id).catch(() => null)) ||
        (await client.channels.fetch(channel.id).catch(() => null));
      if (!fresh || !isManagedTempVoiceChannel(fresh)) return;
      if (getNonBotVoiceMemberCount(fresh) === 0) {
        await fresh.delete("Temporary OSRS voice channel empty timeout reached");
        console.log(`[OsrsVoice] Deleted empty temporary voice channel ${fresh.name} (${fresh.id}).`);
      }
    } catch (err) {
      console.warn(`[OsrsVoice] Could not auto-delete voice channel ${channel.id}:`, err.message);
    }
  }, timeoutMs);

  if (typeof timer.unref === "function") timer.unref();
  tempVoiceDeleteTimers.set(channel.id, timer);
}

async function scanExistingTempVoiceChannels() {
  for (const guild of client.guilds.cache.values()) {
    const channels = await guild.channels.fetch().catch(() => guild.channels.cache);
    for (const ch of channels.values()) {
      if (ch && isManagedTempVoiceChannel(ch)) {
        if (getNonBotVoiceMemberCount(ch) === 0) {
          scheduleTempVoiceDeletion(ch);
        } else {
          clearTempVoiceTimer(ch.id);
        }
      }
    }
  }
}

async function getNextOsrsVoiceChannelNumber(guild) {
  const channels = await guild.channels.fetch().catch(() => guild.channels.cache);
  const usedNumbers = new Set();
  const pattern = new RegExp(`^${escapeRegex(OSRS_VOICE_PREFIX)} (\\d+)$`, "i");

  for (const ch of channels.values()) {
    if (!ch || ch.type !== ChannelType.GuildVoice) continue;
    if (ch.parentId !== OSRS_VOICE_CATEGORY_ID) continue;
    const match = String(ch.name || "").trim().match(pattern);
    if (match) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > 0) usedNumbers.add(n);
    }
  }

  let nextNum = 1;
  while (usedNumbers.has(nextNum)) {
    nextNum++;
  }
  return nextNum;
}

async function createOsrsVoiceChannel(guild, creatorUser) {
  const nextNum = await getNextOsrsVoiceChannelNumber(guild);
  const channelName = `${OSRS_VOICE_PREFIX} ${nextNum}`;

  const created = await guild.channels.create({
    name: channelName,
    type: ChannelType.GuildVoice,
    parent: OSRS_VOICE_CATEGORY_ID,
    reason: `Temporary OSRS voice channel created for ${creatorUser?.tag || creatorUser?.id || "member"}`,
  });

  // Explicitly sync permissions with the parent category
  if (typeof created.lockPermissions === "function") {
    await created.lockPermissions().catch((e) => {
      console.warn(`[OsrsVoice] Could not lockPermissions on ${created.id}:`, e.message);
    });
  }

  // Safety net: delete it if the member never actually ends up joining
  const initialTimeoutMs = config.osrsVoiceInitialEmptyTimeoutMs ?? OSRS_VOICE_INITIAL_EMPTY_TIMEOUT_MS;
  scheduleTempVoiceDeletion(created, initialTimeoutMs);
  console.log(`[OsrsVoice] Created ${channelName} (${created.id}).`);
  return created;
}

// User IDs with a hub->temp-channel creation currently in flight. Discord
// can fire more than one VoiceStateUpdate for a single join, and channel
// creation + move is async — without this guard, each event would create
// its own "OSRS Voice N" channel, leaving duplicates. Only one creation
// per user runs at a time; later events for the same join are ignored.
const osrsVoiceCreationInFlight = new Set();

async function handleVoiceStateUpdate(oldState, newState) {
  const joinedChannel = newState?.channel;
  const leftChannel = oldState?.channel;

  // Joining the OSRS Voice hub instantly creates a brand-new temporary
  // "OSRS Voice N" channel and moves the member straight into it — they
  // never actually end up sitting in the hub channel itself.
  if (joinedChannel && joinedChannel.id === OSRS_VOICE_HUB_CHANNEL_ID) {
    const userId = newState.member?.id;
    if (userId && osrsVoiceCreationInFlight.has(userId)) return; // already creating for this join
    if (userId) osrsVoiceCreationInFlight.add(userId);
    try {
      const created = await createOsrsVoiceChannel(joinedChannel.guild, newState.member?.user);
      await newState.setChannel(created, "Redirected from the OSRS Voice hub into a new temporary channel");
    } catch (err) {
      console.error(`[OsrsVoice] Could not redirect ${newState.member?.id} out of the OSRS Voice hub:`, err.message);
    } finally {
      if (userId) osrsVoiceCreationInFlight.delete(userId);
    }
    return;
  }

  if (joinedChannel && isManagedTempVoiceChannel(joinedChannel)) {
    if (getNonBotVoiceMemberCount(joinedChannel) > 0) {
      clearTempVoiceTimer(joinedChannel.id);
    }
  }

  if (leftChannel && leftChannel.id !== joinedChannel?.id && isManagedTempVoiceChannel(leftChannel)) {
    if (getNonBotVoiceMemberCount(leftChannel) === 0) {
      scheduleTempVoiceDeletion(leftChannel);
    }
  }
}

// ================= WEEKLY EVENTS: SKILL OF THE WEEK & BOSS OF THE WEEK =================
const weeklyEventsMemoryStore = new Map(); // weekKey -> state object

function normalizeHiscoreName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ");
}

function getEligibleBosses(asOfDate = new Date()) {
  const d = asOfDate instanceof Date ? asOfDate : new Date(asOfDate);
  const asOfIso = d.toISOString().slice(0, 10);
  return OSRS_BOSSES.filter((b) => !b.unlockAfter || asOfIso >= b.unlockAfter);
}

// Deterministic seeded PRNG (Mulberry32) so weekly random picks remain identical across restarts
function createSeededRng(seedInt) {
  let a = seedInt >>> 0;
  return function nextRand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(items, seedInt) {
  const arr = [...items];
  const rand = createSeededRng(seedInt);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pickWeeklyEventTarget(eventType, typeCycleIndex, asOfDate = new Date()) {
  const pool = eventType === "sotw" ? OSRS_SKILLS : getEligibleBosses(asOfDate);
  if (pool.length === 0) return null;

  const cycleLen = pool.length;
  const idx = Math.max(0, Number(typeCycleIndex) || 0);
  const passNumber = Math.floor(idx / cycleLen);
  const posInPass = idx % cycleLen;

  const baseSeed = eventType === "sotw" ? 0x534f5457 : 0x424f5457; // "SOTW" / "BOTW"
  const shuffled = seededShuffle(pool, baseSeed + passNumber * 1009);

  // Prevent boundary back-to-back repeat between consecutive passes
  if (passNumber > 0) {
    const prevShuffled = seededShuffle(pool, baseSeed + (passNumber - 1) * 1009);
    const prevLast = prevShuffled[prevShuffled.length - 1];
    if (shuffled[0]?.name === prevLast?.name && shuffled.length > 1) {
      [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
    }
  }

  return shuffled[posInPass] || shuffled[0];
}

// Convert a calendar date & wall-clock time in America/Chicago (CST/CDT) into exact UTC milliseconds
function centralTimeToUtcMs(year, month, day, hour = 0, minute = 0, second = 0) {
  const targetWallUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: WEEKLY_EVENTS_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const getOffsetAt = (utcMs) => {
    const parts = {};
    for (const p of formatter.formatToParts(new Date(utcMs))) {
      if (p.type !== "literal") parts[p.type] = Number(p.value);
    }
    const wallAtUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second
    );
    return wallAtUtc - utcMs;
  };

  const firstGuess = targetWallUtc - getOffsetAt(targetWallUtc);
  return targetWallUtc - getOffsetAt(firstGuess);
}

// Recruitment Drive Event window — Nov 10, 2026 12:00 PM Central through
// Jan 10, 2027 12:00 PM Central.
const RECRUITMENT_DRIVE_START_MS = centralTimeToUtcMs(2026, 11, 10, 12, 0, 0);
const RECRUITMENT_DRIVE_END_MS   = centralTimeToUtcMs(2027, 1, 10, 12, 0, 0);

function addCalendarDays(year, month, day, daysToAdd) {
  const d = new Date(Date.UTC(year, month - 1, day + daysToAdd));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    isoDate: d.toISOString().slice(0, 10),
  };
}

function getWeekWindowByIndex(weekIndex) {
  const startCal = addCalendarDays(
    WEEKLY_EVENTS_ANCHOR_DATE.year,
    WEEKLY_EVENTS_ANCHOR_DATE.month,
    WEEKLY_EVENTS_ANCHOR_DATE.day,
    weekIndex * 7
  );
  const endCal = addCalendarDays(
    WEEKLY_EVENTS_ANCHOR_DATE.year,
    WEEKLY_EVENTS_ANCHOR_DATE.month,
    WEEKLY_EVENTS_ANCHOR_DATE.day,
    weekIndex * 7 + 6
  );

  // Each event runs Friday 00:00 Central -> Thursday 23:59 Central (switches at 23:59 Thursday night Central)
  const startsAtMs = centralTimeToUtcMs(startCal.year, startCal.month, startCal.day, 0, 0, 0);
  const endsAtMs = centralTimeToUtcMs(endCal.year, endCal.month, endCal.day, 23, 59, 0);

  const eventType = weekIndex % 2 === 0 ? "sotw" : "botw";
  const typeCycleIndex = Math.floor(weekIndex / 2);
  const target = pickWeeklyEventTarget(eventType, typeCycleIndex, new Date(startsAtMs));
  const startIsoDate = startCal.isoDate;
  const weekKey = `week_${weekIndex}_${eventType}_${startIsoDate}`;

  return {
    weekIndex,
    weekKey,
    eventType,
    typeCycleIndex,
    targetName: target ? target.name : eventType === "sotw" ? "Mining" : "Barrows",
    targetConfig: target,
    startsAtMs,
    endsAtMs,
    startsAtIso: new Date(startsAtMs).toISOString(),
    endsAtIso: new Date(endsAtMs).toISOString(),
  };
}

function getWeeklyEventSchedule(asOfDate = new Date()) {
  const nowMs = (asOfDate instanceof Date ? asOfDate : new Date(asOfDate)).getTime();
  const week0 = getWeekWindowByIndex(0);
  const approxWeekMs = 7 * 24 * 60 * 60 * 1000;

  let weekIndex = 0;
  if (nowMs >= week0.startsAtMs) {
    weekIndex = Math.max(0, Math.floor((nowMs - week0.startsAtMs) / approxWeekMs) - 1);
    while (nowMs >= getWeekWindowByIndex(weekIndex).endsAtMs) {
      weekIndex++;
    }
  }

  const current = getWeekWindowByIndex(weekIndex);
  const next = getWeekWindowByIndex(weekIndex + 1);
  const previous = weekIndex > 0 ? getWeekWindowByIndex(weekIndex - 1) : null;

  const isRunning = nowMs >= current.startsAtMs && nowMs < current.endsAtMs;
  const isUpcoming = nowMs < current.startsAtMs;

  return {
    nowMs,
    current: {
      ...current,
      isRunning,
      isUpcoming,
    },
    next,
    previous,
    sotw: current.eventType === "sotw" ? { ...current, isRunning, isUpcoming, isCurrentWeek: true } : { ...next, isRunning: false, isUpcoming: true, isCurrentWeek: false },
    botw: current.eventType === "botw" ? { ...current, isRunning, isUpcoming, isCurrentWeek: true } : { ...next, isRunning: false, isUpcoming: true, isCurrentWeek: false },
  };
}

function formatDurationRemaining(ms) {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(clamped / 86400);
  const hours = Math.floor((clamped % 86400) / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  parts.push(`${minutes}m`);
  return parts.join(" ");
}

async function fetchPlayerHiscores(rsn) {
  if (typeof config.hiscoreFetcher === "function") {
    return config.hiscoreFetcher(rsn);
  }
  const cleanRsn = String(rsn || "").trim();
  if (!cleanRsn) return null;

  const url = `https://secure.runescape.com/m=hiscore_oldschool/index_lite.json?player=${encodeURIComponent(cleanRsn)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  if (typeof timeout.unref === "function") timeout.unref();

  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Odinheim-Heimdall-DiscordBot/1.0" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function extractHiscoreMetric(hiscoreData, eventType, targetName) {
  if (!hiscoreData || typeof hiscoreData !== "object") return null;

  if (eventType === "sotw") {
    const skillCfg =
      OSRS_SKILLS.find((s) => normalizeHiscoreName(s.name) === normalizeHiscoreName(targetName)) || {
        name: targetName,
        hiscoreNames: [targetName],
      };
    const matchNames = new Set(skillCfg.hiscoreNames.map(normalizeHiscoreName));
    const skills = Array.isArray(hiscoreData.skills) ? hiscoreData.skills : [];
    for (const s of skills) {
      if (matchNames.has(normalizeHiscoreName(s.name))) {
        const xp = Number(s.xp);
        return Number.isFinite(xp) && xp > 0 ? xp : 0;
      }
    }
    return 0;
  }

  // Boss of the Week
  const bossCfg =
    OSRS_BOSSES.find((b) => normalizeHiscoreName(b.name) === normalizeHiscoreName(targetName)) || {
      name: targetName,
      hiscoreNames: [targetName],
    };
  const matchNames = new Set(bossCfg.hiscoreNames.map(normalizeHiscoreName));
  const activities = Array.isArray(hiscoreData.activities) ? hiscoreData.activities : [];
  let totalKills = 0;
  for (const act of activities) {
    if (matchNames.has(normalizeHiscoreName(act.name))) {
      const score = Number(act.score);
      if (Number.isFinite(score) && score > 0) {
        totalKills += score;
      }
    }
  }
  return totalKills;
}

// ================= IN-CHAT OSRS STAT COMMANDS (!lvl / !kc / !pets / !log) =================
// Mirrors the RuneLite-style in-game chat commands clan chats already use —
// type the command in WEEKLY_RECAP_CHANNEL_ID (the "OSRS discussion" channel),
// the bot deletes your command message and posts the looked-up stat publicly
// (that's the whole point — showing it off). RSN is always typed explicitly
// (works for any player, not just the one typing), since there's no in-game
// "current chat name" equivalent to default to here.
//
//   !lvl <skill> <rsn...>    e.g. "!lvl woodcutting Lynx Titan"
//   !kc <boss> <rsn...>      e.g. "!kc zulrah Lynx Titan"
//   !pets <rsn...>           e.g. "!pets Lynx Titan"
//   !log <category> <rsn...> e.g. "!log toa Lynx Titan" -- that player's obtained
//                            Tombs of Amascut collection log items (with dupe counts)
//
// <skill>/<boss>/<category> must be ONE word (so everything after it can be
// a multi-word RSN without ambiguity) — either the exact name with
// spaces/punctuation removed (e.g. "kingblackdragon"), or one of the short
// aliases below (e.g. "kbd"). Skills/bosses come from the Hiscores — no
// setup needed. !pets and !log come from RuneProfile, which requires the
// player to have installed the free RuneProfile RuneLite plugin and opened
// their Collection Log at least once; see buildRuneProfileSetupEmbed.
// Unlike !kc (limited to our curated boss list), !log <category> can look
// up ANY of that player's real collection log pages — clue tiers,
// minigames, whatever RuneProfile actually reports for them — matched
// dynamically against their own data rather than a fixed name list; see
// resolveCollectionLogPage.

function normalizeStatToken(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

// Bosses players commonly want their personal KC for, beyond the subset this
// bot already tracks for the Boss-of-the-Week rotation (OSRS_BOSSES above
// deliberately excludes slayer-task-locked bosses from that rotation, but
// members still want to flex their KC at them here).
const EXTRA_KC_HISCORE_NAMES = [
  "Araxxor",
  "Kraken",
  "Cerberus",
  "Abyssal Sire",
  "Alchemical Hydra",
  "Grotesque Guardians",
  "Hespori",
  "Mimic",
  "Skotizo",
  "Thermonuclear Smoke Devil",
  // Newer additions (confirmed present on the live Hiscores as of Oct 2026).
  "Mad Angel",
  "Maggot King",
  "Shellbane Gryphon",
];

// Every individual (ungrouped) Hiscores activity name !kc can resolve to.
// Deliberately NOT OSRS_BOSSES' own (grouped) names — someone asking
// "!kc artio" wants just Artio, not this bot's combined "Callisto / Artio"
// Boss-of-the-Week category total.
const ALL_KC_HISCORE_NAMES = Array.from(
  new Set([...OSRS_BOSSES.flatMap((b) => b.hiscoreNames), ...EXTRA_KC_HISCORE_NAMES])
);

// Short, single-word nicknames -> the exact name the Hiscores reports.
const KC_ALIASES = {
  cox: "Chambers of Xeric",
  coxcm: "Chambers of Xeric: Challenge Mode",
  tob: "Theatre of Blood",
  tobhm: "Theatre of Blood: Hard Mode",
  toa: "Tombs of Amascut",
  toaem: "Tombs of Amascut: Expert Mode",
  toaexpert: "Tombs of Amascut: Expert Mode",
  zilyana: "Commander Zilyana",
  sara: "Commander Zilyana",
  saradomin: "Commander Zilyana",
  graardor: "General Graardor",
  bandos: "General Graardor",
  kril: "K'ril Tsutsaroth",
  zammy: "K'ril Tsutsaroth",
  zamorak: "K'ril Tsutsaroth",
  kree: "Kree'arra",
  kreearra: "Kree'arra",
  arma: "Kree'arra",
  armadyl: "Kree'arra",
  duke: "Duke Sucellus",
  levi: "The Leviathan",
  leviathan: "The Leviathan",
  vard: "Vardorvis",
  venenatis: "Venenatis",
  vene: "Venenatis",
  vetion: "Vet'ion",
  calvarion: "Calvar'ion",
  ce: "Chaos Elemental",
  chaosele: "Chaos Elemental",
  cf: "Chaos Fanatic",
  fanatic: "Chaos Fanatic",
  ca: "Crazy Archaeologist",
  crazyarch: "Crazy Archaeologist",
  da: "Deranged Archaeologist",
  derangedarch: "Deranged Archaeologist",
  amox: "Amoxliatl",
  doom: "Doom of Mokhaiotl",
  doa: "Doom of Mokhaiotl",
  huey: "The Hueycoatl",
  lunar: "Lunar Chests",
  moons: "Lunar Chests",
  moonsofperil: "Lunar Chests",
  titans: "The Royal Titans",
  royaltitans: "The Royal Titans",
  bryo: "Bryophyta",
  corp: "Corporeal Beast",
  corporeal: "Corporeal Beast",
  prime: "Dagannoth Prime",
  rex: "Dagannoth Rex",
  supreme: "Dagannoth Supreme",
  dks: "Dagannoth Rex", // ambiguous shorthand — picks one DK; use the full names for the others
  mole: "Giant Mole",
  kq: "Kalphite Queen",
  kbd: "King Black Dragon",
  muspah: "Phantom Muspah",
  nightmare: "Nightmare",
  tnm: "Nightmare",
  phosani: "Phosani's Nightmare",
  phosanis: "Phosani's Nightmare",
  vork: "Vorkath",
  gaunt: "The Gauntlet",
  gauntlet: "The Gauntlet",
  cg: "The Corrupted Gauntlet",
  cgaunt: "The Corrupted Gauntlet",
  corrupted: "The Corrupted Gauntlet",
  corruptedgauntlet: "The Corrupted Gauntlet",
  temp: "Tempoross",
  wt: "Wintertodt",
  jad: "TzTok-Jad",
  zuk: "TzKal-Zuk",
  sol: "Sol Heredit",
  heredit: "Sol Heredit",
  colosseum: "Sol Heredit",
  cerb: "Cerberus",
  sire: "Abyssal Sire",
  hydra: "Alchemical Hydra",
  alchydra: "Alchemical Hydra",
  ggs: "Grotesque Guardians",
  grotesque: "Grotesque Guardians",
  thermy: "Thermonuclear Smoke Devil",
  tsd: "Thermonuclear Smoke Devil",
  barrows: "Barrows Chests", // the Hiscores reports this one as "Barrows Chests", not bare "Barrows"
  angel: "Mad Angel",
  madangel: "Mad Angel",
  maggot: "Maggot King",
  maggotking: "Maggot King",
  gryphon: "Shellbane Gryphon",
  shellbane: "Shellbane Gryphon",
};

// Matches a Hiscores skill/activity name against our resolved canonical
// name, tolerating a leading "The " on either side. Found via a live bug
// report: "!kc hueycoatl" resolved the boss correctly (our own alias table
// has both "The Hueycoatl" and bare "Hueycoatl" on file, matching the
// typed-out word to the bare form) but then failed to find a match against
// the real Hiscores data, which reports it as "The Hueycoatl" -- a plain
// normalizeHiscoreName() comparison doesn't bridge that gap. Several other
// current bosses have the exact same "The X" vs "X" inconsistency (Jagex's
// naming isn't fully consistent), so this is a general comparator rather
// than a one-off fix for just Hueycoatl.
function hiscoreMatchKey(name) {
  return normalizeHiscoreName(name).replace(/^the\s+/, "");
}

// Lets a shortened or slightly-off typed token still resolve, as long as
// doing so is unambiguous. `aliasMap` is e.g. KC_ALIASES (short nickname ->
// exact target name); `fullNames` is every "real" full name it could also
// be typed out as (e.g. ALL_KC_HISCORE_NAMES). A typed token resolves if
// it's a prefix of EXACTLY ONE alias key or full name -- if it's a prefix
// of two or more different targets (e.g. "dag" could mean any of the three
// Dagannoth Kings), it's rejected rather than guessing wrong, same as an
// unrecognized token.
function resolveViaUnambiguousPrefix(norm, aliasMap, fullNames) {
  if (norm.length < 3) return null; // too short to safely guess from
  const candidates = new Set();
  for (const [key, target] of Object.entries(aliasMap)) {
    if (key.startsWith(norm)) candidates.add(target);
  }
  for (const name of fullNames) {
    if (normalizeStatToken(name).startsWith(norm)) candidates.add(name);
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

function resolveBossHiscoreName(input) {
  const norm = normalizeStatToken(input);
  if (!norm) return null;
  if (KC_ALIASES[norm]) return KC_ALIASES[norm];
  const exact = ALL_KC_HISCORE_NAMES.find((n) => normalizeStatToken(n) === norm);
  if (exact) return exact;
  return resolveViaUnambiguousPrefix(norm, KC_ALIASES, ALL_KC_HISCORE_NAMES);
}

const SKILL_ALIASES = {
  atk: "Attack",
  def: "Defence",
  str: "Strength",
  range: "Ranged",
  pray: "Prayer",
  mage: "Magic",
  hp: "Hitpoints",
  mine: "Mining",
  fish: "Fishing",
  wc: "Woodcutting",
  farm: "Farming",
  hunt: "Hunter",
  rc: "Runecraft",
  runecrafting: "Runecraft",
  con: "Construction",
  cons: "Construction",
  herb: "Herblore",
  craft: "Crafting",
  fletch: "Fletching",
  smith: "Smithing",
  cook: "Cooking",
  fm: "Firemaking",
  agi: "Agility",
  thieve: "Thieving",
  thief: "Thieving",
  slay: "Slayer",
  sail: "Sailing",
};

function resolveSkillHiscoreName(input) {
  const norm = normalizeStatToken(input);
  if (!norm) return null;
  if (norm === "overall" || norm === "total") return "Overall";
  if (SKILL_ALIASES[norm]) return SKILL_ALIASES[norm];
  const direct = OSRS_SKILLS.find((s) => normalizeStatToken(s.name) === norm);
  if (direct) return direct.name;
  return resolveViaUnambiguousPrefix(norm, SKILL_ALIASES, OSRS_SKILLS.map((s) => s.name));
}

// ================= WIKI IMAGES FOR !lvl / !kc / !pets / !log =================
// Pulls the thumbnail image the OSRS Wiki itself shows for a given page
// (via MediaWiki's "pageimages" API, the same mechanism Google/Discord link
// previews use) so !lvl/!kc/!pets/!log replies can show the skill cape, boss, or
// pet alongside the numbers. This is a nice-to-have, never load-bearing: any
// failure (wiki down, title not found, network hiccup) just means the embed
// posts without a picture -- it must never block or break the actual stat
// lookup. `config.wikiImageFetcher`, when set, replaces the real HTTP call
// entirely (test hook), matching the config.hiscoreFetcher / .runeProfileFetcher
// pattern used elsewhere in this file.

const WIKI_API_BASE = "https://oldschool.runescape.wiki/api.php";

// Resolved title -> { url: string|null, expiresAt: number (ms epoch) }.
// A found image is cached indefinitely (wiki art for a given page doesn't
// change); a miss/failure is only cached briefly so a transient wiki hiccup
// (or a title we haven't added an override for yet) gets retried instead of
// being "stuck" broken for the life of the process.
const wikiPageImageCache = new Map();
const WIKI_IMAGE_MISS_TTL_MS = 10 * 60 * 1000;

/**
 * Shared cache-then-fetch plumbing for fetchWikiPageImages below.
 * `liveFetcher(titles)` and `configFetcher` (e.g. config.wikiImageFetcher)
 * must both resolve to a Map/object of title -> image URL (or null) for
 * exactly the titles they were given.
 */
async function fetchWikiImagesCached(titles, cache, configFetcher, liveFetcher) {
  const uniqueTitles = [...new Set((titles || []).map((t) => String(t || "").trim()).filter(Boolean))];
  const result = new Map();
  if (uniqueTitles.length === 0) return result;

  const now = Date.now();
  const toFetch = [];
  for (const title of uniqueTitles) {
    const cached = cache.get(normalizeHiscoreName(title));
    if (cached && cached.expiresAt > now) {
      result.set(title, cached.url);
    } else {
      toFetch.push(title);
    }
  }
  if (toFetch.length === 0) return result;

  let fetched;
  if (typeof configFetcher === "function") {
    fetched = await configFetcher(toFetch).catch(() => null);
  } else {
    fetched = await liveFetcher(toFetch).catch(() => null);
  }
  const fetchedMap = fetched instanceof Map ? fetched : new Map(Object.entries(fetched || {}));

  for (const title of toFetch) {
    const url = fetchedMap.get(title) || null;
    result.set(title, url);
    cache.set(normalizeHiscoreName(title), {
      url,
      expiresAt: now + (url ? Number.POSITIVE_INFINITY : WIKI_IMAGE_MISS_TTL_MS),
    });
  }
  return result;
}

// A few boss names where the Hiscores' own name (what resolveBossHiscoreName
// returns) doesn't match the wiki's article title at all -- not just a
// leading "The " difference (the wiki's redirects already smooth those
// over), but a genuinely different name. Add to this list if a specific
// boss's image doesn't show up once this is live (couldn't be verified
// against the real wiki from this sandbox, which has no outbound access to
// oldschool.runescape.wiki).
const WIKI_BOSS_TITLE_OVERRIDES = {
  [normalizeStatToken("Barrows Chests")]: "Barrows",
  [normalizeStatToken("Lunar Chests")]: "Moons of Peril",
  [normalizeStatToken("Nightmare")]: "The Nightmare",
};

/** Strips a raid's "...: Challenge/Hard/Expert Mode" suffix -- same artwork either way. */
function stripRaidModeSuffix(name) {
  return String(name || "").replace(/:\s*(challenge|hard|expert)\s*mode$/i, "").trim();
}

/** Maps a resolved boss/activity name (from resolveBossHiscoreName) to the OSRS Wiki article title to fetch an image for. */
function wikiTitleForBoss(canonicalName) {
  const stripped = stripRaidModeSuffix(canonicalName);
  return WIKI_BOSS_TITLE_OVERRIDES[normalizeStatToken(stripped)] || stripped;
}

/** Maps a resolved skill name (from resolveSkillHiscoreName) to the OSRS Wiki article title for its skill cape. */
function wikiTitleForSkill(canonicalName) {
  if (canonicalName === "Overall") return "Max cape"; // no "Overall cape" exists; closest equivalent
  return `${canonicalName} cape`;
}

/**
 * Looks up the OSRS Wiki's PAGE image for one or more article titles in a
 * single request (MediaWiki's query API accepts multiple `|`-separated
 * titles at once) -- i.e. whatever image the wiki's own infobox shows for
 * that article, which for a boss is its full creature render. Used for
 * !kc/!lvl, where that full picture is exactly what's wanted. Returns a Map
 * of the ORIGINAL requested title -> image URL, or null if unresolved.
 * `config.wikiImageFetcher`, when set, replaces the real HTTP call (test hook).
 */
async function fetchWikiPageImages(titles) {
  return fetchWikiImagesCached(titles, wikiPageImageCache, config.wikiImageFetcher, fetchWikiPageImagesLive);
}

/** The real network call behind fetchWikiPageImages — isolated so tests never need to hit the live wiki. */
async function fetchWikiPageImagesLive(titles) {
  const url =
    `${WIKI_API_BASE}?action=query&format=json&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=300` +
    `&titles=${encodeURIComponent(titles.join("|"))}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  if (typeof timeout.unref === "function") timeout.unref();

  const out = new Map(titles.map((t) => [t, null]));
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Odinheim-Heimdall-DiscordBot/1.0 (wiki image lookup)" }, signal: controller.signal });
    if (!res.ok) return out;
    const data = await res.json();

    // Trace each requested title through MediaWiki's "normalized" ->
    // "redirects" -> "pages" chain to find its final resolved page image.
    const normalizedMap = new Map((data?.query?.normalized || []).map((n) => [n.from, n.to]));
    const redirectMap = new Map((data?.query?.redirects || []).map((r) => [r.from, r.to]));
    const pages = Object.values(data?.query?.pages || {});
    const imageByTitle = new Map(pages.map((p) => [p.title, p?.thumbnail?.source || null]));

    for (const title of titles) {
      let finalTitle = title;
      if (normalizedMap.has(finalTitle)) finalTitle = normalizedMap.get(finalTitle);
      if (redirectMap.has(finalTitle)) finalTitle = redirectMap.get(finalTitle);
      out.set(title, imageByTitle.get(finalTitle) || null);
    }
    return out;
  } catch {
    return out;
  } finally {
    clearTimeout(timeout);
  }
}

/** Convenience single-title wrapper around fetchWikiPageImages. */
async function fetchWikiImage(title) {
  const map = await fetchWikiPageImages([title]);
  return map.get(title) || null;
}

// Resolved item name -> { url: string|null, expiresAt }, separate from
// wikiPageImageCache above since this looks up a different kind of image
// (an item's own small picture, by File: title) via a different MediaWiki
// endpoint -- see fetchWikiItemImage below.
const wikiItemImageCache = new Map();

/** Exact MediaWiki File: title for an item's detail ("examine" render) image. */
function wikiDetailFileTitle(name) {
  return `File:${name} detail.png`;
}
/** Exact MediaWiki File: title for an item's flat inventory icon (the detail image's fallback). */
function wikiIconFileTitle(name) {
  return `File:${name}.png`;
}

/** One real HTTP GET resolving a set of File: titles to their image URLs, following MediaWiki's redirects/normalization back to the exact titles that were asked for. */
async function fetchWikiFileTitlesChunk(fileTitles, timeoutMs) {
  const url =
    `${WIKI_API_BASE}?action=query&format=json&redirects=1&prop=imageinfo&iiprop=url` +
    `&titles=${encodeURIComponent(fileTitles.join("|"))}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timeout.unref === "function") timeout.unref();
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Odinheim-Heimdall-DiscordBot/1.0 (wiki icon lookup)" }, signal: controller.signal });
    if (!res.ok) throw new Error(`wiki file-image lookup returned HTTP ${res.status}`);
    const data = await res.json();

    const normalizedMap = new Map((data?.query?.normalized || []).map((n) => [n.from, n.to]));
    const redirectMap = new Map((data?.query?.redirects || []).map((r) => [r.from, r.to]));
    const pages = Object.values(data?.query?.pages || {});
    const urlByResolvedTitle = new Map(pages.map((p) => [p.title, p?.imageinfo?.[0]?.url || null]));

    const out = new Map();
    for (const originalTitle of fileTitles) {
      let finalTitle = originalTitle;
      if (normalizedMap.has(finalTitle)) finalTitle = normalizedMap.get(finalTitle);
      if (redirectMap.has(finalTitle)) finalTitle = redirectMap.get(finalTitle);
      out.set(originalTitle, urlByResolvedTitle.get(finalTitle) || null);
    }
    return out;
  } finally {
    clearTimeout(timeout);
  }
}

/** One real attempt at the live single-item image lookup -- queries both the detail image and the flat icon fallback for `name` in one request. */
async function fetchWikiItemImageAttempt(name, timeoutMs) {
  const urlByFileTitle = await fetchWikiFileTitlesChunk([wikiDetailFileTitle(name), wikiIconFileTitle(name)], timeoutMs);
  return urlByFileTitle.get(wikiDetailFileTitle(name)) || urlByFileTitle.get(wikiIconFileTitle(name)) || null;
}

/** Live single-item image lookup with one automatic retry on a whole-request failure (network hiccup, timeout, bad JSON), mirroring the resilience of the other wiki lookups in this file. */
async function fetchWikiItemImageLive(name) {
  try {
    return await fetchWikiItemImageAttempt(name, 10000);
  } catch (err) {
    console.warn(`[OsrsStats] Wiki item-image lookup failed for "${name}", retrying once:`, err.message);
    try {
      return await fetchWikiItemImageAttempt(name, 10000);
    } catch (err2) {
      console.warn(`[OsrsStats] Wiki item-image lookup failed again for "${name}", giving up:`, err2.message);
      return null;
    }
  }
}

/**
 * Looks up a single item's own picture -- used for !pets' banner picture
 * (the rarest pet someone owns, since a mixed pet list has no single
 * "overall" picture the way a boss has for !log). Prefers the wiki's
 * higher-resolution "detail" (examine) image over the tiny flat inventory
 * icon, for the same reason the banner picture is shown as a small
 * Thumbnail accessory rather than full-size: Discord's Thumbnail box
 * upscales (and blurs/pixelates) a too-small source image, so the
 * much-larger detail render gets scaled DOWN into that box instead, which
 * stays sharp. Falls back to the flat icon for the rare item with no
 * dedicated detail image on the wiki. `config.wikiItemImageFetcher`, when
 * set, replaces the real HTTP call (test hook) -- receives a single name,
 * returns its image URL or null.
 */
async function fetchWikiItemImage(name) {
  const now = Date.now();
  const cacheKey = normalizeHiscoreName(name);
  const cached = wikiItemImageCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.url;

  let url = null;
  try {
    url = typeof config.wikiItemImageFetcher === "function" ? await config.wikiItemImageFetcher(name) : await fetchWikiItemImageLive(name);
  } catch (e) {
    console.warn(`[OsrsStats] Wiki item-image lookup failed for "${name}":`, e.message);
  }
  wikiItemImageCache.set(cacheKey, { url, expiresAt: now + (url ? Number.POSITIVE_INFINITY : WIKI_IMAGE_MISS_TTL_MS) });
  return url;
}

// ================= GE prices (for !log item values) =================
// The OSRS Wiki's real-time price API, built on real Jagex trade data. Its
// acceptable-use policy asks for a descriptive User-Agent, hence the same
// style used for the wiki image lookups above. Per that same policy, we
// fetch the FULL /mapping and /latest datasets once and cache them, rather
// than hitting ?id=<item> per item -- exactly what the docs ask callers to
// do instead of looping requests over every item.
const GE_PRICES_API_BASE = "https://prices.runescape.wiki/api/v2/osrs";
const GE_PRICES_USER_AGENT = "Odinheim-Heimdall-DiscordBot/1.0 (!log GE price lookup)";
const GE_MAPPING_TTL_MS = 6 * 60 * 60 * 1000; // item metadata (name -> id) essentially never changes mid-session
const GE_LATEST_PRICES_TTL_MS = 5 * 60 * 1000; // prices move constantly; keep this short

let geItemMappingCache = null; // { map: Map(normalizedName -> itemId), expiresAt }
let geLatestPricesCache = null; // { map: Map(String(itemId) -> {high, low}), expiresAt }

/**
 * One real HTTP GET against the GE prices API, with its own timeout --
 * shared by the /mapping and /latest fetchers below. Throws on any
 * whole-request failure (timeout, network error, non-2xx, bad JSON); never
 * silently returns a placeholder, so callers can tell a real failure apart
 * from "fetched successfully, turned out empty".
 */
async function fetchGePricesJson(path, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timeout.unref === "function") timeout.unref();
  try {
    const res = await fetch(`${GE_PRICES_API_BASE}${path}`, { headers: { "User-Agent": GE_PRICES_USER_AGENT }, signal: controller.signal });
    if (!res.ok) throw new Error(`GE prices API ${path} returned HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetches one GE prices endpoint with one automatic retry on a whole-request
 * failure (a transient hiccup on a large dataset shouldn't mean "no prices
 * at all for the next several hours" since a failed fetch isn't cached).
 * Logs on both
 * the retry and the final give-up so a real, ongoing problem (e.g. the
 * wiki's API rejecting requests outright) is visible in the bot's own logs
 * instead of silently showing no prices with no explanation.
 */
async function fetchGePricesJsonWithRetry(path, label, timeoutMs = 15000) {
  try {
    return await fetchGePricesJson(path, timeoutMs);
  } catch (err) {
    console.warn(`[OsrsStats] GE prices ${label} lookup failed, retrying once:`, err.message);
    try {
      return await fetchGePricesJson(path, timeoutMs);
    } catch (err2) {
      console.warn(`[OsrsStats] GE prices ${label} lookup failed again, giving up:`, err2.message);
      throw err2;
    }
  }
}

/** Pets are untradeable in OSRS -- this is NOT reused for !pets, only for !log. */
async function fetchGeItemMappingLive() {
  const data = await fetchGePricesJsonWithRetry("/mapping", "mapping", 20000); // a multi-thousand-item dataset; give it more room than /latest
  return Array.isArray(data) ? data : [];
}

/** `config.geMappingFetcher`, when set, replaces the real HTTP call (test hook). */
async function fetchGeItemMapping() {
  const now = Date.now();
  if (geItemMappingCache && geItemMappingCache.expiresAt > now) return geItemMappingCache.map;
  const data = typeof config.geMappingFetcher === "function" ? await config.geMappingFetcher() : await fetchGeItemMappingLive();
  const map = new Map();
  for (const item of Array.isArray(data) ? data : []) {
    if (item && item.name && item.id != null) map.set(normalizeHiscoreName(item.name), item.id);
  }
  geItemMappingCache = { map, expiresAt: now + GE_MAPPING_TTL_MS };
  return map;
}

async function fetchGeLatestPricesLive() {
  return fetchGePricesJsonWithRetry("/latest", "latest-price", 15000);
}

/**
 * `config.geLatestPriceFetcher`, when set, replaces the real HTTP call (test
 * hook). NOTE: the real `/latest` response is wrapped in a top-level `data`
 * key -- `{"data": {"4151": {"high":686034,...}}}`, confirmed directly
 * against a live request -- NOT a bare itemId-keyed object. An earlier
 * version of this function assumed the bare-object shape, which silently
 * produced zero matches for every single item (there is no "data" key in
 * the GE item mapping, so nothing ever matched) -- i.e. no price ever showed
 * up for anything, tradeable or not.
 */
async function fetchGeLatestPrices() {
  const now = Date.now();
  if (geLatestPricesCache && geLatestPricesCache.expiresAt > now) return geLatestPricesCache.map;
  const data = typeof config.geLatestPriceFetcher === "function" ? await config.geLatestPriceFetcher() : await fetchGeLatestPricesLive();
  const byId = data && typeof data === "object" && data.data && typeof data.data === "object" ? data.data : data;
  const map = new Map();
  for (const [id, entry] of Object.entries(byId || {})) {
    if (!entry) continue;
    const high = entry.high === null || entry.high === undefined ? NaN : Number(entry.high);
    const low = entry.low === null || entry.low === undefined ? NaN : Number(entry.low);
    map.set(String(id), { high: Number.isFinite(high) ? high : null, low: Number.isFinite(low) ? low : null });
  }
  geLatestPricesCache = { map, expiresAt: now + GE_LATEST_PRICES_TTL_MS };
  return map;
}

/**
 * Resolves the current GE value for each of `names`, via the cached
 * mapping+latest-price datasets above. Items that aren't tradeable on the
 * GE at all (never in /mapping), or that are tradeable but have no recorded
 * price yet, are simply absent from the returned Map rather than being a
 * hard error -- callers should treat a missing entry as "no price to show",
 * not a failure.
 */
async function fetchGePrices(names) {
  const out = new Map();
  // These two datasets are independent of each other -- fetched
  // concurrently rather than one after the other, since on a cold cache
  // (the common case right after the process starts, or once every 5
  // minutes when the latest-price TTL expires) that was needlessly adding
  // both calls' latency together instead of just the slower one's.
  const [mapping, latest] = await Promise.all([fetchGeItemMapping().catch(() => null), fetchGeLatestPrices().catch(() => null)]);
  if (!mapping || !latest) return out;
  for (const name of names) {
    const id = mapping.get(normalizeHiscoreName(name));
    if (id == null) continue;
    const entry = latest.get(String(id));
    if (!entry) continue;
    // "high" (instant-buy) is the more commonly quoted "GE price"; fall back
    // to "low" (instant-sell) if we've only ever seen one side traded.
    const price = entry.high ?? entry.low;
    if (price != null) out.set(name, price);
  }
  return out;
}

/** Formats a GP amount the way OSRS players actually write it -- "1.2m", "850k", "999", "2.1b". */
function formatGpAmount(amount) {
  if (amount === null || amount === undefined || amount === "") return null;
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}b`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}

// ================= Wiki drop rates (for !pets / !log) =================
// The OSRS Wiki stores every drop table in a queryable "Bucket" database
// (the same MediaWiki extension backs both the OSRS and RS3 wikis) rather
// than just rendered page HTML. See https://meta.weirdgloop.org/w/Extension:Bucket/Api.
// Query shape confirmed directly against the OSRS Wiki's own Lua source
// (Module:DropsLine, which writes this bucket, and Module:Get_drop_info,
// which reads it back for the "Drop sources" tables on every item page):
// https://oldschool.runescape.wiki/w/Module:DropsLine?action=raw
// https://oldschool.runescape.wiki/w/Module:Get_drop_info?action=raw
// The `dropsline` bucket's only top-level columns are `item_name` (string),
// `rare_drop_table` (bool), and `drop_json` (a JSON blob) -- there is NO
// top-level `page_name` column. The specific source page/boss lives INSIDE
// `drop_json` as `"Dropped from"` (e.g. "Zulrah" or "Zulrah#Core" for a
// versioned source), so scoping to a source has to happen client-side after
// decoding each row, not as a `.where()` clause. (An earlier version of this
// function queried a nonexistent `page_name` column, which made the Bucket
// API reject every single query -- i.e. no item ever showed a drop rate.)
const wikiDropRateCache = new Map(); // key: `${pageNameHint||""}::${normalizedItemName}` -> { rate, expiresAt }
const WIKI_DROP_RATE_HIT_TTL_MS = 24 * 60 * 60 * 1000; // drop rates essentially never change
const WIKI_DROP_RATE_MISS_TTL_MS = 10 * 60 * 1000; // but "not found yet" should retry periodically

/** Escapes a value for safe interpolation into a Bucket query's single-quoted Lua string literals. */
function escapeBucketQueryString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/** A Bucket field can come back as a bare scalar OR a single-element array depending on its declared type -- normalize to a scalar. */
function firstBucketValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

/** True if a Bucket boolean field's normalized value reads as `true`, in whatever shape the API sent it (actual boolean, or the strings "true"/"1"). */
function isBucketTrue(value) {
  const v = firstBucketValue(value);
  return v === true || v === "true" || v === 1 || v === "1";
}

/**
 * Looks up one item's drop-rate rarity string exactly as shown on the wiki
 * (e.g. "1/5,000"), optionally scoped to a specific source page (so a
 * !log item's rate comes from the exact boss/raid it was just resolved
 * against, rather than some other, unrelated source of the same item).
 * Returns null if the item has no drop-table entry at all (e.g. most
 * skilling pets, which aren't modeled as a "drop" the same way).
 */
async function fetchWikiDropRateLive(itemName, pageNameHint) {
  const query = `bucket('dropsline').select('rare_drop_table','drop_json').where('item_name','${escapeBucketQueryString(itemName)}').limit(50).run()`;
  const url = `${WIKI_API_BASE}?action=bucket&format=json&query=${encodeURIComponent(query)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  if (typeof timeout.unref === "function") timeout.unref();
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Odinheim-Heimdall-DiscordBot/1.0 (wiki drop-rate lookup)" }, signal: controller.signal });
    if (!res.ok) throw new Error(`wiki drop-rate lookup returned HTTP ${res.status}`);
    const data = await res.json();
    const rows = Array.isArray(data?.bucket) ? data.bucket : [];

    const entries = [];
    for (const row of rows) {
      const dropJsonRaw = firstBucketValue(row?.drop_json);
      if (!dropJsonRaw) continue;
      let dropJson;
      try {
        dropJson = JSON.parse(dropJsonRaw);
      } catch {
        continue;
      }
      const rarity = dropJson?.["Rarity"];
      if (!rarity) continue;
      const droppedFrom = String(dropJson?.["Dropped from"] || "");
      entries.push({ rarity: String(rarity), droppedFrom, isRdt: isBucketTrue(row?.rare_drop_table) });
    }
    if (entries.length === 0) return null;

    // Prefer the entry whose source page matches pageNameHint exactly
    // (ignoring a "#Variant" suffix, e.g. "Zulrah#Core").
    if (pageNameHint) {
      const hintKey = normalizeHiscoreName(pageNameHint);
      const scoped = entries.find((e) => normalizeHiscoreName(e.droppedFrom.split("#")[0]) === hintKey);
      if (scoped) return scoped.rarity;
    }
    // No exact source match (or none requested) -- fall back to the first
    // non-rare-drop-table entry (a more meaningful "normal" rate than the
    // catch-all RDT), or just the first entry found if that's all there is.
    const fallback = entries.find((e) => !e.isRdt) || entries[0];
    return fallback.rarity;
  } finally {
    clearTimeout(timeout);
  }
}

/** `config.dropRateFetcher`, when set, replaces the real HTTP call (test hook) -- receives (itemName, pageNameHint), returns a rarity string or null. */
async function fetchWikiDropRate(itemName, pageNameHint) {
  const cacheKey = `${pageNameHint || ""}::${normalizeHiscoreName(itemName)}`;
  const now = Date.now();
  const cached = wikiDropRateCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.rate;

  let rate = null;
  try {
    rate = typeof config.dropRateFetcher === "function" ? await config.dropRateFetcher(itemName, pageNameHint) : await fetchWikiDropRateLive(itemName, pageNameHint);
  } catch (e) {
    console.warn(`[OsrsStats] Wiki drop-rate lookup failed for "${itemName}":`, e.message);
  }
  wikiDropRateCache.set(cacheKey, { rate, expiresAt: now + (rate ? WIKI_DROP_RATE_HIT_TTL_MS : WIKI_DROP_RATE_MISS_TTL_MS) });
  return rate;
}

/**
 * Runs async `fn(item, index)` across `items` with at most `concurrency` in
 * flight at once. A plain `Promise.all` would fire every request at the
 * same instant -- fine for a handful of items, but an earlier version of
 * !log/!pets did each item's drop-rate lookup one at a time in a sequential
 * loop, which was reported live as "pretty slow" for any category with more
 * than a few items (a 13-item category like Tombs of Amascut meant 13
 * sequential network round trips). Capping (rather than removing) the
 * concurrency avoids firing an unbounded burst of simultaneous requests at
 * the wiki's API for an unusually long list, e.g. an account with 80+ pets.
 */
async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Looks up drop rates for every name in `names`, scoped to the same
 * optional `pageNameHint`. Returns a Map of name -> rarity string (only for
 * names where one was found). Runs lookups concurrently (see
 * mapWithConcurrency) rather than one at a time -- each item's own
 * fetchWikiDropRate call already short-circuits via the cache for anything
 * already resolved, so this only ever pays real network latency for
 * genuinely new items, and pays it in parallel instead of serially.
 */
async function fetchWikiDropRates(names, pageNameHint) {
  const out = new Map();
  const rates = await mapWithConcurrency(names, 10, (name) => fetchWikiDropRate(name, pageNameHint).catch(() => null));
  names.forEach((name, i) => {
    if (rates[i]) out.set(name, rates[i]);
  });
  return out;
}

/**
 * Extracts the "N" from a wiki rarity string like "1/5,000" as a plain
 * number, for comparing how rare two items are (a bigger N is rarer).
 * Returns null for a rarity label that isn't a plain "1/N" fraction (e.g.
 * "Always", "Varies") -- those aren't meaningfully comparable this way.
 */
function parseDropRateDenominator(rateText) {
  if (!rateText) return null;
  const match = String(rateText).replace(/,/g, "").match(/^1\s*\/\s*([\d.]+)/);
  return match ? Number(match[1]) : null;
}

/**
 * Picks the name of the single rarest item in `items` (the one with the
 * lowest drop probability, i.e. the largest "1/N" denominator) using
 * `rates` (name -> rarity string, as from fetchWikiDropRates). Used to pick
 * !pets' one banner picture -- a mixed pet list has no single picture that
 * represents "all of them" the way a boss's own picture does for !log, but
 * the rarest pet someone actually owns is a natural, meaningful highlight
 * instead. Items with no comparable rarity on file (e.g. most skilling
 * pets, which aren't modeled as a "drop" at all) are skipped; returns null
 * if none of `items` have a comparable rarity.
 */
function findRarestItemName(items, rates) {
  let rarestName = null;
  let rarestDenominator = -Infinity;
  for (const item of items) {
    const denominator = parseDropRateDenominator(rates.get(item.name));
    if (denominator !== null && denominator > rarestDenominator) {
      rarestDenominator = denominator;
      rarestName = item.name;
    }
  }
  return rarestName;
}

/**
 * Combines an optional GE-price string and an optional drop-rate string
 * into one trailing label, e.g. "— 4.3m (1/512)". When `quantity` is more
 * than 1, the price gets an "ea" qualifier ("— 4.3m ea (1/512)") so it's
 * unambiguous that the shown price is per item, not a total for however
 * many of that item are owned.
 */
function buildItemExtraLabel(priceText, rateText, quantity = 1) {
  const parts = [];
  if (priceText) parts.push(`— ${priceText}${quantity > 1 ? " ea" : ""}`);
  if (rateText) parts.push(`(${rateText})`);
  return parts.join(" ");
}

/**
 * Enriches {name, quantity} items with an `.extra` label (GE price and/or
 * drop rate) for sendItemListMessage to display. `includePrice` should be
 * false for !pets -- OSRS pets are untradeable, so they never have a
 * meaningful GE value.
 */
async function enrichItemsWithExtras(items, { includePrice, pageNameHint } = {}) {
  const names = items.map((i) => i.name);
  const [prices, rates] = await Promise.all([
    includePrice ? fetchGePrices(names).catch(() => new Map()) : Promise.resolve(new Map()),
    fetchWikiDropRates(names, pageNameHint).catch(() => new Map()),
  ]);
  return items.map((item) => {
    const priceText = includePrice ? formatGpAmount(prices.get(item.name)) : null;
    const rateText = rates.get(item.name) || null;
    const extra = buildItemExtraLabel(priceText, rateText, item.quantity);
    return extra ? { ...item, extra } : item;
  });
}

/** Parses a message's raw content into one of our four stat commands, or null if it isn't one. */
function parseOsrsStatsCommand(content) {
  const tokens = String(content || "").trim().split(/\s+/);
  const cmd = (tokens[0] || "").toLowerCase();

  if (cmd === "!lvl" && tokens.length >= 3) {
    return { type: "lvl", alias: tokens[1], rsn: tokens.slice(2).join(" ") };
  }
  if (cmd === "!kc" && tokens.length >= 3) {
    return { type: "kc", alias: tokens[1], rsn: tokens.slice(2).join(" ") };
  }
  if (cmd === "!pets" && tokens.length >= 2) {
    return { type: "pets", rsn: tokens.slice(1).join(" ") };
  }
  if (cmd === "!log" && tokens.length >= 3) {
    return { type: "log", alias: tokens[1], rsn: tokens.slice(2).join(" ") };
  }
  return null;
}

/** Posts `content` to `channel`, tagging `userId`, and self-deletes after 15s — for command errors that shouldn't linger. */
async function sendOsrsStatsNotice(channel, userId, content) {
  const temp = await channel?.send({ content: `<@${userId}> ${content}`, allowedMentions: { users: [userId] } }).catch(() => null);
  if (temp) {
    const t = setTimeout(() => temp.delete().catch(() => {}), 15000);
    if (typeof t.unref === "function") t.unref();
  }
}

/**
 * Fetches a player's full RuneProfile collection log (every tab/page, raw
 * shape) -- the shared building block behind both !pets (which only cares
 * about the "All Pets" page) and !log <category> (which looks up whichever
 * page the player typed). RuneProfile only has data for players who've
 * installed its free RuneLite plugin and opened their Collection Log at
 * least once — a player simply not having a RuneProfile account is the
 * expected/common case, not an error. `config.collectionLogFetcher`, when
 * set, replaces this entirely (test hook).
 */
async function fetchRuneProfileCollectionLog(rsn) {
  if (typeof config.collectionLogFetcher === "function") {
    return config.collectionLogFetcher(rsn);
  }
  const cleanRsn = String(rsn || "").trim();
  if (!cleanRsn) return { ok: false, notFound: true, data: null };

  const url = `https://api.runeprofile.com/v1/accounts/${encodeURIComponent(cleanRsn)}/collection-log`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  if (typeof timeout.unref === "function") timeout.unref();

  try {
    const headers = { "User-Agent": "Odinheim-Heimdall-DiscordBot/1.0 (RuneProfile collection log lookup)" };
    if (RUNEPROFILE_API_KEY) headers["X-API-Key"] = RUNEPROFILE_API_KEY;
    const res = await fetch(url, { headers, signal: controller.signal });
    if (res.status === 404) return { ok: false, notFound: true, data: null };
    if (!res.ok) return { ok: false, notFound: false, data: null, error: `RuneProfile request failed: ${res.status}` };
    const data = await res.json();
    return { ok: true, notFound: false, data };
  } catch (e) {
    return { ok: false, notFound: false, data: null, error: e.message };
  } finally {
    clearTimeout(timeout);
  }
}

/** Every {tabName, page} pair across a RuneProfile collection log response, flattened for easy searching. */
function flattenCollectionLogPages(data) {
  return (data?.tabs || []).flatMap((t) => (t.pages || []).map((p) => ({ tabName: t.name, ...p })));
}

/**
 * Resolves a typed !log category (e.g. "toa", "huey", "barbassault") to one
 * actual collection log page from this specific player's data. Unlike
 * !kc/!lvl, !log isn't limited to our curated boss list — any real
 * collection log category (clue scrolls, minigames, etc.) should work, so
 * matching is done dynamically against whatever pages this player's own
 * RuneProfile data actually contains, in three passes:
 *   1. A known !kc-style boss alias/name (e.g. "huey" -> "The Hueycoatl"),
 *      matched against the real page names tolerating a leading "The ".
 *   2. An exact (punctuation/case-insensitive) match of the typed text
 *      itself against a page name.
 *   3. An unambiguous prefix match of the typed text against the page
 *      names themselves -- refuses rather than guessing if it could mean
 *      more than one page, same safety rule as resolveViaUnambiguousPrefix.
 */
function resolveCollectionLogPage(data, input) {
  const pages = flattenCollectionLogPages(data);
  if (pages.length === 0) return null;
  const norm = normalizeStatToken(input);
  if (!norm) return null;

  const bossGuess = resolveBossHiscoreName(input);
  if (bossGuess) {
    const match = pages.find((p) => hiscoreMatchKey(p.name) === hiscoreMatchKey(bossGuess));
    if (match) return match;
  }

  const exact = pages.find((p) => normalizeStatToken(p.name) === norm);
  if (exact) return exact;

  if (norm.length >= 3) {
    const candidates = pages.filter((p) => normalizeStatToken(p.name).startsWith(norm));
    if (candidates.length === 1) return candidates[0];
  }
  return null;
}

/**
 * Looks up pet ownership via RuneProfile. Every pet in the game is
 * aggregated onto one page named "All Pets" (confirmed against a live
 * RuneProfile account: it lives under the "Other" tab, alongside each pet
 * ALSO appearing on its own boss/skill's page — e.g. "Pet chaos elemental"
 * shows up on both "Chaos Elemental" and "All Pets"). We match "All Pets"
 * specifically rather than any page whose name merely contains "pet", since
 * page names like "Barbarian Assault" or "Nex" don't mention pets at all
 * but still nest a pet item inside them, and we only want the de-duplicated
 * all-up list. We scan every tab (not just "Other") so this keeps working
 * even if RuneProfile ever reorganizes it. Each returned pet keeps its
 * quantity (RuneProfile tracks re-obtaining the same pet as a dupe count,
 * same as any other collection log item), so a player can be shown "xN" for
 * any pet they've gotten more than once.
 * `config.runeProfileFetcher`, when set, replaces this entirely (test hook).
 */
async function fetchRuneProfilePets(rsn) {
  if (typeof config.runeProfileFetcher === "function") {
    return config.runeProfileFetcher(rsn);
  }
  const result = await fetchRuneProfileCollectionLog(rsn);
  if (!result.ok) return { ok: false, notFound: result.notFound, error: result.error };

  const petsPage = flattenCollectionLogPages(result.data).find((p) => normalizeHiscoreName(p.name) === "all pets");
  const pets = petsPage ? (petsPage.items || []).filter((i) => Number(i.quantity) > 0).map((i) => ({ name: i.name, quantity: Number(i.quantity) })) : [];
  return { ok: true, notFound: false, pets };
}

/**
 * The "you need to set this up" notice for !pets when RuneProfile has no
 * account for the given RSN. Sent as a DM — the closest equivalent to an
 * ephemeral reply available outside of slash-command interactions — so it
 * never clutters the public channel. Falls back to a short-lived, self-
 * deleting channel message only if the user's DMs are closed to the bot.
 */
function buildRuneProfileSetupEmbed(rsn) {
  return new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("RuneProfile Not Set Up")
    .setDescription(
      `I couldn't find **${rsn}** on RuneProfile, so I can't pull pet data for that account.\n\n` +
        "**To show up here, that account needs the free RuneProfile RuneLite plugin:**\n" +
        "1. In RuneLite, open the wrench (Configuration) and go to **Plugin Hub**.\n" +
        "2. Search **RuneProfile** and click **Install**.\n" +
        "3. Log into OSRS, open the **Collection Log**, and click into the **Pets** page at least once — the plugin only uploads pages you've actually opened.\n" +
        "4. It uploads automatically from there (or right-click its sidebar panel and choose **Upload**).\n\n" +
        "Set up at: https://runeprofile.com"
    );
}

async function sendRuneProfileSetupNotice(user, rsn, fallbackChannel) {
  const embed = buildRuneProfileSetupEmbed(rsn);
  const dmSent = await user.send({ embeds: [embed] }).catch(() => null);
  if (dmSent) return;
  // DMs closed — fall back to a brief, self-deleting channel message instead
  // of silently doing nothing.
  const temp = await fallbackChannel?.send({ content: `<@${user.id}>`, embeds: [embed] }).catch(() => null);
  if (temp) {
    const t = setTimeout(() => temp.delete().catch(() => {}), 20000);
    if (typeof t.unref === "function") t.unref();
  }
}

// A single message can't exceed Discord's 4,000-character total text budget
// across all of its text-bearing components -- this caps how many item
// lines go in one message before spilling into a continuation message,
// rather than risk Discord silently rejecting an oversized payload for an
// unusually large category (e.g. a sprawling "Rare drop table" list).
// Deliberately conservative (well under the real 4,000 cap) to leave room
// for the header line's own length, which varies per call.
const ITEM_LIST_CHAR_BUDGET = 3500;

/**
 * Splits `lines` (one per item) into message-sized batches, each one
 * staying under ITEM_LIST_CHAR_BUDGET once `headerText`'s own length
 * (counted only against the first batch, since only the first message
 * includes it) is factored in. Always returns at least one batch (possibly
 * empty), so the header still gets posted on its own when there are zero
 * items.
 */
function batchItemListLines(headerText, lines) {
  const batches = [[]];
  let currentLen = headerText.length;
  for (const line of lines) {
    const addedLen = line.length + 1; // +1 for the joining newline
    if (batches[batches.length - 1].length > 0 && currentLen + addedLen > ITEM_LIST_CHAR_BUDGET) {
      batches.push([]);
      currentLen = 0;
    }
    batches[batches.length - 1].push(line);
    currentLen += addedLen;
  }
  return batches;
}

/**
 * Posts one or more messages for !pets / !log <category>: an optional
 * single banner picture of the overall thing being looked at (e.g. the
 * Tombs of Amascut or Zulrah wiki picture for !log, or the rarest pet in
 * the list for !pets), the header line, and then every `item` ({name,
 * quantity, extra?}, with an "xN" dupe count where quantity > 1 and an
 * optional trailing `.extra` label -- GE price / drop rate -- from
 * enrichItemsWithExtras) as its own compact line of plain text underneath.
 *
 * Every earlier attempt gave each individual item its own picture -- first
 * a cropped same-url embed grid, then a Components V2 Media Gallery, then a
 * small thumbnail next to each item's own row -- and every version was
 * reported live as turning into "a huge scrolling mess" once an account had
 * a lot of items (the common case being an account with 15-20+ pets).
 * Showing just ONE picture for the whole result, with the per-item details
 * as plain text lines underneath, keeps the whole thing to one short,
 * scannable message even for a long list. Chunked into multiple messages
 * only if the list is unusually long (see ITEM_LIST_CHAR_BUDGET above).
 *
 * The banner picture is rendered as a Section's small Thumbnail accessory
 * (next to the header text) rather than a full-width Media Gallery --
 * reported live as rendering far too large/dominant, especially for a
 * simple boss logo image. A Thumbnail accessory is a fixed small box
 * Discord scales any source image down to fit, which both caps its size on
 * screen and (per the same finding that drove the detail-image preference
 * elsewhere) stays sharp rather than blurring up a small source.
 */
async function sendItemListMessage(channel, headerText, items, { bannerImageUrl = null, headerColor = COLOR.main, warnLabel } = {}) {
  const lines = items.map((item) => {
    const qtyPart = item.quantity > 1 ? ` x${item.quantity}` : "";
    const extraPart = item.extra ? ` ${item.extra}` : "";
    return `**${item.name}**${qtyPart}${extraPart}`;
  });
  const batches = batchItemListLines(headerText, lines);

  for (let i = 0; i < batches.length; i++) {
    const container = new ContainerBuilder().setAccentColor(headerColor);
    if (i === 0) {
      if (bannerImageUrl) {
        container.addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText))
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(bannerImageUrl))
        );
      } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));
      }
    }
    if (batches[i].length > 0) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(batches[i].join("\n")));
    }
    await channel
      .send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } })
      .catch((e) => console.warn(`[OsrsStats] Could not post ${warnLabel} ${i === 0 ? "header" : "item batch"}:`, e.message));
  }
}

/**
 * Posts the "!pets" result — see sendItemListMessage. No GE price (pets are
 * untradeable); drop rate only, where the wiki has one on file. The banner
 * picture is the rarest pet in the list (see findRarestItemName) -- a mixed
 * pet list has no single picture that represents "all of them" the way a
 * boss's own wiki picture does for !log, but the rarest pet someone owns is
 * a natural highlight instead. Falls back to no banner picture at all if
 * none of the pets have a comparable rarity on file.
 */
async function sendPetsResult(channel, rsn, pets) {
  const names = pets.map((p) => p.name);
  // Looked up directly (rather than via enrichItemsWithExtras) since the
  // raw rates are also needed here to pick the rarest pet for the banner
  // picture, not just the formatted label text.
  const rates = await fetchWikiDropRates(names).catch(() => new Map());
  const enriched = pets.map((pet) => {
    const extra = buildItemExtraLabel(null, rates.get(pet.name) || null, pet.quantity);
    return extra ? { ...pet, extra } : pet;
  });
  const rarestName = findRarestItemName(pets, rates);
  const bannerImageUrl = rarestName ? await fetchWikiItemImage(rarestName).catch(() => null) : null;
  await sendItemListMessage(channel, `**${rsn}** has **${pets.length}** pet${pets.length === 1 ? "" : "s"}:`, enriched, { bannerImageUrl, warnLabel: "!pets" });
}

/**
 * Finds this collection log page's corresponding OSRS Hiscores activity
 * entry (if any), so !log can show "how many kills/completions" alongside
 * "how many items obtained" -- letting someone tell a mega-spooned (very
 * few kills, lots of items) or cursed (tons of kills, barely any items)
 * account apart at a glance. RuneProfile's own collection log data never
 * includes kill counts, so this cross-references the same official OSRS
 * Hiscores lookup !kc already uses. Not every collection log page has a
 * Hiscores equivalent (plenty of minigames/misc categories aren't tracked
 * there at all) -- returns null rather than guessing in that case.
 */
function findHiscoreActivityForCollectionLogPage(hiscoreData, pageName) {
  const activities = hiscoreData && Array.isArray(hiscoreData.activities) ? hiscoreData.activities : [];
  const candidateNames = [pageName, stripRaidModeSuffix(pageName)];
  for (const candidate of candidateNames) {
    const key = hiscoreMatchKey(candidate);
    const entry = activities.find((a) => hiscoreMatchKey(a.name) === key);
    if (entry && Number(entry.score) > 0) return entry;
  }
  return null;
}

// The three raids whose Hiscores track a separately-counted harder
// difficulty as its own activity, even though their collection log merges
// every difficulty's loot into ONE page (so e.g. !log toa's item list
// covers normal/entry/expert all at once -- there's no separate "expert
// mode" collection log page to resolve against). Confirmed against the
// real OSRS Hiscores activity list: "Chambers of Xeric: Challenge Mode",
// "Theatre of Blood: Hard Mode", "Tombs of Amascut: Expert Mode".
const RAID_HISCORE_HARD_MODE_LABEL = {
  [normalizeStatToken("Chambers of Xeric")]: "Challenge Mode",
  [normalizeStatToken("Theatre of Blood")]: "Hard Mode",
  [normalizeStatToken("Tombs of Amascut")]: "Expert Mode",
};

/**
 * An EXACT (no base-raid fallback) Hiscores activity name lookup -- unlike
 * findHiscoreActivityForCollectionLogPage, which deliberately falls back to
 * a raid's base-mode entry when queried with a suffixed name that isn't
 * itself ranked (so a !log category named with a mode suffix still shows
 * SOME completions line). That fallback is wrong for finding a raid's
 * harder-difficulty entry specifically: if the harder difficulty has never
 * been completed, this must resolve to null, not silently substitute the
 * base raid's own (unrelated) completion count as if it were the harder
 * difficulty's.
 */
function findHiscoreActivityExact(hiscoreData, activityName) {
  const activities = hiscoreData && Array.isArray(hiscoreData.activities) ? hiscoreData.activities : [];
  const key = hiscoreMatchKey(activityName);
  const entry = activities.find((a) => hiscoreMatchKey(a.name) === key);
  return entry && Number(entry.score) > 0 ? entry : null;
}

/**
 * Looks up BOTH a collection log page's normal-mode Hiscores entry (see
 * findHiscoreActivityForCollectionLogPage) AND, for the three raids above,
 * that raid's separately-tracked harder-difficulty entry -- so !log can
 * show both completion counts side by side (e.g. "150 normal / 80 expert")
 * instead of only ever showing the normal-mode count for a raid where the
 * harder difficulty is a meaningfully different (and often much rarer)
 * accomplishment. Returns `{ normal, hardMode, hardModeLabel }`;
 * `hardMode`/`hardModeLabel` are null for anything that isn't one of these
 * three raids, or when that raid's harder difficulty has never actually
 * been completed.
 */
function findHiscoreActivitiesForCollectionLogPage(hiscoreData, pageName) {
  const normal = findHiscoreActivityForCollectionLogPage(hiscoreData, pageName);
  const basePageName = stripRaidModeSuffix(pageName);
  const hardModeLabel = RAID_HISCORE_HARD_MODE_LABEL[normalizeStatToken(basePageName)] || null;
  const hardMode = hardModeLabel ? findHiscoreActivityExact(hiscoreData, `${basePageName}: ${hardModeLabel}`) : null;
  return { normal, hardMode, hardModeLabel };
}

/**
 * Builds the trailing ", N kills/completions recorded" header clause from
 * the result of findHiscoreActivitiesForCollectionLogPage. For an ordinary
 * boss/activity (no harder difficulty to merge in), or a raid where the
 * harder difficulty has never been completed, this is unchanged from
 * before: a single plain count. For one of the three raids where the
 * harder difficulty HAS been completed, both counts are shown side by side
 * instead, labeled by difficulty.
 */
function formatHiscoreCompletionsClause({ normal, hardMode, hardModeLabel }) {
  if (hardModeLabel && hardMode) {
    const normalScore = normal ? Number(normal.score) : 0;
    const hardScore = Number(hardMode.score);
    return `, **${normalScore.toLocaleString()}** normal / **${hardScore.toLocaleString()}** ${hardModeLabel} kills/completions recorded`;
  }
  if (!normal) return "";
  const kc = Number(normal.score);
  return `, **${kc.toLocaleString()}** kill${kc === 1 ? "" : "s"}/completion${kc === 1 ? "" : "s"} recorded`;
}

/**
 * Posts the "!log <category>" result — see sendItemListMessage.
 * `hiscoreActivities` is from findHiscoreActivitiesForCollectionLogPage (may
 * be `{ normal: null, hardMode: null, hardModeLabel: null }` if there's no
 * Hiscores match at all). Items are enriched with their current GE value
 * (scoped by item name, since price isn't source-specific) and the wiki's
 * listed drop rate for THIS specific source (scoped by `page.name`, so e.g.
 * an item obtainable from multiple places shows the rate for the
 * boss/category actually being looked at here, not some unrelated source of
 * the same item). The banner picture is the category's own OSRS Wiki
 * picture (the same lookup !kc uses for a boss, since a collection log
 * category name is almost always the exact same boss/raid/minigame name) --
 * one picture for the whole result, not one per item. The GE-price lookup
 * and the banner-picture lookup are independent of each other, so they run
 * concurrently rather than one after the other.
 */
async function sendCollectionLogResult(channel, rsn, page, ownedItems, hiscoreActivities) {
  const progress = Number.isFinite(page.obtained) && Number.isFinite(page.total) ? ` (**${page.obtained}/${page.total}**)` : "";
  const kcLine = formatHiscoreCompletionsClause(hiscoreActivities || {});
  const header = `**${rsn}**'s **${page.name}**${progress} collection log — **${ownedItems.length}** item${ownedItems.length === 1 ? "" : "s"} obtained${kcLine}:`;
  const [enriched, bannerImageUrl] = await Promise.all([
    enrichItemsWithExtras(ownedItems, { includePrice: true, pageNameHint: page.name }),
    fetchWikiImage(wikiTitleForBoss(page.name)).catch(() => null),
  ]);
  // Colored red per request, so the category name/stats stand out distinctly
  // from the item list underneath it.
  await sendItemListMessage(channel, header, enriched, { bannerImageUrl, headerColor: COLOR.bad, warnLabel: "!log" });
}

/**
 * Handles one message in the OSRS stats channel. Returns false (and leaves
 * the message untouched) if it isn't a recognized !lvl/!kc/!pets/!log command at
 * all — e.g. ordinary chat that happens to mention "kc" in passing. Once a
 * message IS recognized as a command attempt, it's always deleted (even on
 * a typo'd boss/skill name or an RSN that isn't on the Hiscores) so the
 * channel stays clean, matching how these commands behave in-game.
 */
async function handleOsrsStatsCommand(message) {
  const parsed = parseOsrsStatsCommand(message.content);
  if (!parsed) return false;

  await message.delete().catch((e) =>
    console.warn(`[OsrsStats] Could not delete command message (channel ${message.channelId}, message ${message.id}):`, e.message)
  );

  if (parsed.type === "pets") {
    const result = await fetchRuneProfilePets(parsed.rsn);
    if (result.notFound) {
      await sendRuneProfileSetupNotice(message.author, parsed.rsn, message.channel);
    } else if (!result.ok) {
      await sendOsrsStatsNotice(message.channel, message.author.id, `Couldn't reach RuneProfile to look up **${parsed.rsn}**'s pets right now — try again in a bit.`);
    } else if (result.pets.length === 0) {
      await message.channel
        .send({ embeds: [new EmbedBuilder().setColor(COLOR.main).setDescription(`**${parsed.rsn}** doesn't have any pets logged on RuneProfile yet.`)], allowedMentions: { parse: [] } })
        .catch(() => {});
    } else {
      await sendPetsResult(message.channel, parsed.rsn, result.pets);
    }
    return true;
  }

  if (parsed.type === "log") {
    // The collection log and the Hiscores are two entirely separate
    // RuneProfile/Jagex lookups for the same RSN -- fetched concurrently
    // rather than one after the other, since the Hiscores result doesn't
    // depend on the collection log result at all.
    const [result, hiscoreData] = await Promise.all([fetchRuneProfileCollectionLog(parsed.rsn), fetchPlayerHiscores(parsed.rsn).catch(() => null)]);
    if (result.notFound) {
      await sendRuneProfileSetupNotice(message.author, parsed.rsn, message.channel);
      return true;
    }
    if (!result.ok) {
      await sendOsrsStatsNotice(message.channel, message.author.id, `Couldn't reach RuneProfile to look up **${parsed.rsn}**'s collection log right now — try again in a bit.`);
      return true;
    }
    const page = resolveCollectionLogPage(result.data, parsed.alias);
    if (!page) {
      await sendOsrsStatsNotice(
        message.channel,
        message.author.id,
        `I couldn't match "${parsed.alias}" to one of **${parsed.rsn}**'s collection log categories. Try the full name, e.g. \`!log zulrah ${parsed.rsn}\`.`
      );
      return true;
    }
    const owned = (page.items || []).filter((i) => Number(i.quantity) > 0).map((i) => ({ name: i.name, quantity: Number(i.quantity) }));
    if (owned.length === 0) {
      await message.channel
        .send({ embeds: [new EmbedBuilder().setColor(COLOR.main).setDescription(`**${parsed.rsn}** hasn't obtained anything from **${page.name}** yet.`)], allowedMentions: { parse: [] } })
        .catch(() => {});
    } else {
      const hiscoreActivities = hiscoreData ? findHiscoreActivitiesForCollectionLogPage(hiscoreData, page.name) : {};
      await sendCollectionLogResult(message.channel, parsed.rsn, page, owned, hiscoreActivities);
    }
    return true;
  }

  const isLvl = parsed.type === "lvl";
  const canonicalName = isLvl ? resolveSkillHiscoreName(parsed.alias) : resolveBossHiscoreName(parsed.alias);
  if (!canonicalName) {
    await sendOsrsStatsNotice(
      message.channel,
      message.author.id,
      isLvl
        ? `I don't recognize the skill "${parsed.alias}". Use the skill's name with no spaces, e.g. \`!lvl woodcutting ${parsed.rsn}\`.`
        : `I don't recognize the boss "${parsed.alias}". Use the boss's name with no spaces (e.g. \`kbd\`, \`cox\`, \`zulrah\`), e.g. \`!kc zulrah ${parsed.rsn}\`.`
    );
    return true;
  }

  const hiscoreData = await fetchPlayerHiscores(parsed.rsn);
  if (!hiscoreData) {
    await sendOsrsStatsNotice(message.channel, message.author.id, `Couldn't find **${parsed.rsn}** on the OSRS Hiscores — double check the spelling/capitalization.`);
    return true;
  }

  if (isLvl) {
    const entry = (hiscoreData.skills || []).find((s) => hiscoreMatchKey(s.name) === hiscoreMatchKey(canonicalName));
    const level = entry ? Number(entry.level) : 0;
    if (!entry || level <= 0) {
      await sendOsrsStatsNotice(message.channel, message.author.id, `**${parsed.rsn}** doesn't have a recorded ${canonicalName} level yet.`);
      return true;
    }
    const rank = Number(entry.rank);
    const xp = Number(entry.xp);
    const embed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setDescription(
        `**${parsed.rsn}** has level **${level}** ${canonicalName} (**${xp.toLocaleString()}** XP${rank > 0 ? `, rank #${rank.toLocaleString()}` : ""}).`
      );
    const skillImg = await fetchWikiImage(wikiTitleForSkill(canonicalName)).catch(() => null);
    if (skillImg) embed.setThumbnail(skillImg);
    await message.channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch((e) => console.warn("[OsrsStats] Could not post !lvl result:", e.message));
    return true;
  }

  // kc
  const entry = (hiscoreData.activities || []).find((a) => hiscoreMatchKey(a.name) === hiscoreMatchKey(canonicalName));
  const kc = entry ? Number(entry.score) : -1;
  // A boss/activity a player has never done is reported by the real
  // Hiscores as score: 0 alongside rank: -1 -- NOT a negative score (that
  // was a wrong assumption; confirmed against live data). Since appearing
  // on the Hiscores at all (rank > 0) always requires at least 1 kill,
  // score <= 0 reliably means "no recorded kills" in every real case.
  if (!entry || kc <= 0) {
    await message.channel
      .send({ embeds: [new EmbedBuilder().setColor(COLOR.main).setDescription(`**${parsed.rsn}** hasn't recorded any kills at **${canonicalName}** yet (unranked).`)], allowedMentions: { parse: [] } })
      .catch(() => {});
    return true;
  }
  const rank = Number(entry.rank);
  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setDescription(`**${parsed.rsn}** has a Kill Count of **${kc.toLocaleString()}** at **${canonicalName}**${rank > 0 ? ` (rank #${rank.toLocaleString()})` : ""}.`);
  const bossImg = await fetchWikiImage(wikiTitleForBoss(canonicalName)).catch(() => null);
  if (bossImg) embed.setThumbnail(bossImg);
  await message.channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch((e) => console.warn("[OsrsStats] Could not post !kc result:", e.message));
  return true;
}

// ================= WEEKLY HISCORES SNAPSHOT & RECAP =================
// Every Sunday at 5:00 PM Central, Heimdall snapshots every active member's OSRS
// hiscores (skills + bosses/raids/minigames) plus their current Rank XP, diffs
// that snapshot against the one taken the previous Sunday, and posts a recap
// embed summarizing the week's top performers to WEEKLY_RECAP_CHANNEL_ID.

function getRecapWindowByIndex(weekIndex) {
  const endCal = addCalendarDays(
    WEEKLY_RECAP_ANCHOR_DATE.year,
    WEEKLY_RECAP_ANCHOR_DATE.month,
    WEEKLY_RECAP_ANCHOR_DATE.day,
    weekIndex * 7
  );
  const startCal = addCalendarDays(
    WEEKLY_RECAP_ANCHOR_DATE.year,
    WEEKLY_RECAP_ANCHOR_DATE.month,
    WEEKLY_RECAP_ANCHOR_DATE.day,
    weekIndex * 7 - 7
  );

  const startsAtMs = centralTimeToUtcMs(startCal.year, startCal.month, startCal.day, WEEKLY_RECAP_HOUR, 0, 0);
  const endsAtMs = centralTimeToUtcMs(endCal.year, endCal.month, endCal.day, WEEKLY_RECAP_HOUR, 0, 0);

  return {
    weekIndex,
    weekKey: endCal.isoDate, // the Sunday this recap covers, e.g. "2026-11-01"
    startsAtMs,
    endsAtMs,
    startsAtIso: new Date(startsAtMs).toISOString(),
    endsAtIso: new Date(endsAtMs).toISOString(),
  };
}

// Finds the most recently completed recap window (the latest Sunday 5pm Central
// boundary that has already passed, relative to `asOfDate`), or null if the very
// first recap window hasn't happened yet.
function findMostRecentCompletedRecapWindow(asOfDate = new Date()) {
  const nowMs = (asOfDate instanceof Date ? asOfDate : new Date(asOfDate)).getTime();
  const week0 = getRecapWindowByIndex(0);
  if (nowMs < week0.endsAtMs) return null;

  const approxWeekMs = 7 * 24 * 60 * 60 * 1000;
  let idx = Math.max(0, Math.floor((nowMs - week0.endsAtMs) / approxWeekMs));
  while (getRecapWindowByIndex(idx + 1).endsAtMs <= nowMs) idx++;
  while (idx > 0 && getRecapWindowByIndex(idx).endsAtMs > nowMs) idx--;
  return getRecapWindowByIndex(idx);
}

function extractMemberHiscoreSnapshot(hiscoreData) {
  const skills = {};
  const activities = {};
  if (hiscoreData && typeof hiscoreData === "object") {
    for (const s of Array.isArray(hiscoreData.skills) ? hiscoreData.skills : []) {
      if (!s || !s.name) continue;
      const xp = Number(s.xp);
      skills[s.name] = Number.isFinite(xp) && xp > 0 ? xp : 0;
    }
    for (const a of Array.isArray(hiscoreData.activities) ? hiscoreData.activities : []) {
      if (!a || !a.name) continue;
      const score = Number(a.score);
      activities[a.name] = Number.isFinite(score) && score > 0 ? score : 0;
    }
  }
  return { skills, activities };
}

function sumSkillGain(prevSkills, currSkills, skillName) {
  const prevXp = Number(prevSkills?.[skillName]) || 0;
  const currXp = Number(currSkills?.[skillName]) || 0;
  return Math.max(0, currXp - prevXp);
}

// Sums the gain across every raw hiscores entry that matches `hiscoreNames`
// (handles grouped bosses like "Dagannoth Kings" that span multiple hiscores rows).
function sumActivityGain(prevActivities, currActivities, hiscoreNames) {
  const matchNames = new Set((hiscoreNames || []).map(normalizeHiscoreName));
  const rawNames = new Set([
    ...Object.keys(prevActivities || {}),
    ...Object.keys(currActivities || {}),
  ]);
  let gained = 0;
  for (const rawName of rawNames) {
    if (!matchNames.has(normalizeHiscoreName(rawName))) continue;
    const prevVal = Number(prevActivities?.[rawName]) || 0;
    const currVal = Number(currActivities?.[rawName]) || 0;
    gained += Math.max(0, currVal - prevVal);
  }
  return gained;
}

function topN(entries, n = 5) {
  return entries
    .filter((e) => e.amount > 0)
    .sort((a, b) => (b.amount !== a.amount ? b.amount - a.amount : a.name.localeCompare(b.name)))
    .slice(0, n);
}

function formatLeaderboardLines(entries, unitLabel) {
  if (!entries || entries.length === 0) {
    return `*No clan members gained ${unitLabel} this week.*`;
  }
  const medals = ["🥇", "🥈", "🥉"];
  return entries
    .map((e, idx) => {
      const prefix = idx < 3 ? `${medals[idx]} ` : `\`#${idx + 1}\` `;
      return `${prefix}**${e.name}** — **+${e.amount.toLocaleString()} ${unitLabel}**`;
    })
    .join("\n");
}

async function loadPreviousRecapSnapshots(supabase, beforeWeekKey) {
  const byRsn = new Map();
  if (!supabase) return byRsn;
  try {
    const { data, error } = await supabase
      .from("weekly_recap_snapshots")
      .select("*")
      .lt("week_key", beforeWeekKey)
      .order("week_key", { ascending: false })
      .limit(2000);
    if (error || !data || data.length === 0) return byRsn;

    const latestWeekKey = data[0].week_key;
    for (const row of data) {
      if (row.week_key !== latestWeekKey) continue;
      byRsn.set(String(row.rsn).trim().toLowerCase(), row);
    }
  } catch (e) {
    console.error("[WeeklyRecap] Could not load previous snapshots:", e.message);
  }
  return byRsn;
}

async function saveRecapSnapshots(supabase, rows) {
  if (!supabase || !rows || rows.length === 0) return;
  try {
    await supabase.from("weekly_recap_snapshots").upsert(rows, { onConflict: "week_key,rsn" });
  } catch (e) {
    console.error("[WeeklyRecap] Could not save snapshots:", e.message);
  }
}

// Top 5 Honour Marks earned this week, read straight from the Honour Marks
// ledger (`hm_transactions`) and resolved to a display name via `hm_members`.
/**
 * Builds a map of Discord user_id -> current server display name (the
 * member's server nickname if set, else their global username) for every
 * human guild member. The Weekly Recap uses this so leaderboard names show
 * each member's actual server nickname — not a stored RSN or a Discord
 * username. Returns an empty Map (never null) if the guild member list
 * couldn't be fetched, so callers fall back to their stored names.
 */
async function getServerNicknameMap() {
  const map = new Map();
  if (!client.guilds?.cache || client.guilds.cache.size === 0) return map;
  for (const guild of client.guilds.cache.values()) {
    try {
      const members = await guild.members.fetch({ time: 30000 });
      for (const member of members.values()) {
        if (member.user?.bot) continue;
        const name = String(member.displayName || member.user?.username || "").trim();
        if (name) map.set(member.id, name);
      }
    } catch (err) {
      console.error("[WeeklyRecap] Could not fetch guild members for nickname resolution:", err.message);
      // Fall back to whatever's already cached from the gateway.
      if (guild.members.cache && guild.members.cache.size > 0) {
        for (const member of guild.members.cache.values()) {
          if (member.user?.bot) continue;
          const name = String(member.displayName || member.user?.username || "").trim();
          if (name) map.set(member.id, name);
        }
      }
    }
  }
  return map;
}

async function computeHonourMarksLeaderboard(supabase, window, nicknameByUserId) {
  if (!supabase) return [];
  try {
    const { data: txRows, error: txErr } = await supabase
      .from("hm_transactions")
      .select("user_id, delta")
      .gte("created_at", window.startsAtIso)
      .lt("created_at", window.endsAtIso)
      .gt("delta", 0);
    if (txErr || !txRows || txRows.length === 0) return [];

    const totals = new Map();
    for (const row of txRows) {
      const uid = String(row.user_id);
      totals.set(uid, (totals.get(uid) || 0) + (Number(row.delta) || 0));
    }

    const userIds = [...totals.keys()];
    const { data: memberRows } = await supabase
      .from("hm_members")
      .select("user_id, rsn, display_name")
      .in("user_id", userIds);
    const nameByUserId = new Map((memberRows || []).map((m) => [String(m.user_id), m]));

    const entries = userIds.map((uid) => {
      const m = nameByUserId.get(uid);
      // Prefer the member's current server nickname; fall back to the stored
      // display_name / RSN only when Discord couldn't resolve them.
      const name = (nicknameByUserId && nicknameByUserId.get(uid)) || (m && (m.display_name || m.rsn)) || `User ${uid}`;
      return { name, amount: totals.get(uid) };
    });

    return topN(entries, 5);
  } catch (e) {
    console.error("[WeeklyRecap] Could not compute Honour Marks leaderboard:", e.message);
    return [];
  }
}

const RECAP_COMBAT_SKILLS = new Set(["Attack", "Defence", "Strength", "Hitpoints", "Magic", "Ranged", "Prayer"]);

function formatClanHighlights(entries, unit, empty) {
  return entries?.length
    ? entries.map((entry, index) => `**${index + 1}. ${entry.name}** — +${entry.amount.toLocaleString()} ${unit} clan-wide`).join("\n")
    : empty;
}

function buildWeeklyRecapEmbed(window, data) {
  const dateLabel = window.weekKey;
  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle("📊 Weekly Clan Recap")
    .setDescription(`Highlights from the week ending **${dateLabel}** (Sunday 5:00 PM Central).\n\nCombat Earners: combined combat XP. Skillers: all other skill XP. Hitpoints is excluded only from the most-trained skill highlights.`)
    .addFields(
      { name: "🏆 Top 5 XP Gainers", value: formatLeaderboardLines(data.xpGainers, "XP"), inline: false },
      { name: "⚔️ Top 5 Combat Earners", value: formatLeaderboardLines(data.slayers, "Combat XP"), inline: false },
      { name: "🛠️ Top 5 Skillers", value: formatLeaderboardLines(data.skillers, "Skilling XP"), inline: false },
      { name: "⚔️ Top 5 PvMers", value: formatLeaderboardLines(data.pvmers, "Kills"), inline: false },
      { name: "🛡️ Top 5 Raiders", value: formatLeaderboardLines(data.raiders, "Completions"), inline: false },
      { name: "📈 Top 5 Rank XP Earners", value: formatLeaderboardLines(data.rankXpEarners, "Rank XP"), inline: false },
      { name: "🪙 Top 5 Honour Marks Earners", value: formatLeaderboardLines(data.hmEarners, "Honour Marks"), inline: false },
      {
        name: "💪 Top 3 Most Trained Skills",
        value: formatClanHighlights(data.mostTrainedSkills, "XP", "*No skill XP was gained this week.*"),
        inline: false,
      },
      {
        name: "💀 Top 3 Most Killed Bosses",
        value: formatClanHighlights(data.mostKilledBosses, "KC", "*No boss kills were recorded this week.*"),
        inline: false,
      },
      {
        name: "🗿 Most Popular Raid",
        value: data.mostPopularRaid
          ? `**${data.mostPopularRaid.name}** — +${data.mostPopularRaid.amount.toLocaleString()} completions clan-wide`
          : "*No raids were completed this week.*",
        inline: true,
      },
      {
        name: "🎮 Most Popular Minigame",
        value: data.mostPopularMinigame
          ? `**${data.mostPopularMinigame.name}** — +${data.mostPopularMinigame.amount.toLocaleString()} completions clan-wide`
          : "*No minigames were completed this week.*",
        inline: true,
      }
    )
    .setFooter({ text: "Odinheim Heimdall — Weekly Recap" })
    .setTimestamp(new Date());

  return { embeds: [embed] };
}

// The very first recap window ever (or the first one after any gap where no
// prior snapshot exists for anyone) has nothing to diff against, so it can
// only capture a baseline, not show real gains. That used to return silently
// with nothing posted anywhere a member could see — from the clan's
// perspective, indistinguishable from the feature being completely broken.
// This posts a short, explicit heads-up instead, so "is this thing even
// running?" has a visible answer the same week tracking actually starts.
function buildBaselineAnnouncementEmbed(window, memberCount) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle("📊 Weekly Clan Recap — Tracking Started")
    .setDescription(
      `Captured this week's starting OSRS hiscores snapshot for **${memberCount}** active clan member` +
      `${memberCount === 1 ? "" : "s"} (week ending **${window.weekKey}**, Sunday 5:00 PM Central).\n\n` +
      `There's nothing to compare it against yet, so there's no leaderboard this week — next **Sunday at ` +
      `5:00 PM Central**, the first full Weekly Recap (XP gains, boss kills, raid completions, Rank XP, and ` +
      `Honour Marks) will post right here.`
    )
    .setFooter({ text: "Odinheim Heimdall — Weekly Recap" })
    .setTimestamp(new Date());

  return { embeds: [embed] };
}

/**
 * Accumulates one member's week-over-week gains into the shared recap
 * totals. Extracted so the live run (which fetches fresh hiscores and saves
 * snapshots) and a repost (which recomputes from already-stored snapshots)
 * share identical diff math. `acc` carries the xpGainers/pvmers/raiders/
 * rankXpEarners arrays and the skill/boss/raid/minigame total maps.
 */
function accumulateRecapGains(acc, rsn, prev, curr) {
  if (!prev) return; // no baseline yet for this member; starts counting next week
  const prevSkills = prev.skills || {};
  const prevActivities = prev.activities || {};

  let memberXpGained = 0;
  let combatXpGained = 0;
  let skillingXpGained = 0;
  for (const s of OSRS_SKILLS) {
    const gained = sumSkillGain(prevSkills, curr.skills, s.name);
    memberXpGained += gained; // Hitpoints XP still counts toward total XP gained.
    if (RECAP_COMBAT_SKILLS.has(s.name)) combatXpGained += gained;
    else skillingXpGained += gained;
    if (gained > 0 && s.name !== "Hitpoints") acc.skillTotals.set(s.name, (acc.skillTotals.get(s.name) || 0) + gained);
  }
  if (memberXpGained > 0) acc.xpGainers.push({ name: rsn, amount: memberXpGained });

  if (combatXpGained > 0) acc.slayers.push({ name: rsn, amount: combatXpGained });
  if (skillingXpGained > 0) acc.skillers.push({ name: rsn, amount: skillingXpGained });

  let memberPvmGained = 0;
  for (const b of PVM_BOSS_ENTRIES) {
    const gained = sumActivityGain(prevActivities, curr.activities, b.hiscoreNames);
    memberPvmGained += gained;
    if (gained > 0) acc.bossTotals.set(b.name, (acc.bossTotals.get(b.name) || 0) + gained);
  }
  if (memberPvmGained > 0) acc.pvmers.push({ name: rsn, amount: memberPvmGained });

  let memberRaidGained = 0;
  for (const r of RAID_BOSS_ENTRIES) {
    const gained = sumActivityGain(prevActivities, curr.activities, r.hiscoreNames);
    memberRaidGained += gained;
    if (gained > 0) acc.raidTotals.set(r.name, (acc.raidTotals.get(r.name) || 0) + gained);
  }
  if (memberRaidGained > 0) acc.raiders.push({ name: rsn, amount: memberRaidGained });

  for (const mg of OSRS_MINIGAMES) {
    const gained = sumActivityGain(prevActivities, curr.activities, mg.hiscoreNames);
    if (gained > 0) acc.minigameTotals.set(mg.name, (acc.minigameTotals.get(mg.name) || 0) + gained);
  }

  const rankXpGained = Math.max(0, (Number(curr.rank_xp) || 0) - (Number(prev.rank_xp) || 0));
  if (rankXpGained > 0) acc.rankXpEarners.push({ name: rsn, amount: rankXpGained });
}

function newRecapAccumulator() {
  return {
    xpGainers: [],
    slayers: [],
    skillers: [],
    pvmers: [],
    raiders: [],
    rankXpEarners: [],
    skillTotals: new Map(OSRS_SKILLS.filter((s) => s.name !== "Hitpoints").map((s) => [s.name, 0])),
    bossTotals: new Map(PVM_BOSS_ENTRIES.map((b) => [b.name, 0])),
    raidTotals: new Map(RAID_BOSS_ENTRIES.map((b) => [b.name, 0])),
    minigameTotals: new Map(OSRS_MINIGAMES.map((m) => [m.name, 0])),
  };
}

async function runWeeklyRecap(window, now = new Date()) {
  const supabase = getSupabase();
  if (!supabase) return null;

  // Idempotency guard: if this week's snapshot already exists, it was already
  // processed (e.g. the bot restarted right after posting). Don't post twice.
  try {
    const { data: already } = await supabase
      .from("weekly_recap_snapshots")
      .select("rsn")
      .eq("week_key", window.weekKey)
      .limit(1);
    if (already && already.length > 0) return null;
  } catch (e) {
    console.error("[WeeklyRecap] Idempotency check failed:", e.message);
  }

  const { data: memberRows, error } = await supabase
    .from("clan_members")
    .select("*")
    .eq("active", true);
  if (error) {
    console.error("[WeeklyRecap] Could not read clan_members:", error.message);
    return null;
  }
  const members = (memberRows || []).filter((m) => m && String(m.rsn || "").trim());
  if (members.length === 0) {
    console.warn(`[WeeklyRecap] No active clan members with an RSN set for week ${window.weekKey} — skipping.`);
    return null;
  }

  const prevByRsn = await loadPreviousRecapSnapshots(supabase, window.weekKey);
  const isFirstRun = prevByRsn.size === 0;

  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const snapshotRows = [];

  // Hitpoints is excluded from "Most Trained Skill" only (not from the Top 5
  // XP Gainers total) — every combat style trains it passively, so it would
  // win this almost every single week regardless of what anyone was actually
  // training, making the highlight meaningless.
  const acc = newRecapAccumulator();

  for (const member of members) {
    const rsn = String(member.rsn).trim();
    const key = rsn.toLowerCase();
    const hiscoreData = await fetchPlayerHiscores(rsn);
    const snapshot = extractMemberHiscoreSnapshot(hiscoreData);

    const curr = {
      skills: snapshot.skills,
      activities: snapshot.activities,
      rank_xp: Number(member.xp) || 0,
    };
    snapshotRows.push({
      week_key: window.weekKey,
      rsn,
      skills: curr.skills,
      activities: curr.activities,
      rank_xp: curr.rank_xp,
      captured_at: nowIso,
    });

    accumulateRecapGains(acc, rsn, prevByRsn.get(key), curr);
  }

  await saveRecapSnapshots(supabase, snapshotRows);

  if (isFirstRun) {
    console.log(`[WeeklyRecap] Baseline captured for week ${window.weekKey}; first full recap will post next week.`);
    const channel = await getWeeklyRecapChannel();
    if (channel) {
      await channel
        .send(buildBaselineAnnouncementEmbed(window, members.length))
        .catch((e) => console.error("[WeeklyRecap] Failed to post baseline announcement:", e.message));
    }
    return null;
  }

  // Resolve leaderboard names to each member's current server nickname
  // (via their linked Discord user_id) rather than the stored RSN.
  const nicknameByUserId = await getServerNicknameMap();
  const userIdByRsn = new Map(
    members.map((m) => [String(m.rsn).trim().toLowerCase(), m.user_id ? String(m.user_id) : null])
  );
  const resolveRsnName = (rsn) => {
    const uid = userIdByRsn.get(String(rsn).trim().toLowerCase());
    return (uid && nicknameByUserId.get(uid)) || rsn;
  };
  const withNicknames = (entries) => entries.map((e) => ({ ...e, name: resolveRsnName(e.name) }));

  const hmEarners = await computeHonourMarksLeaderboard(supabase, window, nicknameByUserId);

  const toEntryList = (map) => [...map.entries()].map(([name, amount]) => ({ name, amount }));
  const pickTop1 = (map) => topN(toEntryList(map), 1)[0] || null;

  const data = {
    xpGainers: withNicknames(topN(acc.xpGainers, 5)),
    slayers: withNicknames(topN(acc.slayers, 5)),
    skillers: withNicknames(topN(acc.skillers, 5)),
    pvmers: withNicknames(topN(acc.pvmers, 5)),
    raiders: withNicknames(topN(acc.raiders, 5)),
    rankXpEarners: withNicknames(topN(acc.rankXpEarners, 5)),
    hmEarners,
    mostTrainedSkills: topN(toEntryList(acc.skillTotals), 3),
    mostKilledBosses: topN(toEntryList(acc.bossTotals), 3),
    mostTrainedSkill: pickTop1(acc.skillTotals),
    mostKilledBoss: pickTop1(acc.bossTotals),
    mostPopularRaid: pickTop1(acc.raidTotals),
    mostPopularMinigame: pickTop1(acc.minigameTotals),
  };

  const payload = buildWeeklyRecapEmbed(window, data);
  const channel = await getWeeklyRecapChannel();
  if (channel) {
    await channel.send(payload).catch((e) => console.error("[WeeklyRecap] Failed to post recap:", e.message));
  }

  return { window, data };
}

/**
 * Regenerates and reposts the recap for an already-completed week from the
 * snapshots stored in the database — without re-fetching hiscores or
 * re-saving snapshots. Used to repost a corrected recap (e.g. after a
 * display-name fix) for the current week. Returns the posted payload, or
 * null if there isn't enough stored data to build a real recap.
 */
async function repostWeeklyRecap(window) {
  const supabase = getSupabase();
  if (!supabase || !window) return null;

  const { data: memberRows } = await supabase
    .from("clan_members")
    .select("*")
    .eq("active", true);
  const members = (memberRows || []).filter((m) => m && String(m.rsn || "").trim());
  if (members.length === 0) return null;

  // This week's stored snapshots (the ones the original recap was built from).
  const { data: currRows } = await supabase
    .from("weekly_recap_snapshots")
    .select("*")
    .eq("week_key", window.weekKey);
  if (!currRows || currRows.length === 0) return null;
  const currByRsn = new Map(currRows.map((r) => [String(r.rsn).trim().toLowerCase(), r]));

  const prevByRsn = await loadPreviousRecapSnapshots(supabase, window.weekKey);
  if (prevByRsn.size === 0) return null; // baseline-only week; nothing to diff

  const acc = newRecapAccumulator();
  for (const member of members) {
    const rsn = String(member.rsn).trim();
    const key = rsn.toLowerCase();
    const curr = currByRsn.get(key);
    if (!curr) continue;
    accumulateRecapGains(acc, rsn, prevByRsn.get(key), curr);
  }

  const nicknameByUserId = await getServerNicknameMap();
  const userIdByRsn = new Map(
    members.map((m) => [String(m.rsn).trim().toLowerCase(), m.user_id ? String(m.user_id) : null])
  );
  const resolveRsnName = (rsn) => {
    const uid = userIdByRsn.get(String(rsn).trim().toLowerCase());
    return (uid && nicknameByUserId.get(uid)) || rsn;
  };
  const withNicknames = (entries) => entries.map((e) => ({ ...e, name: resolveRsnName(e.name) }));

  const hmEarners = await computeHonourMarksLeaderboard(supabase, window, nicknameByUserId);
  const toEntryList = (map) => [...map.entries()].map(([name, amount]) => ({ name, amount }));
  const pickTop1 = (map) => topN(toEntryList(map), 1)[0] || null;

  const data = {
    xpGainers: withNicknames(topN(acc.xpGainers, 5)),
    slayers: withNicknames(topN(acc.slayers, 5)),
    skillers: withNicknames(topN(acc.skillers, 5)),
    pvmers: withNicknames(topN(acc.pvmers, 5)),
    raiders: withNicknames(topN(acc.raiders, 5)),
    rankXpEarners: withNicknames(topN(acc.rankXpEarners, 5)),
    hmEarners,
    mostTrainedSkills: topN(toEntryList(acc.skillTotals), 3),
    mostKilledBosses: topN(toEntryList(acc.bossTotals), 3),
    mostTrainedSkill: pickTop1(acc.skillTotals),
    mostKilledBoss: pickTop1(acc.bossTotals),
    mostPopularRaid: pickTop1(acc.raidTotals),
    mostPopularMinigame: pickTop1(acc.minigameTotals),
  };

  const payload = buildWeeklyRecapEmbed(window, data);
  const channel = await getWeeklyRecapChannel();
  if (channel) {
    await channel.send(payload).catch((e) => console.error("[WeeklyRecap] Failed to repost recap:", e.message));
  }
  return { window, data };
}

let weeklyRecapTimer = null;
let lastFiredRecapWeekKey = null;

function startWeeklyRecapLoop() {
  if (weeklyRecapTimer) clearInterval(weeklyRecapTimer);

  // Check every 60 seconds for whether the most recently completed Sunday
  // 5:00 PM Central recap window has changed since the last time we posted.
  weeklyRecapTimer = setInterval(async () => {
    try {
      const now = new Date();
      const window = findMostRecentCompletedRecapWindow(now);
      if (!window || window.weekKey === lastFiredRecapWeekKey) return;
      lastFiredRecapWeekKey = window.weekKey;
      await runWeeklyRecap(window, now);
    } catch (err) {
      console.error("[WeeklyRecap] Loop error:", err.message);
    }
  }, 60 * 1000);

  if (typeof weeklyRecapTimer.unref === "function") weeklyRecapTimer.unref();
}

async function loadWeeklyEventState(supabase, weekInfo) {
  const weekKey = weekInfo.weekKey;
  if (weeklyEventsMemoryStore.has(weekKey)) {
    return weeklyEventsMemoryStore.get(weekKey);
  }

  const defaultState = {
    weekKey,
    weekIndex: weekInfo.weekIndex,
    eventType: weekInfo.eventType,
    targetName: weekInfo.targetName,
    startsAtIso: weekInfo.startsAtIso,
    endsAtIso: weekInfo.endsAtIso,
    baselines: {},
    standings: [],
    lastPolledAt: null,
  };

  if (!supabase) {
    weeklyEventsMemoryStore.set(weekKey, defaultState);
    return defaultState;
  }

  // 1. Try reading from public.weekly_events table
  try {
    const { data, error } = await supabase
      .from("weekly_events")
      .select("*")
      .eq("week_key", weekKey)
      .maybeSingle?.();
    if (!error && data) {
      const loaded = {
        weekKey,
        weekIndex: weekInfo.weekIndex,
        eventType: data.event_type || weekInfo.eventType,
        targetName: data.target_name || weekInfo.targetName,
        startsAtIso: weekInfo.startsAtIso,
        endsAtIso: weekInfo.endsAtIso,
        baselines: data.baselines && typeof data.baselines === "object" ? data.baselines : {},
        standings: Array.isArray(data.standings) ? data.standings : [],
        lastPolledAt: data.last_polled_at || null,
      };
      weeklyEventsMemoryStore.set(weekKey, loaded);
      return loaded;
    }
  } catch {}

  // 2. Fallback: read latest snapshot from xp_rank_logs if weekly_events table hasn't been created yet
  try {
    const { data: logs } = await supabase
      .from("xp_rank_logs")
      .select("*")
      .eq("event_type", "weekly_event_state")
      .eq("rsn", weekKey)
      .order("created_at", { ascending: false })
      .limit(1);
    if (logs && logs.length > 0 && logs[0].reason) {
      const parsed = JSON.parse(logs[0].reason);
      if (parsed && typeof parsed === "object") {
        const loaded = {
          ...defaultState,
          baselines: parsed.baselines || {},
          standings: Array.isArray(parsed.standings) ? parsed.standings : [],
          lastPolledAt: parsed.lastPolledAt || null,
        };
        weeklyEventsMemoryStore.set(weekKey, loaded);
        return loaded;
      }
    }
  } catch {}

  weeklyEventsMemoryStore.set(weekKey, defaultState);
  return defaultState;
}

async function saveWeeklyEventState(supabase, state) {
  weeklyEventsMemoryStore.set(state.weekKey, state);
  if (!supabase) return;

  const nowIso = new Date().toISOString();
  try {
    const { error } = await supabase.from("weekly_events").upsert(
      {
        week_key: state.weekKey,
        week_index: state.weekIndex,
        event_type: state.eventType,
        target_name: state.targetName,
        starts_at: state.startsAtIso,
        ends_at: state.endsAtIso,
        baselines: state.baselines || {},
        standings: state.standings || [],
        last_polled_at: state.lastPolledAt || nowIso,
        updated_at: nowIso,
      },
      { onConflict: "week_key" }
    );
    if (!error) return;
  } catch {}

  // Fallback persistence into xp_rank_logs if weekly_events table does not exist yet
  try {
    await supabase.from("xp_rank_logs").insert({
      rsn: state.weekKey,
      event_type: "weekly_event_state",
      xp_delta: 0,
      total_xp: (state.standings || []).length,
      old_rank: state.eventType,
      new_rank: state.targetName,
      reason: JSON.stringify({
        baselines: state.baselines || {},
        standings: state.standings || [],
        lastPolledAt: state.lastPolledAt || nowIso,
      }),
    });
  } catch {}
}

async function pollWeeklyEventHiscores(weekInfo, members, existingState, nowDate = new Date()) {
  const activeMembers = (members || []).filter((m) => m && m.active !== false && String(m.rsn || "").trim());
  const baselines = { ...(existingState?.baselines || {}) };
  const standings = [];

  for (const member of activeMembers) {
    const rsn = String(member.rsn).trim();
    const key = rsn.toLowerCase();
    const hiscoreData = await fetchPlayerHiscores(rsn);

    let currentVal = null;
    if (hiscoreData) {
      currentVal = extractHiscoreMetric(hiscoreData, weekInfo.eventType, weekInfo.targetName);
    }

    if (currentVal === null) {
      // If HiScores lookup failed temporarily, keep previous baseline/current value if known
      const prev = baselines[key];
      if (prev && typeof prev.startValue === "number" && typeof prev.currentValue === "number") {
        const gained = Math.max(0, prev.currentValue - prev.startValue);
        if (gained > 0) {
          standings.push({
            rsn: prev.rsn || rsn,
            startValue: prev.startValue,
            currentValue: prev.currentValue,
            gained,
          });
        }
      }
      continue;
    }

    if (!baselines[key] || typeof baselines[key].startValue !== "number") {
      baselines[key] = {
        rsn,
        startValue: currentVal,
        currentValue: currentVal,
      };
    } else {
      baselines[key] = {
        rsn,
        startValue: baselines[key].startValue,
        currentValue: currentVal,
      };
    }

    const gained = Math.max(0, baselines[key].currentValue - baselines[key].startValue);
    if (gained > 0) {
      standings.push({
        rsn,
        startValue: baselines[key].startValue,
        currentValue: baselines[key].currentValue,
        gained,
      });
    }
  }

  // Sort strictly descending by earned XP or kills (tie-break by total XP/KC, then RSN)
  standings.sort((a, b) => {
    if (b.gained !== a.gained) return b.gained - a.gained;
    if (b.currentValue !== a.currentValue) return b.currentValue - a.currentValue;
    return a.rsn.localeCompare(b.rsn);
  });

  const nowIso = (nowDate instanceof Date ? nowDate : new Date(nowDate)).toISOString();
  return {
    weekKey: weekInfo.weekKey,
    weekIndex: weekInfo.weekIndex,
    eventType: weekInfo.eventType,
    targetName: weekInfo.targetName,
    startsAtIso: weekInfo.startsAtIso,
    endsAtIso: weekInfo.endsAtIso,
    baselines,
    standings,
    lastPolledAt: nowIso,
  };
}

function formatWeeklyStandingsLines(standings, eventType) {
  if (!standings || standings.length === 0) {
    return eventType === "sotw"
      ? "*No clan members have earned XP in this skill yet this week. Only members who gain XP are listed here!*"
      : "*No clan members have recorded kills for this boss yet this week. Only members who earn kills are listed here!*";
  }

  const medals = ["🥇", "🥈", "🥉"];
  const lines = standings.slice(0, 25).map((entry, idx) => {
    const rankPrefix = idx < 3 ? `${medals[idx]} ` : `\`#${idx + 1}\` `;
    if (eventType === "sotw") {
      return `${rankPrefix}**${entry.rsn}** — **+${entry.gained.toLocaleString()} XP** *(Total: ${entry.currentValue.toLocaleString()} XP)*`;
    }
    const unit = entry.gained === 1 ? "Kill" : "Kills";
    return `${rankPrefix}**${entry.rsn}** — **+${entry.gained.toLocaleString()} ${unit}** *(Total: ${entry.currentValue.toLocaleString()} KC)*`;
  });

  if (standings.length > 25) {
    lines.push(`*…and ${standings.length - 25} more member(s) with gains this week.*`);
  }
  return lines.join("\n");
}

function getNextTwoHourPollUnix(nowMs, startsAtMs, endsAtMs) {
  if (nowMs < startsAtMs) return Math.floor(startsAtMs / 1000);
  const twoHoursMs = 2 * 60 * 60 * 1000;
  const elapsed = nowMs - startsAtMs;
  const nextPollMs = startsAtMs + (Math.floor(elapsed / twoHoursMs) + 1) * twoHoursMs;
  return Math.floor(Math.min(nextPollMs, endsAtMs) / 1000);
}

function buildSotwEmbedPayload(schedule, currentState, previousSotwState = null) {
  const isCurrentSotw = schedule.current.eventType === "sotw";
  const sotwInfo = schedule.sotw;
  const startUnix = Math.floor(sotwInfo.startsAtMs / 1000);
  const endUnix = Math.floor(sotwInfo.endsAtMs / 1000);

  if (isCurrentSotw) {
    const isRunning = schedule.current.isRunning;
    const remainingText = formatDurationRemaining(sotwInfo.endsAtMs - schedule.nowMs);
    const standings = currentState?.standings || [];
    const nextPollUnix = getNextTwoHourPollUnix(schedule.nowMs, sotwInfo.startsAtMs, sotwInfo.endsAtMs);
    const lastPollUnix = currentState?.lastPolledAt
      ? Math.floor(new Date(currentState.lastPolledAt).getTime() / 1000)
      : null;

    const timerLines = isRunning
      ? [
          `🟢 **CURRENT RUNNING EVENT:** **${sotwInfo.targetName}** *(Skill of the Week)*`,
          `⏱️ **Running Timer:** Ends <t:${endUnix}:R> (**${remainingText} remaining**)`,
          `📅 **Starts:** <t:${startUnix}:F>`,
          `🏁 **Ends:** <t:${endUnix}:F>`,
        ]
      : [
          `⏳ **SCHEDULED EVENT:** **${sotwInfo.targetName}** *(Skill of the Week)*`,
          `⏱️ **Running Timer:** Starts <t:${startUnix}:R> • Ends <t:${endUnix}:R>`,
          `📅 **Starts:** <t:${startUnix}:F>`,
          `🏁 **Ends:** <t:${endUnix}:F>`,
        ];

    const embed = new EmbedBuilder()
      .setColor(COLOR.ok)
      .setTitle(`Skill of the Week — ${sotwInfo.targetName}`)
      .setDescription(timerLines.join("\n"))
      .addFields(
        {
          name: `Leaderboard — Members With ${sotwInfo.targetName} XP Gained (${standings.length})`,
          value: formatWeeklyStandingsLines(standings, "sotw"),
          inline: false,
        },
        {
          name: "OSRS HiScores Tracking (Every 2 Hours)",
          value:
            (lastPollUnix ? `• **Last Synced:** <t:${lastPollUnix}:R>\n` : "") +
            `• **Next Sync:** <t:${nextPollUnix}:R> (<t:${nextPollUnix}:t>)\n` +
            "• **Next Week's Event:** Boss of the Week",
          inline: false,
        }
      )
      .setFooter({ text: "Odinheim Weekly Events • Official OSRS HiScores • Only members who gained XP are listed" })
      .setTimestamp(new Date(schedule.nowMs));

    return { embeds: [embed], components: [] };
  }

  // Boss of the Week is currently running -> Skill of the Week is Up Next
  const prevStandings = previousSotwState?.standings || [];
  const prevTitleSuffix = previousSotwState?.targetName ? ` (Last SOTW: ${previousSotwState.targetName})` : "";

  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("Skill of the Week — Up Next")
    .setDescription(
      `⏸️ **Status:** Alternating Week — **Boss of the Week (${schedule.current.targetName})** is currently active!\n` +
      `⏭️ **Next Skill of the Week:** **${sotwInfo.targetName}**\n` +
      `⏱️ **Starts:** <t:${startUnix}:R> (<t:${startUnix}:F>)\n` +
      `🏁 **Ends:** <t:${endUnix}:F>`
    )
    .addFields({
      name: `Previous Skill of the Week Standings${prevTitleSuffix}`,
      value: prevStandings.length > 0
        ? formatWeeklyStandingsLines(prevStandings, "sotw")
        : "*New Skill of the Week leaderboard will begin when the event starts!*",
      inline: false,
    })
    .setFooter({ text: "Odinheim Weekly Events • Alternates weekly between Skill & Boss of the Week" })
    .setTimestamp(new Date(schedule.nowMs));

  return { embeds: [embed], components: [] };
}

function buildBotwEmbedPayload(schedule, currentState, previousBotwState = null) {
  const isCurrentBotw = schedule.current.eventType === "botw";
  const botwInfo = schedule.botw;
  const startUnix = Math.floor(botwInfo.startsAtMs / 1000);
  const endUnix = Math.floor(botwInfo.endsAtMs / 1000);

  if (isCurrentBotw) {
    const isRunning = schedule.current.isRunning;
    const remainingText = formatDurationRemaining(botwInfo.endsAtMs - schedule.nowMs);
    const standings = currentState?.standings || [];
    const nextPollUnix = getNextTwoHourPollUnix(schedule.nowMs, botwInfo.startsAtMs, botwInfo.endsAtMs);
    const lastPollUnix = currentState?.lastPolledAt
      ? Math.floor(new Date(currentState.lastPolledAt).getTime() / 1000)
      : null;

    const timerLines = isRunning
      ? [
          `🟢 **CURRENT RUNNING EVENT:** **${botwInfo.targetName}** *(Boss of the Week)*`,
          `⏱️ **Running Timer:** Ends <t:${endUnix}:R> (**${remainingText} remaining**)`,
          `📅 **Starts:** <t:${startUnix}:F>`,
          `🏁 **Ends:** <t:${endUnix}:F>`,
        ]
      : [
          `⏳ **SCHEDULED EVENT:** **${botwInfo.targetName}** *(Boss of the Week)*`,
          `⏱️ **Running Timer:** Starts <t:${startUnix}:R> • Ends <t:${endUnix}:R>`,
          `📅 **Starts:** <t:${startUnix}:F>`,
          `🏁 **Ends:** <t:${endUnix}:F>`,
        ];

    const embed = new EmbedBuilder()
      .setColor(COLOR.gold)
      .setTitle(`Boss of the Week — ${botwInfo.targetName}`)
      .setDescription(timerLines.join("\n"))
      .addFields(
        {
          name: `Leaderboard — Members With ${botwInfo.targetName} Kills Earned (${standings.length})`,
          value: formatWeeklyStandingsLines(standings, "botw"),
          inline: false,
        },
        {
          name: "OSRS HiScores Tracking (Every 2 Hours)",
          value:
            (lastPollUnix ? `• **Last Synced:** <t:${lastPollUnix}:R>\n` : "") +
            `• **Next Sync:** <t:${nextPollUnix}:R> (<t:${nextPollUnix}:t>)\n` +
            "• **Next Week's Event:** Skill of the Week",
          inline: false,
        }
      )
      .setFooter({ text: "Odinheim Weekly Events • Official OSRS HiScores • Only members who earned kills are listed" })
      .setTimestamp(new Date(schedule.nowMs));

    return { embeds: [embed], components: [] };
  }

  // Skill of the Week is currently running -> Boss of the Week is Up Next
  const prevStandings = previousBotwState?.standings || [];
  const prevTitleSuffix = previousBotwState?.targetName ? ` (Last BOTW: ${previousBotwState.targetName})` : "";

  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("Boss of the Week — Up Next")
    .setDescription(
      `⏸️ **Status:** Alternating Week — **Skill of the Week (${schedule.current.targetName})** is currently active!\n` +
      `⏭️ **Next Boss of the Week:** **${botwInfo.targetName}**\n` +
      `⏱️ **Starts:** <t:${startUnix}:R> (<t:${startUnix}:F>)\n` +
      `🏁 **Ends:** <t:${endUnix}:F>`
    )
    .addFields({
      name: `Previous Boss of the Week Standings${prevTitleSuffix}`,
      value: prevStandings.length > 0
        ? formatWeeklyStandingsLines(prevStandings, "botw")
        : "*Boss of the Week leaderboard will begin when BOTW starts!*",
      inline: false,
    })
    .setFooter({ text: "Odinheim Weekly Events • Alternates weekly between Skill & Boss of the Week" })
    .setTimestamp(new Date(schedule.nowMs));

  return { embeds: [embed], components: [] };
}

function isSotwPermanentMessage(message) {
  if (!message || message.author?.id !== client.user?.id) return false;
  const title = message.embeds?.[0]?.title || "";
  return title.startsWith("Skill of the Week");
}

function isBotwPermanentMessage(message) {
  if (!message || message.author?.id !== client.user?.id) return false;
  const title = message.embeds?.[0]?.title || "";
  return title.startsWith("Boss of the Week");
}

async function ensureWeeklyEventsMessages(sotwPayload, botwPayload) {
  const channel = await getChannelById(WEEKLY_EVENTS_CHANNEL_ID, "WeeklyEvents");
  if (!channel) return;

  const recent = await fetchRecentMessages(channel, SCAN_PAGES_PERMANENT);
  const myMessages = recent
    .filter((m) => isSotwPermanentMessage(m) || isBotwPermanentMessage(m))
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp); // Oldest first (top-to-bottom in Discord)

  if (myMessages.length >= 2) {
    const [firstMsg, secondMsg, ...dupes] = myMessages;
    await firstMsg.edit(sotwPayload).catch((e) => console.warn("[WeeklyEvents] Could not edit SOTW message:", e.message));
    await secondMsg.edit(botwPayload).catch((e) => console.warn("[WeeklyEvents] Could not edit BOTW message:", e.message));
    for (const d of dupes) {
      await d.delete().catch(() => {});
    }
    return;
  }

  for (const m of myMessages) {
    await m.delete().catch(() => {});
  }
  await channel.send(sotwPayload).catch((e) => console.warn("[WeeklyEvents] Could not send SOTW message:", e.message));
  await channel.send(botwPayload).catch((e) => console.warn("[WeeklyEvents] Could not send BOTW message:", e.message));
  console.log("[WeeklyEvents] Posted permanent Skill of the Week and Boss of the Week embeds.");
}

let weeklyEventsSyncInFlight = false;
let activeWeeklyEventKey = null;
let lastTwoHourSlotPolled = null;

async function syncWeeklyEvents(asOfDate = new Date(), options = {}) {
  if (weeklyEventsSyncInFlight) return null;
  weeklyEventsSyncInFlight = true;
  try {
    const nowDate = asOfDate instanceof Date ? asOfDate : new Date(asOfDate);
    const schedule = getWeeklyEventSchedule(nowDate);
    const supabase = getSupabase();

    let members = options.members || null;
    if (!members && supabase) {
      const { data } = await supabase
        .from("clan_members")
        .select("*")
        .eq("active", true);
      members = data || [];
    }

    let currentState = await loadWeeklyEventState(supabase, schedule.current);
    const prevState = schedule.previous ? await loadWeeklyEventState(supabase, schedule.previous) : null;

    const shouldPollHiscores =
      schedule.current.isRunning &&
      (options.forcePoll === true ||
        !currentState.lastPolledAt ||
        Object.keys(currentState.baselines || {}).length === 0);

    if (shouldPollHiscores && members && members.length > 0) {
      currentState = await pollWeeklyEventHiscores(schedule.current, members, currentState, nowDate);
      await saveWeeklyEventState(supabase, currentState);
    }

    const prevSotwState =
      schedule.previous?.eventType === "sotw" ? prevState : null;
    const prevBotwState =
      schedule.previous?.eventType === "botw" ? prevState : null;

    const sotwPayload = buildSotwEmbedPayload(schedule, currentState, prevSotwState);
    const botwPayload = buildBotwEmbedPayload(schedule, currentState, prevBotwState);

    await ensureWeeklyEventsMessages(sotwPayload, botwPayload);
    activeWeeklyEventKey = schedule.current.weekKey;

    return {
      schedule,
      currentState,
      sotwPayload,
      botwPayload,
    };
  } finally {
    weeklyEventsSyncInFlight = false;
  }
}

let weeklyEventsTimer = null;

function startWeeklyEventsLoop() {
  if (weeklyEventsTimer) clearInterval(weeklyEventsTimer);

  // Check every 60 seconds for:
  //   1. Thursday 23:59 event rollover (switching between Skill of the Week and Boss of the Week)
  //   2. Every 2-hour OSRS HiScores poll starting at 00:00 Friday morning (00:00, 02:00, 04:00, ..., 22:00)
  weeklyEventsTimer = setInterval(async () => {
    try {
      const now = new Date();
      const schedule = getWeeklyEventSchedule(now);
      const twoHoursMs = config.weeklyEventPollIntervalMs ?? WEEKLY_EVENT_POLL_INTERVAL_MS;

      const weekSwitched = activeWeeklyEventKey && activeWeeklyEventKey !== schedule.current.weekKey;
      const currentSlot =
        schedule.nowMs >= schedule.current.startsAtMs
          ? `${schedule.current.weekKey}_slot_${Math.floor((schedule.nowMs - schedule.current.startsAtMs) / twoHoursMs)}`
          : `${schedule.current.weekKey}_prestart`;

      const slotChanged = currentSlot !== lastTwoHourSlotPolled && schedule.nowMs >= schedule.current.startsAtMs;

      if (weekSwitched || slotChanged) {
        lastTwoHourSlotPolled = currentSlot;
        await syncWeeklyEvents(now, { forcePoll: true });
      }
    } catch (err) {
      console.error("[WeeklyEvents] Loop error:", err.message);
    }
  }, 60 * 1000);

  if (typeof weeklyEventsTimer.unref === "function") weeklyEventsTimer.unref();
}

// ================= RANKING SYSTEM: GROWTH CHART, PERMANENT RANK LIST, ALERTS & LOGS =================
const SHORT_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

const FONT_5X7 = {
  "0": ["01110","10001","10011","10101","11001","10001","01110"],
  "1": ["00100","01100","00100","00100","00100","00100","01110"],
  "2": ["01110","10001","00001","00010","00100","01000","11111"],
  "3": ["11110","00001","00001","01110","00001","00001","11110"],
  "4": ["00010","00110","01010","10010","11111","00010","00010"],
  "5": ["11111","10000","11110","00001","00001","10001","01110"],
  "6": ["00110","01000","10000","11110","10001","10001","01110"],
  "7": ["11111","00001","00010","00100","01000","01000","01000"],
  "8": ["01110","10001","10001","01110","10001","10001","01110"],
  "9": ["01110","10001","10001","01111","00001","00010","01100"],
  "A": ["01110","10001","10001","11111","10001","10001","10001"],
  "B": ["11110","10001","10001","11110","10001","10001","11110"],
  "C": ["01110","10001","10000","10000","10000","10001","01110"],
  "D": ["11100","10010","10001","10001","10001","10010","11100"],
  "E": ["11111","10000","10000","11110","10000","10000","11111"],
  "F": ["11111","10000","10000","11110","10000","10000","10000"],
  "G": ["01110","10001","10000","10111","10001","10001","01110"],
  "H": ["10001","10001","10001","11111","10001","10001","10001"],
  "I": ["01110","00100","00100","00100","00100","00100","01110"],
  "J": ["00111","00010","00010","00010","00010","10010","01100"],
  "K": ["10001","10010","10100","11000","10100","10010","10001"],
  "L": ["10000","10000","10000","10000","10000","10000","11111"],
  "M": ["10001","11011","10101","10101","10001","10001","10001"],
  "N": ["10001","11001","10101","10011","10001","10001","10001"],
  "O": ["01110","10001","10001","10001","10001","10001","01110"],
  "P": ["11110","10001","10001","11110","10000","10000","10000"],
  "Q": ["01110","10001","10001","10001","10101","10010","01101"],
  "R": ["11110","10001","10001","11110","10100","10010","10001"],
  "S": ["01111","10000","10000","01110","00001","00001","11110"],
  "T": ["11111","00100","00100","00100","00100","00100","00100"],
  "U": ["10001","10001","10001","10001","10001","10001","01110"],
  "V": ["10001","10001","10001","10001","10001","01010","00100"],
  "W": ["10001","10001","10001","10101","10101","11011","10001"],
  "X": ["10001","10001","01010","00100","01010","10001","10001"],
  "Y": ["10001","10001","01010","00100","00100","00100","00100"],
  "Z": ["11111","00001","00010","00100","01000","10000","11111"],
  "-": ["00000","00000","00000","11111","00000","00000","00000"],
  "+": ["00000","00100","00100","11111","00100","00100","00000"],
  "/": ["00001","00010","00010","00100","01000","01000","10000"],
  ":": ["00000","00100","00100","00000","00100","00100","00000"],
  ".": ["00000","00000","00000","00000","00000","00100","00100"],
  "'": ["00100","00100","00000","00000","00000","00000","00000"],
  "(": ["00010","00100","01000","01000","01000","00100","00010"],
  ")": ["01000","00100","00010","00010","00010","00100","01000"],
  " ": ["00000","00000","00000","00000","00000","00000","00000"],
};

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function formatShortChartDate(isoDate, spanDays = 30) {
  const parsed = parseJoinedDate(isoDate);
  if (!parsed) return String(isoDate || "");
  const [y, m, d] = parsed.iso.split("-").map(Number);
  const mon = SHORT_MONTHS[(m || 1) - 1] || "JAN";
  if (spanDays > 150) {
    return `${mon} '${String(y).slice(-2)}`;
  }
  return `${mon} ${d}`;
}

/**
 * Builds the chronological daily growth snapshot series from `CLAN_CREATION_DATE` through `asOfDate`,
 * combining member join/departure dates from `clan_members` with any explicit snapshots in `clan_growth_history`.
 */
function buildGrowthSeries(members = [], recordedSnapshots = [], asOfDate = new Date()) {
  const asOfParsed = parseJoinedDate(asOfDate) || parseJoinedDate(new Date());
  const todayIso = asOfParsed ? asOfParsed.iso : CLAN_CREATION_DATE;

  const normalizedMembers = (members || [])
    .map((m) => {
      const pJoin = parseJoinedDate(m.joined_date);
      if (!pJoin) return null;
      const joinedIso = pJoin.iso < CLAN_CREATION_DATE ? CLAN_CREATION_DATE : pJoin.iso;
      const pLeft = m.active === false && m.left_at ? parseJoinedDate(m.left_at) : null;
      return {
        rsn: m.rsn,
        active: m.active !== false,
        joinedIso,
        leftIso: pLeft ? pLeft.iso : null,
      };
    })
    .filter(Boolean);

  const snapshotByDate = new Map();
  for (const snap of recordedSnapshots || []) {
    const p = parseJoinedDate(snap.recorded_date);
    if (!p) continue;
    const iso = p.iso < CLAN_CREATION_DATE ? CLAN_CREATION_DATE : p.iso;
    snapshotByDate.set(iso, snap);
  }

  const dateSet = new Set([CLAN_CREATION_DATE]);
  if (todayIso >= CLAN_CREATION_DATE) dateSet.add(todayIso);

  for (const m of normalizedMembers) {
    if (m.joinedIso >= CLAN_CREATION_DATE && m.joinedIso <= todayIso) {
      dateSet.add(m.joinedIso);
    }
    if (m.leftIso && m.leftIso >= CLAN_CREATION_DATE && m.leftIso <= todayIso) {
      dateSet.add(m.leftIso);
    }
  }
  for (const iso of snapshotByDate.keys()) {
    if (iso >= CLAN_CREATION_DATE && iso <= todayIso) {
      dateSet.add(iso);
    }
  }

  const sortedDates = Array.from(dateSet).sort();
  const series = [];
  let prevActive = 0;

  for (const dateIso of sortedDates) {
    const joinedMembers = normalizedMembers.filter((m) => m.joinedIso === dateIso).map((m) => m.rsn);
    const leftMembers = normalizedMembers.filter((m) => !m.active && m.leftIso === dateIso).map((m) => m.rsn);
    const computedActive = normalizedMembers.filter(
      (m) => m.joinedIso <= dateIso && (m.active || !m.leftIso || m.leftIso > dateIso)
    ).length;

    const recorded = snapshotByDate.get(dateIso);
    const activeMembers =
      recorded && typeof recorded.active_members === "number" && recorded.active_members > 0
        ? Math.max(recorded.active_members, computedActive)
        : computedActive;

    const delta = activeMembers - prevActive;
    const membersJoined =
      joinedMembers.length > 0
        ? joinedMembers.length
        : recorded?.members_joined ?? (delta > 0 ? delta : 0);
    const membersLeft =
      leftMembers.length > 0
        ? leftMembers.length
        : recorded?.members_left ?? (delta < 0 ? Math.abs(delta) : 0);

    series.push({
      date: dateIso,
      activeMembers,
      membersJoined,
      membersLeft,
      joinedNames: joinedMembers,
      leftNames: leftMembers,
      note: recorded?.note || null,
    });
    prevActive = activeMembers;
  }

  return series;
}

/**
 * Filters a growth series by time window ("30d", "6m", or "all") and downsamples
 * to at most `maxPoints` evenly spaced snapshots so the chart stays clean over months and years.
 */
function filterAndDownsampleGrowth(series = [], rangeKey = "all", asOfDate = new Date(), maxPoints = 10) {
  if (!series || series.length === 0) {
    return {
      points: [{ date: CLAN_CREATION_DATE, label: "OCT 11", activeMembers: 0, membersJoined: 0, membersLeft: 0 }],
      rangeLabel: "ALL-TIME",
      spanDays: 1,
    };
  }

  const asOfParsed = parseJoinedDate(asOfDate) || parseJoinedDate(new Date());
  const asOfMs = asOfParsed ? asOfParsed.utcMs : Date.now();
  const windowDays = rangeKey === "30d" ? 30 : rangeKey === "6m" ? 180 : null;
  const rangeLabel = rangeKey === "30d" ? "LAST 30 DAYS" : rangeKey === "6m" ? "LAST 6 MONTHS" : "ALL-TIME";

  let filtered = series;
  if (windowDays !== null) {
    const cutoffIso = new Date(asOfMs - windowDays * MS_PER_DAY).toISOString().slice(0, 10);
    filtered = series.filter((s) => s.date >= cutoffIso);
    if (filtered.length === 0) {
      filtered = series.slice(-1);
    }
  }

  const firstParsed = parseJoinedDate(filtered[0].date);
  const lastParsed = parseJoinedDate(filtered[filtered.length - 1].date);
  const spanDays =
    firstParsed && lastParsed ? Math.max(1, Math.round((lastParsed.utcMs - firstParsed.utcMs) / MS_PER_DAY)) : 1;

  let sampled = filtered;
  if (filtered.length > maxPoints) {
    sampled = [];
    for (let i = 0; i < maxPoints; i++) {
      const idx = i === maxPoints - 1 ? filtered.length - 1 : Math.round((i * (filtered.length - 1)) / (maxPoints - 1));
      sampled.push(filtered[idx]);
    }
  }

  const points = sampled.map((s) => ({
    ...s,
    label: formatShortChartDate(s.date, spanDays),
  }));

  return { points, rangeLabel, spanDays };
}

function renderGrowthChartPng(points = [], rangeLabel = "ALL-TIME") {
  const W = 800;
  const H = 360;
  const rgba = Buffer.alloc(W * H * 4);

  function blendPixel(x, y, r, g, b, a = 255) {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || xi >= W || yi < 0 || yi >= H) return;
    const idx = (yi * W + xi) * 4;
    if (a >= 255) {
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    } else {
      const alpha = a / 255;
      rgba[idx] = Math.round(rgba[idx] * (1 - alpha) + r * alpha);
      rgba[idx + 1] = Math.round(rgba[idx + 1] * (1 - alpha) + g * alpha);
      rgba[idx + 2] = Math.round(rgba[idx + 2] * (1 - alpha) + b * alpha);
      rgba[idx + 3] = 255;
    }
  }

  function fillRect(x0, y0, w, h, r, g, b, a = 255) {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        blendPixel(x, y, r, g, b, a);
      }
    }
  }

  function drawText(text, x, y, scale, r, g, b, align = "left") {
    const str = String(text).toUpperCase();
    const charW = 6 * scale;
    const totalW = str.length * charW - scale;
    let startX = x;
    if (align === "center") startX = Math.round(x - totalW / 2);
    else if (align === "right") startX = Math.round(x - totalW);

    for (let i = 0; i < str.length; i++) {
      const glyph = FONT_5X7[str[i]] || FONT_5X7[" "];
      const gx = startX + i * charW;
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (glyph[row][col] === "1") {
            fillRect(gx + col * scale, y + row * scale, scale, scale, r, g, b, 255);
          }
        }
      }
    }
  }

  function drawLine(x0, y0, x1, y1, thickness, r, g, b, a = 255) {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1) * 2;
    const rad = thickness / 2;
    for (let i = 0; i <= steps; i++) {
      const px = x0 + ((x1 - x0) * i) / steps;
      const py = y0 + ((y1 - y0) * i) / steps;
      for (let dy = -Math.ceil(rad); dy <= Math.ceil(rad); dy++) {
        for (let dx = -Math.ceil(rad); dx <= Math.ceil(rad); dx++) {
          if (dx * dx + dy * dy <= rad * rad) {
            blendPixel(px + dx, py + dy, r, g, b, a);
          }
        }
      }
    }
  }

  function drawCircle(cx, cy, radius, r, g, b, a = 255) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy <= radius * radius) {
          blendPixel(cx + dx, cy + dy, r, g, b, a);
        }
      }
    }
  }

  fillRect(0, 0, W, H, 15, 23, 42, 255);
  fillRect(16, 16, W - 32, H - 32, 24, 34, 56, 255);

  drawText("ODINHEIM CLAN MEMBER GROWTH", 40, 34, 2, 226, 232, 240, "left");
  drawText(`VIEW: ${rangeLabel}`, W - 40, 34, 2, 96, 165, 250, "right");

  const padL = 76;
  const padR = 48;
  const padT = 78;
  const padB = 64;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const safePoints =
    points.length > 0
      ? points
      : [{ date: CLAN_CREATION_DATE, label: "OCT 11", activeMembers: 0 }];

  const gridTicks = 4;
  const rawTop = Math.max(4, ...safePoints.map((p) => Number(p.activeMembers) || 0)) + 1;
  const tickStep =
    rawTop <= 8 ? 2 : rawTop <= 12 ? 3 : rawTop <= 20 ? 5 : rawTop <= 40 ? 10 : rawTop <= 80 ? 20 : rawTop <= 200 ? 50 : 100;
  const maxY = tickStep * gridTicks;

  for (let i = 0; i <= gridTicks; i++) {
    const val = tickStep * i;
    const y = Math.round(padT + plotH - (val / maxY) * plotH);
    fillRect(padL, y, plotW, 1, 51, 65, 85, 255);
    drawText(String(val), padL - 12, y - 6, 2, 148, 163, 184, "right");
  }

  const coords = safePoints.map((p, idx) => {
    const x =
      safePoints.length === 1
        ? Math.round(padL + plotW / 2)
        : Math.round(padL + (idx / (safePoints.length - 1)) * plotW);
    const val = Number(p.activeMembers) || 0;
    const y = Math.round(padT + plotH - (val / maxY) * plotH);
    return { x, y, ...p, activeMembers: val };
  });

  const baseY = padT + plotH;
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[i];
    const p1 = coords[i + 1];
    for (let x = p0.x; x <= p1.x; x++) {
      const t = p1.x === p0.x ? 0 : (x - p0.x) / (p1.x - p0.x);
      const topY = Math.round(p0.y + (p1.y - p0.y) * t);
      for (let y = topY; y < baseY; y++) {
        const fade = 1 - (y - topY) / Math.max(1, baseY - topY);
        blendPixel(x, y, 56, 189, 248, Math.round(90 * fade));
      }
    }
  }

  for (let i = 0; i < coords.length - 1; i++) {
    drawLine(coords[i].x, coords[i].y, coords[i + 1].x, coords[i + 1].y, 4, 56, 189, 248, 255);
  }

  for (const c of coords) {
    drawCircle(c.x, c.y, 7, 15, 23, 42, 255);
    drawCircle(c.x, c.y, 5, 56, 189, 248, 255);
    drawText(String(c.activeMembers), c.x, c.y - 22, 2, 248, 250, 252, "center");
    drawText(c.label || c.date, c.x, baseY + 16, 2, 148, 163, 184, "center");
  }

  return encodePng(W, H, rgba);
}

function buildGrowthChartEmbedAndAttachment(
  members = [],
  growthSnapshots = [],
  asOfDate = new Date(),
  rangeKey = config.growthChartRange || "all"
) {
  const fullSeries = buildGrowthSeries(members, growthSnapshots, asOfDate);
  const { points, rangeLabel } = filterAndDownsampleGrowth(fullSeries, rangeKey, asOfDate, 10);
  const pngBuffer = renderGrowthChartPng(points, rangeLabel);
  const attachment = new AttachmentBuilder(pngBuffer, { name: "clan-growth.png" });

  const currentActive = members.filter((m) => m.active !== false).length;
  const peakMembers = Math.max(currentActive, ...fullSeries.map((s) => s.activeMembers));

  // Show the 5 most recent dates where roster changes occurred
  const changeSnapshots = fullSeries.filter((s) => s.membersJoined > 0 || s.membersLeft > 0 || s.date === CLAN_CREATION_DATE);
  const recentSnapshots = (changeSnapshots.length > 0 ? changeSnapshots : fullSeries).slice(-5).reverse();

  const recentLines = recentSnapshots.map((s) => {
    const changeParts = [];
    if (s.membersJoined > 0) {
      const names = s.joinedNames?.length ? `: *${s.joinedNames.slice(0, 4).join(", ")}${s.joinedNames.length > 4 ? "…" : ""}*` : "";
      changeParts.push(`+${s.membersJoined} joined${names}`);
    }
    if (s.membersLeft > 0) {
      const names = s.leftNames?.length ? `: *${s.leftNames.slice(0, 4).join(", ")}${s.leftNames.length > 4 ? "…" : ""}*` : "";
      changeParts.push(`-${s.membersLeft} left${names}`);
    }
    const deltaText = changeParts.length > 0 ? ` (${changeParts.join(", ")})` : "";
    return `• \`${s.date}\` — **${s.activeMembers} members**${deltaText}`;
  });

  const latestChange = recentSnapshots[0];
  const latestDeltaSummary = latestChange
    ? `+${latestChange.membersJoined} joined, -${latestChange.membersLeft} left (\`${latestChange.date}\`)`
    : "No changes recorded yet";

  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle("Odinheim Clan Growth & Roster History")
    .setDescription(
      `**Current Active Members:** \`${currentActive}\` • **All-Time Peak:** \`${peakMembers}\` • **View:** \`${rangeLabel}\`\n` +
      `**Clan Founded:** \`${CLAN_CREATION_DATE}\` • **Latest Roster Change:** ${latestDeltaSummary}\n\n` +
      `**Recent Roster Snapshots:**\n${recentLines.join("\n")}`
    )
    .setImage("attachment://clan-growth.png");

  return { embed, attachment, fullSeries };
}

function buildRankTableSummary() {
  return RANK_TIERS.map((t) => {
    const multText = t.multiplier ? `${t.multiplier}x` : "Max";
    return `${formatRankName(t.name)} (${multText}) — \`${t.xpNeeded.toLocaleString()} XP\``;
  }).join(" • ");
}

/**
 * Builds the set of every current human guild member's in-Discord display
 * name (their nickname if set, else their global/username), lowercased and
 * trimmed, so the Rank List can flag clan members who don't have a matching
 * Discord presence.
 *
 * Returns `null` (never an empty Set) when the guild member list couldn't be
 * fetched at all, so callers can tell "nobody matched" apart from "we
 * couldn't check" and skip marking anyone rather than risk false positives.
 */
function addMemberDisplayNames(names, members) {
  for (const member of members.values()) {
    if (member.user?.bot) continue;
    const name = String(member.displayName || member.user?.username || "").trim().toLowerCase();
    if (name) names.add(name);
  }
}

async function getDiscordDisplayNameSet() {
  if (!client.guilds?.cache || client.guilds.cache.size === 0) return null;
  const names = new Set();
  let fetchedAny = false;
  for (const guild of client.guilds.cache.values()) {
    try {
      // A full member fetch (not just the gateway cache) so a brand-new
      // member who hasn't triggered any other cache-filling event yet still
      // counts as "has Discord" right away, instead of needing to wait for
      // one. Explicit timeout: a busy moment right after a bulk roster
      // sync (lots of other Discord/Supabase calls in flight) shouldn't
      // let one slow fetch silently blank every `*` marker on the list.
      const members = await guild.members.fetch({ time: 30000 });
      addMemberDisplayNames(names, members);
      fetchedAny = true;
    } catch (err) {
      console.error("[RankList] Could not fetch guild members for nickname matching:", err.message);
      // Fall back to whatever's already cached from the gateway's member
      // chunking — stale/incomplete is still far better than marking every
      // single clan member as having no Discord presence.
      if (guild.members.cache && guild.members.cache.size > 0) {
        addMemberDisplayNames(names, guild.members.cache);
        fetchedAny = true;
        console.warn(`[RankList] Falling back to ${guild.members.cache.size} cached member(s) for ${guild.id} after fetch failure.`);
      }
    }
  }
  return fetchedAny ? names : null;
}

function buildRankListPayload(members = [], asOfDate = new Date(), options = {}) {
  const rangeKey = options.range || config.growthChartRange || "all";
  const growthSnapshots = options.growthSnapshots || [];
  // Set of lowercased Discord display names (nickname or username) currently
  // in the server, used to flag clan members with no matching Discord
  // presence. `null` means "unknown" (couldn't be fetched) — in that case we
  // deliberately mark nobody rather than risk false asterisks.
  const discordNames = options.discordNicknames || null;

  const activeMembers = members
    .filter((m) => m.active !== false)
    .slice()
    .sort((a, b) => {
      const xpDiff = getTotalRankXp(b) - getTotalRankXp(a);
      if (xpDiff !== 0) return xpDiff;
      return String(a.rsn || "").localeCompare(String(b.rsn || ""));
    });

  const asOfParsed = parseJoinedDate(asOfDate) || parseJoinedDate(new Date());
  const nowUnix = Math.floor(Date.now() / 1000);

  const { embed: growthEmbed, attachment: growthAttachment } = buildGrowthChartEmbedAndAttachment(
    members,
    growthSnapshots,
    asOfDate,
    rangeKey
  );

  // The header/legend is its own embed, always shown in full regardless of
  // which page of members is currently displayed — only the member list
  // itself paginates.
  const headerDesc =
    "** Clan Rank Progression & Member Standings**\n" +
    `**Tenure XP:** Weekly \`+${WEEKLY_BASE_XP.toLocaleString()} XP × tenure rank multiplier\` • ` +
    `Monthly \`+${MONTHLY_BASE_XP.toLocaleString()}\` • Yearly \`+${YEARLY_BASE_XP.toLocaleString()}\`\n` +
    `**Honour Marks quests:** flat XP, never multiplied\n` +
    `**Rank** = Tenure XP + Quest XP\n\n` +
    `**Rank Tiers:**\n${buildRankTableSummary()}\n\n` +
    `**Active Clan Members:** \`${activeMembers.length}\` • **Last Synced:** <t:${nowUnix}:R>` +
    (discordNames ? `\n\\* = no matching Discord server member found for this name` : "");

  // ---- Pagination: 15 members per page, navigated with Prev/Next buttons ----
  const PAGE_SIZE = 15;
  const totalPages = Math.max(1, Math.ceil(activeMembers.length / PAGE_SIZE));
  let page = Number.isInteger(options.page) ? options.page : config.rankListPage || 0;
  page = Math.min(Math.max(page, 0), totalPages - 1);
  config.rankListPage = page; // shared state so a plain refresh/sync keeps showing the page staff was on

  const pageStart = page * PAGE_SIZE;
  const pageMembers = activeMembers.slice(pageStart, pageStart + PAGE_SIZE);

  const lines = pageMembers.map((m, idxOnPage) => {
    const idx = pageStart + idxOnPage; // global rank position, not just position on this page
    // Rank is driven by the COMBINED total (tenure + flat quest XP)...
    const xp = getTotalRankXp(m);
    const eligibleTier = getRankForXp(xp);
    const confirmedRank = m.confirmed_rank || "Bronze";
    const joined = parseJoinedDate(m.joined_date);
    const days = joined && asOfParsed ? Math.max(0, Math.floor((asOfParsed.utcMs - joined.utcMs) / MS_PER_DAY)) : 0;
    const joinedStr = joined ? joined.iso : "Unknown";
    const pendingTag =
      getRankIndex(eligibleTier.name) > getRankIndex(confirmedRank)
        ? ` *(⏳ Rank-up to ${formatRankName(eligibleTier.name)} pending)*`
        : "";

    // ...but the multiplier is earned from the tenure stream alone, so we never
    // print it here — see formatRankProgress for why. Progress toward the next
    // rank replaces it.
    const progress = formatRankProgress(xp);

    // Label the XP source explicitly so there's no confusion: members with
    // quest XP show the tenure/quest split; members whose XP is entirely
    // tenure are labeled "Tenure only".
    const bonusXp = Number(m.bonus_xp) || 0;
    const tenureXp = Math.max(0, xp - bonusXp);
    const split =
      bonusXp > 0
        ? `Tenure \`${tenureXp.toLocaleString()}\` + Quests \`${bonusXp.toLocaleString()}\` • `
        : `Tenure only • `;

    // Flags clan members who don't currently have a matching Discord server
    // member (by nickname/display name) with a trailing `\*` — escaped so it
    // always renders as a literal asterisk instead of being swallowed into
    // markdown italics by some other `*` later in the embed. Only marks
    // anyone when we actually have live Discord data (discordNames !== null).
    const rsnKey = String(m.rsn || "").trim().toLowerCase();
    const noDiscordMatch = discordNames !== null && rsnKey && !discordNames.has(rsnKey);
    const nameDisplay = noDiscordMatch ? `${m.rsn}\\*` : m.rsn;

    return (
      `**${idx + 1}. ${nameDisplay}** — ${formatRankName(confirmedRank)} • \`${xp.toLocaleString()} XP\`\n` +
      `┗ Joined \`${joinedStr}\` • ${formatTenureDuration(days)} • ${split}${progress}${pendingTag}`
    );
  });

  // Growth Chart Embed is always embeds[0], the header/legend is always
  // embeds[1], and the current page of the member list follows after that.
  const infoEmbed = new EmbedBuilder().setColor(COLOR.main).setTitle("Clan Rank List & Tenure Standings").setDescription(headerDesc);
  const embeds = [growthEmbed, infoEmbed];

  const pageTitle = `Member Standings — Page ${page + 1} of ${totalPages}`;
  if (lines.length === 0) {
    embeds.push(
      new EmbedBuilder()
        .setColor(COLOR.main)
        .setTitle(pageTitle)
        .setDescription("*No active clan members found in the database yet.*")
    );
  } else {
    // This page's 15 members should almost always fit in one embed under
    // Discord's 4096-char description limit — this chunking only kicks in
    // as a safety net for unusually long names/notes, so this page's own
    // content never silently gets cut off.
    // Discord's embed description limit is 4096. The old 3900 value split an
    // ordinary 15-member page (which renders at ~3989 chars) into a spurious
    // "(Continued)" embed, so leave a smaller margin than before but still a
    // real one.
    const MAX_DESC = 4000;
    let currentChunk = "";
    let isFirstChunk = true;

    const flush = () => {
      if (!currentChunk.trim()) return;
      embeds.push(
        new EmbedBuilder()
          .setColor(COLOR.main)
          .setTitle(isFirstChunk ? pageTitle : `${pageTitle} (Continued)`)
          .setDescription(currentChunk.trimEnd())
      );
      isFirstChunk = false;
      currentChunk = "";
    };

    for (const line of lines) {
      if (currentChunk.length + line.length + 2 > MAX_DESC) flush();
      currentChunk += `${line}\n`;
    }
    flush();
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(ID.RANK_LIST_REFRESH)
      .setLabel("Refresh Rank List")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(ID.WOM_SYNC_BTN)
      .setLabel("Sync from Wise Old Man")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(ID.GROWTH_RANGE_30D)
      .setLabel("Chart: 30 Days")
      .setStyle(rangeKey === "30d" ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(ID.GROWTH_RANGE_6M)
      .setLabel("Chart: 6 Months")
      .setStyle(rangeKey === "6m" ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(ID.GROWTH_RANGE_ALL)
      .setLabel("Chart: All-Time")
      .setStyle(rangeKey === "all" ? ButtonStyle.Success : ButtonStyle.Secondary)
  );

  const navRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(ID.RANK_LIST_PAGE_PREV)
      .setLabel("◀ Prev 15")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(ID.RANK_LIST_PAGE_NEXT)
      .setLabel("Next 15 ▶")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages - 1)
  );

  return { embeds, components: [row, navRow], files: [growthAttachment] };
}

async function syncGrowthHistoryToSupabase(supabase, members = [], asOfDate = new Date()) {
  if (!supabase) return [];
  try {
    const { data: existingSnapshots } = await supabase
      .from("clan_growth_history")
      .select("*")
      .order("recorded_date", { ascending: true });

    const series = buildGrowthSeries(members, existingSnapshots || [], asOfDate);
    const existingByDate = new Map();
    for (const row of existingSnapshots || []) {
      const p = parseJoinedDate(row.recorded_date);
      if (p) existingByDate.set(p.iso, row);
    }

    const nowIso = new Date().toISOString();
    for (const pt of series) {
      const prev = existingByDate.get(pt.date);
      if (!prev) {
        await supabase.from("clan_growth_history").insert({
          recorded_date: pt.date,
          active_members: pt.activeMembers,
          members_joined: pt.membersJoined,
          members_left: pt.membersLeft,
          updated_at: nowIso,
        });
      } else if (
        prev.active_members !== pt.activeMembers ||
        prev.members_joined !== pt.membersJoined ||
        prev.members_left !== pt.membersLeft
      ) {
        await supabase
          .from("clan_growth_history")
          .update({
            active_members: pt.activeMembers,
            members_joined: pt.membersJoined,
            members_left: pt.membersLeft,
            updated_at: nowIso,
          })
          .eq("id", prev.id);
      }
    }

    const { data: refreshed } = await supabase
      .from("clan_growth_history")
      .select("*")
      .order("recorded_date", { ascending: true });
    return refreshed || [];
  } catch {
    return [];
  }
}

async function ensureRankListMessage(members, growthSnapshots) {
  let list = members;
  let snapshots = growthSnapshots;
  const supabase = getSupabase();

  if (!list) {
    if (supabase) {
      const { data } = await supabase
        .from("clan_members")
        .select("*")
        .order("xp", { ascending: false });
      list = data || [];
    } else {
      list = [];
    }
  }

  if (!snapshots && supabase) {
    snapshots = await syncGrowthHistoryToSupabase(supabase, list);
  }

  const discordNicknames = await getDiscordDisplayNameSet();

  return ensureEmbedMessage({
    channelId: RANK_LIST_CHANNEL_ID,
    label: "RankList",
    buttonIds: [
      ID.RANK_LIST_REFRESH,
      ID.WOM_SYNC_BTN,
      // Legacy upload button: included so a pre-migration Rank List message
      // is still found and edited in place (dropping the retired button)
      // instead of being orphaned while a duplicate is posted.
      ID.ROSTER_UPLOAD_BTN,
      ID.GROWTH_RANGE_30D,
      ID.GROWTH_RANGE_6M,
      ID.GROWTH_RANGE_ALL,
      ID.RANK_LIST_PAGE_PREV,
      ID.RANK_LIST_PAGE_NEXT,
    ],
    payload: buildRankListPayload(list, new Date(), {
      range: config.growthChartRange,
      growthSnapshots: snapshots || [],
      discordNicknames,
    }),
    what: "permanent clan growth chart & rank list",
  });
}

// ---- Staff Alert Builders (2-Step Confirmation) ----
function buildRankUpAlertStep1(member, targetRankName) {
  const xp = Number(member.xp) || 0;
  const currentRank = member.confirmed_rank || "Bronze";
  const targetTier = RANK_TIERS.find((t) => t.name === targetRankName) || getRankForXp(xp);
  const nextTier = getNextRankTier(targetTier.name);
  const tenureXp = getTenureRankXp(member);
  const bonusXp = Math.max(0, Number(member.bonus_xp) || 0);
  const tenureTier = getRankForXp(tenureXp);
  const joined = parseJoinedDate(member.joined_date);
  const days = joined ? Math.max(0, Math.floor((Date.now() - joined.utcMs) / MS_PER_DAY)) : 0;

  const embed = new EmbedBuilder()
    .setColor(COLOR.gold)
    .setTitle(`Rank-Up Alert — ${member.rsn}`)
    .setDescription(
      `**${member.rsn}** has earned enough Clan Rank XP to be promoted from ${formatRankName(currentRank)} to ${formatRankName(targetTier.name)} in-game!\n\n` +
      `Please rank them up in-game, then complete the double confirmation below.`
    )
    .addFields(
      { name: "Member (RSN)", value: `\`${member.rsn}\``, inline: true },
      { name: "Previous Rank", value: `${formatRankName(currentRank)}`, inline: true },
      // No multiplier here: rank comes from combined XP, but the multiplier is
      // earned from tenure alone. Showing the new tier's multiplier would
      // advertise a rate this member doesn't actually get. The tenure tier's
      // multiplier is shown separately below, where it's true.
      { name: "New Rank", value: `${formatRankName(targetTier.name)}`, inline: true },
      {
        name: "Total Rank XP",
        value: `\`${xp.toLocaleString()} XP\`` +
          (bonusXp > 0 ? `\nTenure \`${tenureXp.toLocaleString()}\` + Quests \`${bonusXp.toLocaleString()}\`` : `\nTenure only`),
        inline: true,
      },
      { name: "Tenure Multiplier", value: `${formatRankName(tenureTier.name)} → ${formatMultiplier(tenureTier.multiplier)}`, inline: true },
      { name: "Next Rank Goal", value: nextTier ? `${formatRankName(nextTier.name)} (\`${nextTier.xpNeeded.toLocaleString()} XP\`)` : "Max Rank Reached", inline: true },
      { name: "Time in Clan", value: `${formatTenureDuration(days)} (Joined \`${joined ? joined.iso : member.joined_date}\`)`, inline: true }
    )
    .setFooter({ text: "Confirmation 1 of 2 • Alert auto-deletes after 2nd confirmation." });

  const btn = new ButtonBuilder()
    .setCustomId(`${ID.RANKUP_C1}:${encodeName(member.rsn)}:${targetTier.name}`)
    .setLabel(`Ranked Up to ${targetTier.name} In-Game (1/2)`)
    .setStyle(ButtonStyle.Primary);
  if (targetTier.emoji) {
    btn.setEmoji(targetTier.emoji);
  }
  const row = new ActionRowBuilder().addComponents(btn);

  return { embeds: [embed], components: [row] };
}

function buildRankUpAlertStep2(rsn, currentRank, targetRankName, xp, clickedByUserId) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle(`Confirmation 2 of 2 — Rank-Up for ${rsn}`)
    .setDescription(
      `<@${clickedByUserId}> marked **${rsn}** as ranked up.\n\n` +
      `Are you **absolutely sure** that **${rsn}** has been promoted from ${formatRankName(currentRank)} to ${formatRankName(targetRankName)} in-game?\n\n` +
      `Confirming will log the promotion in the XP & Rank Log channel, update the permanent rank list, and **auto-delete** this alert.`
    )
    .addFields(
      { name: "Member (RSN)", value: `\`${rsn}\``, inline: true },
      { name: "Promotion", value: `${formatRankName(currentRank)} ➔ ${formatRankName(targetRankName)}`, inline: true },
      { name: "Total Rank XP", value: `\`${(Number(xp) || 0).toLocaleString()} XP\``, inline: true }
    )
    .setFooter({ text: "Confirmation 2 of 2 — Final Check" });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.RANKUP_C2}:${encodeName(rsn)}:${targetRankName}`)
      .setLabel("Yes, Confirm Rank-Up (2/2)")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${ID.RANKUP_CANCEL}:${encodeName(rsn)}:${targetRankName}`)
      .setLabel("No, Go Back")
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

function buildMemberLeftAlertStep1(member) {
  const xp = Number(member.xp) || 0;
  const lastRank = member.confirmed_rank || member.eligible_rank || "Bronze";
  const joined = parseJoinedDate(member.joined_date);

  const embed = new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle(`Member Left the Clan — ${member.rsn}`)
    .setDescription(
      `**${member.rsn}** is no longer on the active clan roster.\n\n` +
      `Please verify and complete the double confirmation below to clear this alert.`
    )
    .addFields(
      { name: "Member (RSN)", value: `\`${member.rsn}\``, inline: true },
      { name: "Last Rank", value: `${formatRankName(lastRank)}`, inline: true },
      { name: "Final Rank XP", value: `\`${xp.toLocaleString()} XP\``, inline: true },
      { name: "Joined Date", value: `\`${joined ? joined.iso : (member.joined_date || "Unknown")}\``, inline: true }
    )
    .setFooter({ text: "Confirmation 1 of 2 • Alert auto-deletes after 2nd confirmation." });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.LEFT_C1}:${encodeName(member.rsn)}`)
      .setLabel("Acknowledge Member Left (1/2)")
      .setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row] };
}

function buildMemberLeftAlertStep2(rsn, lastRank, xp, clickedByUserId) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle(`Confirmation 2 of 2 — Departure for ${rsn}`)
    .setDescription(
      `<@${clickedByUserId}> acknowledged that **${rsn}** left the clan.\n\n` +
      `Are you **sure** all in-game/clan cleanup for **${rsn}** is complete?\n\n` +
      `Confirming will log this confirmation and **auto-delete** this alert.`
    )
    .addFields(
      { name: "Member (RSN)", value: `\`${rsn}\``, inline: true },
      { name: "Final Rank", value: `${formatRankName(lastRank)}`, inline: true },
      { name: "Final XP", value: `\`${(Number(xp) || 0).toLocaleString()} XP\``, inline: true }
    )
    .setFooter({ text: "Confirmation 2 of 2 — Final Check" });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.LEFT_C2}:${encodeName(rsn)}`)
      .setLabel("Yes, Confirm & Delete Alert (2/2)")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${ID.LEFT_CANCEL}:${encodeName(rsn)}`)
      .setLabel("No, Go Back")
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

// ---- Log Channel Helpers ----
async function recordAuditLog(entry) {
  const supabase = getSupabase();
  if (supabase) {
    try {
      await supabase
        .from("xp_rank_logs")
        .insert({
          rsn: entry.rsn,
          event_type: entry.eventType,
          xp_delta: entry.xpDelta ?? 0,
          total_xp: entry.totalXp ?? 0,
          old_rank: entry.oldRank ?? null,
          new_rank: entry.newRank ?? null,
          reason: entry.reason ?? null,
          staff_user_id: entry.staffUserId ?? null,
          staff_user_tag: entry.staffUserTag ?? null,
        });
    } catch {}
  }
}

async function logXpAwardToDiscord(memberRsn, events, totalXp, eligibleRankName) {
  if (!events || events.length === 0) return;
  const channel = await getRankLogChannel();
  const nowUnix = Math.floor(Date.now() / 1000);
  const totalGained = events.reduce((sum, e) => sum + e.xpGained, 0);

  for (const ev of events) {
    await recordAuditLog({
      rsn: memberRsn,
      eventType: "xp_award",
      xpDelta: ev.xpGained,
      totalXp: ev.totalXpAfter,
      oldRank: ev.rankBefore,
      newRank: ev.rankAfter,
      reason: ev.reason,
    });
  }

  if (!channel) return;

  if (events.length === 1) {
    const ev = events[0];
    const embed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setTitle("Rank XP Awarded")
      .addFields(
        { name: "Member (RSN)", value: `\`${memberRsn}\``, inline: true },
        { name: "XP Awarded", value: `\`+${ev.xpGained.toLocaleString()} XP\``, inline: true },
        { name: "New Total XP", value: `\`${totalXp.toLocaleString()} XP\` (${formatRankName(eligibleRankName)})`, inline: true },
        { name: "Awarded For", value: ev.reason, inline: false },
        { name: "When", value: `<t:${nowUnix}:F> (Milestone date: \`${ev.date}\`)`, inline: false }
      );
    await channel.send({ embeds: [embed] }).catch((e) => console.warn("[RankLog] Failed to post XP log:", e.message));
  } else {
    // Summarize multi-milestone catch-up (e.g. when a member is uploaded with existing tenure)
    const weeklyCount = events.filter((e) => e.type === "weekly").length;
    const monthlyCount = events.filter((e) => e.type === "monthly").length;
    const yearlyCount = events.filter((e) => e.type === "yearly").length;
    const parts = [];
    if (weeklyCount) parts.push(`${weeklyCount} weekly`);
    if (monthlyCount) parts.push(`${monthlyCount} monthly`);
    if (yearlyCount) parts.push(`${yearlyCount} yearly`);

    const recentLines = events
      .slice(-5)
      .map((e) => `• \`${e.date}\`: **+${e.xpGained.toLocaleString()} XP** — ${e.reason}`)
      .join("\n");

    const embed = new EmbedBuilder()
      .setColor(COLOR.main)
      .setTitle("Rank XP Awarded (Tenure Milestones)")
      .addFields(
        { name: "Member (RSN)", value: `\`${memberRsn}\``, inline: true },
        { name: "Total XP Awarded", value: `\`+${totalGained.toLocaleString()} XP\``, inline: true },
        { name: "New Total XP", value: `\`${totalXp.toLocaleString()} XP\` (${formatRankName(eligibleRankName)})`, inline: true },
        {
          name: `Milestones Awarded (${parts.join(", ")})`,
          value: events.length > 5 ? `*Showing latest 5 of ${events.length} milestones:*\n${recentLines}` : recentLines,
          inline: false,
        },
        { name: "When", value: `<t:${nowUnix}:F>`, inline: false }
      );
    await channel.send({ embeds: [embed] }).catch((e) => console.warn("[RankLog] Failed to post XP summary log:", e.message));
  }
}

// Guards the final ("2nd confirmation") step of the Rank-Up and Member-Left
// staff alerts against being processed twice for the exact same alert
// message — e.g. a staff member double-clicking "Yes, Confirm" before the
// alert message visibly disappears sends Discord two separate button-click
// interactions. Checked and recorded synchronously (no `await` in between),
// so this is race-free even for two interactions arriving back-to-back,
// since a single Node process only runs one event handler at a time.
// Returns true the first time a given message id is seen, false after.
const claimedAlertConfirmations = new Set();
function claimAlertConfirmation(messageId) {
  if (!messageId) return true; // nothing to key on (shouldn't happen outside tests) — don't block
  if (claimedAlertConfirmations.has(messageId)) return false;
  claimedAlertConfirmations.add(messageId);
  return true;
}

async function logRankUpConfirmedToDiscord({ rsn, oldRank, newRank, totalXp, staffUser }) {
  const nowUnix = Math.floor(Date.now() / 1000);
  await recordAuditLog({
    rsn,
    eventType: "rank_up",
    xpDelta: 0,
    totalXp,
    oldRank,
    newRank,
    reason: `Promoted in-game from ${oldRank} to ${newRank}`,
    staffUserId: staffUser.id,
    staffUserTag: staffUser.tag || staffUser.username,
  });

  const channel = await getRankLogChannel();
  if (!channel) return;

  const embed = new EmbedBuilder()
    .setColor(COLOR.ok)
    .setTitle("Member Ranked Up")
    .addFields(
      { name: "Member (RSN)", value: `\`${rsn}\``, inline: true },
      { name: "Rank Promotion", value: `${formatRankName(oldRank)} ➔ ${formatRankName(newRank)}`, inline: true },
      { name: "Total Rank XP", value: `\`${(Number(totalXp) || 0).toLocaleString()} XP\``, inline: true },
      { name: "Ranked Up By (Staff)", value: `<@${staffUser.id}> (\`${staffUser.tag || staffUser.username}\`)`, inline: true },
      { name: "When", value: `<t:${nowUnix}:F>`, inline: true }
    );

  await channel.send({ embeds: [embed] }).catch((e) => console.warn("[RankLog] Failed to post rank-up log:", e.message));
}

// Public, no-ping celebration post for a confirmed Rank-Up (Rank-Up only —
// a Member-Left confirmation never posts here). Names the member by RSN,
// not a Discord @mention, so there's no way for this to notify anyone;
// allowedMentions is still locked down as a defensive second layer in case
// an RSN ever contained mention-like text.
function buildRankUpCongratsAnnouncement(rsn, newRank) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.ok)
    .setDescription(`🎉 Congratulations to **${rsn}** on ranking up to ${formatRankName(newRank)}!`);
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

async function postRankUpCongratsAnnouncement(rsn, newRank) {
  const channel = await getClanAnnouncementsChannel();
  if (!channel) return;
  await channel
    .send(buildRankUpCongratsAnnouncement(rsn, newRank))
    .catch((e) => console.warn("[RankUpCongrats] Failed to post congrats announcement:", e.message));
}

async function logMemberLeftToDiscord(member, staffUser = null) {
  const nowUnix = Math.floor(Date.now() / 1000);
  const xp = Number(member.xp) || 0;
  const finalRank = member.confirmed_rank || member.eligible_rank || "Bronze";

  await recordAuditLog({
    rsn: member.rsn,
    eventType: staffUser ? "member_left_confirmed" : "member_left",
    xpDelta: 0,
    totalXp: xp,
    oldRank: finalRank,
    newRank: null,
    reason: staffUser ? `Departure confirmed by ${staffUser.tag || staffUser.username}` : "Member left the clan (no longer on the Wise Old Man roster)",
    staffUserId: staffUser?.id ?? null,
    staffUserTag: staffUser ? (staffUser.tag || staffUser.username) : null,
  });

  const channel = await getRankLogChannel();
  if (!channel) return;

  const embed = new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle(staffUser ? "Member Departure Confirmed" : "Member Left the Clan")
    .addFields(
      { name: "Member (RSN)", value: `\`${member.rsn}\``, inline: true },
      { name: "Final Rank", value: `${formatRankName(finalRank)}`, inline: true },
      { name: "Final Rank XP", value: `\`${xp.toLocaleString()} XP\``, inline: true },
      ...(staffUser
        ? [{ name: "Confirmed By (Staff)", value: `<@${staffUser.id}> (\`${staffUser.tag || staffUser.username}\`)`, inline: true }]
        : []),
      { name: "When", value: `<t:${nowUnix}:F>`, inline: true }
    );

  await channel.send({ embeds: [embed] }).catch((e) => console.warn("[RankLog] Failed to post departure log:", e.message));
}

// ---- Wise Old Man Roster Sync Engine ----
// The clan roster now comes from Wise Old Man instead of manual CSV uploads.
// Leaders keep the WOM group current with the RuneLite plugin; this bot
// polls GET /v2/groups/<id> (GroupDetails, which embeds the full
// memberships list — no pagination params exist for this endpoint), mirrors
// the result into `wom_group_members`, and reconciles it into `clan_members`
// so joins, renames, and departures flow through the exact same tenure-XP
// and staff-alert machinery as before.

/**
 * Maps a WOM GroupDetails payload to deduplicated reconcile rows.
 * Pure/testable — no I/O. Returns `{ rows, memberships }` where `rows` are
 * `{ rsn, joined_date, joinedDateSource }` for reconcileClanMembers() and
 * `memberships` are the full mirror rows for `wom_group_members`.
 *
 * Join-date rule (see the WOM config comment above):
 *   - `clientSyncJoinedAt` present -> authoritative in-game clan join date
 *     (`joinedDateSource: "clientSync"`).
 *   - Absent -> fall back to the membership's `createdAt` (when the player
 *     was added to the WOM group) with `joinedDateSource: "createdAt"`.
 *     Reconcile keeps an existing member's stored joined_date in this case
 *     (the WOM-group-add date is a worse estimate of clan tenure than the
 *     date already on file); only brand-new members adopt `createdAt`.
 */
function mapWomGroupDetailsToRows(groupDetails, groupId = WOM_GROUP_ID) {
  const membershipsRaw = Array.isArray(groupDetails?.memberships) ? groupDetails.memberships : [];
  const rowsByKey = new Map();
  const mirrorByPlayerId = new Map();

  for (const m of membershipsRaw) {
    const player = m?.player || {};
    const rsn = String(player.displayName || player.username || "").trim();
    if (!rsn || !RSN_PATTERN.test(rsn)) continue;
    const key = rsn.toLowerCase();
    if (rowsByKey.has(key)) continue; // WOM shouldn't duplicate; first wins

    const syncJoined = parseJoinedDate(m.clientSyncJoinedAt);
    const created = parseJoinedDate(m.createdAt);
    const effective = syncJoined || created;
    if (!effective) continue; // no usable date at all — skip this member

    const clampedIso = effective.iso < CLAN_CREATION_DATE ? CLAN_CREATION_DATE : effective.iso;
    rowsByKey.set(key, {
      rsn,
      joined_date: clampedIso,
      joinedDateSource: syncJoined ? "clientSync" : "createdAt",
    });

    const playerId = Number(m.playerId ?? player.id);
    if (Number.isFinite(playerId)) {
      mirrorByPlayerId.set(playerId, {
        group_id: Number(groupId),
        player_id: playerId,
        rsn,
        username: player.username ? String(player.username) : null,
        role: m.role ? String(m.role) : null,
        client_sync_joined_at: m.clientSyncJoinedAt ? new Date(m.clientSyncJoinedAt).toISOString() : null,
        wom_created_at: m.createdAt ? new Date(m.createdAt).toISOString() : null,
        wom_updated_at: m.updatedAt ? new Date(m.updatedAt).toISOString() : null,
      });
    }
  }

  return { rows: Array.from(rowsByKey.values()), memberships: Array.from(mirrorByPlayerId.values()) };
}

/**
 * Fetches one WOM GroupDetails payload. Uses `config.womGroupFetcher` when
 * set (tests), otherwise a single GET against the public API with the
 * headers the WOM docs call for. Throws on any non-200 / malformed /
 * suspicious response — callers treat a throw as "keep the old roster"
 * and never mark anyone as left.
 */
async function fetchWomGroupDetails(groupId = WOM_GROUP_ID) {
  if (typeof config.womGroupFetcher === "function") {
    return config.womGroupFetcher(groupId);
  }

  const url = `${WOM_API_BASE}/groups/${encodeURIComponent(String(groupId))}`;
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": WOM_USER_AGENT,
  };
  if (WOM_API_KEY) headers["x-api-key"] = WOM_API_KEY;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WOM_FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const retryAfter = res.headers?.get?.("Retry-After");
    const suffix = res.status === 429 && retryAfter ? ` (Retry-After: ${retryAfter}s)` : "";
    throw new Error(`Wise Old Man API returned ${res.status} for group ${groupId}${suffix}`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Wise Old Man API returned invalid JSON for group ${groupId}`);
  }

  // Strict shape validation: a truncated or wrong-group payload must never
  // be mistaken for "everyone left the clan".
  if (!data || typeof data !== "object" || !Array.isArray(data.memberships)) {
    throw new Error(`Wise Old Man API returned an unexpected payload for group ${groupId}`);
  }
  if (data.id !== undefined && Number(data.id) !== Number(groupId)) {
    throw new Error(`Wise Old Man API returned group ${data.id}, expected ${groupId}`);
  }
  if (data.memberCount !== undefined && Number(data.memberCount) !== data.memberships.length) {
    throw new Error(
      `Wise Old Man API returned ${data.memberships.length} membership(s) but memberCount ${data.memberCount} for group ${groupId} — refusing to sync a partial list`
    );
  }
  if (data.memberships.length === 0) {
    throw new Error(`Wise Old Man group ${groupId} returned zero members — refusing to sync an empty list`);
  }
  return data;
}

async function reconcileClanMembers(supabase, rows = [], options = {}) {
  try {
    return await reconcileClanMembersChecked(supabase, rows, options);
  } catch (error) {
    console.error("[RankSync] Roster reconcile stopped:", error.message);
    return { ok: false, error: `Roster reconcile stopped: ${error.message}. No further departures were processed. Some earlier updates may have succeeded; resolve the error and retry.`, totalSynced: 0, added: [], reactivated: [], renamed: [], markedLeft: [] };
  }
}

async function reconcileClanMembersChecked(supabase, rows = [], options = {}) {
  const checked = async (query) => {
    const result = await query;
    if (result.error) throw new Error(result.error.message || String(result.error));
    return result;
  };
  if (!supabase || !rows || rows.length === 0) {
    return { ok: false, totalSynced: 0, added: [], reactivated: [], renamed: [], markedLeft: [] };
  }

  const uploadedByKey = new Map();
  for (const row of rows) {
    const rsn = String(row.rsn || "").trim();
    const parsedDate = parseJoinedDate(row.joined_date);
    if (!rsn || !parsedDate) continue;
    const clampedIso = parsedDate.iso < CLAN_CREATION_DATE ? CLAN_CREATION_DATE : parsedDate.iso;
    uploadedByKey.set(rsn.toLowerCase(), {
      rsn,
      joined_date: clampedIso,
      // "clientSync" (or absent, for plain {rsn, joined_date} rows) means the
      // date is authoritative and overwrites. "createdAt" means the date is
      // only the WOM-group-add fallback — reconcile keeps an existing
      // member's stored joined_date rather than overwriting it with that.
      joinedDateSource: row.joinedDateSource === "createdAt" ? "createdAt" : "clientSync",
    });
  }

  if (uploadedByKey.size === 0) {
    return { ok: false, totalSynced: 0, added: [], reactivated: [], renamed: [], markedLeft: [] };
  }

  const { data: existingMembers, error: existingErr } = await supabase
    .from("clan_members")
    .select("*");
  if (existingErr) {
    console.error("[RankSync] Could not fetch clan_members for roster reconcile:", existingErr.message);
    return {
      ok: false,
      error: existingErr.message,
      totalSynced: 0,
      added: [],
      reactivated: [],
      renamed: [],
      markedLeft: [],
    };
  }

  const existingByKey = new Map();
  const existingByUserId = new Map();
  for (const m of existingMembers || []) {
    existingByKey.set(String(m.rsn || "").trim().toLowerCase(), m);
    if (m.user_id) existingByUserId.set(String(m.user_id), m);
  }

  // Only write `user_id` once the column actually exists on clan_members —
  // writing an unrecognized column makes Postgrest reject the whole
  // insert/update, which would otherwise silently break EVERY roster sync
  // (not just renames) on a database that hasn't run the migration yet.
  // `select("*")` only ever returns real columns, so a row that has the key
  // at all (even set to null) proves the column is there. With zero existing
  // members there's nothing to protect yet, so it's safe either way.
  const supportsUserId =
    (existingMembers || []).length === 0 ||
    (existingMembers || []).some((m) => Object.prototype.hasOwnProperty.call(m, "user_id"));

  // RSN -> linked Discord user_id, so a member who changes their in-game name
  // is still recognized as the SAME clan member (same row, same tenure/bonus
  // XP) instead of looking like one member who "left" and a brand-new one who
  // just joined. Honour Marks' `/register` is what keeps this mapping current
  // whenever a member re-registers under their new name — this is best-effort:
  // a member who hasn't registered with Honour Marks at all just falls back to
  // the plain RSN-text match below, same as before this existed.
  const hmRsnToUserId = new Map();
  try {
    const { data: hmMembers, error: hmErr } = await supabase.from("hm_members").select("user_id, rsn");
    if (!hmErr) {
      for (const hm of hmMembers || []) {
        if (hm?.rsn && hm?.user_id) hmRsnToUserId.set(String(hm.rsn).trim().toLowerCase(), String(hm.user_id));
      }
    }
  } catch {
    /* hm_members may not exist yet (Honour Marks not set up) — degrade to RSN-only matching */
  }

  // Wise Old Man confirmed renames (same playerId, new display name) are
  // authoritative: the member's clan_members row is carried over under the new
  // name, so tenure/XP history follows them. `options.renames` comes straight
  // from the mirror diff, so it needs no Honour Marks link to work.
  const keyOf = (name) => String(name || "").trim().toLowerCase();
  const aliasOldByNew = new Map(); // newName(lower) -> oldName(lower)
  for (const r of options.renames || []) {
    if (!r?.from || !r?.to) continue;
    const fromKey = keyOf(r.from);
    const toKey = keyOf(r.to);
    if (fromKey && toKey && fromKey !== toKey) aliasOldByNew.set(toKey, fromKey);
  }
  // The Honour Marks link may still be registered under the member's OLD name
  // until they re-register, so resolve through the alias too.
  const hmLinkFor = (key) => hmRsnToUserId.get(key) || hmRsnToUserId.get(aliasOldByNew.get(key) || "") || null;
  // An old name that some OTHER roster row still owns exactly must never be
  // handed to the renamed player — that would merge two people.
  const exactMatchedIds = new Set();
  for (const key of uploadedByKey.keys()) {
    const row = existingByKey.get(key);
    if (row) exactMatchedIds.add(row.id);
  }

  // Resolve the complete WOM roster before writing. A stale HM registration
  // must never steal an exact-name row or claim the same member twice.
  const planned = new Map();
  const owners = new Set();
  const review = new Set();
  const skippedKeys = new Set();
  for (const [key] of uploadedByKey) {
    const exact = existingByKey.get(key);
    const aliasOldKey = aliasOldByNew.get(key) || null;
    const aliasRowCandidate = aliasOldKey ? existingByKey.get(aliasOldKey) : null;
    const aliasRow = aliasRowCandidate && !exactMatchedIds.has(aliasRowCandidate.id) ? aliasRowCandidate : null;
    // The Honour Marks link may still be registered under the OLD name until
    // the member re-registers — use it either way so a rename is recognised
    // even when the HM table hasn't caught up yet.
    const linkedId = hmLinkFor(key);
    const linked = linkedId && existingByUserId.get(linkedId);
    const competingRow =
      (linked && exact && linked.id !== exact.id) || (aliasRow && exact && aliasRow.id !== exact.id);
    if (competingRow) {
      // The new name already belongs to a different clan row. Never merge two
      // members through this path — a human has to look.
      review.add(exact.rsn); skippedKeys.add(key); continue;
    }
    const match = exact || linked || aliasRow;
    if (exact?.user_id && linkedId && String(exact.user_id) !== linkedId) {
      review.add(exact.rsn); skippedKeys.add(key); continue;
    }
    if (match && owners.has(match.id)) throw new Error(`Multiple WOM names resolve to ${match.rsn}; staff review required`);
    if (match) owners.add(match.id);
    planned.set(key, match);
  }
  // A full roster normally contains arrivals and departures together.
  // Only actual identity conflicts defer processing, not ordinary turnover.
  const departuresDeferred = review.size > 0;
  if (departuresDeferred) {
    for (const m of existingMembers || []) {
      if (m.active && !owners.has(m.id)) review.add(m.rsn);
    }
  }
  const deferredNames = [];

  // Safety rail for automatic (Wise Old Man) syncs: refuse a payload that
  // would mark most of the clan as having left. A real mass exit is rare; an
  // accidentally re-created/emptied WOM group, a changed display name for
  // everyone, or a half-fetched payload is far more likely, and every one of
  // those would otherwise blast the staff channel with departure alerts and
  // zero out the roster. Nothing is written in that case.
  const activeExisting = (existingMembers || []).filter((m) => m.active);
  const pendingDeparture = departuresDeferred ? [] : activeExisting.filter((m) => !owners.has(m.id));
  const guard = options.massDepartureGuard || null;
  if (guard && pendingDeparture.length > 0) {
    const threshold = Math.max(Number(guard.min) || 0, Math.ceil(activeExisting.length * (Number(guard.ratio) || 0)));
    if (pendingDeparture.length >= threshold) {
      const names = pendingDeparture.map((m) => m.rsn);
      const error =
        `This sync would mark ${pendingDeparture.length} of ${activeExisting.length} active member(s) as having left ` +
        `(${names.slice(0, 10).join(", ")}${names.length > 10 ? "…" : ""}). That looks like a broken or partial ` +
        `Wise Old Man member list rather than a real exodus, so the roster was left untouched. ` +
        `Check the WOM group (and that leaders are still syncing it from the plugin), then try again.`;
      console.error(`[WomSync] Mass-departure guard tripped — ${error}`);
      return {
        ok: false,
        massDepartureAborted: true,
        error,
        totalSynced: 0,
        added: [],
        reactivated: [],
        renamed: [],
        markedLeft: [],
        departuresDeferred: false,
        deferredNames: [],
        reviewNames: [...review],
        pendingDepartureNames: names,
      };
    }
  }

  const nowIso = new Date().toISOString();
  const added = [];
  const reactivated = [];
  const renamed = [];
  const appliedRenames = []; // { id, from, to, userId } — structured form of `renamed`
  const markedLeft = [];
  const claimedIds = new Set();

  // 1. Insert new members, or update existing members present in the WOM
  // roster — matched first by linked Discord account (survives an in-game
  // rename), falling back to a plain RSN match for members with no Honour
  // Marks link.
  for (const [key, uploaded] of uploadedByKey.entries()) {
    const linkedUserId = hmLinkFor(key);
    const existing = planned.get(key);
    // Leave unresolved names uninserted so retries cannot erase ambiguity.
    if (skippedKeys.has(key) || (departuresDeferred && (!existing || String(existing.rsn || "").trim().toLowerCase() !== key))) {
      deferredNames.push(uploaded.rsn);
      continue;
    }

    if (!existing) {
      await checked(supabase.from("clan_members").insert({
        rsn: uploaded.rsn,
        ...(supportsUserId ? { user_id: linkedUserId } : {}),
        joined_date: uploaded.joined_date,
        active: true,
        xp: 0,
        eligible_rank: "Bronze",
        confirmed_rank: "Bronze",
        weeks_awarded: 0,
        months_awarded: 0,
        years_awarded: 0,
        left_logged: false,
        left_confirmed: false,
        updated_at: nowIso,
      }));
      added.push(uploaded.rsn);
      continue;
    }

    claimedIds.add(existing.id);
    const existingKey = String(existing.rsn || "").trim().toLowerCase();
    const isRename = existingKey !== key;
    // A "createdAt" fallback date (member never plugin-synced) must not
    // overwrite the joined_date already on file — it records when the player
    // was added to the WOM group, not when they joined the clan. Only an
    // authoritative clientSync date (or a plain row with no source) wins.
    const effectiveJoinedDate =
      uploaded.joinedDateSource === "createdAt" && existing.joined_date
        ? existing.joined_date
        : uploaded.joined_date;
    // Backfill the link opportunistically even when nothing else changed, so
    // a FUTURE rename for this same member can be recognized automatically.
    const resolvedUserId = linkedUserId || existing.user_id || null;
    const needsUpdate =
      !existing.active ||
      existing.joined_date !== effectiveJoinedDate ||
      isRename ||
      (supportsUserId && resolvedUserId !== (existing.user_id || null));

    if (needsUpdate) {
      if (!existing.active) reactivated.push(uploaded.rsn);
      if (isRename) {
        renamed.push(`${existing.rsn} \u2192 ${uploaded.rsn}`);
        appliedRenames.push({ id: existing.id, from: existing.rsn, to: uploaded.rsn, userId: resolvedUserId || null });
      }
      await checked(supabase
        .from("clan_members")
        .update({
          rsn: uploaded.rsn,
          ...(supportsUserId ? { user_id: resolvedUserId } : {}),
          joined_date: effectiveJoinedDate,
          active: true,
          left_at: null,
          left_logged: false,
          left_confirmed: false,
          updated_at: nowIso,
        })
        .eq("id", existing.id));
    }
  }

  // 2. Mark previously active members missing from the WOM roster as having
  // left the clan — skip anyone already claimed above. A renamed member is matched
  // (and claimed) under their OLD rsn key, which is no longer present in
  // `uploadedByKey`, so this must check claimedIds rather than key-presence or
  // every rename would also get wrongly marked as having left.
  for (const existing of existingMembers || []) {
    if (!departuresDeferred && existing.active && !claimedIds.has(existing.id)) {
      markedLeft.push(existing.rsn);
      await checked(supabase
        .from("clan_members")
        .update({
          active: false,
          left_at: nowIso,
          left_logged: false,
          left_confirmed: false,
          updated_at: nowIso,
        })
        .eq("id", existing.id));
    }
  }

  return {
    ok: true,
    totalSynced: uploadedByKey.size,
    added,
    reactivated,
    renamed,
    appliedRenames,
    markedLeft,
    departuresDeferred,
    deferredNames,
    reviewNames: [...review],
  };
}

// ---- WOM mirror + sync state (best-effort: never blocks the rank sync) ----
let womSyncInFlight = null; // shared Promise while a sync is running
let lastWomSyncAt = 0; // ms epoch of the last successful WOM fetch
let lastWomSyncResult = null; // result of the last successful sync (freshness cache)

let womSyncStateLegacyWarned = false;

async function recordWomSyncState(supabase, patch) {
  if (!supabase) return;
  const base = { id: 1, group_id: WOM_GROUP_ID, updated_at: new Date().toISOString(), ...patch };
  const write = async (payload) => {
    const { error } = await supabase.from("wom_sync_state").upsert(payload, { onConflict: "id" });
    return error || null;
  };
  try {
    const error = await write(base);
    if (!error) return;
    // A database created before the rename/nickname columns existed rejects the
    // WHOLE upsert, which would silently freeze the status row. Retry with the
    // older shape so last_attempt_at/last_success_at keep flowing.
    const legacy = { ...base };
    for (const key of [
      "last_renamed_count",
      "last_nickname_sync_at",
      "last_nickname_changes",
      "last_nickname_anomalies",
    ]) {
      delete legacy[key];
    }
    const retryError = await write(legacy);
    if (retryError) throw new Error(retryError.message || String(retryError));
    if (!womSyncStateLegacyWarned) {
      womSyncStateLegacyWarned = true;
      console.warn(
        "[WomSync] wom_sync_state is missing the rename/nickname columns — " +
          "run the Wise Old Man section of supabase_schema.sql in Supabase to record them."
      );
    }
  } catch {
    /* wom_sync_state may not exist yet (SQL migration not run) — the mirror
       and clan_members sync below still proceed; this is only a status row. */
  }
}

/**
 * Brings `wom_group_members` to exactly the fetched memberships: upserts
 * every current member (preserving `first_seen_at` by omitting it from the
 * payload) and deletes mirror rows whose player is gone from WOM. Returns
 * `{ added, left, hadPrevious }` RSN lists for logging — `hadPrevious` tells
 * the caller whether this build has ever recorded a mirror, which is what
 * arms the mass-departure guard (there is no continuity to compare against on
 * the very first sync after the roster source was switched over). Throws on
 * DB error so the caller can decide whether to still reconcile clan_members.
 */
async function syncWomMirror(supabase, mirrorRows, groupId = WOM_GROUP_ID) {
  const { data: previous, error: prevErr } = await supabase
    .from("wom_group_members")
    .select("player_id, rsn")
    .eq("group_id", groupId);
  if (prevErr) throw new Error(prevErr.message || String(prevErr));

  const prevByPlayerId = new Map((previous || []).map((r) => [Number(r.player_id), r.rsn]));
  const currentIds = new Set(mirrorRows.map((r) => Number(r.player_id)));
  const added = mirrorRows.filter((r) => !prevByPlayerId.has(Number(r.player_id))).map((r) => r.rsn);
  const left = (previous || []).filter((r) => !currentIds.has(Number(r.player_id))).map((r) => r.rsn);
  // A stable WOM `playerId` that comes back under a different display name is
  // a CONFIRMED in-game rename — the RuneScape account is the same, only the
  // name changed. That is far stronger evidence than matching RSN text or a
  // Discord nickname, and it is what lets tenure XP, Honour Marks XP and the
  // server nickname follow the person instead of treating the rename as one
  // member leaving and a stranger joining.
  const renames = mirrorRows
    .filter((r) => {
      const before = prevByPlayerId.get(Number(r.player_id));
      return before && String(before).trim().toLowerCase() !== String(r.rsn).trim().toLowerCase();
    })
    .map((r) => ({
      playerId: Number(r.player_id),
      from: String(prevByPlayerId.get(Number(r.player_id))),
      to: r.rsn,
    }));

  const nowIso = new Date().toISOString();
  if (mirrorRows.length > 0) {
    const payload = mirrorRows.map((r) => ({ ...r, last_seen_at: nowIso }));
    const { error: upsertErr } = await supabase
      .from("wom_group_members")
      .upsert(payload, { onConflict: "group_id,player_id" });
    if (upsertErr) throw new Error(upsertErr.message || String(upsertErr));
  }

  const staleIds = (previous || []).filter((r) => !currentIds.has(Number(r.player_id))).map((r) => r.player_id);
  if (staleIds.length > 0) {
    const { error: deleteErr } = await supabase
      .from("wom_group_members")
      .delete()
      .eq("group_id", groupId)
      .in("player_id", staleIds);
    if (deleteErr) throw new Error(deleteErr.message || String(deleteErr));
  }

  return { added, left, renames, hadPrevious: (previous || []).length > 0 };
}

/**
 * Records every name a WOM player has been seen under (including the
 * pre-rename name, which the mirror no longer holds). Best-effort: the table
 * may not exist yet on an older database, and this is an audit trail — the
 * mirror and clan_members are what actually drive the sync.
 */
async function recordWomNameHistory(supabase, mirrorRows, groupId = WOM_GROUP_ID, renames = []) {
  if (!supabase || mirrorRows.length === 0) return;
  try {
    const nowIso = new Date().toISOString();
    const entries = new Map();
    for (const r of mirrorRows) {
      entries.set(`${Number(r.player_id)}|${String(r.rsn).trim().toLowerCase()}`, {
        group_id: Number(groupId),
        player_id: Number(r.player_id),
        rsn: r.rsn,
        last_seen_at: nowIso,
      });
    }
    // The old name is no longer in the mirror the moment the rename lands, so
    // record it explicitly — this is the row that proves the rename happened.
    for (const rename of renames) {
      const key = `${Number(rename.playerId)}|${String(rename.from).trim().toLowerCase()}`;
      if (!entries.has(key)) {
        entries.set(key, {
          group_id: Number(groupId),
          player_id: Number(rename.playerId),
          rsn: rename.from,
          last_seen_at: nowIso,
        });
      }
    }
    const { error } = await supabase.from("wom_player_name_history").upsert(
      Array.from(entries.values()),
      { onConflict: "group_id,player_id,rsn" }
    );
    if (error) throw new Error(error.message || String(error));
  } catch (err) {
    console.warn(
      `[WomSync] Could not record wom_player_name_history: ${err.message}. ` +
        `Run the Wise Old Man section of supabase_schema.sql in Supabase.`
    );
  }
}

// ---- Discord nickname enforcement ----
// Every active clan member should be wearing their in-game name as their
// server nickname, with no exemptions. This runs at the end of each WOM sync:
// it changes only names that are actually wrong, so the steady-state cost is
// zero API calls. Members the bot cannot fix (missing Discord match, role
// hierarchy, server owner, over-long name) are reported to Staff Alerts with a
// ping instead of being silently skipped or retried every 30 minutes.
const nicknameRetryCooldowns = new Map(); // userId -> { until, reason }
let nicknameRateLimitBackoffUntil = 0; // set when Discord answers 429
let lastNicknameAnomalySignature = null;
let lastNicknameAnomalyAt = 0;

const nicknameKey = (name) => String(name || "").trim().toLowerCase();

function isNicknameRateLimitError(err) {
  const status = err?.status ?? err?.httpStatus ?? err?.code;
  if (Number(status) === 429) return true;
  return /rate limit|too many requests/i.test(String(err?.message || ""));
}

function nicknameErrorReason(err) {
  const code = Number(err?.code ?? err?.rawError?.code);
  if (code === 50013) {
    return "the bot lacks Manage Nicknames or its role is below this member's highest role";
  }
  if (code === 50035) return "Discord rejected the name as invalid";
  if (err?.message) return err.message.slice(0, 180);
  return "unknown Discord error";
}

/**
 * The one guild whose nicknames this bot manages. Resolved from the Staff Alert
 * channel (where the clan lives) so a bot that also sits in an unrelated server
 * can never start renaming people there.
 */
async function resolveNicknameSyncGuild() {
  if (config.nicknameSyncGuildId) {
    return client.guilds.cache.get(String(config.nicknameSyncGuildId)) || null;
  }
  const cachedChannel = client.channels?.cache?.get?.(STAFF_ALERT_CHANNEL_ID);
  if (cachedChannel?.guildId) return client.guilds.cache.get(cachedChannel.guildId) || null;
  if (client.guilds.cache.size === 1) return client.guilds.cache.first();
  const fetched = await client.channels.fetch(STAFF_ALERT_CHANNEL_ID).catch(() => null);
  if (fetched?.guildId) return client.guilds.cache.get(fetched.guildId) || null;
  return null;
}

/** Ensures the guild member cache is populated enough to match by nickname. */
async function refreshGuildMemberCache(guild) {
  const cache = guild?.members?.cache || null;
  const expected = Number(guild?.memberCount) || 0;
  if (guild?.members?.fetch && (!cache || cache.size < expected)) {
    await guild.members.fetch({ time: 30000 }).catch((err) => {
      console.warn(`[NicknameSync] Could not fetch full member list for guild ${guild.id}: ${err.message}`);
    });
  }
  return guild?.members?.cache || null;
}

/**
 * Resolves the Discord member behind one roster row. Resolution order is the
 * same one the rest of the bot relies on:
 *   1. the linked Discord account (clan_members.user_id / Honour Marks),
 *   2. a server nickname that already equals the in-game name,
 *   3. a server nickname that equals the PREVIOUS in-game name (a rename the
 *      mirror just confirmed — their nickname still says the old name).
 */
async function resolveGuildMemberForNickname(guild, byNickname, target) {
  if (target.userId) {
    const cached = guild.members.cache.get(String(target.userId));
    if (cached) return { member: cached };
    const fetched = await guild.members.fetch(String(target.userId)).catch(() => null);
    if (fetched) return { member: fetched };
  }
  const candidates = [];
  for (const name of [target.rsn, target.previousRsn]) {
    const key = nicknameKey(name);
    if (!key) continue;
    for (const gm of byNickname.get(key) || []) {
      if (!candidates.includes(gm)) candidates.push(gm);
    }
  }
  if (candidates.length === 1) return { member: candidates[0] };
  if (candidates.length > 1) {
    return {
      member: null,
      reason:
        `multiple Discord members match the in-game name (${candidates
          .map((gm) => gm.user?.username || gm.id)
          .slice(0, 4)
          .join(", ")}) — fix by setting the right nickname once`,
    };
  }
  return {
    member: null,
    reason: target.userId
      ? `user <@${target.userId}> is not in this server`
      : "no Discord member matches this in-game name (no linked account and no matching nickname)",
  };
}

/**
 * Brings every active clan member's server nickname in line with their
 * in-game name. Returns a report; never throws for individual members.
 */
async function syncClanMemberNicknames(supabase, options = {}) {
  const report = { ok: true, checked: 0, changes: [], anomalies: [], pending: 0, rateLimited: false, skipped: null };
  if (!client?.guilds?.cache?.size) {
    report.skipped = "no guilds cached yet";
    return report;
  }
  if (!supabase) {
    report.ok = false;
    report.skipped = "Supabase not configured";
    return report;
  }
  if (nicknameRateLimitBackoffUntil > Date.now()) {
    report.rateLimited = true;
    report.skipped = "waiting out a Discord nickname rate limit";
    return report;
  }

  const { data: memberRows, error } = await supabase
    .from("clan_members")
    .select("rsn, user_id, active")
    .eq("active", true);
  if (error) {
    report.ok = false;
    report.skipped = error.message || "could not read clan_members";
    return report;
  }

  // Honour Marks links resolve a Discord account when clan_members.user_id is
  // still empty (members who registered there but never onboarded here).
  const hmByRsn = new Map();
  try {
    const { data: hmRows } = await supabase.from("hm_members").select("user_id, rsn");
    for (const row of hmRows || []) {
      if (row?.rsn && row?.user_id) hmByRsn.set(nicknameKey(row.rsn), String(row.user_id));
    }
  } catch {
    /* Honour Marks not set up on this database */
  }

  const targets = new Map(); // lowercased in-game name -> target
  for (const row of memberRows || []) {
    const rsn = String(row?.rsn || "").trim();
    if (!rsn) continue;
    const key = nicknameKey(rsn);
    targets.set(key, {
      rsn,
      userId: row.user_id ? String(row.user_id) : hmByRsn.get(key) || null,
      previousRsn: null,
    });
  }
  // A rename the mirror confirmed for someone who has no clan_members row yet
  // (first sync after the switch-over, or a brand-new member) still deserves a
  // nickname fix — resolve them by their old nickname.
  for (const rename of options.renames || []) {
    const to = String(rename?.to || "").trim();
    if (!to) continue;
    const key = nicknameKey(to);
    const existing = targets.get(key);
    if (existing) {
      existing.previousRsn = rename.from ? String(rename.from) : null;
      if (!existing.userId) existing.userId = null;
      continue;
    }
    targets.set(key, { rsn: to, userId: null, previousRsn: rename.from ? String(rename.from) : null });
  }

  const clanGuild = await resolveNicknameSyncGuild();
  if (!clanGuild) {
    report.skipped = "could not determine the clan's Discord server";
    console.warn("[NicknameSync] Could not determine the clan's Discord server — skipping nickname enforcement.");
    return report;
  }

  for (const guild of [clanGuild]) {
    const cache = await refreshGuildMemberCache(guild);
    if (!cache) continue;

    // nickname (and account username, for members who never set one) -> members
    const byNickname = new Map();
    for (const gm of cache.values()) {
      for (const candidate of [gm.nickname, gm.user?.username]) {
        const key = nicknameKey(candidate);
        if (!key) continue;
        const list = byNickname.get(key) || [];
        if (!list.includes(gm)) list.push(gm);
        byNickname.set(key, list);
      }
    }

    for (const target of targets.values()) {
      report.checked += 1;
      const resolved = await resolveGuildMemberForNickname(guild, byNickname, target);
      if (!resolved.member) {
        report.anomalies.push({ rsn: target.rsn, userId: target.userId, reason: resolved.reason });
        continue;
      }
      const gm = resolved.member;
      const currentNick = gm.nickname ?? gm.user?.username ?? "";
      if (nicknameKey(currentNick) === nicknameKey(target.rsn)) continue; // already correct
      if (gm.user?.bot) continue; // bots aren't clan members

      const cooldown = nicknameRetryCooldowns.get(String(gm.id));
      if (cooldown && cooldown.until > Date.now()) continue; // already reported, waiting

      if (String(guild.ownerId) === String(gm.id)) {
        report.anomalies.push({
          rsn: target.rsn,
          userId: gm.id,
          reason: "they own the server, and Discord never lets a bot change an owner's nickname — they have to set it themselves",
        });
        nicknameRetryCooldowns.set(String(gm.id), { until: Date.now() + NICKNAME_RETRY_COOLDOWN_MS });
        continue;
      }
      if (target.rsn.length > 32) {
        report.anomalies.push({
          rsn: target.rsn,
          userId: gm.id,
          reason: `the in-game name is ${target.rsn.length} characters and Discord nicknames max out at 32`,
        });
        continue;
      }
      const maxPerPass = Number(config.nicknameSyncMaxPerPass) > 0 ? Number(config.nicknameSyncMaxPerPass) : NICKNAME_SYNC_MAX_PER_PASS;
      if (report.changes.length >= maxPerPass) {
        report.pending += 1;
        continue;
      }

      try {
        await gm.setNickname(
          target.rsn,
          target.previousRsn
            ? `Wise Old Man confirmed rename: ${target.previousRsn} → ${target.rsn}`
            : "Wise Old Man roster sync — nickname matched to in-game name"
        );
        nicknameRetryCooldowns.delete(String(gm.id));
        report.changes.push({
          userId: gm.id,
          from: currentNick || "(none)",
          to: target.rsn,
          previousRsn: target.previousRsn,
        });
        console.log(
          `[NicknameSync] ${currentNick || "(no nickname)"} → ${target.rsn} (${gm.user?.username || gm.id})` +
            (target.previousRsn ? ` [confirmed rename from ${target.previousRsn}]` : "")
        );
        const spacingMs =
          config.nicknameSyncSpacingMs == null ? NICKNAME_SYNC_SPACING_MS : Number(config.nicknameSyncSpacingMs);
        if (spacingMs > 0) await sleep(spacingMs);
      } catch (err) {
        if (isNicknameRateLimitError(err)) {
          const retrySeconds = Number(err?.rawError?.retry_after ?? err?.retryAfter) || 60;
          nicknameRateLimitBackoffUntil = Date.now() + Math.min(15 * 60 * 1000, Math.max(5_000, retrySeconds * 1000));
          report.rateLimited = true;
          console.warn(
            `[NicknameSync] Discord rate limit hit — pausing nickname changes for ` +
              `${Math.round((nicknameRateLimitBackoffUntil - Date.now()) / 1000)}s. Remaining members keep their old nickname until the next pass.`
          );
          break;
        }
        const reason = nicknameErrorReason(err);
        report.anomalies.push({ rsn: target.rsn, userId: gm.id, reason });
        nicknameRetryCooldowns.set(String(gm.id), { until: Date.now() + NICKNAME_RETRY_COOLDOWN_MS });
        console.warn(`[NicknameSync] Could not rename ${target.rsn} (${gm.user?.username || gm.id}): ${reason}`);
      }
    }
    if (report.rateLimited) break;
  }

  return report;
}

/**
 * Optional staff report for nickname work (off by default — Staff Alerts is
 * reserved for rank-up and departure alerts, and unmatched names are usually
 * alts or members outside the Discord server). Enabled with
 * NICKNAME_SYNC_ALERTS=true; also exported so it can be run deliberately.
 * Identical anomaly sets are suppressed for NICKNAME_ANOMALY_REPEAT_MS.
 */
async function reportNicknameSyncToStaff(report) {
  const changes = report?.changes || [];
  const anomalies = report?.anomalies || [];
  if (changes.length === 0 && anomalies.length === 0) return null;

  const signature = anomalies
    .map((a) => `${nicknameKey(a.rsn)}|${a.userId || ""}|${a.reason}`)
    .sort()
    .join("|");
  const now = Date.now();
  if (
    signature &&
    signature === lastNicknameAnomalySignature &&
    now - lastNicknameAnomalyAt < NICKNAME_ANOMALY_REPEAT_MS
  ) {
    return null; // already reported this exact set recently
  }

  const channel = await getStaffAlertChannel();
  if (!channel) return null;

  const fmt = (list) =>
    list
      .slice(0, 10)
      .map((line) => `• ${line}`)
      .join("\n")
      .slice(0, 1024) || "None";

  const embed = new EmbedBuilder()
    .setColor(anomalies.length > 0 ? COLOR.bad : COLOR.ok)
    .setTitle(anomalies.length > 0 ? "Nickname Sync — Needs a Human" : "Nickname Sync")
    .setTimestamp(new Date())
    .setDescription(
      anomalies.length > 0
        ? "The bot keeps every clan member's server nickname matching their in-game name, but these need someone to step in:"
        : "These server nicknames were updated to match the in-game name."
    );

  if (changes.length > 0) {
    embed.addFields({
      name: `Updated (${changes.length})`,
      value: fmt(changes.map((c) => `${c.from} → **${c.to}** (<@${c.userId}>)`)),
    });
  }
  if (anomalies.length > 0) {
    embed.addFields({
      name: `Could not fix (${anomalies.length})`,
      value: fmt(anomalies.map((a) => `**${a.rsn}**${a.userId ? ` (<@${a.userId}>)` : ""} — ${a.reason}`)),
    });
  }
  if (Number(report?.pending) > 0) {
    embed.setFooter({
      text: `${report.pending} more nickname change(s) queued for later passes (Discord rate limits nickname edits).`,
    });
  }

  const payload = {
    content: anomalies.length > 0 ? `<@${STAFF_ANOMALY_PING_USER_ID}> nickname sync needs you.` : "",
    embeds: [embed],
    allowedMentions: { users: [String(STAFF_ANOMALY_PING_USER_ID)] },
  };
  const sent = await channel.send(payload).catch((err) => {
    console.warn("[NicknameSync] Could not post staff alert:", err.message);
    return null;
  });
  if (anomalies.length > 0) {
    lastNicknameAnomalySignature = signature;
    lastNicknameAnomalyAt = now;
  }
  return sent;
}

/** Moves queued Honour Marks XP rows onto the member's new in-game name. */
async function rewritePendingXpOnRename(supabase, renames = []) {
  let updated = 0;
  for (const rename of renames) {
    if (!rename?.from || !rename?.to) continue;
    try {
      const { error } = await supabase
        .from("pending_rank_xp")
        .update({ rsn: rename.to })
        .eq("rsn", rename.from)
        .is("consumed_at", null);
      if (error) throw new Error(error.message || String(error));
      updated += 1;
    } catch (err) {
      console.warn(`[WomSync] Could not move pending rank XP for ${rename.from} → ${rename.to}: ${err.message}`);
    }
  }
  return updated;
}

/**
 * Keeps Honour Marks' own identity row pointing at the member's current
 * in-game name. HM resolves players by Discord user_id, so a stale rsn there is
 * cosmetic — but leaving it stale is exactly the "hunt them down" problem, so
 * a confirmed rename updates it when we know the Discord account.
 */
async function syncHonourMarksRsnForRename(supabase, userId, newRsn) {
  if (!supabase || !userId || !newRsn) return false;
  try {
    const { error } = await supabase.from("hm_members").update({ rsn: newRsn }).eq("user_id", String(userId));
    if (error) throw new Error(error.message || String(error));
    return true;
  } catch (err) {
    if (!/does not exist|relation/i.test(String(err.message || ""))) {
      console.warn(`[WomSync] Could not update hm_members.rsn for ${userId}: ${err.message}`);
    }
    return false;
  }
}

/**
 * One full Wise Old Man roster sync: fetch the group, mirror it into
 * `wom_group_members`, then reconcile `clan_members` from the same payload
 * (which is what marks departures and triggers the usual staff alerts).
 *
 * Failure contract (deliberately different from the old CSV path):
 *   - A failed fetch / invalid payload returns `{ ok: false, error }` and
 *     touches NOTHING — the previous mirror and clan_members stay exactly as
 *     they were, so a WOM outage can never mass-mark the clan as departed.
 *   - Tenure/rank processing always continues afterwards; a WOM hiccup only
 *     delays roster changes until the next successful sync.
 *
 * `force: true` always fetches fresh (manual button). Otherwise a success
 * within WOM_SYNC_FRESHNESS_MS is reused so a button click + the rank-sync
 * pass it triggers only hit the WOM API once.
 */
async function syncWomRoster(supabase, options = {}) {
  if (!supabase) return { ok: false, error: "Supabase not configured" };
  if (womSyncInFlight) return womSyncInFlight;

  const force = options.force === true;
  if (!force && lastWomSyncResult && Date.now() - lastWomSyncAt < WOM_SYNC_FRESHNESS_MS) {
    return lastWomSyncResult;
  }

  womSyncInFlight = (async () => {
    await recordWomSyncState(supabase, { last_attempt_at: new Date().toISOString(), last_error: null });

    let groupDetails;
    try {
      groupDetails = await fetchWomGroupDetails(WOM_GROUP_ID);
    } catch (err) {
      console.error(`[WomSync] Fetch failed for group ${WOM_GROUP_ID}: ${err.message} — keeping the previous roster.`);
      await recordWomSyncState(supabase, { last_error: String(err.message || err).slice(0, 1000) });
      return { ok: false, error: err.message };
    }

    const { rows, memberships } = mapWomGroupDetailsToRows(groupDetails, WOM_GROUP_ID);
    if (rows.length === 0) {
      const errMsg = `Wise Old Man group ${WOM_GROUP_ID} returned no usable members — keeping the previous roster.`;
      console.error(`[WomSync] ${errMsg}`);
      await recordWomSyncState(supabase, { last_error: errMsg });
      return { ok: false, error: errMsg };
    }

    let mirrorDiff = { added: [], left: [], renames: [], hadPrevious: false };
    try {
      mirrorDiff = await syncWomMirror(supabase, memberships, WOM_GROUP_ID);
    } catch (err) {
      // The mirror is an audit copy; clan_members is the functional roster.
      // A mirror write failure (e.g. migration not run yet) must not block
      // joins/departures from reconciling — log loudly and continue.
      console.error(
        `[WomSync] Could not update wom_group_members mirror: ${err.message}. ` +
          `Run the Wise Old Man section of supabase_schema.sql in Supabase. Continuing with clan_members reconcile.`
      );
    }

    // A mirror write failure (above) leaves the default shape, which has no
    // renames — normalise so every later use can assume an array.
    if (!Array.isArray(mirrorDiff.renames)) mirrorDiff.renames = [];

    // The guard needs a previous mirror to compare against: the first sync
    // after the switch-over establishes the baseline (a long-stale manual list
    // legitimately shows a batch of departures), every later sync is guarded.
    const useMassDepartureGuard = !WOM_ALLOW_MASS_DEPARTURES && mirrorDiff.hadPrevious;
    const result = await reconcileClanMembers(supabase, rows, {
      massDepartureGuard: useMassDepartureGuard
        ? { min: WOM_MASS_DEPARTURE_MIN, ratio: WOM_MASS_DEPARTURE_RATIO }
        : null,
      // Same playerId, new display name — a confirmed in-game rename. This is
      // what carries tenure/XP across instead of "left + joined".
      renames: mirrorDiff.renames,
    });
    if (!result.ok) {
      // The guard already logged its own (much more specific) explanation.
      if (!result.massDepartureAborted) {
        console.error(`[WomSync] clan_members reconcile failed: ${result.error || "unknown error"}`);
      }
      await recordWomSyncState(supabase, {
        last_error: String(result.error || "reconcile failed").slice(0, 1000),
        last_member_count: rows.length,
      });
      return { ...result, mirrorAdded: mirrorDiff.added, mirrorLeft: mirrorDiff.left };
    }

    // Audit trail of every name each WOM player has appeared under, so a rename
    // is visible even if it happened between two distant syncs.
    await recordWomNameHistory(supabase, memberships, WOM_GROUP_ID, mirrorDiff.renames);

    // Honour Marks XP that was queued under the old name follows the member.
    const pendingXpMoved = await rewritePendingXpOnRename(supabase, mirrorDiff.renames);
    // Keep Honour Marks' own identity row on the new name too, so its displays
    // and any rsn-keyed path stay correct without the member re-registering.
    for (const rename of result.appliedRenames || []) {
      if (rename.userId) await syncHonourMarksRsnForRename(supabase, rename.userId, rename.to);
    }

    // Everyone's server nickname should match their in-game name. Runs last so
    // a just-confirmed rename is applied in the same pass.
    let nicknameReport = null;
    try {
      nicknameReport = await syncClanMemberNicknames(supabase, { renames: mirrorDiff.renames });
      // Staff Alerts is reserved for rank-ups and departures. Unmatched names
      // are mostly alts and clan members who aren't in the Discord server, so
      // they are skipped quietly and only logged here (and counted in the sync
      // result). Set NICKNAME_SYNC_ALERTS=true if a running report is ever
      // wanted again.
      if (config.nicknameSyncAlerts) await reportNicknameSyncToStaff(nicknameReport);
      if (
        nicknameReport.changes.length > 0 ||
        nicknameReport.anomalies.length > 0 ||
        nicknameReport.pending > 0
      ) {
        console.log(
          `[WomSync] Nickname sync: ${nicknameReport.changes.length} updated, ` +
            `${nicknameReport.anomalies.length} skipped (no matching Discord member), ` +
            `${nicknameReport.pending} queued.`
        );
      }
    } catch (err) {
      console.error("[WomSync] Nickname enforcement failed:", err.message);
    }

    lastWomSyncAt = Date.now();
    lastWomSyncResult = {
      ...result,
      mirrorAdded: mirrorDiff.added,
      mirrorLeft: mirrorDiff.left,
      womRenames: mirrorDiff.renames,
      nicknameChanges: nicknameReport?.changes || [],
      nicknameAnomalies: nicknameReport?.anomalies || [],
      nicknamePending: nicknameReport?.pending || 0,
      pendingXpMoved,
    };
    await recordWomSyncState(supabase, {
      last_success_at: new Date().toISOString(),
      last_member_count: rows.length,
      last_added_count: result.added.length,
      last_left_count: result.markedLeft.length,
      last_renamed_count: mirrorDiff.renames.length,
      last_nickname_sync_at: new Date().toISOString(),
      last_nickname_changes: nicknameReport?.changes.length || 0,
      last_nickname_anomalies: nicknameReport?.anomalies.length || 0,
      last_error: null,
    });
    console.log(
      `[WomSync] Synced group ${WOM_GROUP_ID}: ${rows.length} member(s), ` +
        `${result.added.length} added, ${result.markedLeft.length} marked left, ` +
        `${result.renamed.length} renamed${result.departuresDeferred ? " (departures deferred for review)" : ""}` +
        `${mirrorDiff.renames.length > 0 ? ` [WOM-confirmed: ${mirrorDiff.renames.map((r) => `${r.from} → ${r.to}`).join(", ")}]` : ""}.`
    );
    return lastWomSyncResult;
  })();

  try {
    return await womSyncInFlight;
  } finally {
    womSyncInFlight = null;
  }
}

// Clear Discord first, then the pointer. Permission/network failures retain
// the pointer so the next sync retries instead of orphaning the alert.
async function clearObsoleteStaffAlert(supabase, member) {
  const id = member.pending_alert_message_id;
  if (id) {
    const channel = await getStaffAlertChannel();
    if (!channel) throw new Error("Staff alert channel unavailable during cleanup");
    try {
      const message = await channel.messages.fetch(id);
      if (message) await message.delete();
    } catch (error) {
      if (Number(error.code) !== 10008) throw error; // Unknown Message is already gone.
    }
  }
  const { error } = await supabase.from("clan_members").update({
    pending_alert_message_id: null,
    pending_alert_type: null,
    updated_at: new Date().toISOString(),
  }).eq("id", member.id);
  if (error) throw error;
  member.pending_alert_message_id = null;
  member.pending_alert_type = null;
}

async function ensureStaffAlertMessage(supabase, member, alertType, payload) {
  const alertChannel = await getStaffAlertChannel();
  if (!alertChannel) return null;

  if (member.pending_alert_type && member.pending_alert_type !== alertType) {
    await clearObsoleteStaffAlert(supabase, member);
  }

  // If an alert message ID is already recorded for the same alert type, try updating/verifying it
  if (member.pending_alert_message_id && member.pending_alert_type === alertType) {
    const existingMsg = await alertChannel.messages.fetch(member.pending_alert_message_id).catch(() => null);
    if (existingMsg) {
      // Do not overwrite if a staff member is currently on Step 2 confirmation
      const onStep2 = messageHasButton(existingMsg, [ID.RANKUP_C2, ID.LEFT_C2]);
      if (!onStep2) {
        await existingMsg.edit(payload).catch(() => {});
      }
      return existingMsg.id;
    }
  }

  const sent = await alertChannel.send(payload).catch((e) => {
    console.error(`[StaffAlert] Could not send ${alertType} alert for ${member.rsn}:`, e.message);
    return null;
  });
  if (!sent) return null;

  await supabase
    .from("clan_members")
    .update({
      pending_alert_message_id: sent.id,
      pending_alert_type: alertType,
      updated_at: new Date().toISOString(),
    })
    .eq("id", member.id);

  return sent.id;
}

let rankSyncInFlight = false;
let lastRankSyncFinishedAt = 0;

// ── Honour Marks quest XP intake ─────────────────────────────────────────────
// The HM bot never writes `clan_members` directly. It appends to
// `pending_rank_xp`, and Heimdall is the only writer of the ladder. That keeps
// the tenure stream (replayed from the join date) and the quest stream (flat,
// additive) fully independent: neither reads the other, they only meet when
// `xp` is summed for display and rank.
//
// Consumption is claim-first: the conditional update on `consumed_at is null`
// is what stops a double credit when the 30-minute timer and a Realtime nudge
// overlap. Claim, THEN credit — never the reverse.
const PENDING_RANK_XP_BATCH = 200;

async function claimPendingRow(supabase, id) {
  const { data } = await supabase
    .from("pending_rank_xp")
    .update({ consumed_at: new Date().toISOString(), consumed_by: "heimdall" })
    .eq("id", id)
    .is("consumed_at", null)
    .select("id");
  return Array.isArray(data) && data.length > 0;
}

async function deferPendingRow(supabase, row) {
  // The RSN isn't on the roster yet (WOM sync lag, or a typo). Push the
  // row to the back of the queue rather than letting it clog the batch head.
  try {
    await supabase
      .from("pending_rank_xp")
      .update({
        attempts: (Number(row.attempts) || 0) + 1,
        last_attempt_at: new Date().toISOString(),
      })
      .eq("id", row.id);
  } catch { /* non-fatal */ }
}

/** Resolves a queue row to a roster key (lowercased RSN). */
async function resolvePendingRsn(supabase, row, byRsn) {
  const own = row.rsn ? String(row.rsn).trim().toLowerCase() : null;
  if (own && byRsn.has(own)) return own;

  if (row.user_id) {
    // Mimir keeps the Discord id -> RSN mapping in hm_members, same database.
    try {
      const { data } = await supabase
        .from("hm_members")
        .select("rsn")
        .eq("user_id", String(row.user_id))
        .maybeSingle();
      const mapped = data?.rsn ? String(data.rsn).trim().toLowerCase() : null;
      if (mapped && byRsn.has(mapped)) return mapped;
    } catch { /* hm_members may not exist yet — fall through */ }
  }
  return null;
}

/**
 * Drains unconsumed `pending_rank_xp` rows into each member's `bonus_xp`.
 * Mutates the passed member objects in place, so the caller's loop sees the
 * credited amount. Returns a small summary for logging.
 */
async function consumePendingRankXp(supabase, members = []) {
  const summary = { rows: 0, credited: 0, deferred: 0 };
  if (!Array.isArray(members) || members.length === 0) return summary;

  const byRsn = new Map();
  const byUserId = new Map();
  for (const m of members) {
    if (m && m.rsn) byRsn.set(String(m.rsn).trim().toLowerCase(), m);
    if (m && m.user_id) byUserId.set(String(m.user_id), m);
  }
  if (byRsn.size === 0) return summary;

  let pending = [];
  try {
    const { data, error } = await supabase
      .from("pending_rank_xp")
      .select("*")
      .is("consumed_at", null)
      // Rows that keep failing to resolve sink to the back so a single bad
      // entry can't starve the queue head forever.
      .order("attempts", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(PENDING_RANK_XP_BATCH);
    if (error) {
      console.error("[RankSync] Could not read pending_rank_xp:", error.message);
      return summary;
    }
    pending = data || [];
  } catch (e) {
    console.error("[RankSync] pending_rank_xp read failed:", e.message);
    return summary;
  }

  for (const row of pending) {
    summary.rows += 1;
    // A direct hit on clan_members.user_id is both faster (no hm_members
    // round-trip) and immune to an in-game rename that hm_members hasn't
    // caught up with yet — try it before falling back to RSN-text matching.
    let member = row.user_id ? byUserId.get(String(row.user_id)) : null;
    if (!member) {
      const key = await resolvePendingRsn(supabase, row, byRsn);
      member = key ? byRsn.get(key) : null;
    }
    if (!member) {
      summary.deferred += 1;
      await deferPendingRow(supabase, row);
      continue;
    }

    const amount = Math.round(Number(row.amount) || 0);
    if (amount <= 0) {
      await claimPendingRow(supabase, row.id); // nothing to credit; don't retry
      continue;
    }

    if (!(await claimPendingRow(supabase, row.id))) continue; // lost the race — skip

    member.bonus_xp = (Number(member.bonus_xp) || 0) + amount;
    summary.credited += amount;

    try {
      await supabase.from("hm_audit_log").insert({
        guild_id: row.guild_id || null,
        kind: "rank_xp_credited",
        subject_id: row.user_id || null,
        amount,
        detail: {
          rsn: member.rsn,
          event_key: row.event_key || null,
          reason: row.reason || null,
          source: "pending_rank_xp",
        },
      });
    } catch { /* audit is best-effort */ }
  }

  if (summary.rows > 0) {
    console.log(
      `[RankSync] Quest XP: ${summary.rows} row(s), ${summary.credited.toLocaleString()} XP credited, ${summary.deferred} deferred.`
    );
  }
  return summary;
}

// If a caller (e.g. the manual Wise Old Man sync button) calls
// syncClanRanks() while another pass is already running, we don't want to
// silently drop their request — that's exactly how a freshly-synced roster's
// Discord-nickname matching (the Rank List's `*` marker) could end up stale
// until the next 30-minute heartbeat. Instead, queue one more pass to run
// immediately after the current one finishes, and resolve every caller once
// that queued pass (which is guaranteed to see their data) completes.
let rankSyncQueuedRerun = false;
let rankSyncQueuedWaiters = [];

async function syncClanRanks(asOfDate = new Date()) {
  if (rankSyncInFlight) {
    return new Promise((resolve) => {
      rankSyncQueuedRerun = true;
      rankSyncQueuedWaiters.push(resolve);
    });
  }
  const supabase = getSupabase();
  if (!supabase) return;

  rankSyncInFlight = true;
  try {
    // Everything that can early-`return` lives in this inner pass so those
    // returns don't also skip the queued-rerun drain below — they only exit
    // runOneRankSyncPass(), not syncClanRanks() itself.
    await runOneRankSyncPass(supabase, asOfDate);
  } finally {
    lastRankSyncFinishedAt = Date.now();
    rankSyncInFlight = false;
  }

  if (rankSyncQueuedRerun) {
    rankSyncQueuedRerun = false;
    const waiters = rankSyncQueuedWaiters;
    rankSyncQueuedWaiters = [];
    await syncClanRanks(asOfDate);
    waiters.forEach((resolve) => resolve());
  }
}

async function runOneRankSyncPass(supabase, asOfDate) {
  // Refresh the roster from Wise Old Man first, so joins/departures are
  // reflected in this same pass (departures get their usual staff alerts).
  // Never throws: a WOM outage keeps the previous roster and tenure/rank
  // processing continues below regardless.
  await syncWomRoster(supabase);

  const { data: members, error } = await supabase
    .from("clan_members")
    .select("*")
    .order("xp", { ascending: false });

  if (error || !members) {
    if (error) console.error("[RankSync] Could not read clan_members:", error.message);
    return;
  }

  // Pull any Honour Marks quest XP before we compute ranks, so a member who
  // just completed a quest ranks up in this same pass instead of the next one.
  await consumePendingRankXp(supabase, members);

  for (const member of members) {
    // One member's bad luck (a transient Discord API error sending their alert,
    // a malformed field, whatever) must never be able to silently wedge the
    // whole pass. Before this try/catch, an exception thrown partway through
    // this loop aborted every member still left in the (XP-sorted) list, so
    // they'd keep missing their automatic tenure recompute pass after pass
    // until something unrelated happened to clear the jam. That is exactly
    // how tenure XP looked "stuck" and how a pile of overdue rank-ups ended up
    // posting all at once the moment it finally unstuck.
    try {
      await processOneMemberRankSync(supabase, member, asOfDate);
    } catch (err) {
      console.error(
        `[RankSync] Failed to process member ${member?.rsn || member?.id}: ${err.message} — continuing with the rest of the pass.`
      );
    }
  }

  await ensureRankListMessage(members);
}

/** One member's slice of runOneRankSyncPass() — pulled out so it can be wrapped in its own try/catch. */
async function processOneMemberRankSync(supabase, member, asOfDate) {
    if (member.active !== false) {
      if (member.pending_alert_type === "member_left") {
        await clearObsoleteStaffAlert(supabase, member);
      }
      const parsedJoin = parseJoinedDate(member.joined_date);
      const effectiveJoinedDate =
        parsedJoin && parsedJoin.iso < CLAN_CREATION_DATE ? CLAN_CREATION_DATE : member.joined_date;
      const dateClamped = effectiveJoinedDate !== member.joined_date;
      if (dateClamped) {
        member.joined_date = effectiveJoinedDate;
      }

      // Active clan member: calculate tenure & award any new weekly/monthly/yearly milestones
      //
      // The tenure replay only ever sees the tenure stream — `calc.xp` is
      // tenure XP alone. Quest XP is `bonus_xp`, added on afterwards. The two
      // meet in exactly one place: the total written to `xp`.
      const calc = calculateTenureProgression(effectiveJoinedDate, asOfDate, member);
      const tenureXp = calc.xp;
      const bonusXp = Math.max(0, Number(member.bonus_xp) || 0);
      const totalXp = tenureXp + bonusXp;
      const combinedRank = getRankForXp(totalXp);

      const xpChanged = totalXp !== (Number(member.xp) || 0);
      const tenureChanged = tenureXp !== (Number(member.tenure_xp) || 0);
      const rankChanged = combinedRank.name !== member.eligible_rank;
      const countersChanged =
        calc.weeksAwarded !== (Number(member.weeks_awarded) || 0) ||
        calc.monthsAwarded !== (Number(member.months_awarded) || 0) ||
        calc.yearsAwarded !== (Number(member.years_awarded) || 0);

      if (xpChanged || tenureChanged || rankChanged || countersChanged || dateClamped) {
        const nowIso = new Date().toISOString();
        await supabase
          .from("clan_members")
          .update({
            joined_date: effectiveJoinedDate,
            tenure_xp: tenureXp,
            bonus_xp: bonusXp,
            xp: totalXp,
            eligible_rank: combinedRank.name,
            weeks_awarded: calc.weeksAwarded,
            months_awarded: calc.monthsAwarded,
            years_awarded: calc.yearsAwarded,
            updated_at: nowIso,
          })
          .eq("id", member.id);

        member.tenure_xp = tenureXp;
        member.bonus_xp = bonusXp;
        member.xp = totalXp;
        member.eligible_rank = combinedRank.name;
        member.weeks_awarded = calc.weeksAwarded;
        member.months_awarded = calc.monthsAwarded;
        member.years_awarded = calc.yearsAwarded;

        if (calc.newEvents.length > 0) {
          await logXpAwardToDiscord(member.rsn, calc.newEvents, totalXp, combinedRank.name);
        }
      }

      // Check if member is eligible for a rank-up above their confirmed in-game rank
      const eligibleIdx = getRankIndex(member.eligible_rank);
      const confirmedIdx = getRankIndex(member.confirmed_rank || "Bronze");
      if (eligibleIdx > confirmedIdx) {
        const isFreshAlert = !(member.pending_alert_type === "rank_up" && member.pending_alert_message_id);
        const payload = buildRankUpAlertStep1(member, member.eligible_rank);
        await ensureStaffAlertMessage(supabase, member, "rank_up", payload);
        // Space consecutive brand-new rank-up alerts apart instead of dumping
        // an entire catch-up backlog into the staff channel in one instant
        // burst — only a freshly-sent alert pays this cost, never a pass that's
        // just re-verifying/editing an alert staff haven't acted on yet.
        if (isFreshAlert) await sleep(config.rankUpAlertStaggerMs || 0);
      }
    } else {
      // Member has left the clan
      if (!member.left_logged) {
        await logMemberLeftToDiscord(member, null);
        await supabase
          .from("clan_members")
          .update({ left_logged: true, updated_at: new Date().toISOString() })
          .eq("id", member.id);
        member.left_logged = true;
      }

      if (!member.left_confirmed) {
        const isFreshAlert = !(member.pending_alert_type === "member_left" && member.pending_alert_message_id);
        const payload = buildMemberLeftAlertStep1(member);
        await ensureStaffAlertMessage(supabase, member, "member_left", payload);
        if (isFreshAlert) await sleep(config.rankUpAlertStaggerMs || 0);
      }
    }
}

let realtimeChannel = null;
let syncTimer = null;
const RANK_SYNC_HEARTBEAT_MS = 60 * 1000; // how often we check whether a sync is due

/**
 * Pure/testable "is it time to run another tenure sync" check. Tenure XP
 * (time in the clan) is recomputed as a full replay from each member's
 * joined_date every time syncClanRanks() runs — it is NOT something that
 * only advances when a roster CSV is re-uploaded. The only thing that was
 * ever supposed to gate it is: don't overlap a sync already in flight, and
 * don't run more often than config.rankSyncIntervalMs.
 *
 * Pulled out of the old single setInterval(…, 30 minutes) into a 60-second
 * heartbeat check (same pattern as the Weekly Recap / Weekly Events /
 * Recruitment Drive loops elsewhere in this file) so a sync is guaranteed to
 * fire within a minute of becoming due, rather than depending on one
 * long-lived timer surviving uninterrupted for the full 30 minutes.
 */
// `lastSyncAt`/`inFlight` default to the live module state so the heartbeat
// loop below can call isRankSyncDue() with no arguments, but both are
// accepted as explicit params too so this decision logic is unit-testable
// without needing a real Supabase connection or an actual sync to happen.
function isRankSyncDue(now = Date.now(), lastSyncAt = lastRankSyncFinishedAt, inFlight = rankSyncInFlight) {
  if (inFlight) return false;
  if (!lastSyncAt) return true; // never synced yet this process — do it now
  return now - lastSyncAt >= config.rankSyncIntervalMs;
}

function startRankingSyncLoop() {
  const supabase = getSupabase();
  if (!supabase) {
    console.warn("[RankSync] SUPABASE_URL or SUPABASE_KEY not set — ranking sync disabled until configured.");
    return;
  }

  // Subscribe to Realtime changes on clan_members. (The roster itself is
  // refreshed by polling Wise Old Man inside each sync pass — there is no
  // longer a roster_upload table to watch.)
  try {
    realtimeChannel = supabase
      .channel("heimdall-clan-ranks")
      .on("postgres_changes", { event: "*", schema: "public", table: "clan_members" }, () => {
        if (rankSyncInFlight || Date.now() - lastRankSyncFinishedAt < 5000) return;
        syncClanRanks().catch((e) => console.error("[RankSync] Realtime sync error:", e.message));
      })
      // The HM bot appends quest XP here. Reacting to inserts means the member
      // list reflects a quest completion in seconds instead of waiting up to
      // 30 minutes for the next scheduled sync.
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "pending_rank_xp" }, () => {
        if (rankSyncInFlight || Date.now() - lastRankSyncFinishedAt < 5000) return;
        syncClanRanks().catch((e) => console.error("[RankSync] Quest XP sync error:", e.message));
      })
      .subscribe((status, err) => {
        // Realtime failing to (re)connect is silent otherwise — if this never
        // logs SUBSCRIBED, tenure/XP updates are relying on the heartbeat
        // loop below alone, which is still fine, but worth knowing about.
        if (status === "SUBSCRIBED") {
          console.log("[RankSync] Realtime subscription active (clan_members / pending_rank_xp).");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          console.warn(`[RankSync] Realtime subscription status: ${status}${err ? ` (${err.message})` : ""}. Falling back to the ${config.rankSyncIntervalMs / 60000}-minute heartbeat sync.`);
        }
      });
  } catch (err) {
    console.warn("[RankSync] Realtime subscription warning:", err.message);
  }

  if (syncTimer) clearInterval(syncTimer);
  if (config.rankSyncIntervalMs > 0) {
    console.log(`[RankSync] Heartbeat sync loop started — tenure XP and ranks recompute automatically at least every ${config.rankSyncIntervalMs / 60000} minutes.`);
    syncTimer = setInterval(() => {
      if (!isRankSyncDue()) return;
      syncClanRanks().catch((e) => console.error("[RankSync] Scheduled sync error:", e.message));
    }, RANK_SYNC_HEARTBEAT_MS);
    if (typeof syncTimer.unref === "function") syncTimer.unref();
  }
}

// Deletes every bot @ping aimed at this member (never the permanent embed).
async function deletePingsFor(userId) {
  const channel = await getOnboardingChannel();
  if (!channel) return 0;
  const recent = await fetchRecentMessages(channel, SCAN_PAGES_PINGS);
  let deleted = 0;
  for (const m of recent) {
    if (isPingFor(m, userId)) {
      const ok = await m.delete().then(() => true).catch(() => false);
      if (ok) deleted++;
    }
  }
  return deleted;
}

// ================= MEMBER EVENTS =================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const completedOnboarding = (m) => !!m.flags?.has(GuildMemberFlags.CompletedOnboarding);

async function sendOnboardingPing(userId) {
  const channel = await getOnboardingChannel();
  if (!channel) return false;
  await channel.send({
    content:
      `Welcome <@${userId}>! Click the **Update Server Nickname** button in this channel ` +
      `and enter your exact in-game username to get started.`,
    allowedMentions: { users: [userId] },
  });
  return true;
}

async function hasPingFor(userId) {
  const channel = await getOnboardingChannel();
  if (!channel) return false;
  const recent = await fetchRecentMessages(channel, SCAN_PAGES_PINGS);
  return recent.some((m) => isPingFor(m, userId));
}

async function handleMemberAdd(member) {
  if (member.user?.bot) return;
  try {
    await member.roles.add(UNVERIFIED_ROLE_ID, "New member — Unverified");
  } catch (err) {
    console.error(`[Join] Could not give Unverified role to ${member.id}: ${err.message}`);
  }
}

// ---- Channel/category access rules ----
//
// The goal: new members only ever see the Welcome category until they're a
// nickname-verified Clan Member, and the rest of the server's access tiers
// (Clan Chat, Staff Area, Social Hub, Server Logs) are each locked to the
// right roles. Honour Marks' own category is intentionally NOT managed here —
// that bot already runs its own /setup system for hm-role / hm-guide /
// hm-quests / hm-shop / hm-database / hm-staff / hm-log.
//
// Why this can't be plain role-based overwrites alone: Discord's permission
// engine lets an explicit ALLOW from one of a member's roles beat an explicit
// DENY from another of their roles. A member who just picked "Clan Member" in
// Discord's own onboarding flow has BOTH the Clan Member role AND the
// Unverified role at the same time until they set their nickname with the
// bot — so "Clan Member can view Clan Chat" would already let them in
// immediately, before they've done anything. Same shape for the Leader/Staff
// orientation channel: accepting orientation only ever ADDS the Verified
// role, it never removes the base Staff/Jr. Staff/Leader role (see the
// comment above ORIENTATION_BUTTONS), so "visible until verified" needs the
// same trick. The fix is a per-member permission override the bot adds and
// removes itself as a member's relevant roles change — those overrides win
// over any role-based result, in either direction.
//
// Static, role-based rules below are reconciled on a heartbeat (self-healing
// — corrects anything changed by hand, and automatically locks down any new
// channel someone adds to a managed category). Per-member overrides are
// applied instantly at the moment a relevant role changes, with that same
// heartbeat as a safety net in case an event is ever missed.

const EVERYONE_OPEN = "open"; // @everyone can view this channel
const EVERYONE_DENY = "deny"; // @everyone cannot view; only the listed roles/users can

const CLAN_MEMBER_AND_ABOVE_ROLE_IDS = [
  CLAN_MEMBER_ROLE_ID,
  JR_STAFF_ROLE_ID,
  STAFF_ROLE_ID,
  LEADER_ROLE_ID,
  VERIFIED_STAFF_ROLE_ID,
  VERIFIED_LEADER_ROLE_ID,
  CO_OWNER_ROLE_ID,
  OWNER_ROLE_ID,
];
const VERIFIED_STAFF_AND_ABOVE_ROLE_IDS = [VERIFIED_STAFF_ROLE_ID, VERIFIED_LEADER_ROLE_ID, CO_OWNER_ROLE_ID, OWNER_ROLE_ID];
const VERIFIED_LEADER_AND_ABOVE_ROLE_IDS = [VERIFIED_LEADER_ROLE_ID, CO_OWNER_ROLE_ID, OWNER_ROLE_ID];
const OWNER_AND_CO_OWNER_ROLE_IDS = [CO_OWNER_ROLE_ID, OWNER_ROLE_ID];
// Every staff-tier role and above (Jr Staff through Owner) — used for
// grants where the whole staff team should be able to act, not just the
// verified subset (e.g. creating Discord polls).
const STAFF_AND_ABOVE_ROLE_IDS = [
  JR_STAFF_ROLE_ID,
  STAFF_ROLE_ID,
  LEADER_ROLE_ID,
  VERIFIED_STAFF_ROLE_ID,
  VERIFIED_LEADER_ROLE_ID,
  CO_OWNER_ROLE_ID,
  OWNER_ROLE_ID,
];

/**
 * One entry per category this bot manages. `default` applies to every channel
 * Discord currently lists under that category — fetched live, so a brand new
 * channel dragged into it is automatically covered without a code change.
 * `channels` overrides specific channel IDs with their own rule.
 * `dynamicUnverifiedGate` / `dynamicOrientationGate` mark the spots that
 * additionally get the per-member logic described above layered on top.
 */
const SERVER_PRIVACY_CATEGORIES = {
  [WELCOME_CATEGORY_ID]: {
    label: "Welcome",
    default: { everyone: EVERYONE_OPEN, allowRoleIds: [] },
    channels: {
      // Only Clan Member — Clan Friends and anyone who hasn't picked a role
      // yet never see the nickname-setup channel.
      [ONBOARDING_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: [CLAN_MEMBER_ROLE_ID] },
    },
  },
  [OSRS_VOICE_CATEGORY_ID]: {
    label: "Clan Chat",
    // The OSRS role is what gives Clan Friends (and anyone else who isn't
    // yet a full Clan Member) visibility into the general OSRS category —
    // but ONLY the general category default. Clan Chat itself, the
    // Recruitment Drive, and the Rank List are each listed explicitly below
    // WITHOUT the OSRS role, specifically so holding the OSRS role never
    // unlocks those three — they stay Clan-Member-and-above only.
    default: { everyone: EVERYONE_DENY, allowRoleIds: [...CLAN_MEMBER_AND_ABOVE_ROLE_IDS, OSRS_ROLE_ID], dynamicUnverifiedGate: true },
    channels: {
      // Named explicitly (rather than relying solely on category-child
      // discovery) because these three live outside what the bot can assume
      // is this category's live child list in every server configuration —
      // see the comment on applyServerPrivacyCategory for why that matters.
      [CLAN_CHAT_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: CLAN_MEMBER_AND_ABOVE_ROLE_IDS, dynamicUnverifiedGate: true },
      [RECRUITMENT_DRIVE_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: CLAN_MEMBER_AND_ABOVE_ROLE_IDS, dynamicUnverifiedGate: true },
      [RANK_LIST_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: CLAN_MEMBER_AND_ABOVE_ROLE_IDS, dynamicUnverifiedGate: true },
    },
  },
  [STAFF_AREA_CATEGORY_ID]: {
    label: "Staff Area",
    default: { everyone: EVERYONE_DENY, allowRoleIds: VERIFIED_STAFF_AND_ABOVE_ROLE_IDS },
    channels: {
      [ORIENTATION_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: OWNER_AND_CO_OWNER_ROLE_IDS, dynamicOrientationGate: true },
      [STAFF_CHAT_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: VERIFIED_STAFF_AND_ABOVE_ROLE_IDS },
      [STAFF_ALERT_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: VERIFIED_STAFF_AND_ABOVE_ROLE_IDS },
      [LEADER_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: VERIFIED_LEADER_AND_ABOVE_ROLE_IDS },
      [OWNER_CHAT_CHANNEL_ID]: { everyone: EVERYONE_DENY, allowRoleIds: OWNER_AND_CO_OWNER_ROLE_IDS },
    },
  },
  [SOCIAL_HUB_CATEGORY_ID]: {
    label: "Social Hub",
    default: { everyone: EVERYONE_DENY, allowRoleIds: [SOCIAL_CHATTER_ROLE_ID] },
    channels: {},
  },
  [SERVER_LOGS_CATEGORY_ID]: {
    label: "Server Logs",
    default: { everyone: EVERYONE_DENY, allowRoleIds: [], allowUserIds: [SERVER_LOGS_OWNER_USER_ID] },
    channels: {},
  },
  // Standalone channel, not a real category -- see the comment on
  // CLAN_ANNOUNCEMENTS_CHANNEL_ID above for why this still works cleanly.
  // Visible to every clan member tier (same roster as Clan Chat/Recruitment
  // Drive/Rank List) PLUS Clan Friends, so announcements always reach
  // everyone in the community, not just full members.
  [CLAN_ANNOUNCEMENTS_CHANNEL_ID]: {
    label: "Announcements",
    default: { everyone: EVERYONE_DENY, allowRoleIds: [...CLAN_MEMBER_AND_ABOVE_ROLE_IDS, CLAN_FRIEND_ROLE_ID] },
    channels: {},
  },
};

// Enabled at real startup; unit tests can continue exercising the existing
// pure permission helpers without requiring a live Discord audit log.
let manualPermissionGuard = null;
async function canAutomateChannelPermissions(channel) {
  return !manualPermissionGuard || await manualPermissionGuard.canManage(channel);
}

/** Builds the role/user overwrite rows for one static rule. */
function buildStaticOverwriteRows(guild, rule) {
  const rows = [];
  const everyoneId = guild.roles.everyone.id;
  const botId = guild.members.me?.id || client.user?.id;

  rows.push({
    id: everyoneId,
    type: OverwriteType.Role,
    ...(rule.everyone === EVERYONE_OPEN
      ? { allow: [PermissionFlagsBits.ViewChannel] }
      : { deny: [PermissionFlagsBits.ViewChannel] }),
  });

  if (botId) rows.push({ id: botId, type: OverwriteType.Member, allow: [PermissionFlagsBits.ViewChannel] });

  for (const roleId of rule.allowRoleIds || []) {
    if (roleId) rows.push({ id: roleId, type: OverwriteType.Role, allow: [PermissionFlagsBits.ViewChannel] });
  }
  for (const userId of rule.allowUserIds || []) {
    if (userId) rows.push({ id: userId, type: OverwriteType.Member, allow: [PermissionFlagsBits.ViewChannel] });
  }
  return rows;
}

/**
 * Applies a static rule to one channel, replacing its role/bot overwrites
 * wholesale (so drift always gets corrected) while leaving any OTHER
 * per-member overwrite already on the channel untouched — those belong to the
 * dynamic verification gates managed elsewhere and must survive this reset.
 */
async function applyStaticRuleToChannel(channel, rule) {
  if (!await canAutomateChannelPermissions(channel)) return;
  const staticRows = buildStaticOverwriteRows(channel.guild, rule);
  const staticIds = new Set(staticRows.map((r) => r.id));

  const preserved = channel.permissionOverwrites.cache
    .filter((ow) => ow.type === OverwriteType.Member && !staticIds.has(ow.id) && !isExcludedChannelOverwriteUser(ow.id))
    .map((ow) => ({ id: ow.id, type: OverwriteType.Member, allow: ow.allow.bitfield, deny: ow.deny.bitfield }));

  await channel.permissionOverwrites.set([...staticRows, ...preserved], "Automatic server privacy sync");
}

/**
 * Applies one category's rules. Two passes, deliberately not relying on
 * category-child discovery alone:
 *
 *   1. Every channel explicitly named in `rule.channels` is fetched and
 *      corrected DIRECTLY by its own ID first. A channel can be listed here
 *      without actually turning up in `category.children.cache` — Discord's
 *      own permission-sync state for a channel, or it simply living under a
 *      different parent than assumed, both mean it would otherwise never get
 *      touched and would keep whatever permissions it already had forever.
 *      That silent gap is exactly what let a handful of named channels keep
 *      their old, wrong permissions even after this system went live.
 *   2. The category itself plus any of its current children that AREN'T
 *      already covered by step 1 gets the category's `default` rule — this
 *      is what automatically locks down a brand new channel someone adds.
 */
async function applyServerPrivacyCategory(guild, categoryId, rule) {
  const handled = new Set();

  for (const [channelId, channelRule] of Object.entries(rule.channels)) {
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel) {
      console.warn(`[ServerPrivacy] Channel ${channelId} (${rule.label}) not found — skipping.`);
      continue;
    }
    handled.add(channel.id);
    try {
      await applyStaticRuleToChannel(channel, channelRule);
    } catch (err) {
      console.error(`[ServerPrivacy] Could not update #${channel.name || channel.id}: ${err.message}`);
    }
  }

  const category = await guild.channels.fetch(categoryId).catch(() => null);
  if (!category) {
    console.warn(`[ServerPrivacy] Category ${categoryId} (${rule.label}) not found — skipping.`);
    return;
  }
  const children = category.children?.cache ? [...category.children.cache.values()] : [];
  const targets = [category, ...children];
  for (const channel of targets) {
    if (handled.has(channel.id)) continue;
    try {
      await applyStaticRuleToChannel(channel, rule.default);
    } catch (err) {
      console.error(`[ServerPrivacy] Could not update #${channel.name || channel.id}: ${err.message}`);
    }
  }
}

async function applyServerPrivacyConfig(guild) {
  for (const [categoryId, rule] of Object.entries(SERVER_PRIVACY_CATEGORIES)) {
    await applyServerPrivacyCategory(guild, categoryId, rule);
  }
}

// Channels where specific roles are granted Discord's Send Polls
// permission (creating native polls), keyed by channel ID. Kept separate
// from SERVER_PRIVACY_CATEGORIES on purpose: those rules decide who can
// SEE a channel (ViewChannel), while this only ever adds the SendPolls
// bit — visibility is never affected either way.
const SEND_POLLS_GRANTS = {
  // The OSRS discussion / announcements channel: staff and above can
  // create polls there.
  [WEEKLY_RECAP_CHANNEL_ID]: STAFF_AND_ABOVE_ROLE_IDS,
  // The dedicated Announcements channel: same deal.
  [CLAN_ANNOUNCEMENTS_CHANNEL_ID]: STAFF_AND_ABOVE_ROLE_IDS,
};

/**
 * Ensures the configured roles hold the Send Polls permission on the
 * configured channels. Deliberately additive: each role's existing
 * overwrite is edited to allow SendPolls (edit() merges, preserving every
 * other bit, including ViewChannel), so channel visibility is untouched.
 * Runs AFTER applyServerPrivacyConfig in the same sync cycle, because
 * that sync's wholesale set() would otherwise wipe these grants within a
 * minute on any managed channel — which is exactly why a manual
 * channel-settings grant never seemed to stick. Skips the API call when
 * the grant is already in place.
 */
async function ensureSendPollsGrants(guild) {
  for (const [channelId, roleIds] of Object.entries(SEND_POLLS_GRANTS)) {
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel) {
      console.warn(`[ServerPrivacy] Send Polls grant channel ${channelId} not found — skipping.`);
      continue;
    }
    if (!await canAutomateChannelPermissions(channel)) continue;
    for (const roleId of roleIds) {
      if (!roleId) continue;
      const current = channel.permissionOverwrites.cache.get(roleId);
      if (current && current.allow.has(PermissionFlagsBits.SendPolls) && !current.deny.has(PermissionFlagsBits.SendPolls)) continue;
      await channel.permissionOverwrites
        .edit(roleId, { SendPolls: true }, { reason: "Staff and above can create polls in the announcements channel" })
        .catch((e) => console.error(`[ServerPrivacy] Could not grant Send Polls to ${roleId} on #${channel.name || channel.id}: ${e.message}`));
    }
  }
}

// ---- Dynamic per-member overrides ----

function isPendingNicknameVerification(member) {
  return memberHasRole(member, CLAN_MEMBER_ROLE_ID) && memberHasRole(member, UNVERIFIED_ROLE_ID);
}

function isPendingOrientation(member) {
  const pendingLeader = memberHasRole(member, LEADER_ROLE_ID) && !memberHasRole(member, VERIFIED_LEADER_ROLE_ID);
  const pendingStaff =
    (memberHasRole(member, STAFF_ROLE_ID) || memberHasRole(member, JR_STAFF_ROLE_ID)) &&
    !memberHasRole(member, VERIFIED_STAFF_ROLE_ID);
  return pendingLeader || pendingStaff;
}

/**
 * Whether a member should hold the OSRS role — the role that gives
 * visibility into the general OSRS category (NOT Clan Chat/Recruitment
 * Drive/Rank List, which stay Clan-Member-and-above only regardless):
 *   - a Clan Friend, as soon as they are one, or
 *   - a Clan Member who has finished nickname verification (no longer
 *     Unverified) — this mirrors what onConfirm2 already grants directly
 *     at the moment nickname verification completes; this check exists so
 *     the same outcome is also reachable via the role-change listener and
 *     the heartbeat reconciler, for members whose state drifts or who
 *     existed before this rule did.
 */
function isEligibleForOsrsRole(member) {
  if (memberHasRole(member, CLAN_FRIEND_ROLE_ID)) return true;
  if (memberHasRole(member, CLAN_MEMBER_ROLE_ID) && !memberHasRole(member, UNVERIFIED_ROLE_ID)) return true;
  return false;
}

/**
 * Additive only — never removes the OSRS role. The ask is "grant it once
 * eligible", not "revoke it the moment some other role changes", so a Clan
 * Friend who later becomes a (still-eligible) Clan Member, or any other
 * edge case, is never stripped of access it already had.
 */
async function syncOsrsRoleForMember(member) {
  if (!isEligibleForOsrsRole(member)) return;
  if (memberHasRole(member, OSRS_ROLE_ID)) return;
  await member.roles
    .add(OSRS_ROLE_ID, "OSRS role — eligible via Clan Friend or verified Clan Member")
    .catch((e) => console.error(`[ServerPrivacy] Could not grant OSRS role to ${member.id}: ${e.message}`));
}

/**
 * Grants/revokes ONE member's personal View Channel ALLOW override. For
 * gates where the baseline (no override at all) is already hidden, and the
 * override's only job is to temporarily REVEAL the channel — e.g. the
 * orientation channel, which has no static allow for the base Staff/Jr.
 * Staff/Leader roles at all. Skips the API call if it's already correct.
 */
async function setMemberChannelAllow(channel, memberId, allowed, reason) {
  // Explicit owner cleanup takes precedence even on manually managed channels.
  if (isExcludedChannelOverwriteUser(memberId)) {
    await removeExcludedChannelOverwrite(channel).catch(error =>
      console.error(`[OverwriteCleanup] Failed user=${memberId} channel=${channel.id}: ${error.message}`));
    return;
  }
  // Some cached channels (e.g. certain voice/category states) have no
  // permissionOverwrites object — there's nothing to override on them.
  if (!channel.permissionOverwrites) return;
  if (!await canAutomateChannelPermissions(channel)) return;
  const current = channel.permissionOverwrites.cache.get(memberId);
  if (allowed) {
    if (current && current.allow.has(PermissionFlagsBits.ViewChannel) && !current.deny.has(PermissionFlagsBits.ViewChannel)) return;
    await channel.permissionOverwrites
      .edit(memberId, { ViewChannel: true }, { reason })
      .catch((e) => console.error(`[ServerPrivacy] Could not grant ${memberId} access to #${channel.name || channel.id}: ${e.message}`));
  } else {
    if (!current) return;
    await channel.permissionOverwrites
      .delete(memberId, reason)
      .catch((e) => console.error(`[ServerPrivacy] Could not clear ${memberId}'s override on #${channel.name || channel.id}: ${e.message}`));
  }
}

/**
 * Grants/revokes ONE member's personal View Channel DENY override. For gates
 * where the baseline role-level result would otherwise ALLOW them — e.g.
 * Clan Chat, which statically allows the Clan Member role itself — so the
 * override's job is to explicitly BLOCK this one member despite that
 * role-level allow. This must be an explicit deny, not just the absence of
 * an override: a member with no override at all simply inherits their
 * role's allow, which is exactly the case for someone who just got the
 * Clan Member role but hasn't set their nickname yet. Skips the API call if
 * it's already correct.
 */
async function setMemberChannelBlock(channel, memberId, blocked, reason) {
  // Explicit owner cleanup takes precedence even on manually managed channels.
  if (isExcludedChannelOverwriteUser(memberId)) {
    await removeExcludedChannelOverwrite(channel).catch(error =>
      console.error(`[OverwriteCleanup] Failed user=${memberId} channel=${channel.id}: ${error.message}`));
    return;
  }
  // Some cached channels (e.g. certain voice/category states) have no
  // permissionOverwrites object — there's nothing to override on them.
  if (!channel.permissionOverwrites) return;
  if (!await canAutomateChannelPermissions(channel)) return;
  const current = channel.permissionOverwrites.cache.get(memberId);
  if (blocked) {
    if (current && current.deny.has(PermissionFlagsBits.ViewChannel) && !current.allow.has(PermissionFlagsBits.ViewChannel)) return;
    await channel.permissionOverwrites
      .edit(memberId, { ViewChannel: false }, { reason })
      .catch((e) => console.error(`[ServerPrivacy] Could not block ${memberId} from #${channel.name || channel.id}: ${e.message}`));
  } else {
    if (!current) return;
    await channel.permissionOverwrites
      .delete(memberId, reason)
      .catch((e) => console.error(`[ServerPrivacy] Could not clear ${memberId}'s override on #${channel.name || channel.id}: ${e.message}`));
  }
}

async function syncClanChatAccessForMember(member) {
  const rule = SERVER_PRIVACY_CATEGORIES[OSRS_VOICE_CATEGORY_ID];
  const shouldBlock = isPendingNicknameVerification(member);
  const reason = "Clan Chat unlocks once the nickname step is complete";
  const seen = new Set();
  const targets = [];

  const category = await member.guild.channels.fetch(OSRS_VOICE_CATEGORY_ID).catch(() => null);
  if (category) {
    targets.push(category);
    seen.add(category.id);
    const children = category.children?.cache ? [...category.children.cache.values()] : [];
    for (const child of children) {
      targets.push(child);
      seen.add(child.id);
    }
  }

  // Same reasoning as applyServerPrivacyCategory: a channel explicitly marked
  // for this gate must get it even if it doesn't actually turn up as a live
  // child of the category.
  for (const [channelId, channelRule] of Object.entries(rule.channels)) {
    if (seen.has(channelId) || !channelRule.dynamicUnverifiedGate) continue;
    const channel = await getAnyChannelById(channelId, "ServerPrivacy");
    if (channel) targets.push(channel);
  }

  for (const channel of targets) {
    await setMemberChannelBlock(channel, member.id, shouldBlock, reason);
  }
}

async function syncOrientationAccessForMember(member) {
  const channel = await getAnyChannelById(ORIENTATION_CHANNEL_ID, "ServerPrivacy");
  if (!channel) return;
  if (isPendingNicknameVerification(member)) {
    await setMemberChannelBlock(channel, member.id, true, "Pending nickname setup takes precedence over orientation");
    return;
  }
  await setMemberChannelAllow(channel, member.id, isPendingOrientation(member), "Orientation channel stays visible until the role is accepted");
}

// The only two channels a member who has picked the Clan Member role but
// hasn't set their nickname yet (isPendingNicknameVerification) may see:
// the onboarding nickname channel and the Contact Us / ticket channel.
// Everything else gets an explicit per-member View Channel DENY — this is
// the only way to hide channels that the Clan Member role itself would
// otherwise make visible. The two allowed channels get an explicit ALLOW
// so they stay visible even if a parent category is denied. When the
// member finishes nickname verification, every override is removed and
// they inherit the normal role-based visibility again.
const PENDING_ONBOARDING_VISIBLE_CHANNEL_IDS = new Set([ONBOARDING_CHANNEL_ID, TICKET_CONTACT_CHANNEL_ID]);

async function syncPendingOnboardingAccessForMember(member) {
  const isPending = isPendingNicknameVerification(member);
  const reason = "Pending nickname setup — only the nickname and Contact Us channels are visible";
  const channels = member.guild?.channels?.cache;
  if (!channels) return;
  for (const channel of channels.values()) {
    // Orientation owns its temporary member allow. Generic cleanup must not
    // delete that allow immediately after the orientation reconciler adds it.
    // Pending nickname verification still takes precedence over staff setup.
    if (channel.id === ORIENTATION_CHANNEL_ID && !isPending) {
      await setMemberChannelAllow(channel, member.id, isPendingOrientation(member), "Orientation channel stays visible until the role is accepted");
    } else if (PENDING_ONBOARDING_VISIBLE_CHANNEL_IDS.has(channel.id)) {
      await setMemberChannelAllow(channel, member.id, isPending, reason);
    } else {
      await setMemberChannelBlock(channel, member.id, isPending, reason);
    }
  }
}

/** Corrects every current member's dynamic overrides — the drift-safety-net half of the heartbeat sync. */
async function reconcileAllMembersChannelAccess(guild) {
  let members;
  try {
    members = await guild.members.fetch();
  } catch (err) {
    console.error("[ServerPrivacy] Could not fetch guild members for reconciliation:", err.message);
    return;
  }
  for (const member of members.values()) {
    if (member.user?.bot) continue;
    try {
      await syncClanChatAccessForMember(member);
      await syncOrientationAccessForMember(member);
      await syncPendingOnboardingAccessForMember(member);
      await syncOsrsRoleForMember(member);
    } catch (err) {
      console.error(`[ServerPrivacy] Could not reconcile ${member.id}: ${err.message}`);
    }
  }
}

const SERVER_PRIVACY_SYNC_HEARTBEAT_MS = 60 * 1000;
let serverPrivacySyncInFlight = false;
let lastServerPrivacySyncFinishedAt = 0;
let serverPrivacySyncTimer = null;

// Same pure/testable "is it time to run another sync" shape as isRankSyncDue.
function isServerPrivacySyncDue(now = Date.now(), lastSyncAt = lastServerPrivacySyncFinishedAt, inFlight = serverPrivacySyncInFlight) {
  if (inFlight) return false;
  if (!lastSyncAt) return true;
  return now - lastSyncAt >= config.serverPrivacySyncIntervalMs;
}

async function runServerPrivacySync() {
  if (serverPrivacySyncInFlight) return;
  serverPrivacySyncInFlight = true;
  try {
    for (const guild of client.guilds.cache.values()) {
      await cleanupExcludedChannelOverwrites(guild);
      await applyServerPrivacyConfig(guild);
      // After the static sync (whose wholesale set() would wipe them), so
      // the Send Polls grants are re-applied in the same cycle.
      await ensureSendPollsGrants(guild);
      await reconcileAllMembersChannelAccess(guild);
    }
  } catch (err) {
    console.error("[ServerPrivacy] Sync failed:", err.message);
  } finally {
    lastServerPrivacySyncFinishedAt = Date.now();
    serverPrivacySyncInFlight = false;
  }
}

function startServerPrivacyLoop() {
  if (serverPrivacySyncTimer) clearInterval(serverPrivacySyncTimer);
  if (config.serverPrivacySyncIntervalMs > 0) {
    console.log(
      `[ServerPrivacy] Heartbeat sync loop started — channel permissions recheck automatically at least every ${config.serverPrivacySyncIntervalMs / 60000} minutes.`
    );
    serverPrivacySyncTimer = setInterval(() => {
      if (!isServerPrivacySyncDue()) return;
      runServerPrivacySync().catch((e) => console.error("[ServerPrivacy] Scheduled sync error:", e.message));
    }, SERVER_PRIVACY_SYNC_HEARTBEAT_MS);
    if (typeof serverPrivacySyncTimer.unref === "function") serverPrivacySyncTimer.unref();
  }
}

// Runs once Discord says the member finished its onboarding.
const completionInFlight = new Set();
async function processOnboardingCompletion(guild, userId) {
  if (completionInFlight.has(userId)) return;
  completionInFlight.add(userId);
  try {
    if (config.settleMs > 0) await sleep(config.settleMs);
    const member = await guild.members.fetch({ user: userId, force: true });

    if (!completedOnboarding(member)) return;                 // not actually completed
    if (!member.roles.cache.has(UNVERIFIED_ROLE_ID)) return;  // already handled

    if (member.roles.cache.has(CLAN_MEMBER_ROLE_ID)) {
      if (await hasPingFor(userId)) return;                   // already pinged
      await sendOnboardingPing(userId);
      console.log(`[Onboarding] ${userId} finished Discord onboarding WITH clan role -> pinged.`);
    } else {
      await member.roles.remove(UNVERIFIED_ROLE_ID, "Finished Discord onboarding without Clan Member role");
      console.log(`[Onboarding] ${userId} finished Discord onboarding WITHOUT clan role -> Unverified removed, no ping.`);
    }

    // A Clan Friend who just finished onboarding gets the OSRS role right
    // away — that's what unlocks the general OSRS category for them (Clan
    // Chat/Recruitment Drive/Rank List stay off-limits regardless).
    await syncOsrsRoleForMember(member);

    // Lock Clan Chat for a fresh Unverified Clan Member right away rather than
    // waiting for the next heartbeat — they shouldn't see it for even a moment.
    await syncClanChatAccessForMember(member).catch((e) =>
      console.error(`[ServerPrivacy] Could not sync Clan Chat access for ${userId}: ${e.message}`)
    );

    // Same urgency for the pending-onboarding gate: a fresh Clan Member who
    // hasn't set their nickname yet should only see the nickname channel and
    // Contact Us, not the rest of the server.
    await syncPendingOnboardingAccessForMember(member).catch((e) =>
      console.error(`[ServerPrivacy] Could not sync pending-onboarding access for ${userId}: ${e.message}`)
    );
  } finally {
    completionInFlight.delete(userId);
  }
}

async function handleMemberUpdate(oldMember, newMember) {
  if (newMember.user?.bot) return;

  if (completedOnboarding(newMember) && newMember.roles.cache.has(UNVERIFIED_ROLE_ID)) {
    await processOnboardingCompletion(newMember.guild, newMember.id);
  }

  // Keep the dynamic per-member channel overrides in sync with any role
  // change — covers a staff member manually editing roles in Discord, not
  // just the bot's own flows above.
  const relevantChanged = (roleIds) => roleIds.some((id) => oldMember.roles.cache.has(id) !== newMember.roles.cache.has(id));
  try {
    if (relevantChanged([CLAN_MEMBER_ROLE_ID, UNVERIFIED_ROLE_ID])) {
      await syncClanChatAccessForMember(newMember);
      await syncPendingOnboardingAccessForMember(newMember);
    }
    if (relevantChanged([STAFF_ROLE_ID, JR_STAFF_ROLE_ID, LEADER_ROLE_ID, VERIFIED_STAFF_ROLE_ID, VERIFIED_LEADER_ROLE_ID])) {
      await syncOrientationAccessForMember(newMember);
    }
    if (relevantChanged([CLAN_FRIEND_ROLE_ID, CLAN_MEMBER_ROLE_ID, UNVERIFIED_ROLE_ID])) {
      await syncOsrsRoleForMember(newMember);
    }
  } catch (err) {
    console.error(`[ServerPrivacy] reconcile on role change failed for ${newMember.id}:`, err.message);
  }
}

async function handleMemberRemove(member) {
  // Left before finishing — clear their ping so the channel stays clean.
  if (member.user?.bot) return;
  await deletePingsFor(member.id).catch((e) => console.warn("[Leave] ping cleanup failed:", e.message));
}

// ================= INTERACTIONS =================
function confirmRow(confirmId, yesLabel, noLabel, name, cancelId = ID.CANCEL) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${confirmId}:${encodeName(name)}`)
      .setLabel(yesLabel)
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(cancelId)
      .setLabel(noLabel)
      .setStyle(ButtonStyle.Danger)
  );
}

// Works for both a cached GuildMember and the raw interaction member (roles = array of IDs).
function memberHasRole(member, roleId) {
  if (!member) return false;
  const roles = member.roles;
  if (Array.isArray(roles)) return roles.includes(roleId);
  return !!roles?.cache?.has(roleId);
}

function notAllowedEmbed() {
  return new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("This button isn't available to you")
    .setDescription(
      "Setting a server nickname here is only for members with the **Clan Member** role.\n\n" +
      "If you should have that role, please ask a staff member for help."
    );
}

async function onStartButton(interaction) {
  if (!memberHasRole(interaction.member, CLAN_MEMBER_ROLE_ID)) {
    return interaction.reply({ embeds: [notAllowedEmbed()], flags: MessageFlags.Ephemeral });
  }

  const modal = new ModalBuilder().setCustomId(ID.MODAL).setTitle("Update Server Nickname");
  const input = new TextInputBuilder()
    .setCustomId(ID.INPUT)
    .setLabel("Your exact in-game username")
    .setStyle(TextInputStyle.Short)
    .setMinLength(1)
    .setMaxLength(RSN_MAX_LENGTH)
    .setRequired(true)
    .setPlaceholder("Type it exactly as it appears in game");
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  await interaction.showModal(modal);
}

/** Rename the existing clan row, preserving every XP and tenure field. */
async function moveClanXpOnRename(userId, newRsn, previousNickname) {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Rank database is unavailable");
  if (!userId || !newRsn) throw new Error("Missing rename identity");
  const key = (name) => String(name || "").trim().toLowerCase();
  const { data: rows, error } = await supabase.from("clan_members").select("*");
  if (error) throw error;
  if (!Array.isArray(rows)) throw new Error("Could not read clan members");
  const linked = rows.filter((r) => String(r.user_id || "") === String(userId));
  if (linked.length > 1) throw new Error("Multiple clan rows are linked to this member; staff review required");
  const previous = rows.filter((r) => !r.user_id && key(r.rsn) === key(previousNickname) && key(previousNickname));
  if (!linked.length && previous.length > 1) throw new Error("Ambiguous previous name; staff review required");
  const mine = linked[0] || previous[0];
  if (!mine) return; // New onboarding: no existing XP to preserve.
  const clash = rows.find((r) => r.id !== mine.id && key(r.rsn) === key(newRsn));
  // Never merge two rows through separate HTTP writes: a failure or retry
  // could lose or duplicate XP. Existing duplicates need an atomic repair.
  if (clash) throw new Error("The new name already has a clan row; staff review required");
  if (mine.rsn === newRsn && String(mine.user_id || "") === String(userId)) return;
  const { error: updateError } = await supabase.from("clan_members")
    .update({ rsn: newRsn, user_id: String(userId), updated_at: new Date().toISOString() })
    .eq("id", mine.id);
  if (updateError) throw updateError;
  console.log(`[Nickname] Renamed clan row ${mine.rsn} -> ${newRsn} (${userId})`);
}

async function onModalSubmit(interaction) {
  const result = validateRsn(interaction.fields.getTextInputValue(ID.INPUT));
  if (!result.ok) {
    const embed = new EmbedBuilder()
      .setColor(COLOR.bad)
      .setTitle("That username isn't valid")
      .setDescription(`${result.error}\n\nClick **Update Server Nickname** to try again.`);
    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle("Confirmation 1 of 2")
    .setDescription(
      `You entered:\n# \`${result.name}\`\n\n` +
      "Is this your **exact** in-game username — spelled correctly, with no extra characters or spaces?"
    );
  return interaction.reply({
    embeds: [embed],
    components: [confirmRow(ID.CONFIRM1, "Yes, it's exact", "No, start over", result.name)],
    flags: MessageFlags.Ephemeral,
  });
}

async function onConfirm1(interaction, encoded) {
  const result = validateRsn(decodeName(encoded));
  if (!result.ok) {
    return interaction.update({
      embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Something went wrong").setDescription("Please click **Update Server Nickname** and try again.")],
      components: [],
    });
  }

  const embed = new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("Confirmation 2 of 2 — Final check")
    .setDescription(
      `Your server nickname will be changed to:\n# \`${result.name}\`\n\n` +
      "Are you **absolutely sure** this matches your in-game username exactly? " +
      "No misspellings, no added or missing characters."
    );
  return interaction.update({
    embeds: [embed],
    components: [confirmRow(ID.CONFIRM2, "Yes, I'm absolutely sure", "No, go back", result.name)],
  });
}

async function onConfirm2(interaction, encoded) {
  const result = validateRsn(decodeName(encoded));
  if (!result.ok) {
    return interaction.update({
      embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Something went wrong").setDescription("Please click **Update Server Nickname** and try again.")],
      components: [],
    });
  }

  await interaction.deferUpdate();

  let member;
  let previousNickname = null;
  try {
    member = await interaction.guild.members.fetch(interaction.user.id);
    // Re-check at the final step so the gate can't be skipped via an old confirmation message.
    if (!memberHasRole(member, CLAN_MEMBER_ROLE_ID)) {
      return interaction.editReply({ embeds: [notAllowedEmbed()], components: [] });
    }
    previousNickname = member.nickname;
    await member.setNickname(result.name, "Onboarding — member set their in-game username");
  } catch (err) {
    console.error(`[Nickname] Failed for ${interaction.user.id}: ${err.message}`);
    return interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("I couldn't change your nickname")
          .setDescription(
            "Discord wouldn't let me change it (this usually means your role is above mine, or you own the server).\n\n" +
            "Please ask a staff member to set your nickname to your in-game username."
          ),
      ],
      components: [],
    });
  }

  // Nickname is set — carry their clan XP over to the new name so a
  // rename doesn't orphan it on the old row.
  let xpSyncFailed = false;
  try {
    await moveClanXpOnRename(interaction.user.id, result.name, previousNickname);
  } catch (e) {
    xpSyncFailed = true;
    console.error(`[Nickname] XP move failed for ${interaction.user.id}: ${e.message}`);
  }

  // Nickname is changed — give the OSRS role first, then remove Unverified
  // (this order means a failure never leaves the member with neither role).
  try {
    await member.roles.add(OSRS_ROLE_ID, "Onboarding — nickname set via bot");
    await member.roles.remove(UNVERIFIED_ROLE_ID, "Onboarding — nickname set via bot");
    // Unlock Clan Chat immediately — don't make them wait for the next heartbeat.
    await syncClanChatAccessForMember(member).catch((e) =>
      console.error(`[ServerPrivacy] Could not unlock Clan Chat for ${interaction.user.id}: ${e.message}`)
    );
    // Nickname is set, so the pending-onboarding gate no longer applies —
    // clear it immediately so the rest of the server becomes visible.
    await syncPendingOnboardingAccessForMember(member).catch((e) =>
      console.error(`[ServerPrivacy] Could not unlock server access for ${interaction.user.id}: ${e.message}`)
    );
  } catch (err) {
    console.error(`[Roles] Role update failed for ${interaction.user.id}: ${err.message}`);
    return interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.warn)
          .setTitle("Nickname updated — role needs a staff member")
          .setDescription(
            `Your server nickname is now **${result.name}**, but I couldn't update your roles.\n\n` +
            "Please ask a staff member for help." +
            (xpSyncFailed ? "\n\nYour Rank XP also needs staff review to link it to the new name." : "")
          ),
      ],
      components: [],
    });
  }

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.ok)
        .setTitle("Nickname updated")
        .setDescription(`Your server nickname is now **${result.name}**.` +
          (xpSyncFailed ? "\n\nYour Rank XP could not be linked to the new name. Please contact staff before uploading a new roster. Your existing XP has not been intentionally removed." : "")),
    ],
    components: [],
  });

  // Clear the @ping so only the permanent embed remains.
  await deletePingsFor(interaction.user.id).catch((e) => console.warn("[Nickname] ping cleanup failed:", e.message));
}

// ---- Orientation acknowledgement buttons ----
// These handlers only ever ADD the verified role. There is intentionally no roles.remove() here.
const ORIENTATION_BUTTONS = {
  [ID.ORIENT_LEADER]: {
    label: "Leader",
    requiredRoleIds: [LEADER_ROLE_ID],
    grantRoleId: VERIFIED_LEADER_ROLE_ID,
  },
  [ID.ORIENT_STAFF]: {
    label: "Staff / Jr. Staff",
    requiredRoleIds: [STAFF_ROLE_ID, JR_STAFF_ROLE_ID],
    grantRoleId: VERIFIED_STAFF_ROLE_ID,
  },
};

const hasAnyRole = (member, roleIds) => roleIds.some((id) => memberHasRole(member, id));

function orientationDeniedEmbed(cfg, member) {
  const other = cfg === ORIENTATION_BUTTONS[ID.ORIENT_LEADER]
    ? { cfg: ORIENTATION_BUTTONS[ID.ORIENT_STAFF], button: "I Accept Staff/Jr. Staff Role" }
    : { cfg: ORIENTATION_BUTTONS[ID.ORIENT_LEADER], button: "I Accept Leader Role" };
  return new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("This button isn't available to you")
    .setDescription(
      `This one is for members with the **${cfg.label}** role.\n\n` +
      (hasAnyRole(member, other.cfg.requiredRoleIds)
        ? `Please click **${other.button}** instead. Your roles have not been changed.`
        : "If you think that's a mistake, please reach out to a Leader or Owner.")
    );
}

async function onOrientationAccept(interaction) {
  const cfg = ORIENTATION_BUTTONS[interaction.customId];
  if (!cfg) return;

  console.log(`[Orientation] Click user=${interaction.user.id} button=${interaction.customId}`);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Fetch current roles over REST; a cached member or click payload can be stale after promotion.
  let member;
  try {
    member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
  } catch (err) {
    console.error(`[Orientation] Could not fetch ${interaction.user.id}: ${err.message}`);
    return interaction.editReply({
      embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Something went wrong").setDescription("Please try the button again in a moment.")],
    });
  }

  if (!hasAnyRole(member, cfg.requiredRoleIds)) {
    console.log(`[Orientation] Denied user=${interaction.user.id} button=${interaction.customId}; no role/access changes`);
    return interaction.editReply({ embeds: [orientationDeniedEmbed(cfg, member)] });
  }

  if (memberHasRole(member, cfg.grantRoleId)) {
    return interaction.editReply({
      embeds: [new EmbedBuilder().setColor(COLOR.ok).setTitle("Already accepted").setDescription(`You've already accepted the **${cfg.label}** role. Nothing more to do.`)],
    });
  }

  try {
    await member.roles.add(cfg.grantRoleId, `Orientation — accepted ${cfg.label} role`);
    member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    if (!memberHasRole(member, cfg.grantRoleId)) {
      throw new Error("Verified role missing after assignment; orientation access not intentionally removed");
    }
  } catch (err) {
    console.error(`[Orientation] Could not give role ${cfg.grantRoleId} to ${interaction.user.id}: ${err.message}`);
    return interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("I couldn't assign your role")
          .setDescription("Discord wouldn't let me add it. Please ask a Leader or Owner to help."),
      ],
    });
  }

  console.log(`[Orientation] ${interaction.user.id} accepted ${cfg.label} role.`);
  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.ok)
        .setTitle("Role accepted")
        .setDescription(`Thanks for confirming. You've accepted the **${cfg.label}** role, and your verified role has been added.`),
    ],
  });
  await syncOrientationAccessForMember(member).catch((e) =>
    console.error(`[ServerPrivacy] Could not sync orientation access for ${interaction.user.id}: ${e.message}`)
  );
}

async function onCancel(interaction) {
  return interaction.update({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.warn)
        .setTitle("Cancelled")
        .setDescription("No changes were made. Click **Update Server Nickname** whenever you're ready to try again."),
    ],
    components: [],
  });
}

// ---- Ranking System Alert & List Button Handlers ----
async function findMemberByRsn(supabase, rsn) {
  if (!supabase || !rsn) return null;
  const { data } = await supabase
    .from("clan_members")
    .select("*")
    .ilike("rsn", rsn)
    .maybeSingle();
  return data || null;
}

async function onRankListRefresh(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await syncClanRanks();
  return interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.ok)
        .setTitle("Rank List Synced")
        .setDescription("The clan growth chart, rank list, and tenure milestones have been synced with Supabase."),
    ],
  });
}

async function onGrowthRangeButton(interaction, rangeKey) {
  config.growthChartRange = rangeKey;
  await interaction.deferUpdate();
  const supabase = getSupabase();
  let members = [];
  let snapshots = [];
  if (supabase) {
    const { data } = await supabase
      .from("clan_members")
      .select("*")
      .order("xp", { ascending: false });
    members = data || [];
    snapshots = await syncGrowthHistoryToSupabase(supabase, members);
  }
  // Without this, switching the chart range would silently wipe every "no
  // matching Discord member" asterisk from the list until the next sync.
  const discordNicknames = await getDiscordDisplayNameSet();
  const payload = buildRankListPayload(members, new Date(), {
    range: rangeKey,
    growthSnapshots: snapshots,
    discordNicknames,
  });
  await interaction.editReply(payload).catch((e) => console.warn("[GrowthChart] Could not update range view:", e.message));
}

async function onRankListPageButton(interaction, direction) {
  config.rankListPage = (config.rankListPage || 0) + direction; // buildRankListPayload clamps this to a valid page
  await interaction.deferUpdate();
  const supabase = getSupabase();
  let members = [];
  let snapshots = [];
  if (supabase) {
    const { data } = await supabase
      .from("clan_members")
      .select("*")
      .order("xp", { ascending: false });
    members = data || [];
    snapshots = await syncGrowthHistoryToSupabase(supabase, members);
  }
  // Same reasoning as onGrowthRangeButton — recompute Discord nicknames so
  // flipping pages never wipes the "no matching Discord member" asterisks.
  const discordNicknames = await getDiscordDisplayNameSet();
  const payload = buildRankListPayload(members, new Date(), {
    range: config.growthChartRange,
    growthSnapshots: snapshots,
    discordNicknames,
  });
  await interaction.editReply(payload).catch((e) => console.warn("[RankList] Could not update page view:", e.message));
}

// ---- Wise Old Man Sync via Rank List Button ----
// The roster is refreshed automatically on every rank sync (see
// syncWomRoster). This button lets a Leader force an immediate sync right
// after syncing the WOM group with the RuneLite plugin, instead of waiting
// for the next 30-minute heartbeat.
function canSyncWomRoster(member) {
  return hasAnyRole(member, STAFF_MANAGE_ROLE_IDS);
}

function womSyncDeniedEmbed() {
  return new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("This button isn't available to you")
    .setDescription(
      "Forcing a Wise Old Man roster sync is restricted to **Leaders**, **Co-Owners**, and the **Owner**.\n\n" +
        "If you think that's a mistake, please reach out to an Owner."
    );
}

function buildWomSyncResultEmbed(result) {
  const womUrl = `https://wiseoldman.net/groups/${WOM_GROUP_ID}`;
  if (!result?.ok) {
    const extra = result?.massDepartureAborted
      ? `\n\nIf this really is a mass exit, set \`WOM_ALLOW_MASS_DEPARTURES=true\` for one sync (or remove the ` +
        `members from the WOM group and let the next scheduled sync run with that flag on), then set it back.`
      : "";
    return new EmbedBuilder()
      .setColor(COLOR.bad)
      .setTitle(result?.massDepartureAborted ? "Wise Old Man Sync Blocked" : "Wise Old Man Sync Failed")
      .setDescription(
        `${result?.error || "Unknown error."}\n\n` +
          `The previous roster was kept — nobody was marked as having left. ` +
          `Check the [Wise Old Man group](${womUrl}) and try again in a few minutes.${extra}`
      );
  }

  const preview = (names) => (names || []).slice(0, 10).join(", ").slice(0, 1000) || "None";
  const embed = new EmbedBuilder()
    .setColor(COLOR.ok)
    .setTitle(result.departuresDeferred ? "Wise Old Man Sync — Review Needed" : "Wise Old Man Roster Synced")
    .setDescription(
      result.departuresDeferred
        ? "Exact-name matches were updated. Ambiguous or unmatched names were deferred, and no missing members were marked left. No XP records were merged."
        : `Synced from [Wise Old Man group ${WOM_GROUP_ID}](${womUrl}). The Rank List and Growth Chart have been refreshed.`
    )
    .addFields(
      { name: "Members on WOM", value: `\`${result.totalSynced}\``, inline: true },
      { name: "New Members Added", value: `${result.added.length} (${preview(result.added)})`, inline: true },
      { name: "Members Marked Left", value: `${result.markedLeft.length} (${preview(result.markedLeft)})`, inline: true }
    );

  if (result.departuresDeferred) {
    embed.addFields(
      { name: "Reactivated", value: preview(result.reactivated) },
      { name: "WOM names deferred", value: preview(result.deferredNames) },
      { name: "Existing records needing review", value: preview(result.reviewNames) }
    );
  }
  if (Array.isArray(result.renamed) && result.renamed.length > 0) {
    // In-game name changes recognized via Wise Old Man's stable playerId (or
    // the member's linked Honour Marks account) — their existing tenure/XP row
    // was updated in place, not treated as one member leaving and a different
    // one joining.
    embed.addFields({
      name: "Renamed (same member, tenure kept)",
      value: `${result.renamed.length} (${preview(result.renamed)})`,
      inline: false,
    });
  }
  if (Array.isArray(result.nicknameChanges) && result.nicknameChanges.length > 0) {
    embed.addFields({
      name: "Server nicknames updated",
      value: `${result.nicknameChanges.length} (${preview(result.nicknameChanges.map((c) => `${c.from} → ${c.to}`))})`,
      inline: false,
    });
  }
  if (Array.isArray(result.nicknameAnomalies) && result.nicknameAnomalies.length > 0) {
    // Usually alts or clan members who aren't in the Discord server — not an
    // error, and deliberately not a Staff Alert.
    embed.addFields({
      name: "Names with no Discord match (skipped)",
      value: `${result.nicknameAnomalies.length} — alts or members not in the server.`,
      inline: false,
    });
  } else if (Number(result.nicknamePending) > 0) {
    embed.addFields({
      name: "Nickname changes queued",
      value: `${result.nicknamePending} more will be applied on later passes (Discord limits nickname edits).`,
      inline: false,
    });
  }

  return embed;
}

async function onWomSyncButton(interaction) {
  if (!canSyncWomRoster(interaction.member)) {
    return interaction.reply({ embeds: [womSyncDeniedEmbed()], flags: MessageFlags.Ephemeral });
  }

  const supabase = getSupabase();
  if (!supabase) {
    return interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("Supabase Not Configured")
          .setDescription("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not set."),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  // Force a fresh WOM fetch for the result below; the rank-sync pass that
  // follows reuses it via the freshness cache instead of fetching twice.
  const result = await syncWomRoster(supabase, { force: true });
  if (result.ok) await syncClanRanks();
  return interaction.editReply({ embeds: [buildWomSyncResultEmbed(result)] });
}

// The pre-WOM /upload-roster slash command can outlive this deploy (Discord
// keeps registered commands until they're deleted). Remove it on startup.
async function removeLegacyUploadRosterCommand() {
  if (!client.application) return;
  for (const guild of client.guilds.cache.values()) {
    const commands = await guild.commands.fetch().catch((e) => {
      console.warn(`[WomSync] Could not list commands in guild ${guild.id}:`, e.message);
      return null;
    });
    const legacy = commands?.find((command) => command.name === "upload-roster");
    if (!legacy) continue;
    await legacy
      .delete()
      .then(() => console.log(`[WomSync] Removed the retired /upload-roster command in guild ${guild.id}.`))
      .catch((e) => console.warn(`[WomSync] Could not delete /upload-roster in guild ${guild.id}:`, e.message));
  }
}

// Stale Rank List messages posted before the WOM migration still carry the
// retired "Upload Roster" button. Point those clicks at the new flow.
async function onLegacyRosterUploadButton(interaction) {
  return interaction.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(COLOR.main)
        .setTitle("Roster uploads have been retired")
        .setDescription(
          "The clan roster now syncs automatically from [Wise Old Man](https://wiseoldman.net/groups/27433) " +
            "— leaders just keep the group current with the RuneLite plugin.\n\n" +
            "Use **Sync from Wise Old Man** on the current Rank List message to force a sync right now."
        ),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

// ================= RECRUITMENT DRIVE EVENT =================
// One channel (RECRUITMENT_DRIVE_CHANNEL_ID) holds: a permanent announcement
// embed with an "Upload Screenshot" button, an auto-updating leaderboard
// embed beneath it, and a bot-created thread per recruiting member holding
// their numbered screenshot evidence.
//
// Discord buttons cannot open a native file-upload dialog, so clicking
// "Upload Screenshot" first opens a small 2-question modal (recruited
// player's name, whether they've joined Discord yet), then opens a
// 10-minute submission window: the member posts the screenshot as a plain
// message in the channel (no caption needed — the modal already collected
// that), and the bot grabs it, files it into their thread, deletes the
// original message, and refreshes the leaderboard.
const pendingRecruitmentUploads = new Map(); // userId -> { expiresAt, playerName, joinedDiscord }
// In-memory fallback only used if Supabase isn't configured — nothing here
// survives a restart in that case.
const recruitmentMemoryStore = { threads: new Map(), submissions: [], nextId: 1 };
let recruitmentAnnouncementMessageId = null;
let recruitmentLeaderboardMessageId = null;
let recruitmentDriveTimer = null;
let lastRecruitmentPhase = null;

// Same role gate as other staff tooling — Owner, Co-Owner & Leaders only. Used
// to restrict the staff-only /remove-recruiter command.
function canManageRecruitmentDrive(member) {
  return hasAnyRole(member, STAFF_MANAGE_ROLE_IDS);
}

function recruitmentManageDeniedEmbed() {
  return new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle("This command isn't available to you")
    .setDescription(
      "Managing the Recruitment Drive leaderboard is restricted to **Leaders**, **Co-Owners**, and the **Owner**.\n\n" +
      "If you think that's a mistake, please reach out to an Owner."
    );
}

function getRecruitmentDrivePhase(now = Date.now()) {
  if (now < RECRUITMENT_DRIVE_START_MS) return "scheduled";
  if (now < RECRUITMENT_DRIVE_END_MS) return "active";
  return "ended";
}

function buildRecruitmentDriveEmbed(phase) {
  const startTs = Math.floor(RECRUITMENT_DRIVE_START_MS / 1000);
  const endTs = Math.floor(RECRUITMENT_DRIVE_END_MS / 1000);

  const embed = new EmbedBuilder()
    .setColor(phase === "ended" ? COLOR.bad : phase === "active" ? COLOR.ok : COLOR.main)
    .setTitle("Recruitment Drive Event")
    .setDescription(
      `**Starts:** <t:${startTs}:F> (<t:${startTs}:R>)\n` +
      `**Ends:** <t:${endTs}:F> (<t:${endTs}:R>)\n\n` +
      "Every member of the clan has an equal chance at winning. The point of this event is to find players in OSRS " +
      "who are interested in joining a clan and might want help with the game or learning PvM/Raids — and grow the clan while we do it. " +
      "We're a social/PvM clan, so when you're talking to potential recruits, it always helps to mention our Honour Marks system as a way " +
      "to help them level up their account and unlock more content once they join."
    )
    .addFields(
      {
        name: "Prize",
        value:
          `**1st place:** ${RECRUITMENT_DRIVE_FIRST_PRIZE_TEXT} — for whoever recruits the most new members to the clan during the event.\n` +
          `**2nd place:** ${RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT} — for whoever recruits the second-most.`,
      },
      {
        name: "How Points Work",
        value:
          "**+1 point** for every person you recruit into the clan. They are not required to stay any length of time for this point to count.\n" +
          "**+1 additional point** if that same recruit also joins our Discord and completes onboarding, including the server nickname update.",
      },
      {
        name: "What You Need To Submit",
        value:
          "A screenshot of the clan chatbox showing you inviting them into the clan **and** them accepting the invite. " +
          "This is required to receive your point.",
      },
      {
        name: "How To Submit A Screenshot",
        value:
          `Press **Upload Screenshot** below, then post your screenshot as a message in <#${RECRUITMENT_DRIVE_CHANNEL_ID}>, ` +
          "including the recruited player's name and whether they've joined our Discord yet (yes/no) in that same message. " +
          "Heimdall will automatically move it into your own thread in this channel and remove your original message.",
      }
    )
    .setFooter({
      text:
        phase === "ended"
          ? "This event has ended."
          : phase === "active"
          ? "Submissions are open."
          : "Submissions open at the start date above.",
    });

  const button = new ButtonBuilder()
    .setCustomId(ID.RECRUITMENT_UPLOAD_BTN)
    .setStyle(phase === "active" ? ButtonStyle.Primary : ButtonStyle.Secondary)
    .setDisabled(phase !== "active")
    .setLabel(phase === "ended" ? "Event Ended" : phase === "scheduled" ? "Not Started Yet" : "Upload Screenshot");

  const row = new ActionRowBuilder().addComponents(button);
  return { embeds: [embed], components: [row] };
}

/**
 * Splits final standings into 1st/2nd place groups (each possibly tied, or
 * empty if there's nobody eligible). Shared by the final leaderboard embed
 * and the end-of-event announcement so the two can never disagree about who
 * actually won what.
 */
function getRecruitmentDrivePlacements(standings) {
  const topScore = standings[0]?.points ?? 0;
  const firstPlaceWinners = standings.filter((s) => s.points === topScore && topScore > 0);

  // Second place only exists among members who scored *below* the top score
  // — someone tied for 1st isn't also "2nd place". If there's a tie for 1st,
  // leave 2nd place undetermined entirely: staff is already being asked to
  // decide the 1st-place prize, and bumping someone to "2nd" while that's
  // unresolved would be presumptuous.
  let secondScore = 0;
  let secondPlaceWinners = [];
  if (firstPlaceWinners.length === 1) {
    const remaining = standings.filter((s) => s.points < topScore);
    secondScore = remaining[0]?.points ?? 0;
    secondPlaceWinners = remaining.filter((s) => s.points === secondScore && secondScore > 0);
  }

  return { topScore, firstPlaceWinners, secondScore, secondPlaceWinners };
}

function buildRecruitmentLeaderboardEmbed(standings, opts = {}) {
  const embed = new EmbedBuilder()
    .setColor(opts.final ? COLOR.gold : COLOR.main)
    .setTitle(opts.final ? "Recruitment Drive — Final Leaderboard" : "Recruitment Drive Leaderboard");

  if (standings.length === 0) {
    embed.setDescription("No recruits logged yet. Be the first!");
  } else {
    const lines = standings.slice(0, 15).map((s, i) => {
      const rank = i + 1;
      const bonusNote = s.bonuses > 0 ? ` (+${s.bonuses} discord bonus${s.bonuses === 1 ? "" : "es"})` : "";
      return `**${rank}.** <@${s.recruiterId}> — **${s.points}** point${s.points === 1 ? "" : "s"} ` +
        `(${s.recruits} recruit${s.recruits === 1 ? "" : "s"}${bonusNote})`;
    });
    embed.setDescription(lines.join("\n"));
  }

  if (opts.final) {
    const { topScore, firstPlaceWinners, secondScore, secondPlaceWinners } = getRecruitmentDrivePlacements(standings);
    if (firstPlaceWinners.length === 1) {
      embed.addFields({
        name: "1st Place",
        value: `<@${firstPlaceWinners[0].recruiterId}> takes home ${RECRUITMENT_DRIVE_FIRST_PRIZE_TEXT}!`,
      });
      if (secondPlaceWinners.length === 1) {
        embed.addFields({
          name: "2nd Place",
          value: `<@${secondPlaceWinners[0].recruiterId}> takes home ${RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT}!`,
        });
      } else if (secondPlaceWinners.length > 1) {
        embed.addFields({
          name: "Tie For 2nd Place",
          value: `${secondPlaceWinners.map((w) => `<@${w.recruiterId}>`).join(", ")} are tied for 2nd place with **${secondScore}** points each.`,
        });
      }
    } else if (firstPlaceWinners.length > 1) {
      embed.addFields({
        name: "Tie For First",
        value: `${firstPlaceWinners.map((w) => `<@${w.recruiterId}>`).join(", ")} are tied for first place with **${topScore}** points each.`,
      });
    }
  }

  embed.setFooter({
    text: `Last updated: ${new Date().toLocaleString("en-US", { timeZone: "America/Chicago" })} Central`,
  });
  return { embeds: [embed] };
}

function isRecruitmentAnnouncementMessage(m) {
  return m.author?.id === client.user.id && messageHasButton(m, [ID.RECRUITMENT_UPLOAD_BTN]);
}

function isRecruitmentLeaderboardMessage(m) {
  const title = m.author?.id === client.user.id ? m.embeds?.[0]?.title : null;
  return typeof title === "string" && title.startsWith("Recruitment Drive") && title.includes("Leaderboard");
}

async function getRecruitmentAnnouncementMessage(channel) {
  if (recruitmentAnnouncementMessageId) {
    const m = await channel.messages.fetch(recruitmentAnnouncementMessageId).catch(() => null);
    if (m) return m;
  }
  const recent = await fetchRecentMessages(channel, SCAN_PAGES_PERMANENT);
  const found = recent.find(isRecruitmentAnnouncementMessage) || null;
  if (found) recruitmentAnnouncementMessageId = found.id;
  return found;
}

async function getRecruitmentLeaderboardMessage(channel) {
  if (recruitmentLeaderboardMessageId) {
    const m = await channel.messages.fetch(recruitmentLeaderboardMessageId).catch(() => null);
    if (m) return m;
  }
  const recent = await fetchRecentMessages(channel, SCAN_PAGES_PERMANENT);
  const found = recent.find(isRecruitmentLeaderboardMessage) || null;
  if (found) recruitmentLeaderboardMessageId = found.id;
  return found;
}

async function getRecruitmentStandings() {
  const supabase = getSupabase();
  let submissions = [];
  if (supabase) {
    const { data, error } = await supabase.from("recruitment_drive_submissions").select("*");
    if (error) {
      console.error("[RecruitmentDrive] Could not load submissions:", error.message);
    } else if (data) {
      submissions = data;
    }
  } else {
    submissions = recruitmentMemoryStore.submissions;
  }

  const byRecruiter = new Map();
  for (const s of submissions) {
    // A submission only counts toward the leaderboard once staff have
    // verified the screenshot — see onRecruitmentVerify(). This is also why
    // a brand-new recruiter doesn't appear on the leaderboard at all until
    // their first screenshot is verified.
    if (!s.verified) continue;

    const key = s.recruiter_id;
    if (!byRecruiter.has(key)) {
      byRecruiter.set(key, { recruiterId: key, recruiterTag: s.recruiter_tag, recruits: 0, bonuses: 0, firstAt: s.created_at });
    }
    const entry = byRecruiter.get(key);
    entry.recruits += 1;
    if (s.join_bonus_awarded) entry.bonuses += 1;
    if (new Date(s.created_at) < new Date(entry.firstAt)) entry.firstAt = s.created_at;
  }

  const standings = [...byRecruiter.values()].map((e) => ({ ...e, points: e.recruits + e.bonuses }));
  standings.sort((a, b) => b.points - a.points || new Date(a.firstAt) - new Date(b.firstAt));
  return standings;
}

async function refreshRecruitmentLeaderboard() {
  const channel = await getChannelById(RECRUITMENT_DRIVE_CHANNEL_ID, "RecruitmentDrive");
  if (!channel) return;
  const leaderboard = await getRecruitmentLeaderboardMessage(channel);
  const standings = await getRecruitmentStandings();
  const payload = buildRecruitmentLeaderboardEmbed(standings, { final: getRecruitmentDrivePhase() === "ended" });
  if (leaderboard) {
    await leaderboard.edit(payload).catch((e) => console.warn("[RecruitmentDrive] Could not refresh leaderboard:", e.message));
  } else {
    const sent = await channel.send(payload).catch(() => null);
    if (sent) recruitmentLeaderboardMessageId = sent.id;
  }
}

async function refreshRecruitmentAnnouncement(phase) {
  const channel = await getChannelById(RECRUITMENT_DRIVE_CHANNEL_ID, "RecruitmentDrive");
  if (!channel) return;
  const announcement = await getRecruitmentAnnouncementMessage(channel);
  if (!announcement) return;
  await announcement.edit(buildRecruitmentDriveEmbed(phase)).catch((e) => console.warn("[RecruitmentDrive] Could not refresh announcement:", e.message));
}

async function postRecruitmentDriveFinalResults() {
  const channel = await getChannelById(RECRUITMENT_DRIVE_CHANNEL_ID, "RecruitmentDrive");
  if (!channel) return;

  const leaderboardMsg = await getRecruitmentLeaderboardMessage(channel);
  if (leaderboardMsg?.embeds?.[0]?.title?.includes("Final")) return; // already finalized

  const standings = await getRecruitmentStandings();
  const payload = buildRecruitmentLeaderboardEmbed(standings, { final: true });
  if (leaderboardMsg) {
    await leaderboardMsg.edit(payload).catch((e) => console.warn("[RecruitmentDrive] Could not finalize leaderboard:", e.message));
  } else {
    const sent = await channel.send(payload).catch(() => null);
    if (sent) recruitmentLeaderboardMessageId = sent.id;
  }

  const { topScore, firstPlaceWinners, secondScore, secondPlaceWinners } = getRecruitmentDrivePlacements(standings);
  if (firstPlaceWinners.length > 1) {
    await channel
      .send({
        content:
          `The Recruitment Drive has ended and it's a tie for first place between ${firstPlaceWinners.map((w) => `<@${w.recruiterId}>`).join(", ")} ` +
          `at **${topScore}** points each. <@&${LEADER_ROLE_ID}> <@&${CO_OWNER_ROLE_ID}> please decide how the ${RECRUITMENT_DRIVE_FIRST_PRIZE_TEXT} / ${RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT} prizes should be handled.`,
      })
      .catch(() => {});
  } else if (firstPlaceWinners.length === 1) {
    await channel
      .send({
        content: `The Recruitment Drive has ended! Congratulations to <@${firstPlaceWinners[0].recruiterId}> for recruiting the most members and winning ${RECRUITMENT_DRIVE_FIRST_PRIZE_TEXT}!`,
      })
      .catch(() => {});

    if (secondPlaceWinners.length === 1) {
      await channel
        .send({
          content: `And congratulations to <@${secondPlaceWinners[0].recruiterId}> for taking 2nd place and winning ${RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT}!`,
        })
        .catch(() => {});
    } else if (secondPlaceWinners.length > 1) {
      await channel
        .send({
          content:
            `It's a tie for 2nd place between ${secondPlaceWinners.map((w) => `<@${w.recruiterId}>`).join(", ")} ` +
            `at **${secondScore}** points each. <@&${LEADER_ROLE_ID}> <@&${CO_OWNER_ROLE_ID}> please decide how the ${RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT} prize should be handled.`,
        })
        .catch(() => {});
    }
  }
}

async function ensureRecruitmentDriveMessages() {
  const channel = await getChannelById(RECRUITMENT_DRIVE_CHANNEL_ID, "RecruitmentDrive");
  if (!channel) return;

  const phase = getRecruitmentDrivePhase();
  const announcementPayload = buildRecruitmentDriveEmbed(phase);

  let announcement = await getRecruitmentAnnouncementMessage(channel);
  if (!announcement) {
    announcement = await channel.send(announcementPayload).catch((e) => {
      console.error("[RecruitmentDrive] Could not post announcement:", e.message);
      return null;
    });
    if (announcement) {
      recruitmentAnnouncementMessageId = announcement.id;
      console.log("[RecruitmentDrive] Posted event announcement.");
    }
  } else {
    await announcement.edit(announcementPayload).catch((e) => console.warn("[RecruitmentDrive] Could not refresh announcement:", e.message));
  }

  let leaderboard = await getRecruitmentLeaderboardMessage(channel);
  if (!leaderboard) {
    const standings = await getRecruitmentStandings();
    leaderboard = await channel.send(buildRecruitmentLeaderboardEmbed(standings, { final: phase === "ended" })).catch((e) => {
      console.error("[RecruitmentDrive] Could not post leaderboard:", e.message);
      return null;
    });
    if (leaderboard) {
      recruitmentLeaderboardMessageId = leaderboard.id;
      console.log("[RecruitmentDrive] Posted leaderboard.");
    }
  }

  lastRecruitmentPhase = phase;
  if (phase === "ended") {
    await postRecruitmentDriveFinalResults().catch((e) => console.error("[RecruitmentDrive] Final results check failed:", e.message));
  }
}

function startRecruitmentDriveLoop() {
  if (recruitmentDriveTimer) clearInterval(recruitmentDriveTimer);

  // Check every 60 seconds for whether the event has crossed its start or end
  // boundary so the button can be enabled/disabled right on schedule.
  recruitmentDriveTimer = setInterval(async () => {
    try {
      const phase = getRecruitmentDrivePhase();
      if (phase === lastRecruitmentPhase) return;
      lastRecruitmentPhase = phase;
      await refreshRecruitmentAnnouncement(phase);
      if (phase === "ended") {
        await postRecruitmentDriveFinalResults();
      }
    } catch (err) {
      console.error("[RecruitmentDrive] Loop error:", err.message);
    }
  }, 60 * 1000);

  if (typeof recruitmentDriveTimer.unref === "function") recruitmentDriveTimer.unref();
}

async function getOrCreateRecruitmentThread(channel, memberOrUser) {
  const recruiterId = memberOrUser.id;
  const supabase = getSupabase();

  let threadId = null;
  if (supabase) {
    const { data } = await supabase
      .from("recruitment_drive_threads")
      .select("thread_id")
      .eq("recruiter_id", recruiterId)
      .maybeSingle();
    threadId = data?.thread_id || null;
  } else {
    threadId = recruitmentMemoryStore.threads.get(recruiterId) || null;
  }

  if (threadId) {
    const existing = await channel.threads.fetch(threadId).catch(() => null);
    if (existing) return existing;
  }

  const displayName = (memberOrUser.displayName || memberOrUser.user?.username || memberOrUser.username || "Recruiter").slice(0, 90);

  const thread = await channel.threads
    .create({
      name: displayName,
      autoArchiveDuration: RECRUITMENT_THREAD_AUTO_ARCHIVE_MINUTES,
      reason: "Recruitment Drive screenshot evidence thread",
    })
    .catch((e) => {
      console.error("[RecruitmentDrive] Could not create thread:", e.message);
      return null;
    });
  if (!thread) return null;

  if (supabase) {
    const { error } = await supabase
      .from("recruitment_drive_threads")
      .upsert({ recruiter_id: recruiterId, thread_id: thread.id }, { onConflict: "recruiter_id" });
    if (error) console.error("[RecruitmentDrive] Could not persist thread mapping:", error.message);
  } else {
    recruitmentMemoryStore.threads.set(recruiterId, thread.id);
  }

  return thread;
}

async function getNextRecruitmentScreenshotNumber(recruiterId) {
  const supabase = getSupabase();
  if (supabase) {
    const { count, error } = await supabase
      .from("recruitment_drive_submissions")
      .select("id", { count: "exact", head: true })
      .eq("recruiter_id", recruiterId);
    if (error) {
      console.error("[RecruitmentDrive] Could not count submissions:", error.message);
      return 1;
    }
    return (count || 0) + 1;
  }
  return recruitmentMemoryStore.submissions.filter((s) => s.recruiter_id === recruiterId).length + 1;
}

async function recordRecruitmentSubmission({ recruiterId, recruiterTag, threadId, screenshotNumber, note }) {
  const supabase = getSupabase();
  const createdAt = new Date().toISOString();

  if (supabase) {
    const { data, error } = await supabase
      .from("recruitment_drive_submissions")
      .insert({
        recruiter_id: recruiterId,
        recruiter_tag: recruiterTag,
        thread_id: threadId,
        screenshot_number: screenshotNumber,
        note,
        created_at: createdAt,
      })
      .select("id")
      .single();
    if (error) {
      console.error("[RecruitmentDrive] Could not record submission:", error.message);
      return null;
    }
    return data.id;
  }

  const id = recruitmentMemoryStore.nextId++;
  recruitmentMemoryStore.submissions.push({
    id,
    recruiter_id: recruiterId,
    recruiter_tag: recruiterTag,
    thread_id: threadId,
    screenshot_number: screenshotNumber,
    note,
    verified: false,
    join_bonus_awarded: false,
    created_at: createdAt,
  });
  return id;
}

async function attachRecruitmentSubmissionMessageId(submissionId, messageId) {
  if (submissionId == null) return;
  const supabase = getSupabase();
  if (supabase) {
    const { error } = await supabase.from("recruitment_drive_submissions").update({ message_id: messageId }).eq("id", submissionId);
    if (error) console.warn("[RecruitmentDrive] Could not attach message id:", error.message);
    return;
  }
  const row = recruitmentMemoryStore.submissions.find((s) => s.id === submissionId);
  if (row) row.message_id = messageId;
}

async function getRecruitmentSubmissionById(submissionId) {
  const supabase = getSupabase();
  if (supabase) {
    const { data, error } = await supabase.from("recruitment_drive_submissions").select("*").eq("id", submissionId).maybeSingle();
    if (error) {
      console.error("[RecruitmentDrive] Could not load submission:", error.message);
      return null;
    }
    return data;
  }
  return recruitmentMemoryStore.submissions.find((s) => String(s.id) === String(submissionId)) || null;
}

async function markRecruitmentBonusAwarded(submissionId, staffUserId, staffTag) {
  const supabase = getSupabase();
  const awardedAt = new Date().toISOString();
  if (supabase) {
    const { error } = await supabase
      .from("recruitment_drive_submissions")
      .update({
        join_bonus_awarded: true,
        join_bonus_awarded_by: staffUserId,
        join_bonus_awarded_by_tag: staffTag || null,
        join_bonus_awarded_at: awardedAt,
      })
      .eq("id", submissionId);
    if (error) console.error("[RecruitmentDrive] Could not mark bonus awarded:", error.message);
    return;
  }
  const row = recruitmentMemoryStore.submissions.find((s) => String(s.id) === String(submissionId));
  if (row) {
    row.join_bonus_awarded = true;
    row.join_bonus_awarded_by = staffUserId;
    row.join_bonus_awarded_by_tag = staffTag || null;
    row.join_bonus_awarded_at = awardedAt;
  }
}

/**
 * Marks a submission's screenshot as staff-verified. This is the gate that
 * actually awards the recruiter's base point (see getRecruitmentStandings) —
 * posting a screenshot no longer awards a point by itself.
 */
async function markRecruitmentSubmissionVerified(submissionId, staffUserId, staffTag) {
  const supabase = getSupabase();
  const verifiedAt = new Date().toISOString();
  if (supabase) {
    const { error } = await supabase
      .from("recruitment_drive_submissions")
      .update({
        verified: true,
        verified_by: staffUserId,
        verified_by_tag: staffTag || null,
        verified_at: verifiedAt,
      })
      .eq("id", submissionId);
    if (error) console.error("[RecruitmentDrive] Could not mark submission verified:", error.message);
    return;
  }
  const row = recruitmentMemoryStore.submissions.find((s) => String(s.id) === String(submissionId));
  if (row) {
    row.verified = true;
    row.verified_by = staffUserId;
    row.verified_by_tag = staffTag || null;
    row.verified_at = verifiedAt;
  }
}

/**
 * Tracks (or clears, when messageId is null) the Staff Alert channel
 * "please review this screenshot" post for a submission, so it can be
 * auto-deleted once staff verify the screenshot through any path.
 */
async function setRecruitmentSubmissionAlertMessageId(submissionId, messageId) {
  const supabase = getSupabase();
  if (supabase) {
    const { error } = await supabase.from("recruitment_drive_submissions").update({ alert_message_id: messageId }).eq("id", submissionId);
    if (error) console.warn("[RecruitmentDrive] Could not update alert message id:", error.message);
    return;
  }
  const row = recruitmentMemoryStore.submissions.find((s) => String(s.id) === String(submissionId));
  if (row) row.alert_message_id = messageId;
}

/**
 * Permanently wipes a recruiter's entire Recruitment Drive history: every
 * submission (so their points drop off the leaderboard entirely), their
 * thread-mapping row, and the Discord thread itself (with all its
 * screenshots). Intended for people who leave the clan mid-event, or for
 * clearing out test data — not a reversible "disqualify" flag.
 */
async function removeRecruiterFromDrive(recruiterId) {
  const supabase = getSupabase();
  let threadId = null;

  if (supabase) {
    const { data: threadRow } = await supabase
      .from("recruitment_drive_threads")
      .select("thread_id")
      .eq("recruiter_id", recruiterId)
      .maybeSingle();
    threadId = threadRow?.thread_id || null;

    const { error: subErr } = await supabase.from("recruitment_drive_submissions").delete().eq("recruiter_id", recruiterId);
    if (subErr) console.error("[RecruitmentDrive] Could not delete submissions for removal:", subErr.message);

    const { error: threadErr } = await supabase.from("recruitment_drive_threads").delete().eq("recruiter_id", recruiterId);
    if (threadErr) console.error("[RecruitmentDrive] Could not delete thread mapping for removal:", threadErr.message);
  } else {
    threadId = recruitmentMemoryStore.threads.get(recruiterId) || null;
    recruitmentMemoryStore.submissions = recruitmentMemoryStore.submissions.filter((s) => s.recruiter_id !== recruiterId);
    recruitmentMemoryStore.threads.delete(recruiterId);
  }

  let threadDeleted = false;
  if (threadId) {
    const channel = await getChannelById(RECRUITMENT_DRIVE_CHANNEL_ID, "RecruitmentDrive");
    const thread = channel ? await channel.threads.fetch(threadId).catch(() => null) : null;
    if (thread) {
      await thread.delete("Recruiter removed from the Recruitment Drive leaderboard").catch((e) => {
        console.warn("[RecruitmentDrive] Could not delete recruiter's thread:", e.message);
      });
      threadDeleted = true;
    }
  }

  await refreshRecruitmentLeaderboard();
  return { threadDeleted };
}

function buildRecruitmentRemoveStep1Embed(target, stats) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.bad)
    .setTitle(`Remove From Recruitment Drive Leaderboard — ${target.tag}`)
    .setDescription(
      `This will **permanently delete** all of **${target.tag}**'s Recruitment Drive submissions, their recruiting ` +
      "thread (and every screenshot in it), and reset their leaderboard total to zero.\n\n" +
      "**This cannot be undone.** Please verify and complete the double confirmation below."
    )
    .addFields(
      { name: "Recruiter", value: `<@${target.id}>`, inline: true },
      { name: "Recruits", value: `\`${stats.recruits}\``, inline: true },
      { name: "Discord Join Bonuses", value: `\`${stats.bonuses}\``, inline: true },
      { name: "Total Points", value: `\`${stats.points}\``, inline: true }
    )
    .setFooter({ text: "Confirmation 1 of 2 • This is irreversible." });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_REMOVE_C1}:${target.id}`)
      .setLabel("Acknowledge Removal (1/2)")
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

function buildRecruitmentRemoveStep2Embed(target, stats, clickedByUserId) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle(`Confirmation 2 of 2 — Remove ${target.tag}`)
    .setDescription(
      `<@${clickedByUserId}> acknowledged removing **${target.tag}** from the Recruitment Drive leaderboard.\n\n` +
      `Are you **sure**? This will permanently delete \`${stats.recruits}\` submission(s), their thread, and reset ` +
      "their points to zero.\n\nConfirming cannot be undone."
    )
    .addFields(
      { name: "Recruiter", value: `<@${target.id}>`, inline: true },
      { name: "Recruits", value: `\`${stats.recruits}\``, inline: true },
      { name: "Total Points", value: `\`${stats.points}\``, inline: true }
    )
    .setFooter({ text: "Confirmation 2 of 2 — Final Check" });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_REMOVE_C2}:${target.id}`)
      .setLabel("Yes, Delete Permanently (2/2)")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_REMOVE_CANCEL}:${target.id}`)
      .setLabel("No, Go Back")
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

async function getRecruitmentStatsFor(recruiterId) {
  const standings = await getRecruitmentStandings();
  return (
    standings.find((s) => String(s.recruiterId) === String(recruiterId)) || {
      recruiterId,
      recruits: 0,
      bonuses: 0,
      points: 0,
    }
  );
}

async function onRemoveRecruiterSlashCommand(interaction) {
  if (!canManageRecruitmentDrive(interaction.member)) {
    return interaction.reply({ embeds: [recruitmentManageDeniedEmbed()], flags: MessageFlags.Ephemeral });
  }

  const target = interaction.options.getUser("recruiter", true);
  const stats = await getRecruitmentStatsFor(target.id);

  if (!stats.recruits) {
    return interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.warn)
          .setTitle("Nothing To Remove")
          .setDescription(`**${target.tag}** has no Recruitment Drive submissions on the leaderboard.`),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  return interaction.reply({
    ...buildRecruitmentRemoveStep1Embed(target, stats),
    flags: MessageFlags.Ephemeral,
  });
}

async function onRecruitmentRemoveConfirm1(interaction, recruiterId) {
  if (!canManageRecruitmentDrive(interaction.member)) {
    return interaction.reply({ embeds: [recruitmentManageDeniedEmbed()], flags: MessageFlags.Ephemeral });
  }
  const target = await client.users.fetch(recruiterId).catch(() => null);
  const tag = target?.tag || `<@${recruiterId}>`;
  const stats = await getRecruitmentStatsFor(recruiterId);
  return interaction.update(buildRecruitmentRemoveStep2Embed({ id: recruiterId, tag }, stats, interaction.user.id));
}

async function onRecruitmentRemoveConfirm2(interaction, recruiterId) {
  if (!canManageRecruitmentDrive(interaction.member)) {
    return interaction.reply({ embeds: [recruitmentManageDeniedEmbed()], flags: MessageFlags.Ephemeral });
  }
  await interaction.deferUpdate();

  const target = await client.users.fetch(recruiterId).catch(() => null);
  const tag = target?.tag || `<@${recruiterId}>`;
  const statsBefore = await getRecruitmentStatsFor(recruiterId);

  const { threadDeleted } = await removeRecruiterFromDrive(recruiterId);

  const embed = new EmbedBuilder()
    .setColor(COLOR.ok)
    .setTitle("Removed From Recruitment Drive Leaderboard")
    .setDescription(
      `**${tag}** has been permanently removed from the Recruitment Drive leaderboard.\n\n` +
      `• \`${statsBefore.recruits}\` submission(s) deleted\n` +
      `• Thread ${threadDeleted ? "deleted" : "not found (already gone)"}\n` +
      "• Leaderboard refreshed"
    );

  return interaction.editReply({ embeds: [embed], components: [] });
}

async function onRecruitmentRemoveCancel(interaction, recruiterId) {
  const target = await client.users.fetch(recruiterId).catch(() => null);
  const tag = target?.tag || `<@${recruiterId}>`;
  const stats = await getRecruitmentStatsFor(recruiterId);
  return interaction.update(buildRecruitmentRemoveStep1Embed({ id: recruiterId, tag }, stats));
}

async function registerRemoveRecruiterCommand() {
  if (!client.application) return;
  const commandDef = {
    name: "remove-recruiter",
    description: "Permanently remove someone from the Recruitment Drive leaderboard (Owner, Co-Owners & Leaders only)",
    // Hidden from everyone by default; server admins can grant it to specific
    // roles under Server Settings -> Integrations -> this bot -> commands.
    // The role check inside the handler is the real, authoritative gate.
    defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
    options: [
      {
        name: "recruiter",
        description: "The clan member whose Recruitment Drive submissions should be wiped",
        type: ApplicationCommandOptionType.User,
        required: true,
      },
    ],
  };

  for (const guild of client.guilds.cache.values()) {
    await guild.commands.create(commandDef).catch((e) => {
      console.warn(`[RecruitmentDrive] Could not register /remove-recruiter in guild ${guild.id}:`, e.message);
    });
  }
}

function buildRecruitmentInfoModal() {
  const modal = new ModalBuilder()
    .setCustomId(ID.RECRUITMENT_INFO_MODAL)
    .setTitle("Recruitment Drive Submission");

  const nameInput = new TextInputBuilder()
    .setCustomId(ID.RECRUITMENT_NAME_INPUT)
    .setLabel("Name of the player you recruited")
    .setStyle(TextInputStyle.Short)
    .setMinLength(1)
    .setMaxLength(100)
    .setRequired(true)
    .setPlaceholder("PlayerName123");

  const joinedDiscordInput = new TextInputBuilder()
    .setCustomId(ID.RECRUITMENT_JOINED_DISCORD_INPUT)
    .setLabel("Have they joined our Discord yet?")
    .setStyle(TextInputStyle.Short)
    .setMinLength(1)
    .setMaxLength(50)
    .setRequired(true)
    .setPlaceholder("yes or no");

  modal.addComponents(
    new ActionRowBuilder().addComponents(nameInput),
    new ActionRowBuilder().addComponents(joinedDiscordInput)
  );
  return modal;
}

async function onRecruitmentUploadButton(interaction) {
  const phase = getRecruitmentDrivePhase();
  if (phase === "scheduled") {
    const startTs = Math.floor(RECRUITMENT_DRIVE_START_MS / 1000);
    return interaction.reply({
      content: `This event hasn't started yet — it opens <t:${startTs}:F> (<t:${startTs}:R>).`,
      flags: MessageFlags.Ephemeral,
    });
  }
  if (phase === "ended") {
    return interaction.reply({ content: "This event has ended. Thanks for taking part!", flags: MessageFlags.Ephemeral });
  }

  return interaction.showModal(buildRecruitmentInfoModal());
}

async function onRecruitmentInfoModalSubmit(interaction) {
  const phase = getRecruitmentDrivePhase();
  if (phase !== "active") {
    return interaction.reply({
      content: phase === "scheduled" ? "This event hasn't started yet." : "This event has ended. Thanks for taking part!",
      flags: MessageFlags.Ephemeral,
    });
  }

  const playerName = interaction.fields.getTextInputValue(ID.RECRUITMENT_NAME_INPUT).trim();
  const joinedDiscord = interaction.fields.getTextInputValue(ID.RECRUITMENT_JOINED_DISCORD_INPUT).trim();

  pendingRecruitmentUploads.set(interaction.user.id, {
    expiresAt: Date.now() + RECRUITMENT_UPLOAD_WINDOW_MS,
    playerName,
    joinedDiscord,
  });

  return interaction.reply({
    content:
      `Got it! Now post your screenshot as a message right here in <#${RECRUITMENT_DRIVE_CHANNEL_ID}> within the next 10 minutes — just the image, no caption needed.\n\n` +
      "Heimdall will move it into your own thread in this channel and delete the original message automatically.",
    flags: MessageFlags.Ephemeral,
  });
}

async function onRecruitmentConfirmBonus(interaction, submissionId) {
  if (!hasAnyRole(interaction.member, RECRUITMENT_STAFF_ROLE_IDS)) {
    return interaction.reply({
      content: "Only Staff, Jr. Staff, Leaders, Co-Owners, or the Owner can confirm this bonus.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  if (submission.join_bonus_awarded) {
    return interaction.reply({ content: "This bonus has already been confirmed.", flags: MessageFlags.Ephemeral });
  }

  const staffTag = interaction.member?.displayName || interaction.user.username;
  await markRecruitmentBonusAwarded(submissionId, interaction.user.id, staffTag);

  const confirmedRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_CONFIRM_BONUS}:${submissionId}:done`)
      .setLabel(`Discord Join Bonus Confirmed — ${staffTag}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true)
  );
  await interaction.message.edit({ components: [confirmedRow] }).catch((e) => console.warn("[RecruitmentDrive] Could not update thread message:", e.message));

  await refreshRecruitmentLeaderboard();

  return interaction.reply({ content: "Confirmed — the Discord join bonus point has been added to the leaderboard.", flags: MessageFlags.Ephemeral });
}

// ================= New screenshot flow: Verify (1 click) -> Join Bonus (double confirm) =================
//
// Posting a screenshot no longer awards a point by itself. Staff must press
// "Verify Screenshot" first (one click — this is the thing that actually
// awards the recruiter's base point and puts them on the leaderboard if this
// is their first verified submission). Only after that does a follow-up
// button appear asking whether the recruit also joined Discord, which itself
// requires a double ("1 of 2" / "2 of 2") confirmation before the bonus point
// is awarded — matching the double-confirmation pattern used elsewhere in
// this bot (e.g. the Member Left alert).
//
// Legacy submissions posted before this feature existed keep using the old
// single-button onRecruitmentConfirmBonus() handler above — their rows were
// grandfathered to verified = true by the migration, so nothing breaks for
// in-flight messages from before this deploy.

/**
 * Builds the button row(s) for a submission's thread post, driven entirely
 * by the submission's persisted state (plus an optional transient
 * `pendingBonusConfirm` override for the "are you sure" step, which isn't
 * itself persisted until actually confirmed).
 */
function buildRecruitmentSubmissionComponents(submission, { pendingBonusConfirm = false } = {}) {
  if (!submission.verified) {
    return [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.RECRUITMENT_VERIFY}:${submission.id}`)
          .setLabel("Verify Screenshot (Staff Only)")
          .setStyle(ButtonStyle.Success)
      ),
    ];
  }

  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${ID.RECRUITMENT_VERIFY}:${submission.id}:done`)
        .setLabel(`Verified — ${submission.verified_by_tag || "Staff"}`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true)
    ),
  ];

  if (submission.join_bonus_awarded) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.RECRUITMENT_BONUS_C2}:${submission.id}:done`)
          .setLabel(`Discord Join Bonus Confirmed — ${submission.join_bonus_awarded_by_tag || "Staff"}`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true)
      )
    );
  } else if (pendingBonusConfirm) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.RECRUITMENT_BONUS_C2}:${submission.id}`)
          .setLabel("Yes, Confirm Discord Join Bonus (2/2)")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`${ID.RECRUITMENT_BONUS_CANCEL}:${submission.id}`)
          .setLabel("No, Go Back")
          .setStyle(ButtonStyle.Danger)
      )
    );
  } else {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.RECRUITMENT_BONUS_C1}:${submission.id}`)
          .setLabel("Did They Join Our Discord? (1/2)")
          .setStyle(ButtonStyle.Primary)
      )
    );
  }

  return rows;
}

async function onRecruitmentVerify(interaction, submissionId) {
  if (!hasAnyRole(interaction.member, RECRUITMENT_STAFF_ROLE_IDS)) {
    return interaction.reply({
      content: "Only Staff, Jr. Staff, Leaders, Co-Owners, or the Owner can verify this screenshot.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  if (submission.verified) {
    return interaction.reply({ content: "This screenshot has already been verified.", flags: MessageFlags.Ephemeral });
  }

  const staffTag = interaction.member?.displayName || interaction.user.username;
  await markRecruitmentSubmissionVerified(submissionId, interaction.user.id, staffTag);

  // The screenshot is now verified through the thread directly — clear out
  // the "please review" tracker alert in the Staff Alert channel if it's
  // still open, so staff don't double-handle the same submission.
  if (submission.alert_message_id) {
    const alertChannel = await getStaffAlertChannel();
    const alertMsg = alertChannel ? await alertChannel.messages.fetch(submission.alert_message_id).catch(() => null) : null;
    if (alertMsg?.deletable !== false) {
      await alertMsg?.delete().catch((e) => console.warn("[RecruitmentDrive] Could not auto-clear review alert:", e.message));
    }
    await setRecruitmentSubmissionAlertMessageId(submissionId, null);
  }

  await refreshRecruitmentLeaderboard();

  const updatedSubmission = { ...submission, verified: true, verified_by_tag: staffTag, join_bonus_awarded: false };
  await interaction.update({ components: buildRecruitmentSubmissionComponents(updatedSubmission) });
}

async function onRecruitmentBonusConfirm1(interaction, submissionId) {
  if (!hasAnyRole(interaction.member, RECRUITMENT_STAFF_ROLE_IDS)) {
    return interaction.reply({
      content: "Only Staff, Jr. Staff, Leaders, Co-Owners, or the Owner can confirm this bonus.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  if (!submission.verified) {
    return interaction.reply({ content: "Verify the screenshot first before confirming the Discord join bonus.", flags: MessageFlags.Ephemeral });
  }
  if (submission.join_bonus_awarded) {
    return interaction.reply({ content: "This bonus has already been confirmed.", flags: MessageFlags.Ephemeral });
  }

  return interaction.update({ components: buildRecruitmentSubmissionComponents(submission, { pendingBonusConfirm: true }) });
}

async function onRecruitmentBonusConfirm2(interaction, submissionId) {
  if (!hasAnyRole(interaction.member, RECRUITMENT_STAFF_ROLE_IDS)) {
    return interaction.reply({
      content: "Only Staff, Jr. Staff, Leaders, Co-Owners, or the Owner can confirm this bonus.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  if (submission.join_bonus_awarded) {
    return interaction.reply({ content: "This bonus has already been confirmed.", flags: MessageFlags.Ephemeral });
  }

  const staffTag = interaction.member?.displayName || interaction.user.username;
  await markRecruitmentBonusAwarded(submissionId, interaction.user.id, staffTag);
  await refreshRecruitmentLeaderboard();

  const updatedSubmission = { ...submission, join_bonus_awarded: true, join_bonus_awarded_by_tag: staffTag };
  await interaction.update({ components: buildRecruitmentSubmissionComponents(updatedSubmission) });
}

async function onRecruitmentBonusCancel(interaction, submissionId) {
  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  return interaction.update({ components: buildRecruitmentSubmissionComponents(submission) });
}

// ================= Staff Alert channel: "new screenshot" review tracker =================
//
// A lightweight, parallel notification posted to the Staff Alert channel
// every time a new screenshot comes in — NOT itself a verification action.
// Its only job is to make sure staff notice new submissions even if they
// aren't actively watching the busy Recruitment Drive channel, and to link
// them straight to the real post so they can click Verify there. If the
// screenshot gets verified through the thread first, this alert auto-clears
// itself (see onRecruitmentVerify above).

function buildRecruitmentScreenshotAlertStep1(submission, jumpUrl) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle(`New Recruitment Drive Screenshot — #${submission.screenshot_number}`)
    .setDescription(
      `**${submission.recruiter_tag}** submitted a new recruitment screenshot.\n\n` +
      "This is just a heads-up, not the verification itself — click **Verify Screenshot** on the post below to " +
      "actually award the point.\n\n" +
      `**[Jump to the screenshot](${jumpUrl})**`
    )
    .addFields(
      { name: "Recruiter", value: `<@${submission.recruiter_id}>`, inline: true },
      { name: "Details", value: submission.note || "Unknown" }
    )
    .setFooter({ text: "Confirmation 1 of 2 • Auto-deletes after 2nd confirmation (or once verified from the thread)." });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_ALERT_C1}:${submission.id}`)
      .setLabel("Acknowledge Reviewed (1/2)")
      .setStyle(ButtonStyle.Primary)
  );

  return { embeds: [embed], components: [row] };
}

function buildRecruitmentScreenshotAlertStep2(submission, jumpUrl, clickedByUserId) {
  const embed = new EmbedBuilder()
    .setColor(COLOR.warn)
    .setTitle(`Confirmation 2 of 2 — Screenshot #${submission.screenshot_number}`)
    .setDescription(
      `<@${clickedByUserId}> acknowledged reviewing **${submission.recruiter_tag}**'s screenshot.\n\n` +
      "Confirming will log this and **auto-delete** this alert. This still does not verify the screenshot — " +
      "that only happens via the Verify button on the post itself.\n\n" +
      `**[Jump to the screenshot](${jumpUrl})**`
    )
    .setFooter({ text: "Confirmation 2 of 2 — Final Check" });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_ALERT_C2}:${submission.id}`)
      .setLabel("Yes, Confirm Reviewed (2/2)")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${ID.RECRUITMENT_ALERT_CANCEL}:${submission.id}`)
      .setLabel("No, Go Back")
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

async function ensureRecruitmentScreenshotAlert(submission, jumpUrl) {
  const alertChannel = await getStaffAlertChannel();
  if (!alertChannel) return null;

  const sent = await alertChannel.send(buildRecruitmentScreenshotAlertStep1(submission, jumpUrl)).catch((e) => {
    console.error("[RecruitmentDrive] Could not send screenshot review alert:", e.message);
    return null;
  });
  if (!sent) return null;

  await setRecruitmentSubmissionAlertMessageId(submission.id, sent.id);
  return sent.id;
}

function recruitmentSubmissionJumpUrl(guildId, threadId, messageId) {
  return `https://discord.com/channels/${guildId}/${threadId}/${messageId}`;
}

async function onRecruitmentAlertConfirm1(interaction, submissionId) {
  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  const jumpUrl = recruitmentSubmissionJumpUrl(interaction.guildId, submission.thread_id, submission.message_id);
  return interaction.update(buildRecruitmentScreenshotAlertStep2(submission, jumpUrl, interaction.user.id));
}

async function onRecruitmentAlertConfirm2(interaction, submissionId) {
  await interaction.deferUpdate();
  await setRecruitmentSubmissionAlertMessageId(submissionId, null);
  if (interaction.message?.deletable !== false) {
    await interaction.message?.delete().catch((e) => console.warn("[RecruitmentDrive] Could not delete review alert:", e.message));
  }
}

async function onRecruitmentAlertCancel(interaction, submissionId) {
  const submission = await getRecruitmentSubmissionById(submissionId);
  if (!submission) {
    return interaction.reply({ content: "Could not find this submission anymore.", flags: MessageFlags.Ephemeral });
  }
  const jumpUrl = recruitmentSubmissionJumpUrl(interaction.guildId, submission.thread_id, submission.message_id);
  return interaction.update(buildRecruitmentScreenshotAlertStep1(submission, jumpUrl));
}

async function handleRecruitmentDriveMessage(message) {
  const phase = getRecruitmentDrivePhase();
  const session = pendingRecruitmentUploads.get(message.author.id);
  const hasActiveSession = !!session && session.expiresAt > Date.now();
  const attachment = message.attachments?.first();
  const isImage =
    !!attachment && (attachment.contentType?.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(attachment.name || ""));

  if (phase !== "active" || !hasActiveSession || !isImage) {
    await message.delete().catch(() => {});
    if (phase === "active") {
      const note = !hasActiveSession
        ? "Press **Upload Screenshot** on the event post above first, then post your screenshot here."
        : "That message needs an image screenshot attached.";
      const temp = await message.channel.send({ content: `<@${message.author.id}> ${note}` }).catch(() => null);
      if (temp) setTimeout(() => temp.delete().catch(() => {}), 15000);
    }
    return;
  }

  // The player's name and Discord-join status were already collected by the
  // "Upload Screenshot" modal (see onRecruitmentInfoModalSubmit) — no caption
  // text is required in this message anymore, just the screenshot itself.
  const note = `**Recruited:** ${session.playerName}\n**Joined Discord:** ${session.joinedDiscord}`;

  pendingRecruitmentUploads.delete(message.author.id);

  let buffer;
  try {
    const res = await fetch(attachment.url);
    buffer = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    console.error("[RecruitmentDrive] Could not download screenshot:", err.message);
    const temp = await message.channel
      .send({ content: `<@${message.author.id}> Something went wrong downloading your screenshot. Please try again.` })
      .catch(() => null);
    if (temp) setTimeout(() => temp.delete().catch(() => {}), 15000);
    return;
  }

  const channel = await getChannelById(RECRUITMENT_DRIVE_CHANNEL_ID, "RecruitmentDrive");
  if (!channel) return;

  const thread = await getOrCreateRecruitmentThread(channel, message.member || message.author);
  if (!thread) return;

  const screenshotNumber = await getNextRecruitmentScreenshotNumber(message.author.id);
  const submissionId = await recordRecruitmentSubmission({
    recruiterId: message.author.id,
    recruiterTag: message.author.tag,
    threadId: thread.id,
    screenshotNumber,
    note,
  });

  const fileName = attachment.name || `screenshot-${screenshotNumber}.png`;
  const fileAttachment = new AttachmentBuilder(buffer, { name: fileName });
  const nowTs = Math.floor(Date.now() / 1000);

  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle(`Screenshot #${screenshotNumber}`)
    .addFields(
      { name: "Submitted By", value: `<@${message.author.id}>`, inline: true },
      { name: "Uploaded", value: `<t:${nowTs}:F>`, inline: true },
      { name: "Details", value: note }
    )
    .setImage(`attachment://${fileName}`);

  const components = buildRecruitmentSubmissionComponents({ id: submissionId, verified: false, join_bonus_awarded: false });

  const sent = await thread.send({ embeds: [embed], files: [fileAttachment], components }).catch((e) => {
    console.error("[RecruitmentDrive] Could not post to thread:", e.message);
    return null;
  });

  if (sent) {
    await attachRecruitmentSubmissionMessageId(submissionId, sent.id);

    // Also alert staff in the Staff Alert channel so new submissions get
    // noticed even by staff who aren't actively watching the (often busy)
    // Recruitment Drive channel. This is a review tracker only — it does NOT
    // verify the screenshot itself; that still happens via the Verify button
    // on the post above, which also auto-clears this alert if it's still open.
    const jumpUrl = recruitmentSubmissionJumpUrl(message.guildId, thread.id, sent.id);
    await ensureRecruitmentScreenshotAlert(
      {
        id: submissionId,
        recruiter_id: message.author.id,
        recruiter_tag: message.author.tag,
        screenshot_number: screenshotNumber,
        note,
      },
      jumpUrl
    );
  }

  await message.delete().catch(() => {});
  await refreshRecruitmentLeaderboard();
}

async function handleMessageCreate(message) {
  if (!message || message.author?.bot) return;

  if (message.guildId && message.channelId === OSRS_STATS_CHANNEL_ID) {
    const handled = await handleOsrsStatsCommand(message).catch((e) => {
      console.error("[OsrsStats] message handler error:", e.message);
      return false;
    });
    if (handled) return; // leave other channel-wide behaviors (e.g. attachments) alone if it wasn't one of our commands
  }

  if (message.guildId && message.channelId === RECRUITMENT_DRIVE_CHANNEL_ID) {
    await handleRecruitmentDriveMessage(message).catch((e) => console.error("[RecruitmentDrive] message handler error:", e.message));
    return; // this channel is fully bot-managed — nothing else should act on it
  }

  // Attachment-based roster uploads were retired — the roster now syncs
  // automatically from Wise Old Man.
}

// ================= BOT POLLS =================
// Discord's native poll composer does not work in Announcement Channels (nor
// voice/stage/forum/media channels) — the Send Polls permission shows as
// allowed there but has no effect. This bot-based /poll command works in any
// channel type, including announcements. Staff-tier roles create the poll;
// anyone who can see the channel can vote by clicking an option button.
// Votes are tracked in memory (keyed by the poll message ID); a bot restart
// resets the counts but leaves the poll message in place.
const POLL_MAX_OPTIONS = 10;
const POLL_MIN_OPTIONS = 2;
const POLL_DEFAULT_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const activePolls = new Map(); // messageId -> { question, options: [{label, voters:Set}], authorId, endsAt, closed }

function canCreatePoll(member) {
  return hasAnyRole(member, STAFF_AND_ABOVE_ROLE_IDS);
}

/** Parse a comma-separated options string into a clean list of labels. */
function parsePollOptions(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, POLL_MAX_OPTIONS);
}

/** Parse a duration like "30m", "12h", "7d" into milliseconds. Null if invalid. */
function parsePollDuration(raw) {
  if (raw == null || String(raw).trim() === "") return POLL_DEFAULT_DURATION_MS;
  const m = String(raw).trim().toLowerCase().match(/^(\d+)\s*(m|h|d)$/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  const mult = m[2] === "m" ? 60 * 1000 : m[2] === "h" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  return n * mult;
}

function pollTotalVotes(poll) {
  return poll.options.reduce((sum, o) => sum + o.voters.size, 0);
}

function buildPollEmbed(poll) {
  const total = pollTotalVotes(poll);
  const lines = poll.options.map((opt, i) => {
    const count = opt.voters.size;
    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
    return `**${i + 1}.** ${opt.label} — ${count} vote${count === 1 ? "" : "s"} (${pct}%)`;
  });
  const embed = new EmbedBuilder()
    .setColor(COLOR.main)
    .setTitle(`📊 ${poll.question}`)
    .setDescription(lines.join("\n"))
    .setFooter({ text: poll.closed ? "This poll is closed." : `Click an option to vote · ${total} total vote${total === 1 ? "" : "s"}` });
  if (!poll.closed && poll.endsAt) {
    embed.setDescription(lines.join("\n") + `\n\nEnds <t:${Math.floor(poll.endsAt / 1000)}:R>`);
  }
  return embed;
}

function buildPollComponents(poll, messageId) {
  const rows = [];
  let current = new ActionRowBuilder();
  poll.options.forEach((opt, i) => {
    if (current.components.length === 5) {
      rows.push(current);
      current = new ActionRowBuilder();
    }
    const btn = new ButtonBuilder()
      .setCustomId(`${ID.POLL_VOTE}:${messageId}:${i}`)
      .setLabel(`${i + 1}. ${opt.label}`.slice(0, 80))
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!!poll.closed);
    current.addComponents(btn);
  });
  if (current.components.length) rows.push(current);
  // Close button on its own row (only while open).
  if (!poll.closed) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.POLL_CLOSE}:${messageId}`)
          .setLabel("Close Poll")
          .setStyle(ButtonStyle.Danger)
      )
    );
  }
  return rows;
}

function pollPayload(poll, messageId) {
  return { embeds: [buildPollEmbed(poll)], components: buildPollComponents(poll, messageId) };
}

async function registerPollCommand() {
  if (!client.application) return;
  const commandDef = {
    name: "poll",
    description: "Create a poll anyone can vote on (Staff, Leader & Owner roles only)",
    // No defaultMemberPermissions: it hides the command from the picker. The
    // in-handler role check (onPollSlashCommand) is the real access gate.
    options: [
      {
        name: "question",
        description: "The poll question",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: "options",
        description: "Comma-separated choices (2-10), e.g. \"Yes, No, Maybe\"",
        type: ApplicationCommandOptionType.String,
        required: true,
      },
      {
        name: "duration",
        description: "How long to run, e.g. 30m, 12h, 7d (default 24h)",
        type: ApplicationCommandOptionType.String,
        required: false,
      },
    ],
  };

  for (const guild of client.guilds.cache.values()) {
    await guild.commands
      .create(commandDef)
      .then(() => console.log(`[Poll] /poll registered in guild ${guild.id}.`))
      .catch((e) => {
        console.warn(`[Poll] Could not register /poll in guild ${guild.id}:`, e.message);
      });
  }
}

async function onPollSlashCommand(interaction) {
  if (!canCreatePoll(interaction.member)) {
    return interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(COLOR.bad)
          .setTitle("Not allowed")
          .setDescription("Only Staff, Leader, and Owner roles can create polls."),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  const question = (interaction.options.getString("question", true) || "").trim();
  const options = parsePollOptions(interaction.options.getString("options", true));
  const durationMs = parsePollDuration(interaction.options.getString("duration", false));

  if (!question) {
    return interaction.reply({ embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Missing question").setDescription("Please provide a poll question.")], flags: MessageFlags.Ephemeral });
  }
  if (options.length < POLL_MIN_OPTIONS) {
    return interaction.reply({ embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Not enough options").setDescription(`Please provide at least ${POLL_MIN_OPTIONS} comma-separated options.`)], flags: MessageFlags.Ephemeral });
  }
  if (durationMs === null) {
    return interaction.reply({ embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Invalid duration").setDescription("Use a duration like `30m`, `12h`, or `7d`.")], flags: MessageFlags.Ephemeral });
  }

  const poll = {
    question,
    options: options.map((label) => ({ label, voters: new Set() })),
    authorId: interaction.user.id,
    channelId: interaction.channelId,
    endsAt: durationMs ? Date.now() + durationMs : null,
    closed: false,
  };

  // Post the poll as a normal (non-ephemeral) message so everyone can vote.
  const message = await interaction.reply({ ...pollPayload(poll, "pending"), fetchReply: true });
  activePolls.set(message.id, poll);
  // Re-render with the real message ID baked into the button custom IDs.
  await message.edit(pollPayload(poll, message.id)).catch(() => {});

  if (poll.endsAt) {
    const delay = Math.max(0, poll.endsAt - Date.now());
    setTimeout(() => closePoll(message.id, "expired").catch(() => {}), delay).unref?.();
  }
  return message;
}

async function closePoll(messageId, reason) {
  const poll = activePolls.get(messageId);
  if (!poll || poll.closed) return;
  poll.closed = true;
  let message = null;
  if (poll.channelId) {
    const ch = await client.channels.fetch(poll.channelId).catch(() => null);
    message = await ch?.messages?.fetch(messageId).catch(() => null);
  }
  if (message) {
    await message.edit(pollPayload(poll, messageId)).catch(() => {});
  }
  console.log(`[Poll] Closed poll ${messageId} (${reason}).`);
}

async function onPollVote(interaction, messageId, optionIndex) {
  const poll = activePolls.get(messageId);
  if (!poll) {
    return interaction.reply({ content: "This poll is no longer active.", flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  if (poll.closed) {
    return interaction.reply({ content: "This poll is closed.", flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  const idx = parseInt(optionIndex, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= poll.options.length) {
    return interaction.deferUpdate().catch(() => {});
  }

  const userId = interaction.user.id;
  const target = poll.options[idx];
  // Toggle: clicking the option you already voted for removes your vote;
  // clicking a different one moves your vote.
  if (target.voters.has(userId)) {
    target.voters.delete(userId);
  } else {
    for (const opt of poll.options) opt.voters.delete(userId);
    target.voters.add(userId);
  }

  await interaction.update(pollPayload(poll, messageId)).catch(() => {});
}

async function onPollClose(interaction, messageId) {
  const poll = activePolls.get(messageId);
  if (!poll) {
    return interaction.reply({ content: "This poll is no longer active.", flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  const isAuthor = interaction.user.id === poll.authorId;
  if (!isAuthor && !canCreatePoll(interaction.member)) {
    return interaction.reply({ content: "Only the poll creator or staff can close this poll.", flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  poll.closed = true;
  await interaction.update(pollPayload(poll, messageId)).catch(() => {});
  console.log(`[Poll] Closed poll ${messageId} by ${interaction.user.id}.`);
}

// ================= REPOST WEEKLY RECAP =================
// Staff-only manual trigger to regenerate and repost the most recent
// completed week's recap from stored snapshots (e.g. to replace a recap
// that used the wrong display names). Does not touch the snapshots.
async function registerRepostRecapCommand() {
  if (!client.application) return;
  // NOTE: no `options` field and no `defaultMemberPermissions`. An empty
  // `options: []` array can make Discord silently reject the command, and
  // `defaultMemberPermissions` hides it from the picker. The in-handler
  // staff-role check (onRepostRecapSlashCommand) is the real access gate.
  const commandDef = {
    name: "repost-recap",
    // Must be 100 characters or fewer — Discord rejects longer descriptions
    // with "description[BASE_TYPE_MAX_LENGTH]".
    description: "Repost this week's Weekly Clan Recap with server nicknames",
  };
  for (const guild of client.guilds.cache.values()) {
    await guild.commands
      .create(commandDef)
      .then(() => console.log(`[WeeklyRecap] /repost-recap registered in guild ${guild.id}.`))
      .catch((e) => {
        console.warn(`[WeeklyRecap] Could not register /repost-recap in guild ${guild.id}:`, e.message);
      });
  }
}

async function onRepostRecapSlashCommand(interaction) {
  if (!canCreatePoll(interaction.member)) {
    return interaction.reply({
      embeds: [new EmbedBuilder().setColor(COLOR.bad).setTitle("Not allowed").setDescription("Only Staff, Leader, and Owner roles can repost the recap.")],
      flags: MessageFlags.Ephemeral,
    });
  }
  const window = findMostRecentCompletedRecapWindow(new Date());
  if (!window) {
    return interaction.reply({ content: "No completed recap week found yet.", flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await repostWeeklyRecap(window);
  if (!result) {
    return interaction.editReply({ content: `No stored recap data for the week ending ${window.weekKey} — nothing to repost.` });
  }
  return interaction.editReply({ content: `Reposted the Weekly Clan Recap for the week ending ${window.weekKey} with server nicknames.` });
}

async function onRankUpConfirm1(interaction, encodedRsn, targetRank) {
  const rsn = decodeName(encodedRsn);
  const supabase = getSupabase();
  const member = await findMemberByRsn(supabase, rsn);
  const currentRank = member?.confirmed_rank || "Bronze";
  const xp = member?.xp ?? 0;
  const newRank = targetRank || member?.eligible_rank || getRankForXp(xp).name;

  return interaction.update(buildRankUpAlertStep2(rsn, currentRank, newRank, xp, interaction.user.id));
}

async function onRankUpCancel(interaction, encodedRsn, targetRank) {
  const rsn = decodeName(encodedRsn);
  const supabase = getSupabase();
  const member = (await findMemberByRsn(supabase, rsn)) || {
    rsn,
    confirmed_rank: "Bronze",
    eligible_rank: targetRank || "Steel",
    xp: 0,
    joined_date: new Date().toISOString().slice(0, 10),
  };
  return interaction.update(buildRankUpAlertStep1(member, targetRank || member.eligible_rank));
}

async function onRankUpConfirm2(interaction, encodedRsn, targetRank) {
  const rsn = decodeName(encodedRsn);

  // Guard against double-processing the exact same confirmation — e.g. an
  // impatient double-click on "Yes, Confirm" before the alert message gets
  // deleted/disabled sends two separate interactions for the same button.
  // Without this, each one would independently promote the member again and
  // post its own duplicate congrats announcement. See claimAlertConfirmation.
  if (!claimAlertConfirmation(interaction.message?.id)) {
    return interaction.deferUpdate().catch(() => {});
  }

  await interaction.deferUpdate();

  const supabase = getSupabase();
  let oldRank = "Bronze";
  let xp = 0;
  let promotedTo = targetRank || "Steel";

  if (supabase) {
    const member = await findMemberByRsn(supabase, rsn);
    if (member) {
      // Defense in depth beyond the in-memory guard above (e.g. covers two
      // overlapping bot processes during a deploy): if this exact alert was
      // already resolved — its pending_alert_message_id no longer matches
      // the message this click came from — someone else already handled it.
      if (interaction.message?.id && member.pending_alert_message_id !== interaction.message.id) {
        return;
      }

      oldRank = member.confirmed_rank || "Bronze";
      xp = Number(member.xp) || 0;
      promotedTo = targetRank || member.eligible_rank || getRankForXp(xp).name;

      await supabase
        .from("clan_members")
        .update({
          confirmed_rank: promotedTo,
          pending_alert_message_id: null,
          pending_alert_type: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", member.id);
    }
  }

  await logRankUpConfirmedToDiscord({
    rsn,
    oldRank,
    newRank: promotedTo,
    totalXp: xp,
    staffUser: interaction.user,
  });

  await postRankUpCongratsAnnouncement(rsn, promotedTo);

  await ensureRankListMessage().catch((e) => console.warn("[RankList] refresh failed:", e.message));

  // Auto-delete the alert message once the 2nd confirmation is marked as confirmed
  if (interaction.message?.deletable !== false) {
    await interaction.message?.delete().catch((e) => console.warn("[StaffAlert] Could not delete rank-up alert:", e.message));
  }
}

async function onMemberLeftConfirm1(interaction, encodedRsn) {
  const rsn = decodeName(encodedRsn);
  const supabase = getSupabase();
  const member = await findMemberByRsn(supabase, rsn);
  const lastRank = member?.confirmed_rank || member?.eligible_rank || "Bronze";
  const xp = member?.xp ?? 0;

  return interaction.update(buildMemberLeftAlertStep2(rsn, lastRank, xp, interaction.user.id));
}

async function onMemberLeftCancel(interaction, encodedRsn) {
  const rsn = decodeName(encodedRsn);
  const supabase = getSupabase();
  const member = (await findMemberByRsn(supabase, rsn)) || {
    rsn,
    confirmed_rank: "Bronze",
    eligible_rank: "Bronze",
    xp: 0,
    joined_date: "Unknown",
  };
  return interaction.update(buildMemberLeftAlertStep1(member));
}

async function onMemberLeftConfirm2(interaction, encodedRsn) {
  const rsn = decodeName(encodedRsn);

  // Same double-click guard as onRankUpConfirm2 — see claimAlertConfirmation.
  if (!claimAlertConfirmation(interaction.message?.id)) {
    return interaction.deferUpdate().catch(() => {});
  }

  await interaction.deferUpdate();

  const supabase = getSupabase();
  let memberRecord = {
    rsn,
    confirmed_rank: "Bronze",
    eligible_rank: "Bronze",
    xp: 0,
  };

  if (supabase) {
    const member = await findMemberByRsn(supabase, rsn);
    if (member) {
      // Defense in depth beyond the in-memory guard above — see the matching
      // check in onRankUpConfirm2.
      if (interaction.message?.id && member.pending_alert_message_id !== interaction.message.id) {
        return;
      }

      memberRecord = member;
      await supabase
        .from("clan_members")
        .update({
          left_confirmed: true,
          pending_alert_message_id: null,
          pending_alert_type: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", member.id);
    }
  }

  await logMemberLeftToDiscord(memberRecord, interaction.user);
  await ensureRankListMessage().catch((e) => console.warn("[RankList] refresh failed:", e.message));

  // Auto-delete the alert message once the 2nd confirmation is marked as confirmed
  if (interaction.message?.deletable !== false) {
    await interaction.message?.delete().catch((e) => console.warn("[StaffAlert] Could not delete departure alert:", e.message));
  }
}

async function handleInteraction(interaction) {
  if (!interaction.inGuild()) return;

  if (interaction.isChatInputCommand?.() && interaction.commandName === "remove-recruiter") {
    return onRemoveRecruiterSlashCommand(interaction);
  }

  if (interaction.isChatInputCommand?.() && interaction.commandName === "poll") {
    return onPollSlashCommand(interaction);
  }

  if (interaction.isChatInputCommand?.() && interaction.commandName === "repost-recap") {
    return onRepostRecapSlashCommand(interaction);
  }

  if (interaction.isButton()) {
    const [base, payload, extra] = interaction.customId.split(":");
    switch (base) {
      case ID.START:                return onStartButton(interaction);
      case ID.POLL_VOTE:            return onPollVote(interaction, payload, extra);
      case ID.POLL_CLOSE:           return onPollClose(interaction, payload);
      case ID.CONFIRM1:             return onConfirm1(interaction, payload);
      case ID.CONFIRM2:             return onConfirm2(interaction, payload);
      case ID.CANCEL:               return onCancel(interaction);
      case ID.ORIENT_LEADER:
      case ID.ORIENT_STAFF:
        return onOrientationAccept(interaction);
      case ID.RANK_LIST_REFRESH:    return onRankListRefresh(interaction);
      // Legacy — stale Rank List messages still carry the retired upload button.
      case ID.ROSTER_UPLOAD_BTN:    return onLegacyRosterUploadButton(interaction);
      case ID.WOM_SYNC_BTN:         return onWomSyncButton(interaction);
      case ID.GROWTH_RANGE_30D:     return onGrowthRangeButton(interaction, "30d");
      case ID.GROWTH_RANGE_6M:      return onGrowthRangeButton(interaction, "6m");
      case ID.GROWTH_RANGE_ALL:     return onGrowthRangeButton(interaction, "all");
      case ID.RANK_LIST_PAGE_PREV:  return onRankListPageButton(interaction, -1);
      case ID.RANK_LIST_PAGE_NEXT:  return onRankListPageButton(interaction, 1);
      case ID.RANKUP_C1:            return onRankUpConfirm1(interaction, payload, extra);
      case ID.RANKUP_C2:            return onRankUpConfirm2(interaction, payload, extra);
      case ID.RANKUP_CANCEL:        return onRankUpCancel(interaction, payload, extra);
      case ID.LEFT_C1:              return onMemberLeftConfirm1(interaction, payload);
      case ID.LEFT_C2:              return onMemberLeftConfirm2(interaction, payload);
      case ID.LEFT_CANCEL:          return onMemberLeftCancel(interaction, payload);
      case ID.TICKET_CONFIRM:       return onTicketConfirm(interaction, payload);
      case ID.TICKET_CANCEL:        return onTicketCancel(interaction);
      case ID.TICKET_CLOSE_C1:      return onTicketCloseC1(interaction);
      case ID.TICKET_CLOSE_C2:      return onTicketCloseC2(interaction);
      case ID.TICKET_CLOSE_CANCEL:  return onTicketCloseCancel(interaction);
      case ID.TICKET_ACCEPT_C1:     return onTicketAcceptC1(interaction);
      case ID.TICKET_ACCEPT_C2:     return onTicketAcceptC2(interaction);
      case ID.TICKET_ACCEPT_CANCEL: return onTicketAcceptCancel(interaction);
      case ID.TICKET_DENY_C1:       return onTicketDenyC1(interaction);
      case ID.TICKET_DENY_C2:       return onTicketDenyC2(interaction);
      case ID.TICKET_DENY_CANCEL:   return onTicketDenyCancel(interaction);
      case ID.TICKET_ALERT_ACK:     return onTicketAlertAck(interaction);
      case ID.TICKET_COMPLIMENT_TARGET:        return onTicketComplimentTarget(interaction, payload);
      case ID.TICKET_COMPLIMENT_USER_CONFIRM:  return onTicketComplimentUserConfirm(interaction, payload);
      case ID.TICKET_COMPLIMENT_USER_CANCEL:   return onTicketComplimentUserCancel(interaction);
      case ID.RECRUITMENT_UPLOAD_BTN:    return onRecruitmentUploadButton(interaction);
      case ID.RECRUITMENT_CONFIRM_BONUS: return onRecruitmentConfirmBonus(interaction, payload);
      case ID.RECRUITMENT_REMOVE_C1:     return onRecruitmentRemoveConfirm1(interaction, payload);
      case ID.RECRUITMENT_REMOVE_C2:     return onRecruitmentRemoveConfirm2(interaction, payload);
      case ID.RECRUITMENT_REMOVE_CANCEL: return onRecruitmentRemoveCancel(interaction, payload);
      case ID.RECRUITMENT_VERIFY:        return onRecruitmentVerify(interaction, payload);
      case ID.RECRUITMENT_BONUS_C1:      return onRecruitmentBonusConfirm1(interaction, payload);
      case ID.RECRUITMENT_BONUS_C2:      return onRecruitmentBonusConfirm2(interaction, payload);
      case ID.RECRUITMENT_BONUS_CANCEL:  return onRecruitmentBonusCancel(interaction, payload);
      case ID.RECRUITMENT_ALERT_C1:      return onRecruitmentAlertConfirm1(interaction, payload);
      case ID.RECRUITMENT_ALERT_C2:      return onRecruitmentAlertConfirm2(interaction, payload);
      case ID.RECRUITMENT_ALERT_CANCEL:  return onRecruitmentAlertCancel(interaction, payload);
      default:                      return;
    }
  }

  if (interaction.isStringSelectMenu?.()) {
    if (interaction.customId === ID.TICKET_SELECT) return onTicketSelect(interaction);
    return;
  }

  if (interaction.isUserSelectMenu?.()) {
    if (interaction.customId === ID.TICKET_COMPLIMENT_USER_SELECT) return onTicketComplimentUserSelect(interaction);
    return;
  }

  if (interaction.isModalSubmit()) {
    const [modalBase, modalPayload] = interaction.customId.split(":");
    if (interaction.customId === ID.MODAL) return onModalSubmit(interaction);
    if (interaction.customId === ID.TICKET_DENY_MODAL) return onTicketDenyModalSubmit(interaction);
    if (interaction.customId === ID.RECRUITMENT_INFO_MODAL) return onRecruitmentInfoModalSubmit(interaction);
    if (modalBase === ID.TICKET_COMPLIMENT_MODAL_GENERAL) return onTicketComplimentModalGeneral(interaction);
    if (modalBase === ID.TICKET_COMPLIMENT_MODAL_MEMBER) return onTicketComplimentModalMember(interaction, modalPayload);
  }
}

// ================= TWITCH LIVE ALERT =================
// Posts a no-ping "now live" announcement to the same channel as the Weekly
// Recap and Rank-Up congrats messages whenever the configured Twitch channel
// goes live. Polling-based (no public webhook endpoint required) — checks
// via Twitch's Helix API: five-minute discovery, then 15/30-minute live checks.
const TWITCH_COLOR = 0x9146ff; // Twitch brand purple
const TWITCH_EMOJI = "<:twitch:1571618429168001146>"; // custom server emoji shown next to Twitch links in live alerts

let twitchAppAccessToken = null;
let twitchAppAccessTokenExpiresAt = 0; // ms epoch

/** Fetches (and caches) an app access token for Twitch's Helix API. */
async function getTwitchAppAccessToken() {
  if (twitchAppAccessToken && Date.now() < twitchAppAccessTokenExpiresAt - 60_000) {
    return twitchAppAccessToken;
  }
  const res = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: TWITCH_CLIENT_ID,
      client_secret: TWITCH_CLIENT_SECRET,
      grant_type: "client_credentials",
    }),
  });
  if (!res.ok) throw new Error(`Twitch token request failed: ${res.status}`);
  const data = await res.json();
  twitchAppAccessToken = data.access_token;
  twitchAppAccessTokenExpiresAt = Date.now() + (Number(data.expires_in) || 0) * 1000;
  return twitchAppAccessToken;
}

/**
 * Returns `{ live: false }` or `{ live: true, id, title, gameName, userName,
 * startedAt, thumbnailUrl }` for the given Twitch username, or `null` if the
 * request couldn't be made at all (not configured, or an actual error).
 * `config.twitchStreamFetcher`, when set, replaces this entirely — same
 * test-injection pattern as `config.hiscoreFetcher` for OSRS HiScores.
 */
async function fetchTwitchLiveStatus(username) {
  if (typeof config.twitchStreamFetcher === "function") {
    return config.twitchStreamFetcher(username);
  }
  if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET || !username) return null;
  const token = await getTwitchAppAccessToken();
  const res = await fetch(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(username)}`, {
    headers: {
      "Client-Id": TWITCH_CLIENT_ID,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) throw new Error(`Twitch streams request failed: ${res.status}`);
  const data = await res.json();
  const stream = data?.data?.[0];
  if (!stream || stream.type !== "live") return { live: false };
  return {
    live: true,
    id: stream.id,
    title: stream.title || "",
    gameName: stream.game_name || "",
    userName: stream.user_name || username,
    startedAt: stream.started_at || null,
    thumbnailUrl: stream.thumbnail_url || "",
    viewerCount: typeof stream.viewer_count === "number" ? stream.viewer_count : null,
  };
}

function buildTwitchLiveAlert(stream, username) {
  const displayName = stream.userName || username;
  const url = `https://twitch.tv/${username}`;
  const embed = new EmbedBuilder()
    .setColor(TWITCH_COLOR)
    .setDescription(
      `🔴 **${displayName}** is now live on Twitch!\n` +
      `**${stream.title || "No title set"}**\n` +
      `${TWITCH_EMOJI} ${url}`
    );
  if (stream.gameName) {
    embed.addFields({ name: "Playing", value: stream.gameName, inline: true });
  }
  if (typeof stream.viewerCount === "number") {
    embed.addFields({ name: "Viewers", value: stream.viewerCount.toLocaleString(), inline: true });
  }
  if (stream.thumbnailUrl) {
    // The thumbnail URL is a template with literal {width}/{height} placeholders;
    // a cache-busting query param keeps Discord from reusing a stale preview
    // image from a previous stream.
    const thumb = stream.thumbnailUrl.replace("{width}", "640").replace("{height}", "360");
    embed.setImage(`${thumb}?t=${Date.now()}`);
  }
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

/** Posts the initial "went live" alert. Returns the sent Message object (so it can be remembered and edited later), or null if it couldn't be posted. */
async function postTwitchLiveAlert(stream, username) {
  const channel = await getClanAnnouncementsChannel();
  if (!channel) return null;
  return channel
    .send(buildTwitchLiveAlert(stream, username))
    .catch((e) => {
      console.warn("[TwitchAlert] Failed to post live alert:", e.message);
      return null;
    });
}

/**
 * Keeps an already-posted live alert current for the rest of the stream:
 * re-renders the same embed with the latest title/game/preview image and
 * edits the original message in place (no new post, no extra ping). Takes
 * the actual Message object (not a channel/message id pair) and edits it
 * directly — deliberately avoiding a re-fetch-by-id round trip, since that
 * would additionally require "Read Message History" in that channel on
 * every single poll, a permission some announcement-only channels don't
 * grant bots even though they can still post/edit their own messages fine.
 * Returns false (instead of throwing) if the message can no longer be
 * edited — e.g. a staff member deleted it — so the caller can stop trying to
 * update it for the rest of this stream session rather than retrying
 * forever.
 */
async function updateTwitchLiveAlert(message, stream, username) {
  if (!message || typeof message.edit !== "function") return false;
  return message
    .edit(buildTwitchLiveAlert(stream, username))
    .then(() => true)
    .catch((e) => {
      console.warn("[TwitchAlert] Failed to update live alert:", e.message);
      return false;
    });
}

/**
 * Scans the clan announcements channel for the bot's own most recent "is now
 * live on Twitch" post for this streamer. Used only at startup
 * (primeTwitchLiveState) to recover the in-progress alert message after a
 * restart that happened mid-stream, so updates can resume on it instead of
 * that post being stuck frozen for the rest of the broadcast. Best-effort:
 * returns null (never throws) if the channel can't be read, nothing matches
 * within the recent-message window, or the search otherwise fails.
 */
async function findExistingTwitchLiveMessage(username) {
  try {
    const channel = await getClanAnnouncementsChannel();
    if (!channel || typeof channel.messages?.fetch !== "function") return null;
    const recent = await channel.messages.fetch({ limit: 50 });
    const list = typeof recent?.values === "function" ? Array.from(recent.values()) : Array.from(recent || []);
    const marker = `twitch.tv/${String(username || "").toLowerCase()}`;
    const botId = client.user?.id;
    for (const message of list) {
      const authorId = message.author?.id;
      if (botId && authorId && authorId !== botId) continue;
      const embed = message.embeds?.[0];
      const desc = embed?.description ?? embed?.data?.description ?? "";
      if (desc.toLowerCase().includes(marker) && /is now live on twitch/i.test(desc)) {
        return message;
      }
    }
  } catch (e) {
    console.warn("[TwitchAlert] Could not search for an existing live alert message:", e.message);
  }
  return null;
}

/**
 * Pure decision logic, kept separate from the network/posting side effects
 * so it's directly unit-testable: given the previously remembered state and
 * a fresh status fetch, decides whether this is a genuinely new "went live"
 * event (as opposed to the same continuous session still being live), or —
 * for a session already alerted on — whether the EXISTING alert message
 * should instead be edited to keep its title/game/viewer count/preview
 * image current (either because one of those actually changed, or because enough time has
 * passed that the preview image deserves a refresh anyway), and what state
 * to remember for the next poll. `shouldAlert` and `shouldUpdate` are never
 * both true at once: a brand new session always posts fresh rather than
 * editing whatever the previous session left behind.
 *
 * Platform-agnostic on purpose — Twitch and Kick statuses are normalized to
 * the same `{ live, id, title, gameName, ... }` shape, so both
 * decideTwitchAlert and decideKickAlert delegate to this same core with
 * their own default `imageRefreshIntervalMs`.
 */
// Keep the highest observed count for this platform's current stream only.
function withPeakViewers(prevState, status) {
  if (!status?.live) return status;
  const sameSession = prevState.wasLive && status.id === prevState.lastAlertedStreamId;
  const counts = [status.viewerCount, sameSession ? prevState.lastViewerCount : null]
    .filter(value => typeof value === "number" && Number.isFinite(value) && value >= 0);
  return { ...status, viewerCount: counts.length ? Math.max(...counts) : null };
}

// Recover the displayed peak when startup adopts an existing alert. Old alerts
// use "Viewers" too, so no migration or database storage is needed.
function displayedViewerPeak(message, platform) {
  for (const embed of message?.embeds || []) {
    const data = embed.data || embed;
    const line = (data.description || "").split("\n").find(line => line.includes(`**${platform === "twitch" ? "Twitch" : "Kick"}:**`));
    const combined = line?.match(/— ([\d,]+) watching/);
    const field = (data.fields || []).find(field => field.name === "Viewers");
    const raw = combined?.[1] ?? field?.value;
    if (typeof raw === "string" && /^[\d,]+$/.test(raw)) {
      const count = Number(raw.replace(/,/g, ""));
      if (Number.isSafeInteger(count) && count >= 0) return count;
    }
  }
  return null;
}

function decideLiveAlert(prevState, status, opts = {}) {
  status = withPeakViewers(prevState, status);
  const now = opts.now ?? Date.now();
  const imageRefreshIntervalMs = opts.imageRefreshIntervalMs;

  if (!status || !status.live) {
    return {
      shouldAlert: false,
      shouldUpdate: false,
      nextState: {
        wasLive: false,
        lastAlertedStreamId: prevState.lastAlertedStreamId,
        lastAlertMessage: null,
        lastTitle: null,
        lastGameName: null,
        lastViewerCount: null,
        lastImageRefreshAt: 0,
      },
    };
  }

  const isNewSession = !prevState.wasLive || status.id !== prevState.lastAlertedStreamId;
  if (isNewSession) {
    return {
      shouldAlert: true,
      shouldUpdate: false,
      // The caller fills in lastAlertMessage/lastTitle/lastGameName/
      // lastImageRefreshAt once the new alert is actually posted — this
      // function has no access to the resulting message.
      nextState: {
        wasLive: true,
        lastAlertedStreamId: status.id,
        lastAlertMessage: null,
        lastTitle: null,
        lastGameName: null,
        lastViewerCount: null,
        lastImageRefreshAt: 0,
      },
    };
  }

  // Same ongoing session that was already alerted on — keep the posted
  // message current rather than leaving it frozen on whatever it said the
  // moment it was first sent.
  const titleChanged = (status.title || "") !== (prevState.lastTitle || "");
  const gameChanged = (status.gameName || "") !== (prevState.lastGameName || "");
  const viewersChanged = (status.viewerCount ?? null) !== (prevState.lastViewerCount ?? null);
  const imageDue = now - (Number(prevState.lastImageRefreshAt) || 0) >= imageRefreshIntervalMs;
  const shouldUpdate = !!prevState.lastAlertMessage && (titleChanged || gameChanged || viewersChanged || imageDue);

  return {
    shouldAlert: false,
    shouldUpdate,
    // Preserve the observed peak; the caller overwrites lastTitle/lastGameName/
    // lastImageRefreshAt once an update actually succeeds.
    nextState: { ...prevState, wasLive: true, lastViewerCount: status.viewerCount },
  };
}

/** Twitch-flavored entry point into decideLiveAlert — defaults the image refresh cadence to config.twitchImageRefreshIntervalMs, same as before this was pulled out into a shared platform-agnostic core. */
function decideTwitchAlert(prevState, status, opts = {}) {
  return decideLiveAlert(prevState, status, { imageRefreshIntervalMs: config.twitchImageRefreshIntervalMs, ...opts });
}

let twitchPollInFlight = false;

// `config.twitchStreamFetcher` (test-only) is a complete stand-in for the
// real Twitch calls, so it bypasses the "are real credentials set" guard
// below — otherwise this function could never be exercised in a test
// environment that (correctly) has no real Twitch credentials configured.
function isTwitchConfigured() {
  return typeof config.twitchStreamFetcher === "function" || !!(TWITCH_USERNAME && TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET);
}

async function checkTwitchLiveStatus() {
  if (twitchPollInFlight) return false;
  if (!isTwitchConfigured()) return false;
  twitchPollInFlight = true;
  try {
    const status = withPeakViewers(config.twitchLiveState, await fetchTwitchLiveStatus(TWITCH_USERNAME));
    const { shouldAlert, shouldUpdate, nextState } = decideTwitchAlert(config.twitchLiveState, status);

    // Combined Twitch+Kick mode: when a combined alert is already active
    // (or was lost mid-session), or both platforms are live right now, the
    // combined alert owns the announcements channel — keep this platform's
    // state current from the fresh status and let reconcileLiveAlerts()
    // handle the actual message (creating/updating/reverting the combined
    // embed as needed) instead of posting or editing a single-platform
    // alert. A genuinely new stream session clears `dead` first, so a fresh
    // session always gets a fresh combined alert even if a previous one was
    // deleted mid-stream.
    if (config.combinedLiveAlert.message || config.combinedLiveAlert.dead || (nextState.wasLive && config.kickLiveState.wasLive)) {
      if (shouldAlert) config.combinedLiveAlert.dead = false;
      config.twitchLiveState = {
        ...nextState,
        lastTitle: status?.live ? status.title || "" : null,
        lastGameName: status?.live ? status.gameName || "" : null,
        lastThumbnailUrl: status?.live ? status.thumbnailUrl || "" : "",
        lastUserName: status?.live ? status.userName || TWITCH_USERNAME : TWITCH_USERNAME,
        lastViewerCount: status?.live ? (status.viewerCount ?? null) : null,
      };
      await reconcileLiveAlerts();
      return true;
    }

    if (shouldAlert) {
      const sent = await postTwitchLiveAlert(status, TWITCH_USERNAME);
      config.twitchLiveState = {
        ...nextState,
        lastAlertMessage: sent || null,
        lastTitle: status.title || "",
        lastGameName: status.gameName || "",
        lastThumbnailUrl: status.thumbnailUrl || "",
        lastUserName: status.userName || TWITCH_USERNAME,
        lastViewerCount: status.viewerCount ?? null,
        lastImageRefreshAt: Date.now(),
      };
    } else if (shouldUpdate) {
      const updated = await updateTwitchLiveAlert(nextState.lastAlertMessage, status, TWITCH_USERNAME);
      config.twitchLiveState = updated
        ? {
            ...nextState,
            lastTitle: status.title || "",
            lastGameName: status.gameName || "",
            lastThumbnailUrl: status.thumbnailUrl || "",
            lastUserName: status.userName || TWITCH_USERNAME,
            lastViewerCount: status.viewerCount ?? null,
            lastImageRefreshAt: Date.now(),
          }
        : // The message is gone (e.g. deleted) — stop trying to update it for
          // the rest of this session rather than retrying every poll forever.
          { ...nextState, lastAlertMessage: null };
    } else {
      config.twitchLiveState = nextState;
    }
    return true;
  } catch (err) {
    console.error("[TwitchAlert] Could not check live status:", err.message);
    return false;
  } finally {
    twitchPollInFlight = false;
  }
}

/**
 * Runs once at startup to silently record whether the channel happens to
 * already be live (e.g. the bot just restarted mid-stream), WITHOUT posting
 * an alert for that in-progress stream — only a stream that goes live while
 * the bot is continuously running should ever trigger a post. It DOES try
 * to recover the existing "went live" message that's presumably already
 * sitting in the announcements channel from before the restart
 * (findExistingTwitchLiveMessage), so that stream keeps getting its
 * title/image updated instead of being left stuck exactly as it looked the
 * moment the bot restarted. `lastTitle`/`lastGameName` are deliberately left
 * unset even when the message is recovered, so the very next regular poll
 * treats the live title/game as "changed" and immediately refreshes the
 * recovered message to match reality.
 */
async function primeTwitchLiveState() {
  if (!isTwitchConfigured()) return;
  try {
    const status = await fetchTwitchLiveStatus(TWITCH_USERNAME);
    if (status?.live) {
      const existingMessage = await findExistingTwitchLiveMessage(TWITCH_USERNAME);
      // If the recovered message is actually a combined Twitch+Kick alert
      // (it carries both platforms' markers), adopt it as the combined
      // alert instead of this platform's single one — see
      // adoptCombinedAlertMessage.
      const adoptedAsCombined = !!existingMessage && isCombinedAlertMessage(existingMessage);
      if (adoptedAsCombined) adoptCombinedAlertMessage(existingMessage);
      config.twitchLiveState = {
        wasLive: true,
        lastAlertedStreamId: status.id,
        lastAlertMessage: adoptedAsCombined ? null : existingMessage,
        lastTitle: null,
        lastGameName: null,
        lastViewerCount: withPeakViewers({ wasLive: true, lastAlertedStreamId: status.id, lastViewerCount: displayedViewerPeak(existingMessage, "twitch") }, status).viewerCount,
        lastThumbnailUrl: status.thumbnailUrl || "",
        lastUserName: status.userName || TWITCH_USERNAME,
        lastImageRefreshAt: 0,
      };
      console.log(
        `[TwitchAlert] ${TWITCH_USERNAME} is already live at startup — won't alert for this in-progress stream, only the next one.` +
        (existingMessage
          ? " Found its existing live alert message, so it'll keep being kept up to date."
          : " Could not find an existing live alert message to keep updating — it'll stay as last posted until a new session starts.")
      );
    }
  } catch (err) {
    console.error("[TwitchAlert] Could not check initial live status:", err.message);
  }
}

let twitchPollScheduler = null;

function startTwitchLiveLoop() {
  if (!isTwitchConfigured()) {
    console.warn("[TwitchAlert] Credentials not fully set — live alerts disabled until configured.");
    return;
  }
  stopTwitchLiveLoop();
  twitchPollScheduler = require("./stream-poll-scheduler").createStreamPollScheduler({
    poll: checkTwitchLiveStatus,
    sessionId: () => config.twitchLiveState.wasLive ? config.twitchLiveState.lastAlertedStreamId : null,
    offlineDelayMs: config.twitchPollIntervalMs,
    onError: error => console.error("[TwitchAlert] Poll error:", error.message),
  });
  console.log("[TwitchAlert] Checks: 5 minutes until live, then 15 minutes, then every 30 minutes.");
  twitchPollScheduler.start();
}

function stopTwitchLiveLoop() {
  twitchPollScheduler?.stop();
  twitchPollScheduler = null;
}

// ================= KICK LIVE ALERT =================
// Same idea as the Twitch alert above, posted independently to the same
// channel: if the clan streams on both Twitch and Kick at once, each gets
// its own tracked "now live" message that stays updated on its own.
const KICK_COLOR = 0x53fc18; // Kick brand green
const KICK_EMOJI = "<:kick:1571618398532534382>"; // custom server emoji shown next to Kick links in live alerts

let kickAppAccessToken = null;
let kickAppAccessTokenExpiresAt = 0; // ms epoch

/** Fetches (and caches) an app access token for Kick's public API. */
async function getKickAppAccessToken() {
  if (kickAppAccessToken && Date.now() < kickAppAccessTokenExpiresAt - 60_000) {
    return kickAppAccessToken;
  }
  const res = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: KICK_CLIENT_ID,
      client_secret: KICK_CLIENT_SECRET,
      grant_type: "client_credentials",
    }),
  });
  if (!res.ok) throw new Error(`Kick token request failed: ${res.status}`);
  const data = await res.json();
  kickAppAccessToken = data.access_token;
  kickAppAccessTokenExpiresAt = Date.now() + (Number(data.expires_in) || 0) * 1000;
  return kickAppAccessToken;
}

/**
 * Returns `{ live: false }` or `{ live: true, id, title, gameName, userName,
 * startedAt, thumbnailUrl }` for the given Kick channel slug, or `null` if
 * the request couldn't be made at all (not configured, or an actual error).
 * Kick's channel endpoint has no distinct "stream session id" field like
 * Twitch does, so `id` is the stream's `start_time` instead — still unique
 * per broadcast, which is all decideLiveAlert needs it for.
 * `config.kickStreamFetcher`, when set, replaces this entirely — same
 * test-injection pattern as `config.twitchStreamFetcher`.
 */
async function fetchKickLiveStatus(username) {
  if (typeof config.kickStreamFetcher === "function") {
    return config.kickStreamFetcher(username);
  }
  if (!KICK_CLIENT_ID || !KICK_CLIENT_SECRET || !username) return null;
  const token = await getKickAppAccessToken();
  const res = await fetch(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(username)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Kick channels request failed: ${res.status}`);
  const data = await res.json();
  const channel = data?.data?.[0];
  if (!channel || !channel.stream?.is_live) return { live: false };
  return {
    live: true,
    id: channel.stream.start_time || String(channel.broadcaster_user_id || username),
    title: channel.stream_title || "",
    gameName: channel.category?.name || "",
    userName: channel.slug || username,
    startedAt: channel.stream.start_time || null,
    thumbnailUrl: channel.stream.thumbnail || "",
    viewerCount: typeof channel.stream.viewer_count === "number" ? channel.stream.viewer_count : null,
  };
}

function buildKickLiveAlert(stream, username) {
  const displayName = stream.userName || username;
  const url = `https://kick.com/${username}`;
  const embed = new EmbedBuilder()
    .setColor(KICK_COLOR)
    .setDescription(
      `🟢 **${displayName}** is now live on Kick!\n` +
      `**${stream.title || "No title set"}**\n` +
      `${KICK_EMOJI} ${url}`
    );
  if (stream.gameName) {
    embed.addFields({ name: "Playing", value: stream.gameName, inline: true });
  }
  if (typeof stream.viewerCount === "number") {
    embed.addFields({ name: "Viewers", value: stream.viewerCount.toLocaleString(), inline: true });
  }
  if (stream.thumbnailUrl) {
    // Unlike Twitch, Kick's thumbnail URL isn't a {width}/{height} template —
    // it's already a concrete image URL. Still cache-bust it so Discord
    // doesn't keep reusing a stale preview from earlier in the same stream.
    embed.setImage(`${stream.thumbnailUrl}?t=${Date.now()}`);
  }
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

/** Posts the initial "went live" alert. Returns the sent Message object (so it can be remembered and edited later), or null if it couldn't be posted. */
async function postKickLiveAlert(stream, username) {
  const channel = await getClanAnnouncementsChannel();
  if (!channel) return null;
  return channel
    .send(buildKickLiveAlert(stream, username))
    .catch((e) => {
      console.warn("[KickAlert] Failed to post live alert:", e.message);
      return null;
    });
}

/** Same approach as updateTwitchLiveAlert: edits the held Message object directly, no re-fetch-by-id. See that function's comment for why. */
async function updateKickLiveAlert(message, stream, username) {
  if (!message || typeof message.edit !== "function") return false;
  return message
    .edit(buildKickLiveAlert(stream, username))
    .then(() => true)
    .catch((e) => {
      console.warn("[KickAlert] Failed to update live alert:", e.message);
      return false;
    });
}

/** Same approach as findExistingTwitchLiveMessage, scanning for the bot's own "is now live on Kick" post instead. */
async function findExistingKickLiveMessage(username) {
  try {
    const channel = await getClanAnnouncementsChannel();
    if (!channel || typeof channel.messages?.fetch !== "function") return null;
    const recent = await channel.messages.fetch({ limit: 50 });
    const list = typeof recent?.values === "function" ? Array.from(recent.values()) : Array.from(recent || []);
    const marker = `kick.com/${String(username || "").toLowerCase()}`;
    const botId = client.user?.id;
    for (const message of list) {
      const authorId = message.author?.id;
      if (botId && authorId && authorId !== botId) continue;
      const embed = message.embeds?.[0];
      const desc = embed?.description ?? embed?.data?.description ?? "";
      // Also matches the combined Twitch+Kick alert's "is now live on
      // Twitch and Kick" header, so a combined message can be recovered
      // by either platform's startup search.
      if (desc.toLowerCase().includes(marker) && /is now live on (kick|twitch and kick)/i.test(desc)) {
        return message;
      }
    }
  } catch (e) {
    console.warn("[KickAlert] Could not search for an existing live alert message:", e.message);
  }
  return null;
}

/** Kick-flavored entry point into decideLiveAlert — defaults the image refresh cadence to config.kickImageRefreshIntervalMs. */
function decideKickAlert(prevState, status, opts = {}) {
  return decideLiveAlert(prevState, status, { imageRefreshIntervalMs: config.kickImageRefreshIntervalMs, ...opts });
}

let kickPollInFlight = false;

// `config.kickStreamFetcher` (test-only) is a complete stand-in for the real
// Kick calls, so it bypasses the "are real credentials set" guard below —
// otherwise this function could never be exercised in a test environment
// that (correctly) has no real Kick credentials configured.
function isKickConfigured() {
  return typeof config.kickStreamFetcher === "function" || !!(KICK_USERNAME && KICK_CLIENT_ID && KICK_CLIENT_SECRET);
}

async function checkKickLiveStatus() {
  if (kickPollInFlight) return false;
  if (!isKickConfigured()) return false;
  kickPollInFlight = true;
  try {
    const status = withPeakViewers(config.kickLiveState, await fetchKickLiveStatus(KICK_USERNAME));
    const { shouldAlert, shouldUpdate, nextState } = decideKickAlert(config.kickLiveState, status);

    // Combined Twitch+Kick mode — same handoff as checkTwitchLiveStatus:
    // when a combined alert is active (or was lost mid-session), or both
    // platforms are live right now, keep this platform's state current and
    // let reconcileLiveAlerts() own the actual message.
    if (config.combinedLiveAlert.message || config.combinedLiveAlert.dead || (nextState.wasLive && config.twitchLiveState.wasLive)) {
      if (shouldAlert) config.combinedLiveAlert.dead = false;
      config.kickLiveState = {
        ...nextState,
        lastTitle: status?.live ? status.title || "" : null,
        lastGameName: status?.live ? status.gameName || "" : null,
        lastThumbnailUrl: status?.live ? status.thumbnailUrl || "" : "",
        lastUserName: status?.live ? status.userName || KICK_USERNAME : KICK_USERNAME,
        lastViewerCount: status?.live ? (status.viewerCount ?? null) : null,
      };
      await reconcileLiveAlerts();
      return true;
    }

    if (shouldAlert) {
      const sent = await postKickLiveAlert(status, KICK_USERNAME);
      config.kickLiveState = {
        ...nextState,
        lastAlertMessage: sent || null,
        lastTitle: status.title || "",
        lastGameName: status.gameName || "",
        lastThumbnailUrl: status.thumbnailUrl || "",
        lastUserName: status.userName || KICK_USERNAME,
        lastViewerCount: status.viewerCount ?? null,
        lastImageRefreshAt: Date.now(),
      };
    } else if (shouldUpdate) {
      const updated = await updateKickLiveAlert(nextState.lastAlertMessage, status, KICK_USERNAME);
      config.kickLiveState = updated
        ? {
            ...nextState,
            lastTitle: status.title || "",
            lastGameName: status.gameName || "",
            lastThumbnailUrl: status.thumbnailUrl || "",
            lastUserName: status.userName || KICK_USERNAME,
            lastViewerCount: status.viewerCount ?? null,
            lastImageRefreshAt: Date.now(),
          }
        : // The message is gone (e.g. deleted) — stop trying to update it for
          // the rest of this session rather than retrying every poll forever.
          { ...nextState, lastAlertMessage: null };
    } else {
      config.kickLiveState = nextState;
    }
    return true;
  } catch (err) {
    console.error("[KickAlert] Could not check live status:", err.message);
    return false;
  } finally {
    kickPollInFlight = false;
  }
}

/** Same approach as primeTwitchLiveState — see that function's comment for the full explanation. */
async function primeKickLiveState() {
  if (!isKickConfigured()) return;
  try {
    const status = await fetchKickLiveStatus(KICK_USERNAME);
    if (status?.live) {
      const existingMessage = await findExistingKickLiveMessage(KICK_USERNAME);
      // Same combined-alert adoption as primeTwitchLiveState — if the
      // recovered message is a combined Twitch+Kick alert, it belongs to
      // the combined state, not this platform's single one.
      const adoptedAsCombined = !!existingMessage && isCombinedAlertMessage(existingMessage);
      if (adoptedAsCombined) adoptCombinedAlertMessage(existingMessage);
      config.kickLiveState = {
        wasLive: true,
        lastAlertedStreamId: status.id,
        lastAlertMessage: adoptedAsCombined ? null : existingMessage,
        lastTitle: null,
        lastGameName: null,
        lastViewerCount: withPeakViewers({ wasLive: true, lastAlertedStreamId: status.id, lastViewerCount: displayedViewerPeak(existingMessage, "kick") }, status).viewerCount,
        lastThumbnailUrl: status.thumbnailUrl || "",
        lastUserName: status.userName || KICK_USERNAME,
        lastImageRefreshAt: 0,
      };
      console.log(
        `[KickAlert] ${KICK_USERNAME} is already live at startup — won't alert for this in-progress stream, only the next one.` +
        (existingMessage
          ? " Found its existing live alert message, so it'll keep being kept up to date."
          : " Could not find an existing live alert message to keep updating — it'll stay as last posted until a new session starts.")
      );
    }
  } catch (err) {
    console.error("[KickAlert] Could not check initial live status:", err.message);
  }
}

let kickPollScheduler = null;

function startKickLiveLoop() {
  if (!isKickConfigured()) {
    console.warn("[KickAlert] Credentials not fully set — live alerts disabled until configured.");
    return;
  }
  stopKickLiveLoop();
  kickPollScheduler = require("./stream-poll-scheduler").createStreamPollScheduler({
    poll: checkKickLiveStatus,
    sessionId: () => config.kickLiveState.wasLive ? config.kickLiveState.lastAlertedStreamId : null,
    offlineDelayMs: config.kickPollIntervalMs,
    onError: error => console.error("[KickAlert] Poll error:", error.message),
  });
  console.log("[KickAlert] Checks: 5 minutes until live, then 15 minutes, then every 30 minutes.");
  kickPollScheduler.start();
}

function stopKickLiveLoop() {
  kickPollScheduler?.stop();
  kickPollScheduler = null;
}

// ================= COMBINED TWITCH + KICK LIVE ALERT =================
// When the clan is live on BOTH Twitch and Kick at the same time, the two
// single-platform alerts are replaced by ONE merged embed: it names both
// channels, links to both, and shows a single preview image (from whichever
// platform went live first). When one of the two streams ends, the combined
// message is edited back down into a single-platform alert for whichever
// platform is still live. reconcileLiveAlerts() is the single place that
// enforces this, called from both platforms' poll checks whenever a combined
// alert is active or both platforms are live.

/**
 * Builds the merged "live on both" embed. `firstPlatform` ("twitch" | "kick")
 * is whichever platform went live first — it provides the embed's color and
 * the single preview image. The description deliberately contains BOTH
 * platforms' "is now live on ..." phrasing and channel URLs, so the existing
 * per-platform startup recovery searches (findExistingTwitchLiveMessage /
 * findExistingKickLiveMessage) can both find this message after a restart.
 */
function buildCombinedLiveAlert(firstPlatform) {
  const twitchState = config.twitchLiveState;
  const kickState = config.kickLiveState;
  const twitchUser = twitchState.lastUserName || TWITCH_USERNAME;
  const kickUser = kickState.lastUserName || KICK_USERNAME;
  const firstIsTwitch = firstPlatform !== "kick";
  // Say the name once when it's the same on both platforms ("is now live
  // on Twitch and Kick"); only fall back to naming both when they differ.
  // NOTE: both header variants must keep matching the per-platform
  // recovery searches (findExistingTwitchLiveMessage /
  // findExistingKickLiveMessage) — see the regexes there.
  const sameName = String(twitchUser).toLowerCase() === String(kickUser).toLowerCase();
  const header = sameName
    ? `🔴 **${twitchUser}** is now live on Twitch and Kick!`
    : `🔴 **${twitchUser}** is now live on Twitch and **${kickUser}** is now live on Kick!`;
  const twitchViewers = typeof twitchState.lastViewerCount === "number" ? ` — ${twitchState.lastViewerCount.toLocaleString()} watching` : "";
  const kickViewers = typeof kickState.lastViewerCount === "number" ? ` — ${kickState.lastViewerCount.toLocaleString()} watching` : "";
  const embed = new EmbedBuilder()
    .setColor(firstIsTwitch ? TWITCH_COLOR : KICK_COLOR)
    .setDescription(
      `${header}\n\n` +
      `🟣 **Twitch:** ${twitchState.lastTitle || "No title set"}${twitchViewers}\n` +
      `${TWITCH_EMOJI} https://twitch.tv/${TWITCH_USERNAME}\n\n` +
      `🟢 **Kick:** ${kickState.lastTitle || "No title set"}${kickViewers}\n` +
      `${KICK_EMOJI} https://kick.com/${KICK_USERNAME}`
    );
  if (twitchState.lastGameName) {
    embed.addFields({ name: "Twitch — Playing", value: twitchState.lastGameName, inline: true });
  }
  if (kickState.lastGameName) {
    embed.addFields({ name: "Kick — Playing", value: kickState.lastGameName, inline: true });
  }
  // Only one preview image: the first platform's. Twitch's thumbnail URL is
  // a {width}/{height} template; Kick's is already concrete — same handling
  // as the single-platform builders.
  const imageState = firstIsTwitch ? twitchState : kickState;
  if (imageState.lastThumbnailUrl) {
    const thumb = firstIsTwitch
      ? imageState.lastThumbnailUrl.replace("{width}", "640").replace("{height}", "360")
      : imageState.lastThumbnailUrl;
    embed.setImage(`${thumb}?t=${Date.now()}`);
  }
  // The footer lists the platforms in go-live order — prime uses it to
  // recover which platform went live first after a restart.
  embed.setFooter({ text: firstIsTwitch ? "Streaming on Twitch and Kick" : "Streaming on Kick and Twitch" });
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

/** Posts the merged "live on both" alert. Returns the sent Message object, or null if it couldn't be posted. */
async function postCombinedLiveAlert(firstPlatform) {
  const channel = await getClanAnnouncementsChannel();
  if (!channel) return null;
  return channel
    .send(buildCombinedLiveAlert(firstPlatform))
    .catch((e) => {
      console.warn("[CombinedAlert] Failed to post combined live alert:", e.message);
      return null;
    });
}

/** Edits the combined alert in place with the latest titles/games/image. Returns false (instead of throwing) if the message can no longer be edited. */
async function updateCombinedLiveAlert() {
  const combined = config.combinedLiveAlert;
  if (!combined.message || typeof combined.message.edit !== "function") return false;
  return combined.message
    .edit(buildCombinedLiveAlert(combined.imagePlatform))
    .then(() => true)
    .catch((e) => {
      console.warn("[CombinedAlert] Failed to update combined live alert:", e.message);
      return false;
    });
}

/** Deletes any single-platform alert messages currently on file (used when a combined alert takes over). Best-effort: never throws. */
async function deleteSingleLiveAlertMessages() {
  const seen = new Set();
  for (const state of [config.twitchLiveState, config.kickLiveState]) {
    const message = state.lastAlertMessage;
    if (!message || seen.has(message) || typeof message.delete !== "function") continue;
    seen.add(message);
    await message.delete().catch((e) => {
      console.warn("[CombinedAlert] Failed to delete single-platform live alert:", e.message);
    });
  }
}

/** Snapshots what the combined message currently shows, so the next reconcile only edits it when something actually changed. */
function snapshotCombinedState() {
  const combined = config.combinedLiveAlert;
  combined.lastEditAt = Date.now();
  combined.lastTwitchTitle = config.twitchLiveState.lastTitle || null;
  combined.lastTwitchGame = config.twitchLiveState.lastGameName || null;
  combined.lastTwitchStreamId = config.twitchLiveState.lastAlertedStreamId || null;
  combined.lastKickTitle = config.kickLiveState.lastTitle || null;
  combined.lastKickGame = config.kickLiveState.lastGameName || null;
  combined.lastKickStreamId = config.kickLiveState.lastAlertedStreamId || null;
  combined.lastTwitchViewerCount = config.twitchLiveState.lastViewerCount ?? null;
  combined.lastKickViewerCount = config.kickLiveState.lastViewerCount ?? null;
}

/** Clears all combined-alert tracking. Any combined message already posted stays in the channel as a historical record, same as single-platform alerts do when a stream ends. */
function resetCombinedState() {
  const combined = config.combinedLiveAlert;
  combined.message = null;
  combined.imagePlatform = null;
  combined.dead = false;
  combined.lastEditAt = 0;
  combined.lastTwitchTitle = null;
  combined.lastTwitchGame = null;
  combined.lastTwitchStreamId = null;
  combined.lastKickTitle = null;
  combined.lastKickGame = null;
  combined.lastKickStreamId = null;
  combined.lastTwitchViewerCount = null;
  combined.lastKickViewerCount = null;
}

/**
 * Both platforms are live and no combined alert exists yet: post the merged
 * alert, then remove the now-redundant single-platform alerts. The combined
 * alert is posted FIRST and the singles only deleted once it's actually up,
 * so there's never a moment with no live alert in the channel if the post
 * fails.
 */
async function createCombinedLiveAlert() {
  const combined = config.combinedLiveAlert;
  // Whichever platform was already live (it has a single-platform alert on
  // file) went live first, so its preview image is the one the combined
  // embed shows. If neither has one yet (e.g. both went live while the bot
  // was down), default to Twitch.
  const firstPlatform = config.twitchLiveState.lastAlertMessage
    ? "twitch"
    : config.kickLiveState.lastAlertMessage
      ? "kick"
      : "twitch";
  const sent = await postCombinedLiveAlert(firstPlatform);
  if (!sent) return;
  await deleteSingleLiveAlertMessages();
  combined.message = sent;
  combined.imagePlatform = firstPlatform;
  combined.dead = false;
  snapshotCombinedState();
  config.twitchLiveState = { ...config.twitchLiveState, lastAlertMessage: null };
  config.kickLiveState = { ...config.kickLiveState, lastAlertMessage: null };
}

/** Edits the combined alert only when a title/game/stream changed, or the preview image is due a refresh (same cadence as the single-platform alerts). */
async function updateCombinedLiveAlertIfNeeded() {
  const combined = config.combinedLiveAlert;
  const twitchState = config.twitchLiveState;
  const kickState = config.kickLiveState;
  const contentChanged =
    (twitchState.lastViewerCount ?? null) !== (combined.lastTwitchViewerCount ?? null) ||
    (kickState.lastViewerCount ?? null) !== (combined.lastKickViewerCount ?? null) ||
    (twitchState.lastTitle || "") !== (combined.lastTwitchTitle || "") ||
    (twitchState.lastGameName || "") !== (combined.lastTwitchGame || "") ||
    (twitchState.lastAlertedStreamId || "") !== (combined.lastTwitchStreamId || "") ||
    (kickState.lastTitle || "") !== (combined.lastKickTitle || "") ||
    (kickState.lastGameName || "") !== (combined.lastKickGame || "") ||
    (kickState.lastAlertedStreamId || "") !== (combined.lastKickStreamId || "");
  const imageRefreshIntervalMs =
    combined.imagePlatform === "kick" ? config.kickImageRefreshIntervalMs : config.twitchImageRefreshIntervalMs;
  const imageDue = Date.now() - (combined.lastEditAt || 0) >= imageRefreshIntervalMs;
  if (!contentChanged && !imageDue) return;
  const updated = await updateCombinedLiveAlert();
  if (updated) {
    snapshotCombinedState();
  } else {
    // The combined message is gone (e.g. deleted) — stop tracking it and
    // don't repost for the rest of this combined session, mirroring how the
    // single-platform alerts stop updating a vanished message.
    combined.dead = true;
    combined.message = null;
    combined.imagePlatform = null;
  }
}

/**
 * One of the two streams ended while a combined alert was up: edit that same
 * message back down into a single-platform alert for whichever platform is
 * still live (no new post), and hand the message over to that platform's
 * state so its title/image updates resume on it.
 */
async function revertCombinedToSingleAlert(survivorPlatform) {
  const combined = config.combinedLiveAlert;
  const survivorState = survivorPlatform === "twitch" ? config.twitchLiveState : config.kickLiveState;
  const endedState = survivorPlatform === "twitch" ? config.kickLiveState : config.twitchLiveState;
  const username = survivorPlatform === "twitch" ? TWITCH_USERNAME : KICK_USERNAME;
  const buildAlert = survivorPlatform === "twitch" ? buildTwitchLiveAlert : buildKickLiveAlert;
  const stream = {
    viewerCount: survivorState.lastViewerCount ?? null,
    userName: survivorState.lastUserName || username,
    title: survivorState.lastTitle || "",
    gameName: survivorState.lastGameName || "",
    thumbnailUrl: survivorState.lastThumbnailUrl || "",
  };
  const updated =
    combined.message && typeof combined.message.edit === "function"
      ? await combined.message
          .edit(buildAlert(stream, username))
          .then(() => true)
          .catch((e) => {
            console.warn("[CombinedAlert] Failed to revert combined live alert to a single-platform alert:", e.message);
            return false;
          })
      : false;
  // Either way, that message (or its absence) is now this platform's single
  // alert — adopt it so updates resume on it.
  survivorState.lastAlertMessage = updated ? combined.message : null;
  survivorState.lastImageRefreshAt = Date.now();
  endedState.lastAlertMessage = null;
  resetCombinedState();
}

let combinedReconcileInFlight = false;

/**
 * Enforces the combined-alert invariant after either platform's poll:
 * both live -> exactly one combined alert (created/updated as needed);
 * exactly one live -> any combined alert is edited back down to that
 * platform's single alert; neither live -> combined tracking is cleared
 * (the posted message stays as a historical record).
 */
async function reconcileLiveAlerts() {
  // Both platforms' polls can land at the same moment — never let two
  // reconciles interleave (e.g. double-posting a combined alert). A skipped
  // reconcile is harmless: the next poll (within one poll interval) runs it
  // again and converges.
  if (combinedReconcileInFlight) return;
  combinedReconcileInFlight = true;
  try {
    const twitchLive = !!config.twitchLiveState.wasLive;
    const kickLive = !!config.kickLiveState.wasLive;
    const combined = config.combinedLiveAlert;

    if (twitchLive && kickLive) {
      if (combined.dead) return; // combined alert vanished mid-session — don't repost
      if (!combined.message) {
        await createCombinedLiveAlert();
      } else {
        await updateCombinedLiveAlertIfNeeded();
      }
      return;
    }

    if (combined.message && (twitchLive || kickLive)) {
      await revertCombinedToSingleAlert(twitchLive ? "twitch" : "kick");
      return;
    }

    resetCombinedState();
  } finally {
    combinedReconcileInFlight = false;
  }
}

/** True if the given message is a combined Twitch+Kick alert (its embed carries both platforms' channel markers). */
function isCombinedAlertMessage(message) {
  if (!message || !TWITCH_USERNAME || !KICK_USERNAME) return false;
  const embed = message.embeds?.[0];
  const desc = (embed?.description ?? embed?.data?.description ?? "").toLowerCase();
  return (
    desc.includes(`twitch.tv/${String(TWITCH_USERNAME).toLowerCase()}`) &&
    desc.includes(`kick.com/${String(KICK_USERNAME).toLowerCase()}`)
  );
}

/**
 * Adopts a recovered combined alert message at startup (called from the
 * prime functions). No-op if one was already adopted by the other platform's
 * prime — both primes find the same message.
 */
function adoptCombinedAlertMessage(message) {
  const combined = config.combinedLiveAlert;
  if (combined.message) return;
  combined.message = message;
  combined.dead = false;
  // The footer lists the platforms in go-live order ("Streaming on Twitch
  // and Kick" vs "Streaming on Kick and Twitch") — recover which platform
  // went live first so the combined embed keeps showing its preview image.
  const embed = message.embeds?.[0];
  const footerText = embed?.footer?.text ?? embed?.data?.footer?.text ?? "";
  combined.imagePlatform = /^streaming on kick/i.test(footerText) ? "kick" : "twitch";
  combined.lastEditAt = 0;
  combined.lastTwitchTitle = null;
  combined.lastTwitchGame = null;
  combined.lastTwitchStreamId = null;
  combined.lastKickTitle = null;
  combined.lastKickGame = null;
  combined.lastKickStreamId = null;
  combined.lastTwitchViewerCount = null;
  combined.lastKickViewerCount = null;
}

// ================= WIRING =================
client.on(Events.ChannelUpdate, (oldChannel, newChannel) => {
  if (!newChannel.guild || !manualPermissionGuard) return;
  const fingerprint = channel => JSON.stringify([...(channel.permissionOverwrites?.cache?.values() || [])]
    .map(ow => [ow.id, String(ow.allow.bitfield), String(ow.deny.bitfield)]).sort((a, b) => a[0].localeCompare(b[0])));
  if (fingerprint(oldChannel) !== fingerprint(newChannel)) manualPermissionGuard.invalidate(newChannel.guild.id);
});
client.on(Events.GuildAuditLogEntryCreate, (entry, guild) => {
  manualPermissionGuard?.onAudit(entry, guild);
});
client.once(Events.ClientReady, async () => {
  manualPermissionGuard = require("./manual-channel-permissions").createManualPermissionGuard({
    ownerId: SERVER_LOGS_OWNER_USER_ID,
    file: require("node:path").join(__dirname, "data", "manual-channel-permissions.json"),
  });
  for (const guild of client.guilds.cache.values()) manualPermissionGuard.initialize(guild.id);
  console.log(`[Heimdall] Logged in as ${client.user.tag}`);
  for (const guild of client.guilds.cache.values()) await cleanupExcludedChannelOverwrites(guild);
  require("./staff-directory").startStaffDirectory(client, { getSupabase });
  // Manual roster uploads were retired in favor of the Wise Old Man sync —
  // remove the leftover /upload-roster command so nobody keeps trying it.
  try {
    await removeLegacyUploadRosterCommand();
  } catch (err) {
    console.error("[WomSync] Could not remove the legacy /upload-roster command:", err.message);
  }
  try {
    await registerRemoveRecruiterCommand();
  } catch (err) {
    console.error("[RecruitmentDrive] registerRemoveRecruiterCommand failed:", err.message);
  }
  try {
    await registerPollCommand();
  } catch (err) {
    console.error("[Poll] registerPollCommand failed:", err.message);
  }
  try {
    await registerRepostRecapCommand();
  } catch (err) {
    console.error("[WeeklyRecap] registerRepostRecapCommand failed:", err.message);
  }
  try {
    await ensurePermanentMessage();
  } catch (err) {
    console.error("[Onboarding] ensurePermanentMessage failed:", err.message);
  }
  try {
    await ensureOrientationMessage();
  } catch (err) {
    console.error("[Orientation] ensureOrientationMessage failed:", err.message);
  }
  try {
    await ensureTicketPanelMessage();
  } catch (err) {
    console.error("[Tickets] ensureTicketPanelMessage failed:", err.message);
  }
  try {
    await scanExistingTempVoiceChannels();
  } catch (err) {
    console.error("[OsrsVoice] scanExistingTempVoiceChannels failed:", err.message);
  }
  try {
    if (getSupabase()) {
      await syncClanRanks();
    } else {
      await ensureRankListMessage();
    }
  } catch (err) {
    console.error("[RankSync] Initial ranking sync failed:", err.message);
  }
  try {
    startRankingSyncLoop();
  } catch (err) {
    console.error("[RankSync] startRankingSyncLoop failed:", err.message);
  }
  try {
    await syncWeeklyEvents(new Date(), { forcePoll: true });
    startWeeklyEventsLoop();
  } catch (err) {
    console.error("[WeeklyEvents] Initial sync failed:", err.message);
  }
  try {
    const initialRecapWindow = findMostRecentCompletedRecapWindow(new Date());
    if (initialRecapWindow) {
      lastFiredRecapWeekKey = initialRecapWindow.weekKey;
      await runWeeklyRecap(initialRecapWindow, new Date());
    }
    startWeeklyRecapLoop();
  } catch (err) {
    console.error("[WeeklyRecap] Initial check failed:", err.message);
  }
  try {
    await ensureRecruitmentDriveMessages();
    startRecruitmentDriveLoop();
  } catch (err) {
    console.error("[RecruitmentDrive] Initial setup failed:", err.message);
  }
  try {
    await runServerPrivacySync();
    startServerPrivacyLoop();
  } catch (err) {
    console.error("[ServerPrivacy] Initial sync failed:", err.message);
  }
  try {
    await primeTwitchLiveState();
    startTwitchLiveLoop();
  } catch (err) {
    console.error("[TwitchAlert] Initial setup failed:", err.message);
  }
  try {
    await primeKickLiveState();
    startKickLiveLoop();
  } catch (err) {
    console.error("[KickAlert] Initial setup failed:", err.message);
  }
});

client.on(Events.GuildMemberAdd, (member) => {
  handleMemberAdd(member).catch((e) => console.error("[Join] handler error:", e.message));
});

client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
  handleMemberUpdate(oldMember, newMember).catch((e) => console.error("[Update] handler error:", e.message));
});

client.on(Events.GuildMemberRemove, (member) => {
  handleMemberRemove(member).catch((e) => console.error("[Leave] handler error:", e.message));
});

client.on(Events.MessageCreate, (message) => {
  handleMessageCreate(message).catch((e) => console.error("[Message] handler error:", e.message));
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  handleVoiceStateUpdate(oldState, newState).catch((e) => console.error("[OsrsVoice] VoiceStateUpdate error:", e.message));
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    await handleInteraction(interaction);
  } catch (err) {
    console.error("[Interaction] error:", err);
    const msg = { content: "Something went wrong. Please try again.", flags: MessageFlags.Ephemeral };
    try {
      if (interaction.replied || interaction.deferred) await interaction.followUp(msg);
      else await interaction.reply(msg);
    } catch {}
  }
});

client.on(Events.Error, (err) => console.error("[Client] error:", err.message));
process.on("unhandledRejection", (err) => console.error("[Process] unhandledRejection:", err));

// Only log in when run directly (lets the file be required for testing).
if (require.main === module) {
  if (!BOT_TOKEN) {
    console.error("[Heimdall] BOT_TOKEN is not set.");
    process.exit(1);
  }
  client.login(BOT_TOKEN).catch((err) => {
    console.error("[Heimdall] Login failed:", err.message);
    process.exit(1);
  });
}

module.exports = {
  client,
  COLOR,
  validateRsn,
  encodeName,
  decodeName,
  moveClanXpOnRename,
  clearObsoleteStaffAlert,
  handleMemberAdd,
  handleMemberUpdate,
  handleMemberRemove,
  config,
  handleInteraction,
  ensurePermanentMessage,
  ensureOrientationMessage,
  buildOrientationMessage,
  isManagedTempVoiceChannel,
  getNextOsrsVoiceChannelNumber,
  createOsrsVoiceChannel,
  handleVoiceStateUpdate,
  osrsVoiceCreationInFlight,
  scheduleTempVoiceDeletion,
  clearTempVoiceTimer,
  scanExistingTempVoiceChannels,
  deletePingsFor,
  // Ticketing system exports
  TICKET_CONTACT_CHANNEL_ID,
  TICKET_CATEGORY_ID,
  TICKET_TRANSCRIPT_CHANNEL_ID,
  TICKET_CLOSE_DELETE_DELAY_MS,
  TICKET_TYPES,
  TICKET_TYPE_ORDER,
  STAFF_APPLICATION_QUESTIONS,
  encodeTicketTopic,
  decodeTicketTopic,
  buildTicketChannelName,
  buildTicketPermissionOverwrites,
  buildTicketPanelMessage,
  ensureTicketPanelMessage,
  buildTicketOpeningMessage,
  buildChannelTranscript,
  finalizeTicketClosure,
  isTicketParticipant,
  isTicketDecisionMaker,
  findOpenTicketChannel,
  onTicketSelect,
  onTicketConfirm,
  onTicketCancel,
  onTicketCloseC1,
  onTicketCloseC2,
  onTicketCloseCancel,
  onTicketAcceptC1,
  onTicketAcceptC2,
  onTicketAcceptCancel,
  onTicketDenyC1,
  onTicketDenyC2,
  onTicketDenyCancel,
  onTicketDenyModalSubmit,
  onTicketAlertAck,
  // Give Compliment sub-flow exports
  onComplimentTypeSelected,
  buildComplimentModal,
  onTicketComplimentTarget,
  onTicketComplimentUserSelect,
  onTicketComplimentUserCancel,
  onTicketComplimentUserConfirm,
  onTicketComplimentModalGeneral,
  onTicketComplimentModalMember,
  buildComplimentChannelName,
  buildComplimentPermissionOverwrites,
  buildComplimentEmbed,
  createComplimentTicket,
  // Ranking system exports
  CLAN_CREATION_DATE,
  RANK_TIERS,
  WEEKLY_BASE_XP,
  MONTHLY_BASE_XP,
  YEARLY_BASE_XP,
  parseJoinedDate,
  getRankForXp,
  getRankIndex,
  getRankEmoji,
  formatRankName,
  getNextRankTier,
  getTotalRankXp,
  getTenureRankXp,
  buildRankProgressBar,
  formatRankProgress,
  consumePendingRankXp,
  calculateTenureProgression,
  buildGrowthSeries,
  filterAndDownsampleGrowth,
  renderGrowthChartPng,
  buildGrowthChartEmbedAndAttachment,
  syncGrowthHistoryToSupabase,
  buildRankListPayload,
  getDiscordDisplayNameSet,
  buildRankUpAlertStep1,
  buildRankUpAlertStep2,
  buildRankUpCongratsAnnouncement,
  postRankUpCongratsAnnouncement,
  onRankUpConfirm2,
  claimAlertConfirmation,
  buildMemberLeftAlertStep1,
  buildMemberLeftAlertStep2,
  onMemberLeftConfirm2,
  ensureRankListMessage,
  onGrowthRangeButton,
  onRankListPageButton,
  syncClanRanks,
  isRankSyncDue,
  startRankingSyncLoop,
  WOM_GROUP_ID,
  WOM_API_BASE,
  STAFF_ANOMALY_PING_USER_ID,
  mapWomGroupDetailsToRows,
  fetchWomGroupDetails,
  reconcileClanMembers,
  syncWomMirror,
  syncWomRoster,
  recordWomNameHistory,
  syncClanMemberNicknames,
  reportNicknameSyncToStaff,
  rewritePendingXpOnRename,
  syncHonourMarksRsnForRename,
  resolveGuildMemberForNickname,
  resolveNicknameSyncGuild,
  NICKNAME_SYNC_MAX_PER_PASS,
  buildWomSyncResultEmbed,
  onWomSyncButton,
  onLegacyRosterUploadButton,
  canSyncWomRoster,
  handleMessageCreate,
  ID,
  UNVERIFIED_ROLE_ID,
  CLAN_MEMBER_ROLE_ID,
  OSRS_ROLE_ID,
  ONBOARDING_CHANNEL_ID,
  ORIENTATION_CHANNEL_ID,
  OWNER_ROLE_ID,
  CO_OWNER_ROLE_ID,
  LEADER_ROLE_ID,
  STAFF_MANAGE_ROLE_IDS,
  STAFF_ROLE_ID,
  JR_STAFF_ROLE_ID,
  VERIFIED_LEADER_ROLE_ID,
  VERIFIED_STAFF_ROLE_ID,
  STAFF_ALERT_CHANNEL_ID,
  RANK_LIST_CHANNEL_ID,
  RANK_LOG_CHANNEL_ID,
  OSRS_VOICE_HUB_CHANNEL_ID,
  OSRS_VOICE_CATEGORY_ID,
  OSRS_VOICE_PREFIX,
  OSRS_VOICE_EMPTY_TIMEOUT_MS,
  OSRS_VOICE_INITIAL_EMPTY_TIMEOUT_MS,
  // Weekly Events exports
  WEEKLY_EVENTS_CHANNEL_ID,
  WEEKLY_EVENT_POLL_INTERVAL_MS,
  WEEKLY_EVENTS_ANCHOR_ISO,
  FRACTURED_ARCHIVES_UNLOCK_DATE,
  OSRS_SKILLS,
  OSRS_BOSSES,
  getEligibleBosses,
  pickWeeklyEventTarget,
  getWeeklyEventSchedule,
  fetchPlayerHiscores,
  extractHiscoreMetric,
  pollWeeklyEventHiscores,
  buildSotwEmbedPayload,
  buildBotwEmbedPayload,
  ensureWeeklyEventsMessages,
  syncWeeklyEvents,
  startWeeklyEventsLoop,
  // Weekly Recap exports
  WEEKLY_RECAP_CHANNEL_ID,
  WEEKLY_RECAP_HOUR,
  WEEKLY_RECAP_ANCHOR_DATE,
  RAID_NAMES,
  RAID_BOSS_ENTRIES,
  OSRS_MINIGAMES,
  PVM_BOSS_ENTRIES,
  getRecapWindowByIndex,
  findMostRecentCompletedRecapWindow,
  extractMemberHiscoreSnapshot,
  sumSkillGain,
  sumActivityGain,
  computeHonourMarksLeaderboard,
  getServerNicknameMap,
  accumulateRecapGains,
  newRecapAccumulator,
  repostWeeklyRecap,
  registerRepostRecapCommand,
  onRepostRecapSlashCommand,
  buildWeeklyRecapEmbed,
  buildBaselineAnnouncementEmbed,
  runWeeklyRecap,
  startWeeklyRecapLoop,
  // Recruitment Drive exports
  RECRUITMENT_DRIVE_CHANNEL_ID,
  BOND_EMOJI,
  RECRUITMENT_DRIVE_FIRST_PRIZE_TEXT,
  RECRUITMENT_DRIVE_SECOND_PRIZE_TEXT,
  getRecruitmentDrivePlacements,
  RECRUITMENT_DRIVE_START_MS,
  RECRUITMENT_DRIVE_END_MS,
  RECRUITMENT_UPLOAD_WINDOW_MS,
  RECRUITMENT_STAFF_ROLE_IDS,
  getRecruitmentDrivePhase,
  buildRecruitmentDriveEmbed,
  buildRecruitmentLeaderboardEmbed,
  getRecruitmentStandings,
  getOrCreateRecruitmentThread,
  getNextRecruitmentScreenshotNumber,
  recordRecruitmentSubmission,
  getRecruitmentSubmissionById,
  attachRecruitmentSubmissionMessageId,
  markRecruitmentBonusAwarded,
  ensureRecruitmentDriveMessages,
  refreshRecruitmentLeaderboard,
  postRecruitmentDriveFinalResults,
  onRecruitmentUploadButton,
  onRecruitmentInfoModalSubmit,
  buildRecruitmentInfoModal,
  onRecruitmentConfirmBonus,
  handleRecruitmentDriveMessage,
  pendingRecruitmentUploads,
  recruitmentMemoryStore,
  canManageRecruitmentDrive,
  removeRecruiterFromDrive,
  buildRecruitmentRemoveStep1Embed,
  buildRecruitmentRemoveStep2Embed,
  getRecruitmentStatsFor,
  onRemoveRecruiterSlashCommand,
  onRecruitmentRemoveConfirm1,
  onRecruitmentRemoveConfirm2,
  onRecruitmentRemoveCancel,
  registerRemoveRecruiterCommand,
  registerPollCommand,
  onPollSlashCommand,
  onPollVote,
  onPollClose,
  parsePollOptions,
  parsePollDuration,
  buildPollEmbed,
  buildPollComponents,
  pollTotalVotes,
  canCreatePoll,
  activePolls,
  markRecruitmentSubmissionVerified,
  setRecruitmentSubmissionAlertMessageId,
  buildRecruitmentSubmissionComponents,
  onRecruitmentVerify,
  onRecruitmentBonusConfirm1,
  onRecruitmentBonusConfirm2,
  onRecruitmentBonusCancel,
  buildRecruitmentScreenshotAlertStep1,
  buildRecruitmentScreenshotAlertStep2,
  ensureRecruitmentScreenshotAlert,
  recruitmentSubmissionJumpUrl,
  onRecruitmentAlertConfirm1,
  onRecruitmentAlertConfirm2,
  onRecruitmentAlertCancel,
  // Twitch Live Alert exports
  fetchTwitchLiveStatus,
  buildTwitchLiveAlert,
  postTwitchLiveAlert,
  updateTwitchLiveAlert,
  findExistingTwitchLiveMessage,
  decideLiveAlert,
  decideTwitchAlert,
  checkTwitchLiveStatus,
  primeTwitchLiveState,
  startTwitchLiveLoop,
  stopTwitchLiveLoop,
  fetchKickLiveStatus,
  buildKickLiveAlert,
  postKickLiveAlert,
  updateKickLiveAlert,
  findExistingKickLiveMessage,
  decideKickAlert,
  checkKickLiveStatus,
  primeKickLiveState,
  startKickLiveLoop,
  stopKickLiveLoop,
  // Combined Twitch + Kick Live Alert exports
  buildCombinedLiveAlert,
  postCombinedLiveAlert,
  updateCombinedLiveAlert,
  reconcileLiveAlerts,
  isCombinedAlertMessage,
  isTwitchConfigured,
  // OSRS in-chat stat command exports (!lvl / !kc / !pets / !log)
  OSRS_STATS_CHANNEL_ID,
  normalizeStatToken,
  hiscoreMatchKey,
  resolveViaUnambiguousPrefix,
  resolveSkillHiscoreName,
  resolveBossHiscoreName,
  SKILL_ALIASES,
  KC_ALIASES,
  ALL_KC_HISCORE_NAMES,
  EXTRA_KC_HISCORE_NAMES,
  parseOsrsStatsCommand,
  fetchRuneProfilePets,
  fetchRuneProfileCollectionLog,
  flattenCollectionLogPages,
  resolveCollectionLogPage,
  buildRuneProfileSetupEmbed,
  sendRuneProfileSetupNotice,
  sendOsrsStatsNotice,
  handleOsrsStatsCommand,
  // Wiki image lookups for !lvl / !kc / !pets / !log
  wikiTitleForBoss,
  wikiTitleForSkill,
  stripRaidModeSuffix,
  fetchWikiPageImages,
  fetchWikiImage,
  fetchWikiItemImage,
  sendItemListMessage,
  sendPetsResult,
  sendCollectionLogResult,
  batchItemListLines,
  ITEM_LIST_CHAR_BUDGET,
  findHiscoreActivityForCollectionLogPage,
  findHiscoreActivitiesForCollectionLogPage,
  formatHiscoreCompletionsClause,
  // GE price + wiki drop-rate lookups for !log (price) / !pets & !log (drop rate)
  fetchGeItemMapping,
  fetchGeLatestPrices,
  fetchGePrices,
  formatGpAmount,
  fetchWikiDropRate,
  fetchWikiDropRates,
  buildItemExtraLabel,
  enrichItemsWithExtras,
  parseDropRateDenominator,
  findRarestItemName,
  mapWithConcurrency,
  _geItemMappingCacheForTests: () => geItemMappingCache,
  _geLatestPricesCacheForTests: () => geLatestPricesCache,
  _resetGePriceCachesForTests: () => { geItemMappingCache = null; geLatestPricesCache = null; },
  _wikiDropRateCacheForTests: wikiDropRateCache,
  _wikiPageImageCacheForTests: wikiPageImageCache,
  _wikiItemImageCacheForTests: wikiItemImageCache,
  withPeakViewers,
  displayedViewerPeak,
  onOrientationAccept,
  ORIENTATION_BUTTONS,
  // Server Privacy exports
  CLAN_FRIEND_ROLE_ID,
  SOCIAL_CHATTER_ROLE_ID,
  WELCOME_CATEGORY_ID,
  STAFF_AREA_CATEGORY_ID,
  SOCIAL_HUB_CATEGORY_ID,
  SERVER_LOGS_CATEGORY_ID,
  STAFF_CHAT_CHANNEL_ID,
  LEADER_CHANNEL_ID,
  OWNER_CHAT_CHANNEL_ID,
  CLAN_CHAT_CHANNEL_ID,
  CLAN_ANNOUNCEMENTS_CHANNEL_ID,
  SERVER_LOGS_OWNER_USER_ID,
  SERVER_PRIVACY_CATEGORIES,
  EVERYONE_OPEN,
  EVERYONE_DENY,
  buildStaticOverwriteRows,
  applyStaticRuleToChannel,
  applyServerPrivacyCategory,
  isPendingNicknameVerification,
  isPendingOrientation,
  isEligibleForOsrsRole,
  syncOsrsRoleForMember,
  isServerPrivacySyncDue,
  applyServerPrivacyConfig,
  STAFF_AND_ABOVE_ROLE_IDS,
  SEND_POLLS_GRANTS,
  ensureSendPollsGrants,
  runServerPrivacySync,
  startServerPrivacyLoop,
  setMemberChannelAllow,
  setMemberChannelBlock,
  syncClanChatAccessForMember,
  syncOrientationAccessForMember,
  syncPendingOnboardingAccessForMember,
  PENDING_ONBOARDING_VISIBLE_CHANNEL_IDS,
  reconcileAllMembersChannelAccess,
  processOnboardingCompletion,
};
