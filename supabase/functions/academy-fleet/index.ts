// Deployed with verify_jwt=true. Gateway authorization and the director's school-scoped capability are separate.
const encoder=new TextEncoder();
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const alphabet='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const fields: Record<string,string[]>={
  director_dashboard:[], director_vehicle_code:['vehicle_id'],
  director_add_student:['name','stop','request_id','vehicle_id'],
  director_set_vehicle:['student_id','vehicle_id','previous_vehicle'],
};
const errors: Record<string,number>={denied:403,invalid:400,not_found:404,conflict:409,on_board:422};
const response=(status:number,value:unknown)=>Response.json(value,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const fail=(error:string)=>response(errors[error]||503,{error});
const hex=(bytes:ArrayBuffer)=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
const bus=(value:unknown)=>value==='BUS-01'||value==='BUS-02';
type Body=Record<string,unknown>;

function newCode() {
  const limit=256-256%alphabet.length;
  for (;;) {
    let code='';
    for(const byte of crypto.getRandomValues(new Uint8Array(12))) {
      if(byte<limit) code+=alphabet[byte%alphabet.length];
      if(code.length===4) break;
    }
    if (code.length===4 && /[A-Z]/.test(code) && /[2-9]/.test(code)) return code;
  }
}

async function readBody(req:Request):Promise<Body> {
  if(!req.body) throw Error();
  const reader=req.body.getReader(), bytes=new Uint8Array(4096);
  let size=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done) break;
      if(size+value.length>bytes.length){await reader.cancel();throw Error();}
      bytes.set(value,size); size+=value.length;
    }
  } finally {reader.releaseLock();}
  const obj=JSON.parse(new TextDecoder().decode(bytes.subarray(0,size)));
  if(!obj || typeof obj!=='object' || Array.isArray(obj)) throw Error();
  return obj;
}

export async function handle(req:Request) {
  if(req.method!=='POST') return response(405,{error:'method'});
  if(req.headers.has('Origin')) return fail('denied');
  if(req.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json') return response(415,{error:'format'});
  const director=req.headers.get('X-SchoolTap-Director')||'';
  if(!/^sth1_[0-9a-f]{64}$/.test(director)) return fail('denied');
  let b:Body;
  try {b=await readBody(req);} catch {return fail('invalid');}
  if(typeof b.action!=='string'||!Object.hasOwn(fields,b.action)) return fail('invalid');
  const action=b.action, allowed=fields[action];
  if(!allowed.every(k=>Object.hasOwn(b,k))||Object.keys(b).some(k=>k!=='action'&&!allowed.includes(k))) return fail('invalid');
  const args:Body={p_action:action};
  if(allowed.includes('vehicle_id')) {
    if(!bus(b.vehicle_id)) return fail('invalid');
    args.p_vehicle_id=b.vehicle_id;
  }
  if(action==='director_set_vehicle'){
    if(typeof b.student_id!=='string'||!b.student_id.startsWith('STU-')||!uuid.test(b.student_id.slice(4))||!bus(b.previous_vehicle)) return fail('invalid');
    args.p_student_id=b.student_id; args.p_previous_vehicle=b.previous_vehicle;
  }
  if(action==='director_add_student'){
    if(typeof b.name!=='string'||!b.name.trim()||[...b.name.trim()].length>60||
      typeof b.stop!=='string'||[...b.stop.trim()].length>80||/[\x00-\x1f\x7f]/.test(b.name+b.stop)||
      typeof b.request_id!=='string'||!uuid.test(b.request_id)) return fail('invalid');
    args.p_name=b.name.trim(); args.p_stop=b.stop.trim(); args.p_request_id=b.request_id;
  }
  const base=Deno.env.get('SUPABASE_URL'), key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if(!base||!key) return fail('unavailable');
  try {
    args.p_hash=hex(await crypto.subtle.digest('SHA-256',encoder.encode(director)));
    const issue=action==='director_vehicle_code';
    const mac=issue?await crypto.subtle.importKey('raw',encoder.encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']):null;
    for(let attempt=0;attempt<(issue?5:1);attempt++){
      const code=issue?newCode():null;
      if(mac && code) args.p_code_hash=hex(await crypto.subtle.sign('HMAC',mac,encoder.encode('schooltap-short-code/v1/STAP'+code)));
      const result=await fetch(new URL('/rest/v1/rpc/schooltap_hq_director_fleet',base),{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
        headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(args),
      });
      if(!result.ok) return fail('unavailable');
      const data=await result.json();
      if(!data || typeof data!=='object' || Array.isArray(data)) return fail('unavailable');
      if(code && data.error==='collision') continue;
      if(data.error) return fail(Object.hasOwn(errors,data.error)?data.error:'unavailable');
      return response(200,code?{...data,code}:data);
    }
  } catch { /* omit school, credential and request details from error responses */ }
  return fail('unavailable');
}
Deno.serve(handle);
