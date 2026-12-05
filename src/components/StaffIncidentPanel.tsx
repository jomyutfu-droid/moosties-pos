import { useState } from 'react'
import { useIncidentMutation, type Incident } from '@/hooks/useStaffIncidents'
import { formatBahtSymbol } from '@/lib/money'
import { explainSupabaseError } from '@/lib/errors'
import { bangkokDate } from '@/lib/dailyTea'
import type { AppUser } from '@/types'

const categories=['ทำผิดสูตร','ทำผิดเมนู','ลืมเปลี่ยนส่วนผสม','ลืมใส่ท็อปปิ้ง','จัดออเดอร์ผิด','วัตถุดิบเสียหาย','อื่น ๆ']
const labels:Record<string,string>={pending:'รอพิจารณา',shop:'ร้านรับผิดชอบ',warning:'ตักเตือน',approved:'อนุมัติหัก',void:'ยกเลิก'}
export function StaffIncidentPanel({users,incidents,week,loading,error}:{users:AppUser[];incidents:Incident[];week:string;loading:boolean;error:unknown}) {
 const mutation=useIncidentMutation()
 const [open,setOpen]=useState(false),[user,setUser]=useState(''),[date,setDate]=useState(bangkokDate()),[category,setCategory]=useState(categories[0]),[menu,setMenu]=useState(''),[detail,setDetail]=useState(''),[qty,setQty]=useState('1'),[cost,setCost]=useState('0')
 const [review,setReview]=useState<string|null>(null),[amount,setAmount]=useState(''),[consent,setConsent]=useState(''),[grounds,setGrounds]=useState(''),[confirmed,setConfirmed]=useState(false),[message,setMessage]=useState('')
 const [month,setMonth]=useState(bangkokDate().slice(0,7))
 const rows=incidents.filter(i=>i.incident_date.startsWith(month))
 const total=Number(qty)*Number(cost)
 async function save(){
  setMessage('')
  try{await mutation.mutateAsync({rpc:'record_staff_incident',args:{p_id:crypto.randomUUID(),p_user_id:user,p_date:date,p_category:category,p_menu:menu,p_detail:detail,p_quantity:Number(qty),p_loss:Math.round(total*100)/100}});setDetail('');setMenu('');setCost('0');setQty('1');setMonth(date.slice(0,7));setOpen(false)}
  catch(e){setMessage(explainSupabaseError(e,'บันทึกไม่สำเร็จ'))}
 }
 async function decide(id:string,status:string){
  setMessage('')
  try{await mutation.mutateAsync({rpc:'review_staff_incident',args:{p_id:id,p_status:status,p_deduction:status==='approved'?Number(amount):0,p_consent:status==='approved'?consent:null,p_grounds:status==='approved'?grounds:null,p_week:status==='approved'?week:null}});setReview(null)}
  catch(e){setMessage(explainSupabaseError(e,'บันทึกผลพิจารณาไม่สำเร็จ'))}
 }
 return <div className="rounded-xl border border-amber-200 p-3 space-y-3">
 <div className="flex flex-wrap justify-between items-center gap-2"><h3 className="font-semibold">ความผิดพลาดและค่าเสียหายพนักงาน</h3><button className="btn-primary" onClick={()=>setOpen(!open)}>{open?'ปิดฟอร์ม':'+ บันทึกความผิดพลาด'}</button></div>
 <p className="text-xs text-gray-500">ยอดเสียหายไม่ถูกหักค่าแรงอัตโนมัติ และไม่ตัดสต๊อกซ้ำ</p>
 {open&&<form className="space-y-2" onSubmit={e=>{e.preventDefault();void save()}}>
 <div className="grid sm:grid-cols-2 gap-2"><label>พนักงาน<select required className="input w-full" value={user} onChange={e=>setUser(e.target.value)}><option value="">เลือกพนักงาน</option>{users.filter(u=>u.role!=='owner'&&u.is_active).map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</select></label><label>วันที่<input required type="date" max={bangkokDate()} className="input w-full" value={date} onChange={e=>setDate(e.target.value)}/></label><label>ประเภท<select className="input w-full" value={category} onChange={e=>setCategory(e.target.value)}>{categories.map(c=><option key={c}>{c}</option>)}</select></label><label>เมนู / เลขออเดอร์<input className="input w-full" value={menu} onChange={e=>setMenu(e.target.value)}/></label><label>จำนวนแก้ว<input required type="number" min="1" max="1000" step="1" className="input w-full" value={qty} onChange={e=>setQty(e.target.value)}/></label><label>ต้นทุนเสียหายต่อแก้ว (บาท)<input required type="number" min="0" step=".01" className="input w-full" value={cost} onChange={e=>setCost(e.target.value)}/></label></div>
 <label>รายละเอียด<textarea required className="input w-full" value={detail} onChange={e=>setDetail(e.target.value)}/></label><p>ความเสียหายรวม <strong>{formatBahtSymbol(total||0)}</strong></p><button disabled={mutation.isPending} className="btn-primary">บันทึก</button></form>}
 <label>ประวัติเดือน <input type="month" className="input" value={month} onChange={e=>setMonth(e.target.value)}/></label>
 <p className="text-sm">รวม {rows.filter(i=>i.status!=='void').length} เหตุการณ์ · เสียหาย {formatBahtSymbol(rows.filter(i=>i.status!=='void').reduce((s,i)=>s+i.loss,0))}</p>
 {loading&&<p>กำลังโหลด…</p>}{!!error&&<p className="text-red-700">โหลดรายการไม่ได้ กรุณาลองใหม่</p>}
 {rows.map(i=><div key={i.id} className="border rounded-lg p-2 space-y-2 text-sm"><div className="flex justify-between gap-2"><strong>{users.find(u=>u.id===i.user_id)?.name??'พนักงาน'} · {i.incident_date}</strong><span>{labels[i.status]}</span></div><p>{i.category} · {i.menu} · {i.quantity} แก้ว · {formatBahtSymbol(i.loss)}</p><p className="whitespace-pre-wrap">{i.detail}</p>{i.status==='approved'&&<p>ยอดหัก {formatBahtSymbol(i.deduction)} · รอบ {i.payout_week} · เอกสาร {i.consent_ref}</p>}
 {i.status==='pending'&&<div className="flex flex-wrap gap-2">{[['warning','ตักเตือน'],['shop','ร้านรับผิดชอบ'],['void','ยกเลิกรายการ']].map(([s,l])=><button key={s} className="btn-secondary text-xs" disabled={mutation.isPending} onClick={()=>{if(window.confirm(l+'?'))void decide(i.id,s)}}>{l}</button>)}<button className="btn-secondary text-xs" onClick={()=>{setReview(i.id);setAmount('');setConsent('');setGrounds('');setConfirmed(false)}}>พิจารณาหักค่าเสียหาย</button></div>}
 {review===i.id&&i.status==='pending'&&<form className="bg-amber-50 p-3 rounded space-y-2" onSubmit={e=>{e.preventDefault();if(confirmed)void decide(i.id,'approved')}}><p>หักได้เฉพาะจงใจหรือประมาทเลินเล่ออย่างร้ายแรงและมีหนังสือยินยอมเฉพาะกรณี (มาตรา 76–77) รอบจ่ายปัจจุบัน {week}</p><label>เหตุ<select required className="input w-full" value={grounds} onChange={e=>setGrounds(e.target.value)}><option value="">เลือกเหตุ</option><option value="intentional">จงใจ</option><option value="gross_negligence">ประมาทเลินเล่ออย่างร้ายแรง</option></select></label><label>เลขอ้างอิงหนังสือยินยอมที่ลงนามแล้ว<input required className="input w-full" value={consent} onChange={e=>setConsent(e.target.value)}/></label><label>ยอดหักจริง (บาท)<input required type="number" min=".01" max={i.loss} step=".01" className="input w-full" value={amount} onChange={e=>setAmount(e.target.value)}/></label><label className="flex gap-2"><input required type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>ตรวจสอบข้อเท็จจริง เอกสารยินยอมและเพดานการหักรวมตามกฎหมายแล้ว</label><button className="btn-primary" disabled={!confirmed||mutation.isPending}>อนุมัติ</button> <button type="button" className="btn-secondary" onClick={()=>setReview(null)}>ปิด</button></form>}
 </div>)}
 {message&&<p role="alert" className="text-red-700">{message}</p>}
 </div>
}
