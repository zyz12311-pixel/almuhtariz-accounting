import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertCrlEncoding, certificateDetails, checkDiagnosticCrl, checkIssuerChain, issuerCandidates, issuerTrust, maxCertificate, maxCrl, normalizedFingerprint } from './diagnostics-certificate.js';
import { requestDiagnosticLink } from './diagnostics-network.js';

const exec = promisify(execFile);

async function productionRoots() {
  if (process.platform !== 'win32') return [];
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $blocked = @{}
    foreach ($store in 'Cert:\\CurrentUser\\Disallowed', 'Cert:\\LocalMachine\\Disallowed') {
      if (Test-Path -LiteralPath $store) { Get-ChildItem -LiteralPath $store | ForEach-Object { $blocked[$_.Thumbprint] = $true } }
    }
    Get-ChildItem Cert:\\CurrentUser\\Root, Cert:\\LocalMachine\\Root | Where-Object { -not $blocked.ContainsKey($_.Thumbprint) } |
      ForEach-Object { [Convert]::ToBase64String($_.RawData) }
  `], { windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim().split(/\r?\n/).filter(Boolean).map(base64 => new X509Certificate(Buffer.from(base64, 'base64')));
}

// Downloaded material can supply the issuer and intermediates, never a trust anchor.
export function createOnlineCrlFetcher({
  request = requestDiagnosticLink, verify = checkDiagnosticCrl, verifyChain = checkIssuerChain,
  loadAnchors = productionRoots, clock = Date.now,
} = {}) {
  const cache = new Map();
  return async function onlineCrlEvidence(leaf, environment, configuredPin, { details = false, scopeKey = '' } = {}) {
    const pin = normalizedFingerprint(configuredPin);
    if (pin ? !/^[a-f0-9]{64}$/.test(pin) : environment !== 'production') {
      return details ? { state: 'invalid-evidence', code: 'ONLINE_TRUST_CONFIGURATION', source: 'online-crl' } : null;
    }
    const key = JSON.stringify([environment, scopeKey, leaf.fingerprint256, pin]);
    const previous = cache.get(key);
    const current = proof => proof?.issued <= clock() && proof.until > clock();
    const evidence = proof => current(proof) ? { state: proof.state, source: 'online-crl', validUntil: proof.until,
      ...(details && { checkedAt: proof.checkedAt, attemptedAt: proof.attemptedAt }) } :
      details && proof?.code ? { state: proof.state, source: 'online-crl', code: proof.code, checkedAt: proof.checkedAt } : null;
    if (previous?.pending) {
      return evidence(await previous.pending);
    }
    if (previous?.refreshAfter > clock() && (current(previous) || previous.code)) return evidence(previous);
    const fresh = collect(leaf, pin, { request, verify, verifyChain, loadAnchors, clock })
      .catch(() => ({ state: 'invalid-evidence', code: 'ONLINE_VERIFICATION_ERROR' }));
    const pending = fresh.then(result => {
      const checkedAt = new Date(clock()).toISOString();
      if (current(previous) && (previous.state === 'revoked' || result.state === 'verification-unavailable' ||
          result.code === 'ISSUER_NOT_PUBLISHED' ||
          (result.state === 'valid' && result.issued < previous.issued))) return { ...previous, attemptedAt: checkedAt };
      return { ...result, checkedAt };
    });
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(key, { pending });
    const verified = await pending;
    if (cache.get(key)?.pending === pending) {
      cache.set(key, { ...verified, refreshAfter: verified.code
        ? clock() + 30_000 : Math.min(verified.until, clock() + 5 * 60000) });
    }
    return evidence(verified);
  };
}

const unavailableCodes = new Set([
  'TIMEOUT','DNS_TIMEOUT','DNS_EMPTY','ENOTFOUND','EAI_AGAIN','ETIMEDOUT','ECONNREFUSED','ENETUNREACH',
  'EHOSTUNREACH','ECONNRESET','ENETDOWN','LDAP_NO_HOST','LDAP_WINDOWS','LDAP_81','LDAP_85','LDAP_EMPTY',
  'HTTP_UNAVAILABLE','BLOCKED_PORT',
]);

async function collect(leaf, pin, { request, verify, verifyChain, loadAnchors, clock }) {
  const detail = certificateDetails(leaf);
  const locations = (items) => [...new Set(items.filter(Boolean))].slice(0, 12);
  const issuerLinks = locations(detail.aia.filter(item => item.type === 'issuer').map(item => item.uri));
  const listLinks = locations(detail.cdp);
  if (!listLinks.length) return { state: 'verification-unavailable', code: 'CRL_NOT_PUBLISHED' };
  const parentSignal = AbortSignal.timeout(16_000);
  const now = new Date(clock());
  const anchors = pin ? [] : (await loadAnchors()).filter(cert => cert.ca && cert.validFromDate <= now && now < cert.validToDate);
  if (!pin && !anchors.length) return { state: 'incomplete-chain', code: 'TRUST_ANCHORS_UNAVAILABLE' };
  let failure;
  const note = (code, unavailable = false) => {
    if (failure?.state !== 'invalid-evidence') {
      failure = { state: unavailable ? 'verification-unavailable' : 'invalid-evidence', code };
    }
  };
  const fetch = async (uri, kind, limit) => {
    try {
      return (await request(uri, { kind, limit, parentSignal }))?.items || [];
    } catch (error) {
      const code = error?.code || 'ONLINE_VERIFICATION_ERROR';
      note(code, unavailableCodes.has(code));
      return [];
    }
  };
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-online-crl-'));
  const issuerPath = path.join(staging, 'issuer.pem'), listPath = path.join(staging, 'list.crl');
  try {
    const issuer = await findIssuer();
    if (!issuer || parentSignal.aborted) {
      return failure ?? (parentSignal.aborted ? { state: 'verification-unavailable', code: 'TIMEOUT' } :
        { state: 'incomplete-chain', code: 'ISSUER_NOT_PUBLISHED' });
    }
    let best;
    await fs.writeFile(issuerPath, issuer.toString());
    for (const uri of listLinks) {
      if (parentSignal.aborted) break;
      for (const bytes of await fetch(uri, 'crl', maxCrl)) {
        try { assertCrlEncoding(bytes); } catch { note('CRL_FORMAT'); continue; }
        await fs.writeFile(listPath, bytes);
        const result = await verify(issuerPath, listPath, leaf);
        const issued = Date.parse(result.thisUpdate);
        const until = Math.min(Date.parse(result.nextUpdate), issued + 7 * 86400000, +leaf.validToDate, +issuer.validToDate);
        if (!(issued <= clock() && until > clock()) || !['CRL_CURRENT','CRL_REVOKED'].includes(result.code)) {
          note(result.code || 'CRL_VERIFIER'); continue;
        }
        if (result.code === 'CRL_REVOKED') return { state: 'revoked', until, issued };
        if (result.code === 'CRL_CURRENT' && (!best || issued > best.issued)) best = { state: 'valid', until, issued };
      }
    }
    return best ?? failure ?? { state: 'verification-unavailable', code: parentSignal.aborted ? 'TIMEOUT' : 'CRL_UNAVAILABLE' };
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }

  async function findIssuer() {
    const rootsPath = path.join(staging, 'roots.pem');
    const chainPath = path.join(staging, 'chain.pem');
    if (anchors.length) await fs.writeFile(rootsPath, anchors.map(cert => cert.toString()).join('\n'));
    for (const anchor of anchors) {
      try {
        if (issuerTrust(leaf, detail, anchor, { pin, anchors, now })) return anchor;
      } catch { /* This root did not issue the operating certificate. */ }
    }
    const candidates = new Map();
    for (const uri of issuerLinks) {
      if (parentSignal.aborted) break;
      for (const bytes of await fetch(uri, 'issuer', maxCertificate)) {
        try {
          for (const cert of issuerCandidates(bytes)) {
            if (cert.ca && candidates.size < 32) candidates.set(cert.fingerprint256, cert);
          }
        } catch { note('ISSUER_FORMAT'); }
      }
      if (anchors.length) await fs.writeFile(chainPath, [...candidates.values()].map(cert => cert.toString()).join('\n'));
      for (const cert of candidates.values()) {
        if (parentSignal.aborted) break;
        let trusted;
        try { trusted = issuerTrust(leaf, detail, cert, { pin, anchors, now }); }
        catch (error) { note(error.code || 'ISSUER_UNTRUSTED'); continue; }
        if (trusted) return cert;
        await fs.writeFile(issuerPath, cert.toString());
        if ((await verifyChain(issuerPath, rootsPath, chainPath)).state === 'trusted') return cert;
      }
    }
    if (candidates.size) note('ISSUER_UNTRUSTED');
    return null;
  }
}

export const onlineCrlEvidence = createOnlineCrlFetcher();
