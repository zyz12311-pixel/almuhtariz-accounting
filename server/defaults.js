// الإعدادات الافتراضية. كل شيء هنا قابل للتعديل من شاشة الإعدادات.
export const DEFAULTS = {
  company: { name_ar: '', name_en: '', vat_number: '', cr_number: '', address: '', phone: '', email: '', logo: '', activity: '', business_activity: '', street: '', building_number: '', district: '', city: '', postal_code: '', country_code: 'SA', seller_id_scheme: 'CRN', seller_id: '' },
  compliance: { mode:'development' },
  pos_control: {require_shift:false},
  pos_scale: {mode:'off',prefix:'20'},
  ui: { theme: 'auto', accent: '#0f766e', fontScale: 1, density: 'comfortable', sidebar: 'right', radius: 10,
        font: 'system', calendar: 'gregorian', digits: 'latn' },
  invoice: {
    logo: '', logoPosition: 'right', logoSize: 90, logoOffsetX: 0, logoOffsetY: 0, logoHeaderGap: 8,
    headerPosition: 'right', headerAlign: 'right', headerOffsetX: 0, headerOffsetY: 0,
    headerCompanyNameSize: 18, headerCompanyNameWeight: '700', headerDetailsSize: 10, headerLineSpacing: 1.6, headerTitleGap: 10,
    title: 'فاتورة ضريبية', creditTitle: 'إشعار دائن', paper: 'A4', accent: '#0f766e', fontSize: 13, fontWeight: '700',
    showItemNo: true, showUnitPrice: true, showVatCol: true, showCustomerVat: true, showPayment: true,
    qrPosition: 'bottom-left', qrSize: 110, qrOffsetX: 0, qrOffsetY: 0,
    headerText: '', footerText: '', terms: '', showSignature: false, watermark: '', currency: 'ر.س',
    marginTop: 8, marginBottom: 8, marginLeft: 8, marginRight: 8, lineSpacing: 1.6, cellPadding: 6,
    // table columns relative widths (percentages)
    colWidthNo: 5, colWidthDesc: 35, colWidthQty: 12, colWidthUnitPrice: 15, colWidthVat: 10, colWidthTotal: 23,
    // table styling
    headerFontSize: 10, bodyFontSize: 10, rowHeight: 28, borderWidth: 1,
    // totals
    totalsAlign: 'left', totalsFontSize: 11, totalsHighlight: true, totalsLineSpacing: 1.2, totalsTableGap: 10,
    // title offsets
    titleOffsetX: 0, titleOffsetY: 0, titleMarginTop: 6, titleMarginBottom: 6,
    // footer
    footerAlign: 'center', footerFontSize: 9, footerFontWeight: '400', footerLineSpacing: 1.5, footerOffsetX: 0, footerOffsetY: 0
  }
};
DEFAULTS.invoice_pos = {
  ...DEFAULTS.invoice,
  paper: '80mm', fontSize: 11, logoPosition: 'center', logoSize: 60, logoOffsetX: 0, logoOffsetY: 0, logoHeaderGap: 6,
  headerPosition: 'center', headerAlign: 'center', headerOffsetX: 0, headerOffsetY: 0,
  headerCompanyNameSize: 14, headerCompanyNameWeight: '700', headerDetailsSize: 9, headerLineSpacing: 1.4, headerTitleGap: 8,
  qrSize: 100, qrOffsetX: 0, qrOffsetY: 0,
  showItemNo: false, showUnitPrice: false, showVatCol: false,
  marginTop: 3, marginBottom: 3, marginLeft: 3, marginRight: 3, cellPadding: 3, lineSpacing: 1.4,
  colWidthNo: 5, colWidthDesc: 40, colWidthQty: 15, colWidthUnitPrice: 15, colWidthVat: 0, colWidthTotal: 25,
  headerFontSize: 9, bodyFontSize: 9, rowHeight: 22, borderWidth: 1,
  totalsAlign: 'left', totalsFontSize: 10, totalsHighlight: true, totalsLineSpacing: 1.1, totalsTableGap: 6,
  footerAlign: 'center', footerFontSize: 8, footerFontWeight: '400', footerLineSpacing: 1.4, footerOffsetX: 0, footerOffsetY: 0,
  titleOffsetX: 0, titleOffsetY: 0, titleMarginTop: 6, titleMarginBottom: 6, fontWeight: '700'
};
export const CHART = [
  ['1000', 'الأصول', 'asset', 0], ['1101', 'الصندوق', 'asset', 1], ['1102', 'البنك', 'asset', 1], ['1201', 'العملاء', 'asset', 1],
  ['1301', 'ضريبة المدخلات', 'asset', 1],
  ['2000', 'الخصوم', 'liability', 0], ['2101', 'الموردون', 'liability', 1], ['2201', 'ضريبة المخرجات', 'liability', 1],
  ['3000', 'حقوق الملكية', 'equity', 0], ['3101', 'رأس المال', 'equity', 1], ['3201', 'الأرباح المبقاة', 'equity', 1],
  ['4000', 'الإيرادات', 'revenue', 0], ['4101', 'إيرادات المبيعات', 'revenue', 1],
  ['5000', 'المصروفات', 'expense', 0], ['5101', 'تكلفة المبيعات', 'expense', 1], ['5201', 'الرواتب', 'expense', 1],
  ['5202', 'الإيجار', 'expense', 1], ['5299', 'مصروفات أخرى', 'expense', 1]
];