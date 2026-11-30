(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const expectedSchool = params.get('schoolId');
  const functions = 'https://vhwdxgpnubmieytjuaaw.supabase.co/functions/v1/';
  const storagePrefix = 'schooltap.pilot.vehicle.v2.' + (expectedSchool || 'reader') + '.BUS-01.';
  const en = params.get('lang') === 'en';
  const t = (ko, eng) => en ? eng : ko;
  const root = document.getElementById('root');
  if (!root || root.querySelector('.pilot-terminal')) return;
  const terminal = document.createElement('div');
  terminal.className = 'pilot-terminal';
  terminal.innerHTML = '<p class="pilot-brand">SchoolTap</p><h1></h1><section>' +
    '<form><label for="pilot-auth"></label><input id="pilot-auth" type="password" autocomplete="off" required maxlength="75" autocapitalize="characters" spellcheck="false">' +
    '<button class="primary" type="submit"></button></form><div data-controls hidden>' +
    '<label for="pilot-direction"></label><select id="pilot-direction"><option value="PICKUP"></option><option value="DROPOFF"></option></select>' +
    '<button data-start class="primary"></button><button data-retry hidden></button><button data-leave></button></div>' +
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
  el('[data-leave]').textContent = t('차량 연결 해제', 'Disconnect vehicle');
  el('.pilot-note').textContent = t('NFC를 켜고 이 화면에서 학생 키링을 읽어 주세요.',
    'Enable NFC and keep this screen open to scan student keyrings.');
  let credentials = null, poll = null, pending = null, busy = false, session = 0;
  const remembered = new Map();
  function store(which, value) {
    if (value) remembered.set(which,value); else remembered.delete(which);
    try {
      if (value) sessionStorage.setItem(storagePrefix+which,value);
      else sessionStorage.removeItem(storagePrefix+which);
    } catch { /* Session storage can be unavailable in a WebView. */ }
  }
  function read(which) {
    try { return sessionStorage.getItem(storagePrefix+which) || remembered.get(which); }
    catch { return remembered.get(which); }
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
  async function post(name, payload, credential) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(),35000);
    try {
      const r = await fetch(functions + name, {
        method:'POST', cache:'no-store', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal:controller.signal,
        headers:{'Content-Type':'application/json', ...(credential ? {Authorization:'Bearer '+credential} : {})},
        body:JSON.stringify(payload),
      });
      if (!r.ok) { const error = new Error('request'); error.status = r.status; throw error; }
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  function update() {
    el('form').hidden = Boolean(credentials);
    el('[data-controls]').hidden = !credentials;
    el('[data-start]').textContent = poll ? t('NFC 읽기 중지', 'Stop scanning') : t('NFC 읽기 시작', 'Start NFC scanner');
    el('[data-retry]').hidden = !pending || busy;
    el('[data-leave]').disabled = busy;
  }
  function disconnect() {
    session++;
    if (poll) poll.abort();
    credentials = null; poll = null; pending = null; busy = false;
    store('credential',null); store('device',null);
    el('h1').textContent = title;
    update();
    display(t('차량 연결을 해제했습니다.', 'Vehicle disconnected.'));
  }
  async function connect(value) {
    const seq = ++session;
    el('button[type=submit]').disabled = true;
    try {
      let token = value;
      if (!/^stv1_[0-9a-f]{64}$/.test(token)) {
        const code = token.replace(/[\s-]/g,'').toUpperCase();
        if (!/^(?:[A-HJKMNP-Z2-9]{4}|[A-HJKMNP-Z2-9]{8})$/.test(code)) {
          display(t('차량용 코드를 확인해 주세요.', 'Check the vehicle code.')); return;
        }
        const result = await post('pilot-short-code',{action:'activate_vehicle',code,deviceSecret:installationSecret()});
        token = result.credential;
      }
      if (!/^stv1_[0-9a-f]{64}$/.test(token)) throw new Error('credential');
      const result = await post('pilot-reader-scan',{action:'status'},token);
      if (result.status !== 'ok') throw new Error('check');
      if (seq !== session) return;
      if (expectedSchool && result.school_id !== expectedSchool) {
        store('credential',null);
        display(t('이 링크의 학원과 차량 코드의 학원이 다릅니다. 차량에 배정된 학원의 링크와 코드를 확인하세요.',
          'The link and vehicle code belong to different schools. Check the assigned school.'));
        return;
      }
      const label = result.school_name || t('테스트 학원', 'Pilot school');
      const vehicle = result.vehicle_id === 'BUS-01' ? t('1호차', 'Bus 1') : result.vehicle_id;
      el('h1').textContent = label + ' · ' + vehicle;
      credentials=token; store('credential',token); el('input').value='';
      display(result.sender_configured === false ? t('연결됨 · 푸시 설정을 확인하세요.', 'Connected · check push settings.') : t('차량이 연결되었습니다.', 'Vehicle connected.'));
    } catch (err) {
      if (seq !== session) return;
      if ([401,403].includes(err.status) && read('credential') === value) store('credential',null);
      display(err.status === 429 ? t('입력 횟수가 많습니다. 잠시 후 다시 시도하세요.', 'Too many attempts. Try again later.')
        : t('연결하지 못했습니다. 차량 코드와 인터넷 연결을 확인하세요.', 'Unable to connect. Check the vehicle code and internet connection.'));
    } finally { if (seq === session) { el('button[type=submit]').disabled=false; update(); } }
  }
  async function send(attempt) {
    if (busy || !credentials) return;
    const seq = session;
    if (Date.now()-attempt.time > (attempt.saved ? 9*60000 : 60000)) {
      pending=null; update(); display(t('재확인 시간이 지났습니다. 키링을 다시 대 주세요.', 'Retry window expired. Scan the keyring again.')); return;
    }
    busy=true; pending=attempt; update();
    try {
      const result = await post('pilot-reader-scan',attempt.body,credentials);
      if (seq !== session) return;
      if (result.status === 'saved' && ['BOARD','ALIGHT'].includes(result.event)) {
        const event = result.event === 'BOARD' ? t('승차', 'Boarding') : t('하차', 'Exit');
        attempt.saved = true;
        if (result.push !== 'pending') pending = null;
        display(event+(result.push === 'not_linked' ? t(' 기록 완료 · 연결된 보호자 없음', ' saved · no guardian linked')
          : result.push === 'accepted' ? t(' 기록 완료 · 보호자 알림 요청 접수', ' saved · notification request accepted')
          : t(' 기록 완료 · 보호자 알림 재확인 필요', ' saved · retry the notification request')));
      } else if (result.status === 'duplicate') {
        pending=null; display(t('3분 이내에 이미 태그했습니다.', 'Already scanned within three minutes.'));
      } else if (result.status === 'unknown_tag') {
        pending=null; display(t('이 차량에 등록된 학생 키링을 사용해 주세요.', 'Scan a student keyring registered for this vehicle.'));
      } else { throw new Error('response'); }
    } catch (err) {
      if (seq !== session) return;
      if ([401,403].includes(err.status)) { disconnect(); display(t('차량 인증이 만료되었습니다. 다시 연결해 주세요.', 'Vehicle authorization expired. Reconnect.')); }
      else display(t('태그 결과를 확인하지 못했습니다. 인터넷 연결 후 마지막 태그를 재확인하세요.',
        'Could not confirm the scan. Check the connection and retry the last scan.'));
    } finally { if (seq === session) { busy=false; update(); } }
  }
  el('form').onsubmit = e => { e.preventDefault(); void connect(el('input').value.trim()); };
  el('[data-leave]').onclick = disconnect;
  el('[data-retry]').onclick = () => { if (pending) void send(pending); };
  el('[data-start]').onclick = async () => {
    if (poll) { poll.abort(); poll=null; update(); return; }
    if (!window.NDEFReader) { display(t('안드로이드 Chrome 또는 스쿨탭 차량용 앱에서 열어주세요.', 'Open on Android Chrome or the SchoolTap reader app.')); return; }
    const scanner = new window.NDEFReader();
    const controller=new AbortController(); poll=controller; update();
    scanner.onreading = e => {
      if (poll !== controller || busy) return;
      const uid = String(e.serialNumber || '').replace(/:/g,'').toUpperCase();
      if (!/^(?:[A-F0-9]{8}|[A-F0-9]{14}|[A-F0-9]{20})$/.test(uid)) { display(t('키링을 다시 대 주세요.', 'Scan the keyring again.')); return; }
      // A repeat scan after a transient connection failure uses the original request ID.
      if (pending && pending.body.uid === uid && Date.now()-pending.time <= (pending.saved ? 180000 : 60000)) { void send(pending); return; }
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
  update();
  const previous = read('credential');
  if (previous) void connect(previous);
})();
