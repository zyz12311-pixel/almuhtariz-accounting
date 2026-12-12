import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';

const data = (...items) => Buffer.concat(items);
function der(tag, bytes) {
  const length = bytes.length;
  const encoded = length < 128 ? [length] : length < 256 ? [129, length] : [130, length >> 8, length & 255];
  return data(Buffer.from([tag, ...encoded]), bytes);
}
const seq = (...items) => der(48, data(...items));
const oid = hex => der(6, Buffer.from(hex, 'hex'));
const int = value => der(2, Buffer.from([value]));
const octet = value => der(4, value);
const name = value => seq(der(49, seq(oid('550403'), der(12, Buffer.from(value)))));
const utc = date => der(23, Buffer.from(date.toISOString().slice(2, 19).replace(/\D/g, '') + 'Z'));
const uri = value => der(134, Buffer.from(value));
const extension = (id, value, critical = false) => seq(oid(id), ...(critical ? [der(1, Buffer.from([255]))] : []), octet(value));
const algorithm = key => key.asymmetricKeyType === 'ec' ? seq(oid('2a8648ce3d040302')) :
  seq(oid('2a864886f70d01010b'), der(5, Buffer.alloc(0)));
const signature = (bytes, key) => seq(bytes, algorithm(key), der(3, data(Buffer.from([0]), sign('sha256', bytes, key))));

export function diagnosticPki({ now = new Date(), expired = false, publicKey, validityDays = 20,
  hostless = false, revocationUrl, directIssuer = false, issuerName = 'ZATCA Diagnostics Test CA' } = {}) {
  const caKeys = directIssuer ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const leafKey = publicKey || generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey;
  const issuer = name(issuerName);
  const rootName = name('ZATCA Diagnostics Test Root');
  const urls = hostless ? {
    issuer: ['ldap:///CN=CA?cACertificate;binary?base?(objectClass=certificationAuthority)'],
    crl: [...(revocationUrl ? [revocationUrl] : []), 'ldap:///CN=CA?certificateRevocationList;binary?base?(objectClass=cRLDistributionPoint)'],
  } : {
    issuer: ['https://pki.example.org/issuer.cer', 'http://pki.example.org/issuer.cer', 'ldap://directory.example.org/CN=CA?cACertificate;binary'],
    crl: ['https://pki.example.org/current.crl', 'http://pki.example.org/current.crl', 'ldap://directory.example.org/CN=CA?certificateRevocationList;binary'],
    ocsp: 'http://ocsp.example.org/status',
  };
  const day = offset => new Date(now.getTime() + offset * 86400000);
  const spki = key => key.export({ type: 'spki', format: 'der' });
  const identifier = key => createHash('sha1').update(spki(key)).digest();
  const ski = identifier(caKeys.publicKey);
  const makeCaExtensions = key => [extension('551d13', seq(der(1, Buffer.from([255]))), true),
    extension('551d0f', der(3, Buffer.from([1, 6])), true), extension('551d0e', octet(identifier(key)))];
  function cert(serial, subject, signer, publicKey, secret, ext, until = day(20)) {
    const tbs = seq(der(160, int(2)), int(serial), algorithm(secret), signer, seq(utc(day(-20)), utc(until)), subject, spki(publicKey), der(163, seq(...ext)));
    return new X509Certificate(signature(tbs, secret));
  }
  const leaf = cert(3, name('Synthetic Production CSID'), issuer, leafKey, caKeys.privateKey, [
    extension('551d23', seq(der(128, ski))),
    extension('2b06010505070101', seq(...urls.issuer.map(link => seq(oid('2b06010505073002'), uri(link))),
      ...(urls.ocsp ? [seq(oid('2b06010505073001'), uri(urls.ocsp))] : []))),
    extension('551d1f', seq(...urls.crl.map(link => seq(der(160, der(160, uri(link))))))),
  ], expired ? day(-1) : day(validityDays));
  const ca = cert(2, issuer, directIssuer ? issuer : rootName, caKeys.publicKey,
    directIssuer ? caKeys.privateKey : otherKeys.privateKey, makeCaExtensions(caKeys.publicKey));
  const otherCa = cert(4, issuer, issuer, otherKeys.publicKey, otherKeys.privateKey, makeCaExtensions(otherKeys.publicKey));
  const root = cert(1, rootName, rootName, otherKeys.publicKey, otherKeys.privateKey, makeCaExtensions(otherKeys.publicKey));
  const makeCrl = ({ revoked = false, expired = false, wrongSignature = false } = {}) => {
    const entries = revoked ? [seq(seq(int(3), utc(day(-1))))] : [];
    const key = wrongSignature ? otherKeys.privateKey : caKeys.privateKey;
    const bytes = seq(int(1), algorithm(key), issuer, utc(day(expired ? -8 : -1)), utc(day(expired ? -1 : 6)), ...entries);
    return signature(bytes, key);
  };
  const stored = { issuer_id: 'isolated-issuer', certificate_pem: leaf.toString(),
    production_credential: { environment: 'production', requestID: 'test-request', binarySecurityToken: leaf.raw.toString('base64'), secret: 'ISOLATED-SECRET-MUST-NOT-LEAK' } };
  return { leaf, ca, otherCa, root, makeCrl, stored, urls, pin: ca.fingerprint256.replaceAll(':', '').toLowerCase() };
}
