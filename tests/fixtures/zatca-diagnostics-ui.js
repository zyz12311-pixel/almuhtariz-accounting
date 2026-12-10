import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function captureDiagnostics({ base, owner, pki, screenshots, playwright, browserPath }) {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--disable-background-networking'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1380, height: 1000 } });
    await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
    await context.addCookies([{ name: 'sid', value: owner.slice(4), url: base }]);
    await context.addInitScript(() => {
      sessionStorage.almuhtarizOpened = '1';
      sessionStorage.localAuthenticated = '1';
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(base + '/#settings');
    await page.getByRole('button', { name: 'تشخيص شهادة الإنتاج', exact: true }).click();
    await page.getByRole('button', { name: 'استخراج معلومات الشهادة وملفات التحقق' }).click();
    await page.getByText('تعذر الحصول على ملفات تحقق مطابقة', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'فتح مجلد النتائج' }).waitFor();
    await page.screenshot({ path: path.join(screenshots, 'diagnostics-missing-files.png'), fullPage: true });
    await page.getByText('اختيار الملفات يدويًا ومرجع الثقة', { exact: true }).click();
    await page.locator('[data-pin]').fill(pki.pin);
    await page.locator('[data-issuer]').setInputFiles({ name: 'issuer.pem', mimeType: 'application/x-pem-file', buffer: Buffer.from(pki.ca.toString()) });
    await page.getByRole('button', { name: 'تحقق من الملفات المختارة' }).click();
    await page.getByText('تم حفظ نتائج صحيحة جزئيًا', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(screenshots, 'diagnostics-partial.png'), fullPage: true });
    await page.locator('[data-crl]').setInputFiles({ name: 'current.crl', mimeType: 'application/pkix-crl', buffer: pki.makeCrl() });
    await page.getByRole('button', { name: 'تحقق من الملفات المختارة' }).click();
    await page.getByText('تم التحقق من الملفين', { exact: true }).waitFor();
    await page.getByText('اختيار الملفات يدويًا ومرجع الثقة', { exact: true }).click();
    await page.screenshot({ path: path.join(screenshots, 'diagnostics-verified.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 890 });
    await page.screenshot({ path: path.join(screenshots, 'diagnostics-mobile.png'), fullPage: true });
    assert.deepEqual(pageErrors, []);
  } finally { await browser.close(); }
}
