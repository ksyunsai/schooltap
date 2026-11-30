// Server only. The credential never leaves the runtime; the signed assertion is sent only to Google.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const encoder = new TextEncoder();

type Account = { project_id: string; client_email: string; private_key: string };
export type RideEvent = 'BOARD' | 'ALIGHT' | 'APPROACHING_10M' | 'NO_ALIGHT_1H';
export type GuardianTarget = { binding_id: string; token: string; lang: 'ko' | 'en' };
type Delivery = 'sent' | 'unregistered' | 'retry' | 'rejected';

export function createGuardianFcm(rawAccount: string, http: typeof fetch = fetch, now = Date.now) {
  const account: Account = JSON.parse(rawAccount);
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(account.project_id || '') ||
      !/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/.test(account.client_email || '') ||
      !account.private_key?.startsWith('-----BEGIN PRIVATE KEY-----')) {
    throw new Error('Invalid Firebase server configuration');
  }
  let access: { token: string; until: number } | undefined;
  let pending: Promise<string> | undefined;
  let signingKey: Promise<CryptoKey> | undefined;

  function encode(bytes: Uint8Array) {
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  async function renew() {
    const seconds = Math.floor(now() / 1000);
    if (!signingKey) {
      const pem = account.private_key.replace(/-----[^-]+-----|\s+/g, '');
      signingKey = crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    }
    const header = encode(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
    const claims = encode(encoder.encode(JSON.stringify({
      iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat: seconds, exp: seconds + 3600
    })));
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey, encoder.encode(header + '.' + claims));
    const response = await http(TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: header + '.' + claims + '.' + encode(new Uint8Array(signature))
      })
    });
    if (!response.ok) throw new Error('Firebase authentication failed');
    const json = await response.json();
    if (typeof json.access_token !== 'string' || !json.access_token ||
        !Number.isFinite(json.expires_in) || json.expires_in <= 0) throw new Error('Invalid OAuth response');
    access = { token: json.access_token, until: now() + (Math.min(3600, json.expires_in) - 60) * 1000 };
    return access.token;
  }

  function getAccess() {
    if (access && now() < access.until) return Promise.resolve(access.token);
    if (!pending) pending = renew().finally(() => { pending = undefined; });
    return pending;
  }

  return async function send(target: GuardianTarget, event: RideEvent, eventId: string, ttl: number, childRef?: string): Promise<Delivery> {
    const url = 'https://fcm.googleapis.com/v1/projects/' + account.project_id + '/messages:send';
    // Every accepted data message causes a visible ride notification on a linked device.
    const body = JSON.stringify({ message: {
      token: target.token,
      android: { priority: 'HIGH', ttl: Math.max(0, Math.floor(ttl)) + 's', restricted_package_name: 'kr.schooltap.parent' },
      data: { v: '1', event, event_id: eventId, lang: target.lang, binding_id: target.binding_id,
        ...(event === 'APPROACHING_10M' && childRef && /^[0-9a-f]{64}$/.test(childRef) ? { child_ref: childRef } : {}) }
    } });
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getAccess();
      const response = await http(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body
      });
      if (response.ok) return 'sent';
      if (response.status === 401 && attempt === 0) {
        if (access?.token === token) access = undefined;
        continue;
      }
      if (response.status === 429 || response.status === 408 || response.status >= 500) return 'retry';
      // A 404 can also mean a wrong project. Only an explicit FCM UNREGISTERED invalidates a device token.
      const json = await response.json().catch(() => ({}));
      const unregistered = Array.isArray(json.error?.details) && json.error.details.some(
        (d: Record<string, unknown>) => d['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' && d.errorCode === 'UNREGISTERED');
      return unregistered ? 'unregistered' : 'rejected';
    }
    return 'rejected';
  };
}
