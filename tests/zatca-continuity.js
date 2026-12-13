import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { nowRiyadh } from '../server/lib.js';
import { claimComplianceWork, createInvoice, getInvoice, legacyCrlBlock, missingCrlBlock, prepareComplianceIssue,
  recordClearanceAccepted, recordComplianceCredentialStatus, resumeCrlBlockedWork, seedCompany, setSetting } from '../server/core.js';
import { createComplianceIssuance } from '../server/zatca/issuance.js';
import { createOnlineCrlFetcher } from '../server/zatca/online-revocation.js';
import { certificateRevocationEvidence } from '../server/zatca/revocation.js';
import { archivedSigningCertificate, prepareOperatingStamp, prepareLinkedOperatingStamp } from '../server/zatca/runtime-sdk.js';
import { windowsEvidenceFailure } from '../server/zatca/windows-certificate.js';
import { renderInvoice } from '../server/render.js';
import { invoiceIssued, pendingInvoiceMessage } from '../web/invoice-outcome.js';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-continuity-'));
const db = openDb(path.join(root, 'continuity.db'));
const company = { name_ar:'منشأة اختبار الاستمرارية',vat_number:'300000000000003',cr_number:'1234567890',street:'شارع الاختبار',
  building_number:'1234',district:'حي الاختبار',city:'الرياض',postal_code:'12345',country_code:'SA' };
const pki = diagnosticPki();
const linkedIssuer = diagnosticPki({issuerName:'PRZEINVOICESCA1-CA'});
const request = async (_uri,{kind}) => ({items:[kind==='issuer'?pki.ca.raw:pki.makeCrl()]});
const automatic = createOnlineCrlFetcher({ request, loadAnchors: () => [pki.root] });
const expiry = pki.leaf.validToDate.toISOString();
const valid = {state:'valid',expiresAt:expiry};
const missing = {state:'unknown',code:'crl-missing',expiresAt:expiry};
const authorized = {state:'authorized',evidence:'crl-missing',expiresAt:expiry};
const partner = () => Number(db.prepare(`INSERT INTO parties(name_ar,vat_number,entity_type,street,building_number,district,city,postal_code,country_code)
  VALUES(?,?,?,?,?,?,?,?,?)`).run('عميل اختبار','399999999800003','business',company.street,company.building_number,company.district,company.city,company.postal_code,'SA').lastInsertRowid);
const qr = Buffer.from('test qr').toString('base64');
const withQr = xml => xml.replace('</Invoice>',`<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>${qr}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>`);
const hash = xml => createHash('sha256').update(xml).digest('base64');
const queue = id => db.prepare('SELECT state,last_error FROM regulatory_queue WHERE invoice_id=?').get(id);
const archived = (id,kind) => db.prepare('SELECT content,sha256 FROM invoice_documents WHERE invoice_id=? AND kind=?').get(id,kind);
const journals = id => db.prepare("SELECT count(*) AS total FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(id).total;
const emissions = [];
let signCount = 0, stampChecks = 0, stamp = valid, reporting = authorized, clearance = authorized;
let sdkFailure;
const flow = createComplianceIssuance({
  signer: async ({invoiceXml,invoiceHash,stamp: preparedStamp}) => {
    assert.equal(typeof preparedStamp, 'function');
    signCount++;
    return {xml:withQr(invoiceXml),invoiceHash,qr};
  },
  certificateStatus: async purpose => {
    if (purpose !== 'stamp') return purpose === 'reporting' ? reporting : clearance;
    const prepared = await prepareLinkedOperatingStamp({ keyName: 'isolated-test-key', certificatePem: linkedIssuer.leaf.toString(), environment: 'production' },
      async () => { stampChecks++; return stamp; });
    return { ...prepared, expiresAt: expiry };
  },
  validateXml: async (xml,{operation}) => {
    if(operation===sdkFailure)throw new Error('توقف مدقق مسار واحد في الاختبار');
    return {passed:true,xmlSha256:hash(xml)};
  },
  transport:{async submit(request){
    emissions.push({operation:request.operation,uuid:request.uuid,hash:request.invoiceHash,xml:request.xml});
    return request.operation==='reporting'?{state:'accepted',httpStatus:200,result:{reportingStatus:'REPORTED'}}:
      {state:'accepted',httpStatus:200,result:{clearanceStatus:'CLEARED',clearedInvoice:Buffer.from(withQr(request.xml)).toString('base64')}};
  }},
});

try {
  seedCompany(db,company.name_ar);
  setSetting(db,'company',company);
  const customer = partner();
  const invoice = standard => createInvoice(db,1,{draft:true,...(standard?{invoice_kind:'standard',party_id:customer,supply_date:nowRiyadh().date}:{}),
    lines:[{description:'خدمة اختبار',qty:1,unit_price:'100.00',vat_rate:15}]});
  stamp = await automatic(pki.leaf, 'production');
  assert.equal(stamp?.state, 'valid');
  assert.equal(stamp.source, 'online-crl');
  assert.ok(stamp.validUntil > Date.now());
  const first = invoice(false);
  assert.equal((await flow.issue(db,first)).state,'issued');
  assert.equal(stampChecks, 1);
  const firstDocument = archived(first,'signed_xml');
  const firstIdentity = getInvoice(db,first).uuid;
  db.prepare("UPDATE regulatory_queue SET state='blocked',last_error=? WHERE invoice_id=?").run(missingCrlBlock,first);

  const blockedStandard = invoice(true);
  const prepared = prepareComplianceIssue(db,blockedStandard);
  db.prepare("UPDATE regulatory_queue SET state='retry' WHERE invoice_id=?").run(blockedStandard);
  clearance = {state:'mismatch',message:'اعتماد تخليص غير مطابق'};
  stamp = missing;
  const parallel = await flow.processQueue(db);
  assert.equal(parallel.clearance[0].state,'error');
  assert.equal(parallel.reporting[0].state,'accepted');
  assert.equal(queue(blockedStandard).state,'blocked');
  assert.match(queue(blockedStandard).last_error,/credential:mismatch/);
  assert.equal(journals(first),1);
  assert.deepEqual(archived(first,'signed_xml'),firstDocument);
  assert.deepEqual(emissions,[{operation:'reporting',uuid:firstIdentity,hash:getInvoice(db,first).hash,xml:firstDocument.content}]);
  assert.equal(signCount,1);
  assert.equal((await flow.reportReady(db)).length,0);

  // Auth/identity failures and acceptance from an earlier attempt are never released as CRL holds.
  recordComplianceCredentialStatus(db,valid);
  assert.equal(queue(blockedStandard).state,'blocked');
  assert.equal(resumeCrlBlockedWork(db,blockedStandard,'clearance'),false);
  assert.equal(resumeCrlBlockedWork(db,first,'reporting'),false);
  assert.equal(getInvoice(db,blockedStandard).uuid,prepared.uuid);
  assert.equal(getInvoice(db,blockedStandard).hash,prepared.hash);
  db.prepare("UPDATE regulatory_queue SET state='rejected' WHERE invoice_id=?").run(blockedStandard);

  const unsigned = invoice(false);
  const waiting = await flow.issue(db,unsigned);
  assert.equal(waiting.state,'draft');
  assert.equal(waiting.code,'crl-missing');
  assert.ok(!invoiceIssued(waiting));
  assert.match(pendingInvoiceMessage(waiting),/لم يصدر/);
  assert.equal(queue(unsigned),undefined);
  assert.equal(stampChecks, 2);
  assert.equal(journals(unsigned),0);
  assert.equal(signCount,1);
  assert.equal(getInvoice(db,unsigned).status,'draft');
  const flags = 'PartialChain, RevocationStatusUnknown, OfflineRevocation';
  const windowsUnknown = { state: 'unknown', code: 'WINDOWS_CHAIN_UNVERIFIED', flags };
  stamp = windowsUnknown;
  const retry = await flow.issue(db,unsigned);
  assert.equal(retry.state,'draft');
  assert.equal(retry.code,windowsUnknown.code);
  assert.equal(retry.flags,flags);
  assert.match(pendingInvoiceMessage(retry),/PartialChain.*OfflineRevocation/);
  assert.equal(queue(unsigned),undefined);
  assert.equal(journals(unsigned),0);
  assert.equal(signCount,1);
  const draftHtml = renderInvoice({inv:getInvoice(db,unsigned),company,s:{showSignature:true}});
  assert.match(draftHtml,/مسودة غير صادرة/);
  assert.doesNotMatch(draftHtml,/onclick="print\(\)"|id="qr"|ختم المنشأة/);

  stamp = valid;
  const waitsForReporting = invoice(false);
  assert.equal((await flow.issue(db,waitsForReporting)).state,'issued');
  stamp = missing;
  const second = invoice(true);
  const prior = prepareComplianceIssue(db,second);
  db.prepare("UPDATE regulatory_queue SET state='blocked',last_error=? WHERE invoice_id=?").run(missingCrlBlock,second);
  clearance = authorized;
  reporting = {state:'unavailable',message:'محاكاة تعذر الإبلاغ'};
  const result = await flow.processQueue(db);
  assert.equal(result.clearance[0].state,'issued');
  assert.equal(result.reporting[0].state,'error');
  assert.equal(queue(waitsForReporting).state,'ready');
  assert.equal(journals(second),1);
  const sent = emissions.at(-1);
  assert.deepEqual(sent,{operation:'clearance',uuid:prior.uuid,hash:prior.hash,xml:prior.xml});
  assert.equal(signCount,2);
  assert.equal((await flow.issue(db,second)).replayed,true);
  assert.equal(emissions.length,2);

  const cleared = invoice(true);
  const {xml} = prepareComplianceIssue(db,cleared);
  const {startedAt} = claimComplianceWork(db,cleared,'clearance');
  recordClearanceAccepted(db,cleared,{startedAt,clearedXml:withQr(xml),responseCode:200});
  clearance = {state:'unknown'};
  assert.equal((await flow.retryClearances(db))[0].id,cleared);
  assert.equal(journals(cleared),1);
  assert.equal(emissions.length,2);

  const legacy = invoice(true);
  prepareComplianceIssue(db,legacy);
  db.prepare("UPDATE regulatory_queue SET state='blocked',last_error=? WHERE invoice_id=?").run(legacyCrlBlock,legacy);
  clearance = authorized;
  assert.equal((await flow.issue(db,legacy)).state,'issued');
  assert.equal(journals(legacy),1);
  assert.equal(emissions.length,3);
  const legacyValidationFailure = invoice(true);
  prepareComplianceIssue(db,legacyValidationFailure);
  db.prepare("UPDATE regulatory_queue SET state='blocked',last_error=? WHERE invoice_id=?").run(legacyCrlBlock,legacyValidationFailure);
  sdkFailure = 'standard-clearance';
  await assert.rejects(()=>flow.issue(db,legacyValidationFailure),/توقف مدقق/);
  assert.equal(journals(legacyValidationFailure),0);
  assert.equal(emissions.length,3);
  assert.equal((await flow.issue(db,legacyValidationFailure)).state,'blocked');
  db.prepare("UPDATE regulatory_queue SET state='rejected' WHERE invoice_id=?").run(legacyValidationFailure);
  sdkFailure = null;
  stamp = valid;
  reporting = authorized;
  for (const reason of [legacyCrlBlock,missingCrlBlock,'credential:incomplete-chain']) {
    const reserved = invoice(false);
    prepareComplianceIssue(db,reserved);
    const getIdentity = id => db.prepare('SELECT number,uuid,icv,pih FROM invoices WHERE id=?').get(id);
    const identity = getIdentity(reserved);
    db.prepare("UPDATE regulatory_queue SET state='blocked',last_error=? WHERE invoice_id=?").run(reason,reserved);
    const recovered = await flow.processQueue(db);
    assert.equal(recovered.reporting.find(result=>result.id===reserved)?.state,'accepted');
    assert.deepEqual(getIdentity(reserved),identity);
    assert.equal(journals(reserved),1);
  }
  assert.equal(queue(unsigned),undefined);

  const certNode = `<Signed xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:Signature><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${pki.leaf.raw.toString('base64')}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature></Signed>`;
  assert.equal(archivedSigningCertificate(certNode),pki.leaf.toString());
  assert.throws(()=>archivedSigningCertificate('<Unsigned/>'),/شهادة التوقيع/);

  const online = createOnlineCrlFetcher({request});
  assert.equal((await online(pki.leaf,'production',pki.pin)).state,'valid');
  assert.equal(await online(pki.leaf,'production','0'.repeat(64)),null);
  assert.equal(await automatic(pki.leaf, 'simulation'), null);
  const untrustedRequests = [];
  const untrusted = createOnlineCrlFetcher({
    loadAnchors: () => [pki.otherCa],
    request: async (_uri, { kind }) => {
      untrustedRequests.push(kind);
      return { items: [pki.ca.raw, pki.root.raw] };
    },
  });
  assert.equal(await untrusted(pki.leaf, 'production'), null);
  assert.ok(untrustedRequests.length > 0 && untrustedRequests.every(kind => kind === 'issuer'));
  const forged = createOnlineCrlFetcher({ loadAnchors: () => [pki.root],
    request: async (_uri, { kind }) => ({ items: [kind === 'issuer' ? pki.ca.raw : pki.makeCrl({ wrongSignature: true })] }),
  });
  assert.equal(await forged(pki.leaf, 'production'), null);
  let now = Date.now();
  let onlineAvailable = true;
  const intermittent = createOnlineCrlFetcher({ loadAnchors: () => [pki.root], clock: () => now,
    request: async (...args) => onlineAvailable ? request(...args) : null,
  });
  assert.equal((await intermittent(pki.leaf, 'production')).state, 'valid');
  onlineAvailable = false;
  now += 6 * 60 * 1000;
  assert.equal((await intermittent(pki.leaf, 'production')).state, 'valid');
  now += 7 * 86400000;
  assert.equal(await intermittent(pki.leaf, 'production'), null);
  const stale = createOnlineCrlFetcher({request:async (_uri,{kind}) => ({items:[kind==='issuer'?pki.ca.raw:pki.makeCrl({expired:true})]})});
  assert.equal(await stale(pki.leaf,'production',pki.pin),null);
  const revoked = createOnlineCrlFetcher({request:async (_uri,{kind}) => ({items:[kind==='issuer'?pki.ca.raw:pki.makeCrl({revoked:true})]})});
  assert.equal((await revoked(pki.leaf,'production',pki.pin)).state,'revoked');

  let expiryChecks = 0;
  const expiringStamp = await prepareOperatingStamp({ keyName: 'never-used-test-key', certificatePem: pki.leaf.toString(), environment: 'production' },
    async () => ++expiryChecks === 1 ? { state: 'valid', validUntil: Date.now() - 1 } : { state: 'unknown' });
  await assert.rejects(expiringStamp.stamp({invoiceXml:'<Invoice/>'}), { state: 'unknown' });
  assert.equal(expiryChecks, 2);

  let nativeChecks = 0;
  const windowsStamp = await prepareOperatingStamp({ keyName: 'never-used-test-key', certificatePem: pki.leaf.toString(), environment: 'production' },
    async () => ++nativeChecks === 1 ? { state: 'valid', source: 'windows-chain' } : { state: 'revoked', source: 'windows-chain' });
  await assert.rejects(windowsStamp.stamp({invoiceXml:'<Invoice/>'}), { state: 'revoked' });
  assert.equal(nativeChecks, 2);

  let unavailableChecks = 0;
  const unavailableStamp = await prepareOperatingStamp({ keyName: 'never-used-test-key', certificatePem: pki.leaf.toString(), environment: 'production' },
    async () => ++unavailableChecks === 1 ? { state: 'valid', source: 'windows-chain' } : windowsUnknown);
  await assert.rejects(unavailableStamp.stamp({invoiceXml:'<Invoice/>'}), windowsUnknown);
  assert.equal(unavailableChecks, 2);

  process.env.ZATCA_PRODUCTION_CRL = path.join(root,'absent.crl');
  process.env.ZATCA_PRODUCTION_ISSUER_CA = path.join(root,'absent.pem');
  assert.deepEqual(await certificateRevocationEvidence(pki.leaf,'production',{online:false}),
    {state:'verification-unavailable',code:'crl-missing',source:'local-crl'});
  const futureCert = diagnosticPki({ now: new Date(Date.now()+30*86400000) }).leaf;
  assert.equal((await certificateRevocationEvidence(futureCert,'production',{online:false})).state,'not-yet-valid');
  await fs.writeFile(process.env.ZATCA_PRODUCTION_ISSUER_CA,pki.ca.toString());
  await fs.writeFile(process.env.ZATCA_PRODUCTION_CRL,pki.makeCrl({expired:true}));
  assert.equal((await certificateRevocationEvidence(pki.leaf,'production',{online:false})).code,'crl-expired');
  await fs.writeFile(process.env.ZATCA_PRODUCTION_CRL,pki.makeCrl({wrongSignature:true}));
  assert.equal((await certificateRevocationEvidence(pki.leaf,'production',{online:false})).state,'invalid-evidence');
  await fs.writeFile(process.env.ZATCA_PRODUCTION_CRL,pki.makeCrl({revoked:true}));
  assert.equal((await certificateRevocationEvidence(pki.leaf,'production',{online:false})).state,'revoked');
  const outage = {state:'verification-unavailable',code:'TIMEOUT',source:'online-crl'};
  const stampOptions = { keyName:'isolated-test-key',certificatePem:linkedIssuer.leaf.toString(),environment:'production' };
  assert.equal((await prepareOperatingStamp(stampOptions,async()=>outage)).stamp,undefined);
  // The ordinary linked operating path uses the same policy regardless of transport.
  for (const environment of ['production','simulation','sandbox']) {
    const linked = {...stampOptions,environment};
    const outageStamp = await prepareLinkedOperatingStamp(linked,async()=>outage);
    assert.equal(outageStamp.state,environment==='simulation'?'unverified-offline-allowed':'verification-unavailable');
    assert.equal(typeof outageStamp.stamp,environment==='simulation'?'function':'undefined');
    assert.equal(outageStamp.code,outage.code);
    for (const state of ['verification-unavailable','incomplete-chain','invalid-evidence','unknown','not-yet-valid','expired','mismatch','unavailable','revoked']) {
      if (environment==='simulation' && state==='verification-unavailable') continue;
      const result = await prepareLinkedOperatingStamp(linked,async()=>({state}));
      assert.equal(result.state,state);
      assert.equal(result.stamp,undefined);
      let checks = 0;
      const guarded = await prepareLinkedOperatingStamp(linked,async()=>++checks===1?{state:'valid',source:'windows-chain'}:{state});
      await assert.rejects(guarded.stamp({invoiceXml:'<Invoice/>'}), {state});
      assert.equal(checks,2);
    }
  }
  const softwareSimulation = await prepareLinkedOperatingStamp({
    ...stampOptions,environment:'simulation',keyName:null,privateKeyPem:'isolated-test-key',
  },async()=>outage);
  assert.equal(softwareSimulation.state,'unverified-offline-allowed');
  assert.equal(typeof softwareSimulation.stamp,'function');
  const noProtectedKey = await prepareLinkedOperatingStamp({ ...stampOptions, keyName: null,
    privateKeyPem:'must-not-use-production-software-key' }, async()=>({state:'valid'}));
  assert.equal(noProtectedKey.state,'unavailable');
  assert.equal(noProtectedKey.stamp,undefined);
  const classify = flags => windowsEvidenceFailure({state:'unknown',code:'WINDOWS_CHAIN_UNVERIFIED',flags}).state;
  assert.equal(classify('PartialChain, RevocationStatusUnknown, OfflineRevocation'),'incomplete-chain');
  assert.equal(classify('RevocationStatusUnknown, OfflineRevocation'),'verification-unavailable');
  assert.equal(classify('PartialChain, NotSignatureValid, OfflineRevocation'),'invalid-evidence');
  assert.equal(classify('UntrustedRoot'),'invalid-evidence');
  const incomplete = {state:'incomplete-chain',source:'windows-chain',flags:'PartialChain, RevocationStatusUnknown, OfflineRevocation'};
  for (const proof of [outage,incomplete]) {
    const allowed = await prepareLinkedOperatingStamp(stampOptions,async()=>proof,{activated:true});
    assert.equal(allowed.state,'unverified-offline-allowed');
    assert.equal(typeof allowed.stamp,'function');
  }
  const alternateIssuer = {...stampOptions,certificatePem:pki.leaf.toString()};
  assert.equal((await prepareLinkedOperatingStamp(alternateIssuer,async()=>outage,{activated:true})).code,'issuer-mismatch');
  assert.equal((await prepareLinkedOperatingStamp(alternateIssuer,async()=>({state:'revoked'}),{activated:true})).state,'revoked');
  await fs.writeFile(process.env.ZATCA_PRODUCTION_CRL,pki.makeCrl());
  const trusted = await certificateRevocationEvidence(pki.leaf,'production',{online:false});
  assert.equal(trusted.state,'valid');
  assert.equal(trusted.source,'local-crl');
  assert.ok(trusted.validUntil > Date.now());
  const verifiedAlternate = await prepareLinkedOperatingStamp(alternateIssuer,async()=>trusted);
  assert.equal(verifiedAlternate.state,'valid');
  assert.equal(typeof verifiedAlternate.stamp,'function');
  let alternateChecks = 0;
  const alternateAfterRecheck = await prepareLinkedOperatingStamp(alternateIssuer,
    async()=>++alternateChecks===1?{state:'valid',source:'windows-chain'}:outage,{activated:true});
  await assert.rejects(alternateAfterRecheck.stamp({invoiceXml:'<Invoice/>'}), {state:'mismatch',code:'issuer-mismatch'});
  assert.equal(alternateChecks,2);
  let attemptsBeforeRevocation = 0;
  const guardedOutage = await prepareLinkedOperatingStamp(stampOptions,async()=>++attemptsBeforeRevocation===1?incomplete:{state:'revoked'}, {activated:true});
  await assert.rejects(guardedOutage.stamp({invoiceXml:'<Invoice/>'}), {state:'revoked'});
  console.log('PASS: activated production can prepare an advisory stamp, with issuer and confirmed revocation guards');
  let attempts = 0;
  const measured = createOnlineCrlFetcher({ loadAnchors: () => [pki.root], request: async () => {
    attempts++;
    throw Object.assign(new Error('DNS timed out'), {code:'DNS_TIMEOUT'});
  } });
  const [one,two] = await Promise.all([1,2].map(() =>
    measured(pki.leaf,'production',undefined,{details:true,scopeKey:'production-test-issuer'})));
  assert.equal(one.state,'verification-unavailable');
  assert.equal(one.code,'DNS_TIMEOUT');
  assert.deepEqual(one,two);
  const previousAttempts = attempts;
  assert.deepEqual(await measured(pki.leaf,'production',undefined,{details:true,scopeKey:'production-test-issuer'}),one);
  assert.equal(attempts,previousAttempts);
  await measured(pki.leaf,'production',undefined,{details:true,scopeKey:'another-issuer'});
  assert.ok(attempts>previousAttempts);
  const restrictedRoute = diagnosticPki({ directIssuer:true, hostless:true, revocationUrl:'http://127.0.0.1:18080/list' });
  const restrictedFetcher = createOnlineCrlFetcher({ loadAnchors:() => [restrictedRoute.ca] });
  assert.equal((await restrictedFetcher(restrictedRoute.leaf,'production',undefined,{details:true})).state,
    'verification-unavailable');
  assert.equal((await forged(pki.leaf,'production',undefined,{details:true})).state,'invalid-evidence');
  console.log('PASS: absent CRL preserves unsigned drafts, authenticated reporting and standard clearance stay independent, confirmed outcomes remain immutable, and trusted online CRL evidence is verified');
} finally {
  db.close();
  assert.ok(path.basename(root).startsWith('almuhtariz-continuity-')&&path.dirname(root)===path.resolve(os.tmpdir()));
  await fs.rm(root,{recursive:true,force:true});
}
