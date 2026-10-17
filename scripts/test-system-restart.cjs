const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('../hotspot/node_modules/express');
const { installSystemRestart, switchTargets } = require('../hotspot/system-restart');
async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-restart-'));
  const file = path.join(directory, 'switches.json');
  fs.writeFileSync(file, JSON.stringify([{ name: 'Downstream switch', type: 'routeros', host: '192.168.10.199', user: 'switch-admin', password: 'private-switch-secret' }]));
  const env = { MIKROTIK_HOST: '10.200.0.2', NETWORK_RESTART_SWITCHES_FILE: file };
  assert.equal(switchTargets(env).length, 1);
  assert.deepEqual(switchTargets({}), []);
  const calls = [];
  let stored = { operations: { expenses: [], audit: [], requests: [] } };
  const app = express(); app.use(express.json());
  installSystemRestart(app, (req, res, next) => req.headers.authorization === 'test' ? next() : res.sendStatus(401), {
    env, read: () => structuredClone(stored), save: data => { stored = structuredClone(data); },
    router: async command => { assert.equal(command, '/system/reboot'); calls.push('router'); },
    executeSwitch: async target => { assert.equal(target.host, '192.168.10.199'); calls.push('switch'); },
    requestRestart: () => { calls.push('backend'); }
  });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/network/restart-system`;
  const request = (method = 'GET', body, auth = true) => fetch(url, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'test' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  try {
    assert.equal((await request('POST', { mode: 'all', confirmation: 'RESTART' }, false)).status, 401);
    const status = await (await request()).json();
    assert.equal(status.allReady, true);
    assert.doesNotMatch(JSON.stringify(status), /private-switch-secret|switch-admin/);
    assert.equal(calls.length, 0, 'Status requests never reboot devices');
    assert.equal((await request('POST', { mode: 'all' })).status, 400);
    assert.equal((await request('POST', { mode: 'reset', confirmation: 'RESTART' })).status, 400);
    assert.equal(calls.length, 0);
    const response = await request('POST', { mode: 'all', confirmation: 'RESTART' });
    assert.equal(response.status, 202);
    await response.json();
    for (let attempt = 0; attempt < 20 && calls.length < 3; attempt++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(calls, ['switch', 'router', 'backend']);
    assert.equal(stored.operations.networkRestart.state, 'commands-acknowledged');
    assert.equal((await request('POST', { mode: 'all', confirmation: 'RESTART' })).status, 409);
    assert.equal(calls.length, 3, 'Duplicate requests cannot send duplicate reboot commands');
    fs.writeFileSync(file, JSON.stringify([{ name: 'Web switch', type: 'web', host: '192.168.10.199' }]));
    assert.equal((await request('POST', { mode: 'all', confirmation: 'RESTART' })).status, 503, 'An unsupported web-login switch cannot be reported as rebootable');
    console.log('System restart checks passed: authenticated access, confirmation, no credential exposure, downstream-first order, persisted result, duplicate protection and unsupported-switch rejection. No hardware was rebooted.');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
