import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { X509Certificate } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { openDb } from '../server/db.js';
import { getSetting, INIT_HASH, seedCompany, setSetting } from '../server/core.js';
import { validateIdentity } from '../server/compliance.js';
import { generateComplianceSamples } from '../server/zatca/onboarding.js';
import { getOfficialSdkRuntime, signWithOfficialSdk, validateWithOfficialSdk } from '../server/zatca/runtime-sdk.js';

const [output, casesDir] = process.argv.slice(2);
assert.ok(output, 'Usage: node tests/zatca-xml-sdk-matrix.js <new-output-directory> [additional-unsigned-xml-directory]');
const directory=path.resolve(output);
fs.mkdirSync(directory);
const { sdkSettings } = await getOfficialSdkRuntime();
const certificatePem=fs.readFileSync(sdkSettings.certPath,'utf8');
const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'almuhtariz-xml-sdk-matrix-'));
const db=openDb(path.join(workspace,'fixtures.db'));
const profile={local_id:'offline-sdk-qa'};
const stored={issuer_id:profile.local_id,private_key_pem:fs.readFileSync(sdkSettings.privateKeyPath,'utf8'),
  certificate_pem:certificatePem,compliance_credential:{requestID:'sdk-fixture',environment:'sandbox',
    binarySecurityToken:new X509Certificate(certificatePem.startsWith('-----') ? certificatePem : Buffer.from(certificatePem,'base64')).raw.toString('base64')}};

function previousHash(xml) {
  const doc=new DOMParser().parseFromString(xml,'application/xml');
  return [...doc.getElementsByTagName('cac:AdditionalDocumentReference')]
    .find(node=>node.getElementsByTagName('cbc:ID').item(0)?.textContent.trim()==='PIH')
    ?.getElementsByTagName('cbc:EmbeddedDocumentBinaryObject').item(0)?.textContent.trim();
}

async function validate(filename, xml, expectedPih, simplified) {
  const result=await validateWithOfficialSdk(xml,{expectedPih,certificatePem,collectInvoiceHash:true});
  const required = simplified ? ['XSD','EN','KSA','PIH','QR','SIGNATURE'] : ['XSD','EN','KSA','PIH'];
  for (const check of required) assert.ok(result.checks.some(row=>row.check===check&&row.result==='PASSED'), `${filename} ${check}`);
  fs.writeFileSync(path.join(directory,filename),xml);
  fs.writeFileSync(path.join(directory,`${filename}.result.json`),JSON.stringify(result,null,2)+'\n');
  console.log('PASS',filename,required.join('/'),result.invoiceHash);
  return result.invoiceHash;
}

try {
  seedCompany(db,'منشأة عينات الاختبار');
  setSetting(db,'company',{...getSetting(db,'company'),vat_number:'399999999900003',cr_number:'1234567890',
    street:'شارع الاختبار',building_number:'1234',district:'حي الاختبار',city:'الرياض',postal_code:'12345',country_code:'SA'});
  db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_config',?)").run(JSON.stringify({locked:true,invoiceType:'1100'}));
  const { documents }=await generateComplianceSamples({profile,db,complianceSecretStore:{load:async()=>stored},
    releaseEnvironment:'sandbox',getSetting,validateIdentity,signWithOfficialSdk});
  assert.deepEqual(documents.map(doc=>doc.key),['388:01','381:01','383:01','388:02','381:02','383:02']);
  let expected=INIT_HASH;
  for(const doc of documents){
    assert.equal(previousHash(doc.xml),expected);
    expected=await validate(doc.key.replace(':','-')+'.xml',doc.xml,expected,doc.key.endsWith(':02'));
    assert.equal(expected,doc.invoiceHash);
  }
  for(const name of casesDir ? fs.readdirSync(casesDir).filter(name=>name.endsWith('.xml')) : []) {
    const xml=fs.readFileSync(path.join(casesDir,name),'utf8');
    const pih=previousHash(xml);
    assert.ok(pih);
    await validate(name,xml,pih,false);
  }
} finally {
  db.close();
  fs.rmSync(workspace,{recursive:true,force:true});
}
