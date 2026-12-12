import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';
import { captureDiagnostics, probeDiagnosticLaunch } from './fixtures/zatca-diagnostics-ui.js';
import { createWindowsDpapiStore } from '../server/zatca/windows-dpapi.js';
import { createZatcaCsrWithKsp, verifyZatcaCsr } from '../server/zatca/csr.js';
import { deleteKey, generateKey, getKeyMetadata, isKeyExportable } from '../server/zatca/windows-ksp.js';
import { INIT_HASH, setSetting } from '../server/core.js';
import { appendAudit } from '../server/audit.js';
import { nowRiyadh } from '../server/lib.js';

const { ALMUHTARIZ_DIAGNOSTICS_BASELINE_ROOT: baseline, ALMUHTARIZ_DIAGNOSTICS_BUILD_ROOT: candidate,
  ALMUHTARIZ_DIAGNOSTICS_SCREENSHOTS: screenshots, ALMUHTARIZ_DIAGNOSTICS_PLAYWRIGHT: playwright,
  ALMUHTARIZ_DIAGNOSTICS_BROWSER: browserPath, ALMUHTARIZ_QA_SETUP_BASELINE: setupBaseline,
  ALMUHTARIZ_QA_SETUP_CANDIDATE: setupCandidate, ALMUHTARIZ_QA_SETUP_LOGS: setupLogs,
  ALMUHTARIZ_QA_BASELINE_VERSION: baselineVersion,
  ALMUHTARIZ_QA_CONTINUITY: continuity, ALMUHTARIZ_QA_REVOCATION_HISTORY: revocationUpgrade,
  ALMUHTARIZ_QA_DIAGNOSTIC_GATING: diagnosticGating, ALMUHTARIZ_QA_ORIGINAL_RUNTIME: originalRuntime } = process.env;
assert.ok(process.platform === 'win32' && (baseline || (setupBaseline && baselineVersion)) && candidate, 'Windows build paths are required');
assert.ok(Boolean(setupBaseline) === Boolean(setupCandidate) || (!setupBaseline && originalRuntime));
const importFrom = (root, file) => import(pathToFileURL(path.join(root, file)).href);
const qa = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-diag-upgrade-'));
const previousProfile = process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA = qa;
const database = path.join(qa, 'upgrade.db');
const credentialsPath = path.join(qa, 'credentials.dpapi');
const store = createWindowsDpapiStore(credentialsPath);
const keyName = `Almuhtariz-Diagnostics-Upgrade-Test-${randomUUID()}`;
const hasher = value => createHash('sha256').update(value).digest('hex');
const includeSimplified = continuity || diagnosticGating;
const dataScope = includeSimplified ? '1100' : '1000';
let app;
let renewalTestKey;
const exec = promisify(execFile);
const installed = path.join(qa, 'installed-app');
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
const distributionLookups = [];
if(revocationUpgrade || diagnosticGating)globalThis.fetch=(url,options)=>{
  assert.equal(new URL(url).hostname,'127.0.0.1','External test traffic must use an explicit mock');
  return originalFetch(url,options);
};
if (diagnosticGating || continuity) {
  dns.lookup = (host, ...args) => {
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return originalLookup(host, ...args);
    distributionLookups.push(host);
    return Promise.reject(new Error('Diagnostic distribution lookups are disabled during isolated QA'));
  };
  syncBuiltinESMExports();
}

async function installSetup(file, source, label) {
  const logs = setupLogs || qa;
  const log = path.join(logs, `setup-${label}.log`);
  await exec(file, ['/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/NOICONS',`/DIR=${installed}`,`/LOG=${log}`], {
    timeout:180000,windowsHide:true,
  });
  const verifier = 'tools/seal-acceptance-evidence.js';
  const node = path.join(installed, 'runtime', 'node.exe');
  await fs.access(path.join(installed,'Almuhtariz.exe'));
  await exec(node, ['--no-warnings',path.join(installed,verifier),'--verify-installer-bundle'], {windowsHide:true});
  const digest = root => exec(node,['--no-warnings',path.join(root,verifier),'--runtime-digest'], {windowsHide:true});
  if (source) {
    const [installedDigest, expectedDigest] = await Promise.all([digest(installed),digest(source)]);
    assert.equal(installedDigest.stdout.trim(),expectedDigest.stdout.trim());
  }
  console.log(`PASS: actual Setup.exe (${label}) installed the expected signed Windows runtime.`);
}

async function snapshotBaselineRuntime() {
  // Node caches the imported modules by URL. Keep the old code at a separate path so
  // the in-place install can be tested in the same process with a fresh module graph.
  const root = path.join(qa, 'baseline-runtime');
  for (const name of ['server', 'web', 'acceptance-evidence', 'package.json']) {
    await fs.cp(path.join(installed, name), path.join(root, name), { recursive: true });
  }
  for (const name of ['node_modules', 'runtime', 'tools']) {
    await fs.symlink(path.join(installed, name), path.join(root, name), 'junction');
  }
  return root;
}

async function start(root, { dbFile = database, credentials = credentialsPath, environment = 'production' } = {}) {
  const { verifyInstalledEngineeringEvidence } = await importFrom(root, 'server/compliance-acceptance.js');
  verifyInstalledEngineeringEvidence();
  const { createApp } = await importFrom(root, 'server/index.js');
  const instance = createApp({ dbFile, licensePath: path.join(qa, 'license.json'), releaseEnvironment: environment, complianceCredentialsPath: credentials });
  await new Promise((resolve, reject) => { instance.server.once('error', reject); instance.server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  const call = async (method, url, body, cookie, origin = base) => {
    const response = await fetch(base + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json', origin } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  return { ...instance, base, call };
}

async function stop() {
  if (!app) return;
  await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
  app.db.close();
  app = undefined;
}

function snapshot(db) {
  return Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .filter(({ name }) => /^[a-z_][a-z_0-9]*$/i.test(name)).map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
}

// This fixture deliberately has an untrusted synthetic issuer chain. Missing files
// do not override an indeterminate/invalid chain; a classified source outage is
// tested separately with the ordinary operating path and isolated gateway.
async function checkInstalledContinuity(owner) {
  process.env.ZATCA_PRODUCTION_ISSUER_CA = path.join(qa,'absent-issuer.pem');
  process.env.ZATCA_PRODUCTION_CRL = path.join(qa,'absent-current.crl');
  delete process.env.ZATCA_PRODUCTION_ONLINE_ISSUER_SHA256;
  const item = await app.call('POST','/api/items',{name_ar:'خدمة اختبار نقطة البيع',item_kind:'service',unit_price:'100.00',vat_rate:15},owner);
  assert.equal(item.status,200,JSON.stringify(item.data));
  const body = {request_id:randomUUID(),pos_id:1,lines:[{item_id:item.data.id,qty:1}]};
  const first = await app.call('POST','/api/pos/sales',body,owner);
  assert.equal(first.status,200,JSON.stringify(first.data));
  assert.equal(first.data.state,'draft',JSON.stringify(first.data));
  assert.match(first.data.code,/^WINDOWS_CHAIN_(UNVERIFIED|TIMEOUT|ERROR)$/);
  assert.ok(first.data.reason.includes(first.data.flags || first.data.code));
  assert.equal(app.db.prepare('SELECT number FROM invoices WHERE id=?').get(first.data.id).number, null);
  assert.equal(app.db.prepare('SELECT 1 FROM regulatory_queue WHERE invoice_id=?').get(first.data.id), undefined);
  const replay = await app.call('POST','/api/pos/sales',body,owner);
  assert.equal(replay.data.id,first.data.id);
  assert.equal(replay.data.state,'draft');
  assert.equal(invoiceJournalCount(first.data.id),0);
  const html = await fetch(`${app.base}/api/invoices/${first.data.id}/html?profile=pos`,{headers:{cookie:owner}}).then(response=>response.text());
  assert.match(html,/مسودة غير صادرة/);
  assert.doesNotMatch(html,/onclick="print\(\)"|id="qr"/);
  console.log('PASS: installed production POS keeps one immutable draft on replay for the untrusted synthetic issuer chain without a fiscal receipt or accounting entry.');
}

function standardClearanceRequest() {
  const partyId = app.db.prepare(`INSERT INTO parties(name_ar,vat_number,entity_type,street,building_number,district,city,postal_code,country_code)
    VALUES(?,?,?,?,?,?,?,?,?)`).run('عميل اختبار قياسي','399999999800003','business','شارع الاختبار','1234','حي الاختبار','الرياض','12345','SA').lastInsertRowid;
  return {request_id:randomUUID(),invoice_kind:'standard',party_id:Number(partyId),supply_date:nowRiyadh().date,
    lines:[{description:'خدمة قياسية لاختبار التخليص',qty:1,unit_price:'20.00',vat_rate:15}]};
}

function invoiceJournalCount(id) {
  return app.db.prepare("SELECT COUNT(*) AS count FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(id).count;
}

async function checkStandardClearance(owner, withoutFiles=true) {
  const body=standardClearanceRequest();
  const capture = [];
  const fetchLocal = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(app.base+'/')) return fetchLocal(url,options);
    assert.equal(url,'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/invoices/clearance/single');
    assert.equal(options.headers['Clearance-Status'],'1');
    capture.push(JSON.parse(options.body));
    return new Response(JSON.stringify({validationResults:{errorMessages:[{code:'QA_NOT_A_REAL_GATEWAY',message:'Isolated clearance fixture'}]}}),{status:422});
  };
  try {
    const result = await app.call('POST','/api/invoices',body,owner);
    assert.equal(result.status,200,JSON.stringify(result.data));
    assert.equal(result.data.state,'rejected',JSON.stringify(result.data));
    assert.equal(capture.length,1);
    assert.equal(invoiceJournalCount(result.data.id),0);
    assert.deepEqual(app.db.prepare('SELECT uuid,hash,status FROM invoices WHERE id=?').get(result.data.id),
      Object.assign(Object.create(null),{uuid:capture[0].uuid,hash:capture[0].invoiceHash,status:'draft'}));
    console.log(`PASS: installed production standard invoice passed the official SDK and reached only the simulated clearance gateway${withoutFiles?' without either file':' with verified replacement evidence'}. Rejected clearance did not post.`);
  } finally { globalThis.fetch = fetchLocal; }
}

const issueForRevocation = owner => app.call('POST','/api/invoices',{request_id:randomUUID(),invoice_kind:'simplified',
  lines:[{description:'خدمة اختبار سجل الإلغاء',qty:1,unit_price:'100.00',vat_rate:15}]},owner);

async function testCrl(pki, revoked) {
  process.env.ZATCA_PRODUCTION_ISSUER_CA=path.join(qa,'test-issuer.pem');
  process.env.ZATCA_PRODUCTION_CRL=path.join(qa,'test-current.crl');
  delete process.env.ZATCA_PRODUCTION_ONLINE_ISSUER_SHA256;
  if(pki){
    await fs.writeFile(process.env.ZATCA_PRODUCTION_ISSUER_CA,pki.ca.toString());
    await fs.writeFile(process.env.ZATCA_PRODUCTION_CRL,pki.makeCrl({revoked}));
  }else{
    for(const name of ['test-issuer.pem','test-current.crl'])await fs.unlink(path.join(qa,name)).catch(error=>{if(error.code!=='ENOENT')throw error;});
  }
}

async function checkRevocationUpgrade(owner, originalPki) {
  const read = key => app.db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key)?.value;
  const observed = () => app.db.prepare("SELECT key FROM compliance_state WHERE key GLOB 'revoked_certificate:*' ORDER BY key").all();
  const blocked = async () => {
    const result=await issueForRevocation(owner);
    assert.equal(result.status,400,JSON.stringify(result.data));
    assert.match(result.data.error,/ملغاة/);
  };
  const original=await store.load(), enrolled=read('csid_production');
  const historical = await issueForRevocation(owner);
  assert.equal(historical.data.state,'draft',JSON.stringify(historical.data));
  assert.equal(historical.data.code,'credential-unavailable');
  assert.match(historical.data.reason,/إلغاء مثبت سابقًا/);
  const clearance=await app.call('POST','/api/invoices',standardClearanceRequest(),owner);
  assert.equal(clearance.status,400,JSON.stringify(clearance.data));
  assert.match(clearance.data.error,/إلغاء مثبت سابقًا/);
  assert.equal(observed().length,0);
  assert.ok(read('revocation_legacy_evidence'));
  await testCrl(originalPki,true);
  await blocked();
  assert.equal(observed().length,1);
  await testCrl(null);
  await stop();
  app=await start(setupCandidate?installed:candidate);
  await blocked();
  const clearedHistory=await app.call('POST','/api/invoices',standardClearanceRequest(),owner);
  assert.equal(clearedHistory.status,400,JSON.stringify(clearedHistory.data));
  assert.match(clearedHistory.data.error,/ملغاة/);
  console.log('PASS: revocation confirmed on the original build survives upgrade without files and is scoped only after matching CRL proof; it survives a restart.');

  renewalTestKey=`Almuhtariz-Revocation-Renewal-Test-${randomUUID()}`;
  await generateKey(renewalTestKey,{production:true});
  const renewalKey=await getKeyMetadata(renewalTestKey);
  const renewed=diagnosticPki({publicKey:createPublicKey(renewalKey.publicKeyPem),validityDays:25});
  const issuedAt=new Date().toISOString();
  await store.save({...original,certificate_pem:renewed.leaf.toString(),key_id:renewalTestKey,public_key_pem:renewalKey.publicKeyPem,
    key_provider:renewalKey.keyProvider,key_curve:renewalKey.keyCurve,key_algorithm:renewalKey.keyAlgorithm,key_fingerprint:renewalKey.fingerprint,
    key_generated_at:issuedAt,renewal:{status:'completed',completed_at:issuedAt},
    production_credential:{...renewed.stored.production_credential,requestID:'renewed-operating-fixture'}});
  app.db.prepare("UPDATE compliance_state SET value=? WHERE key='csid_production'").run(JSON.stringify({csid:'renewed-operating-fixture',environment:'production',status:'active',requested_at:issuedAt}));
  await testCrl(renewed,false);
  await checkStandardClearance(owner,false);
  await testCrl(null);
  await checkInstalledContinuity(owner);
  assert.equal(observed().length,1);
  await testCrl(renewed,true);
  await blocked();
  assert.equal(observed().length,2);
  await testCrl(null);
  await stop();
  app=await start(setupCandidate?installed:candidate);
  await blocked();
  await store.save(original);
  app.db.prepare("UPDATE compliance_state SET value=? WHERE key='csid_production'").run(enrolled);
  await blocked();
  assert.equal(observed().length,2);
  console.log('PASS: independent renewed certificate continues without the two files after positive proof; two distinct revocations persist and both remain blocked after restart.');
}

async function ownerCookies(target) {
  const pass = 'isolated-password123';
  const owner = await target.call('POST', '/api/login', { username: 'owner', password: pass });
  const accountant = await target.call('POST', '/api/login', { username: 'accountant', password: pass });
  assert.equal(owner.status, 200);
  assert.equal(accountant.status, 200);
  return { owner: owner.cookie, accountant: accountant.cookie };
}

const endpoint = '/api/local-diagnostics/zatca';
async function checkReportCount(expected) {
  const reports = await fs.readdir(path.join(qa, 'Almuhtariz-Diagnostics', 'zatca-production')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  assert.equal(reports.length, expected);
  assert.deepEqual(distributionLookups, []);
}

async function checkDiagnosticDenial(owner) {
  for (const [url, body] of [[endpoint, { network: true }], [endpoint + '/folder', { id: randomUUID() }]]) {
    const result = await app.call('POST', url, body, owner);
    assert.equal(result.status, 403, JSON.stringify(result.data));
    assert.match(result.data.error, /التفعيل الناجح للإنتاج/);
  }
  await probeDiagnosticLaunch({ base: app.base, playwright, browserPath, available: false, checkReportCount });
}

async function checkUnlinkedDiagnostics(root) {
  for (const environment of ['sandbox', 'production']) {
    app = await start(root, { environment, dbFile: path.join(qa, environment + '-unlinked.db'),
      credentials: path.join(qa, environment + '-absent.dpapi') });
    const credentials = { username: 'owner', password: 'isolated-password123' };
    assert.equal((await app.call('POST', '/api/setup', { ...credentials, company_name: 'منشأة غير مرتبطة' })).status, 200);
    const owner = (await app.call('POST', '/api/login', credentials)).cookie;
    await checkDiagnosticDenial(owner);
    await stop();
    console.log(`PASS: ${environment} unlinked UI hides diagnostics and both endpoints reject the owner without reports or external requests.`);
  }
}

try {
  delete process.env.ZATCA_ACCEPTANCE_EVIDENCE;
  delete process.env.ZATCA_ACCEPTANCE_PUBLIC_KEY;
  if (setupBaseline) await installSetup(setupBaseline, baseline, 'before');
  if (baselineVersion) {
    const readVersion = async root => JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version;
    assert.equal(await readVersion(installed), baselineVersion);
    assert.notEqual(await readVersion(candidate), baselineVersion);
  }
  const baselineRuntime = originalRuntime && diagnosticGating ? originalRuntime :
    setupBaseline ? await snapshotBaselineRuntime() : baseline;
  await generateKey(keyName, { production: true });
  const key = await getKeyMetadata(keyName);
  const pki = diagnosticPki({ publicKey: createPublicKey(key.publicKeyPem) });
  const issuer = randomUUID();
  const csrConfig = { commonName: 'DIAGNOSTICS-UPGRADE-TEST', serialNumber: `1-TST|2-TST|3-${issuer}`, organizationIdentifier: '300000000000003',
    organizationUnitName: 'Riyadh', organizationName: 'Isolated Upgrade Test', countryName: 'SA', invoiceType: dataScope, location: 'RRRD2929', industry: 'Trade', template: 'ZATCA-Code-Signing' };
  const { csrPem } = await createZatcaCsrWithKsp({ keyName, config: csrConfig });
  const csrFingerprint = verifyZatcaCsr(csrPem, csrConfig).publicKeyFingerprint;

  app = await start(baselineRuntime);
  const setup = await app.call('POST', '/api/setup', { username: 'owner', password: 'isolated-password123', company_name: 'منشأة اختبار الترقية', activity: 'trade' });
  assert.equal(setup.status, 200);
  if (diagnosticGating && baselineRuntime !== candidate && !baselineVersion) {
    await probeDiagnosticLaunch({ base: app.base, playwright, browserPath, legacy: true, checkReportCount });
  }
  const linkedOwner = (await app.call('POST', '/api/login', { username: 'owner', password: 'isolated-password123' })).cookie;
  assert.equal((await app.call('POST', '/api/users', { username: 'accountant', password: 'isolated-password123', role: 'accountant' }, linkedOwner)).status, 200);
  setSetting(app.db, 'company', { name_ar: 'منشأة اختبار الترقية', vat_number: '300000000000003', cr_number: '1010101010', street: 'شارع الاختبار',
    building_number: '1234', district: 'حي الاختبار', city: 'الرياض', postal_code: '12345', country_code: 'SA', activity: 'trade', business_activity: 'Trade' });
  setSetting(app.db, 'compliance', { mode: 'production' });
  const credential = { ...pki.stored.production_credential, requestID: 'linked-compliance-fixture' };
  const operating = { ...pki.stored.production_credential, requestID: 'linked-production-fixture' };
  const set = app.db.prepare('INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  set.run('issuer_profile', JSON.stringify({ local_id: issuer, name: 'وحدة اختبار', scope: 'central_server', company_vat_number: '300000000000003', registration_status: 'registered' }));
  await store.save({ issuer_id: issuer, certificate_pem: pki.leaf.toString(), key_id: keyName, key_provider: key.keyProvider, key_curve: key.keyCurve,
    key_algorithm: key.keyAlgorithm, public_key_pem: key.publicKeyPem, key_fingerprint: key.fingerprint, key_generated_at: new Date().toISOString(),
    compliance_credential: credential, production_credential: operating });
  set.run('csid_compliance', JSON.stringify({ csid: credential.requestID, environment: 'production', status: 'active' }));
  set.run('csid_production', JSON.stringify({ csid: operating.requestID, environment: 'production', status: 'active' }));
  set.run('csr_pem', csrPem);
  set.run('csr_fingerprint', csrFingerprint);
  set.run('csr_config', JSON.stringify(csrConfig));
  const codes = ['388:01','381:01','383:01',...(includeSimplified?['388:02','381:02','383:02']:[])];
  const documents = codes.map(code => ({ key: code, uuid: randomUUID(), invoiceHash: createHash('sha256').update(code).digest('base64'), xml: `<fixture>${code}</fixture>` }));
  const checks = Object.fromEntries(documents.map((document, index) => [document.key, { environment: 'production', requestID: credential.requestID,
    uuid: document.uuid, invoiceHash: document.invoiceHash, status: 'PASS', passed: true, checked_at: new Date().toISOString(),
    sdk: { invoiceHash: document.invoiceHash, xmlSha256: createHash('sha256').update(document.xml).digest('base64'), validatedAt: new Date().toISOString(),
      expectedPih: documents[index - 1]?.invoiceHash || INIT_HASH, checks: ['XSD','EN','KSA','PIH',...(document.key.endsWith(':02')?['SIGNATURE','QR']:[])].map(check => ({ check, result: 'PASSED' })) } }]));
  set.run(`compliance_batch_${credential.requestID}_production`, JSON.stringify({ environment: 'production', complianceRequestID: credential.requestID, documents }));
  set.run('onboarding_checks', JSON.stringify(checks));
  await stop();
  app = await start(baselineRuntime);
  const flow = '/api/compliance/flow/status';
  const before = (await app.call('GET', flow, null, linkedOwner)).data;
  assert.equal(before.step, 10, JSON.stringify(before.errors));
  assert.equal(before.stepStatus, 'completed', JSON.stringify(before.errors));
  if (baselineVersion || includeSimplified) assert.deepEqual(before.details.acceptance, { total: 16, passed: 16, pending: 0, failed: 0 });
  const credentialHash = hasher(await fs.readFile(credentialsPath));
  if(revocationUpgrade){
    await testCrl(pki,true);
    const rejection=await issueForRevocation(linkedOwner);
    assert.equal(rejection.status,400,JSON.stringify(rejection.data));
    assert.match(rejection.data.error,/ملغاة/);
    const read=key=>app.db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key)?.value;
    assert.equal(read('credential_status'),'revoked');
    assert.equal(read('proven_revocation_fingerprint'),undefined);
    await testCrl(null);
  }
  await stop();

  const staleFiles = ['server/zatca/production-readiness.js', 'web/legacy-runtime/obsolete.js'];
  const sdkSentinel = path.join(installed, 'runtime', 'zatca-sdk', 'sdk-upgrade-fixture.txt');
  let preInstallDatabaseHash;
  if (baselineVersion) {
    preInstallDatabaseHash = hasher(await fs.readFile(database));
    await fs.mkdir(path.dirname(sdkSentinel), { recursive: true });
    await fs.writeFile(sdkSentinel, 'Existing SDK fixture\n', { flag: 'wx' });
    for (const relative of staleFiles) {
      const file = path.join(installed, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, '// Obsolete runtime fixture\n', { flag: 'wx' });
    }
    const verifier = path.join(installed, 'tools', 'seal-acceptance-evidence.js');
    await assert.rejects(exec(path.join(installed, 'runtime', 'node.exe'), [verifier, '--verify-installer-bundle'], { windowsHide: true }),
      /Installed acceptance evidence is incomplete or invalid/);
  }
  if(setupCandidate)await installSetup(setupCandidate,candidate,'after');
  if (baselineVersion) {
    const backup = (await fs.readdir(installed)).filter(name => name.startsWith('legacy-runtime-backup-'));
    assert.equal(backup.length, 1);
    for (const relative of staleFiles) {
      await assert.rejects(fs.access(path.join(installed, relative)), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(installed, backup[0], relative), 'utf8'), '// Obsolete runtime fixture\n');
    }
    assert.equal(hasher(await fs.readFile(database)), preInstallDatabaseHash);
    assert.equal(hasher(await fs.readFile(credentialsPath)), credentialHash);
    assert.equal(await fs.readFile(sdkSentinel, 'utf8'), 'Existing SDK fixture\n');
    console.log('PASS: the previous installer upgraded in place, retired obsolete files and preserved the database and DPAPI bytes.');
  }
  const runtime = setupCandidate ? installed : candidate;
  if (diagnosticGating) await checkUnlinkedDiagnostics(runtime);
  app = await start(runtime);
  const { owner, accountant } = await ownerCookies(app);
  const proposed = (await app.call('GET', flow, null, owner)).data;
  if (baselineVersion || includeSimplified) assert.deepEqual(proposed.details.acceptance, before.details.acceptance);
  assert.deepEqual([proposed.step, proposed.stepStatus, proposed.mode, proposed.details.csr, proposed.details.key],
    [before.step, before.stepStatus, before.mode, before.details.csr, before.details.key]);
  if (diagnosticGating) {
    assert.equal(proposed.details.productionReady, true);
    await checkDiagnosticDenial(owner);
    console.log('PASS: an active production certificate and completed readiness display without an activation record cannot unlock diagnostics.');
  }
  if (diagnosticGating && process.env.ZATCA_SDK_HOME) {
    setSetting(app.db, 'compliance', { mode: 'development' });
    const readiness = await app.call('POST', '/api/compliance/readiness/check', {}, owner);
    assert.equal(readiness.data.productionReady, true, JSON.stringify(readiness.data));
    assert.equal((await app.call('POST', endpoint, {}, owner)).status, 403);
    const activation = await app.call('PUT', '/api/settings/compliance', { mode: 'production', confirm: true }, owner);
    assert.equal(activation.status, 200, JSON.stringify(activation.data));
    console.log('PASS: the existing readiness and production activation endpoints pass using the local official SDK and isolated credentials.');
  } else {
    const actor = app.db.prepare("SELECT id FROM users WHERE role='owner'").get().id;
    appendAudit(app.db, { actor, event: 'compliance.production_activated', entity_type: 'compliance_flow', entity_id: 'production',
      details: { confirmed_by: actor } });
  }
  if (diagnosticGating) {
    await stop();
    app = await start(runtime);
    const updateProduction = app.db.prepare("UPDATE compliance_state SET value=? WHERE key='csid_production'");
    const originalProduction = app.db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get().value;
    updateProduction.run(JSON.stringify({ ...JSON.parse(originalProduction), status: 'pending' }));
    try {
      const pending = (await app.call('GET', flow, null, owner)).data;
      assert.deepEqual([pending.step, pending.stepStatus], [10, 'current']);
      await probeDiagnosticLaunch({ base: app.base, playwright, browserPath, available: true, checkReportCount });
      const missingFolder = await app.call('POST', endpoint + '/folder', { id: 'invalid' }, owner);
      assert.equal(missingFolder.status, 400, JSON.stringify(missingFolder.data));
      assert.deepEqual((await app.call('GET', flow, null, owner)).data, pending);
      console.log('PASS: previously activated production retains manual diagnostics after restart and later readiness degradation, even without verification files.');
    } finally {
      updateProduction.run(originalProduction);
    }
    const protectedCredentials = await fs.readFile(credentialsPath);
    await fs.writeFile(credentialsPath, 'unreadable isolated DPAPI fixture');
    try {
      assert.equal((await app.call('GET', flow, null, owner)).status, 400);
      await probeDiagnosticLaunch({ base: app.base, playwright, browserPath, available: true, checkReportCount,
        reportCount: 1, readinessUnavailable: true });
      console.log('PASS: after activation the owner can manually diagnose an unreadable credential store even when the readiness response fails.');
    } finally {
      await fs.writeFile(credentialsPath, protectedCredentials);
    }
  }
  const dbBefore = snapshot(app.db);
  assert.equal((await app.call('POST', endpoint, {}, accountant)).status, 403);
  assert.equal((await app.call('POST', endpoint + '/folder', {}, accountant)).status, 403);
  assert.equal((await app.call('POST', endpoint, {}, owner, 'https://elsewhere.example')).status, 403);
  assert.equal((await app.call('POST', endpoint, {}, owner)).data.status, 'unavailable');
  const good = await app.call('POST', endpoint, { issuerPin: pki.pin, issuer: pki.ca.raw.toString('base64'), crl: pki.makeCrl().toString('base64') }, owner);
  assert.equal(good.data.status, 'full', JSON.stringify(good.data));
  await fs.access(path.join(qa, 'Almuhtariz-Diagnostics', 'zatca-production', good.data.id, 'report-ar.txt'));
  if (screenshots && playwright && browserPath) await captureDiagnostics({ base: app.base, owner, pki, screenshots, playwright, browserPath });
  assert.deepEqual(snapshot(app.db), dbBefore);
  assert.deepEqual((await app.call('GET', flow, null, owner)).data, proposed);
  assert.equal(hasher(await fs.readFile(credentialsPath)), credentialHash);
  assert.equal((await getKeyMetadata(keyName)).fingerprint, key.fingerprint);
  assert.equal(await isKeyExportable(keyName), false);
  console.log('PASS: updated linked production fixture retains step 10, signed acceptance, DPAPI bytes, certificate, CSR, non-exportable KSP and every DB table after success and failure');
  if(revocationUpgrade)await checkRevocationUpgrade(owner,pki);
  else if(continuity || diagnosticGating){
    await checkInstalledContinuity(owner);
    if(continuity)await checkStandardClearance(owner);
  }
} finally {
  await stop();
  globalThis.fetch=originalFetch;
  if (diagnosticGating || continuity) {
    dns.lookup = originalLookup;
    syncBuiltinESMExports();
  }
  await deleteKey(keyName).catch(() => {});
  if(renewalTestKey)await deleteKey(renewalTestKey).catch(() => {});
  assert.ok(path.dirname(qa) === path.resolve(os.tmpdir()) && path.basename(qa).startsWith('almuhtariz-diag-upgrade-'));
  if(setupBaseline || setupCandidate){
    const uninstaller=path.join(installed,'unins000.exe');
    if(await fs.access(uninstaller).then(()=>true,()=>false)){
      await exec(uninstaller,['/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART'],{timeout:120000,windowsHide:true});
    }
  }
  process.env.LOCALAPPDATA = previousProfile;
  await fs.rm(qa, { recursive: true, force: true });
}
