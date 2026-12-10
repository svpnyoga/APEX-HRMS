import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Fingerprint, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { db, rpc, unwrap } from '@/lib/api'
import { useAuth } from '@/app/auth'
import { useAction } from '@/hooks/data'
import { useConfirm } from '@/components/common/confirm'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader } from '@/components/ui/misc'
import { fmtDateTime } from '@/lib/utils'
import { phoneBiometricsAvailable, registerThisPhone, passkeyError } from '@/lib/passkey'

export function useMyPhones() {
  const { access } = useAuth()
  return useQuery({
    queryKey: ['my-passkeys', access?.employee_id],
    enabled: !!access?.employee_id,
    queryFn: () => unwrap<any[]>(db.from('passkey_credentials').select('id, status, device_label, created_at, last_used_at').eq('employee_id', access!.employee_id!).neq('status', 'revoked').order('created_at')),
  })
}
export function useClockVerification() {
  return useQuery({ queryKey: ['company-settings', 'clock-verification'], retry: false,
    queryFn: async () => { const { data, error } = await db.from('company_settings').select('clock_verification, face_spot_check_percent').maybeSingle(); return error ? { clock_verification: 'face' } : (data ?? { clock_verification: 'face' }) } })
}

/** Employee's own phones for fingerprint / face-unlock clock-in. The first phone works at once; others need HR approval. */
export function PhoneBiometricsCard() {
  const mode = useClockVerification().data?.clock_verification ?? 'face'
  const phones = useMyPhones()
  const confirm = useConfirm()
  const [ok, setOk] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { phoneBiometricsAvailable().then(setOk) }, [])
  const remove = useAction((id: string) => rpc('remove_my_passkey', { p_id: id }), { success: 'Phone removed', invalidate: [['my-passkeys']] })
  if (mode === 'face') return null
  const list = phones.data ?? []
  const register = async () => {
    setBusy(true)
    try {
      const r = await registerThisPhone()
      toast.success(r.status === 'active' ? 'This phone is registered. Clock in with your fingerprint or face unlock.' : 'Phone registered — waiting for HR approval before you can use it.')
      phones.refetch()
    } catch (e) { toast.error(passkeyError(e)) } finally { setBusy(false) }
  }
  return (
    <Card>
      <CardHeader title="Phone fingerprint / face unlock" description="Clock in with the same fingerprint or face you use to unlock this phone. Your fingerprint and face never leave the phone." />
      <div className="space-y-3 px-5 pb-5">
        {list.length === 0 && <p className="text-sm text-muted">No phone registered yet. Register it once with HR present.</p>}
        {list.map((p) => (
          <div key={p.id} className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2">
            <div className="min-w-0">
              <p className="text-sm font-medium">{p.device_label || 'Phone'} <Badge tone={p.status === 'active' ? 'success' : 'warning'} className="ml-1">{p.status === 'active' ? 'Active' : 'Waiting for HR'}</Badge></p>
              <p className="text-xs text-muted">Added {fmtDateTime(p.created_at)}{p.last_used_at ? ` · last used ${fmtDateTime(p.last_used_at)}` : ''}</p>
            </div>
            <Button size="sm" variant="ghost" aria-label="Remove phone" onClick={async () => { if ((await confirm({ title: 'Remove this phone?', description: 'You will not be able to clock in with it any more.', danger: true, confirmLabel: 'Remove' })).ok) remove.mutate(p.id) }}><Trash2 /></Button>
          </div>
        ))}
        {ok === false ? (
          <p className="text-sm text-warning">This phone or browser cannot use fingerprint / face unlock for apps. Set a screen lock with fingerprint or face on the phone, and use Chrome (Android) or Safari (iPhone).</p>
        ) : (
          <Button loading={busy} onClick={register} disabled={ok === null}><Fingerprint /> {list.length ? 'Register this phone too' : 'Register this phone'}</Button>
        )}
        {list.length > 0 && <p className="text-xs text-muted">A new or replaced phone needs HR approval before it can be used.</p>}
      </div>
    </Card>
  )
}
