import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function installedRevocationFiles(environment, profile = process.env.LOCALAPPDATA) {
  if (!['production', 'simulation'].includes(environment) || !profile || !path.isAbsolute(profile)) return null;
  const directory = path.join(profile, 'Almuhtariz', 'zatca-revocation', environment);
  return { directory, issuer: path.join(directory, 'issuer.pem'), crl: path.join(directory, 'current.crl') };
}

export async function runCrlVerifier(issuer, crl, { leaf, inspection } = {}) {
  const helper = process.env.ZATCA_XMLSEC_HELPER_DIR || (process.resourcesPath
    ? path.join(process.resourcesPath, 'zatca-java')
    : fileURLToPath(new URL('./java/build/', import.meta.url)));
  if (!path.isAbsolute(helper)) throw new Error('Invalid CRL helper path');
  const bundledJava = fileURLToPath(new URL('../../runtime/java/bin/java.exe', import.meta.url));
  const java = process.env.ZATCA_JAVA || (existsSync(bundledJava) ? bundledJava : 'java');
  const args = ['-cp', helper, 'CheckCrl', issuer, crl];
  if (inspection) args.push(inspection);
  const { stdout } = await run(java, args, {
    env: { ...process.env, ZATCA_CRL_LEAF: leaf?.raw.toString('base64') || '' },
    timeout: 10000, maxBuffer: 4096, windowsHide: true,
  });
  return stdout.trim();
}

export async function certificateRevocationState(certificatePem, environment) {
  if (environment !== 'production' && environment !== 'simulation') return 'valid';
  try {
    const leaf = new X509Certificate(certificatePem);
    if (Date.parse(leaf.validTo) <= Date.now()) return 'expired';
    const prefix = `ZATCA_${environment.toUpperCase()}`;
    const explicitIssuer = process.env[`${prefix}_ISSUER_CA`];
    const explicitCrl = process.env[`${prefix}_CRL`];
    const files = explicitIssuer || explicitCrl ? { issuer: explicitIssuer, crl: explicitCrl } : installedRevocationFiles(environment);
    const { issuer, crl } = files || {};
    if (!issuer || !crl || !path.isAbsolute(issuer) || !path.isAbsolute(crl)) return 'unknown';

    const state = await runCrlVerifier(issuer, crl, { leaf });
    return ['valid','revoked','expired'].includes(state) ? state : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function requireCertificateRevocationEvidence(certificate, environment) {
  const state = await certificateRevocationState(certificate, environment);
  if (state === 'revoked') throw new Error('الشهادة ملغاة في قائمة الإلغاء الموقعة');
  if (state === 'expired') throw new Error('الشهادة منتهية الصلاحية');
  if (state !== 'valid') throw new Error('تعذر إثبات حالة الشهادة بقائمة إلغاء موقعة وسارية');
}
