import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase'
import { useSessionStore } from '@/store/session'

interface Connection {
  email: string
  enabled: boolean
  auto_approve: boolean
  open_days: number[]
  holidays: string[]
  last_sync_at: string | null
  last_error: string | null
}
const days = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.']

async function gmailAction<T>(token: string | null, action: string, data: object = {}): Promise<T> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!token || !session) throw new Error('กรุณาเข้าสู่ระบบด้วย PIN เจ้าของร้าน')
  const response = await fetch('/api/grab-gmail?action=' + action, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + session.access_token, 'content-type': 'application/json' },
    body: JSON.stringify({ token, ...data }),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error ?? 'ติดต่อระบบ Grab ไม่สำเร็จ')
  return result
}

export function GrabGmailPanel({ period, onImported }: { period: { from: string; to: string }; onImported: () => Promise<unknown> }) {
  const token = useSessionStore(s => s.pinSessionToken)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState(() => {
    const status = new URLSearchParams(location.search).get('gmail')
    return status === 'connected' ? 'เชื่อม Gmail แล้ว กรุณาเลือกการตั้งค่านำเข้า' :
      status === 'error' ? 'Google ไม่อนุญาตหรือคำขอเชื่อมต่อหมดอายุ กรุณาเชื่อมใหม่' : ''
  })
  const status = useQuery({
    queryKey: ['grab-gmail', token],
    queryFn: () => gmailAction<{ configured: boolean; connection: Connection | null }>(token, 'status'),
    enabled: Boolean(token),
    retry: false,
  })
  const connection = status.data?.connection
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('')
    try { await action() }
    catch (err) { setError(err instanceof Error ? err.message : 'ดำเนินการไม่สำเร็จ') }
    finally { setBusy(false) }
  }

  return <section className="card p-4 space-y-3" aria-label="การเชื่อม Gmail">
    <h2 className="font-semibold">นำเข้าอัตโนมัติจาก Gmail</h2>
    {status.isLoading && <p>กำลังตรวจสอบการเชื่อมต่อ…</p>}
    {status.data && !status.data.configured && <p className="text-amber-800 bg-amber-50 p-3 rounded-lg">ยังไม่ได้ตั้งค่า Google สำหรับร้าน สามารถอัปโหลด PDF ได้จากหน้านี้</p>}
    {status.data?.configured && !connection && <button className="btn-primary" disabled={busy} onClick={() => void run(async () => {
      const { url } = await gmailAction<{ url: string }>(token, 'connect')
      location.assign(url)
    })}>เชื่อมต่อ Gmail ผ่าน Google</button>}
    {connection && <>
      <p className="text-sm">เชื่อมต่อ {connection.email} · {connection.enabled ? 'เปิดนำเข้ารายวัน 09:00 น.' : 'ปิดนำเข้ารายวัน'}</p>
      {connection.last_sync_at && <p className="text-sm">ตรวจอีเมลล่าสุด {new Date(connection.last_sync_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}</p>}
      {connection.last_error && <p className="text-amber-800">{connection.last_error}</p>}
      <div className="flex flex-wrap gap-2">
        <button className="btn-secondary" disabled={busy} onClick={() => void run(async () => {
          const result = await gmailAction<{ imported: number; duplicates: number; failed: number }>(token, 'sync', period)
          setNotice(`นำเข้าใหม่ ${result.imported} · ซ้ำ ${result.duplicates} · อ่านไม่สำเร็จ ${result.failed}`)
          await Promise.all([status.refetch(), onImported()])
        })}>ดึงอีเมลตามช่วงวันที่ทันที</button>
        <button className="btn-secondary text-red-700" disabled={busy} onClick={() => {
          if (!window.confirm('ยกเลิกการเชื่อม Gmail ของร้านหรือไม่?')) return
          void run(async () => { await gmailAction(token, 'disconnect'); await status.refetch() })
        }}>ยกเลิกการเชื่อมต่อ</button>
      </div>
      <form key={JSON.stringify(connection)} className="space-y-3 border-t pt-3" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        const holidays = String(form.get('holidays') ?? '').split(',').map(date => date.trim()).filter(Boolean)
        if (holidays.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
          setError('ระบุวันหยุดเพิ่มเติมเป็น YYYY-MM-DD คั่นด้วยจุลภาค')
          return
        }
        void run(async () => {
          await gmailAction(token, 'settings', { settings: {
            enabled: form.has('enabled'), autoApprove: form.has('approve'),
            openDays: form.getAll('days').map(Number), holidays,
          } })
          await status.refetch()
          setNotice('บันทึกการตั้งค่าแล้ว')
        })
      }}>
        <label className="flex items-center gap-2"><input type="checkbox" name="enabled" defaultChecked={connection.enabled} /> นำเข้าอัตโนมัติทุกวัน</label>
        <label className="flex items-center gap-2"><input type="checkbox" name="approve" defaultChecked={connection.auto_approve} /> ยืนยันอัตโนมัติเมื่อยอดตรงและไม่มีข้อมูลของวันนั้น</label>
        <fieldset><legend>วันเปิดร้านสำหรับแจ้งเตือนรายงานขาด</legend>
          <div className="flex gap-3 flex-wrap">{days.map((d, i) => <label className="flex gap-1" key={d}>
            <input type="checkbox" name="days" value={i} defaultChecked={connection.open_days.includes(i)} /> {d}
          </label>)}</div>
        </fieldset>
        <label className="block max-w-md">วันหยุดเพิ่มเติม <input className="input" name="holidays" placeholder="2026-12-31, 2027-01-01" defaultValue={connection.holidays.join(', ')} /></label>
        <button className="btn-primary" disabled={busy}>บันทึกการตั้งค่า Gmail</button>
      </form>
    </>}
    {busy && <p role="status">กำลังดำเนินการ…</p>}
    {notice && <p role="status">{notice}</p>}
    {(error || status.error) && <p role="alert" className="text-red-700">{error || status.error?.message}</p>}
  </section>
}
