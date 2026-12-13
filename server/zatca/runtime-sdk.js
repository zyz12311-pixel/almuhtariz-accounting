import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DOMParser } from '@xmldom/xmldom';
import { parseSdkResult } from './sdk-result.js';
import { signInvoiceXmlWithKsp } from './signature.js';
import { requireCertificateRevocationEvidence, revocationSourceUnavailable } from './revocation.js';

const run = promisify(execFile);
export function archivedSigningCertificate(xml) {
  const namespace = 'http://www.w3.org/2000/09/xmldsig#';
  const document = new DOMParser({onError:(_level,message)=>{throw new Error(message)}}).parseFromString(xml,'application/xml');
  const signatures = document.getElementsByTagNameNS(namespace,'Signature');
  const certificates = signatures.length===1 ? signatures.item(0).getElementsByTagNameNS(namespace,'X509Certificate') : null;
  const encoded = certificates?.length===1 ? certificates.item(0).textContent.replace(/\s/g,'') : '';
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)||encoded.length>90_000)throw new Error('شهادة التوقيع غير متاحة في XML المؤرشف');
  const bytes=Buffer.from(encoded,'base64');
  const certificate=new X509Certificate(bytes);
  if(!certificate.raw.equals(bytes))throw new Error('شهادة توقيع XML المؤرشف غير صالحة');
  return certificate.toString();
}
export async function getOfficialSdkRuntime() {
  const sdk = path.resolve(process.env.ZATCA_SDK_HOME || fileURLToPath(new URL('../../runtime/zatca-sdk/', import.meta.url)));
  const cwd = path.join(sdk, 'Apps');
  const jar = path.join(cwd, 'zatca-einvoicing-sdk-238-R3.4.8.jar');
  const executable = process.env.ZATCA_JAVA || fileURLToPath(new URL('../../runtime/java/bin/java.exe', import.meta.url));
  const defaults = JSON.parse(await fs.readFile(path.join(sdk, 'Configuration', 'defaults.json'), 'utf8'));
  const sdkSettings = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, path.resolve(cwd, value)]));
  await Promise.all([executable, jar, ...Object.values(sdkSettings)].map(file => fs.access(file)));
  return { executable, cwd, javaArguments: ['-Dfile.encoding=UTF-8', '-jar', jar], sdkSettings };
}

export async function checkOfficialSdkConfiguration() {
  const configPath = process.env.ZATCA_SDK_COMMAND_CONFIG;
  if (!configPath) {
    const runtime = await getOfficialSdkRuntime();
    return { ...runtime, arguments: [...runtime.javaArguments, '-validate', '-invoice', '{invoice}'] };
  }
  if (!path.isAbsolute(configPath)) throw new Error('اضبط ZATCA_SDK_COMMAND_CONFIG على مسار إعداد SDK الرسمي');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  if (!path.isAbsolute(config.executable || '') || !Array.isArray(config.arguments) ||
      config.arguments.some(a => typeof a !== 'string') || !config.arguments.some(a => a.includes('{invoice}'))) {
    throw new Error('إعداد SDK الرسمي غير صالح');
  }
  await fs.access(config.executable);
  if(config.cwd)await fs.access(config.cwd);
  if(config.sdkConfig)await fs.access(config.sdkConfig);
  return config;
}
export async function validateWithOfficialSdk(xml, { operation, expectedPih, certificatePem, collectInvoiceHash = false } = {}) {
  const officialRuntime = collectInvoiceHash ? await getOfficialSdkRuntime() : null;
  const config = officialRuntime
    ? { ...officialRuntime, arguments: [...officialRuntime.javaArguments, '-validate', '-invoice', '{invoice}'] }
    : await checkOfficialSdkConfiguration();
  const env = { ...process.env };
  if (config.sdkConfig) {
    if (!path.isAbsolute(config.sdkConfig)) throw new Error('SDK_CONFIG must be absolute');
    env.SDK_CONFIG = config.sdkConfig;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-sdk-'));
  try {
    const sdkSettings = config.sdkSettings || ((expectedPih || certificatePem) && config.sdkConfig
      ? JSON.parse(await fs.readFile(config.sdkConfig, 'utf8')) : null);
    if (sdkSettings) {
      if (certificatePem) {
        const certificate = new X509Certificate(certificatePem.startsWith('-----')
          ? certificatePem : Buffer.from(certificatePem, 'base64'));
        sdkSettings.certPath = path.join(dir, 'certificate.txt');
        await fs.writeFile(sdkSettings.certPath, certificate.raw.toString('base64'), { mode: 0o600 });
      }
      if (expectedPih) {
        sdkSettings.pihPath = path.join(dir, 'pih.txt');
        await fs.writeFile(sdkSettings.pihPath, expectedPih, { mode: 0o600 });
      }
      env.SDK_CONFIG = path.join(dir, 'config.json');
      await fs.writeFile(env.SDK_CONFIG, JSON.stringify(sdkSettings), { mode: 0o600 });
    }
    const invoice = path.join(dir, 'invoice.xml');
    const bytes = Buffer.from(xml, 'utf8');
    await fs.writeFile(invoice, bytes, { mode: 0o600 });
    const args = config.arguments.map(a => a.replaceAll('{invoice}', invoice));
    // Each onboarding JVM loads the XSD and compiles the Schematron rules on startup.
    const timeout = operation === 'onboarding-check' ? 150_000 : 60_000;
    let result;
    try {
      result = await run(config.executable, args, {
        cwd: config.cwd || path.dirname(config.executable), env, encoding: 'utf8',
        shell: false, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
    } catch (error) {
      if (error.killed && error.signal === 'SIGTERM') {
        throw new Error(`انتهت مهلة التحقق المحلي بواسطة SDK (${timeout / 1000} ثانية) قبل الإرسال إلى الهيئة`, { cause: error });
      }
      if (operation === 'onboarding-check' && Number.isInteger(error.code)) {
        const report = parseSdkResult(`${error.stdout || ''}\n${error.stderr || ''}`, { exitCode: error.code });
        const issues = [...report.checks.filter(check => check.result === 'FAILED').map(check => check.check),
          ...report.codes.filter(code => /^[a-z0-9_.-]{1,80}$/i.test(code))];
        throw new Error(`تعذر إكمال فحص SDK (رمز الخروج ${error.code})${issues.length ? ': ' + issues.join(', ') : ''}`, { cause: error });
      }
      throw error;
    }
    const validation = parseSdkResult(result.stdout + '\n' + result.stderr, { exitCode: 0 });
    if (!validation.passed) {
      const issues = [...validation.checks.filter(check => check.result === 'FAILED').map(check => check.check),
        ...validation.codes.filter(code => /^[a-z0-9_.-]{1,80}$/i.test(code))];
      throw new Error('فشل التحقق الرسمي من XML' + (issues.length ? ': ' + issues.join(', ') : ''));
    }
    let invoiceHash = null;
    if (collectInvoiceHash) {
      const runtime = officialRuntime;
      const hashResult = await run(runtime.executable, [...runtime.javaArguments, '-generateHash', '-invoice', invoice], {
        cwd: runtime.cwd, env, encoding:'utf8', shell:false, timeout, maxBuffer:8 * 1024 * 1024, windowsHide:true,
      });
      const matches = [...(hashResult.stdout + '\n' + hashResult.stderr).matchAll(/INVOICE HASH\s*=\s*([A-Za-z0-9+/]{43}=)/g)];
      if (matches.length !== 1) throw new Error('Official SDK did not return one invoice hash');
      invoiceHash = matches[0][1];
    }
    if (!(await fs.readFile(invoice)).equals(bytes)) throw new Error('غيّر SDK ملف XML أثناء التحقق');
    return { ...validation, xmlSha256: createHash('sha256').update(bytes).digest('base64'), operation, invoiceHash, validatedAt: new Date().toISOString() };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function signWithOfficialSdk({ invoiceXml, privateKeyPem, certificatePem, keyName, environment, certificateScope = 'operating', expectedPih }) {
  // If keyName is provided, use KSP-based signing (secure, no private key export)
  if (keyName) {
    return signWithKsp({ invoiceXml, keyName, certificatePem, environment, certificateScope, expectedPih });
  }
  if (certificateScope !== 'compliance') await requireCertificateRevocationEvidence(certificatePem, environment);
  return signWithSoftwareKey({ invoiceXml, privateKeyPem, certificatePem });
}

async function signWithSoftwareKey({ invoiceXml, privateKeyPem, certificatePem }) {
  // Fallback to SDK with private key (requires private key export)
  const runtime = await getOfficialSdkRuntime();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-sdk-sign-'));
  try {
    const invoice = path.join(dir, 'invoice.xml');
    const signed = path.join(dir, 'signed.xml');
    const sdkConfig = path.join(dir, 'config.json');
    const certPath = path.join(dir, 'certificate.pem');
    const privateKeyPath = path.join(dir, 'private-key.pem');
    const stripPem = pem => pem.replace(/^-----[^\r\n]+-----$/gm, '').replace(/\s+/g, '');
    const key = privateKeyPem.startsWith('-----') ? createPrivateKey(privateKeyPem)
      : createPrivateKey({ key: Buffer.from(stripPem(privateKeyPem), 'base64'), format: 'der', type: 'sec1' });
    const certificate = new X509Certificate(Buffer.from(stripPem(certificatePem), 'base64'));
    if (!createPublicKey(key).equals(certificate.publicKey)) throw new Error('الشهادة لا تطابق مفتاح الوحدة');
    if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) {
      throw new Error('الشهادة خارج فترة صلاحيتها');
    }
    const options = { mode: 0o600 };
    await Promise.all([
      fs.writeFile(invoice, invoiceXml, options),
      fs.writeFile(certPath, stripPem(certificatePem), options),
      fs.writeFile(privateKeyPath, key.export({ format: 'der', type: 'sec1' }).toString('base64'), options),
      fs.writeFile(sdkConfig, JSON.stringify({ ...runtime.sdkSettings, certPath, privateKeyPath }), options),
    ]);
    const args = [...runtime.javaArguments, '-sign', '-invoice', invoice, '-signedInvoice', signed];
    const result = await run(runtime.executable, args, {
      cwd: runtime.cwd, env: { ...process.env, SDK_CONFIG: sdkConfig },
      encoding: 'utf8', shell: false, timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    const invoiceHash = (result.stdout + '\n' + result.stderr).match(/INVOICE HASH\s*=\s*([A-Za-z0-9+/=]+)/)?.[1];
    if (!invoiceHash || Buffer.from(invoiceHash, 'base64').length !== 32) throw new Error('لم يُرجع SDK بصمة فاتورة صالحة');
    return { xml: await fs.readFile(signed, 'utf8'), invoiceHash };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function signWithKsp({ invoiceXml, keyName, certificatePem, environment, certificateScope = 'operating', expectedPih }) {
  if (!keyName) throw new TypeError('معرف المفتاح في الوحدة الأمنية مطلوب');
  if (certificateScope !== 'compliance') await requireCertificateRevocationEvidence(certificatePem, environment);
  return signWithKspKey({ invoiceXml, keyName, certificatePem, expectedPih });
}

function productionIssuerMatches(certificate) {
  return /^PRZEINVOICESCA\d+-CA$/i.test(certificate.toLegacyObject().issuer.CN ?? '');
}

export async function prepareOperatingStamp({ keyName, privateKeyPem, certificatePem, environment }, verifyStatus,
  { decideProof = proof => proof } = {}) {
  const authorized = status => ['valid', 'unverified-offline-allowed'].includes(status.state);
  const proof = await verifyStatus();
  const status = decideProof(proof);
  if (!authorized(status)) return status;
  const guarded = sign => async invoice => {
    let current = proof;
    // Windows checks freshness at verification time without exposing an evidence expiry.
    if (proof.state !== 'valid' || proof.source === 'windows-chain' || proof.validUntil <= Date.now()) {
      current = await verifyStatus();
      const decision = decideProof(current);
      const expiredProof = current.state === 'valid' && current.validUntil <= Date.now();
      if (!authorized(decision) || expiredProof) {
        const message = current.state === 'revoked' ? 'الشهادة ملغاة وفق دليل تحقق محفوظ' :
          current.state === 'expired' ? 'الشهادة منتهية الصلاحية' : decision.message || 'تعذر إثبات حالة الشهادة قبل الختم الإلكتروني.';
        throw Object.assign(new Error(message), {
          state: expiredProof ? 'unknown' : decision.state, code: decision.code, flags: decision.flags, source: decision.source,
        });
      }
    }
    const signed = await sign(invoice);
    return current.state === 'valid' ? signed : { ...signed, revocationAtStamp: current };
  };
  if (keyName) {
    return { ...status, stamp: guarded(({ invoiceXml, expectedPih }) => signWithKspKey({ invoiceXml, keyName, certificatePem, expectedPih })) };
  }
  if (privateKeyPem && environment !== 'production') {
    return { ...status, stamp: guarded(({ invoiceXml }) => signWithSoftwareKey({ invoiceXml, privateKeyPem, certificatePem })) };
  }
  return { state: 'unavailable', message: 'مفتاح التوقيع غير متاح' };
}

export function linkedOperatingStampDecision(credential, proof, { activated = false } = {}) {
  if (credential.environment === 'simulation' && proof.state === 'verification-unavailable') {
    return { ...proof, state:'unverified-offline-allowed' };
  }
  if (credential.environment !== 'production' || !activated || !credential.keyName || !revocationSourceUnavailable(proof)) return proof;
  // The issuer label applies only to the existing Production offline exception.
  if (!productionIssuerMatches(new X509Certificate(credential.certificatePem))) {
    return { ...proof, state:'mismatch', code:'issuer-mismatch', message:'اسم مُصدر الشهادة لا يطابق نمط اعتماد الإنتاج' };
  }
  return { ...proof, state:'unverified-offline-allowed' };
}

export function prepareLinkedOperatingStamp(credential, verifyStatus, options) {
  return prepareOperatingStamp(credential, verifyStatus, {
    decideProof:proof => linkedOperatingStampDecision(credential, proof, options),
  });
}

async function signWithKspKey({ invoiceXml, keyName, certificatePem, expectedPih }) {
  const certificate = new X509Certificate(certificatePem.startsWith('-----') 
    ? certificatePem 
    : Buffer.from(certificatePem, 'base64'));
  
  if (Date.parse(certificate.validFrom) > Date.now() || Date.parse(certificate.validTo) <= Date.now()) {
    throw new Error('الشهادة خارج فترة صلاحيتها');
  }
  
  const signed = await signInvoiceXmlWithKsp({
    invoiceXml,
    keyName,
    certificatePem: certificatePem.startsWith('-----') ? certificatePem : `-----BEGIN CERTIFICATE-----\n${certificatePem.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
  });
  
  const validation = await validateWithOfficialSdk(signed.xml, { operation: 'ksp-sign-validation', certificatePem, expectedPih });
  if (!validation.passed) {
    throw new Error('فشل التحقق من XML الموقع باستخدام KSP');
  }
  
  return { xml: signed.xml, invoiceHash: signed.invoiceHash };
}
