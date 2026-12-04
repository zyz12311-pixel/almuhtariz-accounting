import { generateKey, getPublicKeySpki, sign, deleteKey, isKeyExportable } from '../server/zatca/windows-ksp.js';
import { signInvoiceXmlWithKsp } from '../server/zatca/signature.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
function rawSigToDer(raw){const intEnc=buf=>{let i=0;while(i<buf.length-1&&buf[i]===0)i++;let t=buf.subarray(i);if(t[0]&0x80)t=Buffer.concat([Buffer.from([0x00]),t]);return Buffer.concat([Buffer.from([0x02,t.length]),t]);};return derSeq(intEnc(raw.subarray(0,32)),intEnc(raw.subarray(32,64)));}

async function buildSelfSignedCertKsp(keyName, spkiDer) {
  const now=new Date();
  const nb=new Date(now.getTime()-60000), na=new Date(now.getTime()+365*24*3600*1000);
  const cn='EGS-TEST-KSP';
  const name=derSeq(derSet(derSeq(derOid('2.5.4.6'),derPrintable('SA'))),derSet(derSeq(derOid('2.5.4.10'),derUtf8(cn))),derSet(derSeq(derOid('2.5.4.3'),derUtf8(cn))));
  const validity=derSeq(derTime(nb),derTime(na));
  const algoId=derSeq(derOid('1.2.840.10045.4.3.2'));
  const tbs=derSeq(Buffer.concat([Buffer.from([0xa0,0x03,0x02,0x01,0x02])]),derInt(1),algoId,name,validity,name,spkiDer);
  const digest=createHash('sha256').update(tbs).digest();
  const rawSig=await sign(keyName, digest); // raw R||S
  const sigDer=rawSigToDer(rawSig);
  const cert=derSeq(tbs,algoId,derBitString(sigDer));
  const b64=cert.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

const keyName=`ZATCA-KSP-E2E-${Date.now()}`;
const outDir='C:\\ZATCA-Tests\\SDK-Analysis\\app_signed';
fs.mkdirSync(outDir,{recursive:true});
const samples=[
  ['Standard_Invoice','C:\\ZATCA-SDK\\R3.4.8\\zatca-einvoicing-sdk-Java-238-R3.4.8\\Data\\Samples\\Standard\\Invoice\\Standard_Invoice.xml'],
  ['Standard_Credit_Note','C:\\ZATCA-SDK\\R3.4.8\\zatca-einvoicing-sdk-Java-238-R3.4.8\\Data\\Samples\\Standard\\Credit\\Standard_Credit_Note.xml'],
  ['Standard_Debit_Note','C:\\ZATCA-SDK\\R3.4.8\\zatca-einvoicing-sdk-Java-238-R3.4.8\\Data\\Samples\\Standard\\Debit\\Standard_Debit_Note.xml'],
  ['Simplified_Invoice','C:\\ZATCA-SDK\\R3.4.8\\zatca-einvoicing-sdk-Java-238-R3.4.8\\Data\\Samples\\Simplified\\Invoice\\Simplified_Invoice.xml'],
  ['Simplified_Credit_Note','C:\\ZATCA-SDK\\R3.4.8\\zatca-einvoicing-sdk-Java-238-R3.4.8\\Data\\Samples\\Simplified\\Credit\\Simplified_Credit_Note.xml'],
  ['Simplified_Debit_Note','C:\\ZATCA-SDK\\R3.4.8\\zatca-einvoicing-sdk-Java-238-R3.4.8\\Data\\Samples\\Simplified\\Debit\\Simplified_Debit_Note.xml'],
];
try{
  await generateKey(keyName);
  const exportable=await isKeyExportable(keyName);
  console.log('Exportable:', exportable);
  const spki=await getPublicKeySpki(keyName);
  const certPem=await buildSelfSignedCertKsp(keyName, spki);
  fs.writeFileSync(path.join(outDir,'test_cert.pem'),certPem);
  console.log('Cert created, len', certPem.length);
  for(const [name,p] of samples){
    const invoiceXml=fs.readFileSync(p,'utf8');
    const r=await signInvoiceXmlWithKsp({invoiceXml,keyName,certificatePem:certPem});
    fs.writeFileSync(path.join(outDir,`${name}_signed.xml`),r.xml);
    console.log('Signed', name, 'hash', r.invoiceHash);
  }
  console.log('=== APP KSP SIGNING DONE ===');
}finally{
  await deleteKey(keyName).catch(()=>{});
  console.log('Cleanup: deleted');
}