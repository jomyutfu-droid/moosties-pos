import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { supabase } from '@/lib/supabase'
import { getPinSessionToken } from '@/hooks/useAuth'
import { useSessionStore } from '@/store/session'

export type Incident = { id:string; user_id:string; incident_date:string; category:string; menu:string; detail:string; quantity:number; loss:number; status:string; deduction:number; payout_week:string|null; consent_ref:string|null }
export function useStaffIncidents(enabled:boolean) {
 const owner = useSessionStore(s => s.activeStaff?.id)
 return useQuery({queryKey:['staff-incidents',owner],enabled:enabled && !!owner,queryFn:async ():Promise<Incident[]>=>{
  const {data,error}=await supabase.rpc('get_staff_incidents',{p_token:getPinSessionToken()})
  if(error) throw error
  return (data??[]).map((r:Incident)=>({...r,loss:Number(r.loss),deduction:Number(r.deduction)}))
 }})
}
export function useIncidentMutation() {
 const qc=useQueryClient()
 return useMutation({mutationFn:async (p:{rpc:'record_staff_incident'|'review_staff_incident';args:Record<string,unknown>})=>{
 const {error}=await supabase.rpc(p.rpc,{...p.args,p_token:getPinSessionToken()})
 if(error) throw error
 },onSuccess:()=>qc.invalidateQueries({queryKey:['staff-incidents']})})
}
