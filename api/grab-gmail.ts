import { z } from 'zod'
import { timingSafeEqual } from 'node:crypto'
import { appOrigin, disconnectGmail, finishOAuth, gmailConfigured, relativeDate, startOAuth, supabaseRpc, syncGmail, worker } from '../server/grabGmail.js'

const payload = z.object({
  token: z.string().min(20).max(256),
  from: z.string().optional(),
  to: z.string().optional(),
  settings: z.object({
    enabled: z.boolean(), autoApprove: z.boolean(),
    openDays: z.array(z.number().int().min(0).max(6)).max(7),
    holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(52),
  }).optional(),
})

export const config = { maxDuration: 60 }

function safeCron(value: string | null) {
  const key = process.env.CRON_SECRET
  if (!key || !value) return false
  const expected = Buffer.from('Bearer ' + key)
  const supplied = Buffer.from(value)
  return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const action = url.searchParams.get('action')
    const auth = req.headers.get('authorization')
    const json = (data: unknown, status = 200, headers?: Record<string, string>) =>
      Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } })

    if (req.method === 'GET' && action === 'callback') {
      let result = 'connected'
      try {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        if (!code || !state) throw new Error('OAuth consent missing')
        await finishOAuth(code, state, req.headers.get('cookie') ?? '')
      } catch { result = 'error' }
      return new Response(null, { status: 303, headers: {
        location: `${appOrigin}/grab-reports?gmail=${result}`, 'cache-control': 'no-store',
        'set-cookie': 'moosties-grab-oauth=; Secure; HttpOnly; SameSite=Lax; Path=/api/grab-gmail; Max-Age=0',
      } })
    }

    if (req.method === 'GET' && action === 'cron') {
      if (!safeCron(auth)) return json({ error: 'Not authorized' }, 401)
      if (!gmailConfigured()) return json({ configured: false })
      try {
        const owners = await worker<string[]>('scheduled')
        const results = await Promise.allSettled(owners.map(id => syncGmail(id, relativeDate(-7), relativeDate(0), true)))
        const failures = results.filter(r => r.status === 'rejected').length
        return json({ connections: owners.length, failures }, failures ? 502 : 200)
      } catch { return json({ error: 'Scheduled import failed' }, 502) }
    }

    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
    if (!auth?.startsWith('Bearer ') || req.headers.get('origin') !== appOrigin) return json({ error: 'Not authorized' }, 401)
    let body
    try { body = payload.parse(await req.json()) } catch { return json({ error: 'ข้อมูลคำขอไม่ถูกต้อง' }, 400) }
    let owner
    try {
      owner = await supabaseRpc<{ ownerId: string; connection: object | null }>('grab_gmail_owner', {
        p_token: body.token, p_action: 'status', p_data: {},
      }, auth)
    } catch { return json({ error: 'เฉพาะเจ้าของร้าน' }, 403) }
    if (action === 'status') return json({ ...owner, configured: gmailConfigured() })
    if (!gmailConfigured()) return json({ error: 'ยังไม่ได้ตั้งค่าการเชื่อมต่อ Google สำหรับร้าน' }, 503)
    try {
      if (action === 'connect') {
        const start = startOAuth(owner.ownerId)
        return json({ url: start.url }, 200, { 'set-cookie': start.cookie })
      }
      if (action === 'disconnect') {
        await disconnectGmail(owner.ownerId)
        return json({ connection: null })
      }
      if (action === 'sync' && body.from && body.to) return json(await syncGmail(owner.ownerId, body.from, body.to))
      if (action === 'settings' && body.settings) return json(await supabaseRpc('grab_gmail_owner', {
        p_token: body.token, p_action: 'settings', p_data: body.settings,
      }, auth))
      return json({ error: 'ไม่พบคำสั่ง' }, 404)
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : 'ดำเนินการไม่สำเร็จ' }, 400)
    }
  },
}
