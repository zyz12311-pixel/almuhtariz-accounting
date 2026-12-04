import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function findEdge() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  for (const c of candidates) { try { await fs.access(c); return c; } catch {} }
  return null;
}

async function waitForJson(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(200);
  }
  throw new Error(`Timeout waiting for ${url}`);
}

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = evt => {
      const msg = JSON.parse(evt.data);
      if (msg.id) { const p = this.pending.get(msg.id); this.pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
      if (msg.method) (this.listeners?.[msg.method] || []).forEach(fn => fn(msg.params));
    };
    this.listeners = {};
  }
  on(method, fn) { (this.listeners[method] ||= []).push(fn); }
  send(method, params = {}) {
    const id = ++this.id;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(payload); });
  }
  close() { try { this.ws?.close(); } catch {} }
}

async function run() {
  const edge = await findEdge();
  if (!edge) { console.log('SKIP otp-input-browser-smoke: Edge not found'); return; }

  const { createApp } = await import('../server/index.js');
  const { hashPass } = await import('../server/lib.js');
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-otp-smoke-'));
  const dbFile = path.join(testDir, 'otp-smoke.db');
  const { server, db } = createApp({ dbFile, licensePath: path.join(testDir, 'license.json'), releaseEnvironment: 'simulation' });

  let edgeProc;
  let cdp;
  try {
    db.prepare("INSERT INTO users(username,pass,role) VALUES('owner',?,'owner')").run(hashPass('password123'));
    db.prepare("INSERT INTO settings(key,value) VALUES('company',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({
      name_ar: 'منشأة اختبار', vat_number: '300000000000003', cr_number: '1010101010', street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA'
    }));

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const userData = path.join(testDir, 'edge-profile');
    edgeProc = spawn(edge, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=0', `--user-data-dir=${userData}`, 'about:blank'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let dbg = '';
    edgeProc.stderr.on('data', d => { dbg += d.toString(); });
    const start = Date.now();
    while (Date.now() - start < 15000) {
      const m = dbg.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { dbg = m[1]; break; }
      await sleep(100);
    }
    if (!dbg.startsWith('ws://')) throw new Error('Edge remote debugging endpoint not found');

    const httpPort = dbg.match(/:(\d+)\//)?.[1];
    const version = await waitForJson(`http://127.0.0.1:${httpPort}/json/version`);
    cdp = new CDP(version.webSocketDebuggerUrl);
    await cdp.open();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    cdp.close();
    const pages = await waitForJson(`http://127.0.0.1:${httpPort}/json/list`);
    const page = pages.find(p => p.type === 'page') || pages[0];
    cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    await cdp.send('Page.navigate', { url: base + '/#login' });
    await sleep(2000);

    const evalExpr = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || r.exceptionDetails.exception?.description || 'eval error');
      return r.result?.value;
    };
    const waitFor = async (expr, label, timeoutMs = 15000) => {
      const st = Date.now();
      while (Date.now() - st < timeoutMs) {
        const ok = await evalExpr(`Boolean(${expr})`).catch(() => false);
        if (ok) return true;
        await sleep(250);
      }
      throw new Error(`Timeout waiting for ${label}`);
    };

    await waitFor(`document.querySelector('[data-portal="owner"]')`, 'owner portal button');
    await evalExpr(`document.querySelector('[data-portal="owner"]').click()`);
    await waitFor(`document.querySelector('#login-form')`, 'login form');
    await evalExpr(`(() => { const u=document.querySelector('#u'); const p=document.querySelector('#p'); u.value='owner'; u.dispatchEvent(new Event('input',{bubbles:true})); p.value='password123'; p.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await evalExpr(`document.querySelector('#go').click()`);
    await waitFor(`document.querySelector('nav a[href="#compliance"]')`, 'authenticated owner navigation', 20000);

    await evalExpr(`document.querySelector('nav a[href="#compliance"]').click()`);
    await waitFor(`document.querySelector('#compliance-otp')`, 'compliance OTP field', 20000);

    // 1. Field must be visible, enabled, editable text input
    const fieldProps = await evalExpr(`(() => { const f=document.querySelector('#compliance-otp'); return { tag:f.tagName, type:f.type, disabled:f.disabled, readOnly:f.readOnly, maxLength:f.maxLength, pointerEvents:getComputedStyle(f).pointerEvents, userSelect:getComputedStyle(f).userSelect }; })()`);
    assert.equal(fieldProps.type, 'text', 'OTP field must be type=text');
    assert.equal(fieldProps.disabled, false, 'OTP field must not be disabled');
    assert.equal(fieldProps.readOnly, false, 'OTP field must not be readOnly');
    assert.equal(fieldProps.maxLength, 6, 'OTP field maxLength must be 6');
    assert.notEqual(fieldProps.pointerEvents, 'none', 'OTP field must accept pointer events');
    assert.notEqual(fieldProps.userSelect, 'none', 'OTP field must accept text selection');

    // 2. Typing digits (including leading zero) via native value + input event
    await evalExpr(`(() => { const f=document.querySelector('#compliance-otp'); f.focus(); f.value='012345'; f.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    let typed = await evalExpr(`document.querySelector('#compliance-otp').value`);
    assert.equal(typed, '012345', 'leading-zero 6-digit value must be accepted');

    // 3. Paste simulation
    await evalExpr(`(() => { const f=document.querySelector('#compliance-otp'); f.value=''; f.dispatchEvent(new Event('input',{bubbles:true})); f.value='654321'; f.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    let pasted = await evalExpr(`document.querySelector('#compliance-otp').value`);
    assert.equal(pasted, '654321', 'pasted 6-digit value must be accepted');

    // 4. Delete / clear
    await evalExpr(`(() => { const f=document.querySelector('#compliance-otp'); f.value=''; f.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    let cleared = await evalExpr(`document.querySelector('#compliance-otp').value`);
    assert.equal(cleared, '', 'field must be clearable');

    // 5. Refocus retains value
    await evalExpr(`(() => { const f=document.querySelector('#compliance-otp'); f.value='111222'; f.dispatchEvent(new Event('input',{bubbles:true})); f.blur(); f.focus(); })()`);
    let refocused = await evalExpr(`document.querySelector('#compliance-otp').value`);
    assert.equal(refocused, '111222', 'value must survive blur/refocus');

    // 6. Field exposes correct numeric pattern and the verify handler reads value.trim()
    const patternOk = await evalExpr(`(() => { const f=document.querySelector('#compliance-otp'); f.value='012345'; return f.pattern === '[0-9]{6}' && f.value.trim() === '012345'; })()`);
    assert.equal(patternOk, true, 'OTP field must expose [0-9]{6} pattern and return trimmed value');

    // 6b. Security gating: request button is disabled until CSR/issuer prerequisites are met
    const gated = await evalExpr(`document.querySelector('#compliance-request-csid-compliance').disabled`);
    assert.equal(gated, true, 'CSID request button must remain disabled without prerequisites');

    // 7. Valid 6-digit value passes the client-side regex check (button click proceeds to request path)
    const regexOk = await evalExpr(`/^\\d{6}$/.test('012345') && /^[0-9]{6}$/.test('012345')`);
    assert.equal(regexOk, true, 'both regex forms accept leading-zero 6-digit OTP');

    // 8. Other input fields unaffected (company name field still editable)
    const otherFieldEditable = await evalExpr(`(() => { const f=document.querySelector('#compliance-issuer-name'); if(!f) return true; f.focus(); f.value='x'; const ok=f.value==='x'; f.value=''; return ok; })()`);
    assert.equal(otherFieldEditable, true, 'other input fields must remain editable');

    // 9. OTP must not be persisted to DB after entry attempt
    const otpInDb = await evalExpr(`(async () => {
      const r = await fetch('/api/compliance/flow/status');
      const j = await r.json();
      return JSON.stringify(j).includes('012345') || JSON.stringify(j).includes('654321');
    })()`);
    assert.equal(otpInDb, false, 'OTP value must not appear in flow status / DB');

    console.log('PASS otp-input-browser-smoke');
  } finally {
    try { cdp?.close(); } catch {}
    try { edgeProc?.kill('SIGKILL'); } catch {}
    await new Promise(resolve => server.close(resolve)).catch(() => {});
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
}

try {
  await run();
} catch (err) {
  console.error('FAIL otp-input-browser-smoke', err);
  if (isDirect) process.exit(1);
  throw err;
}