import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertCrlEncoding, certificateDetails, checkDiagnosticCrl, issuerCandidates, issuerTrust, maxCertificate, maxCrl, normalizedFingerprint } from './diagnostics-certificate.js';
import { requestDiagnosticLink } from './diagnostics-network.js';

// The authenticated CA fingerprint belongs to the operating environment. No diagnostic output or
// downloaded material becomes installed trust. The same restrictions apply to every distribution URL.
export function createOnlineCrlFetcher({ request = requestDiagnosticLink, verify = checkDiagnosticCrl, clock = Date.now } = {}) {
  const cache = new Map();
  return async function onlineCrlEvidence(leaf, environment, configuredPin) {
    const pin = normalizedFingerprint(configuredPin);
    if (!/^[a-f0-9]{64}$/.test(pin)) return null;
    const key = `${environment}:${leaf.fingerprint256}:${pin}`;
    const previous = cache.get(key);
    if (previous?.pending) {
      const verified = await previous.pending;
      return verified ? { state: verified.state, source: 'online-crl' } : null;
    }
    if (previous?.until > clock()) return previous.evidence;
    const pending = collect(leaf, pin, { request, verify, clock }).catch(() => null);
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(key, { pending });
    const verified = await pending;
    if (cache.get(key)?.pending === pending) {
      if (verified) cache.set(key, { until: verified.until, evidence: { state: verified.state, source: 'online-crl' } });
      else cache.delete(key);
    }
    return verified ? { state: verified.state, source: 'online-crl' } : null;
  };
}

async function collect(leaf, pin, { request, verify, clock }) {
  const detail = certificateDetails(leaf);
  const locations = (items) => [...new Set(items.filter(Boolean))].slice(0, 12);
  const issuerLinks = locations(detail.aia.filter(item => item.type === 'issuer').map(item => item.uri));
  const listLinks = locations(detail.cdp);
  if (!issuerLinks.length || !listLinks.length) return null;
  const parentSignal = AbortSignal.timeout(16_000);
  const now = new Date(clock());
  let issuer;
  for (const uri of issuerLinks) {
    if (parentSignal.aborted) break;
    const data = await request(uri, { kind: 'issuer', limit: maxCertificate, parentSignal }).catch(() => null);
    for (const bytes of data?.items || []) {
      try {
        issuer = issuerCandidates(bytes).find(certificate => {
          try { return Boolean(issuerTrust(leaf, detail, certificate, { pin, anchors: [], now })); } catch { return false; }
        });
      } catch { /* Try the other published sources. */ }
      if (issuer) break;
    }
    if (issuer) break;
  }
  if (!issuer || parentSignal.aborted) return null;
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-online-crl-'));
  const issuerPath = path.join(staging, 'issuer.pem'), listPath = path.join(staging, 'list.crl');
  try {
    let best;
    await fs.writeFile(issuerPath, issuer.toString(), { flag: 'wx' });
    for (const uri of listLinks) {
      if (parentSignal.aborted) break;
      const data = await request(uri, { kind: 'crl', limit: maxCrl, parentSignal }).catch(() => null);
      for (const bytes of data?.items || []) {
        try { assertCrlEncoding(bytes); } catch { continue; }
        await fs.writeFile(listPath, bytes);
        const result = await verify(issuerPath, listPath, leaf);
        const issued = Date.parse(result.thisUpdate);
        const until = Math.min(Date.parse(result.nextUpdate), issued + 7 * 86400000, +leaf.validToDate, +issuer.validToDate, clock() + 5 * 60000);
        if (!(issued <= clock() && until > clock())) continue;
        if (result.code === 'CRL_REVOKED') return { state: 'revoked', until };
        if (result.code === 'CRL_CURRENT' && (!best || issued > best.issued)) best = { state: 'valid', until, issued };
      }
    }
    return best || null;
  } finally {
    await fs.unlink(issuerPath).catch(() => {});
    await fs.unlink(listPath).catch(() => {});
    await fs.rmdir(staging).catch(() => {});
  }
}

export const onlineCrlEvidence = createOnlineCrlFetcher();
