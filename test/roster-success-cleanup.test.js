const assert = require('assert');
const bot = require('../onboarding.js');
(async () => {
  const original = global.setTimeout;
  const warn = console.warn;
  const scheduled = [];
  const warnings = [];
  let deleted = 0;
  try {
    global.setTimeout = (callback, delay) => {
      scheduled.push({ callback, delay });
      return { unref() {} };
    };
    console.warn = (...args) => warnings.push(args);
    const remove = async () => { deleted++; };
    bot.scheduleRosterSuccessCleanup({ ok: true }, remove);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 15000);
    assert.equal(deleted, 0);
    scheduled[0].callback();
    await new Promise(setImmediate);
    assert.equal(deleted, 1);
    bot.scheduleRosterSuccessCleanup({ ok: true, departuresDeferred: true }, remove);
    bot.scheduleRosterSuccessCleanup({ ok: false }, remove);
    bot.scheduleRosterSuccessCleanup(undefined, remove);
    assert.equal(scheduled.length, 1);
    bot.scheduleRosterSuccessCleanup({ ok: true }, async () => { throw new Error('Missing permissions'); });
    scheduled[1].callback();
    await new Promise(setImmediate);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0][1], /Missing permissions/);
  } finally {
    global.setTimeout = original;
    console.warn = warn;
  }
  console.log('[roster-success-cleanup] 7 checks passed.');
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
