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
  return async function onlineCrlEvidence(leaf, environment, configuredPin) {
    const pin = normalizedFingerprint(configuredPin);
    if (pin ? !/^[a-f0-9]{64}$/.test(pin) : environment !== 'production') return null;
    const key = `${environment}:${leaf.fingerprint256}:${pin}`;
    const previous = cache.get(key);
    const current = proof => proof?.issued <= clock() && proof.until > clock();
    const evidence = proof => current(proof) ? { state: proof.state, source: 'online-crl', validUntil: proof.until } : null;
    if (previous?.pending) {
      return evidence(await previous.pending);
    }
    if (previous?.refreshAfter > clock() && current(previous)) return evidence(previous);
    const fresh = collect(leaf, pin, { request, verify, verifyChain, loadAnchors, clock }).catch(() => null);
    const pending = fresh.then(result => {
      if (current(previous) && (previous.state === 'revoked' || !result ||
          (result.state === 'valid' && result.issued < previous.issued))) return previous;
      return result;
    });
    if (cache.size >= 32) cache.delete(cache.keys().next().value);
    cache.set(key, { pending });
    const verified = await pending;
    if (cache.get(key)?.pending === pending) {
      if (verified) cache.set(key, { ...verified, refreshAfter: Math.min(verified.until, clock() + 5 * 60000) });
      else cache.delete(key);
    }
    return evidence(verified);
  };
}

async function collect(leaf, pin, { request, verify, verifyChain, loadAnchors, clock }) {
  const detail = certificateDetails(leaf);
  const locations = (items) => [...new Set(items.filter(Boolean))].slice(0, 12);
  const issuerLinks = locations(detail.aia.filter(item => item.type === 'issuer').map(item => item.uri));
  const listLinks = locations(detail.cdp);
  if (!listLinks.length) return null;
  const parentSignal = AbortSignal.timeout(16_000);
  const now = new Date(clock());
  const anchors = pin ? [] : (await loadAnchors()).filter(cert => cert.ca && cert.validFromDate <= now && now < cert.validToDate);
  if (!pin && !anchors.length) return null;
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-online-crl-'));
  const issuerPath = path.join(staging, 'issuer.pem'), listPath = path.join(staging, 'list.crl');
  try {
    const issuer = await findIssuer();
    if (!issuer || parentSignal.aborted) return null;
    let best;
    await fs.writeFile(issuerPath, issuer.toString());
    for (const uri of listLinks) {
      if (parentSignal.aborted) break;
      const data = await request(uri, { kind: 'crl', limit: maxCrl, parentSignal }).catch(() => null);
      for (const bytes of data?.items || []) {
        try { assertCrlEncoding(bytes); } catch { continue; }
        await fs.writeFile(listPath, bytes);
        const result = await verify(issuerPath, listPath, leaf);
        const issued = Date.parse(result.thisUpdate);
        const until = Math.min(Date.parse(result.nextUpdate), issued + 7 * 86400000, +leaf.validToDate, +issuer.validToDate);
        if (!(issued <= clock() && until > clock())) continue;
        if (result.code === 'CRL_REVOKED') return { state: 'revoked', until, issued };
        if (result.code === 'CRL_CURRENT' && (!best || issued > best.issued)) best = { state: 'valid', until, issued };
      }
    }
    return best || null;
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
      const data = await request(uri, { kind: 'issuer', limit: maxCertificate, parentSignal }).catch(() => null);
      for (const bytes of data?.items || []) {
        try {
          for (const cert of issuerCandidates(bytes)) {
            if (cert.ca && candidates.size < 32) candidates.set(cert.fingerprint256, cert);
          }
        } catch { /* Try the other published sources. */ }
      }
      if (anchors.length) await fs.writeFile(chainPath, [...candidates.values()].map(cert => cert.toString()).join('\n'));
      for (const cert of candidates.values()) {
        if (parentSignal.aborted) break;
        let trusted;
        try { trusted = issuerTrust(leaf, detail, cert, { pin, anchors, now }); }
        catch { continue; }
        if (trusted) return cert;
        await fs.writeFile(issuerPath, cert.toString());
        if ((await verifyChain(issuerPath, rootsPath, chainPath)).state === 'trusted') return cert;
      }
    }
    return null;
  }
}

export const onlineCrlEvidence = createOnlineCrlFetcher();
