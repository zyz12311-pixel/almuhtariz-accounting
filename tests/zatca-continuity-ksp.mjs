import assert from 'node:assert/strict';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { seedCompany, setSetting } from '../server/core.js';
import { openDb } from '../server/db.js';
import { hashPass } from '../server/lib.js';
import { certificateRevocationEvidence } from '../server/zatca/revocation.js';
import { createZatcaCsrWithKsp, verifyZatcaCsr } from '../server/zatca/csr.js';
import { archivedSigningCertificate, getOfficialSdkRuntime, validateWithOfficialSdk } from '../server/zatca/runtime-sdk.js';
import { extractZatcaQr } from '../server/zatca/qr.js';
import { deleteKey, generateKey, getKeyMetadata, isKeyExportable } from '../server/zatca/windows-ksp.js';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';

assert.equal(process.platform, 'win32');
assert.ok(process.env.ZATCA_SDK_HOME && !process.env.ZATCA_SDK_COMMAND_CONFIG, 'Use the unmodified official SDK');
await getOfficialSdkRuntime();
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-continuity-real-'));
const keyName = 'Almuhtariz-Isolated-Outage-' + randomUUID();
const dbFile = path.join(root, 'data', 'test.db');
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
  if (calls.length===1) throw Object.assign(new TypeError('Isolated connection loss'),{code:'ECONNRESET'});
  return Response.json({reportingStatus:'REPORTED'});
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
  const csrConfig = { commonName:'CONTINUITY-TEST', serialNumber:`1-TST|2-TST|3-${scopeId}`,
    organizationIdentifier:'300000000000003', organizationUnitName:'Riyadh', organizationName:'Outage test seller',
    countryName:'SA', invoiceType:'0100', location:'RRRD2929', industry:'Trade',
    template:env==='production' ? 'ZATCA-Code-Signing' : 'PREZATCA-Code-Signing' };
  const {csrPem} = await createZatcaCsrWithKsp({keyName,config:csrConfig});
  const csrFingerprint = verifyZatcaCsr(csrPem,csrConfig).publicKeyFingerprint;
  const ca = pki.leaf.toString();
  const stored = { issuer_id:scopeId,key_id:keyName,public_key_pem:key.publicKeyPem,certificate_pem:ca,
    production_credential:{environment:env,requestID:'test-csid',binarySecurityToken:pki.leaf.raw.toString('base64'),secret:'isolated-test'} };
  let current = stored;
  const store = { has:()=>true,load:async()=>structuredClone(current),save:async()=>assert.fail('Test credentials must stay unchanged') };
  await fs.mkdir(path.dirname(dbFile));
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
    set.run('csr_pem',csrPem);
    set.run('csr_fingerprint',csrFingerprint);
    set.run('csr_config',JSON.stringify(csrConfig));
  } finally { initial.close(); }
  const options = {
    dbFile, licensePath:path.join(root,'license.json'), releaseEnvironment:env, complianceSecretStore:store,
    reportingIntervalMs: 3600000,
  };
  async function start() {
    app = createApp(options);
    await new Promise(resolve => app.server.listen(0,'127.0.0.1',resolve));
    const login = await http('POST','/api/login',credentials);
    assert.equal(login.status,200);
    cookie = login.cookie;
  }
  await start();
  const readVerification = () => JSON.parse(app.db.prepare("SELECT value FROM compliance_state WHERE key='credential_verification'").get()?.value || 'null');
  const waitForVerification = async predicate => {
    const deadline = performance.now()+70000;
    do {
      const current = readVerification();
      if (current && predicate(current)) return current;
      await delay(350);
    } while (performance.now()<deadline);
    assert.fail(`Expected a periodic verification result. Last result: ${JSON.stringify(readVerification())}`);
  };
  const checkUnavailable = state => {
    assert.equal(state.state,'verification-unavailable');
    assert.equal(state.last_success_at,null);
  };
  const startup = await waitForVerification(() => true);
  checkUnavailable(startup);
  checkUnavailable(await waitForVerification(state => state.last_attempt_at > startup.last_attempt_at));
  assert.equal(calls.length,0);
  assert.equal((await certificateRevocationEvidence(pki.leaf,env)).state,'verification-unavailable');
  assert.equal((await certificateRevocationEvidence(pki.leaf,'sandbox')).source,'test-environment');
  const item = await http('POST','/api/items',{name_ar:'Outage test item',item_kind:'product',track_stock:true,
    opening_qty:10,opening_unit_cost:25,unit_price:'100.00',vat_rate:15});
  assert.equal(item.status,200,JSON.stringify(item.data));
  const sale = {request_id:randomUUID(),pos_id:1,lines:[{item_id:item.data.id,qty:1}]};
  const latencies = [];
  async function issue(request, previous) {
    const start = performance.now();
    const result = await http('POST','/api/pos/sales',request);
    latencies.push(Math.round(performance.now()-start));
    assert.equal(result.status,200,JSON.stringify(result.data));
    assert.equal(result.data.state,'issued',JSON.stringify(result.data));
    const invoice = app.db.prepare('SELECT * FROM invoices WHERE id=?').get(result.data.id);
    const document = app.db.prepare("SELECT content FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(invoice.id);
    assert.equal(archivedSigningCertificate(document.content),ca);
    assert.equal(extractZatcaQr(document.content),invoice.qr);
    const tlv = Buffer.from(invoice.qr,'base64');
    const tags = [];
    let offset = 0;
    while (offset < tlv.length) {
      assert.ok(offset+2 <= tlv.length && tlv[offset+1] > 0 && offset+2+tlv[offset+1] <= tlv.length);
      tags.push({tag:tlv[offset],value:tlv.subarray(offset+2,offset+2+tlv[offset+1])});
      offset += 2+tlv[offset+1];
    }
    assert.deepEqual(tags.map(entry => entry.tag),[1,2,3,4,5,6,7,8,9]);
    assert.equal(tags[5].value.toString(),invoice.hash);
    const signature = document.content.match(/<(?:\w+:)?SignatureValue[^>]*>([^<]+)<\//)?.[1];
    assert.ok(signature && verify('sha256',Buffer.from(invoice.hash,'base64'),
      createPublicKey(key.publicKeyPem),Buffer.from(signature,'base64')));
    assert.equal(tags[6].value.toString(),signature);
    if (previous) {
      assert.equal(invoice.icv,previous.icv+1);
      assert.equal(invoice.pih,previous.hash);
    }
    assert.equal(app.db.prepare("SELECT count(*) AS n FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(invoice.id).n,1);
    const movement = app.db.prepare('SELECT delta_micro FROM stock_movements WHERE invoice_id=?').all(invoice.id);
    assert.deepEqual(movement.map(row => row.delta_micro),[-1000000]);
    return { invoice,document };
  }
  const {invoice,document} = await issue(sale);
  const audit = app.db.prepare("SELECT entity_id,details FROM audit_events WHERE event='compliance.stamp.verification_unavailable'").all();
  assert.equal(audit.length,1);
  assert.equal(audit[0].entity_id,String(invoice.id));
  const details = JSON.parse(audit[0].details);
  assert.equal(details.environment,env);
  assert.equal(details.issuer_id,scopeId);
  assert.ok(details.code);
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
  const {invoice:second} = await issue({...sale,request_id:randomUUID()},invoice);
  await issue({...sale,request_id:randomUUID()},second);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM audit_events WHERE event='compliance.stamp.verification_unavailable'").get().n,3);
  const after = await http('POST','/api/compliance/reporting/run',{});
  assert.deepEqual(after.data.results.map(result => result.state),['accepted','accepted']);
  await http('POST','/api/pos/sales',sale);
  assert.equal(calls.length,4);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM invoices WHERE status='issued'").get().n,3);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM journal_entries WHERE source_type='invoice'").get().n,3);
  assert.equal(app.db.prepare('SELECT SUM(delta_micro) AS qty FROM stock_movements WHERE item_id=?').get(item.data.id).qty,7000000);
  const replaceCertificate = leaf => {
    current = {...stored,certificate_pem:leaf.toString(),public_key_pem:undefined,
      production_credential:{...stored.production_credential,binarySecurityToken:leaf.raw.toString('base64')}};
  };
  const blocked = async (expected, setup) => {
    await setup();
    const result = await http('POST','/api/pos/sales',{...sale,request_id:randomUUID()});
    assert.notEqual(result.data.state,'issued',JSON.stringify(result.data));
    assert.equal(app.db.prepare("SELECT value FROM compliance_state WHERE key='credential_status'").get().value,
      expected,JSON.stringify(result.data));
    assert.equal(app.db.prepare("SELECT count(*) AS n FROM invoice_documents WHERE kind='signed_xml'").get().n,3);
  };
  await blocked('expired',() => replaceCertificate(diagnosticPki({publicKey:createPublicKey(key.publicKeyPem),expired:true}).leaf));
  await blocked('mismatch',() => replaceCertificate(diagnosticPki().leaf));
  await fs.writeFile(process.env[`${prefix}_ISSUER_CA`],pki.ca.toString());
  await blocked('invalid-evidence',async () => {
    current = stored;
    await fs.writeFile(process.env[`${prefix}_CRL`],pki.makeCrl({wrongSignature:true}));
  });
  await blocked('revoked',() => fs.writeFile(process.env[`${prefix}_CRL`],pki.makeCrl({revoked:true})));
  await fs.unlink(process.env[`${prefix}_CRL`]);
  await blocked('revoked',() => {});
  assert.equal(calls.length,4);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM journal_entries WHERE source_type='invoice'").get().n,3);
  assert.equal(app.db.prepare('SELECT SUM(delta_micro) AS qty FROM stock_movements WHERE item_id=?').get(item.data.id).qty,7000000);
  const validationStarted = performance.now();
  const sample = await validateWithOfficialSdk(document.content,{
    operation:'simplified-reporting',expectedPih:invoice.pih,certificatePem:ca,
  });
  assert.equal(sample.passed,true);
  const validationMs = Math.round(performance.now()-validationStarted);
  console.log(`PASS: ${env} ordinary POS path, periodic outage status, KSP and official SDK, three sequential XML/QR, retry after restart, inventory and journals, prohibited credentials; POS sale ms=${latencies.join(',')}; one SDK validation ms=${validationMs}`);
} finally {
  await close();
  globalThis.fetch = fetchLocal;
  try { if (created) await deleteKey(keyName); } finally {
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('almuhtariz-continuity-real-'));
    await fs.rm(root,{force:true,recursive:true});
  }
}
