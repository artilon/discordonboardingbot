const assert = require('assert');
const https = require('https');
const { EventEmitter } = require('events');
const original = https.get;
let responses = [];
let calls = 0;
https.get = (_url, _options, callback) => {
  calls++;
  const req = new EventEmitter();
  req.destroy = () => {};
  const next = responses.shift();
  process.nextTick(() => {
    if (next === 'timeout') return req.emit('timeout');
    const res = new EventEmitter();
    res.statusCode = next.status;
    res.resume = () => {};
    callback(res);
    if (next.status === 200) {
      res.emit('data', Buffer.from(next.body));
      res.emit('end');
    }
  });
  return req;
};
const { fetchHiscores } = require('../src/jagex');
const good = { status: 200, body: JSON.stringify({ skills: [{ name: 'Crafting', xp: 1200, level: 10 }], activities: [] }) };
(async () => {
  responses = [{ status: 503 }, good];
  const snap = await fetchHiscores('Retry');
  assert.equal(snap.skills.crafting.experience, 1200);
  assert.equal(calls, 2);
  assert.equal(await fetchHiscores('Retry'), snap);
  assert.equal(calls, 2);
  responses = ['timeout', { status: 200, body: 'bad json' }];
  assert.equal(await fetchHiscores('Failure'), null);
  assert.equal(calls, 4);
  responses = [good];
  assert.ok(await fetchHiscores('Failure'));
  assert.equal(calls, 5); // failed response was not cached
  responses = [{ status: 404 }];
  assert.equal(await fetchHiscores('NotFound'), null);
  assert.equal(calls, 6); // do not retry permanent HTTP failures
  responses = [{ status: 200, body: '{}' }, good];
  assert.ok(await fetchHiscores('Malformed'));
  assert.equal(calls, 8);
  console.log('[hiscores-retry] 12 checks passed.');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { https.get = original; });
