-- Apply after the web release has switched to the PIN-scoped sale and queue endpoints.
revoke all on table public.orders, public.order_items, public.payments,
  public.staff_rewards, public.audit_log from public, anon, authenticated;
revoke execute on function public.submit_order(uuid,uuid,uuid,text,numeric,numeric,numeric,numeric,text,jsonb,jsonb,jsonb),
  public.void_order(uuid,uuid) from public, anon, authenticated;

-- Keep each operator's own shift and incentive history available.
CREATE OR REPLACE FUNCTION public.get_time_logs_report(p_token text, p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS TABLE(id uuid, user_id uuid, clock_in timestamp with time zone, clock_out timestamp with time zone, note text, created_at timestamp with time zone, user_name text, hourly_wage numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_role text;
begin
  select u.role::text into v_role from public.users u
  where u.id = public.pin_session_user(p_token);
  if v_role is distinct from 'owner' then raise insufficient_privilege using message = 'owner access required'; end if;
  return query select t.id,t.user_id,t.clock_in,t.clock_out,t.note,t.created_at,
    u.name,u.hourly_wage from public.time_logs t join public.users u on u.id=t.user_id
    where t.clock_in >= p_from and t.clock_in <= p_to order by t.clock_in;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_overtime_requests(p_token text, p_status text DEFAULT NULL::text, p_from timestamp with time zone DEFAULT NULL::timestamp with time zone, p_to timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(id uuid, time_log_id uuid, user_id uuid, user_name text, ot_start timestamp with time zone, ot_end timestamp with time zone, minutes integer, hourly_wage numeric, amount numeric, status text, requested_at timestamp with time zone, reviewed_at timestamp with time zone, reviewer_name text, note text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_role text;
begin
  select u.role::text into v_role from public.users u
  where u.id = public.pin_session_user(p_token);
  if v_role is distinct from 'owner' then raise insufficient_privilege using message = 'owner access required'; end if;
  return query
    select o.id, o.time_log_id, o.user_id, u.name, o.ot_start, o.ot_end,
      o.minutes, o.hourly_wage, o.amount, o.status, o.requested_at,
      o.reviewed_at, r.name, o.note
    from public.overtime_requests o
    join public.users u on u.id = o.user_id
    left join public.users r on r.id = o.reviewed_by
    where (p_status is null or o.status = p_status)
      and (p_from is null or o.ot_start >= p_from)
      and (p_to is null or o.ot_start <= p_to)
    order by o.requested_at desc;
end;
$function$;

CREATE OR REPLACE FUNCTION public.review_overtime_request(p_token text, p_id uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_reviewer uuid; v_status text;
begin
  v_reviewer := public.pin_session_user(p_token);
  if v_reviewer is null then raise exception 'session expired'; end if;
  if (select role::text from public.users where id = v_reviewer) is distinct from 'owner' then
    raise insufficient_privilege using message = 'owner access required';
  end if;
  if p_status not in ('approved','rejected') then raise exception 'invalid status'; end if;
  update public.overtime_requests
    set status = p_status, reviewed_by = v_reviewer, reviewed_at = now()
    where id = p_id and status = 'pending';
  if not found then raise exception 'request is not pending or not found'; end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_cash_session_summary(p_token text, p_limit integer DEFAULT 20)
 RETURNS TABLE(id uuid, branch_id uuid, user_id uuid, user_name text, opened_at timestamp with time zone, opening_cash numeric, closed_at timestamp with time zone, counted_cash numeric, expected_cash numeric, variance numeric, note text, cash_sales numeric, cash_in numeric, cash_out numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  v_user_id uuid;
  v_role text;
  v_branch_id uuid;
begin
  v_user_id := public.pin_session_user(p_token);
  if v_user_id is null then raise exception 'session expired'; end if;

  select u.role::text, u.branch_id into v_role, v_branch_id
  from public.users u
  where u.id = v_user_id and u.is_active = true;
  if not found then raise exception 'user not found or inactive'; end if;

  return query
  select
    cs.id,
    cs.branch_id,
    cs.user_id,
    u.name,
    cs.opened_at,
    cs.opening_cash,
    cs.closed_at,
    cs.counted_cash,
    case
      when cs.closed_at is null then round(cs.opening_cash + s.cash_sales + m.cash_in - m.cash_out, 2)
      else coalesce(cs.expected_cash, round(cs.opening_cash + s.cash_sales + m.cash_in - m.cash_out, 2))
    end,
    cs.variance,
    cs.note,
    s.cash_sales,
    m.cash_in,
    m.cash_out
  from public.cash_sessions cs
  join public.users u on u.id = cs.user_id
  left join lateral (
    select round(coalesce(sum(p.amount), 0), 2) as cash_sales
    from public.payments p
    join public.orders o on o.id = p.order_id
    where p.method = 'cash'
      and o.status = 'paid'
      and o.user_id = cs.user_id
      and o.created_at >= cs.opened_at
      and o.created_at <= coalesce(cs.closed_at, now())
  ) s on true
  left join lateral (
    select
      round(coalesce(sum(cm.amount) filter (where cm.type = 'cash_in'), 0), 2) as cash_in,
      round(coalesce(sum(cm.amount) filter (where cm.type = 'cash_out'), 0), 2) as cash_out
    from public.cash_movements cm
    where cm.session_id = cs.id
  ) m on true
  where cs.user_id = v_user_id
     or (v_role = 'owner' and cs.branch_id is not distinct from v_branch_id)
  order by cs.opened_at desc
  limit least(greatest(coalesce(p_limit, 20), 1), 100);
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_cash_movements(p_token text, p_session_id uuid)
 RETURNS TABLE(id uuid, session_id uuid, user_id uuid, type text, amount numeric, note text, created_at timestamp with time zone, user_name text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  v_user_id uuid;
  v_role text;
  v_branch_id uuid;
  v_session_branch uuid;
begin
  v_user_id := public.pin_session_user(p_token);
  if v_user_id is null then raise exception 'session expired'; end if;

  select u.role::text, u.branch_id into v_role, v_branch_id
  from public.users u
  where u.id = v_user_id and u.is_active = true;
  if not found then raise exception 'user not found or inactive'; end if;

  select cs.branch_id into v_session_branch
  from public.cash_sessions cs
  where cs.id = p_session_id;
  if not found then raise exception 'cash session not found'; end if;

  if v_role is distinct from 'owner'
     and not exists (
       select 1 from public.cash_sessions cs
       where cs.id = p_session_id and cs.user_id = v_user_id
     ) then
    raise exception 'not authorized';
  end if;
  if v_role = 'owner'
     and v_session_branch is distinct from v_branch_id then
    raise exception 'not authorized';
  end if;

  return query
  select cm.id, cm.session_id, cm.user_id, cm.type, cm.amount, cm.note,
    cm.created_at, u.name
  from public.cash_movements cm
  join public.users u on u.id = cm.user_id
  where cm.session_id = p_session_id
  order by cm.created_at desc;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_staff_rewards(p_token text, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date, p_status text DEFAULT NULL::text)
 RETURNS TABLE(id uuid, branch_id uuid, user_id uuid, user_name text, reward_date date, reward_type text, quantity integer, amount numeric, status text, details_json jsonb, requested_by uuid, reviewed_by uuid, reviewed_at timestamp with time zone, paid_by uuid, paid_at timestamp with time zone, created_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare v_user_id uuid; v_role text; v_branch_id uuid;
begin
  v_user_id := public.pin_session_user(p_token);
  if v_user_id is null then raise exception 'session expired'; end if;
  select u.role::text, u.branch_id into v_role, v_branch_id from public.users u where u.id = v_user_id and u.is_active = true;
  if not found then raise exception 'user not found or inactive'; end if;
  if p_status is not null and p_status not in ('pending', 'approved', 'rejected', 'paid') then raise exception 'invalid reward status'; end if;
  return query
  select r.id, r.branch_id, r.user_id, u.name, r.reward_date, r.reward_type, r.quantity, r.amount, r.status, r.details_json, r.requested_by, r.reviewed_by, r.reviewed_at, r.paid_by, r.paid_at, r.created_at
  from public.staff_rewards r join public.users u on u.id = r.user_id
  where ((v_role = 'owner' and r.branch_id is not distinct from v_branch_id) or (v_role is distinct from 'owner' and r.user_id = v_user_id))
    and (p_from is null or r.reward_date >= p_from) and (p_to is null or r.reward_date <= p_to) and (p_status is null or r.status = p_status)
  order by r.reward_date desc, r.created_at desc;
end;
$function$;

CREATE OR REPLACE FUNCTION public.add_cash_movement(p_token text, p_session_id uuid, p_type text, p_amount numeric, p_note text DEFAULT NULL::text)
 RETURNS TABLE(id uuid, session_id uuid, user_id uuid, type text, amount numeric, note text, created_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
declare
  v_user_id uuid;
  v_session public.cash_sessions%rowtype;
  v_available numeric;
  v_note text;
begin
  v_user_id := public.pin_session_user(p_token);
  if v_user_id is null then raise exception 'session expired'; end if;
  if not exists (select 1 from public.users where users.id = v_user_id and role = 'owner') then
    raise insufficient_privilege using message = 'owner access required';
  end if;
  if p_type not in ('cash_in', 'cash_out') then raise exception 'invalid cash movement type'; end if;
  if p_amount is null or p_amount <= 0 or p_amount > 1000000 then raise exception 'invalid cash movement amount'; end if;

  select cs.* into v_session
  from public.cash_sessions cs
  where cs.id = p_session_id
  for update;
  if not found or v_session.user_id <> v_user_id then raise exception 'not authorized'; end if;
  if v_session.closed_at is not null then raise exception 'cash session already closed'; end if;

  v_note := nullif(left(trim(coalesce(p_note, '')), 500), '');
  if p_type = 'cash_out' and v_note is null then
    raise exception 'cash out note is required';
  end if;

  select round(
    v_session.opening_cash
      + coalesce((
          select sum(p.amount)
          from public.payments p
          join public.orders o on o.id = p.order_id
          where p.method = 'cash'
            and o.status = 'paid'
            and o.user_id = v_session.user_id
            and o.created_at >= v_session.opened_at
            and o.created_at <= now()
        ), 0)
      + coalesce((select sum(cm.amount) from public.cash_movements cm where cm.session_id = v_session.id and cm.type = 'cash_in'), 0)
      - coalesce((select sum(cm.amount) from public.cash_movements cm where cm.session_id = v_session.id and cm.type = 'cash_out'), 0),
    2
  ) into v_available;

  if p_type = 'cash_out' and p_amount > v_available then
    raise exception 'cash out exceeds available cash';
  end if;

  return query
  insert into public.cash_movements(session_id, user_id, type, amount, note)
  values (v_session.id, v_user_id, p_type, round(p_amount, 2), v_note)
  returning cash_movements.id, cash_movements.session_id, cash_movements.user_id,
    cash_movements.type, cash_movements.amount, cash_movements.note,
    cash_movements.created_at;
end;
$function$;

