import {createGuardianFcm} from '../_shared/guardian-fcm.ts';
import {overdueHandler} from './handler.ts';

// The gateway verifies the JWT and the database verifies the single-use proof for one due boarding.
const base=Deno.env.get('SUPABASE_URL');
const key=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
let sender: ReturnType<typeof createGuardianFcm> | undefined;
Deno.serve(overdueHandler(async (name,args)=>{
  if (!base || !key) throw Error('Missing service configuration');
  const result=await fetch(new URL('/rest/v1/rpc/'+name,base),{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify(args),
  });
  if (!result.ok) throw Error('Database operation failed');
  const body=await result.text();
  return body ? JSON.parse(body) : null;
},(target,event,id,ttl,childRef)=>{
  if (!sender) {
    const account=Deno.env.get('SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON');
    if (!account) throw Error('Missing delivery configuration');
    sender=createGuardianFcm(account);
  }
  return sender(target,event,id,ttl,childRef);
}));
