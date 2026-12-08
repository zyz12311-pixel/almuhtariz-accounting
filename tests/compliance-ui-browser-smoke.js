import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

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
  if (!edge) { console.log('SKIP compliance-ui-browser-smoke: Edge not found'); return; }

  const { createApp } = await import('../server/index.js');
  const { hashPass } = await import('../server/lib.js');
  const { createWindowsDpapiStore } = await import('../server/zatca/windows-dpapi.js');
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-ui-smoke-'));
  const dbFile = path.join(testDir, 'ui-smoke.db');
  const credentialsFile = path.join(testDir, 'credentials.dpapi');
  const { server, db } = createApp({
    dbFile, licensePath: path.join(testDir, 'license.json'), releaseEnvironment: 'simulation',
    complianceCredentialsPath: credentialsFile,
  });

  const consoleErrors = [];
  const pageErrors = [];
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

    // Connect to browser target via /json/version
    const httpPort = dbg.match(/:(\d+)\//)?.[1];
    const version = await waitForJson(`http://127.0.0.1:${httpPort}/json/version`);
    cdp = new CDP(version.webSocketDebuggerUrl);
    await cdp.open();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params = {}) => cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: ++cdp.id, method, params }) }); // not used; simpler to use separate session

    // Use a direct page websocket
    cdp.close();
    const pages = await waitForJson(`http://127.0.0.1:${httpPort}/json/list`);
    const page = pages.find(p => p.type === 'page') || pages[0];
    cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.open();
    cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.text || p.exceptionDetails?.exception?.description || 'exception'));
    cdp.on('Log.entryAdded', p => { if (p.entry?.level === 'error') consoleErrors.push(p.entry.text); });
    cdp.on('Runtime.consoleAPICalled', p => { if (p.type === 'error') consoleErrors.push(p.args?.map(a => a.value || a.description).join(' ')); });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');

    await cdp.send('Page.navigate', { url: base + '/#login' });
    await sleep(2000);

    // Login via UI - portal gate first
    const evalExpr = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || r.exceptionDetails.exception?.description || 'eval error');
      return r.result?.value;
    };
    const waitFor = async (expr, label, timeoutMs = 15000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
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

    // Navigate to compliance
    await evalExpr(`document.querySelector('nav a[href="#compliance"]').click()`);
    await waitFor(`document.body.innerText.includes('إعداد الامتثال') || document.querySelectorAll('.flow-step').length > 0`, 'compliance page', 20000);
    await sleep(1000);

    const pageText = await evalExpr(`document.body.innerText`);
    assert.match(pageText || '', /إعداد الامتثال|خطوات إعداد الربط|بيئة التسجيل/);

    // Regression: every step is rendered without a ReferenceError; local progress
    // must not be labelled as official ZATCA acceptance.
    const stepStatuses = await evalExpr(`Array.from(document.querySelectorAll('.flow-step-status')).map(n => n.textContent.trim())`);
    assert.equal(stepStatuses.length, 10, 'all ten onboarding statuses must render');
    assert.ok(stepStatuses.every(t => !t.includes('مقبول لدى الهيئة')), 'local-only state must not claim ZATCA acceptance');
    assert.ok(stepStatuses.some(t => t.includes('غير مهيأة')), 'unconfigured steps should remain unconfigured');
    const missingFields = await evalExpr(`document.querySelectorAll('.flow-missing-fields').length`);
    assert.ok(Number.isInteger(missingFields), 'missing-fields rendering must not throw');

    const stepCount = await evalExpr(`document.querySelectorAll('.flow-step').length`);
    assert.ok(Number(stepCount) >= 10, `expected >=10 steps, got ${stepCount}`);

    // Change env selection and save
    const hasEnvSelect = await evalExpr(`!!document.querySelector('#flow-env-select')`);
    assert.ok(hasEnvSelect, 'env select missing');
    await evalExpr(`(() => { const s=document.querySelector('#flow-env-select'); s.value='simulation'; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await waitFor(`!document.querySelector('#flow-env-save')?.disabled`, 'env save enabled', 5000);
    const savedEnvironment = () => db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value;
    assert.equal(savedEnvironment(), undefined, 'fixture must start without a saved environment');
    await evalExpr(`document.querySelector('#flow-env-save').click()`);
    await waitFor(`document.querySelector('#flow-env-result.success')`, 'env save result', 15000);
    const resultText = await evalExpr(`document.querySelector('#flow-env-result')?.textContent || ''`);
    assert.match(resultText, /تم تعيين.*simulation/, `unexpected env result: ${resultText}`);
    assert.equal(savedEnvironment(), 'simulation');
    const serverEnvironment = await evalExpr(`(async () => {
      const response = await fetch('/api/compliance/flow/status');
      if (!response.ok) throw new Error('Flow status HTTP ' + response.status);
      return (await response.json()).onboarding_environment;
    })()`);
    assert.equal(serverEnvironment, 'simulation');

    await waitFor(`document.querySelector('[data-step="2"] .flow-step-content:not([hidden])')`, 'company step visible');
    await evalExpr(`(() => {
      document.querySelector('#flow-business-activity').value = '  تجارة التجزئة  ';
      document.querySelector('#flow-business-activity-form').requestSubmit();
    })()`);
    await waitFor(`document.querySelector('#flow-business-activity-result.success')`, 'business activity saved');
    assert.equal(await evalExpr(`document.querySelector('#flow-business-activity').value`), 'تجارة التجزئة');

    await cdp.send('Page.reload');
    await waitFor(`document.querySelector('#flow-env-select')?.value === 'simulation'
      && !document.querySelector('#flow-env-result.success')`, 'saved environment after reload');

    await waitFor(`document.querySelector('#flow-business-activity')?.value === 'تجارة التجزئة'`, 'saved business activity after reload');

    const issuerId = crypto.randomUUID();
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('issuer_profile',?)").run(JSON.stringify({
      local_id: issuerId, name: 'UI smoke', scope: 'central_server', company_vat_number: '300000000000003',
      registration_status: 'not_registered', official_identifier: null,
    }));
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('compliance_batch_qa_simulation','{}')").run();
    await cdp.send('Page.reload');
    await waitFor(`document.querySelector('#compliance-reinitialize')`, 'owner reinitialize button');
    await evalExpr(`window.confirm=()=>{throw new Error('Unexpected native confirmation')}; document.querySelector('#compliance-reinitialize').click()`);
    await waitFor(`document.querySelector('dialog[open] button[value=cancel]')`, 'in-page confirmation');
    await evalExpr(`document.querySelector('dialog[open] button[value=cancel]').click()`);
    await waitFor(`!document.querySelector('dialog[open]')`, 'confirmation dismissed');
    assert.equal(savedEnvironment(),'simulation');
    await evalExpr(`document.querySelector('#compliance-reinitialize').click()`);
    await waitFor(`document.querySelector('dialog[open] button[value=confirm]')`, 'reopen confirmation');
    await evalExpr(`document.querySelector('dialog[open] button[value=confirm]').click()`);
    await waitFor(`document.querySelector('#compliance-reinitialize-result')?.textContent.includes('الخطوة الأولى')`, 'reinitialize result');
    assert.equal(savedEnvironment(),'');
    assert.equal(db.prepare("SELECT value FROM compliance_state WHERE key='compliance_batch_qa_simulation'").get(),undefined);
    await waitFor(`document.querySelector('[data-step="1"] .flow-step-content:not([hidden])')`, 'first step after reinitialize');

    const fixtureKey=crypto.generateKeyPairSync('ec',{namedCurve:'secp256k1'}).privateKey.export({type:'pkcs8',format:'pem'});
    await createWindowsDpapiStore(credentialsFile).save({issuer_id:issuerId,private_key_pem:fixtureKey});
    const otpFlow=await evalExpr(`(async()=>{
      for(const [route,body] of [['flow/environment',{mode:'simulation'}],['csr/generate',{invoiceType:'1100'}]]){
        const response=await fetch('/api/compliance/'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        if(!response.ok)throw new Error(route+' failed: '+(await response.json()).error);
      }
      const {step,errors}=await (await fetch('/api/compliance/flow/status')).json();
      return {step,errors};
    })()`);
    assert.equal(otpFlow.step,6,JSON.stringify(otpFlow.errors));
    await cdp.send('Page.reload');
    await waitFor(`document.querySelector('#flow-otp-code')?.getClientRects().length`, 'OTP input after restart', 45000);
    await evalExpr(`(() => {
      const realFetch=window.fetch;
      window.fetch=(url,options)=>url==='/api/compliance/certificate/request'
        ? Promise.resolve(Response.json({error:'Authority rejected',httpStatus:400,
            details:{source:'authority',zatcaErrorCode:'INVALID_OTP',zatcaErrorMessage:'Sandbox fixture rejection'}},{status:422}))
        : realFetch(url,options);
      document.querySelector('#flow-otp-code').focus();
    })()`);
    await cdp.send('Input.insertText',{text:'123345'});
    assert.equal(await evalExpr(`document.querySelector('#flow-otp-code').value`),'123345');
    await evalExpr(`document.querySelector('#flow-otp-verify').click()`);
    await waitFor(`document.querySelector('#flow-onboarding-result')?.textContent.includes('INVALID_OTP')`, 'authority rejection');
    assert.equal(await evalExpr(`document.querySelector('#flow-otp-code').value`),'123345');
    await evalExpr(`location.hash='dashboard'`);
    await waitFor(`!document.querySelector('#flow-otp-code')`, 'leave compliance page');
    await evalExpr(`location.hash='compliance'`);
    await waitFor(`document.querySelector('#flow-onboarding-result')?.textContent.includes('Sandbox fixture rejection')`, 'rejection survives rerender');

    const fatalPage = pageErrors.filter(e => /stored is not defined|ReferenceError|TypeError|SyntaxError/.test(String(e)));
    const fatalConsole = consoleErrors.filter(e => /stored is not defined|ReferenceError|TypeError|SyntaxError|Uncaught/.test(String(e)));
    assert.deepEqual(fatalPage, [], `page errors: ${fatalPage.join(' | ')}`);
    assert.deepEqual(fatalConsole, [], `console errors: ${fatalConsole.join(' | ')}`);
    console.log('PASS compliance-ui-browser-smoke');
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
  console.error('FAIL compliance-ui-browser-smoke', err);
  if (isDirect) process.exit(1);
  throw err;
}
