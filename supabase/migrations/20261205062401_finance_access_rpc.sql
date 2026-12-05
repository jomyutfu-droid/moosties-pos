-- Install the new endpoints before switching POS clients to them.
create function public.owner_sales_data(p_token text, p_from timestamptz, p_to timestamptz)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.users where id = public.pin_session_user(p_token) and role = 'owner') then
    raise insufficient_privilege using message = 'owner access required';
  end if;
  return (
    with sales as materialized (
      select id, created_at, subtotal, discount, total, cogs_total from public.orders
      where status = 'paid' and created_at between p_from and p_to
    )
    select jsonb_build_object(
      'orders', coalesce((select jsonb_agg(to_jsonb(s)) from sales s), '[]'::jsonb),
      'items', coalesce((select jsonb_agg(jsonb_build_object('order_id', i.order_id, 'name_snapshot', i.name_snapshot, 'qty', i.qty, 'line_total', i.line_total))
        from public.order_items i join sales s on s.id = i.order_id), '[]'::jsonb),
      'payments', coalesce((select jsonb_agg(jsonb_build_object('order_id', p.order_id, 'method', p.method, 'amount', p.amount, 'ref', p.ref))
        from public.payments p join sales s on s.id = p.order_id), '[]'::jsonb)
    )
  );
end;
$$;

create function public.owner_bill_history(p_token text, p_limit integer)
returns table(id uuid, order_no text, status text, channel text, total numeric, created_at timestamptz, closed_at timestamptz, user_id uuid, note text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.users where users.id = public.pin_session_user(p_token) and role = 'owner') then
    raise insufficient_privilege using message = 'owner access required';
  end if;
  return query select o.id, o.order_no::text, o.status::text, o.channel::text, o.total, o.created_at, o.closed_at, o.user_id, o.note::text
  from public.orders o where o.status in ('paid', 'void')
  order by o.created_at desc limit greatest(1, least(500, coalesce(p_limit, 50)));
end;
$$;

create function public.pos_queue(p_token text)
returns table(id uuid, order_no text, prep_status text, note text, created_at timestamptz, items jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare v_branch uuid;
begin
  select branch_id into v_branch from public.users where users.id = public.pin_session_user(p_token);
  if not found then raise insufficient_privilege using message = 'valid staff PIN session required'; end if;
  return query select o.id, o.order_no::text, o.prep_status::text, o.note::text, o.created_at,
    coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'name_snapshot', i.name_snapshot, 'qty', i.qty, 'options_json', i.options_json) order by i.id)
      from public.order_items i where i.order_id = o.id), '[]'::jsonb)
  from public.orders o
  where o.status = 'paid' and o.created_at > now() - interval '4 hours'
    and o.branch_id is not distinct from v_branch
  order by o.created_at;
end;
$$;

create function public.pos_update_prep_status(p_token text, p_order_id uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_branch uuid;
begin
  select branch_id into v_branch from public.users where id = public.pin_session_user(p_token);
  if not found then raise insufficient_privilege using message = 'valid staff PIN session required'; end if;
  if p_status is null or p_status not in ('ready', 'served') then
    raise invalid_parameter_value using message = 'invalid prep status';
  end if;
  update public.orders set prep_status = p_status
  where id = p_order_id and status = 'paid' and branch_id is not distinct from v_branch
    and created_at > now() - interval '4 hours'
    and (prep_status = p_status or (p_status = 'ready' and coalesce(prep_status, 'preparing') = 'preparing')
      or (p_status = 'served' and prep_status = 'ready'));
  if not found then raise insufficient_privilege using message = 'order unavailable for this status update'; end if;
end;
$$;

create function public.pos_sync_order(
  p_token text, p_client_uuid uuid, p_branch_id uuid, p_user_id uuid, p_channel text,
  p_subtotal numeric, p_discount numeric, p_total numeric, p_cogs_total numeric,
  p_note text, p_items jsonb, p_payments jsonb, p_stock_movements jsonb, p_created_at timestamptz
) returns void language plpgsql security definer set search_path = '' as $$
declare v_branch uuid;
begin
  select branch_id into v_branch from public.users where id = public.pin_session_user(p_token);
  if not found or v_branch is distinct from p_branch_id then
    raise insufficient_privilege using message = 'valid PIN session for the selling branch required';
  end if;
  if not exists (select 1 from public.users where id = p_user_id and branch_id is not distinct from p_branch_id) then
    raise insufficient_privilege using message = 'invalid seller for the selling branch';
  end if;
  if p_created_at is null or not isfinite(p_created_at) then
    raise invalid_parameter_value using message = 'invalid order time';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_client_uuid::text, 17));
  if exists (select 1 from public.orders where client_uuid = p_client_uuid) then
    if not exists (select 1 from public.orders where client_uuid = p_client_uuid
        and user_id = p_user_id and branch_id is not distinct from p_branch_id) then
      raise insufficient_privilege using message = 'order belongs to another seller';
    end if;
    return;
  end if;
  perform public.submit_order(p_client_uuid, p_branch_id, p_user_id, p_channel,
    p_subtotal, p_discount, p_total, p_cogs_total, p_note, p_items, p_payments, p_stock_movements);
  update public.orders set created_at = p_created_at,
    order_no = to_char(p_created_at at time zone 'Asia/Bangkok', 'YYYYMMHH24MI')
  where client_uuid = p_client_uuid and status = 'paid'
    and (created_at is distinct from p_created_at
      or order_no is distinct from to_char(p_created_at at time zone 'Asia/Bangkok', 'YYYYMMHH24MI'));
end;
$$;

revoke all on function public.owner_sales_data(text,timestamptz,timestamptz), public.owner_bill_history(text,integer),
  public.pos_queue(text), public.pos_update_prep_status(text,uuid,text),
  public.pos_sync_order(text,uuid,uuid,uuid,text,numeric,numeric,numeric,numeric,text,jsonb,jsonb,jsonb,timestamptz)
  from public, anon;
grant execute on function public.owner_sales_data(text,timestamptz,timestamptz), public.owner_bill_history(text,integer),
  public.pos_queue(text), public.pos_update_prep_status(text,uuid,text),
  public.pos_sync_order(text,uuid,uuid,uuid,text,numeric,numeric,numeric,numeric,text,jsonb,jsonb,jsonb,timestamptz)
  to authenticated;
