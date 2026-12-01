(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const expectedSchool = params.get('schoolId');
  const functions = 'https://vhwdxgpnubmieytjuaaw.supabase.co/functions/v1/';
  const namespace = 'schooltap.pilot.vehicle.v2.';
  // One physical reader stores one active credential per academy. Retain the original storage key
  // for installed readers; the authenticated status response determines the actual vehicle.
  const prefix = school => namespace + school + '.BUS-01.';
  const tokenPattern = /^stv1_[0-9a-f]{64}$/;
  let durable = true;
  try { localStorage.setItem(namespace+'check','1'); localStorage.removeItem(namespace+'check'); }
  catch { durable = false; }
  let scope = expectedSchool || (durable && localStorage.getItem(namespace+'lastSchool')) || 'reader';
  const en = params.get('lang') === 'en';
  const t = (ko, eng) => en ? eng : ko;
  const root = document.getElementById('root');
  if (!root || root.querySelector('.pilot-terminal')) return;
  const terminal = document.createElement('div');
  terminal.className = 'pilot-terminal';
  terminal.innerHTML = '<p class="pilot-brand">SchoolTap</p><h1></h1><section>' +
    '<form><label for="pilot-auth"></label><input id="pilot-auth" type="password" autocomplete="off" required maxlength="75" autocapitalize="characters" spellcheck="false">' +
    '<button class="primary" type="submit"></button></form><div data-saved hidden><button data-resume class="primary"></button><button data-forget></button></div><div data-controls hidden>' +
    '<label for="pilot-direction"></label><select id="pilot-direction"><option value="PICKUP"></option><option value="DROPOFF"></option></select>' +
    '<button data-trip-start type="button" class="primary"></button><button data-trip-end type="button" hidden></button>' +
    '<p data-trip-status role="status"></p><p data-trip-last class="pilot-note" hidden></p><button data-trip-retry type="button" hidden></button>' +
    '<button data-start class="primary"></button><button data-voice type="button"></button><p data-voice-status role="status" hidden></p><button data-retry hidden></button><button data-leave></button></div>' +
    '<p class="pilot-note"></p><output aria-live="polite"></output></section>';
  root.replaceChildren(terminal);
  const el = selector => terminal.querySelector(selector);
  const display = text => { el('output').textContent = text; };
  const title = t('차량 단말기', 'Vehicle reader');
  el('h1').textContent = title;
  el('label[for=pilot-auth]').textContent = t('차량 연결코드', 'Vehicle code');
  el('input').placeholder = t('운영 앱에서 발급한 코드', 'Code from Operations');
  el('button[type=submit]').textContent = t('차량 연결', 'Connect vehicle');
  el('label[for=pilot-direction]').textContent = t('운행 방향', 'Run direction');
  el('option[value=PICKUP]').textContent = t('등원', 'Pickup');
  el('option[value=DROPOFF]').textContent = t('하원', 'Drop-off');
  el('[data-retry]').textContent = t('마지막 태그 재확인', 'Retry last scan');
  el('[data-voice]').textContent = t('음성 안내 테스트', 'Test voice');
  el('[data-resume]').textContent = t('저장된 연결 다시 확인', 'Retry saved connection');
  el('[data-forget]').textContent = t('차량 연결 해제', 'Disconnect vehicle');
  el('[data-leave]').textContent = t('차량 연결 해제', 'Disconnect vehicle');
  el('.pilot-note').textContent = t('NFC를 켜고 이 화면에서 학생 키링을 읽어 주세요.',
    'Enable NFC and keep this screen open to scan student keyrings.');
  let credentials = null, poll = null, session = 0, lastScan = null;
  const attempts = new Map();
  const speech = new Set();
  let speechGeneration = 0;

  function voiceNotice(message) {
    const output = el('[data-voice-status]');
    output.textContent = message;
    output.hidden = !message;
  }
  function clearVoice() {
    speechGeneration++;
    try { window.SchoolTapVoice?.cancel(); } catch { /* The native reader may already have closed. */ }
    try { window.speechSynthesis?.cancel(); } catch { /* Web Speech may be unavailable. */ }
    speech.clear();
    voiceNotice('');
  }
  function say(text) {
    if (!text) return;
    const generation = speechGeneration;
    const locale = en ? 'en-US' : 'ko-KR';
    const unavailable = () => {
      if (generation === speechGeneration) voiceNotice(t(
        '음성 안내를 재생할 수 없어요. 미디어 음량과 한국어 음성 엔진을 확인한 뒤 음성 안내 테스트를 눌러 주세요.',
        'Voice playback is unavailable. Check media volume and English text-to-speech, then tap Test voice.'));
    };
    try {
      if (typeof window.SchoolTapVoice?.speak === 'function') {
        Promise.resolve(window.SchoolTapVoice.speak(text,locale)).catch(unavailable);
        return;
      }
      const synth = window.speechSynthesis;
      if (!synth || !window.SpeechSynthesisUtterance) { unavailable(); return; }
      const line = new window.SpeechSynthesisUtterance(text);
      line.lang = locale;
      const voices = synth.getVoices().filter(v => v.lang?.toLowerCase().split(/[-_]/)[0] === locale.slice(0,2));
      const voice = voices.find(v => v.localService) || voices[0];
      if (voice) line.voice = voice;
      speech.add(line);
      line.onend = () => speech.delete(line);
      line.onerror = err => {
        speech.delete(line);
        if (!['canceled','interrupted'].includes(err.error)) unavailable();
      };
      if (synth.paused) synth.resume();
      synth.speak(line);
    } catch { unavailable(); }
  }
  function testVoice() {
    voiceNotice(t('소리가 작으면 공기계의 미디어 음량을 올려 주세요.', 'If the voice is quiet, turn up media volume.'));
    say(t('스쿨탭 음성 안내가 준비됐어요.', 'SchoolTap voice announcements are ready.'));
  }
  // Only the installation proof and its exchanged credential survive a closed tab.
  // A trip remains scoped to the current tab. No invitation codes or GPS fixes are saved here.
  const tripMemory = new Map();
  let checking = false;
  function read(which) {
    const key = prefix(scope)+which;
    if (which !== 'trip') return durable ? localStorage.getItem(key) : null;
    try { return sessionStorage.getItem(key) || tripMemory.get(key); }
    catch { return tripMemory.get(key); }
  }
  function store(which,value) {
    const key = prefix(scope)+which;
    if (which === 'trip') {
      if (value) tripMemory.set(key,value); else tripMemory.delete(key);
      try { if (value) sessionStorage.setItem(key,value); else sessionStorage.removeItem(key); } catch {}
    } else if (durable) {
      if (value) localStorage.setItem(key,value); else localStorage.removeItem(key);
    }
  }
  function migrate() {
    if (!durable) return;
    const key = prefix(scope);
    try {
      const old = sessionStorage.getItem(key+'credential');
      if (!localStorage.getItem(key+'credential') && tokenPattern.test(old || '')) {
        const device = sessionStorage.getItem(key+'device');
        if (device) localStorage.setItem(key+'device',device);
        localStorage.setItem(key+'credential',old);
      }
      sessionStorage.removeItem(key+'credential');
      sessionStorage.removeItem(key+'device');
    } catch { /* The old tab may have no session storage. */ }
  }
  const revokes = namespace+'pendingUnlink.';
  function savedToken() {
    const raw=read('credential');
    return tokenPattern.test(raw || '') && !localStorage.getItem(revokes+raw.slice(-32)) ? raw : null;
  }
  // Canonicalize the generic launch URL after the server identifies the academy.
  function remember(token, school) {
    if (!school || (expectedSchool && expectedSchool !== school)) return false;
    if (scope !== school) {
      const previous = scope, proof=read('device'), trip=read('trip');
      const oldToken=savedToken();
      if (previous === 'reader' && oldToken === token) store('credential','unlinked');
      scope=school;
      if (proof) store('device',proof);
      store('trip',oldToken === token ? trip : null);
    } else if (savedToken() !== token) store('trip',null);
    store('credential',token);
    localStorage.setItem(namespace+'lastSchool',school);
    return true;
  }
  function installationSecret() {
    let secret = read('device');
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret || '')) {
      secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
      store('device',secret);
    }
    return secret;
  }
  async function readReceipts(response, onReceipt) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let tail = '', result;
    function accept(line) {
      if (!line.trim()) return;
      result = JSON.parse(line);
      onReceipt(result);
    }
    try {
      for (;;) {
        const {value, done} = await reader.read();
        tail += done ? decoder.decode() : decoder.decode(value,{stream:true});
        if (tail.length > 16384) throw new Error('receipt too large');
        const lines = tail.split('\n');
        tail = lines.pop();
        for (const line of lines) accept(line);
        if (done) break;
      }
      accept(tail);
      if (!result) throw new Error('empty receipt');
      return result;
    } finally { reader.releaseLock(); }
  }
  async function post(name, payload, credential, onReceipt) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(),35000);
    try {
      const r = await fetch(functions + name, {
        method:'POST', cache:'no-store', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal:controller.signal,
        headers:{'Content-Type':'application/json', ...(onReceipt ? {Accept:'application/x-ndjson'} : {}), ...(credential ? {Authorization:'Bearer '+credential} : {})},
        body:JSON.stringify(payload),
      });
      if (!r.ok) {
        const error = new Error('request');
        error.status = r.status;
        const detail = await r.json().catch(() => ({}));
        error.reason = detail?.status;
        error.unlinked = r.status === 403 && detail?.code === 'vehicle_unlinked';
        throw error;
      }
      if (onReceipt && r.body && (r.headers.get('Content-Type') || '').startsWith('application/x-ndjson'))
        return await readReceipts(r,onReceipt);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  const gps = window.SchoolTapVehicleGps?.({el,t,post,store,read});
  if (!gps) {
    el('[data-trip-start]').hidden = true;
    el('[data-trip-status]').textContent = t('GPS 화면을 불러오지 못했어요. 새로고침해 주세요.', 'GPS could not load. Refresh the reader.');
  }
  function update() {
    const saved = Boolean(savedToken());
    el('form').hidden = saved || Boolean(credentials);
    el('[data-saved]').hidden = !saved || Boolean(credentials);
    el('[data-controls]').hidden = !credentials;
    el('[data-resume]').disabled = checking;
    el('button[type=submit]').disabled = checking || !durable;
    el('[data-start]').textContent = poll ? t('NFC 읽기 중지', 'Stop scanning') : t('NFC 읽기 시작', 'Start NFC scanner');
    el('[data-retry]').hidden = !retryable();
  }
  function resetScreen() {
    session++;
    checking = false;
    if (poll) poll.abort();
    gps?.disconnect();
    credentials = null; poll = null; lastScan = null; attempts.clear(); clearVoice();
    el('h1').textContent = title;
  }
  const sending = new Set();
  async function flushRevokes() {
    if (!durable) return;
    const keys = [];
    for (let i=0;i<localStorage.length;i++) {
      const key=localStorage.key(i);
      if (key?.startsWith(revokes)) keys.push(key);
    }
    for (const key of keys) {
      const token=localStorage.getItem(key);
      if (!tokenPattern.test(token || '') || sending.has(key)) continue;
      // Finish a local disconnect interrupted after its outbox write but before its tombstone.
      const storedKeys=[];
      for (let i=0;i<localStorage.length;i++) storedKeys.push(localStorage.key(i));
      for (const storedKey of storedKeys) {
        if (storedKey?.startsWith(namespace) && storedKey.endsWith('.credential') && localStorage.getItem(storedKey)===token) {
          localStorage.setItem(storedKey,'unlinked');
          localStorage.removeItem(storedKey.slice(0,-'credential'.length)+'device');
        }
      }
      sending.add(key);
      try {
        const result=await post('pilot-reader-scan',{action:'disconnect'},token);
        if (result.status==='ok' && localStorage.getItem(key)===token) localStorage.removeItem(key);
      } catch { /* The saved revocation is retried on launch or when connectivity returns. */ }
      finally { sending.delete(key); }
    }
  }
  function forget(explicit) {
    const token=savedToken() || credentials;
    if (explicit && token) localStorage.setItem(revokes+token.slice(-32),token);
    store('credential','unlinked'); // A second, older tab must not migrate its session copy back.
    store('device',null);
    resetScreen(); update();
    display(explicit ? t('차량 연결을 해제했습니다.', 'Vehicle disconnected.') :
      t('이 차량의 연결이 해제되었어요. 새 차량 코드로 연결해 주세요.', 'This vehicle was unlinked. Connect with a new code.'));
    if (explicit) void flushRevokes();
  }
  async function connect(value) {
    if (checking || !durable) return;
    const seq = ++session;
    const old = savedToken();
    checking=true; update();
    if (old) display(t('저장된 차량 연결을 확인하고 있어요.', 'Checking the saved vehicle connection.'));
    let attempted = value;
    try {
      let token = value;
      if (!tokenPattern.test(token)) {
        const code = token.replace(/[\s-]/g,'').toUpperCase();
        if (!/^(?:[A-HJKMNP-Z2-9]{4}|[A-HJKMNP-Z2-9]{8})$/.test(code)) {
          display(t('차량용 코드를 확인해 주세요.', 'Check the vehicle code.')); return;
        }
        const device = installationSecret();
        const result = await post('pilot-short-code',{action:'activate_vehicle',code,deviceSecret:device});
        if (seq !== session || device !== read('device') || savedToken() !== old) return;
        token = attempted = result.credential;
        if (!tokenPattern.test(token)) throw new Error('credential');
        const school = result.school_id || 'ST-PILOT-D9BA56A6E736';
        if (expectedSchool && school !== expectedSchool) {
          // The one-time code was consumed. Its verified result belongs only to its actual school.
          if (!localStorage.getItem(prefix(school)+'credential') || localStorage.getItem(prefix(school)+'credential') === 'unlinked') {
            localStorage.setItem(prefix(school)+'credential',token);
            localStorage.setItem(prefix(school)+'device',device);
          }
          throw Object.assign(new Error('school'),{reason:'wrong_school'});
        }
        remember(token,school); // Commit the exchanged credential before a second network round-trip.
        el('input').value=''; update();
      }
      if (localStorage.getItem(revokes+token.slice(-32))) throw new Error('unlinked');
      const before = read('credential');
      const result = await post('pilot-reader-scan',{action:'bind', ...(expectedSchool ? {school_id:expectedSchool} : {})},token);
      if (seq !== session || before !== read('credential')) return;
      if (result.status !== 'ok' || !remember(token,result.school_id)) throw new Error('check');
      const label = result.school_name || t('테스트 학원', 'Pilot school');
      const vehicle = result.vehicle_id === 'BUS-02' ? t('2호차', 'Bus 2') :
        result.vehicle_id === 'BUS-01' ? t('1호차', 'Bus 1') : result.vehicle_id;
      el('h1').textContent = label + ' · ' + vehicle;
      credentials=token; gps?.connect(token); el('input').value='';
      display(result.sender_configured === false ? t('연결됨 · 푸시 설정을 확인하세요.', 'Connected · check push settings.') : t('차량이 연결되었습니다.', 'Vehicle connected.'));
    } catch (err) {
      if (seq !== session) return;
      if (err.unlinked && read('credential') === attempted) { forget(false); return; }
      if (err.reason === 'wrong_school') {
        display(t('이 링크와 차량 코드의 학원이 달라요. 배정된 학원의 차량 화면을 열어 주세요.',
          'The vehicle and link belong to different schools. Open the assigned school’s reader.'));
      } else if (savedToken()) {
        display(t('차량 연결은 저장되어 있어요. 인터넷에 연결되면 다시 확인합니다.', 'Vehicle pairing is saved. We’ll retry when connected.'));
      } else display(err.status === 429 ? t('입력 횟수가 많습니다. 잠시 후 다시 시도하세요.', 'Too many attempts. Try again later.')
        : t('연결하지 못했습니다. 차량 코드와 인터넷 연결을 확인하세요.', 'Unable to connect. Check the vehicle code and internet connection.'));
    } finally { if (seq===session) { checking=false; update(); } }
  }
  function resume() {
    if (!durable) return;
    const token = savedToken();
    if (credentials && token !== credentials) resetScreen();
    if (token && !credentials && !checking) void connect(token);
    update(); void flushRevokes();
  }
  function withinRetryWindow(attempt) {
    return Date.now() - attempt.time <= (attempt.saved ? 9 * 60000 : 60000);
  }
  function retryable() {
    let candidate = null;
    for (const [uid, item] of attempts) {
      if (item.inFlight) continue;
      if (!withinRetryWindow(item)) attempts.delete(uid);
      else if (!candidate || item.time >= candidate.time) candidate = item;
    }
    return candidate;
  }
  async function send(attempt) {
    if (attempt.inFlight || !credentials) return;
    const seq = session;
    attempt.inFlight = true;
    lastScan = attempt;
    attempts.set(attempt.body.uid,attempt);
    update();
    function received(row, final) {
      if (seq !== session) return;
      if (row.status === 'saved' && ['BOARD','ALIGHT'].includes(row.event)) {
        if (!attempt.saved) {
          attempt.saved = true;
          const line = window.SchoolTapRideVoice?.message(row.event,row.student_name,en ? 'en' : 'ko',row.phrase_idx);
          if (line && poll) say(line);
        }
        if (final && row.push !== 'pending') attempts.delete(attempt.body.uid);
        if (lastScan === attempt) {
          const event = row.event === 'BOARD' ? t('승차','Boarding') : t('하차','Exit');
          display(event + (row.push === 'not_linked' ? t(' 기록 완료 · 연결된 보호자 없음',' saved · no guardian linked') :
            row.push === 'accepted' ? t(' 기록 완료 · 보호자 알림 요청 접수',' saved · notification request accepted') :
            final ? t(' 기록 완료 · 보호자 알림 재확인 필요',' saved · retry the notification request') :
            t(' 기록 완료 · 보호자 알림 요청 중',' saved · requesting notification')));
        }
        return;
      }
      if (!final) throw new Error('unexpected receipt');
      if (row.status !== 'duplicate' && row.status !== 'unknown_tag') throw new Error('invalid scan result');
      attempts.delete(attempt.body.uid);
      if (lastScan === attempt) display(row.status === 'duplicate' ?
        t('3분 이내에 이미 태그했습니다.','Already scanned within three minutes.') :
        t('이 차량에 등록된 학생 키링을 사용해 주세요.','Scan a student keyring registered for this vehicle.'));
    }
    try {
      const result = await post('pilot-reader-scan',attempt.body,credentials,row => received(row,false));
      received(result,true);
    } catch (err) {
      if (seq !== session) return;
      if (err.unlinked) {
        forget(false);
      } else if (lastScan === attempt) {
        display(attempt.saved ? t('태그 기록 완료 · 보호자 알림 재확인 필요','Tap saved · retry the notification request')
          : t('태그 결과를 확인하지 못했습니다. 인터넷 연결 후 마지막 태그를 재확인하세요.',
            'Could not confirm the scan. Check the connection and retry the last scan.'));
      }
    } finally { attempt.inFlight = false; if (seq === session) update(); }
  }
  el('form').onsubmit = e => { e.preventDefault(); void connect(el('input').value.trim()); };
  el('[data-leave]').onclick = el('[data-forget]').onclick = () => forget(true);
  el('[data-resume]').onclick = resume;
  el('[data-retry]').onclick = () => { const item = retryable(); if (item) void send(item); };
  el('[data-voice]').onclick = testVoice;
  el('[data-start]').onclick = async () => {
    if (poll) { poll.abort(); poll=null; clearVoice(); update(); return; }
    if (!window.NDEFReader) { display(t('안드로이드 Chrome 또는 스쿨탭 차량용 앱에서 열어주세요.', 'Open on Android Chrome or the SchoolTap reader app.')); return; }
    // Start speech from the same trusted tap that starts the NFC scanner.
    testVoice();
    const scanner = new window.NDEFReader();
    const controller=new AbortController(); poll=controller; update();
    scanner.onreading = e => {
      if (poll !== controller) return;
      const uid = String(e.serialNumber || '').replace(/:/g,'').toUpperCase();
      if (!/^(?:[A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})$/.test(uid)) { display(t('키링을 다시 대 주세요.', 'Scan the keyring again.')); return; }
      // A repeat scan after a transient connection failure uses the original request ID.
      const pending = attempts.get(uid);
      if (pending && (pending.inFlight || Date.now()-pending.time <= (pending.saved ? 180000 : 60000))) { void send(pending); return; }
      void send({body:{uid,direction:el('select').value,request_id:crypto.randomUUID()},time:Date.now(),saved:false});
    };
    scanner.onreadingerror = () => { if (poll===controller) display(t('키링을 읽지 못했습니다.', 'Could not read the keyring.')); };
    try {
      await scanner.scan({signal:controller.signal});
      if (poll===controller) display(t('키링을 휴대폰 뒷면에 대 주세요.', 'Tap the keyring on the back of the phone.'));
    } catch {
      if (poll===controller) { poll=null; update(); display(t('NFC와 읽기 권한을 확인하세요.', 'Check NFC and scanning permission.')); }
    }
  };
  window.addEventListener('pagehide', clearVoice);
  window.addEventListener('storage',e => {
    if (e.key !== null && e.key !== prefix(scope)+'credential') return;
    if (!savedToken() || credentials !== savedToken()) {
      resetScreen(); resume();
      if (!savedToken()) display(t('차량 연결을 해제했습니다.', 'Vehicle disconnected.'));
    }
  });
  window.addEventListener('online',resume);
  window.addEventListener('pageshow',resume);
  document.addEventListener('visibilitychange',() => { if (!document.hidden) resume(); });
  migrate(); update(); resume();
  if (!durable) display(t('차량 연결을 저장할 수 없어요. 일반 브라우저나 스쿨탭 차량 앱에서 열어 주세요.',
    'Vehicle pairing storage is unavailable. Open your regular browser or the SchoolTap reader app.'));
})();
