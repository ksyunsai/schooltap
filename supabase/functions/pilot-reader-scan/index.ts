const allowedOrigin = 'https://ksyunsai.github.io';
const headers = {
  'Access-Control-Allow-Origin': allowedOrigin,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Cache-Control': 'no-store',
  Vary: 'Origin',
};
const reply = (status: number, body: unknown) => Response.json(body, {status, headers});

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
  if (!statusOnly && (!body || typeof body !== 'object' || Object.keys(body).length !== 3 ||
      typeof body.uid !== 'string' || !/^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(body.uid) ||
      typeof body.request_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.request_id) ||
      !['PICKUP','DROPOFF'].includes(body.direction))) return reply(400,{status:'invalid'});
  const base = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!base || !key) return reply(503, {status:'unavailable'});
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(auth.slice(7)));
    const hash = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2,'0')).join('');
    const rpc = statusOnly ? 'schooltap_vehicle_reader_status' : 'schooltap_vehicle_record_scan';
    const args = statusOnly ? {p_hash:hash} : {p_hash:hash,p_uid:body.uid,p_request_id:body.request_id,p_direction:body.direction};
    const response = await fetch(new URL('/rest/v1/rpc/'+rpc,base), {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{apikey:key, Authorization:'Bearer '+key, 'Content-Type':'application/json'},
      body:JSON.stringify(args),
    });
    if (!response.ok) return reply(503, {status:'unavailable'});
    const row = await response.json();
    if (row.status === 'denied') return reply(403, {status:'denied'});
    if (row.status === 'invalid') return reply(400, {status:'invalid'});
    if (statusOnly) {
      if (row.status !== 'ok' || typeof row.school_id !== 'string' || typeof row.vehicle_id !== 'string') return reply(503,{status:'unavailable'});
      return reply(200, {status:'ok', school_id:row.school_id, school_name:row.school_name, vehicle_id:row.vehicle_id,
        sender_configured:Boolean(Deno.env.get('SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON')?.trim())});
    }
    if (row.status === 'unknown_tag' || row.status === 'duplicate') return reply(200,{status:row.status});
    if (row.status !== 'saved' || !['BOARD','ALIGHT'].includes(row.event) ||
        !Number.isSafeInteger(row.at) || typeof row.ride_id !== 'string' ||
        typeof row.school_id !== 'string' || typeof row.vehicle_id !== 'string') return reply(503, {status:'unavailable'});
    if (row.has_guardian === false) return reply(200, {status:'saved',event:row.event,at:row.at,push:'not_linked'});
    let push = 'pending';
    if (Date.now()-row.at < 10*60_000) {
      try {
        const dispatch = await fetch(new URL('/functions/v1/guardian-reader-tap',base), {
          method:'POST', redirect:'error', signal:AbortSignal.timeout(20000),
          headers:{Authorization:auth,'Content-Type':'application/json'},
          body:JSON.stringify({action:'tap',school_id:row.school_id,vehicle_id:row.vehicle_id,ride_id:row.ride_id}),
        });
        if (dispatch.ok) push='accepted';
        await dispatch.body?.cancel();
      } catch { /* The committed scan can be retried using the same request ID. */ }
    }
    return reply(200, {status:'saved',event:row.event,at:row.at,push});
  } catch { return reply(503, {status:'unavailable'}); }
});
