const allowedOrigin = 'https://ksyunsai.github.io';
const headers = {
  'Access-Control-Allow-Origin': allowedOrigin,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Cache-Control': 'no-store',
  Vary: 'Origin',
};
const reply = (status: number, body: unknown) => Response.json(body, {status, headers});

type RecordedRide = {at: number; school_id: string; vehicle_id: string; ride_id: string};

async function dispatchPush(base: string, auth: string, ride: RecordedRide): Promise<string> {
  if (Date.now()-ride.at >= 10*60_000) return 'pending';
  try {
    const response = await fetch(new URL('/functions/v1/guardian-reader-tap',base), {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(20000),
      headers:{Authorization:auth,'Content-Type':'application/json'},
      body:JSON.stringify({action:'tap',school_id:ride.school_id,vehicle_id:ride.vehicle_id,ride_id:ride.ride_id}),
    });
    await response.body?.cancel();
    return response.ok ? 'accepted' : 'pending';
  } catch { return 'pending'; }
}

function streamReceipt(receipt: Record<string, unknown>, delivery: Promise<string>): Response {
  const encoder = new TextEncoder();
  const line = (push: string) => encoder.encode(JSON.stringify({...receipt,push}) + '\n');
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(line('pending'));
      const finish = delivery.then(push => {
        if (cancelled) return;
        controller.enqueue(line(push));
        controller.close();
      });
      // Delivery must finish even if the client has already received the saved ride and left.
      const runtime = (globalThis as typeof globalThis & {
        EdgeRuntime?: {waitUntil(task: Promise<unknown>): void};
      }).EdgeRuntime;
      runtime?.waitUntil(finish);
    },
    cancel() { cancelled = true; },
  });
  return new Response(stream,{headers:{...headers,'Content-Type':'application/x-ndjson; charset=utf-8',
    'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'}});
}

// Authentication belongs to the vehicle credential; database state decides the student and event.
Deno.serve(async (request) => {
  const origin = request.headers.get('Origin');
  if (origin && origin !== allowedOrigin) return reply(403, {status:'denied'});
  if (request.method === 'OPTIONS') return new Response(null, {status:204, headers});
  if (request.method !== 'POST') return reply(405, {status:'invalid'});
  const auth = request.headers.get('Authorization') || '';
  if (!/^Bearer stv1_[0-9a-f]{64}$/.test(auth)) return reply(401, {status:'denied'});
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply(415, {status:'invalid'});
  }
  const reader = request.body?.getReader();
  if (!reader) return reply(400, {status:'invalid'});
  let body;
  try {
    const buf = new Uint8Array(512);
    let size = 0;
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      if (size + value.length > buf.length) { await reader.cancel(); return reply(413, {status:'invalid'}); }
      buf.set(value,size);
      size += value.length;
    }
    body = JSON.parse(new TextDecoder().decode(buf.subarray(0,size)));
  } catch { return reply(400, {status:'invalid'}); }
  finally { reader.releaseLock(); }
  const statusOnly = body && body.action === 'status' && Object.keys(body).length === 1;
  const disconnect = body?.action === 'disconnect' && Object.keys(body).length === 1;
  const bind = body?.action === 'bind' && Object.keys(body).every(k => k === 'action' || k === 'school_id') &&
    (body.school_id === undefined || (typeof body.school_id === 'string' && body.school_id.length > 0 && body.school_id.length <= 120));
  if (!statusOnly && !bind && !disconnect && (!body || typeof body !== 'object' || Object.keys(body).length !== 3 ||
      typeof body.uid !== 'string' || !/^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(body.uid) ||
      typeof body.request_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.request_id) ||
      !['PICKUP','DROPOFF'].includes(body.direction))) return reply(400,{status:'invalid'});
  const base = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!base || !key) return reply(503, {status:'unavailable'});
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(auth.slice(7)));
    const hash = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2,'0')).join('');
    const rpc = bind ? 'schooltap_vehicle_reader_bind' : disconnect ? 'schooltap_vehicle_reader_disconnect' :
      statusOnly ? 'schooltap_vehicle_reader_status' : 'schooltap_vehicle_record_scan';
    const args = bind ? {p_hash:hash,p_school:body.school_id ?? null} : statusOnly || disconnect ? {p_hash:hash} : {p_hash:hash,p_uid:body.uid,p_request_id:body.request_id,p_direction:body.direction};
    const response = await fetch(new URL('/rest/v1/rpc/'+rpc,base), {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{apikey:key, Authorization:'Bearer '+key, 'Content-Type':'application/json'},
      body:JSON.stringify(args),
    });
    if (!response.ok) return reply(503, {status:'unavailable'});
    const row = await response.json();
    if (row.status === 'denied') return reply(403, {status:'denied',code:'vehicle_unlinked'});
    if (bind && row.status === 'wrong_school') return reply(409,{status:'wrong_school'});
    if (disconnect) return row.status === 'ok' ? reply(200,{status:'ok'}) : reply(503,{status:'unavailable'});
    if (row.status === 'invalid') return reply(400, {status:'invalid'});
    if (statusOnly || bind) {
      if (row.status !== 'ok' || typeof row.school_id !== 'string' || typeof row.vehicle_id !== 'string') return reply(503,{status:'unavailable'});
      return reply(200, {status:'ok', school_id:row.school_id, school_name:row.school_name, vehicle_id:row.vehicle_id,
        sender_configured:Boolean(Deno.env.get('SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON')?.trim())});
    }
    if (row.status === 'unknown_tag' || row.status === 'duplicate') return reply(200,{status:row.status});
    if (row.status !== 'saved' || !['BOARD','ALIGHT'].includes(row.event) ||
        !Number.isSafeInteger(row.at) || typeof row.ride_id !== 'string' ||
        typeof row.school_id !== 'string' || typeof row.vehicle_id !== 'string') return reply(503, {status:'unavailable'});
    const receipt: Record<string, unknown> = {status:'saved',event:row.event,at:row.at};
    if (typeof row.student_name === 'string' && row.student_name.trim())
      receipt.student_name = row.student_name.trim().slice(0,120);
    if (Number.isInteger(row.phrase_idx) && row.phrase_idx >= 0 && row.phrase_idx < 20)
      receipt.phrase_idx = row.phrase_idx;
    if (row.has_guardian === false) return reply(200,{...receipt,push:'not_linked'});
    const delivery = dispatchPush(base,auth,row);
    if (request.headers.get('Accept') === 'application/x-ndjson') return streamReceipt(receipt,delivery);
    return reply(200,{...receipt,push:await delivery});
  } catch { return reply(503, {status:'unavailable'}); }
});
