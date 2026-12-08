import assert from 'node:assert/strict';
import { generateKey, getPublicKeySpki, sign, deleteKey, isKeyExportable, getKeyMetadata } from '../server/zatca/windows-ksp.js';
import { signInvoiceXmlWithKsp } from '../server/zatca/signature.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { extractZatcaQr } from '../server/zatca/qr.js';
import { getOfficialSdkRuntime, signWithKsp, validateWithOfficialSdk } from '../server/zatca/runtime-sdk.js';
import { serializeZatcaSignedPropertiesDom4j } from '../server/zatca/c14n.js';
import { generateComplianceSamples } from '../server/zatca/onboarding.js';
import { openDb } from '../server/db.js';
import { getSetting, seedCompany, setSetting } from '../server/core.js';
import { validateIdentity } from '../server/compliance.js';

// DER helpers
function derLen(len){ if(len<0x80)return Buffer.from([len]); const b=[]; let v=len; while(v>0){b.unshift(v&0xff);v>>=8;} return Buffer.from([0x80|b.length,...b]); }
function derSeq(...i){const b=Buffer.concat(i);return Buffer.concat([Buffer.from([0x30]),derLen(b.length),b]);}
function derSet(...i){const b=Buffer.concat(i);return Buffer.concat([Buffer.from([0x31]),derLen(b.length),b]);}
function derOid(oid){const p=oid.split('.').map(Number);const bytes=[40*p[0]+p[1]];for(let i=2;i<p.length;i++){let v=p[i],e=[v&0x7f];v>>=7;while(v>0){e.unshift((v&0x7f)|0x80);v>>=7;}bytes.push(...e);}return Buffer.concat([Buffer.from([0x06,bytes.length]),Buffer.from(bytes)]);}
function derUtf8(s){const b=Buffer.from(s,'utf8');return Buffer.concat([Buffer.from([0x0c]),derLen(b.length),b]);}
function derPrintable(s){const b=Buffer.from(s,'ascii');return Buffer.concat([Buffer.from([0x13]),derLen(b.length),b]);}
function derInt(n){let h=n.toString(16);if(h.length%2)h='0'+h;let b=Buffer.from(h,'hex');if(b[0]&0x80)b=Buffer.concat([Buffer.from([0x00]),b]);return Buffer.concat([Buffer.from([0x02]),derLen(b.length),b]);}
function derTime(d){const p=n=>String(n).padStart(2,'0');const s=p(d.getUTCFullYear()%100)+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds())+'Z';return Buffer.concat([Buffer.from([0x17]),derLen(s.length),Buffer.from(s,'ascii')]);}
function derBitString(b){return Buffer.concat([Buffer.from([0x03]),derLen(b.length+1),Buffer.from([0x00]),b]);}

async function buildSelfSignedCertKsp(keyName, spkiDer) {
  const now=new Date();
  const nb=new Date(now.getTime()-60000), na=new Date(now.getTime()+365*24*3600*1000);
  const cn='EGS-TEST-KSP';
  const name=derSeq(derSet(derSeq(derOid('2.5.4.6'),derPrintable('SA'))),derSet(derSeq(derOid('2.5.4.10'),derUtf8(cn))),derSet(derSeq(derOid('2.5.4.3'),derUtf8(cn))));
  const validity=derSeq(derTime(nb),derTime(na));
  const algoId=derSeq(derOid('1.2.840.10045.4.3.2'));
  const tbs=derSeq(Buffer.concat([Buffer.from([0xa0,0x03,0x02,0x01,0x02])]),derInt(1),algoId,name,validity,name,spkiDer);
  const sigDer=await sign(keyName, tbs);
  const cert=derSeq(tbs,algoId,derBitString(sigDer));
  const b64=cert.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

const keyName=`ZATCA-KSP-E2E-${Date.now()}`;
const [output] = process.argv.slice(2);
assert.ok(output && process.env.ZATCA_SDK_HOME && process.env.ZATCA_XMLSEC_HELPER_DIR && process.env.ZATCA_XMLSEC_CLASSPATH,
  'Usage: node tests/e2e-ksp-signing.mjs <new-output-directory> with SDK and Java helpers configured');
const outDir=path.resolve(output);
fs.mkdirSync(outDir);
const sdkRoot=path.join(process.env.ZATCA_SDK_HOME,'Data','Samples');
const runtime=await getOfficialSdkRuntime();
const ds='http://www.w3.org/2000/09/xmldsig#';
const xades='http://uri.etsi.org/01903/v1.3.2#';
const parse = xml => new DOMParser().parseFromString(xml,'application/xml');
const serialize = doc => new XMLSerializer().serializeToString(doc);
const samples=[
  ['Standard','Invoice','Standard_Invoice'], ['Standard','Credit','Standard_Credit_Note'], ['Standard','Debit','Standard_Debit_Note'],
  ['Simplified','Invoice','Simplified_Invoice'], ['Simplified','Credit','Simplified_Credit_Note'], ['Simplified','Debit','Simplified_Debit_Note'],
];

function reference(doc, id) {
  return [...doc.documentElement.childNodes].find(node => node.localName==='AdditionalDocumentReference' &&
    [...node.childNodes].some(child => child.localName==='ID' && child.textContent.trim()===id));
}

function qrFields(xml) {
  const qr=extractZatcaQr(xml);
  const bytes=Buffer.from(qr,'base64');
  const fields=[];
  for (let i=0; i<bytes.length;) {
    const tag=bytes[i++], length=bytes[i++];
    assert.ok(length && i+length<=bytes.length);
    assert.equal(tag, fields.length+1);
    fields.push(bytes.subarray(i,i+length));
    i+=length;
  }
  return fields;
}

function independentCheck(file) {
  const cp=process.env.ZATCA_XMLSEC_HELPER_DIR+path.delimiter+process.env.ZATCA_XMLSEC_CLASSPATH;
  const execution=spawnSync(runtime.executable,['-cp',cp,'VerifyXades',file],{encoding:'utf8',timeout:30000,windowsHide:true});
  if (execution.error) throw execution.error;
  const result=JSON.parse(execution.stdout);
  console.log('Independent',path.basename(file),`exit=${execution.status}`,execution.stdout.trim());
  return result;
}

function sdkPropertiesMatch(xml) {
  const reference = [...parse(xml).getElementsByTagNameNS(ds,'Reference')]
    .find(node => node.getAttribute('URI') === '#xadesSignedProperties');
  const expected = reference?.getElementsByTagNameNS(ds,'DigestValue').item(0).textContent.trim();
  const hex = createHash('sha256').update(serializeZatcaSignedPropertiesDom4j(xml)).digest('hex');
  return expected === Buffer.from(hex,'ascii').toString('base64');
}

async function verifyOnboardingScope(environment, certificate, keyName) {
  const db=openDb(path.join(outDir,`${environment}-ccsid-fixture.db`));
  try {
    const profile={local_id:'qa-self-signed-ccsid'};
    const stored={issuer_id:profile.local_id,key_id:keyName,
      compliance_credential:{requestID:'test-ccsid',environment,binarySecurityToken:certificate.raw.toString('base64')}};
    const complianceSecretStore={load:async()=>stored};
    seedCompany(db,'QA CCSID onboarding');
    setSetting(db,'company',{...getSetting(db,'company'),vat_number:'399999999900003',cr_number:'1234567890',
      street:'Test Street',building_number:'1234',district:'Test District',city:'Riyadh',postal_code:'12345',country_code:'SA'});
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_config',?)").run(JSON.stringify({locked:true,invoiceType:'1000'}));
    const { documents }=await generateComplianceSamples({profile,db,complianceSecretStore,releaseEnvironment:environment,getSetting,validateIdentity});
    assert.deepEqual(documents.map(doc=>doc.key),['388:01','381:01','383:01']);
    await assert.rejects(()=>signWithKsp({ invoiceXml:documents[0].xml, keyName, certificatePem:certificate.toString(), environment }), /تعذر إثبات/);
    console.log(`PASS: ${environment} generated three real KSP onboarding documents with self-signed CCSID and no operating CRL; operating signer remained blocked`);
  } finally { db.close(); }
}

function checkStampFields(xml, qr, certificate) {
  const doc=parse(xml);
  const refs=[...doc.getElementsByTagNameNS(ds,'Reference')];
  assert.equal(qr[5].toString(),refs.find(node=>node.getAttribute('URI')==='').getElementsByTagNameNS(ds,'DigestValue').item(0).textContent);
  assert.equal(qr[6].toString(),doc.getElementsByTagNameNS(ds,'SignatureValue').item(0).textContent);
  assert.ok(qr[7].equals(certificate.publicKey.export({format:'der',type:'spki'})));
  if (qr.length===9) {
    // The certificate signature is the final BIT STRING in the DER certificate.
    const { fromBER }=certAsn1;
    const signature=fromBER(certificate.raw).result.valueBlock.value[2].valueBlock;
    assert.ok(qr[8].equals(Buffer.from(signature.valueHexView)));
  }
}

function transforms(xml) {
  const doc=parse(xml);
  const invoiceRef=[...doc.getElementsByTagNameNS(ds,'Reference')].find(node=>node.getAttribute('URI')==='');
  return [...invoiceRef.getElementsByTagNameNS(ds,'Transform')].map(node=>[
    node.getAttribute('Algorithm'),node.textContent.trim().replace(/\s+/g,' '),
  ]);
}

const certAsn1=await import('asn1js');
const { X509Certificate }=await import('node:crypto');
try{
  await generateKey(keyName,{production:true});
  assert.equal(await isKeyExportable(keyName),false);
  assert.equal((await getKeyMetadata(keyName)).keyCurve,'secp256k1');
  console.log('PASS: real Windows KSP secp256k1; exportable=false');
  const spki=await getPublicKeySpki(keyName);
  const certPem=await buildSelfSignedCertKsp(keyName, spki);
  const testCertificate=new X509Certificate(certPem);
  assert.ok(testCertificate.verify(testCertificate.publicKey));
  fs.writeFileSync(path.join(outDir,'test_cert.pem'),certPem);
  console.log('Cert created, len', certPem.length);
  let standardsFailures=0;
  let officialStandardsFailures=0;
  for(const [kind, folder, name] of samples){
    const sourceFile=path.join(sdkRoot,kind,folder,`${name}.xml`);
    const source=fs.readFileSync(sourceFile,'utf8');
    const candidate=parse(source);
    const qr=reference(candidate,'QR');
    const expectedPih=reference(candidate,'PIH').getElementsByTagName('cbc:EmbeddedDocumentBinaryObject').item(0).textContent.trim();
    for(const node of [...candidate.documentElement.childNodes]) {
      if (node.localName==='UBLExtensions'||node.localName==='Signature'||node===qr) candidate.documentElement.removeChild(node);
    }
    const r=await signInvoiceXmlWithKsp({invoiceXml:serialize(candidate),keyName,certificatePem:certPem});
    const file=path.join(outDir,`${name}_signed.xml`);
    fs.writeFileSync(file,r.xml);
    assert.equal(extractZatcaQr(r.xml),r.qr);
    const officialQr=qrFields(source), actualQr=qrFields(r.xml);
    const officialCert=new X509Certificate(Buffer.from(parse(source).getElementsByTagNameNS(ds,'X509Certificate').item(0).textContent,'base64'));
    checkStampFields(source,officialQr,officialCert);
    checkStampFields(r.xml,actualQr,testCertificate);
    assert.deepEqual(actualQr.slice(0,6),officialQr.slice(0,6));
    assert.equal(actualQr[5].length,44);
    assert.equal(Buffer.from(actualQr[5].toString(),'base64').length,32);
    console.log('QR tags',name,'SDK',officialQr.map(value=>value.length).join(','),'KSP',actualQr.map(value=>value.length).join(','));
    console.log('Invoice transforms',name,JSON.stringify({ SDK:transforms(source), KSP:transforms(r.xml) }));
    const officialIndependent=independentCheck(sourceFile);
    const independent=independentCheck(file);
    assert.equal(independent.references.find(value=>value.uri==='')?.valid,true);
    assert.equal(independent.invoiceDigestSignatureValid,false);
    assert.equal(independent.hashedInvoiceDigestSignatureValid,true);
    console.log('SDK signing convention',name,JSON.stringify({
      official:{ invoiceHash:officialIndependent.hashedInvoiceDigestSignatureValid, signedProperties:sdkPropertiesMatch(source) },
      ksp:{ invoiceHash:independent.hashedInvoiceDigestSignatureValid, signedProperties:sdkPropertiesMatch(r.xml) },
    }));
    if (!officialIndependent.valid) officialStandardsFailures++;
    if (!independent.valid) standardsFailures++;
    // The Authority stamps the standard clearance response. Local KSP validation of the full stamp applies to simplified documents.
    if (kind==='Simplified') {
      const options={operation:'onboarding-check',expectedPih,certificatePem:certPem,collectInvoiceHash:true};
      const validation=await validateWithOfficialSdk(r.xml,options);
      assert.equal(validation.invoiceHash,r.invoiceHash);
      for (const check of ['XSD','EN','KSA','QR','SIGNATURE','PIH']) assert.ok(validation.checks.some(row=>row.check===check&&row.result==='PASSED'),check);
      console.log('Official SDK',name,JSON.stringify(validation.checks));
      if (folder==='Invoice') {
        const documentMutations=[
          ['document',doc=>{doc.getElementsByTagName('cbc:ID').item(0).textContent+='-QA';}],
          ['signature',doc=>{const node=doc.getElementsByTagNameNS(ds,'SignatureValue').item(0);const bytes=Buffer.from(node.textContent,'base64');bytes[bytes.length-1]^=1;node.textContent=bytes.toString('base64');}],
          ['properties',doc=>{doc.getElementsByTagNameNS(xades,'SigningTime').item(0).textContent='2026-01-01T00:00:00';}],
        ];
        for (const [target, mutate] of documentMutations) {
          const changed=parse(r.xml);
          mutate(changed);
          await assert.rejects(()=>validateWithOfficialSdk(serialize(changed),options), error=>{
            assert.match(error.message,/XML/);
            console.log('Official SDK rejected tampered',target,error.message);
            return true;
          });
        }
      }
    }
  }
  console.log(`Independent XAdES failures: official SDK ${officialStandardsFailures}/${samples.length}; KSP ${standardsFailures}/${samples.length}`);
  await verifyOnboardingScope('simulation',testCertificate,keyName);
  await verifyOnboardingScope('production',testCertificate,keyName);
  if (standardsFailures || officialStandardsFailures) process.exitCode=1;
}finally{
  await deleteKey(keyName).catch(()=>{});
  console.log('Cleanup: deleted');
}
