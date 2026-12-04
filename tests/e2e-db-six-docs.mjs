import { openDb } from '../server/db.js';
import { setSetting, getSetting, seedCompany } from '../server/core.js';
import { buildInvoiceXml } from '../server/zatca/xml.js';
import { signInvoiceXmlWithKsp } from '../server/zatca/signature.js';
import { generateKey, getPublicKeySpki, sign, deleteKey, isKeyExportable } from '../server/zatca/windows-ksp.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function derLen(l){if(l<0x80)return Buffer.from([l]);const b=[];let v=l;while(v>0){b.unshift(v&0xff);v>>=8;}return Buffer.from([0x80|b.length,...b]);}
function derSeq(...i){const b=Buffer.concat(i);return Buffer.concat([Buffer.from([0x30]),derLen(b.length),b]);}
function derSet(...i){const b=Buffer.concat(i);return Buffer.concat([Buffer.from([0x31]),derLen(b.length),b]);}
function derOid(o){const p=o.split('.').map(Number);const by=[40*p[0]+p[1]];for(let i=2;i<p.length;i++){let v=p[i],e=[v&0x7f];v>>=7;while(v>0){e.unshift((v&0x7f)|0x80);v>>=7;}by.push(...e);}return Buffer.concat([Buffer.from([0x06,by.length]),Buffer.from(by)]);}
function derUtf8(s){const b=Buffer.from(s,'utf8');return Buffer.concat([Buffer.from([0x0c]),derLen(b.length),b]);}
function derPr(s){const b=Buffer.from(s,'ascii');return Buffer.concat([Buffer.from([0x13]),derLen(b.length),b]);}
function derInt(n){let h=n.toString(16);if(h.length%2)h='0'+h;let b=Buffer.from(h,'hex');if(b[0]&0x80)b=Buffer.concat([Buffer.from([0]),b]);return Buffer.concat([Buffer.from([0x02]),derLen(b.length),b]);}
function derTime(d){const p=n=>String(n).padStart(2,'0');const s=p(d.getUTCFullYear()%100)+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds())+'Z';return Buffer.concat([Buffer.from([0x17]),derLen(s.length),Buffer.from(s,'ascii')]);}
function derBit(b){return Buffer.concat([Buffer.from([0x03]),derLen(b.length+1),Buffer.from([0]),b]);}
function rawToDer(r){const ie=buf=>{let i=0;while(i<buf.length-1&&buf[i]===0)i++;let t=buf.subarray(i);if(t[0]&0x80)t=Buffer.concat([Buffer.from([0]),t]);return Buffer.concat([Buffer.from([0x02,t.length]),t]);};return derSeq(ie(r.subarray(0,32)),ie(r.subarray(32,64)));}

async function buildCert(keyName, spki){
  const now=new Date(),nb=new Date(now-60000),na=new Date(now.getTime()+365*24*3600*1000);
  const cn='EGS-TEST-KSP';
  const name=derSeq(derSet(derSeq(derOid('2.5.4.6'),derPr('SA'))),derSet(derSeq(derOid('2.5.4.10'),derUtf8(cn))),derSet(derSeq(derOid('2.5.4.3'),derUtf8(cn))));
  const alg=derSeq(derOid('1.2.840.10045.4.3.2'));
  const tbs=derSeq(Buffer.concat([Buffer.from([0xa0,0x03,0x02,0x01,0x02])]),derInt(1),alg,name,derSeq(derTime(nb),derTime(na)),name,spki);
  const raw=await sign(keyName,createHash('sha256').update(tbs).digest());
  const cert=derSeq(tbs,alg,derBit(rawToDer(raw)));
  return `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}

const dataDir='C:\\ZATCA-Tests\\SDK-Analysis\\appdata';
fs.rmSync(dataDir,{recursive:true,force:true});
process.env.ALMUHTARIZ_DATA=dataDir;
const db=openDb(path.join(dataDir,'smartz.db'));
seedCompany(db,'منشأة اختبار');
const company={...getSetting(db,'company'),name_ar:'منشأة اختبار',vat_number:'300000000000003',activity:'trade',business_activity:'تجارة التجزئة',branch_name:'الرياض',address:'الرياض',email:'t@t.com'};
setSetting(db,'company',company);
const buyer={name_ar:'عميل اختبار',name_en:'Buyer',vat_number:'200000000000003',address:'جدة'};
const outDir='C:\\ZATCA-Tests\\SDK-Analysis\\app_signed';fs.mkdirSync(outDir,{recursive:true});
const keyName=`ZATCA-KSP-E2E-${Date.now()}`;
const types=[['standard','1100'],['standard','1100'],['standard','1100'],['simplified','1100'],['simplified','1100'],['simplified','1100']];
const names=['Standard_Invoice','Standard_Credit_Note','Standard_Debit_Note','Simplified_Invoice','Simplified_Credit_Note','Simplified_Debit_Note'];
try{
  await generateKey(keyName);
  console.log('Exportable:',await isKeyExportable(keyName));
  const certPem=await buildCert(keyName,await getPublicKeySpki(keyName));
  let idx=0;
  for(const [kind,code] of types){
    const docType = idx%3===0?'invoice':(idx%3===1?'credit':'debit');
    const inv={number:`INV-${idx+1}`,uuid:`00000000-0000-4000-8000-00000000000${idx+1}`,issue_date:'2026-12-04',issue_time:'12:00:00',type:code,invoice_kind:kind,document_code:code,due_date:'2026-12-31',lines:[{line_no:1,qty:1,unit_code:'PCE',description:'صنف اختبار',unit_price:100,list_price:100,discount_rate:0,net:100,vat:15,total:115,item_code:'ITEM1'}]};
    const taxes=[{name_ar:'ضريبة القيمة المضافة',name_en:'VAT',rate:15,net:100,vat:15,total:115}];
    const xml=buildInvoiceXml({invoice:inv,company,buyer,taxes,includeQr:true});
    const r=await signInvoiceXmlWithKsp({invoiceXml:xml,keyName,certificatePem:certPem});
    fs.writeFileSync(path.join(outDir,`${names[idx]}_signed.xml`),r.xml);
    console.log('Signed',names[idx],'hash',r.invoiceHash);
    idx++;
  }
  console.log('=== 6 DOCS SIGNED VIA KSP ===');
}finally{
  db.close();
  await deleteKey(keyName).catch(()=>{});
  console.log('Cleanup done');
}