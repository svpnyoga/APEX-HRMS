-- Clock in / out with the phone's own biometrics (fingerprint or face unlock) using passkeys (WebAuthn).
--
-- The phone checks the fingerprint / face itself and signs a one-time challenge with a key that never leaves the
-- phone; the edge function "passkey" verifies that signature and only then records the punch. The company never
-- receives or stores any biometric data — only the phone's public key.
--
-- Verification mode (company_settings.clock_verification):
--   face              – the app's own face check (as before)
--   device            – phone biometrics; the app face check stays available as a fallback
--   device_spot_face  – phone biometrics, plus a random face check on face_spot_check_percent of punches
-- First phone per employee is active at once (register it with HR present); any further phone waits for HR approval.
--
-- UNDO: update public.company_settings set clock_verification = 'face';
--       drop function public.passkey_clock; drop function public.decide_passkey; drop function public.remove_my_passkey;
--       drop table public.passkey_challenges; drop table public.passkey_credentials;
--       re-run clock_event from 20261105000400_attendance.sql.

alter table public.company_settings
  add column if not exists clock_verification text not null default 'face',
  add column if not exists face_spot_check_percent int not null default 20;
alter table public.company_settings drop constraint if exists company_settings_clock_verification_check;
alter table public.company_settings add constraint company_settings_clock_verification_check
  check (clock_verification in ('face', 'device', 'device_spot_face'));
alter table public.company_settings drop constraint if exists company_settings_face_spot_check_percent_check;
alter table public.company_settings add constraint company_settings_face_spot_check_percent_check
  check (face_spot_check_percent between 0 and 100);

create table if not exists public.passkey_credentials (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  user_id uuid not null,
  credential_id text not null unique,          -- base64url
  public_key text not null,                    -- base64url COSE key
  counter bigint not null default 0,
  transports text[] not null default '{}',
  device_label text,
  status text not null default 'pending' check (status in ('active', 'pending', 'revoked')),
  created_at timestamptz not null default now(),
  decided_by uuid, decided_at timestamptz, last_used_at timestamptz
);
create index if not exists passkey_credentials_emp on public.passkey_credentials(employee_id, status);
alter table public.passkey_credentials enable row level security;
drop policy if exists passkey_read on public.passkey_credentials;
create policy passkey_read on public.passkey_credentials for select to authenticated using (
  organisation_id = public.current_org_id()
  and (employee_id = public.current_employee_id() or public.has_permission('attendance.manage')));
-- no insert/update/delete policies: written only by the edge function (service role) and the functions below

create table if not exists public.passkey_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  purpose text not null check (purpose in ('register', 'clock')),
  challenge text not null,
  spot_face boolean not null default false,
  expires_at timestamptz not null default now() + interval '5 minutes',
  used_at timestamptz
);
create index if not exists passkey_challenges_user on public.passkey_challenges(user_id, purpose, expires_at);
alter table public.passkey_challenges enable row level security;   -- no policies: service role only

-- a plain punch (no face, no phone biometrics) is refused whenever the company requires verification
create or replace function public.clock_event(
  p_event_type text, p_site_id uuid default null, p_new_site_name text default null,
  p_lat double precision default null, p_lng double precision default null, p_accuracy double precision default null,
  p_gps_status text default null, p_client_event_id text default null, p_occurred_at timestamptz default null, p_offline boolean default false
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_emp uuid := public.current_employee_id(); cs public.company_settings;
begin
  if v_emp is null then raise exception 'Your login is not linked to an employee record'; end if;
  if not public.has_permission('attendance.clock') then raise exception 'Not authorised to record attendance' using errcode = '42501'; end if;
  select * into cs from public.company_settings where organisation_id = public.current_org_id();
  if cs.clock_verification <> 'face' then
    raise exception 'Use your phone''s fingerprint / face unlock (or the face check) to record attendance';
  end if;
  if cs.face_recognition_enabled and cs.face_required_for_clock then
    raise exception 'Face verification is required to record attendance';
  end if;
  return public._record_attendance_event(v_emp, p_event_type, 'web', case when p_offline then 'offline_sync' else 'online' end,
    p_occurred_at, p_site_id, p_new_site_name, p_lat, p_lng, p_accuracy, p_gps_status, p_client_event_id, null, null, null);
end $$;

-- called ONLY by the edge function after it has verified the passkey signature
create or replace function public.passkey_clock(
  p_user uuid, p_credential uuid, p_new_counter bigint, p_event_type text default 'auto', p_site_id uuid default null,
  p_lat double precision default null, p_lng double precision default null, p_accuracy double precision default null,
  p_gps_status text default null, p_client_event_id text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.passkey_credentials; e public.employees; cs public.company_settings; v_event jsonb;
begin
  select * into c from public.passkey_credentials where id = p_credential and user_id = p_user for update;
  if not found or c.status <> 'active' then raise exception 'This phone is not approved for attendance'; end if;
  select * into e from public.employees where id = c.employee_id;
  if e.user_id is distinct from p_user or e.status in ('exited', 'inactive') then raise exception 'Not allowed to record attendance'; end if;
  select * into cs from public.company_settings where organisation_id = e.organisation_id;
  if cs.clock_verification = 'face' then raise exception 'Phone biometrics are switched off; use the face check'; end if;
  if p_client_event_id is not null and exists (select 1 from public.attendance_events where employee_id = e.id and client_event_id = p_client_event_id) then
    return jsonb_build_object('outcome', 'matched', 'duplicate', true);
  end if;
  update public.passkey_credentials set counter = greatest(counter, coalesce(p_new_counter, 0)), last_used_at = now() where id = c.id;
  v_event := public._record_attendance_event(e.id, coalesce(p_event_type, 'auto'), 'biometric', 'online', null, p_site_id, null,
    p_lat, p_lng, p_accuracy, p_gps_status, p_client_event_id, null, null, 'Phone biometrics (' || coalesce(c.device_label, 'registered phone') || ')');
  return jsonb_build_object('outcome', 'matched', 'method', 'phone_biometric') || v_event;
end $$;
revoke all on function public.passkey_clock(uuid, uuid, bigint, text, uuid, double precision, double precision, double precision, text, text) from public, anon, authenticated;
grant execute on function public.passkey_clock(uuid, uuid, bigint, text, uuid, double precision, double precision, double precision, text, text) to service_role;

-- HR approves / rejects / removes a phone
create or replace function public.decide_passkey(p_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public as $$
declare c public.passkey_credentials;
begin
  if not public.has_permission('attendance.manage') then raise exception 'Not authorised' using errcode = '42501'; end if;
  if p_status not in ('active', 'revoked') then raise exception 'Invalid status'; end if;
  select * into c from public.passkey_credentials where id = p_id and organisation_id = public.current_org_id() for update;
  if not found then raise exception 'Phone not found'; end if;
  update public.passkey_credentials set status = p_status, decided_by = auth.uid(), decided_at = now() where id = p_id;
  perform public.log_action(case when p_status = 'active' then 'PASSKEY_APPROVED' else 'PASSKEY_REVOKED' end, 'passkey_credentials', p_id::text, c.device_label);
end $$;
grant execute on function public.decide_passkey(uuid, text) to authenticated;

-- an employee removes one of their own phones (e.g. lost or replaced)
create or replace function public.remove_my_passkey(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.passkey_credentials set status = 'revoked', decided_by = auth.uid(), decided_at = now()
   where id = p_id and employee_id = public.current_employee_id() and status <> 'revoked';
  if not found then raise exception 'Phone not found'; end if;
end $$;
grant execute on function public.remove_my_passkey(uuid) to authenticated;

-- clean-up of old challenges with the nightly jobs
create or replace function public.purge_passkey_challenges() returns void
language sql security definer set search_path = public as $$
  delete from public.passkey_challenges where expires_at < now() - interval '1 day';
$$;
revoke all on function public.purge_passkey_challenges() from public, anon, authenticated;
