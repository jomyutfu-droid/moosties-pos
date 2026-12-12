begin;
do $$
declare r text; actor public.users%rowtype; token text; branch uuid; uid uuid;
begin
  select * into strict actor from public.users where role = 'owner' and is_active order by id limit 1;
  branch := actor.branch_id;
  foreach r in array array['owner','manager','staff'] loop
    if r = 'owner' then uid := actor.id;
    else
      insert into public.users (name, role, is_active, branch_id)
      values ('Rollback finance test', r, true, branch) returning id into uid;
    end if;
    token := gen_random_uuid()::text;
    insert into public.pin_sessions(user_id,token_hash)
    values (uid,encode(extensions.digest(token,'sha256'),'hex'));
    perform set_config('test.finance_' || r, token, true);
    perform set_config('test.finance_' || r || '_id', uid::text, true);
  end loop;
  perform set_config('test.finance_branch', coalesce(branch::text,''), true);
end;
$$;
set local role authenticated;
do $$
declare
  owner_token text := current_setting('test.finance_owner');
  staff_token text := current_setting('test.finance_staff');
  staff_id uuid := current_setting('test.finance_staff_id')::uuid;
  branch uuid := nullif(current_setting('test.finance_branch'),'')::uuid;
  client_id uuid := gen_random_uuid();
  token text;
  order_id uuid;
  sold_at timestamptz := now() - interval '1 minute';
  report jsonb;
  queue_item jsonb;
  own_shift uuid;
  other_shift uuid;
begin
  if has_table_privilege(current_user,'public.orders','SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege(current_user,'public.order_items','SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege(current_user,'public.payments','SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege(current_user,'public.staff_rewards','SELECT,INSERT,UPDATE,DELETE')
    or has_table_privilege(current_user,'public.audit_log','SELECT,INSERT,UPDATE,DELETE')
    or has_function_privilege(current_user,'public.submit_order(uuid,uuid,uuid,text,numeric,numeric,numeric,numeric,text,jsonb,jsonb,jsonb)','EXECUTE') then
    raise exception 'Direct financial data or legacy sale access';
  end if;

  foreach token in array array[staff_token, current_setting('test.finance_manager'), null, 'invalid'] loop
    begin
      perform public.owner_sales_data(token, sold_at, now());
      raise exception 'Non-owner sales data access';
    exception when insufficient_privilege then null; end;
    begin
      perform public.owner_bill_history(token, 50);
      raise exception 'Non-owner bill history access';
    exception when insufficient_privilege then null; end;
    begin
      perform public.get_time_logs_report(token, sold_at, now());
      raise exception 'Non-owner payroll access';
    exception when insufficient_privilege then null; end;
    begin
      perform public.get_overtime_requests(token, null, sold_at, now());
      raise exception 'Non-owner overtime report access';
    exception when insufficient_privilege then null; end;
  end loop;

  select id into strict own_shift from public.open_cash_session(staff_token, 100);
  select id into strict other_shift from public.open_cash_session(current_setting('test.finance_manager'), 100);

  perform public.add_cash_movement(staff_token, own_shift, 'cash_in', 25, 'Test float');
  perform public.add_cash_movement(staff_token, own_shift, 'cash_out', 10, 'Test supplies');
  if (select count(*) from public.get_cash_movements(staff_token, own_shift)) <> 2 then
    raise exception 'Staff cash movements were not recorded';
  end if;

  begin
    perform public.add_cash_movement(staff_token, other_shift, 'cash_out', 1, 'Finance test');
    raise exception 'Cross-shift cash movement access';
  exception when insufficient_privilege then null; end;

  perform public.close_cash_session(staff_token, own_shift, 115, 'Finance test');
  begin
    perform public.add_cash_movement(staff_token, own_shift, 'cash_in', 1, 'Finance test');
    raise exception 'Closed shift accepted a cash movement';
  exception when raise_exception then
    if sqlerrm <> 'cash session already closed' then raise; end if;
  end;

  -- A staff checkout and retry do not create a duplicate or alter the original sale.
  perform public.pos_sync_order(staff_token, client_id, branch, staff_id, 'takeaway',
    57, 0, 57, 12, 'Rollback finance test', '[]', '[{"method":"cash","amount":57}]', '[]', sold_at);
  perform public.pos_sync_order(staff_token, client_id, branch, staff_id, 'takeaway',
    57, 0, 57, 12, 'Rollback finance test', '[]', '[{"method":"cash","amount":57}]', '[]', now());
  select q.id, to_jsonb(q) into strict order_id, queue_item from public.pos_queue(staff_token) q
    where q.note = 'Rollback finance test';
  if queue_item ?| array['total','cogs_total'] or (queue_item->>'created_at')::timestamptz <> sold_at then
    raise exception 'Queue exposed finance data or sync changed the sale timestamp';
  end if;
  perform public.pos_update_prep_status(staff_token, order_id, 'ready');
  perform public.pos_update_prep_status(staff_token, order_id, 'served');
  if not exists (select 1 from public.pos_queue(staff_token) q where q.id = order_id and q.prep_status = 'served') then
    raise exception 'Queue progression failed';
  end if;
  report := public.owner_sales_data(owner_token, sold_at, sold_at);
  if not exists(select 1 from jsonb_array_elements(report->'orders') o where o->>'id' = order_id::text and (o->>'cogs_total')::numeric = 12)
    or (select count(*) from jsonb_array_elements(report->'payments') p where p->>'order_id' = order_id::text) <> 1
    or not exists(select 1 from public.owner_bill_history(owner_token, 500) b where b.id = order_id) then
    raise exception 'Owner report did not include exactly one synced sale payment';
  end if;
  perform public.void_order_owner(owner_token, order_id, 'Rollback finance test');
  if not exists(select 1 from public.owner_bill_history(owner_token, 500) b where b.id = order_id and b.status = 'void') then
    raise exception 'Owner void did not update bill history';
  end if;
end;
$$;
set local role anon;
do $$
begin
  if has_function_privilege(current_user,'public.owner_sales_data(text,timestamptz,timestamptz)','EXECUTE')
    or has_function_privilege(current_user,'public.pos_queue(text)','EXECUTE')
    or has_table_privilege(current_user,'public.orders','SELECT') then
    raise exception 'Anonymous finance or queue access';
  end if;
end;
$$;
rollback;
select 'PASS: owner/staff/manager/anonymous ACL, payroll, cash movements, sale retry, queue and owner cancellation' as result;
