import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { installedRevocationFiles, runCrlVerifier } from '../server/zatca/revocation.js';

const [environment, issuerFile, crlFile, expectedFingerprint] = process.argv.slice(2);
const files = installedRevocationFiles(environment);
if (!files || !issuerFile || !crlFile || !/^[a-f0-9]{64}$/i.test(expectedFingerprint || '')) {
  throw new Error('Usage: provision-zatca-crl.mjs <simulation|production> <issuer-certificate> <complete-crl> <official-issuer-sha256>');
}

const prefix = `ZATCA_${environment.toUpperCase()}`;
if (process.env[`${prefix}_ISSUER_CA`] || process.env[`${prefix}_CRL`]) {
  throw new Error('Clear the explicit issuer and CRL overrides before provisioning the installed default paths');
}
for (const [file, maximum] of [[issuerFile, 65536], [crlFile, 16 * 1024 * 1024]]) {
  const metadata = await fs.stat(file);
  if (!metadata.isFile() || metadata.size === 0 || metadata.size > maximum) throw new Error('Invalid CRL provisioning input size');
}

const issuer = new X509Certificate(await fs.readFile(issuerFile));
const fingerprint = cert => cert.fingerprint256.replaceAll(':', '').toLowerCase();
if (fingerprint(issuer) !== expectedFingerprint.toLowerCase()) throw new Error('Issuer does not match the trusted SHA-256 fingerprint');

await fs.mkdir(files.directory, { recursive: true });
const lock = path.join(files.directory, '.publish-lock');
await fs.mkdir(lock);
try {
  const stagedIssuer = path.join(lock, 'issuer.pem');
  const stagedCrl = path.join(lock, 'current.crl');
  await fs.writeFile(stagedIssuer, issuer.toString(), { flag: 'wx' });
  await fs.copyFile(crlFile, stagedCrl);
  const issued = await runCrlVerifier(stagedIssuer, stagedCrl, { inspection: '--inspect' });
  if (!Number.isFinite(Date.parse(issued))) throw new Error('CRL is untrusted, expired, or outside the supported scope');

  const currentIssuer = await fs.readFile(files.issuer).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (currentIssuer && fingerprint(new X509Certificate(currentIssuer)) !== fingerprint(issuer)) {
    throw new Error('Existing issuing CA is pinned. CA rollover requires a separately verified provisioning procedure.');
  }
  const currentCrl = await fs.readFile(files.crl).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (currentCrl) {
    if (!currentIssuer) throw new Error('Existing CRL has no pinned issuer');
    const previous = await runCrlVerifier(files.issuer, files.crl, { inspection: '--inspect-previous' });
    if (!Number.isFinite(Date.parse(previous))) throw new Error('Existing CRL failed verification. Preserve it for review before replacing it.');
    if (!currentCrl.equals(await fs.readFile(stagedCrl)) && Date.parse(issued) <= Date.parse(previous)) {
      throw new Error('Replacement CRL must be newer than the installed CRL');
    }
  }
  if (!currentIssuer) await fs.rename(stagedIssuer, files.issuer);
  await fs.rename(stagedCrl, files.crl);
  console.log(`Provisioned ${environment} CRL issued at ${issued}`);
} finally {
  await fs.rm(lock, { recursive: true, force: true });
}
