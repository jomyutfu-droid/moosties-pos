create table private.grab_reports (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid references public.branches(id),
  filename text not null,
  digest text not null,
  pdf bytea not null,
  reported_date date,
  report jsonb,
  source text not null default 'upload' check (source in ('upload','gmail')),
  status text not null check (status in ('pending','failed','approved','superseded','void')),
  parse_error text,
  received_date date,
  received_amount numeric(14,2) check (received_amount >= 0),
  reconciliation_note text not null default '',
  reconciliation_review boolean not null default false,
  reclaim_ads_vat boolean not null default false,
  imported_by uuid not null references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((received_date is null) = (received_amount is null)),
  check (length(pdf) between 5 and 1000000)
);

create unique index grab_report_digest on private.grab_reports (branch_id, digest) nulls not distinct;
create unique index grab_one_approved_report on private.grab_reports (branch_id, reported_date) nulls not distinct where status = 'approved';
create index grab_report_date on private.grab_reports (branch_id, reported_date);

create table private.grab_report_audit (
  id bigint generated always as identity primary key,
  report_id uuid not null references private.grab_reports(id),
  actor uuid not null references public.users(id),
  action text not null,
  changed_at timestamptz not null default clock_timestamp(),
  before_data jsonb,
  after_data jsonb
);

alter table private.grab_reports enable row level security;
alter table private.grab_report_audit enable row level security;
revoke all on private.grab_reports, private.grab_report_audit from public, anon, authenticated;

create function private.grab_report_action(p_token text, p_action text, p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid; v_branch uuid; v_id uuid; v_before private.grab_reports; v_after private.grab_reports;
  v_previous private.grab_reports; v_manual private.shop_budget_entries; v_day date;
  v_pdf bytea; v_digest text; v_report jsonb; v_totals jsonb; v_error text;
  v_net numeric; v_fees numeric; v_compare jsonb; v_from date; v_to date;
begin
  v_actor := public.pin_session_user(p_token);
  select branch_id into v_branch from public.users where id = v_actor and is_active and role = 'owner';
  if auth.uid() is null or not found then raise insufficient_privilege using message = 'เฉพาะเจ้าของร้าน'; end if;

  if p_action in ('list','budget') then
    v_from := (p_data->>'from')::date; v_to := (p_data->>'to')::date;
    if v_from is null or v_to is null or v_to < v_from or v_to-v_from > 366 then
      raise exception 'กรุณาเลือกช่วงวันที่ไม่เกิน 367 วัน';
    end if;
    return coalesce((
      select jsonb_agg(to_jsonb(r) - 'pdf' - 'digest' order by r.reported_date desc nulls first, r.created_at desc)
      from private.grab_reports r
      where r.branch_id is not distinct from v_branch
      and ((r.reported_date between v_from and v_to)
        or (p_action = 'list' and r.reported_date is null and (r.created_at at time zone 'Asia/Bangkok')::date between v_from and v_to))
      and (p_action = 'list' or r.status = 'approved')
    ), '[]'::jsonb);
  end if;

  if p_action = 'upload' then
    if length(coalesce(p_data->>'pdf','')) > 1333340 then raise exception 'ไฟล์เกิน 1 MB'; end if;
    v_pdf := decode(coalesce(p_data->>'pdf',''), 'base64');
    if substring(v_pdf from 1 for 5) <> convert_to('%PDF-', 'UTF8') or length(v_pdf) > 1000000 then
      raise exception 'ไฟล์ PDF ไม่ถูกต้อง';
    end if;
    v_digest := encode(extensions.digest(v_pdf, 'sha256'), 'hex');
    v_report := p_data->'report';
    v_error := left(nullif(p_data->>'error',''), 500);
    if v_error is null then
      v_day := (v_report->>'saleDate')::date;
      v_totals := v_report->'totals';
      if v_day is null or v_day > (now() at time zone 'Asia/Bangkok')::date
        or jsonb_typeof(v_report->'orders') is distinct from 'array'
        or jsonb_typeof(v_report->'warnings') is distinct from 'array'
        or jsonb_typeof(v_totals) is distinct from 'object'
        or (v_report->>'ordersCount')::int not between 0 and 10000
        or (v_totals->>'sales')::int is null or (v_totals->>'payout')::int is null then
        raise exception 'ข้อมูลสรุป Grab ไม่ครบหรือวันที่ขายไม่ถูกต้อง';
      end if;
      v_net := (v_totals->>'sales')::int + coalesce((v_totals->>'merchantPromo')::int,0) + coalesce((v_totals->>'service')::int,0);
      select -coalesce(sum((v_totals->>key)::int),0) into v_fees
      from unnest(array['commission','delivery','ads','otherFees','adjustment','refund','recovery']) key;
      if (v_report->>'netSales')::numeric is distinct from v_net or (v_report->>'fees')::numeric is distinct from v_fees then
        raise exception 'ยอดคำนวณไม่ตรงกับข้อมูลรายงาน';
      end if;
      if v_net - v_fees + coalesce((v_totals->>'customerVat')::int,0) + coalesce((v_totals->>'grabPromo')::int,0)
        <> (v_totals->>'payout')::int
        or jsonb_array_length(v_report->'orders') is distinct from (v_report->>'ordersCount')::int then
        v_report := jsonb_set(v_report, '{warnings}', (v_report->'warnings') || jsonb_build_array('ผลตรวจสอบยอดหรือจำนวนออเดอร์ไม่ตรง'));
      end if;
    end if;

    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(coalesce(v_branch::text,'') || ':grab:' || coalesce(v_day::text,v_digest),83));
    select * into v_before from private.grab_reports r where r.branch_id is not distinct from v_branch
      and (r.digest = v_digest or (v_day is not null and r.reported_date = v_day and r.report = v_report))
    order by r.created_at limit 1;
    if found then
      insert into private.grab_report_audit(report_id,actor,action) values (v_before.id,v_actor,'duplicate');
      return jsonb_build_object('id',v_before.id,'duplicate',true);
    end if;

    insert into private.grab_reports(branch_id, filename, digest, pdf, reported_date, report, status, parse_error, imported_by)
    values (v_branch,left(coalesce(p_data->>'name','Grab.pdf'),200),v_digest,v_pdf,v_day,v_report,
      case when v_error is null then 'pending' else 'failed' end,v_error,v_actor)
      returning * into v_after;
    insert into private.grab_report_audit(report_id,actor,action,after_data)
      values(v_after.id,v_actor,'upload',to_jsonb(v_after)-'pdf'-'digest');
    return jsonb_build_object('id',v_after.id,'duplicate',false);
  end if;

  v_id := (p_data->>'id')::uuid;
  select * into v_before from private.grab_reports where id = v_id and branch_id is not distinct from v_branch;
  if not found then raise insufficient_privilege using message = 'ไม่พบรายงานในร้านนี้'; end if;
  if p_action = 'pdf' then
    return jsonb_build_object('pdf',encode(v_before.pdf,'base64'),'filename',v_before.filename);
  elsif p_action = 'history' then
    return coalesce((select jsonb_agg(to_jsonb(a) || jsonb_build_object('actor_name',u.name) order by a.changed_at desc)
      from private.grab_report_audit a join public.users u on u.id = a.actor where a.report_id = v_id), '[]'::jsonb);
  end if;

  v_day := v_before.reported_date;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(coalesce(v_branch::text,'') || ':grab:' || coalesce(v_day::text,v_before.digest),83));
  select * into v_before from private.grab_reports where id = v_id for update;
  select * into v_previous from private.grab_reports where branch_id is not distinct from v_branch and reported_date = v_day and status = 'approved';
  select * into v_manual from private.shop_budget_entries where branch_id is not distinct from v_branch
    and entry_date = v_day and kind = 'platform' and category = 'grab' and not voided for update;
  v_compare := jsonb_build_object(
    'approved', case when v_previous.id is not null then to_jsonb(v_previous)-'pdf'-'digest' end,
    'manual', case when v_manual.id is not null then to_jsonb(v_manual)-'receipt' end);
  if p_action = 'compare' then return v_compare; end if;
  if v_before.updated_at is distinct from (p_data->>'updated_at')::timestamptz then
    raise exception 'รายการเปลี่ยนแล้ว กรุณาโหลดข้อมูลใหม่';
  end if;

  if p_action = 'approve' then
    if v_before.status not in ('pending','superseded','void') or v_before.report is null
      or jsonb_array_length(v_before.report->'warnings') > 0 then
      raise exception 'ยังยืนยันรายงานนี้ไม่ได้ กรุณาตรวจไฟล์หรือบันทึกยอดด้วยตนเอง';
    end if;
    if v_previous.id is distinct from (p_data->>'previous_id')::uuid
      or v_manual.updated_at is distinct from (p_data->>'manual_updated_at')::timestamptz then
      raise exception 'ยอดเดิมเปลี่ยนแล้ว กรุณาเปรียบเทียบอีกครั้ง';
    end if;
    if v_previous.id is not null then
      update private.grab_reports set status = 'superseded', updated_at = clock_timestamp() where id = v_previous.id;
      insert into private.grab_report_audit(report_id,actor,action,before_data,after_data)
      values(v_previous.id,v_actor,'superseded',to_jsonb(v_previous)-'pdf'-'digest',jsonb_build_object('replacement',v_id));
    end if;
    update private.grab_reports set status = 'approved', updated_at = clock_timestamp(),
      received_date = coalesce(v_before.received_date,v_previous.received_date),
      received_amount = coalesce(v_before.received_amount,v_previous.received_amount),
      reconciliation_note = case when v_before.received_date is null and v_previous.received_date is not null
        then v_previous.reconciliation_note else v_before.reconciliation_note end,
      reconciliation_review = v_before.reconciliation_review or v_previous.received_date is not null
      where id = v_id returning * into v_after;
  elsif p_action = 'void' then
    if v_before.status not in ('approved','pending') then raise exception 'ยกเลิกรายงานนี้ไม่ได้'; end if;
    update private.grab_reports set status = 'void', updated_at = clock_timestamp()
      where id = v_id returning * into v_after;
  elsif p_action = 'vat' then
    if v_before.status <> 'approved' or (v_before.report->>'adsVat')::numeric is null then
      raise exception 'รายงานนี้ไม่มี VAT ค่าโฆษณาที่แยกไว้';
    end if;
    update private.grab_reports set reclaim_ads_vat = coalesce((p_data->>'reclaim')::boolean,false), updated_at = clock_timestamp()
      where id = v_id returning * into v_after;
  elsif p_action = 'reconcile' then
    if v_before.status <> 'approved' then raise exception 'ยืนยันรายงานก่อนบันทึกเงินรับ'; end if;
    if (p_data->>'date')::date > (now() at time zone 'Asia/Bangkok')::date then raise exception 'วันที่รับเงินจริงอยู่ในอนาคต'; end if;
    update private.grab_reports set received_date = (p_data->>'date')::date,
      received_amount = (p_data->>'amount')::numeric(14,2), reconciliation_note = left(coalesce(p_data->>'note',''),1000),
      reconciliation_review = coalesce((p_data->>'review')::boolean,false), updated_at = clock_timestamp()
      where id = v_id returning * into v_after;
  else
    raise exception 'คำสั่งไม่ถูกต้อง';
  end if;
  insert into private.grab_report_audit(report_id,actor,action,before_data,after_data)
    values(v_id,v_actor,p_action,to_jsonb(v_before)-'pdf'-'digest',to_jsonb(v_after)-'pdf'-'digest');
  return to_jsonb(v_after)-'pdf'-'digest';
end;
$$;

create function public.grab_report_action(p_token text, p_action text, p_data jsonb default '{}'::jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.grab_report_action(p_token,p_action,p_data);
$$;
revoke all on function private.grab_report_action(text,text,jsonb), public.grab_report_action(text,text,jsonb) from public,anon;
grant execute on function private.grab_report_action(text,text,jsonb), public.grab_report_action(text,text,jsonb) to authenticated;
