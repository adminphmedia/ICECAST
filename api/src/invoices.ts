import QRCode from 'qrcode'
import type { Row } from './db.ts'
import type { Line, Supplier } from './billing.ts'
import { document } from './reports.ts'

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
const L = {
  cs: { title: 'Faktura – daňový doklad', plain: 'Faktura', draft: 'Koncept faktury', supplier: 'Dodavatel', customer: 'Odběratel', ico: 'IČO', dic: 'DIČ', issued: 'Datum vystavení', taxable: 'Datum zdanitelného plnění', due: 'Datum splatnosti', account: 'Číslo účtu', symbol: 'Variabilní symbol', item: 'Položka', quantity: 'Množství', unit: 'Cena za jednotku', amount: 'Celkem bez DPH', net: 'Základ daně', vat: 'DPH', total: 'K úhradě', period: 'Období', pay: 'QR platba', included: 'v ceně' },
  en: { title: 'Invoice – tax document', plain: 'Invoice', draft: 'Draft invoice', supplier: 'Supplier', customer: 'Customer', ico: 'Company ID', dic: 'VAT ID', issued: 'Issued on', taxable: 'Date of supply', due: 'Due on', account: 'Account', symbol: 'Payment reference', item: 'Item', quantity: 'Quantity', unit: 'Unit price', amount: 'Total without VAT', net: 'Tax base', vat: 'VAT', total: 'To be paid', period: 'Period', pay: 'QR payment', included: 'included' },
}
const iso = (d: Date | string | null) => d ? (typeof d === 'string' ? d.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`) : ''
export const variable = (i: Row) => String(i.number ?? '').replace(/\D/g, '').slice(-10)
/** The last day of the period is the date of supply of a monthly service. */
const supplied = (i: Row) => i.data.period ? iso(new Date(new Date(i.data.period.to).getTime() - 3600e3)) : iso(i.issued_on)

/** Czech QR payment. Banks read it as SPAYD. */
export function spayd(i: Row): string | null {
  const s = i.data.supplier as Supplier, iban = s.iban?.replace(/\s/g, '')
  return iban ? `SPD*1.0*ACC:${iban}${s.swift ? `+${s.swift}` : ''}*AM:${Number(i.total).toFixed(2)}*CC:${i.currency}*DT:${iso(i.due_on).replaceAll('-', '')}*X-VS:${variable(i)}*MSG:${String(i.number).normalize('NFD').replace(/[^\w\-/ ]/g, '')}` : null
}
export async function invoicePdf(i: Row): Promise<Buffer> {
  const s = i.data.supplier as Supplier, c = i.data.customer as Row, lang = s.language ?? 'cs', t = L[lang], loc = lang === 'cs' ? 'cs-CZ' : 'en-GB', money = (n: number) => new Intl.NumberFormat(loc, { style: 'currency', currency: i.currency }).format(n), date = (d: string) => d ? new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${d}T12:00:00Z`)) : '–', num = (n: number) => new Intl.NumberFormat(loc, { maximumFractionDigits: 3 }).format(n)
  const { doc, done } = document(i.number ?? t.draft), ink = '#15181d', soft = '#5b6472', w = doc.page.width - 84
  doc.font('bold').fontSize(18).fillColor(ink).text(i.status === 'draft' ? t.draft : s.vatId ? t.title : t.plain, 42, 48).fontSize(13).text(i.number ?? '', 42, 52, { width: w, align: 'right' })
  const party = (x: number, head: string, p: { name: string; address?: string | null; companyId?: string | null; vatId?: string | null }) => { doc.font('text').fontSize(8).fillColor(soft).text(head, x, 92).font('bold').fontSize(11).fillColor(ink).text(p.name || '–', x, 104, { width: w / 2 - 20 }).font('text').fontSize(9).text([p.address, p.companyId && `${t.ico}: ${p.companyId}`, p.vatId && `${t.dic}: ${p.vatId}`].filter(Boolean).join('\n'), { width: w / 2 - 20 }); return doc.y }
  let y = Math.max(party(42, t.supplier, s), party(42 + w / 2, t.customer, c as never)) + 18
  const facts: [string, string][] = [[t.issued, date(iso(i.issued_on))], [t.taxable, date(supplied(i))], [t.due, date(iso(i.due_on))], ...(s.bankAccount || s.iban ? [[t.account, s.bankAccount || s.iban!] as [string, string]] : []), ...(i.number ? [[t.symbol, variable(i)] as [string, string]] : [])]
  facts.forEach(([k, v], n) => { const x = 42 + (n % 3) * w / 3, yy = y + Math.floor(n / 3) * 30; doc.font('text').fontSize(8).fillColor(soft).text(k, x, yy).font('bold').fontSize(10).fillColor(ink).text(v, x, yy + 10) })
  y += Math.ceil(facts.length / 3) * 30 + 14
  const cols = [w * 0.46, w * 0.16, w * 0.19, w * 0.19], row = (cells: string[], bold = false) => {
    const h = Math.max(...cells.map((x, k) => { doc.font(bold ? 'bold' : 'text').fontSize(9); return doc.heightOfString(x, { width: cols[k]! - 8 }) })) + 8
    if (y + h > doc.page.height - 190) { doc.addPage(); y = 48 }
    if (bold) doc.rect(42, y, w, h).fill('#eef1f5')
    let x = 42; cells.forEach((v, k) => { doc.font(bold ? 'bold' : 'text').fontSize(9).fillColor(ink).text(v, x + 4, y + 4, { width: cols[k]! - 8, align: k ? 'right' : 'left' }); x += cols[k]! })
    doc.moveTo(42, y + h).lineTo(42 + w, y + h).lineWidth(0.5).strokeColor('#dfe3e8').stroke(); y += h
  }
  row([t.item, t.quantity, t.unit, t.amount], true)
  for (const l of i.data.lines as Line[]) row([l.included ? `${l.text} (${num(l.included)} ${t.included})` : l.text, num(l.quantity), money(l.unitPrice), money(l.amount)])
  y += 14
  for (const [k, v, big] of [[t.net, i.data.net, false], [`${t.vat} ${i.data.vatRate} %`, i.data.vat, false], [t.total, i.total, true]] as const) { doc.font(big ? 'bold' : 'text').fontSize(big ? 14 : 10).fillColor(ink).text(k, 42 + w * 0.45, y, { width: w * 0.28, align: 'right' }).text(money(v), 42 + w * 0.73, y, { width: w * 0.27, align: 'right' }); y += big ? 24 : 16 }
  const code = i.status !== 'draft' && i.status !== 'cancelled' && i.total > 0 ? spayd(i) : null
  if (code) doc.image(await QRCode.toBuffer(code, { margin: 1, width: 360, errorCorrectionLevel: 'M' }), 42, y - 60, { width: 100 }).font('text').fontSize(8).fillColor(soft).text(t.pay, 42, y + 42, { width: 100, align: 'center' })
  if (s.footer) doc.font('text').fontSize(8).fillColor(soft).text(s.footer, 42, doc.page.height - 78, { width: w })
  doc.end()
  return done
}
/** ISDOC 6.0.2, the Czech standard that accounting programs read. */
export function isdoc(i: Row): string {
  const s = i.data.supplier as Supplier, c = i.data.customer as Row, a = (n: number) => Number(n).toFixed(2), foreign = i.currency !== 'CZK'
  const party = (p: Row) => { const [street = '', ...rest] = String(p.address ?? '').split(/[\n,]/).map(x => x.trim()), town = /^(\d{3} ?\d{2})?\s*(.*)$/.exec(rest.join(' '))!; return `<Party><PartyIdentification><ID>${esc(p.companyId)}</ID></PartyIdentification><PartyName><Name>${esc(p.name)}</Name></PartyName><PostalAddress><StreetName>${esc(street)}</StreetName><BuildingNumber></BuildingNumber><CityName>${esc(town[2])}</CityName><PostalZone>${esc(town[1]?.replace(' ', ''))}</PostalZone><Country><IdentificationCode>CZ</IdentificationCode><Name></Name></Country></PostalAddress>${p.vatId ? `<PartyTaxScheme><CompanyID>${esc(p.vatId)}</CompanyID><TaxScheme>VAT</TaxScheme></PartyTaxScheme>` : ''}</Party>` }
  const rate = i.data.vatRate as number, bank = /^(?:(\d+)-)?(\d+)\/(\d{4})$/.exec(s.bankAccount?.replace(/\s/g, '') ?? '')
  // Tax of single lines is only informative, the tax of the whole document decides.
  const lines = (i.data.lines as Line[]).map((l, n) => { const tax = Math.round(l.amount * rate) / 100; return `<InvoiceLine><ID>${n + 1}</ID><InvoicedQuantity unitCode="${esc(l.unit)}">${l.quantity}</InvoicedQuantity><LineExtensionAmount>${a(l.amount)}</LineExtensionAmount><LineExtensionAmountTaxInclusive>${a(l.amount + tax)}</LineExtensionAmountTaxInclusive><LineExtensionTaxAmount>${a(tax)}</LineExtensionTaxAmount><UnitPrice>${l.unitPrice}</UnitPrice><UnitPriceTaxInclusive>${(l.unitPrice * (1 + rate / 100)).toFixed(4)}</UnitPriceTaxInclusive><ClassifiedTaxCategory><Percent>${rate}</Percent><VATCalculationMethod>0</VATCalculationMethod></ClassifiedTaxCategory><Item><Description>${esc(l.text)}</Description></Item></InvoiceLine>` }).join('')
  const sums = `<TaxableAmount>${a(i.data.net)}</TaxableAmount><TaxAmount>${a(i.data.vat)}</TaxAmount><TaxInclusiveAmount>${a(i.total)}</TaxInclusiveAmount><AlreadyClaimedTaxableAmount>0</AlreadyClaimedTaxableAmount><AlreadyClaimedTaxAmount>0</AlreadyClaimedTaxAmount><AlreadyClaimedTaxInclusiveAmount>0</AlreadyClaimedTaxInclusiveAmount><DifferenceTaxableAmount>${a(i.data.net)}</DifferenceTaxableAmount><DifferenceTaxAmount>${a(i.data.vat)}</DifferenceTaxAmount><DifferenceTaxInclusiveAmount>${a(i.total)}</DifferenceTaxInclusiveAmount>`
  return `<?xml version="1.0" encoding="utf-8"?>\n<Invoice xmlns="http://isdoc.cz/namespace/2013" version="6.0.2"><DocumentType>1</DocumentType><ID>${esc(i.number)}</ID><UUID>${i.id.toUpperCase()}</UUID><IssuingSystem>ORCA STREAM</IssuingSystem><IssueDate>${iso(i.issued_on)}</IssueDate><TaxPointDate>${supplied(i)}</TaxPointDate><VATApplicable>${!!s.vatId}</VATApplicable><ElectronicPossibilityAgreementReference></ElectronicPossibilityAgreementReference><Note>${esc(s.footer)}</Note><LocalCurrencyCode>CZK</LocalCurrencyCode>${foreign ? `<ForeignCurrencyCode>${i.currency}</ForeignCurrencyCode>` : ''}<CurrRate>1</CurrRate><RefCurrRate>1</RefCurrRate><AccountingSupplierParty>${party(s)}</AccountingSupplierParty><AccountingCustomerParty>${party(c)}</AccountingCustomerParty><InvoiceLines>${lines}</InvoiceLines><TaxTotal><TaxSubTotal>${sums}<TaxCategory><Percent>${rate}</Percent></TaxCategory></TaxSubTotal><TaxAmount>${a(i.data.vat)}</TaxAmount></TaxTotal><LegalMonetaryTotal><TaxExclusiveAmount>${a(i.data.net)}</TaxExclusiveAmount><TaxInclusiveAmount>${a(i.total)}</TaxInclusiveAmount><AlreadyClaimedTaxExclusiveAmount>0</AlreadyClaimedTaxExclusiveAmount><AlreadyClaimedTaxInclusiveAmount>0</AlreadyClaimedTaxInclusiveAmount><DifferenceTaxExclusiveAmount>${a(i.data.net)}</DifferenceTaxExclusiveAmount><DifferenceTaxInclusiveAmount>${a(i.total)}</DifferenceTaxInclusiveAmount><PayableRoundingAmount>0</PayableRoundingAmount><PaidDepositsAmount>0</PaidDepositsAmount><PayableAmount>${a(i.total)}</PayableAmount></LegalMonetaryTotal><PaymentMeans><Payment><PaidAmount>${a(i.total)}</PaidAmount><PaymentMeansCode>42</PaymentMeansCode><Details><PaymentDueDate>${iso(i.due_on)}</PaymentDueDate><ID>${bank ? `${bank[1] ? `${bank[1]}-` : ''}${bank[2]}` : ''}</ID><BankCode>${bank?.[3] ?? ''}</BankCode><Name></Name><IBAN>${esc(s.iban?.replace(/\s/g, ''))}</IBAN><BIC>${esc(s.swift)}</BIC><VariableSymbol>${variable(i)}</VariableSymbol></Details></Payment></PaymentMeans></Invoice>\n`
}
