const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const source = readFileSync(require('node:path').join(__dirname,'gps.js'),'utf8');
const flush = () => new Promise(done=>setImmediate(done));
const ok = body => ({status:'ok',trip_id:body.trip_id});
const failed = (status,reason) => Object.assign(new Error(reason),{status,reason});

function setup({data = new Map(), transport = ok, current = () => ({status:"ok",state:"idle"})} = {}) {
  const reads = [];
  const nodes = new Map(), calls = [], handlers = {}, watches = new Map(), polls = [], timers = new Map();
  const el = name => {
    if (!nodes.has(name)) nodes.set(name,{});
    return nodes.get(name);
  };
  el('select').value = 'PICKUP';
  let now = Date.now(), next = 0;
  const addEventListener = (event,fn) => {handlers[event]=fn;};
  const geo = {
    watchPosition(success,error,options) { watches.set(++next,{success,error,options}); return next; },
    clearWatch(id) { watches.delete(id); },
    getCurrentPosition(success,error,options) { polls.push({success,error,options}); },
  };
  const window = {navigator:{geolocation:geo},addEventListener};
  const document = {hidden:false,addEventListener};
  vm.runInNewContext(source,{window,document,crypto:{randomUUID},
    Date:class extends Date { static now(){return now;} },
    setTimeout:()=>++next,clearTimeout(){},
    setInterval:fn=>{timers.set(++next,fn);return next;},clearInterval:id=>timers.delete(id)});
  const gps = window.SchoolTapVehicleGps({el,t:(_ko,english)=>english,
    post:async (name,body,token)=>{
      assert.equal(name,'vehicle-gps');
      assert.equal(token,'test-vehicle-credential');
      if (body.action === 'current') {reads.push(body); return current();}
      calls.push(body);
      return transport(body,calls.length);
    },
    store:(k,v)=>v ? data.set(k,v) : data.delete(k), read:k=>data.get(k),
  });
  gps.connect('test-vehicle-credential');
  return {gps,data,el,calls,reads,handlers,watches,polls,
    status:()=>el('[data-trip-status]').textContent,
    button:kind=>el('[data-trip-'+kind+']').onclick(),
    fix:(accuracy=5,at=now,where=[37,127])=>({timestamp:at,coords:{latitude:where[0],longitude:where[1],accuracy}}),
    watch:()=>[...watches.values()].at(-1),
    advance(ms){now+=ms; for (const fn of [...timers.values()]) fn();},
    visibility(hidden){ document.hidden=hidden; handlers.visibilitychange(); },
    now:()=>now,
  };
}

test('one selected-direction trip sends only fresh precise measurements and persists no coordinates', async()=>{
  const a=setup();
  assert.equal(a.watches.size,0);
  a.el('select').value='DROPOFF';
  a.button('start');
  assert.equal(a.el('select').disabled,true);
  assert.equal(a.watch().options.enableHighAccuracy,true);
  a.watch().success(a.fix(250));
  a.watch().success(a.fix(5,a.now()-100000));
  assert.deepEqual(a.calls,[]);
  a.watch().success(a.fix());
  await flush();
  assert.deepEqual(a.calls.map(c=>c.action),['start','sample']);
  assert.equal(a.calls[0].direction,'DROPOFF');
  assert.equal(a.calls[0].trip_id,a.calls[1].trip_id);
  assert.match(a.status(),/reporting GPS/);
  assert.equal(a.el('[data-trip-last]').hidden,false);
  assert.doesNotMatch(a.data.get('trip'),/lat|lon|credential/);
  a.advance(2000);
  a.watch().success(a.fix(5, a.now(),[37.01,127]));
  a.advance(2500);
  a.watch().success(a.fix(5, a.now(),[37.02,127]));
  a.advance(9000);
  await flush();
  assert.equal(a.calls.filter(c=>c.action==='sample').length,2);
  assert.equal(a.calls.at(-1).lat,37.02);
  const previous=a.watch();
  a.button('end');
  previous.success(a.fix(5,a.now()+1));
  await flush();
  assert.equal(a.calls.at(-1).action,'end');
  assert.equal(a.watches.size,0);
  assert.equal(a.data.has('trip'),false);
  assert.equal(a.el('select').disabled,false);
});

test('hide and permission denial clear watchers, visible retry reopens, stale fixes do not refresh the timestamp',async()=>{
  const a=setup();
  a.button('start');
  const first=a.watch();
  a.visibility(true);
  first.success(a.fix());
  assert.equal(a.watches.size,0);
  a.visibility(false);
  a.watch().error({code:1});
  assert.match(a.status(),/Allow precise location/);
  assert.equal(a.watches.size,0);
  a.advance(30000);
  assert.equal(a.calls.length,0);
  a.button('retry');
  a.watch().success(a.fix());
  await flush();
  a.advance(91000);
  assert.match(a.el('[data-trip-last]').textContent,/stale/);
  assert.equal(a.polls.length,1);
  const polling=a.polls[0];
  a.handlers.pagehide();
  polling.success(a.fix());
  assert.equal(a.calls.length,2);
  assert.equal(a.watches.size,0);
  a.handlers.pageshow();
  a.watch().success(a.fix());
  await flush();
  assert.equal(a.calls.length,3);
  assert.doesNotMatch(a.el('[data-trip-last]').textContent,/stale/);
});

test('stop during a delayed start orders end after start, skips sample, and retains a failed end for reload',async()=>{
  let resolveStart;
  const a=setup({transport:body=>body.action==='start' ? new Promise(done=>resolveStart=()=>done(ok(body))) : Promise.reject(failed(503,'unavailable'))});
  a.button('start'); a.watch().success(a.fix());
  a.button('end');
  assert.deepEqual(a.calls.map(c=>c.action),['start']);
  assert.equal(a.watches.size,0);
  resolveStart();
  await flush();
  assert.deepEqual(a.calls.map(c=>c.action),['start','end']);
  assert.equal(JSON.parse(a.data.get('trip')).ending,true);
  a.handlers.pagehide();
  const b=setup({data:a.data});
  await flush();
  assert.deepEqual(b.calls.map(c=>c.action),['end']);
  assert.equal(b.calls[0].trip_id,a.calls[0].trip_id);
  assert.equal(b.data.has('trip'),false);
  assert.equal(b.watches.size,0);
});

test('lost start ack retries with same trip id; busy or inactive releases the direction and all subscriptions',async()=>{
  const a=setup({transport:(body,n)=>n===1 ? Promise.reject(failed(503,'unavailable')) :
    n===2 ? ok(body) : Promise.reject(failed(409,'inactive'))});
  a.button('start'); a.watch().success(a.fix());
  await flush();
  assert.match(a.status(),/Retrying/);
  a.advance(5000);
  await flush();
  assert.deepEqual(a.calls.map(c=>c.action),['start','start','sample']);
  assert.equal(new Set(a.calls.map(c=>c.trip_id)).size,1);
  assert.equal(a.watches.size,0);
  assert.equal(a.el('select').disabled,false);
  assert.equal(a.data.has('trip'),false);
  assert.match(a.status(),/inactive/);
});

test('disconnect during a transmitted sample drops late callbacks and sends one final end on its original credential',async()=>{
  let sampleDone;
  const a=setup({transport:body=>body.action==='sample' ? new Promise(done=>sampleDone=()=>done(ok(body))) : ok(body)});
  a.button('start'); const old=a.watch(); old.success(a.fix());
  await flush();
  a.gps.disconnect();
  a.advance(30000);
  old.success(a.fix());
  assert.equal(a.watches.size,0);
  assert.equal(a.data.has('trip'),false);
  sampleDone();
  await flush();
  assert.deepEqual(a.calls.map(c=>c.action),['start','sample','end']);
  assert.equal(a.el('[data-trip-last]').hidden,true);
});

test('both production HTML entry points load the same GPS reader and authenticate all three GPS actions',async()=>{
  const path = require('node:path');
  const load = name => readFileSync(path.join(__dirname,name),'utf8');
  for (const scoped of [false,true]) {
    const nodes=new Map(), stored=new Map(), actions=[], order=[];
    const el = key => {
      if(!nodes.has(key)) nodes.set(key,{value:'',textContent:''});
      return nodes.get(key);
    };
    const school='ST-HQ-11111111-1111-4111-8111-111111111111';
    const search=scoped?'?role=READER&schoolId='+school:'?lang=en';
    const token='stv1_'+'1'.repeat(64);
    let success;
    const geo={watchPosition(fn){success=fn;return 1;},clearWatch(){}};
    const window={navigator:{geolocation:geo},addEventListener(){}};
    const container={querySelector:el},root={querySelector:()=>null,replaceChildren(){}};
    const document={addEventListener(){},getElementById:()=>root,
      createElement:type=>type==='div'?container:{},
      head:{append:node=>{if(node.src) order.push(node.src);}}};
    const run=vm.createContext({window,document,crypto:{randomUUID},location:{search},URLSearchParams,
      AbortController,setTimeout,clearTimeout,setInterval:()=>1,clearInterval(){},
      localStorage:{getItem:k=>stored.get(k),setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)},
      sessionStorage:{getItem(){},setItem(){},removeItem(){}},
      fetch:async (url,opts)=>{
        assert.equal(opts.headers.Authorization,'Bearer '+token);
        if(url.endsWith('/pilot-reader-scan')) return Response.json({status:'ok',school_id:school,vehicle_id:scoped?'BUS-02':'BUS-01'});
        assert.ok(url.endsWith('/vehicle-gps'));
        const body=JSON.parse(opts.body);
        if (body.action==='current') return Response.json({status:'ok',state:'idle'});
        actions.push(body);
        return Response.json(ok(body));
      }});
    if(scoped) vm.runInContext(load('../index.html').match(/<script>([\s\S]*?)<\/script>/)[1],run);
    else order.push(...[...load('index.html').matchAll(/<script defer src="([^"]+)"/g)].map(m=>m[1]));
    for(const file of order) vm.runInContext(load(file.split('?')[0].split('/').pop()),run);
    el('input').value=token; el('select').value='DROPOFF';
    el('form').onsubmit({preventDefault(){}});
    await flush();
    assert.equal(el('[data-controls]').hidden,false);
    assert.match(el('h1').textContent,scoped?/2호차/:/Bus 1/);
    el('[data-trip-start]').onclick();
    success({timestamp:Date.now(),coords:{latitude:37,longitude:127,accuracy:8}});
    await flush();
    el('[data-trip-end]').onclick();
    await flush();
    assert.deepEqual(actions.map(a=>a.action),['start','sample','end']);
    assert.equal(actions[0].direction,'DROPOFF');
    assert.equal(new Set(actions.map(a=>a.trip_id)).size,1);
  }
});

test('a reopened reader can resume the original direction and id, or end it without a location fix',async()=>{
  const id=randomUUID();
  const current=()=>({status:'ok',state:'owned',trip_id:id,direction:'DROPOFF'});
  const a=setup({current});
  await flush();
  assert.equal(a.watches.size,0); assert.equal(a.calls.length,0);
  assert.match(a.el('[data-trip-start]').textContent,/Resume/);
  assert.equal(a.el('select').value,'DROPOFF');
  a.button('start'); a.watch().success(a.fix()); await flush();
  assert.deepEqual(a.calls.map(row=>[row.action,row.trip_id]),[['start',id],['sample',id]]);
  const b=setup({current});
  await flush(); b.button('end'); await flush();
  assert.deepEqual(b.calls.map(row=>[row.action,row.trip_id]),[['end',id]]);
  assert.equal(b.watches.size,0);
});

test('a start racing an inspection recovers its own active trip without asking the driver twice',async()=>{
  const id=randomUUID(); let resolveInitial;
  let first=true;
  const info={status:'ok',state:'owned',trip_id:id,direction:'PICKUP'};
  const a=setup({current:()=>{if (first) { first=false;return new Promise(r=>{resolveInitial=r;}); } return info;},
    transport:body=>body.action==='start' ? Promise.reject(failed(409,'busy')) : ok(body)});
  a.button('start'); a.watch().success(a.fix()); await flush();
  assert.equal(a.calls.at(-1).action,'sample'); assert.equal(a.calls.at(-1).trip_id,id);
  resolveInitial({status:'ok',state:'idle'}); await flush();
  assert.match(a.status(),/reporting GPS/);
  a.button('end'); await flush(); assert.equal(a.calls.at(-1).trip_id,id);
});

test('a fresh other reader is protected; an interrupted trip requires explicit confirmation and an accurate fix',async()=>{
  let info={status:'ok',state:'busy'};
  const a=setup({current:()=>info});
  await flush();
  a.button('start'); await flush();
  assert.equal(a.watches.size,0); assert.deepEqual(a.calls,[]);
  assert.match(a.status(),/Another reader/);
  const ticket='c'.repeat(64);
  info={status:'ok',state:'stale',ticket}; a.button('start'); await flush();
  a.el('select').value='DROPOFF';
  a.button('start'); assert.match(a.status(),/End the previous trip/); assert.equal(a.watches.size,0);
  a.button('retry'); assert.deepEqual(a.calls,[]); assert.equal(a.el('select').disabled,false);
  a.button('start'); a.button('start'); a.watch().success(a.fix(300)); await flush();
  assert.deepEqual(a.calls,[]);
  a.watch().success(a.fix()); await flush();
  assert.equal(a.calls[0].action,'replace_stale'); assert.equal(a.calls[0].ticket,ticket);
  assert.equal(a.calls[0].direction,'DROPOFF'); assert.equal(a.calls[1].trip_id,a.calls[0].trip_id);
  assert.ok(!a.data.get('trip').includes(ticket));
});

test('a renewed GPS fix invalidates a stale confirmation and stops the attempted replacement',async()=>{
  let info={status:'ok',state:'stale',ticket:'a'.repeat(64)};
  const a=setup({current:()=>info,transport:()=>Promise.reject(failed(409,'changed'))});
  await flush(); a.button('start'); a.button('start');
  info={status:'ok',state:'busy'};
  a.watch().success(a.fix()); await flush();
  assert.deepEqual(a.calls.map(r=>r.action),['replace_stale']);
  assert.equal(a.watches.size,0); assert.match(a.status(),/Another reader/);
});
