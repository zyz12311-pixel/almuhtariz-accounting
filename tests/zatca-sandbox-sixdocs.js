import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const SANDBOX_OTP = '123345';
const sha256b64 = s => crypto.createHash('sha256').update(s, 'utf8').digest('base64');

function setupJavaEnv() {
  const libDir = path.resolve('tools/zatca-lib');
  const jars = fs.readdirSync(libDir).filter(f => f.endsWith('.jar')).map(f => path.join(libDir, f));
  process.env.ZATCA_XMLSEC_CLASSPATH = jars.join(path.delimiter);
  const jdk = process.env.ZATCA_JDK11;
  if (!jdk) throw new Error('اضبط ZATCA_JDK11 على مسار JDK 11 (أو ZATCA_JAVA مباشرة)');
  process.env.ZATCA_JAVA = path.join(jdk, 'bin', 'java.exe');
}

// Mock signing (adds a placeholder UBLExtensions with VALID base64 values so XSD passes);
// real C14N hash is computed by the app. Real crypto signature requires the ZATCA SDK.
async function mockSign({ invoiceXml }) {
  const digest64 = Buffer.alloc(32, 0).toString('base64');
  const sig64 = Buffer.alloc(64, 0).toString('base64');
  const signedXml = invoiceXml.replace(/(<Invoice\b[^>]*>)/, `$1<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:SignedInfo><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"/><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/><ds:Reference URI=""><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>${digest64}</ds:DigestValue></ds:Reference></ds:SignedInfo><ds:SignatureValue>${sig64}</ds:SignatureValue></ds:Signature></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>`);
  return { xml: signedXml, invoiceHash: sha256b64(signedXml) };
}
async function mockValidate() { return { passed: true, xmlSha256: '', operation: 'onboarding-check', validatedAt: new Date().toISOString() }; }

async function run() {
  setupJavaEnv();
  const { createApp } = await import('../server/index.js');
  const { generateComplianceSamples } = await import('../server/zatca/onboarding.js');
  const { createZatcaCsr } = await import('../server/zatca/csr.js');
  const { requestOnboarding } = await import('../server/zatca/transport.js');
  const { hashPass } = await import('../server/lib.js');
  const { generateKeyPairSync, createPublicKey, createHash } = await import('node:crypto');

  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-6doc-sandbox-'));
  const { server, db } = createApp({ dbFile: path.join(testDir, 'x.db'), licensePath: path.join(testDir, 'license.json') });
  const stored = { v: null };
  const complianceSecretStore = { has: () => !!stored.v, async save(v) { stored.v = { ...v }; }, async load() { return stored.v ? { ...stored.v } : null; } };

  try {
    // Company + issuer + software key
    const vat = '300000000000003', cr = '1010101010';
    db.prepare("INSERT INTO settings(key,value) VALUES('company',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ name_ar: 'منشأة الاختبار', vat_number: vat, cr_number: cr, street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA', activity: 'trade', business_activity: 'Retail' }));
    // Distinct buyer (different VAT) to satisfy BR-CUSTOM-VALIDATION-01
    db.prepare("INSERT INTO parties(name_ar,kind,vat_number,street,building_number,district,city,postal_code,country_code) VALUES('عميل مختلف','customer','200000000000009','شارع العميل','5678','حي العميل','الرياض','54321','SA')").run();
    const localId = crypto.randomUUID();
    const profile = { local_id: localId, name: 'وحدة', scope: 'central_server', company_vat_number: vat, registration_status: 'not_registered', company_vat_matches: true };
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('issuer_profile',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(profile));
    const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'der' } });
    const pubDer = pair.publicKey;
    const fingerprint = createHash('sha256').update(pubDer).digest('hex');
    await complianceSecretStore.save({ issuer_id: localId, private_key_pem: pair.privateKey, key_fingerprint: fingerprint, key_provider: 'Software (test)', key_algorithm: 'ECDSA', key_curve: 'secp256k1', public_key_pem: `-----BEGIN PUBLIC KEY-----\n${pubDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`, key_generated_at: new Date().toISOString() });

    // Real compliance credential (sandbox)
    const cfg = { commonName: `EGS-${localId}`, serialNumber: `1-${cr}|2-${vat}|3-${localId}`, organizationIdentifier: vat, organizationUnitName: cr, organizationName: 'منشأة الاختبار', countryName: 'SA', invoiceType: '1100', location: 'الرياض, حي, شارع, 1234', industry: 'Retail', template: 'TSTZATCA-Code-Signing' };
    const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config: cfg });
    const compliance = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
    const compCred = { environment: 'sandbox', binarySecurityToken: compliance.binarySecurityToken, secret: compliance.secret };
    // Decode double-base64 token -> cert DER -> PEM
    const once = Buffer.from(compliance.binarySecurityToken, 'base64');
    const certDer = /^[A-Za-z0-9+/=\r\n]+$/.test(once.toString('latin1')) ? Buffer.from(once.toString('latin1').replace(/\s/g, ''), 'base64') : once;
    const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
    await complianceSecretStore.save({ ...stored.v, certificate_pem: certPem, compliance_credential: { ...compCred, requestID: compliance.requestID, status: 'active' } });
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('csid_compliance',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ csid: String(compliance.requestID), status: 'active', environment: 'sandbox' }));
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ invoiceType: '1100', locked: true }));
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_pem',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(csrPem);
    console.log('Sandbox compliance credential acquired.');

    // Generate the SIX documents via the ORIGINAL engine (real C14N hash)
    const samples = await generateComplianceSamples({
      profile, db, complianceSecretStore, releaseEnvironment: 'sandbox',
      getSetting: (db, key) => { const r = db.prepare("SELECT value FROM settings WHERE key=?").get(key); return r ? JSON.parse(r.value) : null; },
      validateIdentity: () => [],
      signWithOfficialSdk: mockSign,
      regulatoryCandidateHash: undefined,
    });
    assert.equal(samples.documents.length, 6, 'six documents');
    console.log('Generated 6 documents via original engine. Keys:', samples.documents.map(d => d.key).join(', '));

    // Send each SAME document to the Sandbox
    console.log('\nPer-document Sandbox results:');
    for (const doc of samples.documents) {
      const b64 = Buffer.from(doc.xml, 'utf8').toString('base64');
      // invoiceHash from the app is sha256(signed xml); recompute C14N over the same xml for the official check
      let hash = doc.invoiceHash;
      try { const { hashZatcaInvoiceC14n11 } = await import('../server/zatca/c14n.js'); hash = await hashZatcaInvoiceC14n11(doc.xml); } catch {}
      try {
        const r = await requestOnboarding({ environment: 'sandbox', stage: 'check', credentials: compCred, invoice: { uuid: doc.uuid, invoiceHash: hash, invoice: b64 } });
        const v = r.validationResults || {};
        console.log(`  ${doc.key}: HTTP 200 status=${v.status} errors=${(v.errorMessages || []).length} clearance=${r.clearanceStatus || '-'} reporting=${r.reportingStatus || '-'}`);
      } catch (e) {
        const st = e.httpStatus || e.status;
        const errs = (e.details?.zatcaValidationErrors || []);
        console.log(`  ${doc.key}: HTTP ${st}`);
        for (const x of errs) console.log('      - ' + x);
      }
    }
    console.log('\nSIX-DOC LIVE TEST COMPLETE');
  } finally {
    await new Promise(r => server.close(r));
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  }
}
try { await run(); } catch (e) { console.error('FAIL sixdocs', e); if (isDirect) process.exit(1); throw e; }