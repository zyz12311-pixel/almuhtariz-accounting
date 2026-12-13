import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { decodeZatcaCertificate } from './node-crypto.js';
import { DiagnosticFailure, networkFailure, requestDiagnosticLink } from './diagnostics-network.js';
import { assertCrlEncoding, certificateDetails, checkDiagnosticCrl, checkIssuerChain, issuerCandidates, issuerTrust, maxCertificate, maxCrl,
  normalizedFingerprint, productionCertificate, windowsAnchors } from './diagnostics-certificate.js';
import { assertLocalPath, localSources, readBounded } from './diagnostics-local.js';
import { verifyWindowsCertificate, windowsEvidenceFailure } from './windows-certificate.js';

const scanId = /^scan-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const exec = promisify(execFile);
const labels = { issuer: 'شهادة المُصدر', crl: 'قائمة الإلغاء', ocsp: 'OCSP', local: 'بحث محلي', other: 'AIA', certificate: 'شهادة الإنتاج' };
const crlReasons = {
  CRL_FORMAT: 'الملف لا يحتوي على قائمة إلغاء واحدة بصيغة DER أو PEM', CRL_ISSUER: 'اسم المُصدر في القائمة لا يطابق شهادة المُصدر المتحققة',
  CRL_KEY_USAGE: 'شهادة المُصدر لا تجيز توقيع قوائم الإلغاء', CRL_SCOPE: 'القائمة جزئية أو مقيّدة النطاق أو تستخدم امتدادًا حرجًا غير مدعوم',
  CRL_ALGORITHM: 'خوارزمية توقيع القائمة غير مدعومة', CRL_SIGNATURE: 'توقيع القائمة غير مطابق لمفتاح المُصدر',
  CRL_MISSING_VALIDITY: 'تواريخ سريان القائمة غائبة أو متعارضة', CRL_FUTURE: 'سريان القائمة يبدأ في المستقبل',
  CRL_EXPIRED: 'انتهت صلاحية القائمة أو تجاوز عمرها سبعة أيام', CRL_CURRENT: 'قائمة سارية وتوقيعها مطابق ورقم الشهادة غير مدرج فيها',
  CRL_REVOKED: 'قائمة سارية وتوقيعها مطابق ورقم الشهادة مدرج فيها', CRL_VERIFIER: 'تعذر تشغيل مدقق قوائم الإلغاء المحلي (Java)',
};
const titles = { full: 'تم التحقق من الملفين', partial: 'تم حفظ نتائج صحيحة جزئيًا', unavailable: 'تعذر الحصول على ملفات تحقق مطابقة', missing: 'تعذر استخراج شهادة الإنتاج' };
const alternatives = [
  'أعد محاولة الاتصال من جهاز المنشأة، أو اختر النسخ الأصلية يدويًا.',
  'عند تعذر إثبات الثقة بالمُصدر، اطلب بصمة SHA-256 من مصدر رسمي مستقل واستخدمها للتحقق.',
  'إذا تعذر الحصول على CRL موقّعة وسارية، اطلب من الهيئة رابط النشر أو عنوان OCSP رسميًا لهذه الشهادة.',
  'تعذر العثور على الملفات لا يثبت إلغاء الشهادة. نتيجة التشخيص لا تغيّر حالة الربط أو الإصدار.',
];

function diagnosticRoot(env) {
  if (!env.LOCALAPPDATA || !path.isAbsolute(env.LOCALAPPDATA)) throw new DiagnosticFailure('OUTPUT_PATH', 'تعذّر تحديد مجلد النتائج المحلي لـ Windows');
  return path.join(env.LOCALAPPDATA, 'Almuhtariz-Diagnostics', 'zatca-production');
}

async function resultDirectory(root, id) {
  if (typeof id !== 'string' || !scanId.test(id)) throw new DiagnosticFailure('REPORT_ID', 'معرّف مجلد التشخيص غير صالح');
  const directory = path.join(root, id);
  const stat = await fs.lstat(directory).catch(() => null);
  const realRoot = await fs.realpath(root).catch(() => null);
  const real = stat?.isDirectory() && !stat.isSymbolicLink() && await fs.realpath(directory).catch(() => null);
  if (!real || realRoot !== path.dirname(real)) throw new DiagnosticFailure('REPORT_MISSING', 'مجلد التشخيص غير متاح');
  return real;
}

export async function openDiagnosticFolder(id, env = process.env) {
  const root = diagnosticRoot(env);
  await assertLocalPath(root, env);
  const directory = await resultDirectory(root, id);
  if (env.ALMUHTARIZ_DESKTOP_IPC === '1' && process.connected) {
    await openInDesktop(id);
    return;
  }
  const powershell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    "Invoke-Item -LiteralPath $env:ALMUHTARIZ_DIAGNOSTIC_DIRECTORY -ErrorAction Stop"], {
    env: { ...env, ALMUHTARIZ_DIAGNOSTIC_DIRECTORY: directory }, timeout: 8000, windowsHide: true,
  });
}

function openInDesktop(id) {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const fail = () => finish(new DiagnosticFailure('OPEN_FOLDER', 'تعذر فتح مجلد النتائج في مستكشف Windows'));
    const finish = error => {
      clearTimeout(timer);
      process.off('message', onReply);
      process.off('disconnect', fail);
      if (error) reject(error);
      else resolve();
    };
    const onReply = reply => {
      if (reply?.type === 'diagnostic-folder-result' && reply.requestId === requestId) {
        if (reply.opened === true) finish();
        else fail();
      }
    };
    const timer = setTimeout(fail, 8000);
    process.on('message', onReply);
    process.once('disconnect', fail);
    process.send({ type: 'open-diagnostic-folder', requestId, id }, error => { if (error) fail(); });
  });
}

function manualBytes(value, limit) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(limit / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new DiagnosticFailure('UPLOAD_ENCODING', 'ترميز الملف المختار غير صالح أو يتجاوز حد الحجم');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > limit || bytes.toString('base64') !== value) throw new DiagnosticFailure('UPLOAD_ENCODING', 'ترميز الملف المختار غير صالح أو يتجاوز حد الحجم');
  return bytes;
}

function displayUri(value) {
  if (!value) return 'عنوان غير مدعوم في امتداد الشهادة';
  try {
    const url = new URL(value);
    if (url.username || url.password) return `${url.protocol}//${url.host}/[محجوب]`;
  } catch { /* The failed link is still useful in the report. */ }
  return value;
}

const fileError = error => error instanceof DiagnosticFailure ? [error.code, error.message] : error.code === 'ENOENT' ?
  ['FILE_MISSING', 'الملف غير موجود'] : ['FILE_READ', 'تعذرت قراءة الملف من موقعه'];

function summary(report) {
  const cert = report.certificate;
  const links = cert ? [...cert.aia.map(item => `${labels[item.type]}  ${item.uri}`), ...cert.cdp.map(link => `CDP  ${link}`)] : [];
  const letter = ['السادة هيئة الزكاة والضريبة والجمارك،', 'نعمل على التحقق من حالة شهادة Production CSID لوحدة الإصدار. نرجو تزويدنا بشهادة المُصدر الأصلية وبصمتها الرسمية، وقائمة CRL الموقعة والسارية أو عنوان OCSP الرسمي للشهادة.',
    ...(cert ? [`الجهة المصدرة  ${cert.issuer}`, `معرّف AKI  ${cert.aki || 'غير مدرج'}`, `بصمة SHA-256 للشهادة  ${cert.fingerprint}`, `الرقم التسلسلي  ${cert.serial}`, 'روابط التوزيع في الشهادة', ...links] : ['تعذر استخراج شهادة الإنتاج من المخزن المحلي.']),
    `الملفات التي أمكن التحقق منها  ${report.files.filter(name => name !== 'production_csid.pem').join('، ') || 'لا توجد'}`,
    `الملفات المطلوبة  ${['issuer.pem', 'current.crl'].filter(name => !report.files.includes(name)).join('، ') || 'تأكيد مصدر الملفات المنشورة'}`, 'وتفضلوا بقبول التحية.'];
  const text = ['المحترز المحاسبي | تشخيص شهادة الإنتاج', report.createdAt, titles[report.status], `حالة الشهادة في هذا الفحص  ${report.certificateState}`,
    ...(cert ? [`الجهة المصدرة  ${cert.issuer}`, `معرّف AKI  ${cert.aki || 'غير مدرج'}`, `بصمة SHA-256  ${cert.fingerprint}`, `الرقم التسلسلي  ${cert.serial}`, `الصلاحية  ${cert.validFrom} إلى ${cert.validTo}`, ...links] : []),
    ...(report.trust ? [`مرجع الثقة للمُصدر  ${report.trust}`] : []), ...(report.previous ? [`مرجع المحاولة السابقة  ${report.previous}`] : []),
    `الملفات المتحققة  ${report.files.join('، ') || 'لا توجد'}`, '', 'المحاولات والنتائج',
    ...report.attempts.map(item => `${labels[item.kind]} | ${item.source} | ${item.code} | ${item.detail}`), '', 'الخيارات عند التعذر', ...alternatives];
  return { text: '\uFEFF' + text.join('\r\n') + '\r\n', letter: '\uFEFF' + letter.join('\r\n') + '\r\n' };
}

export function createZatcaDiagnostics({ store, env = process.env, requestLink = requestDiagnosticLink,
  anchors = windowsAnchors, verifyCrl = checkDiagnosticCrl, verifyChain = checkIssuerChain,
  verifyWindows = verifyWindowsCertificate, now = () => new Date() } = {}) {
  let active = false;
  return async function run(body = {}) {
    if (active) throw new DiagnosticFailure('BUSY', 'يوجد فحص تشخيص قيد التنفيذ. أعد المحاولة بعد انتهائه');
    if (!body || Array.isArray(body) || typeof body !== 'object' || (body.network !== undefined && typeof body.network !== 'boolean')) throw new DiagnosticFailure('INPUT', 'خيارات التشخيص غير صالحة');
    const suppliedPin = normalizedFingerprint(body.issuerPin);
    const configuredPin = normalizedFingerprint(env.ZATCA_DIAGNOSTICS_ISSUER_SHA256);
    if ([suppliedPin, configuredPin].some(pin => pin && !/^[a-f0-9]{64}$/.test(pin))) throw new DiagnosticFailure('PIN_FORMAT', 'بصمة المُصدر المستقلة يجب أن تتكون من 64 رمزًا سداسيًا');
    if (suppliedPin && configuredPin && suppliedPin !== configuredPin) throw new DiagnosticFailure('PIN_CONFLICT', 'البصمة المدخلة تخالف البصمة المعتمدة لهذا التثبيت');
    const pin = configuredPin || suppliedPin;
    const manual = { issuer: manualBytes(body.issuer, maxCertificate), crl: manualBytes(body.crl, maxCrl) };
    const root = diagnosticRoot(env);
    active = true;
    try {
      await assertLocalPath(root, env);
      const createdAt = now().toISOString();
      const id = `scan-${randomUUID()}`;
      const directory = path.join(root, id);
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(directory);
      const report = { id, createdAt, status: 'missing', certificate: null, certificateState: 'غير معروفة', files: [], attempts: [], alternatives };
      const note = (kind, source, code, detail, dates = {}) => report.attempts.push({ kind, source, code, detail, ...dates });
      const save = async (name, bytes) => { await fs.writeFile(path.join(directory, name), bytes, { flag: 'wx' }); report.files.push(name); };
      try {
        let stored;
        try { stored = await store?.load(); } catch (error) {
          throw new DiagnosticFailure(error.code === 'ENOENT' ? 'NO_STORE' : 'DPAPI_READ', error.code === 'ENOENT' ? 'لم يُعثر على مخزن اعتماد الإنتاج الحالي' : 'تعذّر قراءة مخزن اعتماد Windows؛ تحقق من حساب التشغيل وسلامة الملف');
        }
        const { leaf, locallyRevoked } = productionCertificate(stored, decodeZatcaCertificate);
        stored = undefined;
        let details;
        try { details = certificateDetails(leaf); } catch { throw new DiagnosticFailure('CERT_EXTENSIONS', 'تعذّر تحليل امتدادات شهادة الإنتاج'); }
        report.status = 'unavailable';
        report.certificate = { ...details, aia: details.aia.map(item => ({ ...item, uri: displayUri(item.uri) })), cdp: details.cdp.map(displayUri) };
        const current = new Date(createdAt);
        const leafState = locallyRevoked ? 'موقوفة محليًا' : leaf.validToDate <= current ? 'منتهية الصلاحية' : leaf.validFromDate > current ? 'لم تبدأ صلاحيتها' : null;
        if (leafState) report.certificateState = leafState;
        await save('production_csid.pem', leaf.toString());
        await collect({ directory, root, env, body, manual, leaf, details, current, leafState, pin, anchors, verifyCrl, verifyChain, requestLink, report, note, save });
        if (body.network && !pin && !leafState && report.status !== 'full') {
          const source = 'محرك شهادات Windows';
          const result = await verifyWindows(leaf);
          if (result.state === 'valid' || result.state === 'revoked') {
            const revoked = result.state === 'revoked';
            report.certificateState = revoked ? 'ملغاة وفق تحقق Windows' : 'سارية وفق تحقق Windows وقت الفحص';
            note('certificate', source, revoked ? 'WINDOWS_CHAIN_REVOKED' : 'WINDOWS_CHAIN_VALID', report.certificateState);
          } else {
            const failure = windowsEvidenceFailure(result);
            report.certificateState = {
              'incomplete-chain':'سلسلة الثقة غير مكتملة',
              'verification-unavailable':'تعذر الوصول إلى دليل الإلغاء',
              'invalid-evidence':'لم يجتز دليل Windows التحقق',
            }[failure.state];
            const detail = result.flags ? ` (${result.flags})` : '';
            note('certificate', source, result.code, `تعذر إثبات حالة الشهادة بمحرك Windows${detail}`);
          }
        }
      } catch (error) {
        if (!(error instanceof DiagnosticFailure)) throw error;
        note('certificate', 'مخزن اعتماد الإنتاج', error.code, error.message);
      }
      const { text, letter } = summary(report);
      await fs.writeFile(path.join(directory, 'report-ar.txt'), text, { flag: 'wx' });
      await fs.writeFile(path.join(directory, 'letter-to-zatca-ar.txt'), letter, { flag: 'wx' });
      await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
      return report;
    } finally {
      active = false;
    }
  };
}

async function collect({ directory, root, env, body, manual, leaf, details, current, leafState, pin, anchors, verifyCrl, verifyChain, requestLink, report, note, save }) {
  const issuers = new Map(), intermediate = new Map(), crls = new Map();
  let total = 0;
  let roots = [];
  if (!pin) {
    try { roots = anchors(); } catch { note('issuer', 'مخزن الثقة Windows', 'TRUST_READ', 'تعذر قراءة مراجع الثقة المحلية'); }
  }
  function add(kind, source, bytes) {
    const limit = kind === 'issuer' ? maxCertificate : maxCrl;
    if (!bytes.length || bytes.length > limit) return note(kind, source, 'SIZE_LIMIT', 'حجم الملف خارج الحدود المعتمدة');
    try {
      if (kind === 'issuer') {
        for (const ca of issuerCandidates(bytes)) {
          try {
            const trust = issuerTrust(leaf, details, ca, { pin, anchors: roots, now: current });
            if (issuers.has(ca.fingerprint256)) { note(kind, source, 'ISSUER_DUPLICATE', 'الشهادة مطابقة لمُصدر سُجل في هذه المحاولة'); continue; }
            if (issuers.size >= 8) { note(kind, source, 'CANDIDATE_LIMIT', 'وصل الفحص إلى حد شهادات المُصدر المرشحة'); continue; }
            issuers.set(ca.fingerprint256, { ca, source, trust });
            note(kind, source, trust ? 'ISSUER_VERIFIED' : 'ISSUER_MATCH', trust || 'توقيع شهادة الإنتاج مطابق. بانتظار التحقق من سلسلة الثقة');
          } catch (error) {
            if (ca.ca && interimCapacity(ca)) intermediate.set(ca.fingerprint256, ca);
            note(kind, source, error.code || 'ISSUER_FORMAT', error instanceof DiagnosticFailure ? error.message : 'تعذّر تحليل شهادة المُصدر');
          }
        }
        return;
      }
      assertCrlEncoding(bytes);
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (crls.has(hash)) return note(kind, source, 'CRL_DUPLICATE', 'الملف مطابق لمرشح قائمة سُجل في هذه المحاولة');
      if (crls.size >= 32 || total + bytes.length > 64 * 1024 * 1024) return note(kind, source, 'CANDIDATE_LIMIT', 'وصل الفحص إلى حد الملفات المرشحة');
      total += bytes.length;
      crls.set(hash, { bytes, source });
      return note(kind, source, 'CRL_CANDIDATE', 'تمت قراءة القائمة للتحقق من توقيعها وصلاحيتها');
    } catch (error) {
      return note(kind, source, error.code || (kind === 'issuer' ? 'ISSUER_FORMAT' : 'CRL_FORMAT'), error instanceof DiagnosticFailure ? error.message : kind === 'issuer' ? 'تعذّر تحليل شهادة مُصدر عامة واحدة' : crlReasons.CRL_FORMAT);
    }
  }
  const interimCapacity = cert => intermediate.size < 48 && cert.raw.length <= 32768;

  let previous;
  if (body.previous) {
    try {
      const prior = await resultDirectory(root, body.previous);
      const old = JSON.parse((await readBounded(path.join(prior, 'report.json'), 16 * 1024 * 1024)).toString('utf8'));
      if (old.certificate?.fingerprint !== details.fingerprint) throw new Error();
      previous = prior;
      report.previous = body.previous;
    } catch { note('local', 'المحاولة السابقة', 'PREVIOUS_UNAVAILABLE', 'لم تتوفر نتائج سابقة مطابقة لبصمة الشهادة الحالية'); }
  }
  for (const kind of ['issuer', 'crl']) if (manual[kind]) add(kind, 'ملف مختار يدويًا', manual[kind]);
  await localSources(async (kind, source, file) => {
    try { add(kind, source, await readBounded(file, kind === 'issuer' ? maxCertificate : maxCrl)); }
    catch (error) { note(kind, source, ...fileError(error)); }
  }, note, env, previous);

  const links = [...details.aia.map(({ type, uri }) => [type, uri]), ...details.cdp.map(link => ['crl', link])];
  const unique = new Map(links.map(([kind, link]) => [`${kind}|${link}`, [kind, link]]));
  const deadline = AbortSignal.timeout(55_000);
  const queue = [...unique.values()].entries();
  async function worker() {
    for (const [index, [kind, link]] of queue) {
      const source = displayUri(link);
      if (!link || kind === 'other') { note(kind, source, 'LOCATION_TYPE', 'نوع العنوان أو طريقة الوصول غير مدعومة'); continue; }
      if (!body.network) { note(kind, source, 'NO_CONSENT', 'لم يُطلب الاتصال بهذه الوجهة'); continue; }
      if (index >= 96 || deadline.aborted) { note(kind, source, 'NETWORK_LIMIT', 'وصلت المحاولة إلى حد الوقت أو عدد الاتصالات'); continue; }
      try {
        const result = await requestLink(link, { kind, limit: kind === 'issuer' ? maxCertificate : maxCrl, parentSignal: deadline });
        if (kind === 'ocsp') note(kind, source, 'OCSP_REACHABLE', `وصل طلب اختبار الاتصال وأعاد الخادم HTTP ${result.status}؛ لم يُطلب استعلام عن حالة الشهادة`);
        else for (const bytes of result.items) add(kind, source, bytes);
      } catch (error) {
        const failure = networkFailure(error);
        note(kind, source, failure.code, failure.message);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(unique.size, 4) }, worker));
  if (!unique.size) note('local', 'امتدادات الشهادة', 'NO_LINKS', 'لا توجد عناوين توزيع AIA أو CDP في الشهادة');

  if (!issuers.size) {
    for (const { source } of crls.values()) note('crl', source, 'NO_TRUSTED_ISSUER', 'تعذر إثبات توقيع القائمة لأن شهادة المُصدر الموثوقة غير متاحة');
    return;
  }
  const work = await fs.mkdtemp(path.join(directory, 'verify-'));
  try {
    let winner, fallback;
    const issuerFile = path.join(work, 'issuer.pem'), crlFile = path.join(work, 'current.crl');
    const rootsFile = path.join(work, 'windows-roots.pem'), chainFile = path.join(work, 'chain.pem');
    if (roots.length && !pin) {
      await fs.writeFile(rootsFile, roots.map(cert => cert.toString()).join(''));
      await fs.writeFile(chainFile, [...Array.from(issuers.values(), item => item.ca), ...intermediate.values()].map(cert => cert.toString()).join(''));
    }
    const deadline = Date.now() + 60_000;
    for (const issuer of issuers.values()) {
      await fs.writeFile(issuerFile, issuer.ca.toString());
      if (!issuer.trust) {
        const result = roots.length && Date.now() < deadline ? await verifyChain(issuerFile, rootsFile, chainFile) : { state: 'unavailable' };
        if (result.state !== 'trusted') {
          note('issuer', issuer.source, result.state === 'unavailable' ? 'ISSUER_TRUST_UNAVAILABLE' : 'ISSUER_UNTRUSTED', 'توقيع الشهادة مطابق، لكن لم يثبت مسار ثقة للمُصدر. استخدم بصمة رسمية من مصدر مستقل');
          continue;
        }
        issuer.trust = 'سلسلة شهادات متحققة إلى جذر موثوق في Windows';
        issuer.chain = result.chain;
        note('issuer', issuer.source, 'ISSUER_VERIFIED', issuer.trust);
      }
      fallback ??= issuer;
      for (const candidate of crls.values()) {
        if (Date.now() >= deadline) { note('crl', candidate.source, 'VERIFY_LIMIT', 'وصل تحقق قوائم الإلغاء إلى حد الوقت'); continue; }
        await fs.writeFile(crlFile, candidate.bytes);
        const { code, thisUpdate, nextUpdate } = await verifyCrl(issuerFile, crlFile, leaf);
        const dates = [thisUpdate, nextUpdate].filter(Boolean).join(' إلى ');
        note('crl', candidate.source, code, `${crlReasons[code] || 'تعذر التحقق من القائمة'}${dates ? ` (${dates})` : ''}`, { thisUpdate, nextUpdate });
        if (code === 'CRL_REVOKED' || (code === 'CRL_CURRENT' && winner?.code !== 'CRL_REVOKED' && (!winner || thisUpdate > winner.thisUpdate))) {
          winner = { issuer, candidate, code, thisUpdate };
        }
      }
    }
    const selected = winner?.issuer || fallback;
    if (!selected) {
      for (const { source } of crls.values()) note('crl', source, 'NO_TRUSTED_ISSUER', 'تعذر إثبات توقيع القائمة لأن شهادة المُصدر الموثوقة غير متاحة');
      return;
    }
    await save('issuer.pem', selected.ca.toString());
    if (selected.chain && Buffer.byteLength(selected.chain) <= maxCertificate) await save('issuer-chain.pem', selected.chain);
    report.trust = selected.trust;
    report.status = 'partial';
    if (winner) {
      await save('current.crl', winner.candidate.bytes);
      report.status = 'full';
      report.certificateState = winner.code === 'CRL_REVOKED' ? 'ملغاة وفق القائمة الموقّعة' : leafState || 'سارية وفق القائمة المتحققة ووقت الفحص';
    }
  } finally {
    for (const file of ['issuer.pem', 'current.crl', 'windows-roots.pem', 'chain.pem']) await fs.unlink(path.join(work, file)).catch(() => {});
    await fs.rmdir(work).catch(() => {});
  }
}
