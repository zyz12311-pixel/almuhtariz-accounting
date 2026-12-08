import { createHash, createPublicKey, ECDH } from 'node:crypto';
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

const providerName = process.env.ZATCA_KSP_PROVIDER || 'Microsoft Software Key Storage Provider';
const algorithm = process.env.ZATCA_KSP_ALGORITHM || 'ECDSA_P256';
const expectedCurve = process.env.ZATCA_KSP_CURVE || 'P-256';

const ncryptScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

function ConvertTo-Spki($eccPublicBlob) {
  $view = New-Object System.IO.BinaryReader (New-Object System.IO.MemoryStream (,$eccPublicBlob))
  $magic = $view.ReadUInt32()
  $cbKey = $view.ReadUInt32()
  $keyBytes = $view.ReadBytes($cbKey)
  $x = $keyBytes[0..31]
  $y = $keyBytes[32..63]
  
  $isSecp256k1 = $magic -eq 0x314B4345
  if ($isSecp256k1) {
    $curveOid = [Byte[]] @(0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x0A)
  } else {
    $curveOid = [Byte[]] @(0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07)
  }
  
  $oidEcPublicKey = [Byte[]] @(0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01)
  
  $algIdContent = $oidEcPublicKey + $curveOid
  $algId = [Byte[]] @(0x30) + (EncodeLength $algIdContent.Length) + $algIdContent
  
  $pubPoint = [Byte[]] @(0x04) + $x + $y
  $bitStrContent = [Byte[]] @(0x00) + $pubPoint
  $bitStr = [Byte[]] @(0x03) + (EncodeLength $bitStrContent.Length) + $bitStrContent
  
  $spkiContent = $algId + $bitStr
  return [Byte[]] @(0x30) + (EncodeLength $spkiContent.Length) + $spkiContent
}

function EncodeLength($len) {
  if ($len -lt 128) { return [Byte[]] @($len) }
  elseif ($len -lt 256) { return [Byte[]] @(0x81, $len) }
  else { return [Byte[]] @(0x82, [Byte]($len -shr 8), [Byte]($len -band 0xFF)) }
}

$providerName = '${providerName}'
$keyName = $args[0]
$operation = $args[1]

try {
  $provider = [System.Security.Cryptography.CngProvider]::new($providerName)
  $keyParams = [System.Security.Cryptography.CngKeyCreationParameters]::new()
  $keyParams.Provider = $provider
  $keyParams.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Signing
  $keyParams.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None
  $keyParams.UIPolicy = [System.Security.Cryptography.CngUiPolicy]::new([System.Security.Cryptography.CngUIProtectionLevels]::None)

  $algorithm = '${algorithm}'

  if ($operation -eq 'create') {
    if ($algorithm -eq 'ECDSA') {
      # secp256k1 via raw NCrypt (CngKey.Create has no secp256k1 named algorithm)
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class NcryptSecp {
  [DllImport("ncrypt.dll", CharSet=CharSet.Unicode)]
  public static extern int NCryptOpenStorageProvider(out IntPtr p, string n, uint f);
  [DllImport("ncrypt.dll", CharSet=CharSet.Unicode)]
  public static extern int NCryptCreatePersistedKey(IntPtr p, out IntPtr k, string a, string n, uint l, uint f);
  [DllImport("ncrypt.dll", CharSet=CharSet.Unicode)]
  public static extern int NCryptSetProperty(IntPtr h, string n, byte[] v, int c, uint f);
  [DllImport("ncrypt.dll")] public static extern int NCryptFinalizeKey(IntPtr h, uint f);
  [DllImport("ncrypt.dll")] public static extern int NCryptFreeObject(IntPtr h);
}
"@
      $prov=[IntPtr]::Zero; $key=[IntPtr]::Zero
      $r=[NcryptSecp]::NCryptOpenStorageProvider([ref]$prov, $providerName, 0)
      if ($r -ne 0) { throw "NCryptOpenStorageProvider failed: 0x$($r.ToString('X8'))" }
      $r=[NcryptSecp]::NCryptCreatePersistedKey($prov, [ref]$key, "ECDSA", $keyName, 0, 0)
      if ($r -ne 0) { throw "NCryptCreatePersistedKey failed: 0x$($r.ToString('X8'))" }
      $curve=[System.Text.Encoding]::Unicode.GetBytes("secP256k1" + [char]0)
      $r=[NcryptSecp]::NCryptSetProperty($key, "ECCCurveName", $curve, $curve.Length, 0)
      if ($r -ne 0) { throw "NCryptSetProperty(ECCCurveName) failed: 0x$($r.ToString('X8'))" }
      $usage=[BitConverter]::GetBytes([uint32]2) # NCRYPT_ALLOW_SIGNING_FLAG
      $r=[NcryptSecp]::NCryptSetProperty($key, "Key Usage", $usage, $usage.Length, 0)
      if ($r -ne 0) { throw "NCryptSetProperty(Key Usage) failed: 0x$($r.ToString('X8'))" }
      $exp=[BitConverter]::GetBytes([uint32]0)
      $r=[NcryptSecp]::NCryptSetProperty($key, "Export Policy", $exp, $exp.Length, 0)
      if ($r -ne 0) { throw "NCryptSetProperty(Export Policy) failed: 0x$($r.ToString('X8'))" }
      $r=[NcryptSecp]::NCryptFinalizeKey($key, 0)
      if ($r -ne 0) { throw "NCryptFinalizeKey failed: 0x$($r.ToString('X8'))" }
      $pubKey=[System.Security.Cryptography.CngKey]::Open($keyName, $provider)
      $publicKey=$pubKey.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
      [void][NcryptSecp]::NCryptFreeObject($key); [void][NcryptSecp]::NCryptFreeObject($prov)
      [Console]::Out.Write([Convert]::ToBase64String($publicKey))
    } else {
      $key = [System.Security.Cryptography.CngKey]::Create($algorithm, $keyName, $keyParams)
      $publicKey = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
      [Console]::Out.Write([Convert]::ToBase64String($publicKey))
    }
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
    if ([System.Security.Cryptography.CngKey]::Exists($keyName, $provider)) {
      $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
      $key.Delete()
    }
    [Console]::Out.Write('deleted')
  } elseif ($operation -eq 'test-export') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    if ($key.ExportPolicy -eq [System.Security.Cryptography.CngExportPolicies]::None) {
      [Console]::Out.Write('NOT_EXPORTABLE')
    } else {
      [Console]::Out.Write('EXPORTABLE')
    }
  } elseif ($operation -eq 'get-fingerprint') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    $publicKey = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $fingerprint = [System.Security.Cryptography.SHA256]::Create().ComputeHash($publicKey)
    [Console]::Out.Write([Convert]::ToBase64String($fingerprint))
  } elseif ($operation -eq 'get-public-key-pem') {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
    $publicKey = $key.Export([System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
    $spki = ConvertTo-Spki $publicKey
    [Console]::Out.Write([Convert]::ToBase64String($spki))
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

async function runNcrypt(keyName, operation, extraArg, keyAlgorithm = algorithm) {
  if (typeof keyName !== 'string' || !/^[\w.-]{1,160}$/.test(keyName)) throw new WindowsKspError('Invalid KSP key name');
  const scriptWithArgs = ncryptScript
    .replace("$algorithm = '" + algorithm + "'", "$algorithm = '" + keyAlgorithm + "'")
    .replace('$keyName = $args[0]', `$keyName = '${keyName}'`)
    .replace('$operation = $args[1]', `$operation = '${operation}'`)
    .replace('$args\[2\]', extraArg ? `'${extraArg}'` : '""');
  
  const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', scriptWithArgs], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  
  const stderr = result.stderr?.trim();
  if (stderr && !stderr.startsWith('deleted')) {
    throw new Error(`KSP operation failed: ${stderr}`);
  }
  return result.stdout.trim();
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
  const len = data.length + 1;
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

function rawSignatureToDer(rawSig) {
  const r = rawSig.slice(0, 32);
  const s = rawSig.slice(32, 64);
  
  const trimLeadingZeros = (buf) => {
    let i = 0;
    while (i < buf.length - 1 && buf[i] === 0) i++;
    return buf.slice(i);
  };
  
  const rTrimmed = trimLeadingZeros(r);
  const sTrimmed = trimLeadingZeros(s);
  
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

function publicKeyToSpki(blob) {
  const bytes = Buffer.from(blob);
  if (bytes.length !== 72 || bytes.readUInt32LE(4) !== 32) throw new Error('Invalid KSP EC public key blob');
  const magic = bytes.readUInt32LE(0);
  const point = Buffer.concat([Buffer.from([0x04]), bytes.subarray(8)]);
  const curves = {
    secp256k1: Buffer.from('06052b8104000a', 'hex'),
    prime256v1: Buffer.from('06082a8648ce3d030107', 'hex'),
  };
  // Named P-256 blobs declare their curve. Generic EC blobs carry coordinates only.
  const candidates = [0x314b4345, 0x31534345].includes(magic) ? ['prime256v1']
    : [0x50444345, 0x504b4345].includes(magic) ? Object.keys(curves) : [];
  const validCurves = candidates.filter(curve => {
    try { ECDH.convertKey(point, curve); return true; } catch { return false; }
  });
  if (validCurves.length !== 1) throw new Error('KSP EC public key curve could not be established');
  const ecPublicKeyOid = Buffer.from('06072a8648ce3d0201', 'hex');
  return encodeSequence([
    encodeSequence([ecPublicKeyOid, curves[validCurves[0]]]),
    encodeBitString(point),
  ]);
}
export class WindowsKspError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'WindowsKspError';
    this.cause = options.cause;
  }
}

export async function generateKey(keyName, { production = false } = {}) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  const publicKeyB64 = await runNcrypt(keyName, 'create', undefined, production ? 'ECDSA' : algorithm);
  return Buffer.from(publicKeyB64, 'base64');
}

export async function getPublicKey(keyName) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  const publicKeyB64 = await runNcrypt(keyName, 'open');
  return Buffer.from(publicKeyB64, 'base64');
}

export async function getPublicKeySpki(keyName) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  const publicKeyBlob = await getPublicKey(keyName);
  return publicKeyToSpki(publicKeyBlob);
}

export async function sign(keyName, data) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  const dataB64 = Buffer.from(data).toString('base64');
  const signatureB64 = await runNcrypt(keyName, 'sign', dataB64);
  const rawSignature = Buffer.from(signatureB64, 'base64');
  return rawSignatureToDer(rawSignature);
}

export async function signRaw(keyName, data) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  const dataB64 = Buffer.from(data).toString('base64');
  const signatureB64 = await runNcrypt(keyName, 'sign', dataB64);
  return Buffer.from(signatureB64, 'base64');
}

export async function deleteKey(keyName) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  await runNcrypt(keyName, 'delete');
}

export async function isKeyExportable(keyName) {
  if (process.platform !== 'win32') {
    throw new WindowsKspError('Windows KSP is only available on Windows');
  }
  const result = await runNcrypt(keyName, 'test-export');
  if (!['EXPORTABLE','NOT_EXPORTABLE'].includes(result)) throw new WindowsKspError('KSP export policy could not be read');
  return result === 'EXPORTABLE';
}

export async function getFingerprint(keyName) {
  const spki = await getPublicKeySpki(keyName);
  return createHash('sha256').update(spki).digest('hex');
}

export const kspConfig = {
  provider: process.env.ZATCA_KSP_PROVIDER || 'Microsoft Software Key Storage Provider',
  algorithm: process.env.ZATCA_KSP_ALGORITHM || 'ECDSA_P256',
  curve: process.env.ZATCA_KSP_CURVE || 'P-256',
  expectedCurveOid: process.env.ZATCA_KSP_CURVE === 'secp256k1' ? '1.3.132.0.10' : '1.2.840.10045.3.1.7',
};

export async function getKeyMetadata(keyName) {
  const publicKey = await getPublicKey(keyName);
  const spki = publicKeyToSpki(publicKey);
  const fingerprint = createHash('sha256').update(spki).digest('hex');
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${spki.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;
  const curve = createPublicKey({key:spki,format:'der',type:'spki'}).asymmetricKeyDetails.namedCurve;
  const keyCurve = curve === 'prime256v1' ? 'P-256' : curve;
  return {
    keyId: keyName,
    keyProvider: kspConfig.provider,
    keyAlgorithm: 'ECDSA',
    keyCurve,
    publicKeyPem,
    fingerprint,
  };
}

export { publicKeyToSpki, rawSignatureToDer };
