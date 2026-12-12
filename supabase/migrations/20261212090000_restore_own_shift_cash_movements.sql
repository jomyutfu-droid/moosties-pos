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
  if p_type not in ('cash_in', 'cash_out') then raise exception 'invalid cash movement type'; end if;
  if p_amount is null or p_amount <= 0 or p_amount > 1000000 then raise exception 'invalid cash movement amount'; end if;

  select cs.* into v_session
  from public.cash_sessions cs
  where cs.id = p_session_id
  for update;
  if not found or v_session.user_id is distinct from v_user_id then
    raise insufficient_privilege using message = 'not authorized';
  end if;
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
