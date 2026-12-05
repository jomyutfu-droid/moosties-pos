import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { useSessionStore } from '@/store/session'
import { budgetPeriod, type BudgetEntry } from '@/domain/shopBudget'
import { formatBahtSymbol } from '@/lib/money'
import { grabReportRequest, settlementStatus, type StoredGrabReport } from '@/features/grab/grabReports'
import { GrabGmailPanel } from '@/features/grab/GrabGmailPanel'

const statusLabels = { pending: 'รอตรวจสอบ', failed: 'อ่านไม่สำเร็จ', approved: 'ยืนยันแล้ว', superseded: 'ถูกแทนที่', void: 'ยกเลิกแล้ว' }
const amount = (n?: number | null) => n == null ? '—' : formatBahtSymbol(n / 100)
const fields = {
  sales: 'ยอดขายก่อนส่วนลด', customerVat: 'VAT จากลูกค้า', service: 'ค่าบริการของร้าน', merchantPromo: 'โปรโมชันร้าน',
  grabPromo: 'โปรโมชัน Grab', commission: 'ค่าคอมมิชชันรวม VAT', delivery: 'ส่วนลดค่าจัดส่ง',
  ads: 'ค่าโฆษณารวม VAT', otherFees: 'ค่าธรรมเนียมอื่น', adjustment: 'ปรับรายได้', refund: 'คืนเงิน',
  recovery: 'ยอดเรียกคืน', payout: 'ยอดเงินที่จะได้รับ', outstanding: 'ยอดค้างชำระ Grab',
} as const

const auditLabels: Record<string, string> = {
  upload: 'นำเข้า', duplicate: 'พบไฟล์ซ้ำ', approve: 'ยืนยันยอด', superseded: 'แทนที่ด้วยฉบับแก้ไข',
  void: 'ยกเลิก', reconcile: 'บันทึกยอดรับจริง', vat: 'ตั้งค่าภาษีซื้อ',
}
interface AuditEntry {
  id: number
  actor_name: string
  action: string
  changed_at: string
  before_data: Partial<StoredGrabReport> | null
  after_data: Partial<StoredGrabReport> | null
}
interface Comparison {
  manual: BudgetEntry | null
  approved: StoredGrabReport | null
}

export default function GrabReportsPage() {
  const token = useSessionStore(s => s.pinSessionToken)
  const qc = useQueryClient()
  const [period, setPeriod] = useState(() => budgetPeriod('month'))
  const [selected, setSelected] = useState<string>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [comparison, setComparison] = useState<Comparison>()
  const [audit, setAudit] = useState<AuditEntry[] | null>(null)
  const query = useQuery({
    queryKey: ['grab-reports', token, period.from, period.to],
    queryFn: () => grabReportRequest<StoredGrabReport[]>(token, 'list', period),
    enabled: Boolean(token && period.from && period.to && period.from <= period.to),
  })
  const rows = query.data ?? []
  const row = rows.find(r => r.id === selected)
  const report = row?.report

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    try { await action() }
    catch (err) { setError(err instanceof Error ? err.message : 'ทำรายการไม่สำเร็จ') }
    finally { setBusy(false) }
  }

  async function update(action: string, data: object = {}) {
    if (!row) return
    await grabReportRequest(token, action, { id: row.id, updated_at: row.updated_at, ...data })
    setComparison(undefined)
    setAudit(null)
    await qc.invalidateQueries({ queryKey: ['grab-reports'] })
    await qc.invalidateQueries({ queryKey: ['shop-budget'] })
    setNotice('บันทึกแล้ว')
  }

  return <div className="p-4 md:p-6 space-y-4 max-w-6xl mx-auto">
    <header className="flex flex-wrap justify-between items-center gap-3">
      <h1 className="text-2xl font-bold">รายงาน Grab</h1>
      <Link className="btn-secondary" to="/shop-budget">งบบริหารร้าน</Link>
    </header>
    <section className="card p-4 flex flex-wrap items-end gap-3">
      <label>วันที่ขายเริ่มต้น<input className="input" type="date" value={period.from} onChange={e => setPeriod(p => ({ ...p, from: e.target.value }))} /></label>
      <label>ถึงวันที่<input className="input" type="date" value={period.to} onChange={e => setPeriod(p => ({ ...p, to: e.target.value }))} /></label>
      <label className="block">อัปโหลดรายงาน PDF
        <input className="input" type="file" accept="application/pdf,.pdf" disabled={busy} onChange={e => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (!file) return
          void run(async () => {
            const { readGrabPdf } = await import('@/features/grab/readPdf')
            const parsed = await readGrabPdf(file)
            const result = await grabReportRequest<{ id: string; duplicate: boolean }>(token, 'upload', parsed)
            if (parsed.report) {
              const date = parsed.report.saleDate
              setPeriod(p => ({ from: p.from < date ? p.from : date, to: p.to > date ? p.to : date }))
            }
            setSelected(result.id)
            setComparison(undefined)
            setAudit(null)
            await query.refetch()
            setNotice(result.duplicate ? 'พบรายงานนี้ในระบบแล้ว' : parsed.error ? 'เก็บไฟล์ไว้แล้ว กรุณาตรวจสาเหตุที่อ่านไม่สำเร็จ' : 'เก็บรายงานแล้ว กรุณาตรวจตัวเลขก่อนยืนยัน')
          })
        }} />
      </label>
    </section>
    {busy && <p role="status">กำลังดำเนินการ…</p>}
    {notice && <p role="status" className="rounded-lg bg-green-50 p-3 text-green-800">{notice}</p>}
    {(error || query.error) && <p role="alert" className="rounded-lg bg-red-50 p-3 text-red-800">{error || query.error?.message}</p>}

    <GrabGmailPanel period={period} onImported={async () => {
      await Promise.all([query.refetch(), qc.invalidateQueries({ queryKey: ['shop-budget'] })])
    }} />
    <section className="card p-4 space-y-2">
      <h2 className="font-semibold">ประวัติรายงานและการรับเงิน</h2>
      {query.isLoading && <p>กำลังโหลด…</p>}
      {!query.isLoading && rows.length === 0 && <p className="text-gray-600">ไม่มีรายงานในช่วงนี้</p>}
      {rows.map(r => <button key={r.id} className={`w-full text-left p-3 rounded-lg border ${selected === r.id ? 'bg-green-50 border-green-400' : 'bg-white'}`}
        onClick={() => { setSelected(r.id); setComparison(undefined); setAudit(null) }}>
        <span className="font-medium">{r.reported_date ?? 'ไม่พบวันที่ขาย'} · {statusLabels[r.status]}</span>
        <span className="block text-sm text-gray-600">{r.filename} · {r.source === 'gmail' ? 'Gmail' : 'อัปโหลด'} · {amount(r.report?.totals.payout)}{r.status === 'approved' && ` · ${settlementStatus(r)}`}</span>
      </button>)}
    </section>

    {row && <section className="card p-4 space-y-4" aria-label="รายละเอียดรายงาน Grab">
      <h2 className="text-lg font-semibold">รายละเอียด {row.reported_date ?? row.filename}</h2>
      {row.parse_error && <p role="alert" className="text-red-800">{row.parse_error}</p>}
      {report && <>
        <p>{report.ordersCount} ออเดอร์ · กำหนดโอน {report.transferDate ?? '—'} · {statusLabels[row.status]}</p>
        {report.warnings.length > 0 && <ul className="bg-amber-50 p-4 list-disc pl-8">{report.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
        <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-2">
          {Object.entries(fields).filter(([key]) => key in report.totals).map(([key, label]) => <div className="flex justify-between gap-3 border-b pb-1" key={key}>
            <dt>{label}</dt><dd>{amount(report.totals[key as keyof typeof fields])}</dd>
          </div>)}
          {report.adsBeforeVat != null && <div className="flex justify-between gap-3"><dt>ค่าโฆษณาก่อน VAT</dt><dd>{amount(report.adsBeforeVat)}</dd></div>}
          {report.adsVat != null && <div className="flex justify-between gap-3"><dt>VAT ค่าโฆษณา</dt><dd>{amount(report.adsVat)}</dd></div>}
          <div className="flex justify-between gap-3"><dt>รายได้จากการขายสุทธิ</dt><dd>{amount(report.netSales)}</dd></div>
          <div className="flex justify-between gap-3"><dt>รายการหักรวม</dt><dd>{amount((report.totals.sales ?? 0) - (report.totals.payout ?? 0) + (report.totals.service ?? 0) + (report.totals.customerVat ?? 0))}</dd></div>
        </dl>
        <details><summary>รายละเอียดออเดอร์</summary>
          <div className="overflow-auto"><table className="w-full text-sm">
            <thead><tr><th>รหัส</th><th>เวลา</th><th>ยอดรายการ</th><th>รายรับสุทธิ</th></tr></thead>
            <tbody>{report.orders.map((o, i) => <tr key={`${o.id}:${i}`} className="border-b text-center">
              <td>{o.id}</td><td>{o.time}</td><td>{amount(o.amounts.sales)}</td><td>{amount(o.amounts.payout)}</td>
            </tr>)}</tbody>
          </table></div>
        </details>
      </>}
      <div className="flex flex-wrap gap-2">
        <button className="btn-secondary" disabled={busy} onClick={() => void run(async () => {
          const data = await grabReportRequest<{ pdf: string; filename: string }>(token, 'pdf', { id: row.id })
          const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(data.pdf), c => c.charCodeAt(0))], { type: 'application/pdf' }))
          const a = document.createElement('a')
          a.href = url
          a.download = data.filename
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 2000)
        })}>ดาวน์โหลด PDF ต้นฉบับ</button>
        <button className="btn-secondary" disabled={busy} onClick={() => void run(async () => setAudit(await grabReportRequest<AuditEntry[]>(token, 'history', { id: row.id })))}>ประวัติการแก้ไข</button>
        {report && report.warnings.length === 0 && ['pending', 'superseded', 'void'].includes(row.status) &&
          <button className="btn-primary" disabled={busy} onClick={() => void run(async () => setComparison(await grabReportRequest<Comparison>(token, 'compare', { id: row.id })))}>ตรวจยอดเดิมและยืนยัน</button>}
        {['pending','approved'].includes(row.status) &&
          <button className="btn-secondary text-red-700" disabled={busy} onClick={() => {
            if (window.confirm('ยกเลิกรายงานนี้ในงบบริหารร้านหรือไม่?')) void run(() => update('void'))
          }}>ยกเลิกรายงาน</button>}
      </div>
      {comparison && <div className="border rounded-lg p-4 bg-amber-50 space-y-2">
        <h3 className="font-semibold">เปรียบเทียบก่อนยืนยัน</h3>
        {comparison.manual && <p>บันทึกเองเดิม · รายได้ {formatBahtSymbol(comparison.manual.amount)} · ค่าธรรมเนียม {formatBahtSymbol(comparison.manual.fees)}</p>}
        {comparison.approved?.report && <p>PDF ที่ยืนยันเดิม · รายได้ {amount(comparison.approved.report.netSales)} · ค่าธรรมเนียม {amount(comparison.approved.report.fees)} · เงินสุทธิ {amount(comparison.approved.report.totals.payout)}</p>}
        <p>PDF ฉบับนี้ · รายได้ {amount(report?.netSales)} · ค่าธรรมเนียม {amount(report?.fees)} · เงินสุทธิ {amount(report?.totals.payout)}</p>
        <button className="btn-primary" disabled={busy} onClick={() => void run(() => update('approve', {
          previous_id: comparison.approved?.id ?? null, manual_updated_at: comparison.manual?.updated_at ?? null,
        }))}>ยืนยันใช้ยอด PDF นี้ในงบบริหาร</button>
      </div>}
      {row.status === 'approved' && report?.adsVat != null && <label className="flex items-center gap-2">
        <input type="checkbox" checked={row.reclaim_ads_vat ?? false} disabled={busy}
          onChange={e => { const reclaim = e.target.checked; void run(() => update('vat', { reclaim })) }} />
        แยก VAT ค่าโฆษณาออกจากค่าใช้จ่ายเมื่อร้านมีสิทธิ์ใช้ภาษีซื้อ
      </label>}
      {row.status === 'approved' && <form key={row.id + row.updated_at} className="space-y-3 border-t pt-4" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        void run(() => update('reconcile', { date: form.get('date') || null, amount: form.get('amount') || null, note: form.get('note'), review: form.has('review') }))
      }}>
        <h3 className="font-semibold">กระทบยอดเงิน · {settlementStatus(row)}</h3>
        {row.received_amount != null && <p>ผลต่าง {formatBahtSymbol(row.received_amount - (report?.totals.payout ?? 0) / 100)}</p>}
        <div className="flex flex-wrap gap-3">
          <label>วันที่รับเงินจริง<input className="input" name="date" type="date" defaultValue={row.received_date ?? ''} /></label>
          <label>ยอดรับจริง (บาท)<input className="input" name="amount" type="number" min="0" step="0.01" defaultValue={row.received_amount ?? ''} /></label>
          <label>หมายเหตุ<input className="input" name="note" maxLength={1000} defaultValue={row.reconciliation_note} /></label>
        </div>
        <label className="flex items-center gap-2"><input name="review" type="checkbox" defaultChecked={row.reconciliation_review} /> รอตรวจสอบ</label>
        <button className="btn-primary" disabled={busy}>บันทึกยอดรับจริง</button>
      </form>}
      {audit && <div className="space-y-2"><h3 className="font-semibold">ประวัติการแก้ไข</h3>
        {audit.map(a => <details key={a.id} className="bg-gray-50 rounded-lg p-3">
          <summary>{auditLabels[a.action] ?? a.action} · {a.actor_name} · {new Date(a.changed_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}</summary>
          {([['ก่อนแก้', a.before_data], ['หลังแก้', a.after_data]] as const).map(([label, value]) => value && <p key={label} className="text-sm mt-2">
            {label} · {value.status ? statusLabels[value.status] : '—'} · ยอดโอน {amount(value.report?.totals.payout)}
            {' · ยอดรับจริง '}{value.received_amount == null ? '—' : formatBahtSymbol(value.received_amount)}
            {value.received_date && ` · วันที่รับ ${value.received_date}`}
            {value.reconciliation_note && ` · ${value.reconciliation_note}`}
          </p>)}
        </details>)}
      </div>}
    </section>}
  </div>
}
