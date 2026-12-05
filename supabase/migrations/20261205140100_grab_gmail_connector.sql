create table private.grab_gmail_settings (
  owner_id uuid primary key references public.users(id),
  branch_id uuid references public.branches(id),
  email text not null,
  encrypted_token text not null,
  enabled boolean not null default false,
  auto_approve boolean not null default false,
  open_days integer[] not null default array[1,2,3,4,5,6,0],
  holidays date[] not null default '{}',
  last_sync_at timestamptz,
  last_error text
);
create unique index grab_one_mailbox_per_branch on private.grab_gmail_settings (branch_id) nulls not distinct;
alter table private.grab_gmail_settings enable row level security;
revoke all on private.grab_gmail_settings from public,anon,authenticated;

create function private.grab_gmail_owner(p_token text, p_action text, p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid; branch uuid; cfg private.grab_gmail_settings;
begin
  actor := public.pin_session_user(p_token);
  select branch_id into branch from public.users where id = actor and is_active and role = 'owner';
  if auth.uid() is null or not found then raise insufficient_privilege using message = 'เฉพาะเจ้าของร้าน'; end if;
  if p_action = 'settings' then
    update private.grab_gmail_settings set enabled = (p_data->>'enabled')::boolean,
      auto_approve = (p_data->>'autoApprove')::boolean,
      open_days = array(select distinct value::integer from jsonb_array_elements_text(p_data->'openDays')),
      holidays = array(select distinct value::date from jsonb_array_elements_text(p_data->'holidays'))
    where owner_id = actor and branch_id is not distinct from branch;
    if not found then raise exception 'กรุณาเชื่อม Gmail ก่อน'; end if;
  elsif p_action <> 'status' then
    raise exception 'คำสั่งไม่ถูกต้อง';
  end if;
  select * into cfg from private.grab_gmail_settings where owner_id = actor and branch_id is not distinct from branch;
  return jsonb_build_object('ownerId',actor,'connection',case when cfg.owner_id is not null then to_jsonb(cfg)-'encrypted_token' end);
end;
$$;
create function public.grab_gmail_owner(p_token text, p_action text, p_data jsonb default '{}'::jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.grab_gmail_owner(p_token,p_action,p_data);
$$;
revoke all on function private.grab_gmail_owner(text,text,jsonb), public.grab_gmail_owner(text,text,jsonb) from public,anon;
grant execute on function private.grab_gmail_owner(text,text,jsonb), public.grab_gmail_owner(text,text,jsonb) to authenticated;

-- The worker secret is provisioned separately in Supabase Vault. The worker is
-- limited to Grab connector settings and the same import workflow used by owners.
create function private.grab_gmail_worker(p_secret text, p_action text, p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  expected text; actor uuid; branch uuid; cfg private.grab_gmail_settings; r private.grab_reports;
  session_token text; report_id uuid; result jsonb; old_sub text;
begin
  select decrypted_secret into expected from vault.decrypted_secrets where name = 'moosties_grab_worker';
  if expected is null or length(expected) < 40 or coalesce(
    extensions.digest(p_secret,'sha256') = extensions.digest(expected,'sha256'), false
  ) is false then raise insufficient_privilege using message = 'Not authorized'; end if;

  if p_action = 'scheduled' then
    return coalesce((select jsonb_agg(g.owner_id) from private.grab_gmail_settings g join public.users u on u.id = g.owner_id
      where g.enabled and u.is_active and u.role = 'owner' and u.branch_id is not distinct from g.branch_id),'[]'::jsonb);
  end if;
  actor := (p_data->>'ownerId')::uuid;
  select branch_id into branch from public.users where id = actor and is_active and role = 'owner';
  if not found then raise insufficient_privilege using message = 'Owner unavailable'; end if;

  if p_action = 'connect' then
    insert into private.grab_gmail_settings(owner_id,branch_id,email,encrypted_token)
    values(actor,branch,p_data->>'email',p_data->>'ciphertext')
    on conflict(owner_id) do update set email=excluded.email, encrypted_token=excluded.encrypted_token,
      branch_id=excluded.branch_id, enabled=false, last_error=null;
    return '{}'::jsonb;
  end if;
  select * into cfg from private.grab_gmail_settings where owner_id = actor and branch_id is not distinct from branch;
  if cfg.owner_id is null then raise exception 'ยังไม่ได้เชื่อม Gmail'; end if;
  if p_action = 'credential' then return to_jsonb(cfg); end if;
  if p_action = 'disconnect' then
    delete from private.grab_gmail_settings where owner_id = actor;
    return '{}'::jsonb;
  end if;
  if p_action = 'result' then
    update private.grab_gmail_settings set last_sync_at = clock_timestamp(), last_error = left(p_data->>'error',500)
    where owner_id = actor;
    return '{}'::jsonb;
  end if;
  if p_action = 'missing' then
    return coalesce((select jsonb_agg(day::date order by day)
      from generate_series((p_data->>'date')::date-6,(p_data->>'date')::date, interval '1 day') day
      where extract(dow from day)::int = any(cfg.open_days) and not (day::date = any(cfg.holidays))
      and not exists(select 1 from private.grab_reports r where r.branch_id is not distinct from branch and r.reported_date = day::date)), '[]'::jsonb);
  end if;
  if p_action <> 'import' then raise exception 'Unsupported worker action'; end if;

  -- A temporary PIN stays inside this transaction and is removed before commit.
  session_token := encode(extensions.gen_random_bytes(32),'hex');
  insert into public.pin_sessions(user_id,token_hash) values(actor,encode(extensions.digest(session_token,'sha256'),'hex'));
  old_sub := current_setting('request.jwt.claim.sub',true);
  perform set_config('request.jwt.claim.sub',actor::text,true);
  result := private.grab_report_action(session_token,'upload',p_data->'file');
  if not (result->>'duplicate')::boolean then
    report_id := (result->>'id')::uuid;
    update private.grab_reports set source = 'gmail' where id = report_id returning * into r;
    if cfg.auto_approve and (p_data->>'verifiedSender')::boolean is true and r.status = 'pending' and jsonb_array_length(r.report->'warnings') = 0 then
      begin
        -- Null comparison guards keep existing manual or approved values intact.
        perform private.grab_report_action(session_token,'approve',
          jsonb_build_object('id',r.id,'updated_at',r.updated_at));
        result := result || jsonb_build_object('approved',true);
      exception when raise_exception or unique_violation then
        result := result || jsonb_build_object('approved',false);
      end;
    end if;
  end if;
  delete from public.pin_sessions where token_hash = encode(extensions.digest(session_token,'sha256'),'hex');
  perform set_config('request.jwt.claim.sub',coalesce(old_sub,''),true);
  return result;
end;
$$;
create function public.grab_gmail_worker(p_secret text,p_action text,p_data jsonb default '{}'::jsonb)
returns jsonb language sql security definer set search_path = '' as $$
 select private.grab_gmail_worker(p_secret,p_action,p_data);
$$;
revoke all on function private.grab_gmail_worker(text,text,jsonb), public.grab_gmail_worker(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.grab_gmail_worker(text,text,jsonb) to anon;
