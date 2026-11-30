(() => {
  'use strict';

  const STAMP_EVENT = 'schooltap:ride-stamp';
  const DUPLICATE_MS = 180000;
  const STAMPS_PER_SHEET = 20;
  const PAGE_SIZE = 200;
  const storagePrefix = (schoolId, studentId) =>
    'schooltap:local-ride-stamp:v1:' + encodeURIComponent(schoolId) + ':' + encodeURIComponent(studentId) + ':';

  // Start on a full local service day so the old balance is not reduced mid-day.
  const policyDay = '2026-12-01';
  function serviceDay(time) {
    const date = new Date(time);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }
  const validDirection = direction => direction === 'PICKUP' || direction === 'DROPOFF';

  // Separate keys keep different tabs from overwriting each other's taps.
  function recordLocal(schoolId, studentId, taggedAtMs, direction) {
    if (!schoolId || !studentId || !Number.isSafeInteger(taggedAtMs) || taggedAtMs <= 0) return false;
    try {
      localStorage.setItem(storagePrefix(schoolId, studentId) + taggedAtMs, JSON.stringify({ direction, day: serviceDay(taggedAtMs) }));
    } catch {
      return false;
    }
    window.dispatchEvent(new CustomEvent(STAMP_EVENT, { detail: { schoolId, studentId } }));
    return true;
  }

  function countTaps(times) {
    times.sort((a, b) => a.time - b.time);
    let last = -Infinity;
    let previousTotal = 0;
    const journeys = new Set();
    for (const { time, day, direction } of times) {
      if (time - last < DUPLICATE_MS) continue;
      last = time;
      if ((day || serviceDay(time)) < policyDay) previousTotal++;
      else if (day && validDirection(direction)) journeys.add(day + ':' + direction);
    }
    return previousTotal + journeys.size;
  }

  function localCount(prefix) {
    const times = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const time = Number(key.slice(prefix.length));
      if (Number.isSafeInteger(time) && time > 0) {
        let entry;
        try { entry = JSON.parse(localStorage.getItem(key)); } catch {}
        times.push({ time, direction: entry?.direction, day: entry?.day });
      }
    }
    return countTaps(times);
  }

  async function cloudCount(client, schoolId, studentId, inviteCode, isCurrent) {
    if (!client || !inviteCode) throw new Error('School connection or invitation unavailable');
    const times = [];
    const cursors = new Set();
    let after;
    while (isCurrent()) {
      let query = client.from('schooltap_ride_logs')
        .select('id,tagged_at_ms,stamp_direction,stamp_day,schooltap_students!inner()')
        .eq('school_id', schoolId).eq('student_id', studentId)
        .eq('schooltap_students.school_id', schoolId).eq('schooltap_students.invite_code', inviteCode)
        .in('event_type', ['BOARD', 'ALIGHT']).like('id', 'nfc-%')
        .order('id', { ascending: true }).limit(PAGE_SIZE);
      if (after) query = query.gt('id', after);
      const { data, error } = await query;
      if (!isCurrent()) return;
      if (error || !Array.isArray(data) || data.length > PAGE_SIZE) throw new Error('Stamp history unavailable');
      for (const row of data) {
        const time = Number(row.tagged_at_ms);
        if (Number.isSafeInteger(time) && time > 0 && row.id === 'nfc-' + studentId + '-' + time) times.push({ time, day: row.stamp_day, direction: row.stamp_direction });
      }
      if (data.length < PAGE_SIZE) return countTaps(times);
      after = data[data.length - 1].id;
      if (typeof after !== 'string' || !after || cursors.has(after)) throw new Error('Stamp history did not advance');
      cursors.add(after);
    }
  }

  function Card({ studentId, schoolId, studentName, inviteCode, isEn, cloudConfigured, getClient, projectUrl }) {
    const { createElement: h, useEffect, useRef, useState } = window.React;
    const [result, setResult] = useState(null);
    const [attempt, setAttempt] = useState(0);
    const clientGetter = useRef(getClient);
    clientGetter.current = getClient;
    const invitation = typeof inviteCode === 'string' ? inviteCode.trim() : '';
    const scope = JSON.stringify([cloudConfigured ? projectUrl : null, !!cloudConfigured, schoolId, studentId, invitation]);
    const renderedClient = cloudConfigured ? getClient() : null;
    useEffect(() => {
      if (!schoolId || !studentId) return;
      const prefix = storagePrefix(schoolId, studentId);
      let serial = 0;
      let active = true;
      async function refresh() {
        const request = ++serial;
        try {
          const total = cloudConfigured
            ? await cloudCount(clientGetter.current(), schoolId, studentId, invitation, () => active && request === serial)
            : localCount(prefix);
          if (active && request === serial) setResult({ scope, total });
        } catch {
          if (active && request === serial) setResult({ scope, error: true });
        }
      }
      const onStamp = ({ detail }) => {
        if (detail == null || (detail.schoolId === schoolId && detail.studentId === studentId)) refresh();
      };
      const onStorage = (event) => {
        if (event.key === null || event.key?.startsWith(prefix)) refresh();
      };
      const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
      window.addEventListener(STAMP_EVENT, onStamp);
      window.addEventListener('focus', refresh);
      window.addEventListener('online', refresh);
      document.addEventListener('visibilitychange', onVisible);
      if (!cloudConfigured) window.addEventListener('storage', onStorage);
      refresh();
      return () => {
        active = false;
        window.removeEventListener(STAMP_EVENT, onStamp);
        window.removeEventListener('focus', refresh);
        window.removeEventListener('online', refresh);
        document.removeEventListener('visibilitychange', onVisible);
        if (!cloudConfigured) window.removeEventListener('storage', onStorage);
      };
    }, [scope, renderedClient, cloudConfigured, schoolId, studentId, invitation, attempt]);

    if (!schoolId || !studentId) return null;
    const current = result?.scope === scope ? result : null;
    const title = isEn ? studentName + '’s ride stamps' : studentName + '의 승하차 스탬프';
    const total = current?.total;
    // Keep a completed sheet visible until the first stamp on the next sheet.
    const sheet = total > 0 ? Math.ceil(total / STAMPS_PER_SHEET) : 1;
    const filled = total > 0 ? (total - 1) % STAMPS_PER_SHEET + 1 : 0;
    return h('section', {
      className: 'rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3',
      'aria-label': title
    },
    h('div', { className: 'flex items-center justify-between gap-3' },
      h('h3', { className: 'text-sm font-extrabold text-amber-950' }, title),
      h('span', { className: 'text-base font-black text-amber-900', 'aria-live': 'polite' },
        current?.error ? h('button', {
          type: 'button', className: 'rounded-lg bg-white px-2.5 py-1 text-xs font-bold underline',
          onClick: () => { setResult(null); setAttempt(n => n + 1); }
        }, isEn ? 'Try again' : '다시 확인')
        : current ? (isEn ? total + ' total' : '누적 ' + total + '개') : '…')),
    total != null && h('div', { className: 'mt-3 mb-2' },
      h('p', { className: 'mb-1.5 text-xs font-bold text-amber-900' },
        isEn ? 'Sheet ' + sheet + ' · ' + filled + ' / ' + STAMPS_PER_SHEET
          : sheet + '번째 도장판 · ' + filled + ' / ' + STAMPS_PER_SHEET),
      h('div', { className: 'grid grid-cols-10 gap-1.5 max-w-xs', 'aria-hidden': true },
        Array.from({ length: STAMPS_PER_SHEET }, (_, i) => h('span', {
          key: i,
          className: 'flex aspect-square items-center justify-center rounded-full border text-sm font-black ' +
            (i < filled ? 'border-amber-500 bg-amber-300 text-amber-950' : 'border-dashed border-amber-300 bg-white')
        }, i < filled ? '★' : '')))),
    h('p', { className: 'mt-1 text-xs text-amber-900' },
      current?.error ? (isEn ? 'Couldn’t load stamps.' : '스탬프를 불러오지 못했어요.')
      : !current ? (isEn ? 'Loading stamps…' : '스탬프를 불러오는 중이에요.')
      : (isEn ? 'From Dec 1: one stamp per pickup run and one per drop-off run each local day.' : '12월 1일부터 차량 현지 자정 기준 등교·하교 운행별 1개씩, 하루 최대 2개예요.')));
  }

  window.SchoolTapStamps = Object.freeze({ Card, recordLocal, serviceDay });
})();
