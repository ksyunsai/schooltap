import type { createGuardianFcm } from '../_shared/guardian-fcm.ts';

const origin = 'https://ksyunsai.github.io';
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Cache-Control': 'no-store',
  Vary: 'Origin',
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (code: number, status: string, extra: Record<string, unknown> = {}) =>
  Response.json({ status, ...extra }, { status: code, headers });

type Rpc = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type Send = ReturnType<typeof createGuardianFcm>;
type Dependencies = { rpc: Rpc; send: Send; waitUntil?: (task: Promise<void>) => void; now?: () => number };

async function hexDigest(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buffer = new Uint8Array(512);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > buffer.length) {
        await reader.cancel();
        throw new RangeError('payload too large');
      }
      buffer.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
  } finally { reader.releaseLock(); }
}

function parseGps(body: unknown): Record<string, unknown> | null {
  if (!object(body)) return null;
  if (body.action === 'current') return Object.keys(body).length === 1 ? {p_action:'current'} : null;
  if (typeof body.trip_id !== 'string' || !uuid.test(body.trip_id)) return null;
  const args = { p_trip: body.trip_id.toLowerCase(), p_action: body.action };
  const n = Object.keys(body).length;
  switch (body.action) {
    case 'replace_stale':
    case 'start': {
      const direction = typeof body.direction === 'string' && body.direction.toUpperCase();
      if (direction !== 'PICKUP' && direction !== 'DROPOFF') return null;
      if (body.action === 'start') return n === 3 ? {...args,p_direction:direction} : null;
      return n === 4 && typeof body.ticket === 'string' && /^[0-9a-f]{64}$/.test(body.ticket) ?
        {...args,p_direction:direction,p_ticket:body.ticket} : null;
    }
    case 'sample': {
      const { lat, lon, accuracy, at } = body;
      if (n !== 6 || typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90 ||
          typeof lon !== 'number' || !Number.isFinite(lon) || Math.abs(lon) > 180 ||
          typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0 ||
          typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return null;
      return { ...args, p_lat: lat, p_lon: lon, p_accuracy: accuracy, p_at: at };
    }
    case 'end': return n === 2 ? args : null;
    default: return null;
  }
}

// The service-role RPCs bind every delivery to one authorized trip, linked guardian and individual stop.
async function drain({ rpc, send, now = Date.now }: Dependencies, hash: string, trip: unknown) {
  const rows = await rpc('schooltap_gps_claim', { p_hash: hash, p_trip: trip });
  if (!Array.isArray(rows)) throw new Error('Invalid claim response');
  // The database caps each batch at 12 and leases each row exclusively. Parallel sends share the OAuth token.
  const results = await Promise.allSettled(rows.map(async (row: unknown) => {
    if (!object(row) || typeof row.event_id !== 'string' || !uuid.test(row.event_id) ||
        typeof row.lease_id !== 'string' || !uuid.test(row.lease_id) ||
        typeof row.binding_id !== 'string' || !uuid.test(row.binding_id) ||
        typeof row.token !== 'string' || !row.token || (row.lang !== 'ko' && row.lang !== 'en') ||
        typeof row.expires_at_ms !== 'number' || !Number.isSafeInteger(row.expires_at_ms)) {
      console.error('GPS dispatch received an invalid outbox row');
      return;
    }
    let sent = false;
    try {
      // Native RideAlerts deduplicates this 64-hex identifier even after a timeout, retry, or app restart.
      const id = await hexDigest('SchoolTap/gps/approach/v1/' + row.event_id.toLowerCase());
      const ttl = Math.min(600, Math.floor((row.expires_at_ms - now()) / 1000));
      if (ttl > 0) {
        // Open the matching child's bus tab without placing a child ID or a name on the push.
        const childRef = typeof row.child_id === 'string' && row.child_id ?
          await hexDigest(row.binding_id.toLowerCase() + ':' + row.child_id) : undefined;
        const result = await send({ binding_id: row.binding_id, token: row.token, lang: row.lang }, 'APPROACHING_10M', id, ttl, childRef);
        sent = result === 'sent';
        if (result === 'unregistered') {
          await rpc('schooltap_guardian_drop_token', { p_device_id: row.binding_id, p_token: row.token });
        } else if (!sent) {
          console.warn('GPS notification delivery deferred:', result);
        }
      }
    } catch {
      console.warn('GPS notification delivery deferred');
    }
    await rpc('schooltap_gps_finish', { p_event: row.event_id, p_lease: row.lease_id, p_sent: sent });
  }));
  if (results.some(result => result.status === 'rejected')) throw new Error('GPS delivery finalization deferred');
}

export function createVehicleGps(deps: Dependencies) {
  return async function handle(request: Request) {
    const clientOrigin = request.headers.get('Origin');
    if (clientOrigin && clientOrigin !== origin) return reply(403, 'denied');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return reply(405, 'invalid');
    const auth = request.headers.get('Authorization') || '';
    if (!/^Bearer stv1_[0-9a-f]{64}$/.test(auth)) return reply(401, 'denied');
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415, 'invalid');
    let body;
    try { body = await readBody(request); }
    catch (error) { return reply(error instanceof RangeError ? 413 : 400, 'invalid'); }
    const args = parseGps(body);
    if (!args) return reply(400, 'invalid');
    try {
      const hash = await hexDigest(auth.slice(7));
      const control = args.p_action === 'current' || args.p_action === 'replace_stale';
      const row = await deps.rpc(control ? 'schooltap_vehicle_trip_control' : 'schooltap_vehicle_gps',
        { ...args, p_hash: hash });
      if (!object(row)) return reply(503, 'unavailable');
      switch (row.status) {
        case 'denied': return reply(403, 'denied');
        case 'invalid': return reply(400, 'invalid');
        case 'busy':
        case 'changed':
        case 'inactive': return reply(409, row.status);
        case 'ok':
        case 'ignored': break;
        default: return reply(503, 'unavailable');
      }

      if (args.p_action === 'current') {
        if (row.status !== 'ok') return reply(503,'unavailable');
        if (row.state === 'idle' || row.state === 'busy') return reply(200,'ok',{state:row.state});
        if (row.state === 'owned' && typeof row.trip_id === 'string' && uuid.test(row.trip_id) &&
            (row.direction === 'PICKUP' || row.direction === 'DROPOFF'))
          return reply(200,'ok',{state:'owned',trip_id:row.trip_id,direction:row.direction});
        if (row.state === 'stale' && typeof row.ticket === 'string' && /^[0-9a-f]{64}$/.test(row.ticket))
          return reply(200,'ok',{state:'stale',ticket:row.ticket});
        return reply(503,'unavailable');
      }
      if (args.p_action === 'replace_stale' && (row.status !== 'ok' || row.trip_id !== args.p_trip || row.direction !== args.p_direction))
        return reply(503,'unavailable');
      if (args.p_action === 'sample') {
        // Retry pending pushes even if a sample was resent after a lost HTTP response.
        const work = drain(deps, hash, args.p_trip).catch(() => { console.error('GPS dispatch batch deferred'); });
        if (deps.waitUntil) deps.waitUntil(work);
        else await work;
      }
      const direction = row.direction === 'PICKUP' || row.direction === 'DROPOFF' ? row.direction : undefined;
      return reply(200, row.status, { trip_id: args.p_trip, direction });
    } catch {
      return reply(503, 'unavailable');
    }
  };
}
