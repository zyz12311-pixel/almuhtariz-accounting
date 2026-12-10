import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installedRevocationFiles } from './revocation.js';
import { DiagnosticFailure } from './diagnostics-network.js';

const exec = promisify(execFile);

export async function assertLocalPath(file, env, drives = new Map()) {
  if (!path.isAbsolute(file)) throw new DiagnosticFailure('LOCAL_PATH', 'المسار المعتمد غير مطلق');
  const absolute = path.normalize(file);
  const root = path.parse(absolute).root;
  if (process.platform === 'win32') {
    const drive = /^[a-z]:\\$/i.test(root) && root.slice(0, 2).toUpperCase();
    if (!drive) throw new DiagnosticFailure('LOCAL_NETWORK_PATH', 'حُجب مسار تخزين شبكي؛ استخدم ملفًا محليًا');
    const systemDrive = path.parse(env.SystemRoot || 'C:\\Windows').root.slice(0, 2).toUpperCase();
    if (drive !== systemDrive && !drives.has(drive)) {
      const powershell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', '[Console]::WriteLine(([IO.DriveInfo]::new($env:ALMUHTARIZ_DIAGNOSTIC_DRIVE)).DriveType)'], {
        env: { ...process.env, ALMUHTARIZ_DIAGNOSTIC_DRIVE: root }, timeout: 4000, windowsHide: true, maxBuffer: 1024,
      }).catch(() => ({ stdout: '' }));
      drives.set(drive, ['Fixed', 'Removable', 'CDRom', 'Ram'].includes(stdout.trim()));
    }
    if (drive !== systemDrive && !drives.get(drive)) throw new DiagnosticFailure('LOCAL_NETWORK_PATH', 'حُجب مسار على قرص شبكي أو قرص تعذر إثبات نوعه');
  }
  let checked = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    checked = path.join(checked, part);
    const entry = await fs.lstat(checked).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) throw new DiagnosticFailure('LOCAL_LINK', 'حُجب مسار يحوي رابطًا أو وصلة مجلد');
    if (!entry) break;
  }
}

export async function readBounded(file, limit) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new DiagnosticFailure('FILE_SIZE', 'الملف فارغ أو يتجاوز حد الحجم');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new DiagnosticFailure('FILE_CHANGED', 'تغيّر الملف أثناء القراءة');
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

const candidateKind = name => /\.(?:crl)$/i.test(name) || /^(?:current|crl|.*revocation.*)\.pem$/i.test(name) ? 'crl' :
  /\.(?:cer|crt|der)$/i.test(name) || /^(?:issuer|ca|cacert|cert|certificate|root|intermediate)[\w.-]*\.pem$/i.test(name) ? 'issuer' : null;

export async function localSources(add, note, env, previous) {
  const defaults = installedRevocationFiles('production', env.LOCALAPPDATA);
  const seen = new Set();
  const drives = new Map();
  async function source(kind, file, label) {
    if (!file) return;
    if (!path.isAbsolute(file)) return note(kind, label, 'LOCAL_PATH', 'المسار المعتمد غير مطلق');
    const key = path.normalize(file).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    try { await assertLocalPath(file, env, drives); }
    catch (error) { return note(kind, label, error instanceof DiagnosticFailure ? error.code : 'LOCAL_PATH', error instanceof DiagnosticFailure ? error.message : 'تعذر التحقق من المسار المحلي'); }
    await add(kind, label, file);
  }
  await source('issuer', env.ZATCA_PRODUCTION_ISSUER_CA, 'مسار المُصدر المهيّأ');
  await source('crl', env.ZATCA_PRODUCTION_CRL, 'مسار قائمة الإلغاء المهيّأ');
  await source('issuer', defaults?.issuer, 'مجلد إلغاء الإنتاج / issuer.pem');
  await source('crl', defaults?.crl, 'مجلد إلغاء الإنتاج / current.crl');
  if (previous) {
    await source('issuer', path.join(previous, 'issuer.pem'), 'النتيجة المتحققة من المحاولة السابقة / issuer.pem');
    await source('issuer', path.join(previous, 'issuer-chain.pem'), 'سلسلة الثقة المتحققة من المحاولة السابقة / issuer-chain.pem');
    await source('crl', path.join(previous, 'current.crl'), 'النتيجة المتحققة من المحاولة السابقة / current.crl');
  }

  const sdk = env.ZATCA_SDK_HOME || fileURLToPath(new URL('../../runtime/zatca-sdk/', import.meta.url));
  try { await assertLocalPath(sdk, env, drives); }
  catch (error) { return note('local', 'SDK', error instanceof DiagnosticFailure ? error.code : 'LOCAL_PATH', error instanceof DiagnosticFailure ? error.message : 'تعذر التحقق من مسار SDK المحلي'); }
  let count = 0, directories = 0;
  async function walk(directory, depth, root) {
    if (++directories > 96) return;
    const handle = await fs.opendir(directory).catch(error => {
      if (root) note('local', 'SDK', error.code === 'ENOENT' ? 'SDK_ABSENT' : 'SDK_READ', error.code === 'ENOENT' ? 'لم يُعثر على SDK في مساره المعتمد' : 'تعذرت قراءة مكونات SDK');
      return null;
    });
    if (!handle) return;
    for await (const entry of handle) {
      if (count >= 64 || directories > 96) return;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && depth && !/^(node_modules|\.git|examples?|samples?|private|keys?)$/i.test(entry.name)) await walk(file, depth - 1, false);
      const kind = entry.isFile() && candidateKind(entry.name);
      if (kind && !/(private|secret|keypair)/i.test(entry.name)) {
        count++;
        await source(kind, file, `SDK / ${path.relative(sdk, file)}`);
      }
    }
  }
  await walk(sdk, 4, true);
  if (count >= 64 || directories > 96) note('local', 'SDK', 'SDK_LIMIT', 'وصل البحث في مكونات SDK إلى حد الملفات أو المجلدات');
  else if (!count) note('local', 'SDK', 'SDK_NO_FILES', 'لم تُكتشف ملفات شهادات أو قوائم إلغاء في مكونات SDK التي أمكن قراءتها');
}
