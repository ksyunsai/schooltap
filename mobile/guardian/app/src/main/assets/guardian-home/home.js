(() => {
  'use strict';
  const main = document.getElementById('home');
  let model = { language: 'ko', children: [], alerts: [], phase: 'loading' };
  let child = null;
  let tab = 'bubbles';
  let expanded = false;
  let draft = '';
  let detail = null;
  const t = (ko, en) => model.language === 'en' ? en : ko;
  const node = (tag, cls, text) => {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const byId = (element, id) => { element.id = id; return element; };
  const button = (cls, label, onClick) => {
    const control = node('button', cls, label);
    control.type = 'button';
    control.addEventListener('click', onClick);
    return control;
  };
  function actionURL(action, fields = {}) {
    const suffix = new URLSearchParams(fields).toString();
    return 'schooltap-home://' + action + (suffix ? '?' + suffix : '');
  }
  function nativeButton(action, label, cls = 'button soft', fields = {}) {
    const link = node('a', cls, label);
    link.href = actionURL(action, fields);
    link.dataset.action = action;
    if (fields.index !== undefined) link.dataset.index = String(fields.index);
    return link;
  }
  function when(stamp) {
    if (!Number.isFinite(stamp) || stamp <= 0) return '';
    return new Date(stamp).toLocaleString(t('ko-KR', 'en-US'),
      {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
  }
  const vehicle = item => item.vehicle_name || item.vehicle_id || '';
  const eventName = ride => ride.event_type === 'BOARD' ? t('승차 완료','Boarded') : t('하차 완료','Exited');
  const eventIcon = ride => ride.event_type === 'BOARD' ? '🚌' : '🏫';
  const rides = () => (Array.isArray(child.rides) ? child.rides : []).filter(
    r => r && ['BOARD','ALIGHT'].includes(r.event_type) && Number.isFinite(r.tagged_at_ms) && r.tagged_at_ms > 0);

  function navigate(which, moveFocus) {
    if (which !== "bus") {closeEditor();discardMap();}
    tab = which;
    draw();
    updatePolling();
    if (moveFocus) {
      const control = document.querySelector('[data-tab="' + which + '"]');
      if (control) control.focus({preventScroll:true});
    }
  }
  function profile() {
    const card = node('section','panel profile');
    const top = node('div','profile-top');
    const avatar = node('span','avatar','💛');
    avatar.setAttribute('aria-hidden','true');
    const heading = node('div','profile-title');
    heading.append(node('span','connection',t('✓ 학원 연결됨','✓ Academy linked')),
      byId(node('h2','',t(child.name + ' 어린이의 안심톡', child.name + '’s SchoolTap')),'profile-name'));
    top.append(avatar,heading);
    const nav = node('div','profile-nav');
    const chips = byId(node('div','chips'),'children');
    for (const [index, item] of model.children.entries()) {
      const link = nativeButton('child', item.name, 'chip', {index});
      if (item.id === child.id) link.setAttribute('aria-current','true');
      chips.append(link);
    }
    chips.append(nativeButton('add-child',t('+ 형제·자매 추가','+ Add sibling'),'chip add-child'));
    const tabs = node('nav','tabs');
    tabs.setAttribute('aria-label',t('자녀 메뉴','Child views'));
    for (const [key, label] of [
      ['bubbles',t('🚌 버블톡','🚌 Bubbles')],['bus',t('🗺️ 버스위치','🗺️ Bus map')],['tasks',t('✅ 알림장','✅ Tasks')]
    ]) {
      const control = button('tab', label, () => navigate(key,true));
      control.dataset.tab = key;
      control.setAttribute('aria-pressed',String(tab === key));
      tabs.append(control);
    }
    nav.append(chips,tabs);
    card.append(top,nav);
    return card;
  }
  function stampCard() {
    const total = Number.isSafeInteger(child.stamps) ? Math.max(0,child.stamps) : 0;
    const sheet = Math.max(1,Math.ceil(total/20));
    const filled = total === 0 ? 0 : (total-1)%20+1;
    const card = node('section','panel stamps');
    const title = node('div','card-title');
    title.append(node('h2','',t(child.name+'의 승하차 스탬프',child.name+'’s ride stamps')),
      byId(node('strong','',t('누적 '+total+'개',total+' total')),'stamp-count'));
    const info = node('p','sheet-info', t(sheet+'번째 도장판 · '+filled+' / 20','Sheet '+sheet+' · '+filled+' / 20'));
    const grid = node('div','stamp-grid');
    grid.setAttribute('aria-hidden','true');
    for (let i=0;i<20;i++) grid.append(node('span','stamp'+(i<filled?' filled':''),i<filled?'★':''));
    card.append(title,info,grid);
    return card;
  }
  function statusCard() {
    const onboard = child.status === 'ON_BOARD';
    const alighted = child.status === 'ALIGHTED';
    const list = rides();
    const card = node('section','panel hero'+(onboard?' riding':''));
    const meta = node('div','hero-meta');
    if (child.stop) meta.append(node('span','','🚏 '+ child.stop));
    if (vehicle(child)) meta.append(node('span','',vehicle(child)));
    let label;
    if (onboard) label = t('🚌 '+child.name+' 어린이 현재 탑승 중!', '🚌 '+child.name+' is on the bus!');
    else if (alighted) label = t('🏫 '+child.name+' 어린이 하차 완료', '🏫 '+child.name+' left the bus');
    else label = t('🏠 첫 승차를 기다리고 있어요','🏠 Waiting for the first tap');
    const foot = node('div','hero-foot');
    if (list.length) foot.append(node('span','',eventName(list[0])+' · '+when(list[0].tagged_at_ms)));
    else foot.append(node('span','',t('키링을 찍으면 기록이 표시돼요.','Trips appear after a keyring tap.')));
    foot.append(button('button white',t('차량 · 정류장 보기','Bus & stop'),()=>navigate('bus',true)));
    card.append(meta,byId(node('h2','',label),'ride-status'),foot);
    return card;
  }
  function rows(entries) {
    const group = node('dl','data-rows');
    for (const [label,value] of entries) {
      if (!value) continue;
      const row = node('div');
      row.append(node('dt','',label),node('dd','',value));
      group.append(row);
    }
    return group;
  }
  function closeDetail() {
    if (!detail) return false;
    const previous = detail;
    detail = null;
    previous.close();
    previous.remove();
    return true;
  }
  function openRide(ride) {
    closeDetail();
    detail = node('dialog','detail');
    const title = byId(node('h2','',eventIcon(ride)+' '+eventName(ride)),'detail-title');
    detail.setAttribute('aria-labelledby','detail-title');
    detail.append(title,rows([[t('어린이','Child'),child.name],[t('태그 시각','Tap time'),when(ride.tagged_at_ms)],
      [t('차량','Bus'),vehicle(ride)],[t('정류장','Stop'),ride.stop]]),
      button('button dark',t('닫기','Close'),closeDetail));
    detail.addEventListener('cancel',event=>{event.preventDefault();closeDetail();});
    document.body.append(detail);
    detail.showModal();
  }
  function rideFeed() {
    const list = rides();
    const card = byId(node('section','panel feed'),'ride-feed');
    const head = node('div','block-head');
    const count = expanded ? list.length : Math.min(10,list.length);
    head.append(node('h2','',t('💬 '+child.name+' 어린이 최근 알림','💬 '+child.name+'’s recent rides')));
    if (list.length>10) head.append(button('button pale',expanded?t('접기','Show less'):t('전체 보기','Show all'),()=>{
      expanded=!expanded;draw();
    }));
    card.append(head);
    if (!count) card.append(node('p','empty',t('아직 찍힌 승하차 기록이 없어요.','No boarding or exit taps yet.')));
    for (const [index,ride] of list.slice(0,count).entries()) {
      const row = button('bubble','',()=>openRide(ride));
      row.dataset.rideIndex = String(index);
      const icon = node('span','icon',eventIcon(ride)); icon.setAttribute('aria-hidden','true');
      const body = node('div','bubble-body'), hdr = node('div','bubble-head');
      hdr.append(node('span','',eventName(ride)),node('span','',when(ride.tagged_at_ms)));
      body.append(hdr,node('div','bubble-desc',[vehicle(ride),ride.stop].filter(Boolean).join(' · ') ||
        t('키링 태그 기록','Keyring tap')));
      row.append(icon,body);card.append(row);
    }
    return card;
  }
  let liveMap = null, editor = null, activeTimer = 0, lastMapRequest = 0;
  const valid = p => window.SchoolTapMap.valid(p);
  const coords = p => p.lat.toFixed(5)+', '+p.lon.toFixed(5);
  const license = () => {location.href=actionURL('map-license');};
  function snapshot() {
    const gps=child?.gps||{};
    const fresh=valid(gps.bus) && Number.isFinite(gps.bus.at) && Date.now()-gps.bus.at<=90000 &&
      gps.bus.at<=Date.now()+30000 && model.phase==='ready' && gps.active===true;
    const liveState=['TRACKING','APPROACHING','AT_STOP'].includes(gps.state);
    const state=(liveState&&!fresh)?'STALE':gps.state;
    return {gps,state,bus:fresh?gps.bus:null,stop:valid(gps.stop)?gps.stop:null};
  }
  function stopPolling() {clearInterval(activeTimer);activeTimer=0;}
  function updatePolling() {
    if(tab!=='bus'||!child||document.hidden){stopPolling();return;}
    if(activeTimer)return;
    const poll=()=>{
      if(tab!=='bus'||!child||document.hidden){stopPolling();return;}
      // Age displayed fixes locally even when a network request is in progress.
      draw();
      if(Date.now()-lastMapRequest>=10000){
        lastMapRequest=Date.now();
        location.href=actionURL('refresh');
      }
    };
    activeTimer=setInterval(poll,15000);
    if(Date.now()-lastMapRequest>=10000){lastMapRequest=Date.now(); location.href=actionURL('refresh');}
  }
  document.addEventListener('visibilitychange',updatePolling);
  function discardMap() {if(liveMap)liveMap.dispose();liveMap=null;}
  function closeEditor() {
    if(!editor)return false;
    if(editor.map)editor.map.dispose();
    editor.dialog.close();editor.dialog.remove();editor=null;return true;
  }
  function editStop() {
    closeEditor();
    const {stop,bus}=snapshot();
    const dialog=node('dialog','detail stop-editor');
    dialog.setAttribute('aria-labelledby','edit-stop-title');
    const heading=byId(node('h2','',t('우리 아이 정류장 설정','Choose a stop for this child')),'edit-stop-title');
    const field=(title,value)=>{
      const label=node('label','',title),input=node('input');
      input.value=value;label.append(input);dialog.append(label);return input;
    };
    dialog.append(heading,node('p','subtle',t('이 휴대폰에서 받을 도착 알림과 통과 기록에 사용해요.',
      'This phone will use this stop for arrival alerts and pass status.')));
    const label=field(t('정류장 이름','Stop name'),stop?.label||'');label.maxLength=60;
    const lat=field(t('위도','Latitude'),stop?String(stop.lat):'');
    const lon=field(t('경도','Longitude'),stop?String(stop.lon):'');
    lat.inputMode=lon.inputMode='decimal';
    const note=node('p','subtle');note.setAttribute('role','status');
    const buttons=node('div','stop-actions'), mapHost=node('div');
    const pick=(point,center)=>{
      if(!editor||!valid(point))return;
      lat.value=point.lat.toFixed(6);lon.value=point.lon.toFixed(6);
      if(editor.map){editor.map.update(point,bus);if(center)editor.map.setCenter(point,16);}
      note.textContent=t('위치를 선택했어요. 저장을 누르세요.','Location selected. Tap Save to use it.');
    };
    const parse=()=>{if(!lat.value.trim()||!lon.value.trim())return null;
      const p={lat:Number(lat.value),lon:Number(lon.value)};return valid(p)?p:null;};
    const choose=button('button soft',t('지도에서 찍기','Pick on street map'),()=>{
      if(editor.map)return;
      editor.map=window.SchoolTapMap.streetMap({t,stop:parse(),bus,onPick:p=>pick(p,false),openLicense:license});
      mapHost.append(editor.map.root);choose.disabled=true;
    });
    const locate=button('button soft',t('현재 위치 사용','Use my current location'),()=>{
      note.textContent=t('현재 위치를 확인하고 있어요…','Getting your location…');
      location.href=actionURL('locate-stop',{child:child.id});
    });
    buttons.append(locate,choose);
    const explain=node('p','subtle',t('지도를 열면 OpenStreetMap에 표시할 지역이 전달돼요. 지도를 열지 않고 좌표를 입력해도 돼요.',
      'Opening the street map shares the viewed area with OpenStreetMap. You can also enter coordinates directly.'));
    const footer=node('div','stop-actions');
    const save=button('button dark',t('정류장 저장','Save stop'),()=>{
      const p=parse();
      if(!p){note.textContent=t('위도와 경도를 확인해 주세요.','Check the latitude and longitude.');return;}
      submit('stop-save',{lat:p.lat,lon:p.lon,label:label.value.trim()});
    });
    const clear=button('button soft',t('학원 기본 정류장 사용','Use academy stop'),()=>submit('stop-clear',{}));
    const cancel=button('button soft',t('닫기','Close'),closeEditor);
    function submit(cmd,fields) {
      if(editor.pending)return;
      editor.pending=true;save.disabled=clear.disabled=true;note.textContent=t('저장 중…','Saving…');
      location.href=actionURL(cmd,{child:child.id,...fields});
    }
    footer.append(save);if(stop?.source==='guardian')footer.append(clear);footer.append(cancel);
    dialog.append(buttons,explain,mapHost,note,footer);
    editor={dialog,id:child.id,map:null,note,pick,save,clear,pending:false};
    dialog.addEventListener('cancel',event=>{event.preventDefault();closeEditor();});
    document.body.append(dialog);dialog.showModal();
  }
  function stopResult(id,saved) {
    if(!editor||id!==editor.id)return;
    if(saved){closeEditor();return;}
    editor.pending=false;editor.clear.disabled=editor.save.disabled=false;
    editor.note.textContent=t('저장하지 못했어요. 연결을 확인하고 다시 시도해 주세요.','Could not save. Check your connection and try again.');
  }
  function locationResult(id,lat,lon) {
    if(!editor||id!==editor.id)return;
    if(valid({lat,lon})){editor.pick({lat,lon},true);return;}
    editor.note.textContent=t('정확한 현재 위치를 찾지 못했어요. 지도에서 찍거나 좌표를 입력해 주세요.',
      'A precise location was unavailable. Pick on the map or enter coordinates.');
  }
  function busCard() {
    const card=node('section','panel bus-card'), {gps,state,bus,stop}=snapshot();
    const status={
      OFF:t('운행 대기','No active trip'),WAITING:t('차량 GPS 신호 대기','Waiting for vehicle GPS'),
      STALE:t('최신 차량 위치 대기','Waiting for a fresh bus location'),
      TRACKING:t('차량 운행 중','Bus en route'),APPROACHING:t('정류장 도착 약 10분 전','About 10 minutes to your stop'),
      AT_STOP:t('차량이 정류장 근처에 있어요','Bus near your stop'),
      PASSED:t('차량이 정류장을 지났어요','Bus passed your stop'),NO_STOP:t('정류장을 설정해 주세요','Choose a stop')
    };
    card.append(node('h2','',t('🗺️ 차량 · 정류장','🗺️ Bus & stop')),
      node('p','gps-state',status[state]||t('차량 GPS 정보 대기','Waiting for vehicle GPS data')));
    if(state==='APPROACHING')card.append(node('p','subtle',t('거리 기준 예상 시간으로, 도로 상황에 따라 달라질 수 있어요.',
      'This distance-based estimate can change with traffic.')));
    const dist=gps.distance_m;
    card.append(rows([
      [t('배정 차량','Assigned bus'),vehicle(child)||t('미등록','Unassigned')],
      [t('운행 방향','Trip direction'),gps.direction==='PICKUP'?t('등원','Pickup'):gps.direction==='DROPOFF'?t('하원','Drop-off'):''],
      [t('우리 아이 정류장','Child’s stop'),stop?(stop.label||t('지정 위치','Selected location'))+
        (stop.source==='guardian'?t(' · 개인 설정',' · Personal'):t(' · 학원 설정',' · Academy')):(child.stop||'')],
      [t('정류장 좌표','Stop coordinates'),stop?coords(stop):''],
      [t('차량 좌표','Bus coordinates'),bus?coords(bus):''],
      [t('최근 GPS 수신','Last GPS fix'),when(gps.updated_at||bus?.at)],
      [t('운행 종료','Trip ended'),when(gps.ended_at)],
      [t('직선거리','Straight-line distance'),bus&&Number.isFinite(dist)?(dist>=1000?(dist/1000).toFixed(1)+' km':Math.round(dist)+' m'):''],
      [t('정류장 접근 시각','Seen near stop'),when(gps.at_stop_at)],
      [t('정류장 통과 시각','Passed stop'),when(gps.passed_at)]
    ]));
    const actions=node('div','stop-actions');
    actions.append(byId(button('button dark',t('정류장 설정','Set stop'),editStop),'edit-stop'));
    if(bus||stop){
      if(!liveMap){
        actions.append(button('button soft',t('도로 지도 열기','Open street map'),()=>{
          liveMap=window.SchoolTapMap.streetMap({t,stop,bus,openLicense:license});draw();
        }));
        card.append(node('p','subtle',t('도로 지도를 열면 OpenStreetMap에 표시할 지역이 전달돼요.',
          'Opening the street map shares the viewed area with OpenStreetMap.')));
      } else {
        liveMap.update(stop,bus);card.append(liveMap.root);
        actions.append(button('button soft',t('지도 닫기','Close map'),()=>{discardMap();draw();}));
      }
    } else discardMap();
    card.append(actions);
    return card;
  }
  function tasksCard() {
    const tasks = Array.isArray(model.tasks)?model.tasks:[];
    const card = node('section','panel tasks');
    card.append(node('h2','',t('✅ '+child.name+'의 등교 준비물 · 숙제', '✅ '+child.name+'’s supplies & homework')),
      node('p','subtle',t('이 휴대폰에 아이별로 저장돼요.','Saved separately for each child on this phone.')));
    for(const item of tasks) {
      const row = node('div','task-row'), label = node('label'), check = node('input');
      check.type='checkbox';check.checked=item.done===true;
      check.addEventListener('change',()=>{location.href=actionURL('task-set',{child:child.id,id:item.id,done:check.checked?'1':'0'});});
      label.append(check,node('span','',item.text));
      const remove=nativeButton('task-remove',t('삭제','Remove'),'button soft',{child:child.id,id:item.id});
      remove.setAttribute('aria-label',t(item.text+' 삭제','Remove '+item.text));
      row.append(label,remove);card.append(row);
    }
    const entry = node('div','task-entry');
    const title=node('label','',t('준비물 또는 숙제','Supply or task'));title.htmlFor='task-text';
    const input=byId(node('textarea'),'task-text'); input.rows=2; input.value=draft;
    input.placeholder=t('한 줄에 한 가지씩 적어 주세요.','Enter one item per line.');
    input.addEventListener('input',()=>{draft=input.value;});
    const invalid=node('p','validation');invalid.setAttribute('role','status');
    const add=button('button task-add',t('+ 체크리스트 추가','+ Add to checklist'),()=>{
      const lines=input.value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
      if (!lines.length){input.focus();return;}
      if (lines.some(x=>Array.from(x).length>120)||tasks.length+lines.length>60) {
        invalid.textContent=t('항목당 120자까지, 한 아이당 60개까지 적을 수 있어요.','Use up to 120 characters per item and 60 items per child.');
        return;
      }
      draft=''; input.value='';
      location.href=actionURL('task-add',{child:child.id,text:lines.join('\n')});
    });
    entry.append(title,input,invalid,add);card.append(entry);
    return card;
  }
  function deviceAlerts() {
    const alerts = Array.isArray(model.alerts)?model.alerts:[];
    if (!alerts.length) return null;
    const card=node('section','panel feed');
    card.append(node('h2','subhead',t('🔔 이 휴대폰에 받은 알림','🔔 Alerts received on this phone')));
    alerts.forEach((item,index)=>{
      const link=nativeButton('alert','','bubble',{index});
      const body=node('span','bubble-body');
      body.append(node('span','bubble-head',when(item.received)),node('span','bubble-desc',item.title));
      link.append(body);card.append(link);
    });
    return card;
  }
  function draw() {
    const ready = model.phase==='ready'||model.phase==='offline';
    main.dataset.phase=model.phase;
    main.setAttribute('aria-busy',String(model.phase==='loading'));
    const content = document.createDocumentFragment();
    if(model.phase==='offline') content.append(node('p','offline',t('저장된 화면을 표시하고 있어요.','Showing the last saved update.')));
    if(child && ready) {
      content.append(profile(),stampCard());
      if(tab==='bus') content.append(busCard());
      else if(tab==='tasks') content.append(tasksCard());
      else {
        content.append(statusCard(),rideFeed());
        const received=deviceAlerts();if(received)content.append(received);
      }
    } else {
      const card=node('section','panel');
      const message = model.phase==='error'?t('아이 정보를 불러오지 못했어요.','Couldn’t load the child profile.'):
        ready?t('연결된 아이가 없어요.','No linked children.'):t('아이 정보를 불러오는 중이에요…','Loading child profile…');
      card.append(node('h2','subhead',message));
      if(ready)card.append(nativeButton('add-child',t('초대코드로 아이 연결','Link a child'),'button pale'));
      content.append(card);
      const received=deviceAlerts();if(received)content.append(received);
    }
    const tools=node('div','updates');
    if(model.lastUpdated>0) tools.append(node('span','',t('최근 확인 ','Last updated ')+when(model.lastUpdated)));
    tools.append(nativeButton('refresh',t('새로고침','Refresh'),'button soft'));
    content.append(tools);
    main.replaceChildren(content);
  }
  let seenNavigation=0;
  function render(next) {
    const prev = child && child.id;
    model = next && typeof next==='object'?next:{};
    if(!Array.isArray(model.children)) model.children=[];
    if(!['ready','loading','offline','error'].includes(model.phase)) model.phase='error';
    child=model.children.find(c=>c.id===model.selectedChildId)||model.children[0]||null;
    if(!child || prev!==child.id) {closeEditor();discardMap();closeDetail();tab='bubbles';expanded=false;draft='';}
    if(child && model.busNavigation>seenNavigation){seenNavigation=model.busNavigation;tab='bus';}
    document.documentElement.lang=model.language==='en'?'en':'ko';
    document.getElementById('brand-name').textContent=t('학부모 안심톡','Parent App');
    document.getElementById('school').textContent=child?child.school_name:'';
    document.getElementById('settings').textContent=t('설정','Settings');
    document.title='SchoolTap™ '+t('학부모 안심톡','Parent App');
    draw();updatePolling();
  }
  window.SchoolTapHome=Object.freeze({render,stopResult,locationResult,back(){
    if(closeEditor())return true;
    if(closeDetail())return true;
    if(tab!=='bubbles'){navigate('bubbles');return true;}
    return false;
  }});
})();
