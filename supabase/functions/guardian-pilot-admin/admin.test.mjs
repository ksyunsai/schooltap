import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';

test('admin endpoint rejects unscoped inputs and sends the scoped RPC only a hash', async () => {
  const source = await readFile(new URL('./index.ts', import.meta.url), 'utf8');
  const originalFetch = globalThis.fetch;
  const nativeAdmin = 'sta1_' + randomBytes(32).toString('hex');
  let route, args, result = { student_name: 'Test Rider', linked_devices: 1, has_tag: true, route_id: 'BUS-01' }, calls=0;
  globalThis.Deno = { serve(fn) { route=fn; }, env: {
    get(name) { return ({ SUPABASE_URL: 'https://example.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test-server' })[name]; },
    has(name) { return name==='SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON'; }
  }};
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url.href, 'https://example.invalid/rest/v1/rpc/schooltap_pilot_admin');
    args = JSON.parse(init.body);
    assert.equal(args.p_hash, createHash('sha256').update(nativeAdmin).digest('hex'));
    return Response.json(result);
  };
  try {
    await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
    const send = (b, auth=nativeAdmin) => route(new Request('https://example.invalid/test', { method:'POST',
      headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+auth }, body:JSON.stringify(b) }));
    assert.equal((await send({ action:'status' }, 'not-a-key')).status, 403);
    assert.equal((await send({ action:'issue_guardian', student_id:'someone-else' })).status, 400);
    assert.equal((await send({ action:'bind_tag', uid:'AABB' })).status, 400);
    assert.equal(calls, 0);
    const state = await send({ action:'status' });
    assert.equal(state.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await state.json(), { ...result, sender_configured:true });
    result={error:'tag_conflict'};
    assert.equal((await send({ action:'bind_tag', uid:'AABBCCDD' })).status,409);
    assert.equal(args.p_uid,'AABBCCDD');
    result={error:'rate_limited'};
    assert.equal((await send({ action:'issue_vehicle' })).status,429);
    result={code:'test-only',expires_at:'2030-01-01T00:00:00+00:00'};
    assert.deepEqual(await (await send({ action:'issue_guardian' })).json(),result);
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.Deno;
  }
});
