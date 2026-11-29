(() => {
  'use strict';
  const project = 'https://vhwdxgpnubmieytjuaaw.supabase.co';
  const route = project + '/functions/v1/guardian-reader-tap';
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
  async function post(connection, action, rideId) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      return await fetch(route, {
        method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + connection.code },
        body: JSON.stringify({ action, school_id: connection.school, vehicle_id: connection.vehicle, ride_id: rideId }),
      });
    } finally { clearTimeout(timeout); }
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
      return () => {
        window.removeEventListener(changed, onChange);
        session = null;
        status = 'idle';
      };
    }, [school, vehicle, url]);
    if (!officialReader(url)) return null;
    const labels = isEn
      ? { title: 'Guardian app notifications', setup: 'Vehicle code for this session', connect: 'Connect vehicle',
          disconnect: 'Disconnect', checking: 'Checking code…', ready: 'Vehicle connected.', pending: 'Vehicle connected · Firebase sending setup pending.', invalid: 'Check the vehicle code and route.',
          failed: 'The native push request failed.', accepted: 'Native push request accepted.' }
      : { title: '보호자 전용 앱 알림', setup: '이번 운행의 차량 인증코드', connect: '차량 연결',
          disconnect: '연결 해제', checking: '코드 확인 중…', ready: '차량이 연결되었습니다.', pending: '차량 연결됨 · Firebase 발송 설정 대기', invalid: '차량 코드와 노선을 확인해 주세요.',
          failed: '전용 앱 알림 요청에 실패했습니다.', accepted: '전용 앱 알림 요청을 접수했습니다.' };
    const connect = async (e) => {
      e.preventDefault();
      const code = codeInput.current.value.trim();
      codeInput.current.value = '';
      if (!/^stv1_[0-9a-f]{64}$/.test(code)) { publish('invalid'); return; }
      const candidate = { code, school, vehicle, ready: false };
      session = candidate;
      publish('checking');
      try {
        const response = await post(candidate, 'check');
        if (session !== candidate) return;
        if (!response.ok) throw Error();
        const result = await response.json();
        if (session !== candidate) return;
        candidate.ready = true;
        publish(result.sender_configured === false ? 'pending' : 'ready');
      } catch {
        if (session === candidate) { session = null; publish('invalid'); }
      }
    };
    const button = 'rounded-lg px-3 py-2 bg-amber-400 text-slate-950 text-xs font-bold';
    return h('details', { className: 'rounded-xl bg-slate-800 p-3 text-sm' },
      h('summary', { className: 'cursor-pointer font-medium' }, labels.title),
      session?.ready ? h('button', { type: 'button', className: button, onClick: () => { session = null; publish('idle'); } }, labels.disconnect)
      : h('form', { className: 'mt-2 flex flex-wrap items-end gap-2', onSubmit: connect },
        h('label', { className: 'text-xs' }, labels.setup,
          h('input', { ref: codeInput, type: 'password', autoComplete: 'off', required: true, maxLength: 69,
            spellCheck: false, className: 'block rounded-lg p-2 bg-slate-900 text-white' })),
        h('button', { className: button, disabled: status === 'checking' }, labels.connect)),
      status !== 'idle' && h('p', { role: 'status', className: 'mt-2 text-xs' }, labels[status]));
  }
  window.SchoolTapGuardianReader = Object.freeze({ saved, Settings });
})();
