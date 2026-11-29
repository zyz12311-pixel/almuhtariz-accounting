# مطالبات ومتطلبات قبل التوثيق والربط بالهيئة

الحالة: استؤنف تجهيز المحاكاة بتاريخ 26 نوفمبر 2026. مخزن Windows DPAPI موصول بمسارات حفظ/ترحيل بيانات الاعتماد، واختُبر ببيانات وهمية؛ ملف EGS المحلي لا يمثل تسجيل الهيئة. لا يُفعّل الإنتاج ولا يُطلب OTP إنتاجي؛ النسخة الحالية تجريبية وغير صالحة للاستخدام الضريبي.

## بيانات المنشأة

- [x] استلام شهادة التسجيل الضريبي وشهادة السجل التجاري ومراجعة البيانات بصريًا.
- [ ] استكمال العنوان الوطني: الشارع، رقم المبنى، الحي، المدينة، الرمز البريدي والدولة.
- [ ] مراجعة بيانات السجل الحالية واختيار المعرف المناسب؛ الرقم الوطني الموحد ورقم السجل رقمان مختلفان، ولا يُستبدل أحدهما بالآخر تلقائيًا.
- [ ] إدخال البيانات المعتمدة في إعدادات المنشأة، دون تثبيتها في كود البرنامج أو توزيعها مع نسخة العملاء.
- [ ] تحديد بيانات الفروع ووحدات الإصدار وأنواع الفواتير المستخدمة.
- [ ] التحقق من إشعار الهيئة وموعد إلزام المنشأة بالمرحلة الثانية.

## جاهزية البرنامج

- [x] إضافة مخزن Windows DPAPI للمستخدم الحالي وربطه بهوية ملف الوحدة المحلي؛ لا يُستخدم مفتاح حقيقي ولا يوجد CSR.
- [x] اعتماد سياسة الاستعادة: ملف DPAPI مشفر ضمن نسخة Windows محمية لملف الحساب؛ الاستعادة على المضيف والحساب نفسيهما فقط. فقدان الحساب/المضيف يعني إعادة التهيئة بمفتاح جديد.
- [x] تنزيل SDK الرسمي 3.4.8 بعد الموافقة على الشروط.
- [x] نجاح العينات الست محليًا؛ المبسطة موقعة خارج التطبيق بشهادة SDK النموذجية للاختبار فقط.
- [x] مقارنة البصمات الست مع SDK وفحص تسلسل PIH.
- [x] إضافة orchestration مرحلي خلف موفّرات، واختبار مساري التوقيع/التخليص وحفظ المستند النهائي بمحاكاة محلية.
- [ ] تهيئة موفر توقيع آمن ومدقق SDK رسمي وتشغيل الربط في التطبيق؛ لا يُحمّل المسار التجريبي عند بدء الخادم.
- [ ] التحقق العملي من استعادة ملف DPAPI ضمن نسخة Windows لحساب خدمة مخصص قبل حفظ أي بيانات حقيقية.
- [ ] إنشاء CSR من مواصفات الهيئة الرسمية، وإدارة صلاحية الشهادة وتجديدها وإلغائها.
- [x] إضافة طابور وحالات قبول/رفض/إعادة محاولة وواجهة دفعات إبلاغ اختيارية؛ اختُبرت بردود مصطنعة فقط.
- [ ] تشغيل عامل الإرسال وفق مواعيد المنشأة، واختبار المهل والانقطاع والرد الملتبس مع منصة الاختبار.
- [ ] اختبار الحالات الضريبية المدعومة، ومنع الحالات التي لم تكتمل.
- [ ] اختبار النسخ والاستعادة وحماية البيانات ومراجعة التشغيل على جهاز الفرع.

## جلسة التهيئة عند استئناف العمل

- [ ] دخول مخول المنشأة إلى منصة فاتورة بحسابه؛ لا تُحفظ كلمة مروره في التطبيق أو ملفات المشروع.
- [ ] توليد OTP عند الجاهزية وإدخاله في شاشة التهيئة؛ لا يوضع في المحادثات أو السجلات أو نسخ التوزيع.
- [ ] الحصول على شهادة التحقق وتنفيذ الاختبارات المطلوبة، ثم تهيئة شهادة الإنتاج للمنشأة.
- [ ] اختبار الاعتماد والإبلاغ فعليًا واستلام ردود الهيئة وحفظها.
- [ ] التحقق من فصل بيئة الاختبار عن الإنتاج وعدم استخدام شهادات SDK النموذجية للإنتاج.
- [ ] مراجعة الجاهزية النهائية قبل فتح الإصدار الإنتاجي.

## نقطة الاستئناف

تبدأ المحاكاة بملف وحدة إصدار محلي مستقل، لا بهوية رسمية لدى الهيئة. الملف يملك UUID داخلياً مرتبطاً بالمنشأة ونطاق الخادم، ولا يستخدم في CSR أو المستندات. DPAPI موصول بمسارات حفظ وترحيل الأسرار، لكن سياسة الاستعادة تعتمد نسخة Windows محمية لملف حساب الخدمة وملف DPAPI على المضيف والحساب نفسيهما؛ لم تُختبر على حساب خدمة بعد. قبل توليد CSR، يلزم التحقق من المواصفات الرسمية ومراجعة بيانات المنشأة مع المالك. لم تُرسل أي بيانات اعتماد أو مستندات إلى الهيئة في 26 نوفمبر 2026؛ تحقق الاتصال اقتصر على طلبات HEAD العامة للبوابتين. نجاح الاختبارات المحلية ليس اعتمادًا من الهيئة. لا تُطلب بيانات أو OTP عبر المحادثة أو تُسجل في السجلات. الإنتاج مؤجل إلى المرحلة العاشرة وموافقة الممثل المخول.

مراجع: https://fatoora.zatca.gov.sa — https://sandbox.zatca.gov.sa/downloadSDK

### Windows release data and official SDK

Existing installations continue to open their original database and DPAPI store
when no release environment is specified. To launch a separate installation
profile, set ALMUHTARIZ_RELEASE_ENV to development, simulation, or production
before launching the desktop app or start.cmd. Close any existing desktop
instance first. Each profile creates its own data, backups and DPAPI store under
ALMUHTARIZ_DATA/environments. The isolated profile starts empty. Existing
invoices, reporting queues and credentials remain accessible through the
original launch configuration. Onboard a new issuing unit inside each new
regulatory profile.

For a private Windows installer build, run installer/stage-official-sdk.ps1 with
-SdkHome pointing to a clean, extracted ZATCA Java SDK 3.4.8 and -Stage pointing
to installer-stage before invoking Inno Setup. Only use the vendor's original
sample certificate directory. The installed runtime detects runtime/zatca-sdk
and uses its bundled Java 11. An operator can also point ZATCA_SDK_HOME at their
own extracted SDK. ZATCA_SDK_COMMAND_CONFIG continues to override auto-detection.
The standard CI artifact excludes the official SDK.

The Windows installer now offers a ZATCA SDK page. Select the original Java SDK
3.4.8 ZIP obtained from ZATCA to install it for the current Windows user. For
silent Setup, use /ZatcaSdkArchive="C:\path\to\official-sdk.zip".
Setup checks the archive SHA-256 and provisions runtime/zatca-sdk atomically.
You can leave the SDK selection blank during upgrades. An existing SDK remains
in place, and Setup continues to use the original database and DPAPI locations.
