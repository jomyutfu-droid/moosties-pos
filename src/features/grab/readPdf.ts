import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { grabTextRows, maxPdfBytes, parseGrabRows } from './parseReport'

export async function readGrabPdf(file: File) {
  if (!file.size || file.size > maxPdfBytes) throw new Error('รองรับ PDF ขนาดไม่เกิน 1 MB')
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') throw new Error('กรุณาเลือกไฟล์ PDF')
  const sha = await crypto.subtle.digest('SHA-256', bytes)
  const hash = [...new Uint8Array(sha)].map(b => b.toString(16).padStart(2, '0')).join('')
  const pdf = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error('เปิดไฟล์ไม่ได้'))
    reader.readAsDataURL(file)
  })
  GlobalWorkerOptions.workerSrc = workerUrl
  const doc = getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false })
  try {
    const document = await doc.promise
    if (document.numPages > 25) throw new Error('รายงานมีมากกว่า 25 หน้า')
    const rows = []
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i)
      const text = await page.getTextContent()
      rows.push(...grabTextRows(text.items.filter(item => 'str' in item)))
    }
    return { name: file.name, hash, pdf, report: parseGrabRows(rows) }
  } catch (error) {
    return { name: file.name, hash, pdf, error: error instanceof Error ? error.message : 'อ่าน PDF ไม่สำเร็จ' }
  } finally {
    await doc.destroy()
  }
}
