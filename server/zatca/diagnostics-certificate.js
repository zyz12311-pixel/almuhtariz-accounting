import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DiagnosticFailure } from './diagnostics-network.js';

export const maxCertificate = 64 * 1024;
export const maxCrl = 16 * 1024 * 1024;
const exec = promisify(execFile);
const extensions = { aki: '551d23', ski: '551d0e', aia: '2b06010505070101', cdp: '551d1f' };

function children(buffer) {
  const result = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (offset + 2 > buffer.length || result.length >= 10000) throw new Error('DER bounds');
    const tag = buffer[offset++];
    let size = buffer[offset++];
    if ((tag & 31) === 31) throw new Error('Unsupported DER tag');
    if (size & 128) {
      const bytes = size & 127;
      if (!bytes || bytes > 4 || offset + bytes > buffer.length || !buffer[offset]) throw new Error('DER length');
      size = buffer.readUIntBE(offset, bytes);
      offset += bytes;
      if (size < 128) throw new Error('DER length');
    }
    if (offset + size > buffer.length) throw new Error('DER bounds');
    result.push({ tag, data: buffer.subarray(offset, offset + size), encoded: buffer.subarray(start, offset + size) });
    offset += size;
  }
  return result;
}

function sequence(buffer) {
  const [entry, extra] = children(buffer);
  if (extra || entry?.tag !== 48) throw new Error('DER sequence');
  return children(entry.data);
}

const uri = node => node?.tag === 134 && /^[\x21-\x7e]{1,4096}$/.test(node.data.toString('latin1')) ? node.data.toString('latin1') : null;

export function certificateDetails(certificate) {
  const [body] = sequence(certificate.raw);
  const wrapper = children(body.data).find(entry => entry.tag === 163);
  const fields = new Map();
  for (const entry of wrapper ? sequence(wrapper.data) : []) {
    const [oid, ...values] = children(entry.data);
    const name = oid?.data.toString('hex');
    if (entry.tag !== 48 || oid?.tag !== 6 || values.at(-1)?.tag !== 4 || fields.has(name)) throw new Error('DER extension');
    fields.set(name, values.at(-1).data);
  }
  const aia = [], cdp = [];
  for (const entry of fields.has(extensions.aia) ? sequence(fields.get(extensions.aia)) : []) {
    const [method, location] = children(entry.data);
    const oid = method?.data.toString('hex');
    const type = oid === '2b06010505073002' ? 'issuer' : oid === '2b06010505073001' ? 'ocsp' : 'other';
    aia.push({ type, oid, uri: uri(location) });
  }
  for (const entry of fields.has(extensions.cdp) ? sequence(fields.get(extensions.cdp)) : []) {
    const point = children(entry.data).find(name => name.tag === 160);
    const fullName = point && children(point.data).find(name => name.tag === 160);
    if (fullName) cdp.push(...children(fullName.data).map(uri));
    else cdp.push(null);
  }
  const aki = fields.get(extensions.aki);
  const ski = fields.get(extensions.ski);
  return {
    issuer: certificate.issuer, serial: certificate.serialNumber, fingerprint: certificate.fingerprint256,
    validFrom: certificate.validFromDate.toISOString(), validTo: certificate.validToDate.toISOString(),
    aki: aki ? sequence(aki).find(entry => entry.tag === 128)?.data.toString('hex') || null : null,
    ski: ski ? children(ski)[0]?.data.toString('hex') || null : null,
    aia, cdp,
  };
}

export function publicCertificate(bytes) {
  const input = Buffer.from(bytes || '');
  if (!input.length || input.length > maxCertificate) throw new Error('Invalid certificate size');
  if (input[0] === 48) {
    const cert = new X509Certificate(input);
    if (!cert.raw.equals(input)) throw new Error('Trailing certificate data');
    return cert;
  }
  const pem = input.toString('latin1').trim();
  if (!/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(pem)) throw new Error('Invalid PEM certificate');
  return new X509Certificate(pem);
}

export function issuerCandidates(bytes) {
  try { return [publicCertificate(bytes)]; } catch { /* Accept CMS certificates-only and certificate bundles. */ }
  const pem = bytes.toString('latin1').trim();
  const matches = pem.match(/-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g);
  if (matches?.length && matches.length <= 16 && !pem.replaceAll(/-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g, '').trim()) {
    return matches.map(publicCertificate);
  }
  const pkcs = /^-----BEGIN PKCS7-----\s+([A-Za-z0-9+/=\s]+)-----END PKCS7-----$/.exec(pem);
  const [oid, content] = sequence(pkcs ? Buffer.from(pkcs[1], 'base64') : bytes);
  if (oid?.tag !== 6 || oid.data.toString('hex') !== '2a864886f70d010702' || content?.tag !== 160) throw new Error('Unsupported CA bundle');
  const set = sequence(content.data).slice(3).find(entry => entry.tag === 160);
  const list = set ? children(set.data).filter(entry => entry.tag === 48) : [];
  if (!list.length || list.length > 16) throw new Error('Invalid CA bundle size');
  return list.map(entry => publicCertificate(entry.encoded));
}

export function productionCertificate(stored, decodeToken) {
  if (stored?.production_credential?.environment !== 'production' || !stored.production_credential.requestID || !stored.issuer_id || !stored.certificate_pem) {
    throw new DiagnosticFailure('NO_PRODUCTION_CERT', 'لا توجد شهادة Production CSID مكتملة في المخزن الحالي');
  }
  let leaf, credential;
  try {
    leaf = publicCertificate(stored.certificate_pem);
    credential = decodeToken(stored.production_credential.binarySecurityToken).certificate;
  } catch {
    throw new DiagnosticFailure('CERT_FORMAT', 'تعذر قراءة صيغة الشهادة العامة أو الشهادة المضمّنة في اعتماد الإنتاج');
  }
  if (!leaf.raw.equals(credential.raw)) throw new DiagnosticFailure('CREDENTIAL_MISMATCH', 'الشهادة العامة المحفوظة تختلف عن الشهادة المضمّنة في اعتماد الإنتاج');
  return { leaf, locallyRevoked: stored.certificate_revoked === true };
}

export const normalizedFingerprint = value => String(value || '').replaceAll(':', '').trim().toLowerCase();
const validNow = (cert, now) => cert.validFromDate <= now && now < cert.validToDate;
const signedBy = (cert, issuer) => cert.checkIssued(issuer) && cert.verify(issuer.publicKey);

export function issuerTrust(leaf, details, issuer, { pin, anchors, now }) {
  if (!issuer.ca || !signedBy(leaf, issuer)) throw new DiagnosticFailure('ISSUER_MISMATCH', 'شهادة المُصدر لا يطابق مفتاحها توقيع شهادة الإنتاج أو لا يطابق اسمها اسم المُصدر');
  const { ski } = certificateDetails(issuer);
  if (details.aki && ski && details.aki !== ski) throw new DiagnosticFailure('ISSUER_AKI', 'معرّف AKI للشهادة لا يطابق SKI للمُصدر');
  if (!validNow(issuer, now)) throw new DiagnosticFailure('ISSUER_DATE', 'شهادة المُصدر خارج فترة الصلاحية');
  if (pin && pin === normalizedFingerprint(issuer.fingerprint256)) return 'بصمة SHA-256 مؤكدة من مصدر مستقل';
  if (pin) throw new DiagnosticFailure('ISSUER_PIN', 'البصمة لا تطابق البصمة الرسمية التي جرى تحديدها');

  if (anchors.some(anchor => anchor.ca && validNow(anchor, now) && anchor.fingerprint256 === issuer.fingerprint256)) return 'شهادة مطابقة في مخزن الجذور الموثوق في Windows';
  return null;
}

export function windowsAnchors() {
  return (tls.getCACertificates?.('system') || []).map(pem => new X509Certificate(pem));
}

export function assertCrlEncoding(bytes) {
  if (bytes[0] === 48 && sequence(bytes).length === 3) return;
  if (bytes[0] !== 48 && /^-----BEGIN X509 CRL-----\s+[A-Za-z0-9+/=\s]+-----END X509 CRL-----$/.test(bytes.toString('latin1').trim())) return;
  throw new Error('Invalid single CRL');
}

async function runVerifier(args, extraEnv) {
  const helper = path.resolve(process.env.ZATCA_XMLSEC_HELPER_DIR || fileURLToPath(new URL('./java/build/', import.meta.url)));
  const bundledJava = fileURLToPath(new URL('../../runtime/java/bin/java.exe', import.meta.url));
  const java = process.env.ZATCA_JAVA || (existsSync(bundledJava) ? bundledJava : 'java');
  const source = fileURLToPath(new URL('./java/CheckDiagnosticCrl.java', import.meta.url));
  const helperArgs = existsSync(path.join(helper, 'CheckDiagnosticCrl.class')) ? ['-cp', helper, 'CheckDiagnosticCrl'] : [source];
  const { stdout } = await exec(java, ['-Dcom.sun.security.enableAIAcaIssuers=false', '-Dcom.sun.security.enableCRLDP=false', ...helperArgs, ...args], {
    env: { ...process.env, ...extraEnv }, windowsHide: true, timeout: 12000, maxBuffer: 512 * 1024,
  });
  return stdout.trim();
}

export async function checkIssuerChain(issuerFile, rootsFile, chainFile) {
  try {
    const [state, ...chain] = (await runVerifier(['--trust', issuerFile, rootsFile, chainFile])).split(/\r?\n/);
    if (state !== 'ISSUER_TRUSTED') return { state: 'untrusted' };
    return { state: 'trusted', chain: chain.map(cert => publicCertificate(Buffer.from(cert, 'base64')).toString()).join('') };
  } catch { return { state: 'unavailable' }; }
}

export async function checkDiagnosticCrl(issuerFile, crlFile, leaf) {
  try {
    const result = await runVerifier([issuerFile, crlFile], { ZATCA_DIAGNOSTICS_LEAF: leaf.raw.toString('base64') });
    const [code, thisUpdate, nextUpdate] = result.split(/\r?\n/);
    if (!/^CRL_[A-Z_]+$/.test(code)) throw new Error();
    return { code, thisUpdate, nextUpdate };
  } catch {
    return { code: 'CRL_VERIFIER' };
  }
}
