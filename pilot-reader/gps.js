(() => {
  'use strict';
  window.SchoolTapVehicleGps = function ({el,t,post,store,read}) {
    const start = el('[data-trip-start]'), end = el('[data-trip-end]'), retry = el('[data-trip-retry]');
    const status = el('[data-trip-status]'), last = el('[data-trip-last]'), direction = el('select');
    const options = {enableHighAccuracy:true, maximumAge:0, timeout:20000};
    const geo = window.navigator.geolocation;
    let credential = null, trip = null, watch = null, timer = null, generation = 0, closed = false;
    start.textContent = t('운행 시작 · GPS 켜기', 'Start trip with GPS');
    end.textContent = t('운행 종료 · GPS 끄기', 'End trip and stop GPS');
    retry.textContent = t('GPS 다시 연결', 'Retry GPS');
    const idle = t('운행 중에는 이 화면을 열어 두세요. 차량 위치를 사용해 보호자에게 정류장 접근을 알립니다.',
      'Keep this screen open during a trip. Vehicle location is used for stop alerts.');
    const waiting = t('정확한 위치를 기다리고 있어요. 위치 권한을 허용해 주세요.',
      'Waiting for a precise location. Allow location access.');
    function visible() { return !closed && !document.hidden; }
    function notice(message, allowRetry = false) {
      if (status.textContent !== message) status.textContent = message;
      retry.hidden = !allowRetry;
    }
    function save(s) {
      if (s === trip) store('trip',JSON.stringify({id:s.id,direction:s.direction,ending:s.ending,attempted:s.attempted}));
    }
    function setControls() {
      start.hidden = Boolean(trip);
      end.hidden = !trip;
      end.disabled = Boolean(trip?.ending);
      direction.disabled = Boolean(trip);
      if (trip) direction.value = trip.direction;
    }
    function stopWatching() {
      generation++;
      if (watch !== null) geo.clearWatch(watch);
      if (timer !== null) clearInterval(timer);
      watch = timer = null;
      if (trip) { trip.pending = null; trip.polling = false; }
    }
    function finish(s,message) {
      if (s !== trip) return;
      stopWatching();
      trip = null;
      store('trip',null);
      last.hidden = true;
      setControls();
      notice(message);
    }
    function showLast(s) {
      if (!s.ackAt) return;
      const stamp = new Date(s.ackAt).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit'});
      const stale = Date.now()-s.ackAt > 90000;
      last.textContent = t('마지막 전송 위치 측정 시각 ', 'Last reported fix at ') + stamp + ' · ±' + Math.ceil(s.ackAccuracy) + ' m'
        + (stale ? t(' · 위치가 오래됐어요', ' · location is stale') : '');
      last.hidden = false;
    }
    function fresh(point) {
      const age = Date.now()-point.at;
      return Number.isFinite(age) && age >= -10000 && age <= 90000;
    }
    // Each trip has at most one outstanding request. Ending drops all unsent fixes first.
    async function transmit(s) {
      if (s.busy || Date.now()<s.retryAt || (!s.ending && (s !== trip || !visible()))) return;
      if (!s.ending && (!s.pending || !fresh(s.pending) || Date.now()<s.nextSend)) return;
      s.busy = true;
      const call = body => post('vehicle-gps',{...body,trip_id:s.id},s.token);
      const requireOK = result => {
        if (result?.status !== 'ok' || result.trip_id !== s.id) throw new Error('gps receipt');
      };
      try {
        if (s.ending) {
          if (s.attempted) requireOK(await call({action:'end'}));
          finish(s,t('운행을 종료했어요. 차량 위치 전송을 멈췄어요.', 'Trip ended. Vehicle location sharing has stopped.'));
          return;
        }
        if (!s.started) {
          s.attempted = true;
          save(s);
          const result = await call({action:'start',direction:s.direction});
          requireOK(result);
          s.started = true;
        }
        if (s !== trip || s.ending || !visible() || !s.pending || !fresh(s.pending)) return;
        const point = s.pending;
        if (s.ackAt && point.at-s.ackAt < 4000) { s.pending = null; return; }
        const result = await call({action:'sample',...point});
        if (result?.trip_id !== s.id || !['ok','ignored'].includes(result.status)) throw new Error('gps sample receipt');
        if (s.pending === point) s.pending = null;
        s.nextSend = Date.now()+5000;
        if (s === trip && !s.ending) {
          if (result.status === 'ok') {
            s.ackAt = point.at;
            s.ackAccuracy = point.accuracy;
            showLast(s);
            if (visible() && !s.denied) notice(t('운행 중 · GPS 위치 전송 중', 'Trip in progress · reporting GPS location'));
          } else if (visible() && !s.denied) notice(t('GPS 신호를 다시 확인하고 있어요.', 'Waiting for the next GPS fix.'));
        }
        s.failures = 0;
      } catch (err) {
        if (err.status === 409 || err.status === 401 || err.status === 403 || err.status === 400) {
          const message = [401,403].includes(err.status) ? t('차량 인증을 확인해 주세요. GPS 전송을 멈췄어요.', 'Check vehicle authorization. GPS sharing has stopped.')
            : err.reason === 'busy' ? t('이 차량에 진행 중인 운행이 있어요. 먼저 해당 단말기에서 종료해 주세요.', 'This vehicle already has an active trip. End it on that reader first.')
            : s.ending && err.reason === 'inactive' ? t('운행을 종료했어요.', 'Trip ended.')
            : t('운행이 유효하지 않아요. 운행 방향을 확인하고 다시 시작해 주세요.', 'Trip is inactive. Check the direction and start a new trip.');
          finish(s,message);
          return;
        }
        s.retryAt = Date.now()+Math.min(60000,5000*(2**Math.min(4,s.failures++)));
        if (s === trip) notice(s.ending
          ? t('GPS는 꺼졌어요. 인터넷 연결 후 운행 종료를 다시 전송합니다.', 'GPS is off. Retrying the end request when connected.')
          : t('위치를 보내지 못했어요. 인터넷 연결 후 자동으로 다시 시도해요.', 'Could not send location. Retrying when connected.'),true);
      } finally {
        s.busy = false;
        // An end requested during a sample/start must be sent after that request settles.
        if (s.endQueued && (s === trip || s.detached)) {
          s.endQueued = false;
          s.retryAt = 0;
          void transmit(s);
        }
      }
    }
    function tick(s) {
      if (s !== trip || !visible()) return;
      showLast(s);
      if (!s.ending && !s.denied && Date.now()>=s.nextPoll && !s.polling && typeof geo?.getCurrentPosition === 'function') {
        // Some browsers only invoke watchPosition after movement. Request a new real fix while parked.
        const gen = generation;
        s.polling = true;
        s.nextPoll = Date.now()+30000;
        geo.getCurrentPosition(position => {
          if (gen !== generation) return;
          s.polling = false;
          receive(s,gen,position);
        }, error => {
          if (gen !== generation) return;
          s.polling = false;
          locationError(s,gen,error);
        },options);
      }
      void transmit(s);
    }
    function receive(s,gen,position) {
      if (s !== trip || gen !== generation || s.ending || !visible() || s.denied) return;
      const c = position.coords;
      const point = {lat:c.latitude,lon:c.longitude,accuracy:c.accuracy,at:Math.trunc(position.timestamp)};
      if (!Number.isFinite(point.lat) || Math.abs(point.lat)>90 || !Number.isFinite(point.lon) || Math.abs(point.lon)>180 ||
          !Number.isFinite(point.accuracy) || point.accuracy<0 || point.accuracy>50 || !fresh(point)) {
        notice(t('GPS 정확도가 부족해요. 정확한 위치를 허용하고 신호가 잡히는 곳에서 확인하세요.',
          'Waiting for an accurate fix. Enable precise location and check the GPS signal.'),true);
        return;
      }
      if (point.at <= s.latestAt || (s.ackAt && point.at-s.ackAt < 4000)) return;
      s.latestAt = point.at;
      s.pending = point;
      s.nextPoll = Date.now()+30000;
      void transmit(s);
    }
    function locationError(s,gen,error) {
      if (s !== trip || gen !== generation || s.ending || !visible()) return;
      if (error.code === 1) {
        stopWatching();
        s.denied = true;
        notice(t('위치 권한이 꺼져 있어요. 앱 또는 브라우저 설정에서 정확한 위치를 허용하고 다시 연결해 주세요.',
          'Location access is off. Allow precise location in app or browser settings, then retry GPS.'),true);
      } else notice(t('현재 위치를 찾고 있어요. 단말기 위치와 GPS 신호를 확인하세요.',
        'GPS signal unavailable. Check device location and signal.'),true);
    }
    function activate() {
      stopWatching();
      const s = trip;
      if (!s || !visible()) return;
      timer = setInterval(()=>tick(s),5000);
      if (s.ending) { void transmit(s); return; }
      s.denied = false;
      notice(waiting);
      s.nextPoll = Date.now()+30000;
      const gen = generation;
      try {
        watch = geo.watchPosition(pos=>receive(s,gen,pos),err=>locationError(s,gen,err),options);
      } catch { locationError(s,gen,{code:1}); }
    }
    function restore(data) {
      trip = {id:data.id,direction:data.direction,attempted:data.attempted===true,ending:data.ending===true,
        token:credential,pending:null,busy:false,started:false,retryAt:0,nextSend:0,latestAt:0,failures:0,ackAt:0};
      save(trip);
      setControls();
      activate();
    }
    function endTrip(s) {
      stopWatching();
      s.ending = true;
      s.retryAt = 0;
      s.endQueued = s.busy;
      save(s);
      setControls();
      notice(t('GPS를 끄고 운행을 종료하고 있어요.', 'GPS is off. Ending trip.'));
      if (visible()) timer = setInterval(()=>tick(s),5000);
      void transmit(s);
    }
    start.onclick = () => {
      if (!credential || trip) return;
      if (!geo?.watchPosition) {
        notice(t('이 단말기에서 위치를 사용할 수 없어요. 위치를 지원하는 차량 앱이나 Chrome을 사용해 주세요.',
          'Location is unavailable. Open the reader in the vehicle app or Chrome.'));
        return;
      }
      restore({id:crypto.randomUUID(),direction:direction.value});
    };
    end.onclick = () => { if (trip && !trip.ending) endTrip(trip); };
    retry.onclick = () => { if (trip) { trip.retryAt = 0; activate(); } };
    document.addEventListener('visibilitychange',activate);
    window.addEventListener('pagehide',() => { closed = true; stopWatching(); });
    window.addEventListener('pageshow',() => { if (closed) { closed = false; activate(); } });
    window.addEventListener('online',() => { if (trip && visible()) { trip.retryAt = 0; tick(trip); } });
    setControls();
    notice(idle);
    return {
      connect(token) {
        credential = token;
        let saved;
        try { saved = JSON.parse(read('trip') || 'null'); } catch { /* Invalid or expired local session. */ }
        if (saved && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(saved.id) &&
            ['PICKUP','DROPOFF'].includes(saved.direction)) restore(saved);
        else notice(idle);
      },
      disconnect() {
        const s = trip;
        if (s) {
          if (!s.ending) endTrip(s);
          s.detached = true;
          stopWatching();
        }
        trip = credential = null;
        store('trip',null);
        last.hidden = true;
        setControls();
        notice(idle);
      },
    };
  };
})();
