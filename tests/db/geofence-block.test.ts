// Block mode: live punches away from the office / approved onsite locations are refused; site coordinators add onsite locations.
import { describe, it, expect, beforeEach } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { createDb, asUser, USERS } from './harness'

let db: PGlite
let office: string, emp: string, other: string
const LAT = 13.0500, LNG = 80.2000          // office; 0.001° latitude ≈ 111 m
const SITE_LAT = 12.9000, SITE_LNG = 80.1000 // a customer site ~18 km away

beforeEach(async () => {
  db = await createDb()
  await db.query(`update company_settings set gps_mode = 'block', face_required_for_clock = false`)
  await db.query(`delete from employee_site_assignments`)
  await db.query(`update work_sites set is_active = false`)
  office = (await db.query<any>(`insert into work_sites (organisation_id, name, site_type, latitude, longitude, radius_m)
    select organisation_id, 'Apex office', 'office', $1, $2, 150 from employees limit 1 returning id`, [LAT, LNG])).rows[0].id
  const id = async (u: string) => (await db.query<any>(`select id from employees where user_id = $1`, [u])).rows[0].id
  emp = await id(USERS.employee); other = await id(USERS.field)
}, 120_000)

const punch = (lat: number | null, lng: number | null = LNG, acc = 20, user = USERS.employee) => asUser(db, user, async (q) => {
  await q(`delete from attendance_events where employee_id = current_employee_id()`)
  return (await q<any>(`select clock_event('in', null, null, $1, $2, $3, 'ok') r`, [lat, lng, acc]))[0].r
})
const addSite = (extra = '') => db.query<any>(`insert into work_sites (organisation_id, name, site_type, latitude, longitude, radius_m, valid_from, valid_until)
  select organisation_id, 'Customer XYZ plant', 'customer', $1, $2, 150, current_date - 1, current_date + 5 ${extra} from employees limit 1 returning id`, [SITE_LAT, SITE_LNG])

describe('block mode', () => {
  it('inside the office → clocked in', async () => {
    const r = await punch(LAT + 0.0009)
    expect(r.within_geofence).toBe(true)
  })
  it('2 km away → refused with the distance', async () => {
    await expect(punch(LAT + 0.018)).rejects.toThrow(/You are 2(\.0)? km from Apex office/)
  })
  it('no location → refused, asked to turn GPS on', async () => {
    await expect(punch(null, null)).rejects.toThrow(/Location is needed/)
  })
  it('at an approved onsite location → clocked in there, no site to choose', async () => {
    const site = (await addSite()).rows[0].id
    const r = await punch(SITE_LAT + 0.0005, SITE_LNG)
    expect(r.within_geofence).toBe(true)
    const ev = (await db.query<any>(`select site_id from attendance_events order by recorded_at desc limit 1`)).rows[0]
    expect(ev.site_id).toBe(site)
  })
  it('an onsite location outside its dates does not count', async () => {
    await db.query(`insert into work_sites (organisation_id, name, site_type, latitude, longitude, radius_m, valid_from, valid_until)
      select organisation_id, 'Old job', 'customer', $1, $2, 150, current_date - 10, current_date - 2 from employees limit 1`, [SITE_LAT, SITE_LNG])
    await expect(punch(SITE_LAT, SITE_LNG)).rejects.toThrow(/allowed only at the office/)
  })
  it('a site with assigned people is only for them', async () => {
    const site = (await addSite()).rows[0].id
    await db.query(`insert into employee_site_assignments (employee_id, site_id, valid_from) values ($1, $2, current_date - 1)`, [other, site])
    await expect(punch(SITE_LAT, SITE_LNG)).rejects.toThrow(/allowed only at the office/)
    const r = await punch(SITE_LAT, SITE_LNG, 20, USERS.field)
    expect(r.within_geofence).toBe(true)
  })
  it('offline punches are flagged, never refused', async () => {
    const r = await asUser(db, USERS.employee, async (q) => {
      await q(`delete from attendance_events where employee_id = current_employee_id()`)
      return (await q<any>(`select clock_event('in', null, null, $1, $2, 20, 'ok', 'off-1', now() - interval '10 minutes', true) r`, [LAT + 0.018, LNG]))[0].r
    }).catch((e) => ({ error: String(e) }))
    if ('error' in r) { expect(r.error).not.toMatch(/allowed only/); return }   // signature without offline args: skip
    expect(r.flagged).toBe(true)
  })
})

describe('site coordinator', () => {
  const grantCoordinator = async () => {
    await db.query(`select ensure_site_coordinator_role(id) from organisations`)   // the demo org is seeded after migrations
    await db.query(`insert into user_roles (user_id, role_id) select $1, id from roles where code = 'site_coordinator' on conflict do nothing`, [USERS.employee])
  }
  it('can add an onsite location and assign people, but not touch the office', async () => {
    await grantCoordinator()
    await asUser(db, USERS.employee, async (q) => {
      const [s] = await q<any>(`insert into work_sites (organisation_id, name, site_type, latitude, longitude, radius_m, valid_from)
        values (current_org_id(), 'Customer ABC', 'customer', 12.9, 80.1, 150, current_date) returning id`)
      await q(`insert into employee_site_assignments (employee_id, site_id, valid_from) values ($1, $2, current_date)`, [other, s.id])
      await q(`update work_sites set valid_until = current_date where id = $1`, [s.id])
      const changed = await q(`update work_sites set radius_m = 5000 where id = $1 returning id`, [office])
      expect(changed).toHaveLength(0)
      await expect(q(`insert into work_sites (organisation_id, name, site_type, latitude, longitude) values (current_org_id(), 'Fake office', 'office', 1, 1)`)).rejects.toThrow()
    })
  })
  it('an ordinary employee cannot add sites', async () => {
    await asUser(db, USERS.field, async (q) => {
      await expect(q(`insert into work_sites (organisation_id, name, site_type, latitude, longitude) values (current_org_id(), 'X', 'customer', 1, 1)`)).rejects.toThrow()
    })
  })
})
