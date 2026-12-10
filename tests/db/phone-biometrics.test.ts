// Phone biometrics (passkeys): punches recorded only through passkey_clock after the edge function verified the phone.
import { describe, it, expect, beforeAll } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { createDb, asUser, USERS } from './harness'

let db: PGlite
let emp: string, other: string, cred: string, pending: string
const clock = (c = cred, user = USERS.employee) => db.query<any>(`select passkey_clock($1, $2, 5, 'auto', null, null, null, null, 'disabled', null) r`, [user, c]).then((r) => r.rows[0].r)

beforeAll(async () => {
  db = await createDb()
  await db.query(`update company_settings set clock_verification = 'device', gps_mode = 'flag', face_required_for_clock = true`)
  const id = async (u: string) => (await db.query<any>(`select id from employees where user_id = $1`, [u])).rows[0].id
  emp = await id(USERS.employee); other = await id(USERS.field)
  await db.query(`delete from attendance_events where employee_id = $1`, [emp])
  const add = async (e: string, u: string, cid: string, status: string) => (await db.query<any>(
    `insert into passkey_credentials (organisation_id, employee_id, user_id, credential_id, public_key, status, device_label)
     select organisation_id, id, $2, $3, 'pk', $4, 'Android – Chrome' from employees where id = $1 returning id`, [e, u, cid, status])).rows[0].id
  cred = await add(emp, USERS.employee, 'cred-1', 'active')
  pending = await add(emp, USERS.employee, 'cred-2', 'pending')
  await add(other, USERS.field, 'cred-3', 'active')
}, 120_000)

describe('phone biometrics', () => {
  it('a verified phone clocks in and then out, recorded as biometric', async () => {
    const a = await clock(); expect(a.outcome).toBe('matched'); expect(a.event_type).toBe('in')
    const b = await clock(); expect(b.event_type).toBe('out')
    const ev = (await db.query<any>(`select method, remarks from attendance_events where employee_id = $1 order by occurred_at`, [emp])).rows
    expect(ev.map((e: any) => e.method)).toEqual(['biometric', 'biometric'])
    expect(ev[0].remarks).toMatch(/Phone biometrics \(Android – Chrome\)/)
    expect(Number((await db.query<any>(`select counter from passkey_credentials where id = $1`, [cred])).rows[0].counter)).toBe(5)
  })
  it('a phone waiting for HR approval cannot clock', async () => {
    await expect(clock(pending)).rejects.toThrow(/not approved/)
  })
  it("someone else's phone key cannot clock for this employee", async () => {
    await expect(clock(cred, USERS.field)).rejects.toThrow(/not approved/)
  })
  it('in phone mode a plain punch (no face, no phone check) is refused', async () => {
    await asUser(db, USERS.employee, async (q) => {
      await expect(q(`select clock_event('in')`)).rejects.toThrow(/fingerprint \/ face unlock/)
    })
  })
  it('when the company switches back to face only, phone punches stop', async () => {
    await db.query(`update company_settings set clock_verification = 'face'`)
    await expect(clock()).rejects.toThrow(/switched off/)
    await db.query(`update company_settings set clock_verification = 'device'`)
  })
  it('employees see only their own phones; HR sees all and approves', async () => {
    const mine = await asUser(db, USERS.employee, (q) => q<any>(`select employee_id from passkey_credentials`))
    expect(new Set(mine.map((r: any) => r.employee_id))).toEqual(new Set([emp]))
    await asUser(db, USERS.employee, async (q) => { await expect(q(`select decide_passkey($1, 'active')`, [pending])).rejects.toThrow(/Not authorised/) })
    const all = await asUser(db, USERS.hr, (q) => q<any>(`select id from passkey_credentials`))
    expect(all.length).toBe(3)
    await asUser(db, USERS.hr, (q) => q(`select decide_passkey($1, 'active')`, [pending]))
    expect((await clock(pending)).outcome).toBe('matched')
  })
  it('an employee can remove their own phone, after which it cannot clock', async () => {
    await asUser(db, USERS.employee, (q) => q(`select remove_my_passkey($1)`, [cred]))
    await expect(clock(cred)).rejects.toThrow(/not approved/)
  })
  it('clients cannot call passkey_clock or write credentials directly', async () => {
    await asUser(db, USERS.employee, async (q) => {
      await expect(q(`select passkey_clock($1, $2, 1)`, [USERS.employee, pending])).rejects.toThrow(/permission denied/)
      await expect(q(`insert into passkey_credentials (organisation_id, employee_id, user_id, credential_id, public_key, status) select organisation_id, id, $1, 'x', 'y', 'active' from employees where id = $2`, [USERS.employee, emp])).rejects.toThrow()
    })
  })
})
