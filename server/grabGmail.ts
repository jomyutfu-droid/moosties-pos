import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { grabTextRows, maxPdfBytes, parseGrabRows } from '../src/features/grab/parseReport.js'

const sender = 'no-reply@grab.com'
const scope = 'https://www.googleapis.com/auth/gmail.readonly'
const cookieName = 'moosties-grab-oauth'
const callback = '/api/grab-gmail?action=callback'
const mailBase = 'https://gmail.googleapis.com/gmail/v1/users/me'
export const appOrigin = 'https://moosties-pos.vercel.app'

export interface GmailConfig {
  owner_id: string
  email: string
  encrypted_token: string
  enabled: boolean
  auto_approve: boolean
  last_sync_at: string | null
}

interface MailPart {
  filename?: string
  mimeType?: string
  headers?: { name: string; value: string }[]
  body?: { attachmentId?: string; data?: string; size?: number }
  parts?: MailPart[]
}

function oauthConfig() {
  const clientId = process.env.GRAB_GOOGLE_CLIENT_ID
  const secret = process.env.GRAB_GOOGLE_CLIENT_SECRET
  const workerSecret = process.env.GRAB_WORKER_SECRET
  const mailbox = process.env.GRAB_GMAIL_ACCOUNT
  const merchant = process.env.GRAB_MERCHANT_ID
  if (!clientId || !secret || !workerSecret || workerSecret.length < 40 || !mailbox || !merchant || !/^[A-Z0-9-]+$/.test(merchant)) return null
  return { clientId, secret, workerSecret, mailbox, merchant }
}

export function gmailConfigured() { return Boolean(oauthConfig()) }

function settings() {
  const config = oauthConfig()
  if (!config) throw new Error('ยังไม่ได้ตั้งค่าการเชื่อมต่อ Google สำหรับร้าน')
  return config
}

function encryptionKey() {
  return createHash('sha256').update('moosties-grab-gmail-v1:').update(settings().workerSecret).digest()
}
function seal(value: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}
function unseal(value: string) {
  const data = Buffer.from(value, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), data.subarray(0, 12))
  decipher.setAuthTag(data.subarray(-16))
  return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8')
}

export async function supabaseRpc<T>(name: string, data: object, bearer?: string): Promise<T> {
  const url = process.env.VITE_SUPABASE_URL
  const key = process.env.VITE_SUPABASE_ANON_KEY
  if (!url || !key) throw new Error('ระบบฐานข้อมูลยังตั้งค่าไม่ครบ')
  const res = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: key, authorization: bearer ?? `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(12000),
  })
  const result = await res.json()
  if (!res.ok) {
    const message = (result as { message?: string } | null)?.message
    throw new Error(message || 'ติดต่อระบบฐานข้อมูลไม่สำเร็จ')
  }
  return result as T
}
export const worker = <T>(action: string, data: object = {}) =>
  supabaseRpc<T>('grab_gmail_worker', { p_secret: settings().workerSecret, p_action: action, p_data: data })

export function startOAuth(ownerId: string) {
  const config = settings()
  const verifier = randomBytes(48).toString('base64url')
  const nonce = randomBytes(32).toString('base64url')
  const state = seal(JSON.stringify({ ownerId, nonce, verifier, expires: Date.now() + 600_000 }))
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id: config.clientId, response_type: 'code', scope, redirect_uri: appOrigin + callback,
    access_type: 'offline', prompt: 'consent', login_hint: config.mailbox, state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString()
  return { url: url.toString(), cookie: `${cookieName}=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/api/grab-gmail; Max-Age=600` }
}

export async function finishOAuth(code: string, state: string, cookie: string) {
  const config = settings()
  const { ownerId, nonce, verifier, expires } = JSON.parse(unseal(state))
  const expected = Buffer.from(String(nonce))
  const found = Buffer.from(cookie.split(';').map(s => s.trim()).find(s => s.startsWith(`${cookieName}=`))?.split('=')[1] ?? '')
  if (Date.now() > expires || found.length !== expected.length || !timingSafeEqual(found, expected)) {
    throw new Error('คำขอเชื่อมต่อหมดอายุ')
  }
  const tokens = await googleToken({ code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: appOrigin + callback })
  if (!tokens.refresh_token) throw new Error('Google ไม่ได้อนุญาตการเชื่อมต่อเบื้องหลัง')
  const profile = await gmail<{ emailAddress: string }>(tokens.access_token, '/profile')
  if (profile.emailAddress.toLowerCase() !== config.mailbox.toLowerCase()) throw new Error('เลือกบัญชี Gmail ที่กำหนดให้ร้าน')
  await worker('connect', { ownerId, email: profile.emailAddress, ciphertext: seal(tokens.refresh_token) })
}

async function googleToken(data: Record<string, string>) {
  const config = settings()
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.secret, ...data }),
    signal: AbortSignal.timeout(12000),
  })
  if (!res.ok) throw new Error('Google ไม่อนุญาต กรุณาเชื่อม Gmail ใหม่')
  return await res.json() as { access_token: string; refresh_token?: string }
}

async function gmail<T>(accessToken: string, path: string) {
  const res = await fetch(mailBase + path, {
    headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error('อ่านรายงานจาก Gmail ไม่สำเร็จ')
  return await res.json() as T
}

export async function disconnectGmail(ownerId: string) {
  const cfg = await worker<GmailConfig>('credential', { ownerId })
  const res = await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST', body: new URLSearchParams({ token: unseal(cfg.encrypted_token) }),
    signal: AbortSignal.timeout(12000),
  })
  if (!res.ok && res.status !== 400) throw new Error('ยกเลิกสิทธิ์ Google ไม่สำเร็จ กรุณาลองอีกครั้ง')
  await worker('disconnect', { ownerId })
}

function flatten(part: MailPart): MailPart[] {
  return [part, ...(part.parts ?? []).flatMap(flatten)]
}

export function relativeDate(days: number, from?: string) {
  const date = from ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const d = new Date(`${date}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

async function parseAttachment(name: string, data: string) {
  const bytes = Buffer.from(data, 'base64url')
  if (bytes.length > maxPdfBytes || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return null
  const pdf = bytes.toString('base64')
  const { DOMMatrix, ImageData, Path2D } = await import('@napi-rs/canvas')
  const primitives = { DOMMatrix, ImageData, Path2D }
  for (const [name, implementation] of Object.entries(primitives)) {
    if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value: implementation, configurable: true })
  }
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const doc = getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false, useSystemFonts: false })
  try {
    const document = await doc.promise
    if (document.numPages > 25) throw new Error('รายงานมีมากกว่า 25 หน้า')
    const rows = []
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i)
      rows.push(...grabTextRows((await page.getTextContent()).items.filter(item => 'str' in item)))
    }
    return { name, pdf, report: parseGrabRows(rows) }
  } catch (error) {
    return { name, pdf, error: error instanceof Error ? error.message : 'อ่าน PDF ไม่สำเร็จ' }
  } finally { await doc.destroy() }
}

export async function syncGmail(ownerId: string, from: string, to: string, scheduled = false) {
  const config = settings()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
      relativeDate(0, from) !== from || relativeDate(0, to) !== to || from > to || to > relativeDate(0) || to > relativeDate(30, from)) {
    throw new Error('เลือกช่วงวันที่ขายไม่เกิน 31 วัน และไม่เกินวันนี้')
  }
  const cfg = await worker<GmailConfig>('credential', { ownerId })
  if (scheduled && !cfg.enabled) return { imported: 0, duplicates: 0, failed: 0, missing: [] }
  try {
    const { access_token: token } = await googleToken({ refresh_token: unseal(cfg.encrypted_token), grant_type: 'refresh_token' })
    const query = `from:${sender} subject:"สรุปยอดขายสำหรับคำสั่งซื้อ" subject:GrabFood has:attachment filename:pdf after:${relativeDate(-1, from).replaceAll('-', '/')} before:${relativeDate(3, to).replaceAll('-', '/')}`
    const results = { imported: 0, duplicates: 0, failed: 0, missing: [] as string[] }
    let pageToken: string | undefined
    do {
      const search = new URLSearchParams({ q: query, maxResults: '100', ...(pageToken && { pageToken }) })
      const list = await gmail<{ messages?: { id: string }[]; nextPageToken?: string }>(token, '/messages?' + search)
      for (const { id } of list.messages ?? []) {
        const { payload } = await gmail<{ payload: MailPart }>(token, '/messages/' + encodeURIComponent(id) + '?format=full')
        const email = payload.headers?.find(h => h.name.toLowerCase() === 'from')?.value ?? ''
        if (email.toLowerCase() !== sender && !email.toLowerCase().endsWith(`<${sender}>`)) continue
        const authentication = payload.headers?.find(h => h.name.toLowerCase() === 'authentication-results' &&
          /^mx[.]google[.]com;/i.test(h.value))?.value ?? ''
        const verifiedSender = /dmarc=pass[^;]*\bheader[.]from=grab[.]com(?:[;\s]|$)/i.test(authentication)
        for (const part of flatten(payload)) {
          const name = part.filename ?? ''
          const match = name.match(new RegExp(`^3-${config.merchant}-([0-9]{4})([0-9]{2})([0-9]{2})[.]pdf$`, 'i'))
          if (!match || !part.body || (part.body.size ?? 0) > maxPdfBytes) continue
          const day = match.slice(1).join('-')
          if (day < from || day > to) continue
          const attachment = part.body.attachmentId
            ? await gmail<{ data: string }>(token, `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`)
            : part.body
          if (!attachment.data) continue
          const file = await parseAttachment(name, attachment.data)
          if (!file) { results.failed++; continue }
          if (file.report && (file.report.saleDate < from || file.report.saleDate > to)) continue
          const result = await worker<{ duplicate: boolean }>('import', { ownerId, file, verifiedSender })
          if (result.duplicate) results.duplicates++
          else if (file.error) results.failed++
          else results.imported++
        }
      }
      pageToken = list.nextPageToken
    } while (pageToken)
    results.missing = await worker<string[]>('missing', { ownerId, date: relativeDate(-1) })
    const notes = [
      ...(results.failed ? [`อ่าน PDF ไม่สำเร็จ ${results.failed} ฉบับ`] : []),
      ...(results.missing.length ? ['ยังไม่พบรายงานวันที่ ' + results.missing.join(', ')] : []),
    ]
    await worker('result', { ownerId, error: notes.join(' · ') || null })
    return results
  } catch (error) {
    await worker('result', { ownerId, error: error instanceof Error ? error.message : 'นำเข้าไม่สำเร็จ' })
    throw error
  }
}
