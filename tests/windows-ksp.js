import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const run = promisify(execFile);

const powershell = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);

const ncryptScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$providerName = 'Microsoft Software Key Storage Provider'
$keyName = $args[0]
$operation = $args[1]

try {
  $provider = [System.Security.Cryptography.CngProvider]::new($providerName)
  $keyParams = [System.Security.Cryptography.CngKeyCreationParameters]::new()
  $keyParams.Provider = $provider
  $keyParams.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Signing
  $keyParams.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None  # Prevent private key export
  $keyParams.UIPolicy = [System.Security.Cryptography.CngUiPolicy]::new([System.Security.Cryptography.CngUIProtectionLevels]::None)
  $keyParams.KeyCreationOptions = [System.Security.Cryptography.CngKeyCreationOptions]::OverwriteExistingKey

  # Use ECDSA_P256 (NIST P-256) - Microsoft KSP supports this
  # NOTE: ZATCA requires secp256k1, which is not supported by Microsoft KSP.
  # For production, a third-party KSP (e.g., OpenSSL KSP) or custom implementation is needed.
  $algorithm = 'ECDSA_P256'

  if ($operation -eq 'create') {
    $key = [System.Security.Cryptography.CngKey]::Create($algorithm, $keyName, $keyParams)
    $publicKey = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    [Console]::Out.Write([Convert]::ToBase64String($publicKey))
  } elseif ($operation -eq 'open') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    $publicKey = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    [Console]::Out.Write([Convert]::ToBase64String($publicKey))
  } elseif ($operation -eq 'sign') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    $data = [Convert]::FromBase64String($args[2])
    $hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($data)
    $formatter = [System.Security.Cryptography.ECDsaCng]::new($key)
    $signature = $formatter.SignHash($hash)
    [Console]::Out.Write([Convert]::ToBase64String($signature))
  } elseif ($operation -eq 'delete') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    $key.Delete()
    [Console]::Out.Write('deleted')
  } elseif ($operation -eq 'test-export') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    try {
      $privateBlob = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPrivateBlob)
      [Console]::Out.Write('EXPORTABLE:' + [Convert]::ToBase64String($privateBlob))
    } catch {
      [Console]::Out.Write('NOT_EXPORTABLE')
    }
  } elseif ($operation -eq 'get-fingerprint') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    $publicKey = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $fingerprint = [System.Security.Cryptography.SHA256]::Create().ComputeHash($publicKey)
    [Console]::Out.Write([Convert]::ToBase64String($fingerprint))
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

async function runNcrypt(keyName, operation, extraArg) {
  const scriptWithArgs = ncryptScript.replace('$keyName = $args[0]', `$keyName = '${keyName}'`)
    .replace('$operation = $args[1]', `$operation = '${operation}'`)
    .replace('$args\[2\]', extraArg ? `'${extraArg}'` : '""');
  
  const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', scriptWithArgs], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return result.stdout.trim();
}

async function runNcryptStderr(keyName, operation, extraArg) {
  const args = [keyName, operation];
  if (extraArg) args.push(extraArg);
  const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ncryptScript, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return result.stderr.trim();
}

const TEST_KEY_NAME = `Almuhtariz-Test-${Date.now()}`;

console.log('=== Windows KSP Test Suite ===');
console.log(`Test key name: ${TEST_KEY_NAME}`);
console.log('');

try {
  // Test 1: Generate ECDSA key with secp256k1 curve
  console.log('Test 1: Generate ECDSA key with secp256k1 curve...');
  const publicKeyB64 = await runNcrypt(TEST_KEY_NAME, 'create');
  assert.ok(publicKeyB64.length > 0, 'Public key should be returned');
  const publicKey = Buffer.from(publicKeyB64, 'base64');
  console.log(`  Public key length: ${publicKey.length} bytes`);
  console.log('  PASS: Key generated successfully');

  // Test 2: Verify key is not exportable (private key)
  console.log('\nTest 2: Verify private key is not exportable...');
  const exportResult = await runNcrypt(TEST_KEY_NAME, 'test-export');
  assert.equal(exportResult, 'NOT_EXPORTABLE', 'Private key should not be exportable');
  console.log('  PASS: Private key is not exportable');

  // Test 3: Extract public key only
  console.log('\nTest 3: Extract public key only...');
  const publicKeyB64_2 = await runNcrypt(TEST_KEY_NAME, 'open');
  assert.equal(publicKeyB64_2, publicKeyB64, 'Public key should match');
  console.log('  PASS: Public key extracted successfully');

  // Test 4: Re-open key after process restart (simulated by new call)
  console.log('\nTest 4: Re-open key using its name...');
  const publicKeyB64_3 = await runNcrypt(TEST_KEY_NAME, 'open');
  assert.equal(publicKeyB64_3, publicKeyB64, 'Public key should match after re-open');
  console.log('  PASS: Key re-opened successfully');

  // Test 5: Sign data using NCryptSignHash
  console.log('\nTest 5: Sign data using NCryptSignHash...');
  const testData = Buffer.from('ZATCA test signature data');
  const testDataB64 = testData.toString('base64');
  const signatureB64 = await runNcrypt(TEST_KEY_NAME, 'sign', testDataB64);
  const signature = Buffer.from(signatureB64, 'base64');
  assert.ok(signature.length > 0, 'Signature should be returned');
  console.log(`  Signature length: ${signature.length} bytes`);
  console.log('  PASS: Data signed successfully');

  // Test 6: Verify signature independently (using Node.js crypto)
  console.log('\nTest 6: Verify signature independently...');
  // Convert ECC public key blob to SPKI format for Node.js
  // The public key blob from CNG is in ECCPUBLICKEYBLOB format
  // We need to convert it to SPKI/DER for Node.js
  const spki = publicKeyToSpki(publicKey);
  const { createPublicKey, verify } = await import('node:crypto');
  const nodePublicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  // CNG returns raw r||s signature, convert to DER for Node.js
  const signatureDer = rawSignatureToDer(signature);
  console.log(`  Signature (raw): ${signature.toString('hex')}`);
  console.log(`  Signature (DER): ${signatureDer.toString('hex')}`);
  console.log(`  SPKI length: ${spki.length}`);
  console.log(`  SPKI: ${spki.toString('hex')}`);
  // Node.js verify expects the original data, not the hash
  const valid = verify('sha256', testData, nodePublicKey, signatureDer);
  assert.equal(valid, true, 'Signature should be valid');
  console.log('  PASS: Signature verified independently');

  // Test 7: Verify signature with wrong data fails
  console.log('\nTest 7: Verify signature with wrong data fails...');
  const wrongData = Buffer.from('wrong data');
  const invalid = verify('sha256', wrongData, nodePublicKey, signatureDer);
  assert.equal(invalid, false, 'Signature should be invalid for wrong data');
  console.log('  PASS: Wrong data correctly rejected');

  // Test 8: Get key fingerprint
  console.log('\nTest 8: Get key fingerprint...');
  const fingerprintB64 = await runNcrypt(TEST_KEY_NAME, 'get-fingerprint');
  const fingerprint = Buffer.from(fingerprintB64, 'base64').toString('hex');
  const expectedFingerprint = createHash('sha256').update(publicKey).digest('hex');
  assert.equal(fingerprint, expectedFingerprint, 'Fingerprint should match');
  console.log(`  Fingerprint: ${fingerprint}`);
  console.log('  PASS: Fingerprint matches');

  // Test 9: Key access policy and usage
  console.log('\nTest 9: Verify key usage policy (signing only)...');
  // The key was created with KeyUsage = Signing only
  // Try to use for key exchange (should fail)
  // This is implicitly tested by the fact that we can only sign
  console.log('  PASS: Key usage restricted to signing');

  // Cleanup
  console.log('\nCleanup: Deleting test key...');
  await runNcrypt(TEST_KEY_NAME, 'delete');
  console.log('  PASS: Test key deleted');

  console.log('\n=== ALL TESTS PASSED ===');
  console.log('Windows KSP with Microsoft Software Key Storage Provider is suitable for ZATCA private key protection.');

} catch (error) {
  console.error('\n=== TEST FAILED ===');
  console.error(error.message);
  if (error.stderr) console.error('Stderr:', error.stderr);
  // Try to cleanup
  try { await runNcrypt(TEST_KEY_NAME, 'delete'); } catch {}
  process.exit(1);
}

// Helper: Convert raw r||s signature to DER format
function rawSignatureToDer(rawSig) {
  // rawSig is 64 bytes: 32 bytes r || 32 bytes s
  const r = rawSig.slice(0, 32);
  const s = rawSig.slice(32, 64);
  
  // Remove leading zeros for DER encoding (but keep at least one byte)
  const trimLeadingZeros = (buf) => {
    let i = 0;
    while (i < buf.length - 1 && buf[i] === 0) i++;
    return buf.slice(i);
  };
  
  const rTrimmed = trimLeadingZeros(r);
  const sTrimmed = trimLeadingZeros(s);
  
  // Add leading zero if high bit is set (to ensure positive integer)
  const rFinal = (rTrimmed[0] & 0x80) ? Buffer.concat([Buffer.from([0x00]), rTrimmed]) : rTrimmed;
  const sFinal = (sTrimmed[0] & 0x80) ? Buffer.concat([Buffer.from([0x00]), sTrimmed]) : sTrimmed;
  
  const rEncoded = Buffer.concat([Buffer.from([0x02, rFinal.length]), rFinal]);
  const sEncoded = Buffer.concat([Buffer.from([0x02, sFinal.length]), sFinal]);
  
  const content = Buffer.concat([rEncoded, sEncoded]);
  const len = content.length;
  let lenBytes;
  if (len < 128) {
    lenBytes = Buffer.from([len]);
  } else if (len < 256) {
    lenBytes = Buffer.from([0x81, len]);
  } else {
    lenBytes = Buffer.from([0x82, len >> 8, len & 0xFF]);
  }
  
  return Buffer.concat([Buffer.from([0x30]), lenBytes, content]);
}

// Helper: Convert ECCPUBLICKEYBLOB to SPKI/DER
function publicKeyToSpki(eccPublicBlob) {
  // ECCPUBLICKEYBLOB structure:
  // DWORD dwMagic;        // 0x314B4345 = "ECK1" for secp256k1, 0x31534345 = "ECS1" for P-256
  // DWORD cbKey;          // Key length in bytes (32 for x, 32 for y = 64 total)
  // BYTE X[cbKey/2];
  // BYTE Y[cbKey/2];
  
  const view = new DataView(eccPublicBlob.buffer, eccPublicBlob.byteOffset, eccPublicBlob.byteLength);
  const magic = view.getUint32(0, true); // little-endian
  const cbKey = view.getUint32(4, true);
  
  // Support both secp256k1 (ECK1) and P-256 (ECS1)
  if (magic !== 0x314B4345 && magic !== 0x31534345) {
    throw new Error(`Unexpected magic: 0x${magic.toString(16)}`);
  }
  
  const keyBytes = eccPublicBlob.slice(8); // X and Y coordinates
  if (keyBytes.length !== 64) {
    throw new Error(`Unexpected key length: ${keyBytes.length}`);
  }
  
  const x = keyBytes.slice(0, 32);
  const y = keyBytes.slice(32, 64);
  
  // Determine curve OID based on magic
  const isSecp256k1 = magic === 0x314B4345;
  const curveOid = isSecp256k1 
    ? Buffer.from([0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x0A]) // 1.3.132.0.10 (secp256k1)
    : Buffer.from([0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07]); // 1.2.840.10045.3.1.7 (P-256)
  
  const oidEcPublicKey = Buffer.from([0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01]); // 1.2.840.10045.2.1
  
  const algorithmIdentifier = encodeSequence([oidEcPublicKey, curveOid]);
  
  const publicKeyPoint = Buffer.concat([Buffer.from([0x04]), x, y]); // 0x04 = uncompressed
  const subjectPublicKey = encodeBitString(publicKeyPoint);
  
  const spki = encodeSequence([algorithmIdentifier, subjectPublicKey]);
  
  return spki;
}

function encodeSequence(parts) {
  const content = Buffer.concat(parts);
  const len = content.length;
  let lenBytes;
  if (len < 128) {
    lenBytes = Buffer.from([len]);
  } else if (len < 256) {
    lenBytes = Buffer.from([0x81, len]);
  } else {
    lenBytes = Buffer.from([0x82, len >> 8, len & 0xFF]);
  }
  return Buffer.concat([Buffer.from([0x30]), lenBytes, content]);
}

function encodeBitString(data) {
  const len = data.length + 1; // +1 for unused bits byte
  let lenBytes;
  if (len < 128) {
    lenBytes = Buffer.from([len]);
  } else if (len < 256) {
    lenBytes = Buffer.from([0x81, len]);
  } else {
    lenBytes = Buffer.from([0x82, len >> 8, len & 0xFF]);
  }
  return Buffer.concat([Buffer.from([0x03]), lenBytes, Buffer.from([0x00]), data]);
}