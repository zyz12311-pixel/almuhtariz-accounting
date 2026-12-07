import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  deleteKey, generateKey, getFingerprint, getPublicKey, getPublicKeySpki,
  isKeyExportable, kspConfig, sign, signRaw,
} from '../server/zatca/windows-ksp.js';

const keyName = 'Almuhtariz-KSP-Production-Test-' + randomUUID();
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const inspectKey = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$provider = [System.Security.Cryptography.CngProvider]::new($env:QA_KSP_PROVIDER)
$key = [System.Security.Cryptography.CngKey]::Open($env:QA_KSP_KEY, $provider)
try {
  if ($key.KeyUsage -ne [System.Security.Cryptography.CngKeyUsages]::Signing) {
    throw 'The production key must be restricted to signing'
  }
  $exportDenied = $false
  try {
    [void] $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPrivateBlob)
  } catch {
    $exportDenied = $true
  }
  if (-not $exportDenied) { throw 'The production private key was exportable' }
} finally {
  $key.Dispose()
}
`;

const initialPublicKey = await generateKey(keyName, { production: true });
try {
  assert.deepEqual(await getPublicKey(keyName), initialPublicKey);
  const spki = await getPublicKeySpki(keyName);
  const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(key.asymmetricKeyDetails.namedCurve, 'secp256k1');
  assert.equal(await getFingerprint(keyName), createHash('sha256').update(spki).digest('hex'));
  assert.equal(await isKeyExportable(keyName), false);
  execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspectKey], {
    env: { ...process.env, QA_KSP_KEY: keyName, QA_KSP_PROVIDER: kspConfig.provider },
    windowsHide: true,
    timeout: 30000,
  });

  const message = Buffer.from('ZATCA production KSP fixture');
  const signature = await sign(keyName, message);
  assert.equal(verify('sha256', message, key, signature), true);
  assert.equal(verify('sha256', Buffer.from('changed message'), key, signature), false);
  const raw = await signRaw(keyName, message);
  assert.equal(raw.length, 64);
  assert.equal(verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, raw), true);
} finally {
  await deleteKey(keyName);
}
console.log('PASS: production KSP secp256k1, signing-only policy, blocked export, verified signatures and cleanup');
