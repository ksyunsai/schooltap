(() => {
  'use strict';
  const TILE = 256, MAX_LAT = 85.05112878;
  const clamp = (n, low, high) => Math.min(high, Math.max(low,n));
  const wrap = x => ((x % 1) + 1) % 1;
  const valid = p => p && Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 &&
    Number.isFinite(p.lon) && Math.abs(p.lon) <= 180;
  function project(p) {
    const lat = clamp(p.lat,-MAX_LAT,MAX_LAT) * Math.PI / 180;
    return {x:(p.lon+180)/360, y:(1-Math.asinh(Math.tan(lat))/Math.PI)/2};
  }
  function unproject(x,y) {
    return {lon:wrap(x)*360-180, lat:180/Math.PI*Math.atan(Math.sinh(Math.PI*(1-2*clamp(y,0,1))))};
  }
  function streetMap({t, stop, bus, onPick, openLicense}) {
    const root = document.createElement('div');
    root.className = 'street-map';
    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', t('지도. 방향키로 이동하고 Enter로 위치를 선택하세요.',
      'Map. Use arrow keys to pan and Enter to select the center.'));
    const tools = document.createElement('div');
    tools.className = 'map-tools';
    const control = (text,clicked,label) => {
      const b = document.createElement('button'); b.type='button'; b.textContent=text;
      b.setAttribute('aria-label', label || text); b.addEventListener('click',clicked); tools.append(b);
    };
    let z=valid(stop)||valid(bus)?15:2, center=project(valid(stop)?stop:valid(bus)?bus:{lat:0,lon:0});
    let width=0,height=0, disposed=false, frame=0, drag=null, resize;
    const tiles=new Map();
    function redraw() {
      if (!frame && !disposed) frame=requestAnimationFrame(()=>{frame=0;paint();});
    }
    function setCenter(p, zoom) {
      if (!valid(p)) return;
      center=project(p);
      if(zoom!==undefined) z=zoom;
      redraw();
    }
    function paint() {
      if (!canvas.isConnected || disposed) return;
      width=canvas.clientWidth; height=canvas.clientHeight;
      if(!width || !height) return;
      const ratio=Math.min(window.devicePixelRatio||1,2);
      if(canvas.width!==Math.round(width*ratio)||canvas.height!==Math.round(height*ratio)){
        canvas.width=Math.round(width*ratio);canvas.height=Math.round(height*ratio);
      }
      const ctx=canvas.getContext('2d'); ctx.setTransform(ratio,0,0,ratio,0,0);
      ctx.fillStyle='#e1e8e6';ctx.fillRect(0,0,width,height);
      const count=2**z, scale=TILE*count, left=center.x*scale-width/2, top=center.y*scale-height/2;
      const current=new Set();
      let missing=false;
      for(let ty=Math.max(0,Math.floor(top/TILE));ty<=Math.min(count-1,Math.floor((top+height-1)/TILE));ty++){
        for(let tx=Math.floor(left/TILE);tx<=Math.floor((left+width-1)/TILE);tx++){
          const x=((tx%count)+count)%count, key=z+'/'+x+'/'+ty;
          current.add(key);
          let img=tiles.get(key);
          if(!img){
            img=new Image(); tiles.set(key,img); img.onload=redraw;img.onerror=redraw;
            img.src='https://tile.openstreetmap.org/'+key+'.png';
          }
          if(img.complete && img.naturalWidth) ctx.drawImage(img,tx*TILE-left,ty*TILE-top,TILE,TILE);
          else if(img.complete) missing=true;
        }
      }
      for(const key of tiles.keys()) if(!current.has(key)) tiles.delete(key);
      function marker(p,color,letter) {
        if(!valid(p))return;
        const v=project(p),dx=wrap(v.x-center.x+0.5)-0.5;
        const x=width/2+dx*scale,y=height/2+(v.y-center.y)*scale;
        ctx.beginPath();ctx.arc(x,y,13,0,2*Math.PI);ctx.fillStyle=color;ctx.fill();
        ctx.lineWidth=2;ctx.strokeStyle='#fff';ctx.stroke();
        ctx.fillStyle='#fff';ctx.font='bold 13px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(letter,x,y);
      }
      marker(stop,'#145444','S');marker(bus,'#994603','B');
      hint.textContent=missing?t('지도 배경을 불러오지 못했어요.','Street map tiles could not be loaded.'):'';
    }
    function shift(x,y) {
      const size=TILE*2**z;
      center={x:wrap(center.x+x/size),y:clamp(center.y+y/size,0,1)};
      redraw();
    }
    canvas.addEventListener('pointerdown',e=>{
      if(drag)return;
      drag={id:e.pointerId,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,moved:false};
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove',e=>{
      if(!drag||drag.id!==e.pointerId)return;
      if(Math.hypot(e.clientX-drag.startX,e.clientY-drag.startY)>5)drag.moved=true;
      if(drag.moved){shift(drag.x-e.clientX,drag.y-e.clientY);drag.x=e.clientX;drag.y=e.clientY;}
    });
    canvas.addEventListener('pointerup',e=>{
      if(!drag||drag.id!==e.pointerId)return;
      if(!drag.moved && onPick){
        const box=canvas.getBoundingClientRect(),scale=TILE*2**z;
        onPick(unproject(center.x+(e.clientX-box.left-width/2)/scale,center.y+(e.clientY-box.top-height/2)/scale));
      }
      drag=null;
    });
    canvas.addEventListener('pointercancel',()=>{drag=null;});
    canvas.addEventListener('keydown',e=>{
      const arrows={ArrowLeft:[-64,0],ArrowRight:[64,0],ArrowUp:[0,-64],ArrowDown:[0,64]};
      if(arrows[e.key]){e.preventDefault();shift(...arrows[e.key]);}
      if(e.key==='Enter'&&onPick){e.preventDefault();onPick(unproject(center.x,center.y));}
    });
    control('−',()=>{z=clamp(z-1,2,18);redraw();},t('축소','Zoom out'));
    control('+',()=>{z=clamp(z+1,2,18);redraw();},t('확대','Zoom in'));
    control(t('S 정류장','S Stop'),()=>setCenter(stop,16));
    control(t('B 버스','B Bus'),()=>setCenter(bus,16));
    const footer=document.createElement('div');footer.className='map-footer';
    const hint=document.createElement('span');hint.setAttribute('role','status');
    const credit=document.createElement('button');credit.type='button';credit.textContent='© OpenStreetMap contributors';
    credit.addEventListener('click',openLicense);footer.append(hint,credit);
    root.append(canvas,tools,footer);
    resize=new ResizeObserver(redraw);resize.observe(canvas);redraw();
    return {root,setCenter,update(s,b){stop=s;bus=b;redraw();},
      dispose(){disposed=true;if(frame)cancelAnimationFrame(frame);resize.disconnect();tiles.clear();}};
  }
  window.SchoolTapMap=Object.freeze({valid,streetMap});
})();
