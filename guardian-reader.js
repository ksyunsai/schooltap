(() => {
  'use strict';
  const project = 'https://vhwdxgpnubmieytjuaaw.supabase.co';
  const route = project + '/functions/v1/guardian-reader-tap';
  const exchange = project + '/functions/v1/pilot-short-code';
  const legacy = /^stv1_[0-9a-f]{64}$/;
  const codeCharacters = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]+$/;
  const transient = new Map();
  const changed = 'schooltap:vehicle-push-status';
  let session = null;
  let status = 'idle';
  function publish(next) {
    status = next;
    window.dispatchEvent(new Event(changed));
  }
  function officialReader(url) {
    const params = new URLSearchParams(location.search);
    return params.get('guardianPilot') === '1' && /^ST-PILOT-[0-9A-F]{12}$/.test(params.get('schoolId') || '') &&
      location.origin === 'https://ksyunsai.github.io' &&
      /^\/schooltap(?:\/|\/index\.html)?$/.test(location.pathname) &&
      params.get('role') === 'READER' &&
      typeof url === 'string' && url.replace(/\/+$/, '') === project;
  }
  function slot(school, vehicle, type) {
    return 'schooltap.pilot.vehicle.v2.' + school + '.' + vehicle + '.' + type;
  }
  function read(key) {
    try { return sessionStorage.getItem(key) || transient.get(key); }
    catch { return transient.get(key); }
  }
  function put(key, value) {
    if (value) transient.set(key, value); else transient.delete(key);
    try {
      if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key);
    } catch { /* When storage is disabled keep this session in memory. */ }
  }
  function installSecret(school, vehicle) {
    const key = slot(school, vehicle, 'device');
    let secret = read(key);
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret || '')) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      secret = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      put(key, secret);
    }
    return secret;
  }
  function normalizedShort(input) {
    const compact = input.replace(/[\s-]/g, '').toUpperCase();
    if (!codeCharacters.test(compact)) return null;
    if (compact.length === 4) return compact;
    if (compact.length === 8) return compact.slice(0, 4) + '-' + compact.slice(4);
    return null;
  }
  function responseError(response) {
    if (response.status === 429) return 'limited';
    if ([400, 401, 403, 404, 409, 410].includes(response.status)) return 'invalid';
    return 'offline';
  }
  async function request(endpoint, headers, payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      return await fetch(endpoint, {
        method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload),
      });
    } finally { clearTimeout(timeout); }
  }

  function post(connection, action, rideId) {
    return request(route, { Authorization: 'Bearer ' + connection.code },
      { action, school_id: connection.school, vehicle_id: connection.vehicle, ride_id: rideId });
  }
  async function connectVehicle(school, vehicle, code, short) {
    const candidate = { school, vehicle, code, ready: false };
    const key = slot(school, vehicle, 'credential');
    session = candidate;
    publish('checking');
    try {
      if (short) {
        const response = await request(exchange, {}, {
          action: 'activate_vehicle', code: short, deviceSecret: installSecret(school, vehicle),
        });
        if (!response.ok) throw new Error(responseError(response));
        const data = await response.json();
        if (session !== candidate) return;
        if (!legacy.test(data.credential || '')) throw new Error('offline');
        candidate.code = data.credential;
      }
      const response = await post(candidate, 'check');
      if (!response.ok) {
        if (session === candidate && [401, 403].includes(response.status) && read(key) === candidate.code) put(key, null);
        throw new Error(responseError(response));
      }
      const data = await response.json();
      if (session !== candidate) return;
      if (data.status !== 'ok') throw new Error('offline');
      candidate.ready = true;
      put(key, candidate.code);
      publish(data.sender_configured === false ? 'pending' : 'ready');
    } catch (e) {
      if (session !== candidate) return;
      session = null;
      publish(['invalid', 'limited'].includes(e.message) ? e.message : 'offline');
    }
  }
  // Called only from the successful insert branch in the vehicle reader.
  async function saved(row, url) {
    const connection = session;
    if (!officialReader(url) || !connection?.ready || connection.school !== row.school_id ||
        connection.vehicle !== row.vehicle_id || !['BOARD','ALIGHT'].includes(row.event_type) ||
        row.id !== 'nfc-' + row.student_id + '-' + row.tagged_at_ms) return;
    for (const wait of [0, 7000, 30000, 65000]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      if (session !== connection) return;
      try {
        const response = await post(connection, 'tap', row.id);
        if (session !== connection) return;
        if (response.ok) { publish('accepted'); return; }
        if (response.status < 500 && response.status !== 429) break;
      } catch { /* Retry a bounded number of times while this session is open. */ }
    }
    if (session === connection) publish('failed');
  }

  function Settings({ school, vehicle, url, isEn }) {
    const h = window.React.createElement;
    const { useState, useEffect, useRef } = window.React;
    const codeInput = useRef(null);
    const [, redraw] = useState(0);
    useEffect(() => {
      const onChange = () => redraw(n => n + 1);
      window.addEventListener(changed, onChange);
      if (officialReader(url)) {
        const savedCode = read(slot(school, vehicle, 'credential'));
        if (legacy.test(savedCode || '')) void connectVehicle(school, vehicle, savedCode, null);
      }
      return () => {
        window.removeEventListener(changed, onChange);
        session = null;
        status = 'idle';
      };
    }, [school, vehicle, url]);
    if (!officialReader(url)) return null;
    const labels = isEn
      ? { title: 'Guardian app notifications', setup: 'Vehicle code', hint: 'e.g. A6K9', reconnect: 'Retry saved connection', limited: 'Too many attempts. Please try again later.', offline: 'Unable to reach the server. Check your connection and retry.', connect: 'Connect vehicle',
          disconnect: 'Disconnect', checking: 'Checking code…', ready: 'Vehicle connected.', pending: 'Vehicle connected · Firebase sending setup pending.', invalid: 'Check the route and vehicle code. If the short code expired, issue a new one in Operations.',
          failed: 'The native push request failed.', accepted: 'Native push request accepted.' }
      : { title: '보호자 전용 앱 알림', setup: '차량 인증코드', hint: '예: A6K9', reconnect: '저장된 차량 연결 재시도', limited: '입력 시도가 많아요. 잠시 후 다시 시도하세요.', offline: '서버에 연결하지 못했어요. 인터넷 연결 후 다시 시도하세요.', connect: '차량 연결',
          disconnect: '연결 해제', checking: '코드 확인 중…', ready: '차량이 연결되었습니다.', pending: '차량 연결됨 · Firebase 발송 설정 대기', invalid: '차량 인증코드와 노선을 확인하세요. 코드가 만료됐으면 운영 앱에서 새로 발급하세요.',
          failed: '전용 앱 알림 요청에 실패했습니다.', accepted: '전용 앱 알림 요청을 접수했습니다.' };
    const connect = async (e) => {
      e.preventDefault();
      const input = codeInput.current;
      const code = input.value.trim();
      const short = normalizedShort(code);
      if (!legacy.test(code) && !short) { publish('invalid'); return; }
      if (short && (school !== 'ST-PILOT-D9BA56A6E736' || vehicle !== 'BUS-01')) { publish('invalid'); return; }
      await connectVehicle(school, vehicle, short ? null : code, short);
      if (session?.ready && input) input.value = '';
    };
    const forget = () => {
      put(slot(school, vehicle, 'credential'), null);
      put(slot(school, vehicle, 'device'), null);
      session = null;
      publish('idle');
    };
    const savedCode = read(slot(school, vehicle, 'credential'));
    const button = 'rounded-lg px-3 py-2 bg-amber-400 text-slate-950 text-xs font-bold';
    return h('details', { className: 'rounded-xl bg-slate-800 p-3 text-sm' },
      h('summary', { className: 'cursor-pointer font-medium' }, labels.title),
      session?.ready ? h('button', { type: 'button', className: button, onClick: forget }, labels.disconnect)
      : h('form', { className: 'mt-2 flex flex-wrap items-end gap-2', onSubmit: connect },
        h('label', { className: 'text-xs' }, labels.setup,
          h('input', { ref: codeInput, type: 'password', autoComplete: 'off', required: true, maxLength: 80, placeholder: labels.hint, autoCapitalize: 'characters',
            spellCheck: false, className: 'block rounded-lg p-2 bg-slate-900 text-white' })),
        h('button', { className: button, disabled: status === 'checking' }, labels.connect)),
      !session?.ready && status !== 'checking' && legacy.test(savedCode || '') &&
        h('button', { type: 'button', className: button, onClick: () => connectVehicle(school, vehicle, savedCode, null) }, labels.reconnect),
      status !== 'idle' && h('p', { role: 'status', className: 'mt-2 text-xs' }, labels[status]));
  }
  window.SchoolTapGuardianReader = Object.freeze({ saved, Settings });
})();
