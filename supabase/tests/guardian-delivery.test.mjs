import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { createGuardianFcm } from '../functions/_shared/guardian-fcm.ts';
import { createGuardianDispatcher, rideTtl } from '../functions/_shared/guardian-dispatch.ts';

const now = 1710000000000;
const target = { token: 'mock-device-token', binding_id: '29aa1e50-f56c-41aa-b3bf-672196b9edc2', lang: 'en' };
const otherBinding = '58bfaa25-7bf1-4558-abf7-5015c5a417f0';
const ride = { id: 'nfc-test-child-' + now, tagged_at_ms: now, school_id: 'TEST', student_id: 'test-child',
  vehicle_id: 'BUS-1', event_type: 'BOARD', auto_gps: false };

test('only real, fresh ride events and automatic approaches can dispatch', () => {
  assert.equal(rideTtl(ride, now), 1800);
  assert.equal(rideTtl(ride, now + 1800e3), 0);
  assert.equal(rideTtl(ride, now - 100e3), 0);
  assert.equal(rideTtl({ ...ride, id: 'tap-test-child-' + now }, now), 0);
  const approach = { ...ride, event_type: 'APPROACHING_10M', id: 'eta-test-child-' + now };
  assert.equal(rideTtl(approach, now), 0);
  assert.equal(rideTtl({ ...approach, auto_gps: true }, now + 1000), 599);
  assert.equal(rideTtl({ ...ride, event_type: 'NO_ALIGHT_1H', id: 'noalight-test-child-' + now }, now), 0);
});

test('only authenticated stored events reach linked recipients; replays keep opaque IDs and stale cleanup matches the original token', async () => {
  const secret = 'mock-secret-only-for-local-dispatch-test';
  const calls = [], sent = [];
  const db = async (url, opts) => {
    calls.push([url, opts]);
    if (url.pathname.endsWith('/schooltap_guardian_vehicle_rides')) {
      assert.equal(url.searchParams.get('id'), 'eq.' + ride.id);
      return Response.json([ride]);
    }
    if (url.pathname.endsWith('/schooltap_guardian_push_targets')) {
      assert.deepEqual(JSON.parse(opts.body), { p_school_id: 'TEST', p_student_id: 'test-child' });
      return Response.json([target, { ...target, binding_id: otherBinding, token: 'gone' }]);
    }
    assert.equal(url.pathname, '/rest/v1/rpc/schooltap_guardian_drop_token');
    assert.deepEqual(JSON.parse(opts.body), { p_device_id: otherBinding, p_token: 'gone' });
    return new Response(null, { status: 204 });
  };
  const handle = createGuardianDispatcher({ projectUrl: 'https://example.invalid', serviceKey: 'mock', dispatchSecret: secret,
    send: async (...args) => { sent.push(args); return args[0].token === 'gone' ? 'unregistered' : 'sent'; } }, db, () => now);
  const request = (key, more = {}) => new Request('https://example.invalid', { method: 'POST', headers: { 'X-SchoolTap-Dispatch': key },
    body: JSON.stringify({ ride_id: ride.id, school_id: 'TEST', ...more }) });
  assert.equal((await handle(request(secret + 'x'))).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await handle(request(secret, { expected_vehicle_id: 'OTHER' }))).status, 404);
  assert.equal(sent.length, 0);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await handle(request(secret, { expected_vehicle_id: 'BUS-1', student_id: 'wrong-child' }))).json(), { sent: 1, expired_tokens: 1 });
  }
  assert.match(sent[0][2], /^[0-9a-f]{64}$/);
  assert.equal(sent[0][2], sent[2][2]);
  for (const [recipient, , , , reference] of sent) {
    assert.equal(reference, createHash('sha256').update(recipient.binding_id + ':' + ride.student_id).digest('hex'));
  }
  assert.notEqual(sent[0][4], sent[1][4]);
});

test('signs scoped OAuth assertions and uses only bounded, native data in FCM; distinguishes stale tokens and transient failures', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = { project_id: 'mock-school', client_email: 'push@mock-school.iam.gserviceaccount.com',
    private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
  let oauth = 0, attempt = 0;
  const statuses = [401, 200, 429, 404, 404];
  const http = async (input, options) => {
    if (input === 'https://oauth2.googleapis.com/token') {
      const [header, claims, signature] = options.body.get('assertion').split('.');
      assert.equal(verify('sha256', Buffer.from(header + '.' + claims), publicKey, Buffer.from(signature, 'base64url')), true);
      const payload = JSON.parse(Buffer.from(claims, 'base64url'));
      assert.equal(payload.scope, 'https://www.googleapis.com/auth/firebase.messaging');
      assert.equal(payload.aud, input);
      assert.equal(payload.exp - payload.iat, 3600);
      return Response.json({ access_token: 'mock-oauth-' + (++oauth), expires_in: 3600 });
    }
    assert.equal(input, 'https://fcm.googleapis.com/v1/projects/mock-school/messages:send');
    const { message } = JSON.parse(options.body);
    assert.deepEqual(message.data, { v: '1', event: 'BOARD', event_id: 'a'.repeat(64), lang: 'en', binding_id: target.binding_id, child_ref: 'b'.repeat(64) });
    assert.equal(message.notification, undefined);
    assert.equal(message.android.restricted_package_name, 'kr.schooltap.parent');
    assert.equal(message.android.ttl, '900s');
    const status = statuses[attempt++];
    return Response.json({ error: { details: attempt === 5 ? [{
      '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED'
    }] : [] } }, { status });
  };
  const send = createGuardianFcm(JSON.stringify(account), http, () => now);
  for (const expected of ['sent', 'retry', 'rejected', 'unregistered']) {
    assert.equal(await send(target, 'BOARD', 'a'.repeat(64), 900, 'b'.repeat(64)), expected);
  }
  assert.equal(oauth, 2);
});
