import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { certificateRevocationState, installedRevocationFiles, requireCertificateRevocationEvidence } from '../server/zatca/revocation.js';
import { signWithKsp } from '../server/zatca/runtime-sdk.js';

const openssl = process.env.ZATCA_OPENSSL;
if (!openssl) throw new Error('Set ZATCA_OPENSSL and build the Java helpers to run the offline CRL tests');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-crl-'));
const keys = ['LOCALAPPDATA', 'ZATCA_SIMULATION_ISSUER_CA', 'ZATCA_SIMULATION_CRL', 'ZATCA_PRODUCTION_ISSUER_CA', 'ZATCA_PRODUCTION_CRL'];
const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const run = (...args) => {
  const command = spawnSync(openssl, args, { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (command.error) throw command.error;
  assert.equal(command.status, 0, command.stderr);
};
const timestamp = milliseconds => new Date(milliseconds).toISOString().replace(/[-:]/g,'').replace('T','').slice(0,14)+'Z';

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
  const issuer = path.join(dir,'ca.pem');
  const pinned = new X509Certificate(fs.readFileSync(issuer)).fingerprint256.replaceAll(':','');
  process.env.LOCALAPPDATA=path.join(dir,'profile');
  for (const name of keys.slice(1)) delete process.env[name];
  const installedRoot = process.env.ZATCA_QA_INSTALL_ROOT;
  const provisioner = installedRoot ? path.join(installedRoot,'installer','provision-zatca-crl.mjs') :
    fileURLToPath(new URL('../installer/provision-zatca-crl.mjs', import.meta.url));
  const provisionerNode = installedRoot ? path.join(installedRoot,'runtime','node.exe') : process.execPath;
  const provision = (file, expected = pinned) => spawnSync(provisionerNode,
    [provisioner,'simulation',issuer,path.join(dir,file),expected], { encoding:'utf8', windowsHide:true, timeout:30000 });
  const now = Date.now();
  run('ca','-gencrl','-config','openssl.cnf','-crl_lastupdate',timestamp(now-120000),
    '-crl_nextupdate',timestamp(now+86400000),'-out','fresh.pem');
  assert.equal(await certificateRevocationState(unit,'simulation'),'unknown');
  assert.match(provision('fresh.pem','0'.repeat(64)).stderr, /trusted SHA-256/);
  const initial = provision('fresh.pem');
  assert.equal(initial.status,0,initial.stderr);
  assert.equal(await certificateRevocationState(unit,'simulation'),'valid');
  assert.equal(await certificateRevocationState(unit,'production'),'unknown');
  console.log('PASS: new profile remains blocked until a trusted issuer and valid CRL are provisioned');
  const reinstall = process.env.ZATCA_QA_REINSTALLER;
  if (reinstall) {
    assert.ok(installedRoot, 'Installer smoke needs the install root');
    const { issuer, crl } = installedRevocationFiles('simulation');
    const before = [fs.readFileSync(issuer),fs.readFileSync(crl)];
    const log = path.join(dir, 'crl-reinstall.log');
    console.log('Starting silent Windows reinstall with a provisioned CRL (240-second limit)');
    const result = spawnSync(reinstall, ['/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART',`/DIR=${installedRoot}`,`/LOG=${log}`],
      { windowsHide:true, timeout:240000, encoding:'utf8' });
    console.log(`Silent Windows reinstall finished: ${result.error?.code || result.signal || `exit ${result.status}`}`);
    if ((result.error || result.status !== 0) && fs.existsSync(log)) {
      const contents = fs.readFileSync(log, 'utf8').replace(/^\uFEFF/, '');
      console.error(contents.split(/\r?\n/).slice(-30).join('\n'));
    }
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual([fs.readFileSync(issuer),fs.readFileSync(crl)],before);
    assert.equal(await certificateRevocationState(unit,'simulation'),'valid');
    console.log('PASS: Windows reinstall preserves and reads the provisioned issuer and CRL');
  }

  const useCrl = filename => { process.env.ZATCA_SIMULATION_CRL = path.join(dir,filename); };
  process.env.ZATCA_SIMULATION_ISSUER_CA=issuer;
  assert.equal(await certificateRevocationState(unit,'simulation'),'unknown');
  useCrl('fresh.pem');
  assert.equal(await certificateRevocationState(unit,'simulation'),'valid');
  assert.equal(await certificateRevocationState(unit,'production'),'unknown');
  assert.equal(await certificateRevocationState(expired,'simulation'),'expired');
  console.log('PASS: the legacy environment-variable pair remains valid and an incomplete pair fails closed');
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
  delete process.env.ZATCA_SIMULATION_ISSUER_CA;
  delete process.env.ZATCA_SIMULATION_CRL;
  assert.notEqual(provision('altered.der').status,0);
  assert.equal(await certificateRevocationState(unit,'simulation'),'valid');
  const updated = provision('revoked.pem');
  assert.equal(updated.status,0,updated.stderr);
  assert.match(provision('fresh.pem').stderr,/must be newer/);
  assert.equal(await certificateRevocationState(unit,'simulation'),'revoked');
  await assert.rejects(()=>signWithKsp({ keyName:'unused-qa-key', invoiceXml:'<Invoice/>', certificatePem:unit, environment:'simulation' }),/ملغاة/);
  console.log('PASS: a revoked certificate is rejected before the KSP signer runs');
  console.log('PASS: provisioned trust survives reload, accepts a newer signed CRL, and rejects invalid updates and rollback');
} finally {
  for (const [key,value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key]=value;
  }
  fs.rmSync(dir,{recursive:true,force:true});
}
