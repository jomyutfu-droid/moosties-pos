create table public.staff_incidents (
 id uuid primary key default gen_random_uuid(),
 branch_id uuid references public.branches(id),
 user_id uuid not null references public.users(id),
 incident_date date not null,
 category text not null,
 menu text not null default '',
 detail text not null,
 quantity integer not null check(quantity between 1 and 1000),
 loss numeric(12,2) not null check(loss >= 0),
 status text not null default 'pending' check(status in ('pending','shop','warning','approved','void')),
 deduction numeric(12,2) not null default 0 check(deduction >= 0 and deduction <= loss),
 consent_ref text,
 grounds text,
 payout_week date,
 created_by uuid not null references public.users(id),
 created_at timestamptz not null default now(),
 reviewed_at timestamptz,
 reviewed_by uuid references public.users(id),
 check ((status='approved' and deduction>0 and consent_ref is not null and grounds in ('intentional','gross_negligence') and payout_week is not null) or (status<>'approved' and deduction=0))
);
alter table public.staff_incidents enable row level security;
revoke all on public.staff_incidents from public, anon, authenticated;
create index staff_incidents_branch_date_idx on public.staff_incidents(branch_id,incident_date);
create function public.get_staff_incidents(p_token text)
returns setof public.staff_incidents language plpgsql security definer set search_path=public,extensions as $$
declare o public.users;
begin
 select * into o from public.users where id=public.pin_session_user(p_token) and is_active and role='owner';
 if not found then raise exception 'owner access required'; end if;
 return query select i.* from public.staff_incidents i where i.branch_id is not distinct from o.branch_id order by incident_date desc, created_at desc;
end $$;
create function public.record_staff_incident(p_token text,p_id uuid,p_user_id uuid,p_date date,p_category text,p_menu text,p_detail text,p_quantity integer,p_loss numeric)
returns void language plpgsql security definer set search_path=public,extensions as $$
declare o public.users;
begin
 select * into o from public.users where id=public.pin_session_user(p_token) and is_active and role='owner';
 if not found then raise exception 'owner access required'; end if;
 if not exists(select 1 from public.users where id=p_user_id and role<>'owner' and branch_id is not distinct from o.branch_id) then raise exception 'employee not authorized'; end if;
 if p_date is null or p_date>timezone('Asia/Bangkok',now())::date or nullif(trim(p_detail),'') is null or nullif(trim(p_category),'') is null then raise exception 'invalid incident'; end if;
 insert into public.staff_incidents(id,branch_id,user_id,incident_date,category,menu,detail,quantity,loss,created_by)
 values(p_id,o.branch_id,p_user_id,p_date,left(p_category,100),left(coalesce(p_menu,''),200),left(p_detail,2000),p_quantity,p_loss,o.id);
 insert into public.audit_log(user_id,action,entity,entity_id) values(o.id,'record','staff_incidents',p_id);
end $$;
create function public.review_staff_incident(p_token text,p_id uuid,p_status text,p_deduction numeric,p_consent text,p_grounds text,p_week date)
returns void language plpgsql security definer set search_path=public,extensions as $$
declare o public.users; i public.staff_incidents; cap numeric; already numeric;
begin
 select * into o from public.users where id=public.pin_session_user(p_token) and is_active and role='owner';
 if not found then raise exception 'owner access required'; end if;
 select * into i from public.staff_incidents where id=p_id and branch_id is not distinct from o.branch_id for update;
 if not found or i.status<>'pending' then raise exception 'incident unavailable'; end if;
 if p_status is null or p_status not in ('shop','warning','approved','void') then raise exception 'invalid review'; end if;
 if p_status='approved' then
   if p_grounds is null or p_grounds not in ('intentional','gross_negligence') or nullif(trim(p_consent),'') is null or p_week is null or extract(isodow from p_week)<>1 or p_week<>date_trunc('week',timezone('Asia/Bangkok',now()))::date or p_deduction is null or p_deduction<=0 or p_deduction>i.loss then raise exception 'invalid deduction or missing consent'; end if;
   perform pg_advisory_xact_lock(hashtextextended(i.user_id::text,0));
   select count(distinct timezone('Asia/Bangkok',clock_in)::date)*35 into cap from public.time_logs where user_id=i.user_id and timezone('Asia/Bangkok',clock_in)::date between p_week and p_week+6;
   select coalesce(sum(deduction),0) into already from public.staff_incidents where user_id=i.user_id and payout_week=p_week and status='approved';
   if already+p_deduction>cap then raise exception 'ยอดหักรวมเกิน 10%% ของค่าแรงพื้นฐานที่บันทึกแล้ว'; end if;
 end if;
 update public.staff_incidents set status=p_status,deduction=case when p_status='approved' then p_deduction else 0 end,consent_ref=case when p_status='approved' then left(p_consent,500) end,grounds=case when p_status='approved' then p_grounds end,payout_week=case when p_status='approved' then p_week end,reviewed_by=o.id,reviewed_at=now() where id=p_id;
 insert into public.audit_log(user_id,action,entity,entity_id,detail_json) values(o.id,'review','staff_incidents',p_id,jsonb_build_object('status',p_status,'deduction',p_deduction));
end $$;
revoke all on function public.get_staff_incidents(text),public.record_staff_incident(text,uuid,uuid,date,text,text,text,integer,numeric),public.review_staff_incident(text,uuid,text,numeric,text,text,date) from public;
grant execute on function public.get_staff_incidents(text),public.record_staff_incident(text,uuid,uuid,date,text,text,text,integer,numeric),public.review_staff_incident(text,uuid,text,numeric,text,text,date) to anon,authenticated;
