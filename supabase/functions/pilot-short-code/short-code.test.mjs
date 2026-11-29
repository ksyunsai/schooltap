import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

test('pilot code use stays purpose- and device-bound, preserves scope and rate checks', async () => {
  const original = { fetch: globalThis.fetch, Deno: globalThis.Deno };
  const service = randomBytes(32).toString('base64url');
  const admin = 'sta1_' + randomBytes(32).toString('hex');
  const device = randomBytes(32).toString('base64url');
  const uuid = randomUUID();
  const digest = s => createHash('sha256').update(s).digest('hex');
  const mac = s => createHmac('sha256',service).update(s).digest('hex');
  const req = (body, heads={}) => new Request('https://unit.invalid/functions/v1/pilot-short-code', {
    method:'POST', headers:{'Content-Type':'application/json', ...heads}, body:JSON.stringify(body),
  });
  let route, returned, args, endpoint, calls=0, collisionOnce=false;
  globalThis.Deno = {serve:fn=>{route=fn;},env:{get:n=>n==='SUPABASE_URL'?'https://api.invalid':service}};
  globalThis.fetch = async (url,init) => {
    calls++;
    assert.equal(url.origin,'https://api.invalid');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,'Bearer '+service);
    endpoint=url.pathname.split('/').pop();
    args=JSON.parse(init.body);
    if (collisionOnce) { collisionOnce=false; return Response.json({error:'collision'}); }
    return Response.json(returned);
  };
  try {
    const source = await readFile(new URL('./index.ts',import.meta.url),'utf8');
    await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
    const owner={Authorization:'Bearer '+admin};
    const issue = k => route(req({action:'issue_'+k},owner));
    const activate = (k,code,extra={}) => route(req({action:'activate_'+k,code,deviceSecret:device,...extra}));
    const allowedOrigin='https://ksyunsai.github.io';
    const options=new Request('https://api.invalid',{method:'OPTIONS',headers:{Origin:allowedOrigin}});
    assert.equal((await route(options)).headers.get('access-control-allow-origin'),allowedOrigin);
    assert.equal((await route(req({action:'issue_guardian'},{...owner,origin:'https://example.invalid'}))).status,403);
    assert.equal((await route(req({action:'issue_admin'}))).status,403);
    assert.equal((await route(req({action:'issue_guardian',school:'other'},owner))).status,400);
    assert.equal((await activate('vehicle','ÄBCD EFGH')).status,400);
    assert.equal((await activate('admin','ABCD-EFGH',{deviceSecret:'short'})).status,400);
    assert.equal(calls,0);

    const expires='2030-01-01T00:00:00+00:00';
    returned={ok:true,expires_at:expires}; collisionOnce=true;
    const out=await issue('admin');
    assert.equal(out.status,200);
    assert.equal(out.headers.get('cache-control'),'no-store');
    const res=await out.json();
    assert.match(res.code,/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    assert.equal(res.expires_at,expires);
    const canonical=res.code.replace('-','');
    assert.equal(calls,2);
    assert.equal(endpoint,'schooltap_pilot_short_issue');
    assert.equal(args.p_hash,mac('schooltap-short-code/v1/'+canonical));
    assert.equal(args.p_admin_hash,digest(admin));
    assert.match(args.p_admin_wrap,/^[a-zA-Z0-9_-]{130}$/);
    assert.ok(!JSON.stringify(args).includes(admin));
    const wrapped=args.p_admin_wrap;
    returned={ok:true,admin_wrap:wrapped};
    let result=await activate('admin',res.code.toLowerCase().replace('-',' '));
    assert.deepEqual(await result.json(),{credential:admin});
    assert.equal(args.p_credential_hash,null);
    assert.equal(args.p_device_hash,digest(device));
    assert.equal(args.p_hash,mac('schooltap-short-code/v1/'+canonical));
    const wrongCode=(canonical[0]==='A'?'B':'A')+canonical.slice(1);
    assert.equal((await activate('admin',wrongCode)).status,503);

    returned={ok:true};
    const v1=await (await activate('vehicle',res.code)).json();
    const v2=await (await activate('vehicle',res.code)).json();
    assert.equal(v1.credential,v2.credential);
    assert.match(v1.credential,/^stv1_[0-9a-f]{64}$/);
    assert.equal(args.p_credential_hash,digest(v1.credential));
    assert.equal(args.p_token,null);
    const v3=await (await activate('vehicle',res.code,{deviceSecret:randomBytes(32).toString('base64url')})).json();
    assert.notEqual(v1.credential,v3.credential);
    assert.equal(args.p_kind,'vehicle');
    returned={ok:true,binding_id:uuid};
    const pair={action:'pair_guardian',code:res.code,deviceSecret:device,token:'synthetic-push-token',lang:'ko'};
    result=await route(req(pair,{'cf-connecting-ip':'192.0.2.1'}));
    assert.deepEqual(await result.json(),{ok:true,binding_id:uuid});
    assert.equal(endpoint,'schooltap_pilot_short_redeem');
    assert.equal(args.p_kind,'guardian');
    assert.equal(args.p_credential_hash,null);
    assert.equal(args.p_token,pair.token);
    assert.equal(args.p_client_hash,mac('schooltap-short-client/v1/192.0.2.1'));
    returned={error:'rate_limited'};
    assert.equal((await route(req(pair))).status,429);
    returned={error:'denied'};
    assert.equal((await route(req(pair))).status,403);
  } finally {
    globalThis.fetch=original.fetch;
    if (original.Deno) globalThis.Deno=original.Deno;
    else delete globalThis.Deno;
  }
});
