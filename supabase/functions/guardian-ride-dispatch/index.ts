import { createGuardianFcm } from '../_shared/guardian-fcm.ts';
import { createGuardianDispatcher } from '../_shared/guardian-dispatch.ts';

// Server-to-server only. Keep the Edge gateway's JWT verification on.
let handler: ReturnType<typeof createGuardianDispatcher> | undefined;
Deno.serve((req: Request) => {
  try {
    if (!handler) {
      const projectUrl = Deno.env.get('SUPABASE_URL');
      const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
      const dispatchSecret = Deno.env.get('SCHOOLTAP_GUARDIAN_DISPATCH_SECRET');
      const account = Deno.env.get('SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON');
      if (!projectUrl || !serviceKey || !account || !dispatchSecret || dispatchSecret.length < 32 || dispatchSecret.length > 512) {
        throw new Error('Configuration unavailable');
      }
      handler = createGuardianDispatcher({ projectUrl, serviceKey, dispatchSecret, send: createGuardianFcm(account) });
    }
    return handler(req);
  } catch {
    return Response.json({ error: 'Native delivery is not configured' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
});
