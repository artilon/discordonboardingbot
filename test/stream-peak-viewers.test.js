const assert = require('assert/strict');
const bot = require('../onboarding');
let passed = 0;
function check(value, label) { assert.ok(value, label); passed++; }
const blank = () => ({ wasLive: false, lastAlertedStreamId: null, lastViewerCount: null });
const status = (viewerCount, id = 'session-1') => ({ live: true, id, viewerCount, title: 'Live', gameName: 'OSRS' });
async function main() {
  for (const decide of [bot.decideTwitchAlert, bot.decideKickAlert]) {
    const prev = { wasLive: true, lastAlertedStreamId: 'session-1', lastViewerCount: 15,
      lastTitle: 'Live', lastGameName: 'OSRS', lastAlertMessage: {}, lastImageRefreshAt: Date.now() };
    for (const count of [12, 0, null, undefined, NaN, -2]) {
      const result = decide(prev, status(count));
      check(!result.shouldUpdate && result.nextState.lastViewerCount === 15, 'drop/missing count retains peak without unnecessary edit');
    }
    const rise = decide(prev, status(20));
    check(rise.shouldUpdate && rise.nextState.lastViewerCount === 20, 'new peak updates alert');
    check(bot.withPeakViewers(prev, status(2, 'session-2')).viewerCount === 2, 'new session resets peak');
    const offline = decide(prev, { live: false });
    check(bot.withPeakViewers(offline.nextState, status(1)).viewerCount === 1, 'offline then live resets even if ID reused');
    check(bot.withPeakViewers(blank(), status(0)).viewerCount === 0, 'zero viewers is valid');
  }
  check(bot.displayedViewerPeak({ embeds: [{ fields: [{ name: 'Viewers', value: '1,234' }] }] }, 'twitch') === 1234, 'recover single peak');
  const combined = { embeds: [{ description: '**Twitch:** Live — 99 watching\n**Kick:** Live — 15 watching' }] };
  check(bot.displayedViewerPeak(combined, 'twitch') === 99 && bot.displayedViewerPeak(combined, 'kick') === 15, 'recover independent combined peaks');
  check(bot.displayedViewerPeak(null, 'kick') === null, 'missing recovered message is safe');

  const sent = [], edits = [];
  bot.client.channels.fetch = async () => ({ isTextBased: () => true, send: async payload => {
    sent.push(payload);
    return { edit: async payload => { edits.push(payload); }, delete: async () => {} };
  } });
  const combinedBlank = () => ({ message: null, dead: false, lastEditAt: 0 });
  for (const platform of ['twitch', 'kick']) {
    bot.config.twitchLiveState = blank(); bot.config.kickLiveState = blank();
    bot.config.combinedLiveAlert = combinedBlank();
    let current = status(10);
    bot.config[`${platform}StreamFetcher`] = async () => current;
    const poll = platform === 'twitch' ? bot.checkTwitchLiveStatus : bot.checkKickLiveStatus;
    await poll();
    current = status(15); await poll();
    current = { ...status(12), title: 'Updated title' }; await poll();
    const field = edits.at(-1).embeds[0].data.fields.find(f => f.name === 'Viewers');
    check(field.value === '15', 'title refresh does not lower displayed peak');
    check(bot.config[`${platform}LiveState`].lastViewerCount === 15, 'poll state retains peak');
    current = { live: false }; await poll();
    current = status(2, 'session-2'); await poll();
    check(sent.at(-1).embeds[0].data.fields.find(f => f.name === 'Viewers').value === '2', 'new alert starts with new count');
  }
  bot.config.twitchLiveState = blank(); bot.config.kickLiveState = blank();
  bot.config.combinedLiveAlert = combinedBlank();
  let twitch = status(10), kick = status(5, 'kick-1');
  bot.config.twitchStreamFetcher = async () => twitch;
  bot.config.kickStreamFetcher = async () => kick;
  await bot.checkTwitchLiveStatus(); await bot.checkKickLiveStatus();
  twitch = status(20); await bot.checkTwitchLiveStatus();
  check(edits.at(-1).embeds[0].data.description.includes('20 watching'), 'combined new peak refreshes immediately');
  twitch = { ...status(3), title: 'Changed' }; await bot.checkTwitchLiveStatus();
  check(edits.at(-1).embeds[0].data.description.includes('20 watching'), 'combined title edit retains peak');
  kick = { live: false }; await bot.checkKickLiveStatus();
  check(edits.at(-1).embeds[0].data.fields.find(f => f.name === 'Viewers').value === '20', 'combined-to-single transition retains survivor peak');
  console.log(`[stream-peak-viewers] ${passed} checks passed.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
