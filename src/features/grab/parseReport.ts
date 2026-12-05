export const maxPdfBytes = 1_000_000

const months = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
  'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม']

const columns = {
  ยอดรายการ: 'sales',
  vat: 'customerVat',
  ค่าบริการของร้าน: 'service',
  โปรโมชันร้าน: 'merchantPromo',
  โปรโมชันgrab: 'grabPromo',
  ค่าคอมมิชชันและภาษีทั้งหมด: 'commission',
  ส่วนลดค่าจัดส่งโดยร้าน: 'delivery',
  โฆษณา: 'ads',
  ค่าธรรมเนียมอื่นๆ: 'otherFees',
  การปรับรายได้: 'adjustment',
  การปรับปรุงรายได้: 'adjustment',
  คืนเงินให้คุณแล้ว: 'refund',
  ยอดเรียกคืน: 'recovery',
  รายรับทั้งหมด: 'payout',
  ค้างชำระgrab: 'outstanding',
} as const

type Amount = typeof columns[keyof typeof columns]
type Totals = Partial<Record<Amount, number>>
type Cell = { x: number; end: number; text: string }
type Row = Cell[]
export interface GrabReport {
  saleDate: string
  transferDate: string | null
  ordersCount: number
  totals: Totals
  orders: { id: string; time: string; amounts: Totals }[]
  adsBeforeVat: number | null
  adsVat: number | null
  reclaimAdsVat?: boolean
  netSales: number
  fees: number
  warnings: string[]
}

const thaiGlyphs: Record<string, string> = { '': '่', '': '้', '': '์', '': 'ั', '': '็' }
const normalize = (s: string) => s.replace(/[]/g, char => thaiGlyphs[char]).normalize('NFKC').replace(/\u0e4d\s*\u0e32/g, 'ำ').replace(/\s+/g, '').toLowerCase()
const compact = (row: Row) => normalize(row.map(c => c.text).join(''))
const headerKey = (s: string) => columns[normalize(s) as keyof typeof columns]
const money = (s: string): number | null => {
  const value = s.replace(/THB|,|\s/g, '').replace(/−/g, '-')
  if (!/^-?\d+\.\d{2}$/.test(value)) return null
  return Math.round(Number(value) * 100)
}

function parseDate(year: number, month: number, day: number) {
  if (year >= 2500) year -= 543
  const date = new Date(Date.UTC(year, month, day))
  if (!Number.isFinite(date.getTime()) || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
    throw new Error('วันที่ในรายงาน Grab ไม่ถูกต้อง')
  }
  return date.toISOString().slice(0, 10)
}

function readAmounts(header: Row, values: Row, warnings: string[], detail = false): Totals {
  const output: Totals = {}
  for (const [index, cell] of header.entries()) {
    const label = normalize(cell.text)
    if (detail && /^(เวลาที่จัดส่ง|รหัสคำสั่งซื้อ)$/.test(label)) continue
    const metric = headerKey(label)
    if (!metric) {
      warnings.push('ไม่รู้จักหัวข้อในรายงาน: ' + cell.text)
      continue
    }
    const next = header[index + 1]?.x ?? Infinity
    const matched = values.filter(v => v.x >= cell.x - 4 && v.x < next - 4)
    if (matched.length === 1 && matched[0].text.trim() === '-') continue
    const parsed = matched.length === 1 ? money(matched[0].text) : null
    if (parsed == null) warnings.push('อ่านยอดไม่ได้: ' + cell.text)
    else output[metric] = parsed
  }
  return output
}

export function parseGrabRows(rows: Row[]): GrabReport {
  if (!rows.slice(0, 3).some(r => compact(r).includes('รายงานธุรกิจรายวัน'))) throw new Error('ไฟล์นี้ไม่ใช่รายงานธุรกิจรายวัน Grab')
  const dateMatch = rows.slice(0, 5).map(compact).join(' ').match(/(\d{1,2})([ก-๙]+)(\d{4}),/)
  if (!dateMatch) throw new Error('ไม่พบวันที่ขายในรายงาน')
  const [, day, month, year] = dateMatch
  const monthIndex = months.findIndex(m => normalize(m) === month)
  const saleDate = parseDate(Number(year), monthIndex, Number(day))
  const end = rows.findIndex(row => compact(row).includes('วิธีการอ่านรายงาน'))
  const data = rows.slice(0, end === -1 ? undefined : end)
  const warnings: string[] = []
  const transferLine = data.find(row => compact(row).includes('ถูกโอนไปให้คุณ'))
  const transfer = transferLine && compact(transferLine).match(/,([ก-๙]+?)(\d{1,2})(?:อาจ|$)/)
  const transferMonth = transfer ? months.findIndex(m => normalize(m) === transfer[1]) : -1
  const transferDate = transfer && transferMonth >= 0
    ? parseDate(Number(saleDate.slice(0, 4)) + (transferMonth < monthIndex ? 1 : 0), transferMonth, Number(transfer[2]))
    : null
  if (!transferDate) warnings.push('ไม่พบวันที่กำหนดโอน')

  const summaryIndex = data.findIndex(r => r.some(c => headerKey(c.text) === 'sales') && compact(r).includes('ค้างชำระgrab'))
  if (summaryIndex === -1 || !data[summaryIndex + 1]) throw new Error('ไม่พบตารางสรุปยอด Grab')
  const totals = readAmounts(data[summaryIndex], data[summaryIndex + 1], warnings)
  if (totals.sales == null || totals.payout == null) throw new Error('ไม่พบยอดขายหรือยอดเงินสุทธิในรายงาน')
  const countLine = data.slice(0, summaryIndex).find(r => compact(r).match(/thb.*\d+รายการ$/))
  const ordersCount = Number(countLine?.at(-1)?.text.includes('รายการ')
    ? compact(countLine).match(/(?:\d\.\d{2})(\d+)รายการ$/)?.[1] : undefined)
  if (!Number.isSafeInteger(ordersCount)) throw new Error('ไม่พบจำนวนออเดอร์ในรายงาน')

  const orders: GrabReport['orders'] = []
  let orderHeader: Row | undefined
  for (const row of data.slice(summaryIndex + 2)) {
    if (compact(row).includes('รหัสคำสั่งซื้อ') && row.some(c => headerKey(c.text) === 'sales')) {
      orderHeader = row
      continue
    }
    if (!orderHeader || !/^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(row[0]?.text) || !row[1]) continue
    const amounts = readAmounts(orderHeader, row.slice(2), warnings, true)
    orders.push({ time: row[0].text, id: row[1].text, amounts })
  }
  if (ordersCount !== orders.length) warnings.push('จำนวนออเดอร์ในตารางไม่ตรงยอดสรุป')
  for (const key of ['sales', 'customerVat', 'service', 'merchantPromo', 'commission', 'delivery'] as const) {
    if (totals[key] != null && orders.reduce((s, o) => s + (o.amounts[key] ?? 0), 0) !== totals[key]) {
      warnings.push('ผลรวมออเดอร์ไม่ตรงยอดสรุป: ' + Object.keys(columns).find(label => headerKey(label) === key))
    }
  }

  let adsBeforeVat: number | null = null
  let adsVat: number | null = null
  const adsHeader = data.findIndex(r => r.some(c => normalize(c.text) === 'ค่าโฆษณา') && r.some(c => normalize(c.text) === 'ภาษี'))
  if (adsHeader >= 0) {
    const rows = data.slice(adsHeader + 1)
    const adHeader = data[adsHeader]
    const widths = ['ค่าโฆษณา', 'ภาษี', 'รวมทั้งหมด'].map(label => adHeader.find(c => normalize(c.text) === label)?.x ?? -1)
    let adsTotal = 0
    for (const row of rows) {
      const prices = widths.map((x, i) => money(row.find(c => c.x >= x - 4 && c.x < (widths[i + 1] ?? Infinity) - 4)?.text ?? ''))
      if (prices.some(n => n == null)) break
      const [base, vat, full] = prices as number[]
      adsBeforeVat = (adsBeforeVat ?? 0) + base
      adsVat = (adsVat ?? 0) + vat
      adsTotal += full
      if (base + vat !== full) warnings.push('ค่าโฆษณาก่อน VAT และภาษีไม่ตรงกับยอดรวม')
    }
    if (adsBeforeVat == null || adsTotal !== totals.ads) warnings.push('รายละเอียดค่าโฆษณาไม่ตรงยอดสรุป')
  }
  if (totals.ads && adsHeader === -1) warnings.push('มีค่าโฆษณาแต่ไม่พบรายละเอียด VAT')
  const netSales = totals.sales + (totals.merchantPromo ?? 0) + (totals.service ?? 0)
  const fees = -(['commission', 'delivery', 'ads', 'otherFees', 'adjustment', 'refund', 'recovery'] as const)
    .reduce((n, k) => n + (totals[k] ?? 0), 0)
  if (netSales - fees + (totals.customerVat ?? 0) + (totals.grabPromo ?? 0) !== totals.payout) {
    warnings.push('คำนวณเงินสุทธิไม่ตรงกับยอดใน PDF')
  }
  const itemPayout = orders.reduce((s, order) => s + (order.amounts.payout ?? 0), 0)
  if (itemPayout !== totals.payout - (totals.ads ?? 0) - (totals.adjustment ?? 0) - (totals.refund ?? 0) - (totals.recovery ?? 0)) {
    warnings.push('ยอดสุทธิของออเดอร์ไม่ตรงกับส่วนของยอดสรุป')
  }
  if (netSales < 0 || fees < 0) warnings.push('รายได้หรือค่าใช้จ่ายติดลบ ต้องตรวจสอบก่อนนำเข้าบัญชี')
  return { saleDate, transferDate, ordersCount, totals, orders, adsBeforeVat, adsVat, netSales, fees, warnings: [...new Set(warnings)] }
}

export type TextItem = { str: string; transform: number[]; width: number }
export function grabTextRows(items: TextItem[]): Row[] {
  const lines = new Map<number, Cell[]>()
  for (const { str, transform, width } of items) {
    if (!str.trim()) continue
    const y = Math.round(transform[5])
    const x = transform[4]
    const line = lines.get(y) ?? []
    line.push({ x, end: x + width, text: str })
    lines.set(y, line)
  }
  return [...lines.entries()].sort(([a], [b]) => b - a).map(([, line]) => {
    const row: Row = []
    for (const cell of line.sort((a, b) => a.x - b.x)) {
      const previous = row.at(-1)
      if (previous && cell.x - previous.end < 4.5) {
        previous.text += ' ' + cell.text
        previous.end = Math.max(previous.end, cell.end)
      } else row.push(cell)
    }
    return row
  })
}
