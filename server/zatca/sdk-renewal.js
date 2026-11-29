import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const helperDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'java', 'build');

function runtimeOptions(options) {
  const java = options.javaExecutable || process.env.ZATCA_JAVA || 'java';
  const libraryClasspath = options.classpath || process.env.ZATCA_XMLSEC_CLASSPATH;
  const compiledHelperDirectory = options.helperDirectory || process.env.ZATCA_XMLSEC_HELPER_DIR || helperDirectory;
  if (typeof libraryClasspath !== 'string' || !libraryClasspath.trim()) {
    throw new Error('يجب ضبط ZATCA_XMLSEC_CLASSPATH على مكتبة Apache Santuario المعتمدة');
  }
  if (!path.isAbsolute(compiledHelperDirectory) ||
      !existsSync(path.join(compiledHelperDirectory, 'RenewalSubmit.class'))) {
    throw new Error('يجب بناء محركات Java أولاً عبر tools/build-zatca-xmlsec.ps1 (يتطلب RenewalSubmit.class و RenewalStatusCheck.class)');
  }
  const entries = [compiledHelperDirectory, ...libraryClasspath.split(path.delimiter)];
  if (entries.some(entry => !path.isAbsolute(entry) || !existsSync(entry))) {
    throw new TypeError('كل مسارات ZATCA_XMLSEC_CLASSPATH يجب أن تكون مطلقة وموجودة');
  }
  return { java, classpath: entries.join(path.delimiter) };
}

export async function submitCsrForRenewalWithSdk(csrPem, issuerId, options = {}) {
  const { java, classpath } = runtimeOptions(options);
  const input = JSON.stringify({ csrPem, issuerId });
  const result = spawnSync(java, ['-cp', classpath, 'RenewalSubmit'], {
    input: Buffer.from(input, 'utf8'),
    windowsHide: true,
    shell: false,
    timeout: options.timeout ?? 120000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`تعذر تشغيل محرك تقديم CSR للتجديد: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    const detail = result.stderr?.toString('utf8').trim().slice(0, 1000);
    throw new Error(`فشل تقديم CSR للتجديد عبر SDK${detail ? `: ${detail}` : ''}`);
  }
  if (!result.stdout?.length) throw new Error('أعاد محرك تقديم CSR نتيجة فارغة');
  try {
    return JSON.parse(result.stdout.toString('utf8').trim());
  } catch (e) {
    throw new Error(`تعذر تحليل نتيجة تقديم CSR: ${e.message}`);
  }
}

export async function checkRenewalStatusWithSdk(issuerId, renewalReference, options = {}) {
  const { java, classpath } = runtimeOptions(options);
  const input = JSON.stringify({ issuerId, renewalReference });
  const result = spawnSync(java, ['-cp', classpath, 'RenewalStatusCheck'], {
    input: Buffer.from(input, 'utf8'),
    windowsHide: true,
    shell: false,
    timeout: options.timeout ?? 60000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`تعذر تشغيل محرك التحقق من حالة التجديد: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    const detail = result.stderr?.toString('utf8').trim().slice(0, 1000);
    throw new Error(`فشل التحقق من حالة التجديد عبر SDK${detail ? `: ${detail}` : ''}`);
  }
  if (!result.stdout?.length) throw new Error('أعاد محرك التحقق نتيجة فارغة');
  try {
    return JSON.parse(result.stdout.toString('utf8').trim());
  } catch (e) {
    throw new Error(`تعذر تحليل نتيجة التحقق: ${e.message}`);
  }
}