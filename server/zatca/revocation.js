import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { certificateDetails } from './diagnostics-certificate.js';
import { verifyWindowsCertificate, windowsEvidenceFailure, windowsRevocationReason } from './windows-certificate.js';

const run = promisify(execFile);
const windowsChecks = new Map();

export function revocationSourceUnavailable(proof) {
  return proof?.state === 'verification-unavailable' || proof?.state === 'incomplete-chain';
}

async function checkWindows(leaf, scopeKey) {
  const key = JSON.stringify([scopeKey, leaf.fingerprint256]);
  const previous = windowsChecks.get(key);
  if (previous && previous.until > Date.now()) return previous.result;
  const result = verifyWindowsCertificate(leaf).then(proof => ({ ...proof, checkedAt: new Date().toISOString() }));
  const pending = { result, until: Infinity };
  windowsChecks.set(key, pending);
  const proof = await result;
  if (revocationSourceUnavailable(windowsEvidenceFailure(proof))) {
    pending.until = Date.now() + 30_000;
    if (windowsChecks.size > 32) {
      for (const [id, entry] of windowsChecks) {
        if (entry !== pending && entry.until !== Infinity) windowsChecks.delete(id);
        if (windowsChecks.size <= 32) break;
      }
    }
  } else {
    windowsChecks.delete(key);
  }
  return proof;
}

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

async function fileIsMissing(file) {
  if (!file) return true;
  try { await stat(file); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

export async function certificateRevocationEvidence(certificatePem, environment, { online = true, scopeKey = '' } = {}) {
  if (environment !== 'production' && environment !== 'simulation') return { state: 'valid', source: 'test-environment' };
  let windowsResult;
  try {
    const leaf = certificatePem instanceof X509Certificate ? certificatePem : new X509Certificate(certificatePem);
    if (leaf.validToDate <= new Date()) return { state: 'expired' };
    if (leaf.validFromDate > new Date()) return { state: 'not-yet-valid', code: 'certificate-not-yet-valid' };
    const prefix = `ZATCA_${environment.toUpperCase()}`;
    const explicitIssuer = process.env[`${prefix}_ISSUER_CA`];
    const explicitCrl = process.env[`${prefix}_CRL`];
    const files = explicitIssuer || explicitCrl ? { issuer: explicitIssuer, crl: explicitCrl } : installedRevocationFiles(environment);
    const { issuer, crl } = files || {};
    let failure = { state: 'verification-unavailable', code: 'crl-missing' };
    const invalidLocal = (code) => ({ state: 'invalid-evidence', source: 'local-crl', code });
    if (files && ((issuer && !path.isAbsolute(issuer)) || (crl && !path.isAbsolute(crl)))) {
      failure = invalidLocal('invalid-crl-path');
    }
    if (files && (!issuer || path.isAbsolute(issuer)) && (!crl || path.isAbsolute(crl))) {
      try {
        if (await fileIsMissing(crl)) failure = { ...failure, source: 'local-crl' };
        else if (await fileIsMissing(issuer)) failure = { ...failure, source: 'local-crl', code: 'issuer-missing' };
        else {
          const [state, expires] = (await runCrlVerifier(issuer, crl, { leaf, inspection: '--evidence' })).split(/\r?\n/);
          const validUntil = Date.parse(expires);
          if (state === 'valid' && Number.isFinite(validUntil) && validUntil > Date.now()) {
            return { state, source: 'local-crl', validUntil };
          }
          if (['revoked','expired'].includes(state)) return { state, source: 'local-crl' };
          failure = invalidLocal(state === 'stale' ? 'crl-expired' : 'invalid-local-crl');
        }
      } catch { failure = invalidLocal('local-crl-verifier-error'); }
    }
    const pin = process.env[`${prefix}_ONLINE_ISSUER_SHA256`];
    if (online && (environment === 'production' || pin)) {
      const useWindows = process.platform === 'win32' && environment === 'production' && !pin;
      if (useWindows) {
        const { aia, cdp } = certificateDetails(leaf);
        const usesDirectoryDiscovery = [...cdp, ...aia.map(entry => entry.uri)].some(uri => /^ldap:\/\/\//i.test(uri));
        // The native chain engine authenticates OCSP responses. The diagnostic
        // reachability probe alone cannot establish certificate status.
        if (usesDirectoryDiscovery || aia.some(entry => entry.type === 'ocsp')) {
          windowsResult = await checkWindows(leaf, scopeKey);
          if (windowsResult.state !== 'unknown') return windowsResult;
        }
      }
      const { onlineCrlEvidence } = await import('./online-revocation.js');
      const result = await onlineCrlEvidence(leaf, environment, pin, { details: true, scopeKey });
      if (result?.state === 'valid' || result?.state === 'revoked') return result;
      if (useWindows) {
        windowsResult ??= await checkWindows(leaf, scopeKey);
        if (windowsResult.state !== 'unknown') return windowsResult;
        const native = windowsEvidenceFailure(windowsResult);
        if (native.state === 'invalid-evidence') return native;
        if (failure.state === 'invalid-evidence') return failure;
        // Keep the concrete Windows chain flags if a fallback verifier failed
        // internally without inspecting or rejecting any specific evidence.
        if (result?.code === 'ONLINE_VERIFICATION_ERROR') return native;
        return result?.state === 'invalid-evidence' ? result : native;
      }
      return failure.state === 'invalid-evidence' ? failure : result ?? failure;
    }
    return failure;
  } catch {
    return { ...windowsResult, state: 'invalid-evidence', code: windowsResult?.code || 'revocation-verifier-error' };
  }
}

export async function certificateRevocationState(certificatePem, environment) {
  const { state } = await certificateRevocationEvidence(certificatePem, environment);
  return ['valid','revoked','expired'].includes(state) ? state : 'unknown';
}

export async function requireCertificateRevocationEvidence(certificate, environment) {
  const proof = await certificateRevocationEvidence(certificate, environment);
  const { state, code, flags } = proof;
  if (state === 'revoked') throw new Error('الشهادة ملغاة وفق دليل إلغاء متحقق');
  if (state === 'expired') throw new Error('الشهادة منتهية الصلاحية');
  if (state !== 'valid') {
    throw Object.assign(new Error(windowsRevocationReason('تعذر إثبات حالة الشهادة بدليل موثوق وسارٍ', proof)),
      { state, code: code || 'revocation-unknown', flags });
  }
}
