import { startAuthentication, startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser'
import { supabase } from '@/lib/supabase'

/**
 * Phone biometrics (fingerprint / face unlock) through passkeys (WebAuthn).
 * The phone verifies the person and signs a one-time challenge; the "passkey" edge function checks the
 * signature and records the punch. No fingerprint or face data ever leaves the phone.
 */

async function call<T = any>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.functions.invoke('passkey', { body: { action, ...body } })
  if (error) {
    let msg = error.message
    try { msg = (await (error as any).context?.json())?.error ?? msg } catch { /* not JSON */ }
    if (/Failed to send a request|Function not found|404/i.test(msg)) msg = 'Phone biometrics are not set up on the server yet (edge function "passkey"). Ask the administrator.'
    throw new Error(msg)
  }
  return data as T
}

/** true when this phone/browser can do fingerprint / face unlock for web apps */
export async function phoneBiometricsAvailable(): Promise<boolean> {
  try {
    return browserSupportsWebAuthn() && !!(await (window as any).PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.())
  } catch { return false }
}

/** a short name for this phone, shown to HR (e.g. "Android – Chrome") */
export function deviceLabel() {
  const ua = navigator.userAgent
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : 'Device'
  const model = ua.match(/Android [\d.]+; ([^;)]+)/)?.[1]?.trim()
  const br = (navigator as any).brave ? 'Brave' : /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser'
  return [os, model && model !== 'K' ? model : null, br].filter(Boolean).join(' – ')
}

/** turn browser errors into something an employee understands */
export function passkeyError(e: any): string {
  const n = e?.name ?? e?.cause?.name
  if (n === 'NotAllowedError' || n === 'AbortError') return 'Fingerprint / face unlock was cancelled or timed out. Try again, or use the face check.'
  if (n === 'InvalidStateError') return 'This phone is already registered.'
  if (n === 'NotSupportedError' || n === 'SecurityError') return 'This phone or browser cannot use fingerprint / face unlock here. Use Chrome (Android) or Safari (iPhone), or the face check.'
  return e?.message ?? 'Phone biometrics failed'
}

export async function registerThisPhone(): Promise<{ status: 'active' | 'pending' }> {
  const label = deviceLabel()
  const { options } = await call<{ options: any }>('register-options', { device_label: label })
  const response = await startRegistration({ optionsJSON: options })
  return call('register-verify', { response, device_label: label })
}

export type Punch = { event_type: 'in' | 'out'; site_id: string | null; lat: number | null; lng: number | null; accuracy: number | null; gps_status: string; client_event_id: string }

/** returns { spot_face: true } when this punch was picked for a random face check, otherwise the recorded punch */
export async function clockWithPhone(punch: Punch): Promise<any> {
  const opt = await call<{ options?: any; spot_face?: boolean }>('clock-options')
  if (opt.spot_face) return { spot_face: true }
  const response = await startAuthentication({ optionsJSON: opt.options })
  return call('clock', { response, punch })
}
