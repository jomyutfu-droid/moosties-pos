import { describe, expect, it } from 'vitest'
import { summarizeBudget, type BudgetData } from '@/domain/shopBudget'
import { grabTextRows, parseGrabRows, type GrabReport } from './parseReport'
import { settlementStatus, type StoredGrabReport } from './grabReports'

const report: GrabReport = {
  saleDate: '2026-12-02', transferDate: '2026-12-03', ordersCount: 7,
  totals: { sales: 130300, merchantPromo: -8000, commission: -39259, delivery: -1600, ads: -2878, payout: 78563 },
  netSales: 122300, fees: 43737, adsVat: -188, adsBeforeVat: -2690, orders: [], warnings: [],
}
const budget: BudgetData = {
  sales: [{ day: report.saleDate, source: 'grab', sales: 510, cogs: 300, bills: 7, missing_cost_bills: 0 }],
  entries: [{ id: 'manual', entry_date: report.saleDate, kind: 'platform', category: 'grab', amount: 650, fees: 10, cogs: 5, note: '' }],
  line_man_days: [], grabReports: [report],
}

describe('Grab settlement and management budget', () => {
  it('uses confirmed net sales exactly once and draws costs from POS, not the settlement', () => {
    const result = summarizeBudget(budget)
    expect(result.sales).toBe(1223)
    expect(result.cogs).toBe(300)
    expect(result.fees).toBe(437.37)
    expect(result.gross).toBe(923)
    expect(result.profit).toBe(485.63)
    expect(result.grabTotals.payout).toBe(78563)
    expect(result.warnings).toEqual([])
  })
  it('flags missing or mismatched POS cost data', () => {
    expect(summarizeBudget({ ...budget, sales: [] }).warnings[0]).toMatch(/ต้นทุนไม่ครบ/)
    expect(summarizeBudget({ ...budget, sales: [{ ...budget.sales[0], bills: 6 }] }).warnings[0]).toMatch(/ต้นทุนไม่ครบ/)
  })
  it('changes reconciliation state without changing income', () => {
    const row: StoredGrabReport = {
      id: 'demo', filename: 'demo.pdf', reported_date: report.saleDate, status: 'approved',
      source: 'upload', parse_error: null, report, created_at: '', updated_at: '',
      received_amount: null, received_date: null, reconciliation_note: '', reconciliation_review: false,
    }
    expect(settlementStatus(row)).toBe('รอรับเงิน')
    expect(settlementStatus({ ...row, received_amount: 785.63 })).toBe('รับเงินแล้ว')
    expect(settlementStatus({ ...row, received_amount: 785.62 })).toBe('ยอดเงินไม่ตรง')
    expect(settlementStatus({ ...row, received_amount: 785.63, reconciliation_review: true })).toBe('รอตรวจสอบ')
  })
  it('rejects PDFs that do not have the Grab report heading', () => {
    expect(() => parseGrabRows(grabTextRows([{ str: 'ใบกำกับภาษี', transform: [0, 0, 0, 0, 10, 60], width: 100 }]))).toThrow(/รายงานธุรกิจรายวัน/)
  })
})
