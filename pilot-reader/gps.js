(() => {
  'use strict';
  window.SchoolTapVehicleGps = function ({el,t,post,store,read}) {
    const start = el('[data-trip-start]'), end = el('[data-trip-end]'), retry = el('[data-trip-retry]');
    const status = el('[data-trip-status]'), last = el('[data-trip-last]'), direction = el('select');
    const options = {enableHighAccuracy:true, maximumAge:0, timeout:20000};
    const geo = window.navigator.geolocation;
    let credential = null, trip = null, watch = null, timer = null, generation = 0, closed = false;
    let offered = null, confirmation = null, checkSequence = 0, checkTimer = null;
    const startText = t('운행 시작 · GPS 켜기', 'Start trip with GPS');
    const tripId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    const directionName = value => value === 'PICKUP' ? t('등원','pickup') : t('하원','drop-off');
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
    function cancelCheck() {
      checkSequence++;
      if (checkTimer !== null) clearTimeout(checkTimer);
      checkTimer = null;
    }
    async function current(token) {
      const data = await post('vehicle-gps',{action:'current'},token);
      if (data?.status === 'ok' && (data.state === 'idle' || data.state === 'busy' ||
          (data.state === 'owned' && tripId.test(data.trip_id) && ['PICKUP','DROPOFF'].includes(data.direction)) ||
          (data.state === 'stale' && typeof data.ticket === 'string' && /^[0-9a-f]{64}$/.test(data.ticket)))) return data;
      throw new Error('Invalid vehicle trip state');
    }
    function scheduleCheck() {
      if (visible() && !trip && ['busy','stale'].includes(offered?.state))
        checkTimer = setTimeout(() => { checkTimer=null; void inspect(); },15000);
    }
    function showOffer(info, keepIdleNotice = false) {
      if (trip) return;
      cancelCheck();
      if (!confirmation || confirmation.ticket !== info?.ticket) confirmation=null;
      offered=info;
      setControls();
      if (info.state === 'owned') {
        notice(t('이 단말기에서 시작한 '+directionName(info.direction)+' 운행이 있어요. GPS를 이어가거나 여기서 운행을 종료할 수 있어요.',
          'This reader has an open '+directionName(info.direction)+' trip. Resume GPS or end the trip here.'));
      } else if (info.state === 'busy') {
        notice(t('다른 단말기가 이 차량에서 운행 중이에요. 기존 운행이 끝나면 시작할 수 있어요. 상태를 자동으로 확인합니다.',
          'Another reader is running this vehicle’s trip. You can start as soon as it ends. Checking automatically.'));
      } else if (info.state === 'stale') {
        notice(confirmation ? t('기존 운행을 종료하고 이 단말기에서 '+directionName(confirmation.direction)+' 운행을 새로 시작할까요?',
          'End the previous trip and start a new '+directionName(confirmation.direction)+' trip on this reader?')
          : t('다른 단말기의 위치 신호가 2분 이상 끊겼어요. 그 단말기의 운행이 끝났다면 여기서 새 운행을 시작할 수 있어요.',
          'The other reader has been silent for at least 2 minutes. If it is finished, you can start a new trip here.'),Boolean(confirmation));
      } else if (!keepIdleNotice) notice(idle);
      scheduleCheck();
    }
    async function inspect(keepIdleNotice = false) {
      if (!credential || trip || !visible()) return;
      cancelCheck();
      const seq = checkSequence, token = credential;
      try {
        const info = await current(token);
        if (seq === checkSequence && token === credential && !trip) showOffer(info,keepIdleNotice);
      } catch {
        if (seq === checkSequence && token === credential && !trip) {
          if (offered?.state === 'busy' || offered?.state === 'stale')
            notice(t('운행 상태를 다시 확인하고 있어요. 인터넷 연결을 확인해 주세요.','Checking trip status. Check the network connection.'),Boolean(confirmation));
          scheduleCheck();
        }
      }
    }
    function save(s) {
      if (s === trip) store('trip',JSON.stringify({id:s.id,direction:s.direction,ending:s.ending,attempted:s.attempted}));
    }
    function setControls() {
      start.hidden = Boolean(trip);
      const own = offered?.state === 'owned';
      start.textContent = own ? t('기존 운행 이어가기 · GPS 켜기','Resume trip with GPS') :
        confirmation ? t('확인 · 새 운행 시작','Confirm and start new trip') :
        offered?.state === 'stale' ? t('이전 운행 종료 후 시작','End previous trip and start') :
        offered?.state === 'busy' ? t('운행 상태 다시 확인','Check trip status') : startText;
      end.hidden = !trip && !own;
      end.disabled = Boolean(trip?.ending);
      direction.disabled = Boolean(trip || own || confirmation);
      if (trip || own) direction.value = trip ? trip.direction : offered.direction;
      retry.textContent = confirmation ? t('취소','Cancel') : t('GPS 다시 연결','Retry GPS');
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
          try {
            const request = s.ticket ? {action:'replace_stale',direction:s.direction,ticket:s.ticket} :
              {action:'start',direction:s.direction};
            requireOK(await call(request));
          } catch (error) {
            if (error.reason !== 'busy' || s.ending || s !== trip) throw error;
            const info = await current(s.token);
            // A new tab may have started before its read-only inspection completed.
            if (s !== trip || s.ending || info.state !== 'owned' || info.direction !== s.direction) {
              error.offer=info;
              throw error;
            }
            s.id=info.trip_id;
          }
          s.ticket=null;
          s.started = true;
          save(s);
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
          if (s !== trip) return;
          const message = [401,403].includes(err.status) ? t('차량 인증을 확인해 주세요. GPS 전송을 멈췄어요.', 'Check vehicle authorization. GPS sharing has stopped.')
            : err.reason === 'busy' || err.reason === 'changed' ? t('차량의 운행 상태가 바뀌었어요. 현재 운행을 확인하고 있어요.', 'The trip changed. Checking its current status.')
            : s.ending && err.reason === 'inactive' ? t('운행을 종료했어요.', 'Trip ended.')
            : t('운행이 유효하지 않아요. 운행 방향을 확인하고 다시 시작해 주세요.', 'Trip is inactive. Check the direction and start a new trip.');
          finish(s,message);
          if (err.offer) showOffer(err.offer);
          else if (err.reason === 'changed' || err.reason === 'busy' || err.reason === 'inactive') void inspect(true);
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
      cancelCheck();
      offered=confirmation=null;
      trip = {id:data.id,direction:data.direction,ticket:data.ticket,attempted:data.attempted===true,ending:data.ending===true,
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
      if (offered?.state === 'busy') { void inspect(); return; }
      if (offered?.state === 'stale' && !confirmation) {
        confirmation={ticket:offered.ticket,direction:direction.value};
        showOffer(offered);
        return;
      }
      if (!geo?.watchPosition) {
        notice(t('이 단말기에서 위치를 사용할 수 없어요. 위치를 지원하는 차량 앱이나 Chrome을 사용해 주세요.',
          'Location is unavailable. Open the reader in the vehicle app or Chrome.'));
        return;
      }
      const own = offered?.state === 'owned';
      restore({id:own ? offered.trip_id : crypto.randomUUID(),direction:own ? offered.direction : direction.value,
        attempted:own,ticket:confirmation?.ticket});
    };
    end.onclick = () => {
      if (trip && !trip.ending) endTrip(trip);
      else if (!trip && offered?.state === 'owned')
        restore({id:offered.trip_id,direction:offered.direction,attempted:true,ending:true});
    };
    retry.onclick = () => {
      if (confirmation) { confirmation=null; showOffer(offered); }
      else if (trip) { trip.retryAt = 0; activate(); }
    };
    function visibilityChanged() {
      cancelCheck();
      if (trip) activate(); else if (visible()) void inspect();
    }
    document.addEventListener('visibilitychange',visibilityChanged);
    window.addEventListener('pagehide',() => { closed = true; cancelCheck(); stopWatching(); });
    window.addEventListener('pageshow',() => { if (closed) { closed=false; visibilityChanged(); } });
    window.addEventListener('online',() => {
      if (trip && visible()) { trip.retryAt = 0; tick(trip); }
      else if (visible()) void inspect();
    });
    setControls();
    notice(idle);
    return {
      connect(token) {
        credential = token;
        let saved;
        try { saved = JSON.parse(read('trip') || 'null'); } catch { /* Invalid or expired local session. */ }
        if (saved && tripId.test(saved.id) &&
            ['PICKUP','DROPOFF'].includes(saved.direction)) restore(saved);
        else { notice(idle); void inspect(); }
      },
      disconnect() {
        cancelCheck();
        offered=confirmation=null;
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
