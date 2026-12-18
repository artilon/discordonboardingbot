const assert = require('node:assert/strict');
const { createStreamPollScheduler } = require('../stream-poll-scheduler');
async function main() {
  let checks = 0, session = null, polls = 0, fail = false, throwError = false, release;
  const timers = new Map(); let id = 0;
  const scheduler = createStreamPollScheduler({
    sessionId: () => session,
    poll: async () => { polls++; if (release) await release; if (throwError) throw new Error('network'); return !fail; },
    setTimer: (fn, delay) => { const key = ++id; timers.set(key, { fn, delay }); return key; },
    clearTimer: key => timers.delete(key), onError() {},
  });
  function delay(expected) {
    assert.equal(timers.size, 1); assert.equal([...timers.values()][0].delay, expected * 60000); checks++;
  }
  async function tick() { const [key, timer] = [...timers][0]; timers.delete(key); await timer.fn(); }
  scheduler.start(); delay(5); assert.equal(polls, 0); checks++;
  await tick(); delay(5); // still offline
  session = 'stream-1'; await tick(); delay(15);
  await tick(); delay(30); await tick(); delay(30);
  session = 'stream-2'; await tick(); delay(15); // provider session changed without offline sample
  await tick(); delay(30);
  session = null; await tick(); delay(5);
  session = 'stream-2'; await tick(); delay(15); // offline reset despite reused id
  fail = true; await tick(); delay(5); // failed check retries without advancing live schedule
  fail = false; await tick(); delay(30);
  throwError = true; await tick(); delay(5);
  throwError = false;
  scheduler.stop(); assert.equal(timers.size, 0); checks++;
  session = 'recovered-stream'; scheduler.start(); delay(5); await tick(); delay(15); await tick(); delay(30);
  scheduler.start(); delay(5); // repeated start cancels old timer
  let resolve; release = new Promise(r => { resolve = r; });
  const inFlight = tick(); await Promise.resolve();
  assert.equal(timers.size, 0, 'no overlapping timer during poll'); checks++;
  scheduler.stop(); resolve(); await inFlight;
  assert.equal(timers.size, 0, 'stop during poll prevents rescheduling'); checks++;
  console.log(`[stream-poll-scheduler] ${checks} checks passed.`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
