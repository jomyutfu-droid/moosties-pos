import { supabase } from '@/lib/supabase'
import type { GrabReport } from './parseReport'

export interface StoredGrabReport {
  id: string
  filename: string
  reported_date: string | null
  status: 'pending' | 'failed' | 'approved' | 'superseded' | 'void'
  source: 'upload' | 'gmail'
  parse_error: string | null
  report: GrabReport | null
  created_at: string
  updated_at: string
  received_date: string | null
  received_amount: number | null
  reconciliation_note: string
  reconciliation_review: boolean
  reclaim_ads_vat?: boolean
}

export async function grabReportRequest<T>(token: string | null, action: string, payload: object) {
  if (!token) throw new Error('กรุณาเข้าสู่ระบบด้วย PIN เจ้าของร้าน')
  const { data, error } = await supabase.rpc('grab_report_action', { p_token: token, p_action: action, p_data: payload })
  if (error) throw new Error(error.message)
  return data as T
}

export function settlementStatus(row: StoredGrabReport) {
  if (row.reconciliation_review || row.status === 'pending' || row.status === 'failed') return 'รอตรวจสอบ'
  if (row.received_amount == null) return 'รอรับเงิน'
  return Math.round(Number(row.received_amount) * 100) === row.report?.totals.payout ? 'รับเงินแล้ว' : 'ยอดเงินไม่ตรง'
}
