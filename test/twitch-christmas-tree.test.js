#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const serverFile = path.join(root, 'twitch-overlay/christmas-tree/tree-server.js');
const treeDir = path.join(root, 'twitch-overlay/christmas-tree');
const htmlFile = path.join(treeDir, 'tree.html');
const rosterFile = path.join(treeDir, 'current-subs.txt');
const fs = require('node:fs');
const html = fs.readFileSync(htmlFile, 'utf8');
let checks = 0;
function check(ok, message) { assert.ok(ok, message); checks++; }

async function main() {
  check(html.includes('id="ornaments"'), 'tree SVG has an ornament insertion point');
  check(html.includes("fetch('/api/current-subs'"), 'overlay loads the existing subscriber roster');
  check(html.includes("{ silent: true, static: true }"), 'existing subscribers appear without replaying an alert');
  check(html.includes("Twitch: ['Follow','Sub','ReSub','GiftSub','GiftBomb','Cheer']"), 'Twitch follow/sub/gift/cheer events are subscribed');
  check(html.includes("Kick: ['Follow','Subscription','Resubscription','GiftSubscription','MassGiftSubscription','KicksGifted']"), 'Kick follow/sub/gift/kicks events are subscribed');
  check(html.includes("StreamElements: ['Tip']"), 'StreamElements tip event is subscribed');
  check(html.includes('textContent = name') && html.includes('textContent = detail'), 'event content is rendered as text');

  const hadRoster = fs.existsSync(rosterFile);
  const originalRoster = hadRoster ? fs.readFileSync(rosterFile, 'utf8') : null;
  fs.writeFileSync(rosterFile, '# ignore this note\n\nAlice\n  Bob  \nABCDEFGHIJKLMNOPQRSTUVWXYZ\n');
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
    const rosterResponse = await fetch(`${address}/api/current-subs`);
    const roster = await rosterResponse.json();
    check(rosterResponse.status === 200, 'current-sub roster endpoint responds');
    check(JSON.stringify(roster.names) === JSON.stringify(['Alice', 'Bob', 'ABCDEFGHIJKLMNOPQRSTUVWX']), 'roster trims, skips comments, and limits long names');
    fs.writeFileSync(rosterFile, 'Cleo\n');
    const refreshedRoster = await (await fetch(`${address}/api/current-subs`)).json();
    check(JSON.stringify(refreshedRoster.names) === JSON.stringify(['Cleo']), 'roster is reread after edits without restarting the server');
    check((await fetch(`${address}/not-a-file`)).status === 404, 'unknown paths return 404');
    check((await fetch(`${address}/`, { method: 'POST' })).status === 405, 'non-read methods are rejected');
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    if (hadRoster) fs.writeFileSync(rosterFile, originalRoster);
    else fs.rmSync(rosterFile, { force: true });
  }
  console.log(`Christmas tree overlay: ${checks} checks passed`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
