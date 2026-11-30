import assert from 'node:assert/strict'
import {createHmac,createHash} from 'node:crypto'
const secret = 'local-mock-role-only'
const admin = 'sta1_' + 'c'.repeat(64)
const mock = new Map()
const issued = []
const devices=['x'.repeat(43), 'y'.repeat(43)]
globalThis.Deno = {env:{get:k=>({SUPABASE_SERVICE_ROLE_KEY:secret,SUPABASE_URL:'https://mock.local'})[k]},serve(){}};
let firstCollision=true
const {handle} = await import('./index.ts')
globalThis.fetch = async (url,options) => {
 const body=JSON.parse(options.body); const path=String(url).split('/').pop()
 if(path==='schooltap_pilot_short_issue') {
   if(firstCollision){firstCollision=false;return Response.json({error:'collision'})}
   assert.equal(body.p_admin_hash,createHash('sha256').update(admin).digest('hex'))
   assert.match(body.p_hash,/^[0-9a-f]{64}$/)
   mock.set(body.p_hash,{kind:body.p_kind,wrap:body.p_admin_wrap})
   issued.push(body.p_hash)
   return Response.json({ok:true,expires_at:'2026-11-30T00:05:00Z'})
 }
 const i=mock.get(body.p_hash)
 if(!i||i.kind!==body.p_kind||i.device&&i.device!==body.p_device_hash)return Response.json({error:'denied'})
 i.device=body.p_device_hash
 return Response.json({ok:true,admin_wrap:i.wrap,binding_id:'00000000-0000-4000-8000-000000000000'})
}
const request=async(b,issuer=false)=>{
 const r=await handle(new Request('https://mock.local/edge',{method:'POST',headers:{'Content-Type':'application/json',...(issuer?{Authorization:'Bearer '+admin}:{})},body:JSON.stringify(b)}))
 return [r.status,await r.json()]
}
const hash=c=>createHmac('sha256',secret).update('schooltap-short-code/v1/'+c).digest('hex')
for(const [kind,action] of [['admin','activate_admin'],['vehicle','activate_vehicle'],['guardian','pair_guardian']]){
 const [s,i]=await request({action:'issue_'+kind,code_format:'short4'},true)
 assert.equal(s,200); assert.match(i.code,/^(?=.*[A-Z])(?=.*[2-9])[A-HJKMNP-Z2-9]{4}$/)
 assert.equal(issued.at(-1),hash('STAP'+i.code)); assert.equal(i.short_code,i.code);
 const [legacyStatus,legacy]=await request({action:'issue_'+kind},true);
 assert.equal(legacyStatus,200);assert.equal(legacy.code,'STAP-'+legacy.short_code);assert.equal(legacy.short_code.length,4)
 const extras=kind==='guardian'?{token:'fake-token-no-send-local-only',lang:'ko'}:{}
 const form=(code,deviceSecret=devices[0])=>({action,code,deviceSecret,...extras})
 const [a,x]=await request(form(i.code.toLowerCase())),[b,y]=await request(form('STAP-'+i.code))
 assert.equal(a,200);assert.equal(b,200);assert.deepEqual(x,y)
 if(kind==='admin')assert.equal(x.credential,admin)
 if(kind==='vehicle')assert.match(x.credential,/^stv1_[a-f0-9]{64}$/)
 assert.equal((await request(form(i.code,devices[1])))[0],403)
}
mock.set(hash('ABCD2345'),{kind:'vehicle'})
assert.equal((await request({action:'activate_vehicle',code:'abcd-2345',deviceSecret:devices[0]}))[0],200)
for(const c of ['234','1234','ABCD3','A@32','CCCC','2222']) assert.equal((await request({action:'activate_vehicle',code:c,deviceSecret:devices[0]}))[0],400)
assert.equal((await request({action:'issue_guardian'}))[0],403)
const school='ST-HQ-00000000-0000-4000-8000-000000000001'
const verifiedReader={credential:'stv1_'+'b'.repeat(64),school_id:school,vehicle_id:'BUS-01',school_name:'테스트 학원'}
const vehicleRequest={action:'activate_vehicle', code:'A6K9',deviceSecret:devices[0]}
globalThis.fetch=async (url,init)=>{
  assert.equal(JSON.parse(init.body).p_hash,hash('STAPA6K9'))
  return Response.json({ok:true,...verifiedReader})
}
assert.deepEqual(await request(vehicleRequest),[200,verifiedReader])
for(const invalid of [{credential:null},{school_id:'ST-PILOT-1'},{vehicle_id:''},{school_name:''}]){
  globalThis.fetch=async()=>Response.json({ok:true,...verifiedReader,...invalid})
  assert.equal((await request(vehicleRequest))[0],503)
}
for (const retry of [23, 600, undefined, -1]) {
  globalThis.fetch = async () => Response.json({error:'rate_limited', retry_after_seconds:retry})
  const response = await handle(new Request('https://mock.local/edge',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'activate_vehicle',code:'A6K9',deviceSecret:devices[0]})}))
  assert.equal(response.status,429)
  const bounded = retry === 23 || retry === 600
  assert.equal(response.headers.get('Retry-After'),bounded ? String(retry) : null)
  assert.equal((await response.json()).retry_after_seconds,bounded ? retry : undefined)
}
console.log('Mock transport passed all three roles, four/legacy normalization, collision retry and same-device binding.')
