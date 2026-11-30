import { createGuardianFcm } from '../_shared/guardian-fcm.ts';
import { createVehicleGps } from './handler.ts';

const base = Deno.env.get('SUPABASE_URL');
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
let sender: ReturnType<typeof createGuardianFcm> | undefined;
const runtime = (globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil(task: Promise<void>): void } }).EdgeRuntime;
Deno.serve(createVehicleGps({
  async rpc(name, args) {
    if (!base || !serviceKey) throw new Error('Missing service identity');
    const response = await fetch(new URL('/rest/v1/rpc/' + name, base), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error('GPS data operation failed');
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  },
  send(target, event, id, ttl, childRef) {
    if (!sender) sender = createGuardianFcm(Deno.env.get('SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON') || '');
    return sender(target, event, id, ttl, childRef);
  },
  waitUntil: runtime && (task => runtime.waitUntil(task)),
}));
