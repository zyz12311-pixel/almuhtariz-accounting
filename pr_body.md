## ملخص التغييرات

ينفذ هذا الـ PR المتطلبات الأربعة لامتثال ZATCA المرحلة الثانية:

### 1. إلغاء الشهادة (26 اختبار)
- `POST /api/compliance/certificate/revoke` مع نوعين:
  - `local_revoked`: إلغاء محلي فوري
  - `officially_revoked`: يتطلب تأكيد موثوق من الهيئة (≥10 حروف)
- منع إصدار فواتير/CSIDs/CSRs/تجديد عند الإلغاء
- تسجيل تدقيق، استمرار بعد إعادة تشغيل التطبيق

### 2. تجديد CSID وإعادة تهيئة الوحدة (22 اختبار)
- مسار التجديد: `csid/renew` → `csr/generate-renewal` → `certificate/renew`
- تحقق الشهادة الجديدة ضد المفتاح الخاص قبل التثبيت
- `POST /api/compliance/issuer/reinitialize`: تمسح جميع بيانات الامتثال

### 3. استرداد الاعتماد المشفرة (15 اختبار)
- محاكاة إعادة تشغيل التطبيق مع نفس DPAPI
- تحقق سلامة المفتاح/الشهادة وتطابق المفتاح العام

### 4. انقطاع الشبكة وضمان عدم التكرار (15 اختبار)
- محاكاة `NETWORK_ERROR` مع `request_id` idempotency
- طابور `regulatory_queue` مع `next_attempt_at` و exponential backoff
- لا فواتير مكررة

### الاختبارات
- **44 مجموعة اختبارات أصلية** ✅
- **78 اختبار جديد** في 4 ملفات ✅
- **إجمالي 122+ اختبار** تمر بنجاح

### الملفات الجديدة
- `tests/zatca-revocation.js`
- `tests/zatca-renewal.js`
- `tests/zatca-recovery.js`
- `tests/zatca-idempotency.js`