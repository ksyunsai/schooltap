import type { GuardianTarget, RideEvent } from './guardian-fcm.ts';

const encoder = new TextEncoder();
const fields = 'id,school_id,student_id,vehicle_id,event_type,tagged_at_ms,auto_gps';
type RideRow = { id: string; school_id: string; student_id: string; vehicle_id: string; event_type: RideEvent; tagged_at_ms: number; auto_gps: boolean };

export function rideTtl(ride: RideRow, now: number) {
  if (!Number.isSafeInteger(ride.tagged_at_ms) || ride.tagged_at_ms <= 0 || ride.tagged_at_ms > now + 60000) return 0;
  let prefix: string, lifetimeSeconds: number;
  switch (ride.event_type) {
    case 'BOARD':
    case 'ALIGHT':
      prefix = 'nfc'; lifetimeSeconds = 1800; break;
    case 'APPROACHING_10M':
      if (ride.auto_gps !== true) return 0;
      prefix = 'eta'; lifetimeSeconds = 600; break;
    case 'NO_ALIGHT_1H':
      // Legacy "noalight-" rows are indistinguishable from the simulation button.
      // Only a trusted scheduler may submit a separately identified live reminder.
      prefix = 'noalight-live'; lifetimeSeconds = 900; break;
    default: return 0;
  }
  if (ride.id !== prefix + '-' + ride.student_id + '-' + ride.tagged_at_ms) return 0;
  return Math.max(0, lifetimeSeconds - Math.max(0, Math.ceil((now - ride.tagged_at_ms) / 1000)));
}

type Sender = (target: GuardianTarget, kind: RideEvent, eventId: string, ttl: number, childRef: string) => Promise<string>;
type Config = { projectUrl: string; serviceKey: string; dispatchSecret: string; send: Sender };

export function createGuardianDispatcher({ projectUrl, serviceKey, dispatchSecret, send }: Config, http: typeof fetch = fetch, now = Date.now) {
  const rest = new URL('/rest/v1/', projectUrl);
  const auth = { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' };
  const asHex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  const response = (status: number, data: unknown) => Response.json(data, { status,
    headers: status === 503 ? { 'Cache-Control': 'no-store', 'Retry-After': '60' } : { 'Cache-Control': 'no-store' } });
  const hmac = crypto.subtle.importKey('raw', encoder.encode(dispatchSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const sentinel = encoder.encode('guardian-dispatch-auth-v1');
  const expected = hmac.then(key => crypto.subtle.sign('HMAC', key, sentinel));
  async function callDb(path: string | URL, payload?: unknown) {
    const res = await http(new URL(path, rest), {
      method: payload === undefined ? 'GET' : 'POST', headers: auth, redirect: 'error',
      signal: AbortSignal.timeout(10000), body: payload === undefined ? undefined : JSON.stringify(payload)
    });
    if (!res.ok) throw new Error('Guardian data operation failed');
    return res;
  }
  return async (req: Request) => {
    if (req.method !== 'POST') return response(405, { error: 'POST required' });
    const supplied = req.headers.get('X-SchoolTap-Dispatch') || '';
    if (supplied.length < 32 || supplied.length > 512) return response(403, { error: 'Forbidden' });
    const suppliedKey = await crypto.subtle.importKey('raw', encoder.encode(supplied), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!await crypto.subtle.verify('HMAC', suppliedKey, await expected, sentinel)) return response(403, { error: 'Forbidden' });
    const body = await req.json().catch(() => null);
    // Values go into PostgREST filter expressions as text after URL parameter escaping.
    if (!body || typeof body.school_id !== 'string' || !body.school_id || body.school_id.length > 160 ||
        typeof body.ride_id !== 'string' || !body.ride_id || body.ride_id.length > 512) {
      return response(400, { error: 'A school and saved ride are required' });
    }
    try {
      const url = new URL('schooltap_guardian_vehicle_rides', rest);
      url.search = new URLSearchParams({ select: fields, school_id: 'eq.' + body.school_id, id: 'eq.' + body.ride_id, limit: '1' }).toString();
      const rows = await (await callDb(url)).json();
      const ride: RideRow | undefined = rows[0];
      if (!ride || ride.id !== body.ride_id || ride.school_id !== body.school_id ||
          (body.expected_vehicle_id !== undefined && ride.vehicle_id !== body.expected_vehicle_id)) {
        return response(404, { error: 'Unknown event' });
      }
      const ttl = rideTtl(ride, now());
      if (!ttl) return response(200, { skipped: true });

      const targets: GuardianTarget[] = await (await callDb('rpc/schooltap_guardian_push_targets', {
        p_school_id: ride.school_id, p_student_id: ride.student_id
      })).json();
      const eventId = asHex(await crypto.subtle.sign('HMAC', await hmac, encoder.encode(JSON.stringify([ride.school_id, ride.id]))));
      let sent = 0, expired = 0, retry = false, rejected = false;
      for (const target of targets) {
        if (typeof target.token !== 'string' || !target.token || typeof target.binding_id !== 'string' ||
            !/^[0-9a-f-]{36}$/i.test(target.binding_id) || !['ko', 'en'].includes(target.lang)) {
          rejected = true; continue;
        }
        const remainingTtl = rideTtl(ride, now());
        if (!remainingTtl) break;
        // Match the GPS alert protocol. The guardian resolves this reference against its own profiles.
        const childRef = asHex(await crypto.subtle.digest('SHA-256',
          encoder.encode(target.binding_id.toLowerCase() + ':' + ride.student_id)));
        const outcome = await send(target, ride.event_type, eventId, remainingTtl, childRef);
        if (outcome === 'sent') sent++;
        else if (outcome === 'unregistered') {
          await callDb('rpc/schooltap_guardian_drop_token', { p_device_id: target.binding_id, p_token: target.token });
          expired++;
        } else if (outcome === 'retry') retry = true;
        else rejected = true;
      }
      if (retry) return response(503, { error: 'Retry delivery' });
      if (rejected) return response(502, { error: 'Delivery configuration or message rejected' });
      return response(200, { sent, expired_tokens: expired });
    } catch {
      return response(503, { error: 'Delivery temporarily unavailable' });
    }
  };
}
