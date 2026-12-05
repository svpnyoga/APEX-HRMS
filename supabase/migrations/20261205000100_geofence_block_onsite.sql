-- Geofence that BLOCKS, plus onsite locations managed by a site coordinator.
--
-- 1. New GPS mode "block" (Admin › Settings › Attendance › GPS on punches, or a Geofencing rule):
--    a live clock-in/out is refused unless the employee is at the office or at an approved onsite location
--    (radius + tolerance, GPS error allowance capped at the required accuracy). Location must be switched on.
--    The nearest usable site is picked automatically, so an onsite employee needs to choose nothing.
--    Offline punches (synced later) and HR/manual entries are never refused, only flagged.
-- 2. Onsite locations: work_sites get valid_from / valid_until. A site counts only between those dates.
--    If a site has employees assigned, only they can clock in there; with nobody assigned, everyone can.
-- 3. New permission field.sites and built-in role "Site Coordinator": can add, change and end onsite locations
--    (not the office) and choose who works there — from the phone, using their current GPS position.
--
-- UNDO: update public.company_settings set gps_mode = 'flag' where gps_mode = 'block';
--       update public.geofence_settings set mode = 'flag' where mode = 'block';
--       re-run _record_attendance_event (20261124000400) and my_home (20261105001000).

alter table public.company_settings drop constraint if exists company_settings_gps_mode_check;
alter table public.company_settings add constraint company_settings_gps_mode_check check (gps_mode in ('off','record','flag','block'));
alter table public.geofence_settings drop constraint if exists geofence_settings_mode_check;
alter table public.geofence_settings add constraint geofence_settings_mode_check check (mode in ('off','record','flag','block'));

alter table public.work_sites add column if not exists valid_from date, add column if not exists valid_until date;
alter table public.work_sites drop constraint if exists work_sites_valid_dates;
alter table public.work_sites add constraint work_sites_valid_dates check (valid_until is null or valid_from is null or valid_until >= valid_from);

-- can this employee clock in at this site on this date?
create or replace function public.site_usable(p_site uuid, p_employee uuid, p_date date) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.work_sites s
     where s.id = p_site and s.is_active and s.is_approved
       and (s.valid_from is null or s.valid_from <= p_date) and (s.valid_until is null or s.valid_until >= p_date)
       and (s.site_type = 'office'
            or not exists (select 1 from public.employee_site_assignments a where a.site_id = s.id)
            or exists (select 1 from public.employee_site_assignments a where a.site_id = s.id and a.employee_id = p_employee
                        and a.valid_from <= p_date and (a.valid_to is null or a.valid_to >= p_date))))
$$;
grant execute on function public.site_usable(uuid, uuid, date) to authenticated;

insert into public.permissions(code, module, action, scope, description)
values ('field.sites', 'field', 'manage', 'org', 'Add and end onsite locations (geofences) and choose who works there')
on conflict (code) do nothing;

create or replace function public.ensure_site_coordinator_role(p_org uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_role uuid;
begin
  insert into public.roles(organisation_id, code, name, description, is_system)
  values (p_org, 'site_coordinator', 'Site Coordinator', 'Sets up onsite work locations (geofences) for clock-in', true)
  on conflict (organisation_id, code) do update set name = excluded.name returning id into v_role;
  insert into public.role_permissions(role_id, permission_code) values (v_role, 'field.sites') on conflict do nothing;
  insert into public.role_permissions(role_id, permission_code)
    select r.id, 'field.sites' from public.roles r where r.organisation_id = p_org and r.code = 'hr_admin' on conflict do nothing;
end $$;
revoke all on function public.ensure_site_coordinator_role(uuid) from public, anon, authenticated;
select public.ensure_site_coordinator_role(id) from public.organisations;

-- fix: the write rules on shifts / holidays / sites / geofences checked the permission only for change and
-- delete, so any employee could INSERT a row (e.g. an approved site). The permission now applies to inserts too.
do $$
declare t text;
begin
  foreach t in array array['shifts','holidays','work_sites','geofence_settings'] loop
    execute format('drop policy if exists %1$s_write on public.%1$s', t);
    execute format('create policy %1$s_write on public.%1$s for all to authenticated using (organisation_id = public.current_org_id() and (public.has_permission(''attendance.manage'') or public.has_permission(''field.manage''))) with check (organisation_id = public.current_org_id() and (public.has_permission(''attendance.manage'') or public.has_permission(''field.manage'')))', t);
  end loop;
end $$;

-- coordinators manage onsite (non-office) sites and who is assigned to them
drop policy if exists work_sites_coordinator on public.work_sites;
create policy work_sites_coordinator on public.work_sites for all to authenticated
  using (organisation_id = public.current_org_id() and public.has_permission('field.sites') and site_type <> 'office')
  with check (organisation_id = public.current_org_id() and public.has_permission('field.sites') and site_type <> 'office');
drop policy if exists esa_coordinator on public.employee_site_assignments;
create policy esa_coordinator on public.employee_site_assignments for all to authenticated
  using (public.has_permission('field.sites') and exists (select 1 from public.work_sites s where s.id = site_id and s.organisation_id = public.current_org_id() and s.site_type <> 'office'))
  with check (public.has_permission('field.sites') and exists (select 1 from public.work_sites s where s.id = site_id and s.organisation_id = public.current_org_id() and s.site_type <> 'office'));
drop policy if exists esa_read_coordinator on public.employee_site_assignments;
create policy esa_read_coordinator on public.employee_site_assignments for select to authenticated using (public.has_permission('field.sites'));

create or replace function public._record_attendance_event(
  p_employee uuid, p_event_type text, p_method text, p_source text, p_occurred_at timestamptz,
  p_site_id uuid, p_new_site_name text, p_lat double precision, p_lng double precision, p_accuracy double precision,
  p_gps_status text, p_client_event_id text, p_face_attempt uuid, p_device uuid, p_remarks text
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  e public.employees; cs public.company_settings; v_tz text; v_at timestamptz; v_date date;
  v_last record; v_site public.work_sites; gs public.geofence_settings; v_dist double precision; v_within boolean;
  v_flag boolean := false; v_reasons text[] := '{}'; v_id uuid; v_existing uuid; v_type text := p_event_type; v_gps text := coalesce(p_gps_status, 'unavailable');
  v_rec public.attendance_records; v_mode text; v_near public.work_sites; v_near_dist double precision; v_enforce boolean;
begin
  select * into e from public.employees where id = p_employee;
  if not found or e.status in ('exited','inactive') then raise exception 'Employee is not active'; end if;
  select * into cs from public.company_settings where organisation_id = e.organisation_id;
  v_tz := public.org_timezone(e.organisation_id);

  -- idempotency: replays of the same client event return the original
  if p_client_event_id is not null then
    select id into v_existing from public.attendance_events where employee_id = p_employee and client_event_id = p_client_event_id;
    if v_existing is not null then
      return jsonb_build_object('event_id', v_existing, 'duplicate', true);
    end if;
  end if;

  -- trusted time: server clock for live punches; bounded client clock for offline/device
  if p_source in ('online') then
    v_at := now();
  else
    v_at := coalesce(p_occurred_at, now());
    if v_at > now() + interval '2 minutes' then raise exception 'Punch time is in the future'; end if;
    if v_at < now() - make_interval(hours => cs.offline_max_age_hours) and p_source <> 'admin' then
      raise exception 'Offline punch is older than % hours; submit a regularisation request instead', cs.offline_max_age_hours;
    end if;
    if p_source = 'offline_sync' then v_flag := true; v_reasons := v_reasons || 'offline punch'; end if;
  end if;
  v_date := (v_at at time zone v_tz)::date;

  -- auto direction: 'auto' toggles based on the open session
  select * into v_last from public.attendance_events where employee_id = p_employee and occurred_at <= v_at order by occurred_at desc limit 1;
  if v_type = 'auto' then
    v_type := case when v_last.event_type = 'in' and v_last.occurred_at > v_at - interval '20 hours' then 'out' else 'in' end;
  end if;
  -- an 'out' after midnight belongs to yesterday's open session
  if v_type = 'out' and v_last.event_type = 'in' and v_last.work_date < v_date and v_last.occurred_at > v_at - interval '20 hours' then
    v_date := v_last.work_date;
  end if;
  -- sequence rules (strict online, flag offline)
  if v_type = 'in' and v_last.event_type = 'in' and v_last.work_date = v_date then
    if p_source = 'online' then raise exception 'You are already clocked in. Clock out first.'; end if;
    v_flag := true; v_reasons := v_reasons || 'consecutive check-ins';
  elsif v_type = 'out' and (v_last.event_type is null or v_last.event_type = 'out' or v_last.work_date <> v_date) then
    if p_source = 'online' then raise exception 'You have not clocked in yet.'; end if;
    v_flag := true; v_reasons := v_reasons || 'check-out without check-in';
  end if;

  v_enforce := cs.gps_mode = 'block' and p_source = 'online';
  if v_enforce and coalesce(trim(p_new_site_name), '') <> '' then
    raise exception 'A new site cannot be used for attendance. Ask the site coordinator to add this onsite location first.';
  end if;
  -- site resolution; new sites are created unapproved and flagged for HR
  if p_site_id is null and coalesce(trim(p_new_site_name), '') <> '' then
    if not cs.allow_new_site_entry then raise exception 'New sites are not allowed; choose an assigned site'; end if;
    insert into public.work_sites(organisation_id, name, site_type, latitude, longitude, is_approved, created_by)
    values (e.organisation_id, trim(p_new_site_name), 'customer', p_lat, p_lng, false, auth.uid()) returning * into v_site;
    v_flag := true; v_reasons := v_reasons || 'new site pending approval';
  elsif p_site_id is not null then
    select * into v_site from public.work_sites where id = p_site_id and organisation_id = e.organisation_id;
    if not found then raise exception 'Unknown site'; end if;
  end if;

  -- no site chosen: check against the employee's primary site, or else the company's office,
  -- so "not at a specific site" can't be used to skip the location check
  if v_site.id is null then
    select s.* into v_site from public.employee_site_assignments a join public.work_sites s on s.id = a.site_id
     where a.employee_id = p_employee and a.is_primary and s.is_active and s.is_approved
       and a.valid_from <= v_date and (a.valid_to is null or a.valid_to >= v_date)
     order by a.valid_from desc limit 1;
    if v_site.id is null then
      select * into v_site from public.work_sites
       where organisation_id = e.organisation_id and site_type = 'office' and is_active and is_approved
       order by created_at limit 1;
    end if;
  end if;

  -- geofence. Modes: off / record / flag / block. "block" refuses a live punch made away from the office or an
  -- approved onsite location; offline punches (already happened) and HR/admin entries are only flagged.
  select * into gs from public.geofence_settings where organisation_id = e.organisation_id and (site_id = v_site.id or site_id is null)
    order by site_id nulls last limit 1;
  v_mode := case when cs.gps_mode = 'off' then 'off' when cs.gps_mode = 'block' or gs.mode = 'block' then 'block'
                 when gs.mode is not null then gs.mode else cs.gps_mode end;
  v_enforce := v_mode = 'block' and p_source = 'online';
  if v_enforce and (p_lat is null or p_lng is null) then
    raise exception 'Location is needed to clock in or out. Turn on location (GPS) for this app, allow it, and try again.';
  end if;
  if v_mode <> 'off' and p_lat is not null and p_lng is not null and v_site.latitude is not null then
    v_dist := public.geo_distance_m(p_lat, p_lng, v_site.latitude, v_site.longitude);
    -- allowance for GPS error is capped at the "required accuracy" (default 150 m)
    v_within := v_dist <= v_site.radius_m + coalesce(gs.extra_tolerance_m, 50) + least(coalesce(p_accuracy, 0), coalesce(gs.require_accuracy_m, 150))
                and public.site_usable(v_site.id, p_employee, v_date);
    if p_accuracy is not null and p_accuracy > coalesce(gs.require_accuracy_m, 150) then v_gps := 'low_accuracy'; end if;
    if not v_within and v_mode = 'block' then
      -- not at the chosen/usual site: any other usable site they are standing at is fine (office or onsite location)
      select s.* into v_near
        from public.work_sites s
       where s.organisation_id = e.organisation_id and s.latitude is not null and public.site_usable(s.id, p_employee, v_date)
       order by public.geo_distance_m(p_lat, p_lng, s.latitude, s.longitude) limit 1;
      if v_near.id is not null then
        v_near_dist := public.geo_distance_m(p_lat, p_lng, v_near.latitude, v_near.longitude);
        if v_near_dist <= v_near.radius_m + coalesce(gs.extra_tolerance_m, 50) + least(coalesce(p_accuracy, 0), coalesce(gs.require_accuracy_m, 150)) then
          v_site := v_near; v_dist := v_near_dist; v_within := true;
        end if;
      end if;
      if not v_within then
        if v_enforce then
          raise exception 'You are % from %. Clock in / out is allowed only at the office or an approved onsite location.%',
            case when coalesce(v_near_dist, v_dist) >= 1000 then round((coalesce(v_near_dist, v_dist) / 1000)::numeric, 1) || ' km' else round(coalesce(v_near_dist, v_dist)) || ' m' end,
            coalesce(v_near.name, v_site.name),
            case when p_accuracy is not null and p_accuracy > coalesce(gs.require_accuracy_m, 150) then ' Your GPS signal is weak (±' || round(p_accuracy) || ' m) — step outside or wait a moment and try again.' else '' end;
        end if;
        v_flag := true; v_reasons := v_reasons || format('%s m outside site', round(v_dist - v_site.radius_m));
      end if;
    elsif not v_within and v_mode = 'flag' then
      v_flag := true; v_reasons := v_reasons || format('%s m outside site', round(v_dist - v_site.radius_m));
    end if;
  elsif v_mode = 'off' then
    v_gps := 'disabled';
  elsif v_mode = 'block' and v_site.latitude is null and v_enforce then
    raise exception 'No office location is set up for attendance. Ask HR to add the office in Field Staff › Site Management.';
  end if;

  insert into public.attendance_events(organisation_id, employee_id, event_type, work_date, occurred_at, method, source, site_id,
    latitude, longitude, accuracy_m, gps_status, distance_from_site_m, within_geofence, face_attempt_id, device_id, client_event_id,
    is_flagged, flag_reason, remarks, created_by)
  values (e.organisation_id, p_employee, v_type, v_date, v_at, p_method, p_source, v_site.id,
    case when v_mode = 'off' then null else p_lat end, case when v_mode = 'off' then null else p_lng end, p_accuracy,
    v_gps, v_dist, v_within, p_face_attempt, p_device, p_client_event_id,
    v_flag, nullif(array_to_string(v_reasons, '; '), ''), p_remarks, auth.uid())
  returning id into v_id;

  perform public.recompute_attendance_day(p_employee, v_date);
  select * into v_rec from public.attendance_records where employee_id = p_employee and work_date = v_date;

  return jsonb_build_object('event_id', v_id, 'event_type', v_type, 'occurred_at', v_at, 'work_date', v_date,
    'flagged', v_flag, 'flag_reason', array_to_string(v_reasons, '; '), 'within_geofence', v_within,
    'status', v_rec.status, 'is_late', v_rec.is_late, 'late_minutes', v_rec.late_minutes, 'worked_minutes', v_rec.worked_minutes,
    'duplicate', false);
end $$;

create or replace function public.my_home() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_emp uuid := public.current_employee_id(); v_org uuid := public.current_org_id(); v_year int;
begin
  if v_emp is null then return null; end if;
  v_year := public.leave_year_of(v_org, current_date);
  return jsonb_build_object(
    'today', (select row_to_json(r) from public.attendance_records r where employee_id = v_emp and work_date = (now() at time zone public.org_timezone(v_org))::date),
    'open_session', (select row_to_json(x) from (select event_type, occurred_at, site_id from public.attendance_events where employee_id = v_emp order by occurred_at desc limit 1) x),
    'shift', (select row_to_json(s) from public.employee_shift(v_emp, current_date) s),
    'balances', (select coalesce(jsonb_agg(jsonb_build_object('leave_type_id', lt.id, 'name', lt.name, 'code', lt.code, 'color', lt.color,
                    'balance', coalesce(lb.balance, 0), 'available', public.leave_available(v_emp, lt.id, v_year), 'used', coalesce(lb.used,0),
                    'accrues', exists (select 1 from public.leave_policies lp where lp.leave_type_id = lt.id and lp.is_active and lp.accrual_frequency <> 'none')) order by lt.name), '[]')
                 from public.leave_types lt left join public.leave_balances lb on lb.leave_type_id = lt.id and lb.employee_id = v_emp and lb.leave_year = v_year
                 join public.employees me on me.id = v_emp
                 where lt.organisation_id = v_org and lt.is_active and lt.requires_balance
                   and (lt.gender_restriction is null or lt.gender_restriction = me.gender)),
    'latest_payslip', (select row_to_json(x) from (select ps.id, ps.period_month, pe.net_pay, pe.gross_earnings from public.payslips ps join public.payroll_entries pe on pe.id = ps.entry_id
                        where ps.employee_id = v_emp order by ps.period_month desc limit 1) x),
    'claims', (select jsonb_build_object('pending', count(*) filter (where status = 'submitted'), 'approved', count(*) filter (where status = 'approved'),
                 'pending_amount', coalesce(sum(amount) filter (where status in ('submitted','approved')), 0)) from public.expense_claims where employee_id = v_emp),
    'pending_tasks', (select count(*) from public.approval_tasks where approver_user_id = auth.uid() and status = 'pending')
                   + (select count(*) from public.onboarding_tasks t join public.onboarding_cases c on c.id = t.case_id where c.employee_id = v_emp and t.owner_role = 'employee' and t.status = 'pending')
                   + (select count(*) from public.appraisal_reviews where employee_id = v_emp and stage = 'self' and status = 'pending'),
    'learning', (select jsonb_build_object('enrolled', count(*), 'completed', count(*) filter (where status = 'completed'), 'avg_progress', coalesce(round(avg(progress)),0),
                   'due_soon', count(*) filter (where status not in ('completed','withdrawn') and due_date <= current_date + 7)) from public.course_enrolments where employee_id = v_emp),
    'holidays', (select coalesce(jsonb_agg(jsonb_build_object('date', holiday_date, 'name', name, 'type', holiday_type) order by holiday_date), '[]') from (
                   select * from public.holidays where organisation_id = v_org and holiday_date >= current_date order by holiday_date limit 5) h),
    'face', (select jsonb_build_object('status', coalesce((select status from public.face_enrolments where employee_id = v_emp), 'not_enrolled'),
                                        'consent', public.has_consent(v_emp, 'biometric'), 'location_consent', public.has_consent(v_emp, 'location'))),
    'settings', (select jsonb_build_object('face_required', cs.face_recognition_enabled and cs.face_required_for_clock, 'face_enabled', cs.face_recognition_enabled,
                    'gps_mode', cs.gps_mode, 'allow_new_site', cs.allow_new_site_entry, 'match_threshold', cs.face_match_threshold,
                    'antispoof_threshold', cs.face_antispoof_threshold, 'liveness_threshold', cs.face_liveness_threshold, 'face_provider', cs.face_provider,
                    'min_samples', cs.face_min_samples)
                 from public.company_settings cs where cs.organisation_id = v_org),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'latitude', s.latitude, 'longitude', s.longitude, 'radius_m', s.radius_m,
                 'assigned', exists (select 1 from public.employee_site_assignments a where a.site_id = s.id and a.employee_id = v_emp and (a.valid_to is null or a.valid_to >= current_date)),
                 'primary', exists (select 1 from public.employee_site_assignments a where a.site_id = s.id and a.employee_id = v_emp and a.is_primary),
                 'site_type', s.site_type) order by s.site_type = 'office' desc, s.name), '[]')
              from public.work_sites s where s.organisation_id = v_org and public.site_usable(s.id, v_emp, current_date)),
    'geofence', (select jsonb_build_object('extra_tolerance_m', coalesce(gs.extra_tolerance_m, 50), 'require_accuracy_m', coalesce(gs.require_accuracy_m, 150))
                 from (select 1) x left join public.geofence_settings gs on gs.organisation_id = v_org and gs.site_id is null)
  );
end $$;
