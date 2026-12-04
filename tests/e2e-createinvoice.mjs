import { openDb } from '../server/db.js';
import { seedCompany, createInvoice, setSetting, getSetting } from '../server/core.js';
import { signInvoiceXmlWithKsp } from '../server/zatca/signature.js';
import { generateKey, getPublicKeySpki, sign, deleteKey, isKeyExportable } from '../server/zatca/windows-ksp.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function dl(l){if(l<0x80)return Buffer.from([l]);const b=[];let v=l;while(v>0){b.unshift(v&0xff);v>>=8;}return Buffer.from([0x80|b.length,...b]);}
function ds(...i){const b=Buffer.concat(i);return Buffer.concat([Buffer.from([0x30]),dl(b.length),b]);}
function dset(...i){const b=Buffer.concat(i);return Buffer.concat([Buffer.from([0x31]),dl(b.length),b]);}
function doid(o){const p=o.split('.').map(Number);const by=[40*p[0]+p[1]];for(let i=2;i<p.length;i++){let v=p[i],e=[v&0x7f];v>>=7;while(v>0){e.unshift((v&0x7f)|0x80);v>>=7;}by.push(...e);}return Buffer.concat([Buffer.from([0x06,by.length]),Buffer.from(by)]);}
function du(s){const b=Buffer.from(s,'utf8');return Buffer.concat([Buffer.from([0x0c]),dl(b.length),b]);}
function dp(s){const b=Buffer.from(s,'ascii');return Buffer.concat([Buffer.from([0x13]),dl(b.length),b]);}
function di(n){let h=n.toString(16);if(h.length%2)h='0'+h;let b=Buffer.from(h,'hex');if(b[0]&0x80)b=Buffer.concat([Buffer.from([0]),b]);return Buffer.concat([Buffer.from([0x02]),dl(b.length),b]);}
function dt(d){const p=n=>String(n).padStart(2,'0');const s=p(d.getUTCFullYear()%100)+p(d.getUTCMonth()+1)+p(d.getUTCDate())+p(d.getUTCHours())+p(d.getUTCMinutes())+p(d.getUTCSeconds())+'Z';return Buffer.concat([Buffer.from([0x17]),dl(s.length),Buffer.from(s,'ascii')]);}
function dbit(b){return Buffer.concat([Buffer.from([0x03]),dl(b.length+1),Buffer.from([0]),b]);}
function r2d(r){const ie=buf=>{let i=0;while(i<buf.length-1&&buf[i]===0)i++;let t=buf.subarray(i);if(t[0]&0x80)t=Buffer.concat([Buffer.from([0]),t]);return Buffer.concat([Buffer.from([0x02,t.length]),t]);};return ds(ie(r.subarray(0,32)),ie(r.subarray(32,64)));}
async function cert(k,spki){const n=new Date(),nb=new Date(n-60000),na=new Date(n.getTime()+365*24*3600*1000);const nm=ds(dset(ds(doid('2.5.4.6'),dp('SA'))),dset(ds(doid('2.5.4.10'),du('EGS-TEST'))),dset(ds(doid('2.5.4.3'),du('EGS-TEST'))));const alg=ds(doid('1.2.840.10045.4.3.2'));const tbs=ds(Buffer.concat([Buffer.from([0xa0,0x03,0x02,0x01,0x02])]),di(1),alg,nm,ds(dt(nb),dt(na)),nm,spki);const raw=await sign(k,createHash('sha256').update(tbs).digest());const c=ds(tbs,alg,dbit(r2d(raw)));return '-----BEGIN CERTIFICATE-----\n'+c.toString('base64').match(/.{1,64}/g).join('\n')+'\n-----END CERTIFICATE-----\n';}

const dataDir='C:\\ZATCA-Tests\\SDK-Analysis\\appdata2';
fs.rmSync(dataDir,{recursive:true,force:true});
process.env.ALMUHTARIZ_DATA=dataDir;
const db=openDb(path.join(dataDir,'smartz.db'));
seedCompany(db,'منشأة اختبار');
setSetting(db,'company',{...getSetting(db,'company'),vat_number:'300000000000003',activity:'trade',business_activity:'تجارة التجزئة'});
db.prepare("INSERT INTO items(id,name_ar,unit_price,vat_rate,active,unit_code) VALUES(1,'صنف اختبار',100,15,1,'PCE')").run();
db.prepare("INSERT INTO parties(id,name_ar,vat_number,kind) VALUES(1,'عميل اختبار','200000000000003','customer')").run();
const user={id:1,username:'owner',role:'owner'};
const outDir='C:\\ZATCA-Tests\\SDK-Analysis\\app_signed2';fs.mkdirSync(outDir,{recursive:true});
const keyName=`ZATCA-KSP-CINV-${Date.now()}`;
try{
  await generateKey(keyName);
  const certPem=await cert(keyName,await getPublicKeySpki(keyName));
  for(let i=1;i<=6;i++){
    const inv=createInvoice(db,user,{customer_id:1,party_id:1,branch_id:1,pos_id:1,type:'1100',user:1,lines:[{description:'صنف اختبار',qty:1,unit_price:100,vat_rate:15,item_id:1}],payment:'cash'});
    const row=db.prepare('SELECT number,icv,pih,qr FROM invoices WHERE id=?').get(inv.id);
    console.log(`Doc${i}: number=${row.number} ICV=${row.icv} PIH=${row.pih?.slice(0,16)}...`);
    // build XML from stored invoice + sign
    const full=db.prepare('SELECT * FROM invoices WHERE id=?').get(inv.id);
    const buyer=db.prepare('SELECT * FROM parties WHERE id=1').get();
    const company=getSetting(db,'company');
    const taxes=db.prepare('SELECT * FROM invoice_tax_totals WHERE invoice_id=?').all(inv.id);
    const lines=db.prepare('SELECT * FROM invoice_lines WHERE invoice_id=? ORDER BY line_no').all(inv.id);
    const { buildInvoiceXml }=await import('../server/zatca/xml.js');
    const xml=buildInvoiceXml({invoice:{...full,lines},company,buyer,taxes,includeQr:true});
    const r=await signInvoiceXmlWithKsp({invoiceXml:xml,keyName,certificatePem:certPem});
    fs.writeFileSync(path.join(outDir,`doc${i}.xml`),r.xml);
  }
  console.log('=== 6 DOCS VIA createInvoice (PIH/ICV real) ===');
}finally{db.close();await deleteKey(keyName).catch(()=>{});console.log('Cleanup done');}