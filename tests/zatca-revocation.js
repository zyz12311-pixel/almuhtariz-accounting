import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { certificateRevocationState, requireCertificateRevocationEvidence } from '../server/zatca/revocation.js';
import { signWithKsp } from '../server/zatca/runtime-sdk.js';

const openssl = process.env.ZATCA_OPENSSL;
if (!openssl) throw new Error('Set ZATCA_OPENSSL and build the Java helpers to run the offline CRL tests');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-crl-'));
const keys = ['ZATCA_SIMULATION_ISSUER_CA', 'ZATCA_SIMULATION_CRL', 'ZATCA_PRODUCTION_ISSUER_CA', 'ZATCA_PRODUCTION_CRL'];
const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const run = (...args) => {
  const command = spawnSync(openssl, args, { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (command.error) throw command.error;
  assert.equal(command.status, 0, command.stderr);
};

try {
  fs.writeFileSync(path.join(dir,'index.txt'),'');
  fs.writeFileSync(path.join(dir,'serial.txt'),'1000\n');
  fs.writeFileSync(path.join(dir,'openssl.cnf'),`[ca]
default_ca = qa
[qa]
database = index.txt
serial = serial.txt
default_md = sha256
default_crl_days = 7
certificate = ca.pem
private_key = ca.key
new_certs_dir = .
policy = policy
[policy]
commonName = supplied
`);
  run('req','-new','-x509','-newkey','rsa:2048','-nodes','-days','30','-subj','/CN=QA CA',
    '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign','-keyout','ca.key','-out','ca.pem');
  run('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=QA unit','-keyout','unit.key','-out','unit.csr');
  run('ca','-batch','-notext','-config','openssl.cnf','-in','unit.csr','-out','unit.pem','-days','14');
  run('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=QA expired unit','-keyout','expired.key','-out','expired.csr');
  run('ca','-batch','-notext','-config','openssl.cnf','-in','expired.csr','-out','expired.pem',
    '-startdate','200101000000Z','-enddate','200102000000Z');
  const unit = fs.readFileSync(path.join(dir,'unit.pem'),'utf8');
  const expired = fs.readFileSync(path.join(dir,'expired.pem'),'utf8');
  const useCrl = filename => { process.env.ZATCA_SIMULATION_CRL = path.join(dir,filename); };
  process.env.ZATCA_SIMULATION_ISSUER_CA=path.join(dir,'ca.pem');
  delete process.env.ZATCA_PRODUCTION_ISSUER_CA;
  delete process.env.ZATCA_PRODUCTION_CRL;
  run('ca','-gencrl','-config','openssl.cnf','-out','fresh.pem');
  useCrl('fresh.pem');
  assert.equal(await certificateRevocationState(unit,'simulation'),'valid');
  assert.equal(await certificateRevocationState(unit,'production'),'unknown');
  assert.equal(await certificateRevocationState(expired,'simulation'),'expired');
  console.log('PASS: issuer-signed offline CRL validates only the configured environment; expired leaf is blocked');

  run('ca','-gencrl','-config','openssl.cnf','-crl_lastupdate','200101000000Z','-crl_nextupdate','200102000000Z','-out','stale.pem');
  useCrl('stale.pem');
  assert.equal(await certificateRevocationState(unit,'simulation'),'unknown');
  const aged = new Date(Date.now()-8*86400000).toISOString().replace(/[-:]/g,'').replace('T','').slice(0,14)+'Z';
  const future = new Date(Date.now()+86400000).toISOString().replace(/[-:]/g,'').replace('T','').slice(0,14)+'Z';
  run('ca','-gencrl','-config','openssl.cnf','-crl_lastupdate',aged,'-crl_nextupdate',future,'-out','overage.pem');
  useCrl('overage.pem');
  assert.equal(await certificateRevocationState(unit,'simulation'),'unknown');
  run('crl','-in','fresh.pem','-outform','DER','-out','altered.der');
  const changed=fs.readFileSync(path.join(dir,'altered.der'));
  changed[changed.length-1]^=1;
  fs.writeFileSync(path.join(dir,'altered.der'),changed);
  useCrl('altered.der');
  assert.equal(await certificateRevocationState(unit,'simulation'),'unknown');
  useCrl('missing.pem');
  await assert.rejects(()=>requireCertificateRevocationEvidence(unit,'simulation'),/تعذر إثبات/);
  console.log('PASS: missing, altered, expired and eight-day-old CRLs fail closed even when NextUpdate is in the future');

  run('ca','-config','openssl.cnf','-revoke','unit.pem','-crl_reason','keyCompromise');
  run('ca','-gencrl','-config','openssl.cnf','-out','revoked.pem');
  useCrl('revoked.pem');
  assert.equal(await certificateRevocationState(unit,'simulation'),'revoked');
  await assert.rejects(()=>signWithKsp({ keyName:'unused-qa-key', invoiceXml:'<Invoice/>', certificatePem:unit, environment:'simulation' }),/ملغاة/);
  console.log('PASS: a revoked certificate is rejected before the KSP signer runs');
} finally {
  for (const [key,value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key]=value;
  }
  fs.rmSync(dir,{recursive:true,force:true});
}
