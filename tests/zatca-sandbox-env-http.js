import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

async function run() {
  const { createApp } = await import('../server/index.js');
  const { hashPass } = await import('../server/lib.js');
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-sandbox-env-'));
  const { server, db } = createApp({ dbFile: path.join(testDir, 'env.db'), licensePath: path.join(testDir, 'license.json') });
  try {
    db.prepare("INSERT INTO users(username,pass,role) VALUES('owner',?,'owner')").run(hashPass('password123'));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'password123', portal: 'owner' }) });
    const cookie = login.headers.get('set-cookie');
    const j = async (url, body, method = 'POST') => { const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, data: await r.json() }; };

    // Invalid environment still rejected
    assert.equal((await j(`${base}/api/compliance/flow/environment`, { mode: 'staging' })).status, 400);

    // ITEM 4a: select sandbox via flow endpoint
    const setFlow = await j(`${base}/api/compliance/flow/environment`, { mode: 'sandbox' });
    assert.equal(setFlow.status, 200, JSON.stringify(setFlow.data));
    assert.equal(setFlow.data.environment, 'sandbox');
    const savedFlow = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value;
    assert.equal(savedFlow, 'sandbox', 'sandbox saved to DB');
    console.log('ITEM4a PASS: flow/environment saved sandbox ->', savedFlow);

    // ITEM 4b: restored via flow status
    const status = await j(`${base}/api/compliance/flow/status`, {}, 'GET');
    assert.equal(status.status, 200);
    assert.equal(status.data.onboarding_environment, 'sandbox', 'flow status restores sandbox');
    console.log('ITEM4b PASS: flow/status restored onboarding_environment =', status.data.onboarding_environment);

    // ITEM 4c: onboarding/environment (PUT) endpoint also accepts sandbox after reset
    db.prepare("DELETE FROM compliance_state WHERE key='onboarding_environment'").run();
    const setOnb = await j(`${base}/api/compliance/onboarding/environment`, { environment: 'sandbox' }, 'PUT');
    assert.equal(setOnb.status, 200, JSON.stringify(setOnb.data));
    assert.equal(setOnb.data.environment, 'sandbox');
    const savedOnb = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value;
    assert.equal(savedOnb, 'sandbox');
    console.log('ITEM4c PASS: onboarding/environment saved sandbox ->', savedOnb);

    // ITEM 4d: production still selectable (no regression)
    db.prepare("DELETE FROM compliance_state WHERE key='onboarding_environment'").run();
    assert.equal((await j(`${base}/api/compliance/flow/environment`, { mode: 'production' })).status, 200);
    assert.equal(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value, 'production');
    console.log('ITEM4d PASS: production still selectable (no regression)');

    console.log('ALL ITEM 4 TESTS PASSED');
  } finally {
    await new Promise(r => server.close(r));
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
}

try { await run(); }
catch (err) { console.error('FAIL sandbox-env-http', err); if (isDirect) process.exit(1); throw err; }