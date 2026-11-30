import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const dir = new URL('../web/', import.meta.url);
const files = fs.readdirSync(dir).filter(n => /\.(js|html|css)$/.test(n));
const mojibake = /ظ…|ط§|ط¨|ط¯|ط±|ط©/;
const suspicious = [
  /\u00E2[\u20AC\u2020\u201A\u201E\u2026\u2122\u0153]/, // â€ â† âœ etc (UTF-8 punctuation/symbols decoded as Latin-1)
  /\u00EF\u00BC/, // ï¼ (fullwidth forms)
  /\u0622[\u00A9\u00B7]/, // آ© آ·
  /\u00C3[\u00A8\u00A9\u00AA\u00AF\u00B8\u00B9\u00BC]/, // common Ãx mojibake
];
const offenders = [];
for (const f of files) {
  const s = fs.readFileSync(new URL(f, dir), 'utf8');
  if (s.includes('\uFFFD')) offenders.push(`${f}: U+FFFD replacement`);
  else if (mojibake.test(s)) offenders.push(`${f}: Arabic mojibake markers`);
  else {
    for (const re of suspicious) {
      const m = s.match(re);
      if (m) { offenders.push(`${f}: suspicious mojibake sequence ${JSON.stringify(m[0])}`); break; }
    }
  }
}
assert.deepEqual(offenders, [], `encoding corruption in web assets:\n${offenders.join('\n')}`);
// sanity: key UI strings must be proper Arabic
const app = fs.readFileSync(new URL('app.js', dir), 'utf8');
for (const word of ['الفواتير', 'الرئيسية', 'المحاسب', 'تسجيل الدخول', 'كلمة المرور']) assert.ok(app.includes(word), `missing proper Arabic: ${word}`);
console.log('PASS: web assets are valid UTF-8 Arabic with no mojibake');