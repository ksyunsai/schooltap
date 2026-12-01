import type {createGuardianFcm} from '../_shared/guardian-fcm.ts';
type Rpc = (name: string, args: Record<string,unknown>) => Promise<unknown>;
type Sender = ReturnType<typeof createGuardianFcm>;

async function hash(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), b=>b.toString(16).padStart(2,'0')).join('');
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const reply = (status: number) => new Response(null,{status,headers:{'Cache-Control':'no-store'}});

export function overdueHandler(rpc: Rpc, send: Sender, now=Date.now) {
  return async (req: Request) => {
    if (req.method!=='POST') return reply(405);
    const proof=(req.headers.get('X-SchoolTap-Reminder')||'').split('.');
    if (proof.length!==2 || !uuid.test(proof[0]) || !/^[0-9a-f]{64}$/.test(proof[1])) return reply(403);
    try {
      const args={p_event:proof[0],p_hash:await hash(proof[1])};
      const row=await rpc('schooltap_overdue_take',args);
      if (row===null) return reply(403);
      if (typeof row!=='object' || Array.isArray(row)) throw Error();
      const target=row as Record<string,unknown>;
      let sent=false, retry=false;
      if (target.skipped!==true) {
        const {binding_id,token,lang,child_id,expires_ms}=target;
        if (typeof binding_id!=='string' || !uuid.test(binding_id) || typeof token!=='string' || !token ||
          (lang!=='ko' && lang!=='en') || typeof child_id!=='string' || !child_id ||
          typeof expires_ms!=='number' || !Number.isSafeInteger(expires_ms)) throw Error();
        const ttl=Math.min(900,Math.floor((expires_ms-now())/1000));
        if (ttl>0) {
          const id=await hash('SchoolTap/no-alight/v1/'+proof[0]);
          const childRef=await hash(binding_id+':'+child_id);
          const result=await send({binding_id,token,lang},'NO_ALIGHT_1H',id,ttl,childRef);
          sent=result==='sent';
          if (result==='unregistered') await rpc('schooltap_guardian_drop_token',{p_device_id:binding_id,p_token:token});
          retry=!sent;
        }
      }
      await rpc('schooltap_overdue_finish',{...args,p_sent:sent});
      return reply(retry?503:204);
    } catch { return reply(503); }
  };
}
