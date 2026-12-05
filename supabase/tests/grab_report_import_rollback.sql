begin;
do $$
declare
  actor public.users; test_staff uuid; tok text := gen_random_uuid()::text; staff_tok text := gen_random_uuid()::text;
  sale_day date := (now() at time zone 'Asia/Bangkok')::date - 2;
  doc jsonb; staged jsonb; original jsonb; draft jsonb; review jsonb; approved jsonb; revised jsonb;
  report_id uuid; replacement_id uuid; manual_id uuid := gen_random_uuid(); key text := repeat('test only ',8);
begin
  select * into strict actor from public.users where role='owner' and is_active order by id limit 1;
  select id into strict test_staff from public.users where role='staff' and is_active limit 1;
  insert into public.pin_sessions(user_id,token_hash)
  values (actor.id,encode(extensions.digest(tok,'sha256'),'hex')),
         (test_staff,encode(extensions.digest(staff_tok,'sha256'),'hex'));
  perform set_config('request.jwt.claim.sub', actor.id::text, true);
  insert into private.shop_budget_entries(id,branch_id,entry_date,kind,category,amount,fees,created_by)
  values (manual_id,actor.branch_id,sale_day,'platform','grab',1,0,actor.id)
  on conflict do nothing;

  doc := jsonb_build_object('saleDate',sale_day,'transferDate',sale_day+1,'ordersCount',1,
    'orders',jsonb_build_array(jsonb_build_object('id','GF-607')),
    'totals',jsonb_build_object('sales',130300,'merchantPromo',-8000,'commission',-39259,'delivery',-1600,'ads',-2878,'payout',78563),
    'adsBeforeVat',-2690,'adsVat',-188,'netSales',122300,'fees',43737,'warnings','[]'::jsonb);
  draft := jsonb_build_object('pdf',encode(convert_to('%PDF- local rollback fixture 1','UTF8'),'base64'),'name','test.pdf','report',doc);
  set local role authenticated;
  begin
    perform public.grab_report_action(staff_tok,'upload',draft);
    raise exception 'Staff could upload';
  exception when insufficient_privilege then null;
  end;
  staged := public.grab_report_action(tok,'upload',draft);
  report_id := (staged->>'id')::uuid;
  if (staged->>'duplicate')::boolean then raise exception 'First upload treated as duplicate'; end if;
  staged := public.grab_report_action(tok,'upload',draft||jsonb_build_object('name','renamed.pdf'));
  if not (staged->>'duplicate')::boolean or report_id::text <> staged->>'id' then raise exception 'Renamed file duplicated'; end if;
  if exists(select 1 from jsonb_array_elements(public.grab_report_action(tok,'budget',jsonb_build_object('from',sale_day,'to',sale_day))) e where e->>'id'=report_id::text) then
    raise exception 'Pending report counted as revenue';
  end if;
  begin
    perform public.grab_report_action(staff_tok,'pdf',jsonb_build_object('id',report_id));
    raise exception 'Staff could download';
  exception when insufficient_privilege then null;
  end;
  original := public.grab_report_action(tok,'pdf',jsonb_build_object('id',report_id));
  if decode(original->>'pdf','base64') <> decode(draft->>'pdf','base64') then raise exception 'PDF stored incorrectly'; end if;
  select e into staged from jsonb_array_elements(public.grab_report_action(tok,'list',jsonb_build_object('from',sale_day,'to',sale_day))) e where e->>'id'=report_id::text;
  review := public.grab_report_action(tok,'compare',jsonb_build_object('id',report_id));
  if review->'manual' = 'null'::jsonb then raise exception 'No manual conflict displayed'; end if;
  begin
    perform public.grab_report_action(tok,'approve',jsonb_build_object('id',report_id,'updated_at',staged->>'updated_at'));
    raise exception 'Manual values could be overridden without comparison' using errcode='P9000';
  exception when raise_exception then null;
  end;
  approved := public.grab_report_action(tok,'approve',jsonb_build_object('id',report_id,'updated_at',staged->>'updated_at',
    'previous_id',review->'approved'->>'id','manual_updated_at',review->'manual'->>'updated_at'));
  if approved->>'status' <> 'approved' then raise exception 'Approval failed'; end if;
  approved := public.grab_report_action(tok,'reconcile',jsonb_build_object('id',report_id,'updated_at',approved->>'updated_at','date',sale_day+1,'amount',785.63));
  if (approved->>'received_amount')::numeric <> 785.63 then raise exception 'Reconciliation failed'; end if;
  revised := public.grab_report_action(tok,'upload',draft || jsonb_build_object(
    'pdf',encode(convert_to('%PDF- local rollback fixture 2','UTF8'),'base64'),
    'report',jsonb_set(doc,'{orders,0,id}','"GF-856"'::jsonb)));
  replacement_id := (revised->>'id')::uuid;
  select e into revised from jsonb_array_elements(public.grab_report_action(tok,'list',jsonb_build_object('from',sale_day,'to',sale_day))) e where e->>'id'=replacement_id::text;
  review := public.grab_report_action(tok,'compare',jsonb_build_object('id',replacement_id));
  if review->'approved'->>'id' <> report_id::text then raise exception 'Revision omitted previous report'; end if;
  revised := public.grab_report_action(tok,'approve',jsonb_build_object('id',replacement_id,'updated_at',revised->>'updated_at',
    'previous_id',report_id,'manual_updated_at',review->'manual'->>'updated_at'));
  if jsonb_array_length(public.grab_report_action(tok,'budget',jsonb_build_object('from',sale_day,'to',sale_day))) <> 1 then
    raise exception 'Duplicate recognized revenue';
  end if;
  perform public.grab_report_action(tok,'void',jsonb_build_object('id',replacement_id,'updated_at',revised->>'updated_at'));
  if exists(select 1 from jsonb_array_elements(public.grab_report_action(tok,'budget',jsonb_build_object('from',sale_day,'to',sale_day))) e
    where e->>'id' in (report_id::text,replacement_id::text)) then raise exception 'Voided report still recognized'; end if;
  perform public.grab_report_action(tok,'upload',jsonb_build_object('pdf',encode(convert_to('%PDF- broken','UTF8'),'base64'),'name','broken.pdf','error','อ่านไม่ได้'));
  begin
    perform public.grab_gmail_owner(staff_tok,'status','{}');
    raise exception 'Staff could read connector';
  exception when insufficient_privilege then null;
  end;
  reset role;
  if exists(select 1 from vault.decrypted_secrets where name='moosties_grab_worker') then
    raise exception 'Run this fixture only before provisioning the worker secret';
  end if;
  perform vault.create_secret(key,'moosties_grab_worker');
  set local role anon;
  begin
    perform public.grab_gmail_worker('wrong','scheduled','{}');
    raise exception 'Unauthenticated worker call succeeded';
  exception when insufficient_privilege then null;
  end;
  perform public.grab_gmail_worker(key,'connect',jsonb_build_object('ownerId',actor.id,'email','qa@example.test','ciphertext','encrypted fixture'));
  perform public.grab_gmail_worker(key,'import',jsonb_build_object('ownerId',actor.id,'file',draft));
  perform public.grab_gmail_worker(key,'disconnect',jsonb_build_object('ownerId',actor.id));
  reset role;
end;
$$;
rollback;
select 'PASS: owner and staff ACL, duplicate PDF, manual conflicts, corrected report, payout, void, failed PDF, worker scope' as result;
