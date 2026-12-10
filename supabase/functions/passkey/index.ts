// Phone biometrics for attendance (passkeys / WebAuthn).
// The phone's fingerprint or face unlock signs a one-time challenge; this function checks the signature and only
// then records the punch through public.passkey_clock (service role). No biometric data reaches the server.
//
// Self-contained so it can be pasted into the Supabase dashboard: Edge Functions › Deploy a new function ›
// name "passkey" › paste › Deploy. Optional secret PASSKEY_ORIGINS = comma-separated app addresses
// (default: https://apex-hrms-lic2.vercel.app plus localhost for development).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4'
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from 'npm:@simplewebauthn/server@13.1.1'
import { isoBase64URL } from 'npm:@simplewebauthn/server@13.1.1/helpers'

const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } })

const ORIGINS = (Deno.env.get('PASSKEY_ORIGINS') ?? 'https://apex-hrms-lic2.vercel.app,http://localhost:5173,http://127.0.0.1:5173')
  .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const origin = (req.headers.get('origin') ?? '').replace(/\/$/, '')
  if (!ORIGINS.includes(origin)) return json({ error: `Phone biometrics are not allowed from ${origin || 'this address'}` }, 403)
  const rpID = new URL(origin).hostname

  const url = Deno.env.get('SUPABASE_URL')!
  const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } }, auth: { persistSession: false },
  })
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })

  const { data: who } = await caller.auth.getUser()
  const user = who?.user
  if (!user) return json({ error: 'Not signed in' }, 401)
  const { data: empId } = await caller.rpc('current_employee_id')
  if (!empId) return json({ error: 'Your login is not linked to an employee record' }, 403)
  const { data: canClock } = await caller.rpc('has_permission', { p_code: 'attendance.clock' })
  if (!canClock) return json({ error: 'Not authorised to record attendance' }, 403)

  let body: any
  try { body = await req.json() } catch { return json({ error: 'Invalid JSON' }, 400) }

  const { data: emp } = await admin.from('employees').select('id, organisation_id, first_name, last_name, status').eq('id', empId).single()
  if (!emp || ['exited', 'inactive'].includes(emp.status)) return json({ error: 'Not allowed' }, 403)
  const { data: cs } = await admin.from('company_settings').select('clock_verification, face_spot_check_percent').eq('organisation_id', emp.organisation_id).single()
  const creds = (await admin.from('passkey_credentials').select('*').eq('employee_id', emp.id)).data ?? []

  const saveChallenge = (purpose: string, challenge: string, spot = false, minutes = 5) =>
    admin.from('passkey_challenges').insert({ user_id: user.id, purpose, challenge, spot_face: spot, expires_at: new Date(Date.now() + minutes * 60_000).toISOString() })
  const openChallenge = async (purpose: string) =>
    (await admin.from('passkey_challenges').select('*').eq('user_id', user.id).eq('purpose', purpose).is('used_at', null)
      .gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1).maybeSingle()).data
  const useChallenge = (id: string) => admin.from('passkey_challenges').update({ used_at: new Date().toISOString() }).eq('id', id)

  try {
    switch (body.action) {
      // ---------- register this phone ----------
      case 'register-options': {
        const options = await generateRegistrationOptions({
          rpName: 'Apex HRMS', rpID,
          userName: user.email ?? user.id, userDisplayName: `${emp.first_name} ${emp.last_name ?? ''}`.trim(),
          userID: new TextEncoder().encode(user.id),
          attestationType: 'none', timeout: 60_000,
          excludeCredentials: creds.filter((c) => c.status !== 'revoked').map((c) => ({ id: c.credential_id, transports: c.transports })),
          authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        })
        await saveChallenge('register', options.challenge)
        return json({ options })
      }
      case 'register-verify': {
        const ch = await openChallenge('register')
        if (!ch) return json({ error: 'Registration timed out. Please try again.' }, 400)
        const v = await verifyRegistrationResponse({
          response: body.response, expectedChallenge: ch.challenge, expectedOrigin: ORIGINS, expectedRPID: rpID, requireUserVerification: true,
        })
        await useChallenge(ch.id)
        if (!v.verified || !v.registrationInfo) return json({ error: 'The phone could not be verified' }, 400)
        const c = v.registrationInfo.credential
        const firstPhone = !creds.some((x) => x.status === 'active')
        const status = firstPhone ? 'active' : 'pending'
        const { error } = await admin.from('passkey_credentials').insert({
          organisation_id: emp.organisation_id, employee_id: emp.id, user_id: user.id,
          credential_id: c.id, public_key: isoBase64URL.fromBuffer(c.publicKey), counter: c.counter,
          transports: c.transports ?? [], device_label: String(body.device_label ?? '').slice(0, 80) || null, status,
          decided_at: firstPhone ? new Date().toISOString() : null,
        })
        if (error) return json({ error: /duplicate/i.test(error.message) ? 'This phone is already registered' : error.message }, 400)
        return json({ status })
      }

      // ---------- clock in / out ----------
      case 'clock-options': {
        if (!cs || cs.clock_verification === 'face') return json({ error: 'Phone biometrics are switched off; use the face check' }, 400)
        const active = creds.filter((c) => c.status === 'active')
        if (!active.length) return json({ error: 'No approved phone yet. Register this phone in My profile, or use the face check.' }, 400)
        // a punch picked for a random face check stays a face check for 30 minutes (asking again does not re-roll it)
        const spot = await openChallenge('clock')
        if (spot?.spot_face) return json({ spot_face: true })
        if (cs.clock_verification === 'device_spot_face' && Math.random() * 100 < (cs.face_spot_check_percent ?? 20)) {
          await saveChallenge('clock', 'spot', true, 30)
          return json({ spot_face: true })
        }
        const options = await generateAuthenticationOptions({
          rpID, userVerification: 'required', timeout: 60_000,
          allowCredentials: active.map((c) => ({ id: c.credential_id, transports: c.transports })),
        })
        await saveChallenge('clock', options.challenge)
        return json({ options })
      }
      case 'clock': {
        const ch = await openChallenge('clock')
        if (!ch || ch.spot_face) return json({ error: 'Clock-in timed out. Please try again.' }, 400)
        const cred = creds.find((c) => c.credential_id === body.response?.id)
        if (!cred) return json({ error: 'This phone is not registered for your account' }, 400)
        if (cred.status !== 'active') return json({ error: cred.status === 'pending' ? 'This phone is waiting for HR approval' : 'This phone was removed. Register it again.' }, 400)
        const v = await verifyAuthenticationResponse({
          response: body.response, expectedChallenge: ch.challenge, expectedOrigin: ORIGINS, expectedRPID: rpID, requireUserVerification: true,
          credential: { id: cred.credential_id, publicKey: isoBase64URL.toBuffer(cred.public_key), counter: Number(cred.counter), transports: cred.transports },
        })
        await useChallenge(ch.id)
        if (!v.verified) return json({ error: 'Fingerprint / face unlock could not be verified' }, 400)
        const p = body.punch ?? {}
        const { data, error } = await admin.rpc('passkey_clock', {
          p_user: user.id, p_credential: cred.id, p_new_counter: v.authenticationInfo.newCounter,
          p_event_type: p.event_type ?? 'auto', p_site_id: p.site_id ?? null, p_lat: p.lat ?? null, p_lng: p.lng ?? null,
          p_accuracy: p.accuracy ?? null, p_gps_status: p.gps_status ?? 'disabled', p_client_event_id: p.client_event_id ?? null,
        })
        if (error) return json({ error: error.message }, 400)
        return json(data)
      }
      default:
        return json({ error: 'Unknown action' }, 400)
    }
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})
