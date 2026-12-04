import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomFillSync,
  sign as signBytes,
  verify as verifyBytes,
  X509Certificate,
} from 'node:crypto';
import { sign as kspSign, getPublicKeySpki as kspGetPublicKey, WindowsKspError } from './windows-ksp.js';

const SHA256 = 'SHA-256';
const CURVE = 'secp256k1';

function bytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Expected binary input');
}

function arrayBuffer(value) {
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
}

function assertAlgorithm(algorithm) {
  const hash = typeof algorithm?.hash === 'string' ? algorithm.hash : algorithm?.hash?.name;
  if (algorithm?.name !== 'ECDSA' || hash !== SHA256) {
    throw new Error('Only ECDSA with SHA-256 is enabled for ZATCA signing');
  }
}

function assertKey(key) {
  const nodeKey = key?.nodeKey || key;
  if (!nodeKey || nodeKey.asymmetricKeyType !== 'ec' || nodeKey.asymmetricKeyDetails?.namedCurve !== CURVE) {
    throw new Error('Only secp256k1 keys are enabled for ZATCA signing');
  }
  return nodeKey;
}

export function wrapEcdsaKey(nodeKey, usages) {
  const key = assertKey(nodeKey);
  return {
    type: key.type,
    extractable: false,
    algorithm: { name: 'ECDSA', namedCurve: 'K-256', hash: { name: SHA256 } },
    usages: [...usages],
    nodeKey: key,
  };
}

export function createNodeCryptoProvider() {
  const subtle = {
    async digest(algorithm, data) {
      const name = typeof algorithm === 'string' ? algorithm : algorithm?.name;
      if (name !== SHA256) throw new Error('Only SHA-256 digests are enabled for ZATCA signing');
      return arrayBuffer(createHash('sha256').update(bytes(data)).digest());
    },
    async sign(algorithm, key, data) {
      assertAlgorithm(algorithm);
      const nodeKey = assertKey(key);
      if (nodeKey.type !== 'private') throw new Error('A private ECDSA key is required for signing');
      return arrayBuffer(signBytes('sha256', bytes(data), nodeKey));
    },
    async verify(algorithm, key, signature, data) {
      assertAlgorithm(algorithm);
      const nodeKey = assertKey(key);
      if (nodeKey.type !== 'public') throw new Error('A public ECDSA key is required for verification');
      return verifyBytes('sha256', bytes(data), nodeKey, bytes(signature));
    },
    async importKey(format, keyData, algorithm, extractable, usages) {
      assertAlgorithm(algorithm);
      const type = format === 'pkcs8' ? 'private' : format === 'spki' ? 'public' : null;
      if (!type) throw new Error('Only PKCS#8 private keys and SPKI public keys are supported');
      const key = type === 'private'
        ? createPrivateKey({ key: bytes(keyData), format: 'der', type: 'pkcs8' })
        : createPublicKey({ key: bytes(keyData), format: 'der', type: 'spki' });
      return { ...wrapEcdsaKey(key, usages), extractable: Boolean(extractable) };
    },
    async exportKey(format, key) {
      const nodeKey = assertKey(key);
      if ((format === 'pkcs8' && nodeKey.type !== 'private') || (format === 'spki' && nodeKey.type !== 'public')) {
        throw new Error('Key format does not match key type');
      }
      if (!['pkcs8', 'spki'].includes(format)) throw new Error('Only PKCS#8 and SPKI exports are supported');
      const type = format === 'pkcs8' ? 'pkcs8' : 'spki';
      return arrayBuffer(nodeKey.export({ format: 'der', type }));
    },
    async generateKey(algorithm, extractable, usages) {
      assertAlgorithm(algorithm);
      const pair = generateKeyPairSync('ec', { namedCurve: CURVE });
      return {
        privateKey: { ...wrapEcdsaKey(pair.privateKey, usages), extractable: Boolean(extractable) },
        publicKey: { ...wrapEcdsaKey(pair.publicKey, usages), extractable: true },
      };
    },
  };

  return {
    subtle,
    getRandomValues(value) {
      randomFillSync(value);
      return value;
    },
  };
}

export function createKspCryptoProvider(keyName) {
  const subtle = {
    async digest(algorithm, data) {
      const name = typeof algorithm === 'string' ? algorithm : algorithm?.name;
      if (name !== SHA256) throw new Error('Only SHA-256 digests are enabled for ZATCA signing');
      return arrayBuffer(createHash('sha256').update(bytes(data)).digest());
    },
    async sign(algorithm, key, data) {
      assertAlgorithm(algorithm);
      if (key?.kspKeyName !== keyName) {
        throw new Error('KSP key mismatch');
      }
      if (key?.type !== 'private') throw new Error('A private ECDSA key is required for signing');
      try {
        const signatureDer = await kspSign(keyName, bytes(data));
        return arrayBuffer(signatureDer);
      } catch (error) {
        if (error instanceof WindowsKspError) {
          throw new Error(`KSP signing failed: ${error.message}`);
        }
        throw error;
      }
    },
    async verify(algorithm, key, signature, data) {
      assertAlgorithm(algorithm);
      const nodeKey = assertKey(key);
      if (nodeKey.type !== 'public') throw new Error('A public ECDSA key is required for verification');
      return verifyBytes('sha256', bytes(data), nodeKey, bytes(signature));
    },
    async importKey(format, keyData, algorithm, extractable, usages) {
      assertAlgorithm(algorithm);
      const type = format === 'pkcs8' ? 'private' : format === 'spki' ? 'public' : null;
      if (!type) throw new Error('Only PKCS#8 private keys and SPKI public keys are supported');
      const key = type === 'private'
        ? createPrivateKey({ key: bytes(keyData), format: 'der', type: 'pkcs8' })
        : createPublicKey({ key: bytes(keyData), format: 'der', type: 'spki' });
      return { ...wrapEcdsaKey(key, usages), extractable: Boolean(extractable) };
    },
    async exportKey(format, key) {
      const nodeKey = assertKey(key);
      if ((format === 'pkcs8' && nodeKey.type !== 'private') || (format === 'spki' && nodeKey.type !== 'public')) {
        throw new Error('Key format does not match key type');
      }
      if (!['pkcs8', 'spki'].includes(format)) throw new Error('Only PKCS#8 and SPKI exports are supported');
      const type = format === 'pkcs8' ? 'pkcs8' : 'spki';
      return arrayBuffer(nodeKey.export({ format: 'der', type }));
    },
    async generateKey(algorithm, extractable, usages) {
      throw new Error('Key generation not supported in KSP provider; use createNodeCryptoProvider');
    },
  };

  return {
    subtle,
    getRandomValues(value) {
      randomFillSync(value);
      return value;
    },
  };
}

export function wrapKspPrivateKey(keyName) {
  return {
    type: 'private',
    extractable: false,
    algorithm: { name: 'ECDSA', namedCurve: 'K-256', hash: { name: SHA256 } },
    usages: ['sign'],
    kspKeyName: keyName,
  };
}

export async function loadKspPublicKey(keyName) {
  try {
    const publicKeyDer = await kspGetPublicKey(keyName);
    const key = createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
    assertKey(key);
    return {
      type: 'public',
      extractable: true,
      algorithm: { name: 'ECDSA', namedCurve: 'K-256', hash: { name: SHA256 } },
      usages: ['verify'],
      nodeKey: key,
    };
  } catch (error) {
    if (error instanceof WindowsKspError) {
      throw new Error(`فشل تحميل المفتاح العام من الوحدة الأمنية: ${error.message}`);
    }
    throw error;
  }
}

export function loadEcdsaPrivateKey(pem) {
  const key = createPrivateKey(pem);
  assertKey(key);
  return wrapEcdsaKey(key, ['sign']);
}

export function loadEcdsaCertificate(pem) {
  const certificate = new X509Certificate(pem);
  assertKey(certificate.publicKey);
  return certificate;
}

export function loadEcdsaCsr(pem) {
  if (!pem || typeof pem !== 'string') {
    throw new Error('CSR input must be a non-empty string');
  }
  // Extract base64 content from PEM
  const b64 = pem.replace(/-----BEGIN [^-]*REQUEST-----/, '')
    .replace(/-----END [^-]*REQUEST-----/, '')
    .replace(/\s/g, '');
  let der;
  try {
    der = Buffer.from(b64, 'base64');
  } catch {
    throw new Error('Invalid Base64 encoding in CSR');
  }
  
  console.error('[loadEcdsaCsr] DER length:', der.length);
  
  // Parse CSR ASN.1 structure to extract subjectPublicKeyInfo
  // CSR structure: SEQUENCE { certificationRequestInfo, signatureAlgorithm, signature }
  // certificationRequestInfo: SEQUENCE { version, subject, subjectPublicKeyInfo, attributes }
  
  function parseAsn1(buf, offset = 0) {
    if (offset >= buf.length) throw new Error('ASN.1 parse error: unexpected end at offset ' + offset + ' of ' + buf.length);
    const tag = buf[offset];
    offset++;
    if (offset >= buf.length) throw new Error('ASN.1 parse error: length missing at offset ' + offset);
    let len = buf[offset];
    offset++;
    if (len & 0x80) {
      const numBytes = len & 0x7f;
      if (offset + numBytes > buf.length) throw new Error('ASN.1 parse error: long length overflow at offset ' + offset);
      len = 0;
      for (let i = 0; i < numBytes; i++) {
        len = (len << 8) | buf[offset + i];
      }
      offset += numBytes;
    }
    if (offset + len > buf.length) throw new Error('ASN.1 parse error: value overflow at offset ' + offset + ', len=' + len + ', buf.len=' + buf.length);
    const value = buf.subarray(offset, offset + len);
    offset += len;
    return { tag, length: len, value, nextOffset: offset };
  }
  
  // Parse outer SEQUENCE (tag 0x30)
  const outer = parseAsn1(der);
  console.error('[loadEcdsaCsr] Outer tag:', outer.tag.toString(16), 'len:', outer.length);
  if (outer.tag !== 0x30) throw new Error('CSR must be a SEQUENCE');
  
  // Parse certificationRequestInfo (first element, should be SEQUENCE)
  let outerOffset = 0;
  const info = parseAsn1(outer.value, outerOffset);
  console.error('[loadEcdsaCsr] Info tag:', info.tag.toString(16), 'len:', info.length, 'value.len:', info.value.length);
  if (info.tag !== 0x30) throw new Error('certificationRequestInfo must be a SEQUENCE');
  
  // Parse elements within certificationRequestInfo
  let infoOffset = 0;
  // Skip version (INTEGER, tag 0x02)
  const version = parseAsn1(info.value, infoOffset);
  console.error('[loadEcdsaCsr] Version tag:', version.tag.toString(16), 'len:', version.length);
  if (version.tag !== 0x02) throw new Error('version must be INTEGER');
  infoOffset = version.nextOffset;
  
  // Skip subject (SEQUENCE, tag 0x30)
  const subject = parseAsn1(info.value, infoOffset);
  console.error('[loadEcdsaCsr] Subject tag:', subject.tag.toString(16), 'len:', subject.length);
  if (subject.tag !== 0x30) throw new Error('subject must be a SEQUENCE');
  infoOffset = subject.nextOffset;
  
  // subjectPublicKeyInfo (SEQUENCE, tag 0x30)
  const spki = parseAsn1(info.value, infoOffset);
  console.error('[loadEcdsaCsr] SPKI tag:', spki.tag.toString(16), 'len:', spki.length);
  if (spki.tag !== 0x30) throw new Error('subjectPublicKeyInfo must be a SEQUENCE');
  
  // The subjectPublicKeyInfo is the DER-encoded SPKI
  const spkiDer = info.value.subarray(infoOffset, spki.nextOffset);
  console.error('[loadEcdsaCsr] SPKI DER length:', spkiDer.length);
  
  // Create a crypto KeyObject from the SPKI
  const publicKey = createPublicKey({
    key: spkiDer,
    format: 'der',
    type: 'spki'
  });
  
  return { publicKey };
}

export function decodeZatcaCertificate(input) {
  if (!input || typeof input !== 'string') {
    throw new Error('Certificate input must be a non-empty string');
  }

  if (!/^[A-Za-z0-9+/=]+$/.test(input)) {
    throw new Error('Invalid Base64 encoding in certificate');
  }

  let decoded;
  try {
    decoded = Buffer.from(input, 'base64');
  } catch {
    throw new Error('Invalid Base64 encoding in certificate');
  }

  const asUtf8 = decoded.toString('utf8');

  if (asUtf8.includes('-----BEGIN CERTIFICATE-----')) {
    const cert = new X509Certificate(asUtf8);
    assertKey(cert.publicKey);
    return { pem: asUtf8, certificate: cert };
  }

  let der = decoded;
  if (/^[A-Za-z0-9+/=]+$/.test(asUtf8)) {
    try {
      const doubleDecoded = Buffer.from(asUtf8, 'base64');
      der = doubleDecoded;
    } catch {
    }
  }

  const pem = '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
  const cert = new X509Certificate(pem);
  assertKey(cert.publicKey);
  return { pem, certificate: cert };
}

export function computeCsrFingerprint(csrPem) {
  if (!csrPem || typeof csrPem !== 'string') {
    throw new Error('CSR PEM must be a non-empty string');
  }
  const der = Buffer.from(csrPem
    .replace(/-----BEGIN CERTIFICATE REQUEST-----|-----END CERTIFICATE REQUEST-----|\s/g, ''), 'base64');
  const fingerprint = createHash('sha256').update(der).digest('hex');
  return fingerprint;
}
