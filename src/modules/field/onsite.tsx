import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Crosshair, MapPin, Plus, Pencil, CalendarX } from 'lucide-react'
import { toast } from 'sonner'
import { db, unwrap } from '@/lib/api'
import { useAuth, useMe } from '@/app/auth'
import { useAction, useDirectory } from '@/hooks/data'
import { useConfirm } from '@/components/common/confirm'
import { PageHeader, EmptyState } from '@/components/common/page'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Field, Input } from '@/components/ui/input'
import { Badge, Card } from '@/components/ui/misc'
import { fmtDate, isoDate } from '@/lib/utils'

type Site = { id: string; name: string; client_name: string | null; address: string | null; latitude: number | null; longitude: number | null; radius_m: number
  valid_from: string | null; valid_until: string | null; is_active: boolean; site_type: string; employee_site_assignments?: { employee_id: string }[] }

/** "13.18, 80.12" or a Google Maps link (…@13.18,80.12… / …q=13.18,80.12… / …!3d13.18!4d80.12…) → coordinates */
export function parseCoords(text: string): { lat: number; lng: number } | null {
  const t = text.trim()
  const m = t.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) ?? t.match(/@(-?\d+\.\d+),\s*(-?\d+\.\d+)/) ?? t.match(/[?&](?:q|ll|query)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/) ?? t.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/)
  if (!m) return null
  const lat = Number(m[1]), lng = Number(m[2])
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null
}

const today = () => isoDate()
const status = (s: Site) => !s.is_active ? 'Removed' : s.valid_until && s.valid_until < today() ? 'Ended' : s.valid_from && s.valid_from > today() ? 'Starts later' : 'Active'

/**
 * Onsite locations (for the Site Coordinator and HR): where employees may clock in when they work at a
 * customer's place. Stand at the site and tap "Use my current location", set the dates of the job and,
 * if you want, the people who work there. The office itself is managed by HR in Site Management.
 */
export function OnsiteLocationsPage() {
  const { can } = useAuth()
  const { orgId } = useMe()
  const confirm = useConfirm()
  const q = useQuery({ queryKey: ['onsite-sites'], queryFn: () => unwrap<Site[]>(db.from('work_sites').select('*, employee_site_assignments(employee_id)').neq('site_type', 'office').order('created_at', { ascending: false })) })
  const people = useDirectory().data ?? []
  const nameOf = useMemo(() => new Map(people.map((p) => [p.id, p.full_name])), [people])
  const [edit, setEdit] = useState<Partial<Site> | null>(null)
  const end = useAction((id: string) => unwrap(db.from('work_sites').update({ valid_until: isoDate(new Date(Date.now() - 86_400_000)) }).eq('id', id).select('id')),
    { success: 'Onsite location ended — it no longer works for clock-in', invalidate: [['onsite-sites']] })
  const rows = q.data ?? []
  const active = rows.filter((s) => status(s) === 'Active' || status(s) === 'Starts later')
  const past = rows.filter((s) => !active.includes(s))
  if (!can(['field.sites', 'field.manage'])) return <Card className="p-6 text-sm text-muted">Only the Site Coordinator or HR can manage onsite locations.</Card>

  const card = (s: Site) => (
    <Card key={s.id} className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">{s.name} <Badge tone={status(s) === 'Active' ? 'success' : 'neutral'} className="ml-1">{status(s)}</Badge></p>
          {(s.client_name || s.address) && <p className="text-sm text-muted">{[s.client_name, s.address].filter(Boolean).join(' · ')}</p>}
          <p className="mt-1 text-sm text-muted">Radius {s.radius_m} m · {s.valid_from ? fmtDate(s.valid_from) : 'any date'} → {s.valid_until ? fmtDate(s.valid_until) : 'no end date'}</p>
          <p className="mt-1 text-sm">{s.employee_site_assignments?.length ? `For: ${s.employee_site_assignments.map((a) => nameOf.get(a.employee_id) ?? '—').join(', ')}` : 'For: everyone'}</p>
          {s.latitude != null && <a className="mt-1 inline-flex items-center gap-1 text-sm text-primary underline" target="_blank" rel="noreferrer" href={`https://www.google.com/maps?q=${s.latitude},${s.longitude}`}><MapPin className="h-3.5 w-3.5" />Open in Maps</a>}
        </div>
        <div className="flex shrink-0 flex-col gap-1">
          <Button size="sm" variant="ghost" onClick={() => setEdit(s)}><Pencil /> Edit</Button>
          {status(s) !== 'Ended' && status(s) !== 'Removed' && <Button size="sm" variant="ghost" onClick={async () => {
            if ((await confirm({ title: `End "${s.name}"?`, description: 'From today, nobody can clock in at this location. Past attendance stays as it is.', confirmLabel: 'End now', danger: true })).ok) end.mutate(s.id)
          }}><CalendarX /> End</Button>}
        </div>
      </div>
    </Card>
  )

  return (
    <div className="space-y-4">
      <PageHeader title="Onsite locations" description="Customer sites where staff may clock in. Stand at the site and use your phone's location. A location works only between its dates; if you pick people, only they can use it."
        actions={<Button onClick={() => setEdit({ radius_m: 150, valid_from: today() })}><Plus /> Add onsite location</Button>} />
      {q.isLoading ? <p className="text-sm text-muted">Loading…</p> : !rows.length ? (
        <EmptyState title="No onsite locations yet" description="Add one when staff go to work at a customer's place." />
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-2">{active.map(card)}</div>
          {past.length > 0 && <details className="text-sm"><summary className="cursor-pointer text-muted">Ended ({past.length})</summary><div className="mt-3 grid gap-3 md:grid-cols-2">{past.map(card)}</div></details>}
        </>
      )}
      {edit && <SiteDialog site={edit} orgId={orgId!} people={people} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); q.refetch() }} />}
    </div>
  )
}

function SiteDialog({ site, orgId, people, onClose, onSaved }: { site: Partial<Site>; orgId: string; people: any[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(site.name ?? '')
  const [client, setClient] = useState(site.client_name ?? '')
  const [address, setAddress] = useState(site.address ?? '')
  const [coords, setCoords] = useState(site.latitude != null ? `${site.latitude}, ${site.longitude}` : '')
  const [radius, setRadius] = useState(String(site.radius_m ?? 150))
  const [from, setFrom] = useState(site.valid_from ?? '')
  const [until, setUntil] = useState(site.valid_until ?? '')
  const [who, setWho] = useState<string[]>(site.employee_site_assignments?.map((a) => a.employee_id) ?? [])
  const [find, setFind] = useState('')
  const [locating, setLocating] = useState(false)
  const [accuracy, setAccuracy] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const parsed = parseCoords(coords)

  const locate = () => {
    if (!navigator.geolocation) return toast.error('This device cannot give its location.')
    setLocating(true)
    navigator.geolocation.getCurrentPosition((p) => {
      setLocating(false); setCoords(`${p.coords.latitude.toFixed(6)}, ${p.coords.longitude.toFixed(6)}`); setAccuracy(Math.round(p.coords.accuracy))
    }, (e) => { setLocating(false); toast.error(e.code === 1 ? 'Location permission is off. Allow location for this app in the phone settings.' : 'Could not get a GPS fix. Step outside and try again.') },
    { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 })
  }

  const save = async () => {
    if (!name.trim()) return toast.error('Give the location a name.')
    if (!parsed) return toast.error('Set the location: tap "Use my current location" or paste a Google Maps link.')
    const r = Number(radius)
    if (!(r >= 20 && r <= 5000)) return toast.error('Radius must be between 20 and 5000 m.')
    if (from && until && until < from) return toast.error('"Until" is before "From".')
    setSaving(true)
    try {
      const row = { name: name.trim(), client_name: client.trim() || null, address: address.trim() || null, latitude: parsed.lat, longitude: parsed.lng, radius_m: r,
        valid_from: from || null, valid_until: until || null, is_active: true, is_approved: true }
      let id = site.id
      if (id) await unwrap(db.from('work_sites').update(row).eq('id', id).select('id'))
      else id = (await unwrap<any[]>(db.from('work_sites').insert({ ...row, organisation_id: orgId, site_type: 'customer' }).select('id')))[0].id
      // people: replace the list (empty = everyone may use it)
      const before = site.employee_site_assignments?.map((a) => a.employee_id) ?? []
      const removed = before.filter((x) => !who.includes(x)), added = who.filter((x) => !before.includes(x))
      if (removed.length) await unwrap(db.from('employee_site_assignments').delete().eq('site_id', id!).in('employee_id', removed).select('id'))
      if (added.length) await unwrap(db.from('employee_site_assignments').insert(added.map((e) => ({ employee_id: e, site_id: id, valid_from: from || isoDate(), valid_to: until || null }))).select('id'))
      if (site.id && (from !== (site.valid_from ?? '') || until !== (site.valid_until ?? '')) && who.length)
        await unwrap(db.from('employee_site_assignments').update({ valid_from: from || isoDate(), valid_to: until || null }).eq('site_id', id!).select('id'))
      toast.success(site.id ? 'Onsite location updated' : 'Onsite location added — staff can clock in there now')
      onSaved()
    } catch (e: any) { toast.error(e?.message ?? 'Could not save') } finally { setSaving(false) }
  }

  const list = people.filter((p) => p.status !== 'exited' && (!find || p.full_name.toLowerCase().includes(find.toLowerCase())))
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={site.id ? 'Edit onsite location' : 'Add onsite location'} size="md"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button loading={saving} onClick={save}>Save</Button></>}>
      <div className="space-y-3">
        <Field label="Name" required><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. TVS Hosur – fixture installation" /></Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Customer"><Input value={client} onChange={(e) => setClient(e.target.value)} /></Field>
          <Field label="Address / area"><Input value={address} onChange={(e) => setAddress(e.target.value)} /></Field>
        </div>
        <Field label="Location" required hint={parsed ? `${parsed.lat.toFixed(5)}, ${parsed.lng.toFixed(5)}${accuracy ? ` · GPS accuracy ±${accuracy} m` : ''}` : 'Stand at the site and tap the button, or paste a Google Maps link / "lat, lng".'}>
          <div className="flex gap-2">
            <Input value={coords} onChange={(e) => { setCoords(e.target.value); setAccuracy(null) }} placeholder="Google Maps link or 13.1849, 80.1220" />
            <Button type="button" variant="secondary" loading={locating} onClick={locate}><Crosshair /> Use my current location</Button>
          </div>
        </Field>
        {accuracy != null && accuracy > 100 && <p className="text-sm text-warning">GPS accuracy is only ±{accuracy} m. Step into the open and tap again for a better fix.</p>}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Radius (m)" hint="150 m suits most sites"><Input type="number" min={20} max={5000} value={radius} onChange={(e) => setRadius(e.target.value)} /></Field>
          <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="Until" hint="Empty = until you end it"><Input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></Field>
        </div>
        <Field label="Who works here" hint={who.length ? `${who.length} selected — only they can clock in here` : 'Nobody selected = any employee can clock in here'}>
          <Input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search people" />
          <div className="mt-2 flex max-h-48 flex-wrap gap-2 overflow-y-auto">
            {list.map((p) => {
              const on = who.includes(p.id)
              return <button key={p.id} type="button" aria-pressed={on} onClick={() => setWho(on ? who.filter((x) => x !== p.id) : [...who, p.id])}
                className={`rounded-full border px-3 py-1 text-sm ${on ? 'border-primary bg-primary/10 text-primary' : 'border-line text-muted'}`}>{on ? '✓ ' : ''}{p.full_name}</button>
            })}
          </div>
        </Field>
      </div>
    </Dialog>
  )
}
