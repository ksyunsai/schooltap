const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');

function startReader({english = false, native = false, scans}) {
  const controls = new Map();
  const el = selector => {
    if (!controls.has(selector)) controls.set(selector,{value:'',textContent:''});
    return controls.get(selector);
  };
  const root = {querySelector:()=>null,replaceChildren(){}};
  const terminal = {querySelector:el};
  const spoken = [];
  let reader;
  const window = {
    addEventListener(){},
    NDEFReader:class {
      constructor() { reader = this; }
      async scan() {}
    },
    speechSynthesis:{getVoices:()=>[],speak:line=>spoken.push([line.text,line.lang]),cancel(){}},
    SpeechSynthesisUtterance:class {constructor(text){this.text=text;}},
  };
  if (native) window.SchoolTapVoice = {speak:async (text,locale)=>spoken.push([text,locale,'native']),cancel(){}};
  const storage = new Map();
  const token = 'stv1_' + 'a'.repeat(64);
  const context = vm.createContext({
    window, document:{addEventListener(){},getElementById:()=>root, createElement:()=>terminal},
    location:{search:english?'?lang=en':''}, URLSearchParams, AbortController, TextDecoder, setTimeout,clearTimeout,
    crypto:{randomUUID}, sessionStorage:{getItem(){},removeItem(){}}, localStorage:{
      getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)
    },
    fetch:async (url,options)=>{
      const body = JSON.parse(options.body);
      if(body.action==='bind') return Response.json({status:'ok',school_id:'HQ',vehicle_id:'BUS-01'});
      assert.equal(options.headers.Accept,'application/x-ndjson');
      assert.equal(options.headers.Authorization,'Bearer ' + token);
      return scans(body);
    },
  });
  for(const file of ['voice-messages.js','app.js'])
    vm.runInContext(readFileSync(path.join(__dirname,file),'utf8'),context);
  el('input').value=token;
  el('select').value='PICKUP';
  return {
    el,spoken,window,
    async start() {
      el('form').onsubmit({preventDefault(){}});
      await until(()=>el('[data-controls]').hidden === false);
      await el('[data-start]').onclick();
      spoken.length=0; // Ignore the welcome spoken under the explicit Start gesture.
    },
    scan(uid){ reader.onreading({serialNumber:uid}); },
  };
}
async function until(condition) {
  for(let n=0;n<100;n++){
    if(condition()) return;
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.ok(condition(), 'reader should reach the requested state');
}
function stream() {
  let sink;
  const response = new Response(new ReadableStream({start(c){sink=c;}}),
    {headers:{'Content-Type':'application/x-ndjson; charset=utf-8'}});
  return {response,line(row){sink.enqueue(new TextEncoder().encode(JSON.stringify(row)+'\n'));},close(){sink.close();}};
}
const saved=(name,event='BOARD',push='pending',phrase_idx=0)=>({status:'saved',event,push,student_name:name,phrase_idx,at:123});

test('the first committed line speaks before push, two students can scan without waiting, and retry is silent',async()=>{
  const a=stream(), b=stream(), attempts=[];
  const app=startReader({scans:body=>{
    attempts.push(body);
    if(attempts.length===1)return a.response;
    if(attempts.length===2)return b.response;
    return Response.json(saved('이소이','BOARD','accepted'));
  }});
  await app.start();
  app.scan('00:01:02:03');
  a.line(saved('이소이'));
  await until(()=>app.spoken.length===1);
  assert.match(app.spoken[0][0],/이소이/);
  assert.equal(app.spoken[0][1],'ko-KR');
  app.scan('00:01:02:03');
  assert.equal(attempts.length,1);
  app.scan('00:01:02:04');
  b.line(saved('김하늘','ALIGHT'));
  await until(()=>app.spoken.length===2);
  assert.match(app.spoken[1][0],/김하늘.*하차/);
  b.line(saved('김하늘','ALIGHT','accepted')); b.close();
  a.line(saved('이소이')); a.close();
  await until(()=>!app.el('[data-retry]').hidden);
  assert.equal(app.spoken.length,2);
  app.el('[data-retry]').onclick();
  await until(()=>attempts.length===3 && app.el('[data-retry]').hidden);
  assert.equal(attempts[0].request_id,attempts[2].request_id);
  assert.equal(app.spoken.length,2);
});
test('unlinked JSON scans can speak via native TTS while unknown, duplicate, and unnamed confirmations are silent',async()=>{
  const answers=[saved('Emma','BOARD','not_linked'),{status:'unknown_tag'},{status:'duplicate'},saved('','ALIGHT','accepted')];
  const app=startReader({english:true,native:true,scans:()=>Response.json(answers.shift())});
  await app.start();
  for(let i=0;i<4;i++) {
    app.scan('00:00:00:0'+i);
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(app.spoken.length,1);
  assert.match(app.spoken[0][0],/Emma/);
  assert.deepEqual(app.spoken[0].slice(1),['en-US','native']);
  delete app.window.SchoolTapVoice;
  delete app.window.speechSynthesis;
  app.el('[data-voice]').onclick();
  assert.match(app.el('[data-voice-status]').textContent,/media volume/);
  assert.equal(app.el('[data-voice-status]').hidden,false);
});
