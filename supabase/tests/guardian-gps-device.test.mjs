// Run with Node 24: node --test supabase/tests/guardian-gps-device.test.mjs
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const original = { deno: globalThis.Deno, fetch: globalThis.fetch };
globalThis.Deno = {
  env: { get: key => key === 'SUPABASE_URL' ? 'https://unit.invalid/' : 'unit-service' },
  serve() {},
};
const { handle } = await import('../functions/guardian-device/index.ts');
after(() => { globalThis.Deno = original.deno; globalThis.fetch = original.fetch; });
const secret = 'u'.repeat(43);
const child = { id: 'unit', name: 'Pilot', stop: 'Academy gate', rides: [],
  gps: { state: 'PASSED', stop: {lat: 1, lon: 2}, bus: {lat: 3, lon: 4}, passed_at: 1725000000000 } };
let call;
function database(result) {
  call = null;
  globalThis.fetch = async (url, options) => {
    call = { path: new URL(url).pathname, args: JSON.parse(options.body) };
    return Response.json(result);
  };
}
function request(body, gpsHeader) {
  const headers = {'Content-Type': 'application/json'};
  if (gpsHeader !== undefined) headers['X-SchoolTap-GPS'] = gpsHeader;
  return handle(new Request('https://unit.invalid/', {
    method: 'POST', headers, body: JSON.stringify({deviceSecret: secret, ...body}),
  }));
}

test('legacy guardian dashboards retain the assigned stop and omit all private GPS fields', async () => {
  for (const header of [undefined, '0', '2', 'yes']) {
    database({children:[child]});
    const response = await request({action:'dashboard'}, header);
    assert.equal(response.status, 200);
    const {gps, ...expected} = child;
    assert.deepEqual((await response.json()).children, [expected]);
    assert.equal(call.path, '/rest/v1/rpc/schooltap_guardian_dashboard');
  }
});

test('capable clients receive the child-scoped GPS projection, with a valid binding only', async () => {
  database({children:[child]});
  const data = await (await request({action:'dashboard'}, '1')).json();
  assert.deepEqual(data.children, [child]);
  assert.match(call.args.p_secret_hash, /^[a-f0-9]{64}$/);
  database(null);
  assert.equal((await request({action:'dashboard'}, '1')).status, 403);
  database({children:[child]});
  assert.equal((await request({action:'dashboard',deviceSecret:'bad'}, '1')).status, 400);
  assert.equal(call, null);
});

test('dashboard still rejects extra JSON fields even with the capability header', async () => {
  for (const extra of [{gps:1}, {childId:'other'}, {school_id:'other'}, {lat:1}]) {
    database({children:[child]});
    assert.equal((await request({action:'dashboard', ...extra}, '1')).status, 400);
    assert.equal(call, null);
  }
});

test('set and clear use the same device scope; invalid coordinates never reach storage', async () => {
  database({ok:true});
  let result = await request({action:'stop',childId:'unit',lat:0,lon:0,label:' Pilot '});
  assert.equal(result.status,200);
  assert.equal(call.path,'/rest/v1/rpc/schooltap_guardian_stop');
  assert.equal(call.args.p_child_id,'unit');
  assert.deepEqual([call.args.p_lat,call.args.p_lon,call.args.p_label],[0,0,'Pilot']);
  result = await request({action:'stop',childId:'unit',lat:null,lon:null});
  assert.equal(result.status,200);
  assert.deepEqual([call.args.p_lat,call.args.p_lon],[null,null]);
  for (const invalid of [{lat:91,lon:10},{lat:'14',lon:1},{lat:1},{lat:null,lon:1},
                         {lat:1,lon:1,school_id:'other'},{label:{},lat:1,lon:1}]) {
    database({ok:true});
    assert.equal((await request({action:'stop',childId:'unit', ...invalid})).status,400);
    assert.equal(call,null);
  }
  database({error:'denied'});
  assert.equal((await request({action:'stop',childId:'another-child',lat:0,lon:0})).status,403);
});
