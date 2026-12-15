#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const serverFile = path.join(root, 'twitch-overlay/christmas-tree/tree-server.js');
const htmlFile = path.join(root, 'twitch-overlay/christmas-tree/tree.html');
const html = require('node:fs').readFileSync(htmlFile, 'utf8');
let checks = 0;
function check(ok, message) { assert.ok(ok, message); checks++; }

async function main() {
  check(html.includes('id="ornaments"'), 'tree SVG has an ornament insertion point');
  check(html.includes("Twitch: ['Follow','Sub','ReSub','GiftSub','GiftBomb','Cheer']"), 'Twitch follow/sub/gift/cheer events are subscribed');
  check(html.includes("Kick: ['Follow','Subscription','Resubscription','GiftSubscription','MassGiftSubscription','KicksGifted']"), 'Kick follow/sub/gift/kicks events are subscribed');
  check(html.includes("StreamElements: ['Tip']"), 'StreamElements tip event is subscribed');
  check(html.includes('textContent = name') && html.includes('textContent = detail'), 'event content is rendered as text');

  const child = spawn(process.execPath, [serverFile], {
    cwd: root,
    env: { ...process.env, TREE_PORT: '0', TREE_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  let err = '';
  child.stdout.on('data', chunk => { out += chunk.toString(); });
  child.stderr.on('data', chunk => { err += chunk.toString(); });
  try {
    const address = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Server startup timed out. ${err}`)), 3000);
      const onData = () => {
        const match = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
        if (!match) return;
        clearTimeout(timeout);
        child.stdout.off('data', onData);
        resolve(`http://127.0.0.1:${match[1]}`);
      };
      child.stdout.on('data', onData);
      child.once('exit', code => reject(new Error(`Server exited early (${code}). ${err}`)));
    });
    const page = await fetch(`${address}/`);
    check(page.status === 200, 'GET / serves the overlay');
    check((await page.text()).includes('Odinheim Christmas Tree'), 'served page is the tree overlay');
    const health = await fetch(`${address}/health`);
    check(health.status === 200 && await health.text() === 'ok', 'health endpoint responds');
    check((await fetch(`${address}/not-a-file`)).status === 404, 'unknown paths return 404');
    check((await fetch(`${address}/`, { method: 'POST' })).status === 405, 'non-read methods are rejected');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
  console.log(`Christmas tree overlay: ${checks} checks passed`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
