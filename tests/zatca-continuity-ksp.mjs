import assert from 'node:assert/strict';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { seedCompany, setSetting } from '../server/core.js';
import { openDb } from '../server/db.js';
import { hashPass } from '../server/lib.js';
import { certificateRevocationEvidence } from '../server/zatca/revocation.js';
import { archivedSigningCertificate, getOfficialSdkRuntime } from '../server/zatca/runtime-sdk.js';
import { deleteKey, generateKey, getKeyMetadata, isKeyExportable } from '../server/zatca/windows-ksp.js';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';

assert.equal(process.platform, 'win32');
assert.ok(process.env.ZATCA_SDK_HOME && !process.env.ZATCA_SDK_COMMAND_CONFIG, 'Use the unmodified official SDK');
await getOfficialSdkRuntime();
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-continuity-real-'));
const keyName = 'Almuhtariz-Isolated-Outage-' + randomUUID();
const dbFile = path.join(root, 'test.db');
const scopeId = randomUUID();
const env = process.argv.includes('--production') ? 'production' : 'simulation';
const prefix = `ZATCA_${env.toUpperCase()}`;
const calls = [];
let app;
let created = false;
let cookie;
const fetchLocal = globalThis.fetch;
async function close() {
  if (!app) return;
  await new Promise(resolve => app.server.close(resolve));
  app.db.close();
  app = null;
}
async function http(method, endpoint, body) {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const res = await fetchLocal(base + endpoint, {
    method, headers: { ...cookie && {cookie}, ...body && {origin:base,'content-type':'application/json'} },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json(), cookie: res.headers.getSetCookie()[0]?.split(';')[0] };
}
process.env[`${prefix}_ISSUER_CA`] = path.join(root, 'absent-issuer.pem');
process.env[`${prefix}_CRL`] = path.join(root, 'absent-list.crl');
delete process.env[`${prefix}_ONLINE_ISSUER_SHA256`];
// Exercise the ordinary createApp and createTransport paths. Intercept fetch
// before creating the app; no request may leave this test process.
globalThis.fetch = async (url, options) => {
  const expected = 'https://gw-fatoora.zatca.gov.sa/e-invoicing/' +
    (env === 'production' ? 'core' : 'simulation') + '/invoices/reporting/single';
  assert.equal(String(url), expected, 'Unexpected external request in isolated test');
  assert.equal(options.method, 'POST');
  const { uuid, invoiceHash, invoice } = JSON.parse(options.body);
  calls.push({uuid,hash:invoiceHash,xml:Buffer.from(invoice,'base64').toString('utf8')});
  return new Response(JSON.stringify(calls.length===1 ? {errorCode:'QA_OUTAGE'} :
    {reportingStatus:'REPORTED'}),{status:calls.length===1?503:200});
};
try {
  await generateKey(keyName, { production: true });
  created = true;
  const key = await getKeyMetadata(keyName);
  const pki = diagnosticPki({ publicKey: createPublicKey(key.publicKeyPem), hostless: true, directIssuer: true });
  assert.equal(await isKeyExportable(keyName), false);
  // This pin belongs only to the generated fixture. Its AIA/CDP contain hostless
  // LDAP URLs, so the isolated production-mode test cannot contact a CRL server.
  if (env==='production') process.env[`${prefix}_ONLINE_ISSUER_SHA256`] = pki.pin;
  const credentials = { username:'owner',password:'isolated-fixture-password' };
  const ca = pki.leaf.toString();
  const stored = { issuer_id:scopeId,key_id:keyName,public_key_pem:key.publicKeyPem,certificate_pem:ca,
    production_credential:{environment:env,requestID:'test-csid',binarySecurityToken:pki.leaf.raw.toString('base64'),secret:'isolated-test'} };
  const store = { has:()=>true,load:async()=>structuredClone(stored),save:async()=>assert.fail('Test credentials must stay unchanged') };
  const initial = openDb(dbFile);
  try {
    seedCompany(initial,'Outage test seller');
    setSetting(initial,'company',{name_ar:'Outage test seller',vat_number:'300000000000003',cr_number:'1010101010',
      street:'Test street',building_number:'1234',district:'Test district',city:'Riyadh',postal_code:'12345',country_code:'SA',activity:'trade'});
    setSetting(initial,'compliance',{mode:env});
    initial.prepare("INSERT INTO users(username,pass,role) VALUES(?,?,'owner')").run(credentials.username,hashPass(credentials.password));
    const set = initial.prepare('INSERT INTO compliance_state(key,value) VALUES(?,?)');
    set.run('issuer_profile',JSON.stringify({local_id:scopeId,name:'Outage test unit',scope:'central_server',
      company_vat_number:'300000000000003',registration_status:'registered'}));
    set.run('csid_production',JSON.stringify({csid:'test-csid',status:'active',environment:env}));
  } finally { initial.close(); }
  const options = {
    dbFile, licensePath:path.join(root,'license.json'), releaseEnvironment:env, complianceSecretStore:store,
  };
  async function start() {
    app = createApp(options);
    await new Promise(resolve => app.server.listen(0,'127.0.0.1',resolve));
    const login = await http('POST','/api/login',credentials);
    assert.equal(login.status,200);
    cookie = login.cookie;
  }
  await start();
  assert.equal((await certificateRevocationEvidence(pki.leaf,env)).state,'verification-unavailable');
  assert.equal((await certificateRevocationEvidence(pki.leaf,'sandbox')).source,'test-environment');
  const item = await http('POST','/api/items',{name_ar:'Outage service',item_kind:'service',unit_price:'100.00',vat_rate:15});
  assert.equal(item.status,200,JSON.stringify(item.data));
  const sale = {request_id:randomUUID(),pos_id:1,lines:[{item_id:item.data.id,qty:1}]};
  const startMs = performance.now();
  const first = await http('POST','/api/pos/sales',sale);
  const elapsed = Math.round(performance.now()-startMs);
  assert.equal(first.status,200,JSON.stringify(first.data));
  assert.equal(first.data.state,'issued',JSON.stringify(first.data));
  const invoice = app.db.prepare('SELECT * FROM invoices WHERE id=?').get(first.data.id);
  const document = app.db.prepare("SELECT content,sha256 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(invoice.id);
  assert.equal(archivedSigningCertificate(document.content),ca);
  assert.ok(invoice.qr);
  const signature = document.content.match(/<(?:\w+:)?SignatureValue[^>]*>([^<]+)<\//)?.[1];
  assert.ok(signature && verify('sha256',Buffer.from(invoice.hash,'base64'),
    createPublicKey(key.publicKeyPem),Buffer.from(signature,'base64')));
  const audit = app.db.prepare("SELECT count(*) AS n FROM audit_events WHERE event='compliance.stamp.verification_unavailable'").get();
  assert.equal(audit.n,1);
  assert.equal(app.db.prepare("SELECT value FROM compliance_state WHERE key='credential_status'").get().value,'verification-unavailable');
  const before = await http('POST','/api/compliance/reporting/run',{});
  assert.equal(before.data.results[0].state,'retry');
  await close();
  await start();
  const replay = await http('POST','/api/pos/sales',sale);
  assert.equal(replay.data.state,'issued');
  assert.equal(replay.data.id,invoice.id);
  app.db.prepare('UPDATE regulatory_queue SET next_attempt_at=? WHERE invoice_id=?').run('2000-01-01T00:00:00Z',invoice.id);
  const retry = await http('POST','/api/compliance/reporting/run',{});
  assert.equal(retry.data.results[0].state,'accepted',JSON.stringify(retry.data));
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(calls[1].xml,document.content);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM invoices WHERE status='issued'").get().n,1);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(invoice.id).n,1);
  const nextStart = performance.now();
  const next = await http('POST','/api/pos/sales',{...sale,request_id:randomUUID()});
  const nextElapsed = Math.round(performance.now()-nextStart);
  assert.equal(next.data.state,'issued',JSON.stringify(next.data));
  const nextInvoice = app.db.prepare('SELECT icv,pih FROM invoices WHERE id=?').get(next.data.id);
  assert.equal(nextInvoice.icv,invoice.icv+1);
  assert.equal(nextInvoice.pih,invoice.hash);
  console.log(`PASS: ordinary ${env} POS policy, isolated gateway fetch, full official SDK and KSP, verified XML signature, audit record, restart, POS replay and identical reporting retry; POS sale ms=`
    + [elapsed,nextElapsed].join(','));
} finally {
  await close();
  globalThis.fetch = fetchLocal;
  try { if (created) await deleteKey(keyName); } finally {
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('almuhtariz-continuity-real-'));
    await fs.rm(root,{force:true,recursive:true});
  }
}
