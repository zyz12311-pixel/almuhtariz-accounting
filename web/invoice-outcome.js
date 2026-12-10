export function invoiceIssued(result) {
  // Local development routes historically return the id alone after successful issuance.
  return Number.isSafeInteger(result?.id) && (result.state === undefined || result.state === 'issued');
}

export function pendingInvoiceMessage(result) {
  const prefix = Number.isSafeInteger(result?.id) ? `المستند #${result.id} محفوظ كمسودة ولم يصدر.` : 'لم يصدر المستند.';
  return result?.reason ? `${prefix} ${result.reason}` : prefix;
}
