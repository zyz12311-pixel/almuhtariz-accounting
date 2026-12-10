import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function probeDiagnosticLaunch({ base, playwright, browserPath, available, legacy = false, checkReportCount,
  reportCount = 0, readinessUnavailable = false }) {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--disable-background-networking'] });
  try {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const requests = [];
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== base || url.pathname.includes('diagnostics')) requests.push(url.pathname);
      return url.origin === base ? route.continue() : route.abort();
    });
    await context.addInitScript(() => { sessionStorage.tab = 'certificate-diagnostics'; });
    const page = await context.newPage();
    await page.goto(base);
    await page.locator('[data-portal="owner"]').click();
    await page.locator('#u').fill('owner');
    await page.locator('#p').fill('isolated-password123');
    await page.locator('#go').click();
    await page.locator('nav a[href="#settings"]').click();
    await page.getByRole('heading', { name: 'الإعدادات', exact: true }).waitFor();
    const button = page.getByRole('button', { name: 'استخراج معلومات الشهادة وملفات التحقق' });
    if (legacy) {
      await button.waitFor();
      await page.reload();
      await button.waitFor();
      assert.ok(requests.includes('/certificate-diagnostics.js'));
      assert.ok(requests.every(url => url === '/certificate-diagnostics.js'), JSON.stringify(requests));
      await checkReportCount(0);
      console.log('PASS: prior installed UI automatically restores the saved diagnostics tab and loads its module; no run or report reproduced.');
      return;
    }
    assert.equal(await button.count(), 0);
    await page.locator('nav a[href="#compliance"]').click();
    const readiness = page.locator(readinessUnavailable ? '.flow-progress [role="alert"]' : '.flow-progress [data-step="10"]');
    await readiness.waitFor();
    await page.reload();
    await readiness.waitFor();
    assert.equal(await button.count(), Number(available));
    if (available) {
      assert.ok(await page.locator('.flow-progress + .certificate-diagnostics #certificate-diagnostics-run').isVisible());
      await button.evaluate(node => node.click());
    }
    assert.deepEqual(requests, []);
    await checkReportCount(reportCount);
    if (available) {
      await button.click();
      await page.getByText(readinessUnavailable ? 'تعذر استخراج شهادة الإنتاج' : 'تعذر الحصول على ملفات تحقق مطابقة', { exact: true }).waitFor();
      assert.deepEqual(requests, ['/certificate-diagnostics.js', '/api/local-diagnostics/zatca']);
      await checkReportCount(reportCount + 1);
      requests.length = 0;
      await page.reload();
      await button.waitFor();
      assert.deepEqual(requests, []);
      await checkReportCount(reportCount + 1);
    }
  } finally { await browser.close(); }
}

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
    await page.goto(base + '/#compliance');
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
