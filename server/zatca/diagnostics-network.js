import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const restricted = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) restricted.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  restricted.addSubnet(address, prefix, 'ipv6');
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
const ports = { 'https:': '443', 'http:': '80', 'ldap:': '389' };
const timeout = 9000;

export class DiagnosticFailure extends Error {
  constructor(code, detail) {
    super(detail);
    this.code = code;
  }
}

export function publicDiagnosticAddress(address) {
  const family = isIP(address);
  return family === 4 ? !restricted.check(address, 'ipv4') :
    family === 6 && globalIPv6.check(address, 'ipv6') && !restricted.check(address, 'ipv6');
}

export function networkFailure(error) {
  if (error instanceof DiagnosticFailure) return error;
  const code = String(error.code || '').toUpperCase();
  const descriptions = {
    ENOTFOUND: 'لم يجد DNS عنوانًا للمضيف', EAI_AGAIN: 'تعذّر حل اسم المضيف مؤقتًا',
    ETIMEDOUT: 'انتهت مهلة الاتصال', ECONNREFUSED: 'رفض المضيف الاتصال',
    ENETUNREACH: 'لا يوجد مسار إلى الشبكة', EHOSTUNREACH: 'تعذّر الوصول إلى المضيف',
    ECONNRESET: 'أغلق الطرف الآخر الاتصال', ENETDOWN: 'الشبكة غير متاحة',
  };
  if (/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/.test(code)) {
    return new DiagnosticFailure('TLS', `تعذّر التحقق من اتصال TLS (${code})`);
  }
  return new DiagnosticFailure(code && /^[A-Z_\d]{1,60}$/.test(code) ? code : 'NETWORK_ERROR', descriptions[code] || 'تعذر إكمال الاتصال أو قراءة الاستجابة');
}

async function addressFor(url, resolve) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)\.?$/i.test(host)) {
    throw new DiagnosticFailure('BLOCKED_HOST', 'حُجب اسم المضيف المحلي أو المحجوز');
  }
  const records = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host, { all: true });
  if (!records.length) throw new DiagnosticFailure('DNS_EMPTY', 'لم يُرجع DNS عناوين للمضيف');
  if (records.some(({ address }) => !publicDiagnosticAddress(address))) {
    throw new DiagnosticFailure('BLOCKED_ADDRESS', 'حُجب الرابط لأنه يشير إلى عنوان خاص أو محجوز');
  }
  return records;
}

function requestHttp(url, records, limit, probe, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, {
      method: probe ? 'HEAD' : 'GET', agent: false, signal,
      lookup: (_host, options, callback) => options.all ? callback(null, records) : callback(null, records[0].address, records[0].family),
    }, response => {
      const status = response.statusCode;
      if (probe || status < 200 || status >= 300) {
        response.destroy();
        if (probe) return resolve({ status });
        const redirect = status >= 300 && status < 400;
        const code = redirect ? 'REDIRECT' : status === 404 || status === 410 || status === 429 || status >= 500
          ? 'HTTP_UNAVAILABLE' : 'HTTP_STATUS';
        return reject(new DiagnosticFailure(code, redirect ? `لم يُتبع تحويل HTTP (${status})` : `أعاد المضيف HTTP ${status}`));
      }
      let length = 0;
      const chunks = [];
      const tooLarge = () => request.destroy(new DiagnosticFailure('SIZE_LIMIT', 'الاستجابة تتجاوز حد الحجم'));
      if (Number(response.headers['content-length']) > limit) return tooLarge();
      response.on('data', chunk => {
        length += chunk.length;
        if (length > limit) return tooLarge();
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => length ? resolve({ items: [Buffer.concat(chunks, length)] }) : reject(new DiagnosticFailure('EMPTY', 'استجابة المضيف فارغة')));
    });
    request.on('error', reject);
    request.end();
  });
}

function requestLdap(url, records, limit, kind, signal) {
  const [attributes = '', scope = '', filter = '', extensions = '', ...extra] = url.search.slice(1).split('?');
  const allowed = kind === 'issuer' ? ['cACertificate;binary', 'cACertificate'] : ['certificateRevocationList;binary', 'certificateRevocationList'];
  let query;
  try {
    const dn = decodeURIComponent(url.pathname.slice(1));
    const requested = decodeURIComponent(attributes).split(',').filter(Boolean);
    const searchFilter = decodeURIComponent(filter) || '(objectClass=*)';
    if (!dn || dn.length > 2048 || /[\x00-\x1f]/.test(dn + searchFilter) || searchFilter.length > 512 || extensions || extra.length ||
        !['', 'base', 'one', 'sub'].includes(scope) || requested.some(attr => !allowed.some(value => value.toLowerCase() === attr.toLowerCase()))) throw new Error();
    query = { host: records[0].address, dn, scope: scope || 'base', filter: searchFilter, attributes: requested.length ? requested : allowed, limit };
  } catch {
    throw new DiagnosticFailure('LDAP_URL', 'رابط LDAP يحوي نطاقًا أو خصائص غير مدعومة');
  }
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new DiagnosticFailure('LDAP_WINDOWS', 'قارئ LDAP متاح على Windows فقط'));
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = fileURLToPath(new URL('./diagnostics-ldap.ps1', import.meta.url));
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      maxBuffer: Math.ceil(limit * 4 / 3) + 256, windowsHide: true, signal,
    }, (error, stdout) => {
      const result = stdout.trim().split(/\r?\n/);
      if (result[0] === 'OK' && !error) return resolve({ items: result.slice(1).map(value => Buffer.from(value, 'base64')) });
      const status = /^ERROR:(\d{1,3}|SIZE|EMPTY|CLIENT)$/.exec(result[0]);
      const details = { 32: 'مدخل الدليل غير موجود', 49: 'رفض الخادم المصادقة المجهولة', 50: 'رفض الخادم قراءة الخصائص', 81: 'تعذر الاتصال بخادم LDAP', 85: 'انتهت مهلة LDAP', SIZE: 'تجاوزت نتائج LDAP حد الحجم', EMPTY: 'لم يُرجع LDAP الملفات المطلوبة', CLIENT: 'تعذّر تشغيل قارئ LDAP' };
      if (status) return reject(new DiagnosticFailure(`LDAP_${status[1]}`, details[status[1]] || `رفض LDAP الطلب (${status[1]})`));
      reject(error || new DiagnosticFailure('LDAP_RESPONSE', 'تعذر قراءة استجابة LDAP'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(JSON.stringify(query), 'utf8').toString('base64'));
  });
}

export async function requestDiagnosticLink(uri, { kind, limit, resolve = lookup, parentSignal } = {}) {
  let timer;
  try {
    const url = new URL(uri);
    if (!Object.hasOwn(ports, url.protocol) || url.username || url.password || url.hash ||
        (kind === 'ocsp' && url.protocol === 'ldap:')) {
      throw new DiagnosticFailure('BLOCKED_URL', 'حُجب الرابط بسبب البروتوكول أو بيانات الدخول أو الجزء المرجعي');
    }
    if (url.port && url.port !== ports[url.protocol]) {
      throw new DiagnosticFailure('BLOCKED_PORT', 'منفذ مصدر التحقق غير متاح عبر فاحص الروابط المباشر');
    }
    if (url.protocol === 'ldap:' && !url.hostname) {
      throw new DiagnosticFailure('LDAP_NO_HOST', 'الرابط لا يحدد خادم LDAP. يمكن لمحرك شهادات Windows محاولة التحقق باستخدام إعدادات الجهاز');
    }
    const deadline = AbortSignal.timeout(timeout);
    const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
    const records = await Promise.race([addressFor(url, resolve), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DiagnosticFailure('DNS_TIMEOUT', 'انتهت المهلة أثناء حل اسم المضيف')), timeout);
    })]);
    return await (url.protocol === 'ldap:' ? requestLdap(url, records, limit, kind, signal) : requestHttp(url, records, limit, kind === 'ocsp', signal));
  } catch (error) {
    if (error.name === 'AbortError') throw new DiagnosticFailure('TIMEOUT', 'انتهت مهلة محاولة الاتصال');
    if (error instanceof TypeError && error.code === 'ERR_INVALID_URL') throw new DiagnosticFailure('BAD_URL', 'بنية رابط التوزيع غير صالحة');
    throw networkFailure(error);
  } finally {
    clearTimeout(timer);
  }
}
