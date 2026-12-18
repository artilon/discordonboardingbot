const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AuditLogEvent: A } = require('discord.js');
const { createManualPermissionGuard } = require('../manual-channel-permissions');
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-perms-'));
  try {
    const file = path.join(dir, 'state.json');
    let time = 100000, entries = [], calls = 0, failed = false;
    const log = { log() {}, error() {} };
    const guild = { id: 'guild', async fetchAuditLogs(opts) {
      calls++;
      if (failed) throw new Error('Missing View Audit Log');
      const start = opts.before ? entries.findIndex(e => e.id === opts.before) + 1 : 0;
      return { entries: new Map(entries.slice(start, start + 100).map(e => [e.id, e])) };
    } };
    const channel = (id, parentId) => ({ id, parentId, guild });
    const create = () => createManualPermissionGuard({ file, ownerId: 'owner', now: () => time, log });
    let guard = create();
    assert.equal(await guard.canManage(channel('one')), true);
    assert.equal(await guard.canManage(channel('two')), true);
    assert.equal(calls, 1, 'audit calls shared across permission operations');
    function entry(action, executorId, targetId, createdTimestamp = time) {
      return { id: String(entries.length + 1), action, executorId, targetId, createdTimestamp };
    }
    time += 1000;
    for (const action of [A.ChannelOverwriteCreate, A.ChannelOverwriteUpdate, A.ChannelOverwriteDelete]) {
      const e = entry(action, 'owner', String(action));
      entries.unshift(e); guard.onAudit(e, guild);
      assert.equal(await guard.canManage(channel(String(action))), false);
    }
    guard.onAudit(entry(A.ChannelOverwriteCreate, 'someone-else', 'two'), guild);
    guard.onAudit(entry(A.ChannelOverwriteCreate, 'bot', 'two'), guild);
    assert.equal(await guard.canManage(channel('two')), true, 'other actors do not exempt channels');
    guard.onAudit({ ...entry(A.ChannelUpdate, 'owner', 'category'), changes: [{ key: 'permission_overwrites' }] }, guild);
    assert.equal(await guard.canManage(channel('child', 'category')), false);
    guard.onAudit({ ...entry(A.ChannelUpdate, 'owner', 'renamed'), changes: [{ key: 'name' }] }, guild);
    assert.equal(await guard.canManage(channel('renamed')), true);
    guard = create();
    assert.equal(await guard.canManage(channel('child', 'category')), false, 'override survives restart');
    time += 1000;
    entries.unshift(entry(A.ChannelOverwriteUpdate, 'owner', 'offline-edit'));
    // Force pagination through unrelated bot activity to recover the owner edit.
    for (let i = 0; i < 105; i++) entries.unshift(entry(A.ChannelOverwriteUpdate, 'bot', 'noise'));
    time += 6000; guard = create();
    assert.equal(await guard.canManage(channel('offline-edit')), false, 'offline owner edit recovered across pages');
    guard.invalidate(guild.id);
    assert.equal(await guard.canManage(channel('two')), false, 'quiet period prevents racing an audit entry');
    time += 6000; failed = true;
    assert.equal(await guard.canManage(channel('two')), false, 'audit failure pauses permission writes');
    failed = false; time += 6000;
    assert.equal(await guard.canManage(channel('two')), true, 'audit recovery resumes normal channels');
    fs.writeFileSync(file, 'broken json'); guard = create();
    assert.equal(await guard.canManage(channel('two')), false, 'corrupt durable state fails closed');
    console.log('[manual-channel-permissions] 16 checks passed.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
