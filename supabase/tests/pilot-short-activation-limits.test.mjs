import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

const digest = value => createHash('sha256').update(value).digest('hex');

test('pilot code re-entry handles duplicates, service-only access, roles and per-device retry hints', async () => {
  const {PGlite} = await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db = new PGlite();
  const device = digest('test installation'), address = digest('test network');
  const issuer = digest('test issuer'), vehicleCredential = digest('test credential');
  const guardianId = '00112233-4455-4677-8899-aabbccddeeff';
  const sql = async (q, args) => (await db.query(q, args)).rows;
  const redeem = async (kind, code, who=device, network=address) => (await sql(
    'select public.schooltap_pilot_short_redeem($1,$2,$3,$4,$5,$6,$7) as data',
    [kind, digest(code), who, kind==='vehicle' ? vehicleCredential : null,
      kind==='guardian' ? 'test-guardian-token-only' : null, kind==='guardian' ? 'ko' : null, network]
  ))[0].data;

  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema schooltap_guardian_short_private; create schema schooltap_guardian_admin_private;
      create schema schooltap_guardian_reader_private;
      create table schooltap_guardian_short_private.invites(
        code_hash text primary key,kind text,issuer_hash text,expires_at timestamptz,device_hash text,
        guardian_pair_hash text,reader_hash text,admin_wrap text);
      create table schooltap_guardian_admin_private.access_keys(
        secret_hash text primary key,school_id text,revoked_at timestamptz,expires_at timestamptz);
      create table schooltap_guardian_reader_private.credential(
        school_id text,vehicle_id text,secret_hash text unique,expires_at timestamptz,revoked_at timestamptz);
      create function public.schooltap_guardian_enroll(text,text,text,text) returns uuid language sql
        as $$select '00112233-4455-4677-8899-aabbccddeeff'::uuid$$;
      grant usage on schema schooltap_guardian_short_private,schooltap_guardian_admin_private,schooltap_guardian_reader_private to service_role;
      grant select,insert,update on schooltap_guardian_short_private.invites,schooltap_guardian_admin_private.access_keys,schooltap_guardian_reader_private.credential to service_role;
    `);
    for(const file of ['code-activation-limits.sql','pilot-short-activation-limits.sql'])
      await db.exec(await readFile(new URL('../'+file, import.meta.url),'utf8'));
    await sql("insert into schooltap_guardian_admin_private.access_keys values($1,'fixture',null,now()+interval '1 hour')",[issuer]);
    for (const role of ['admin','guardian','vehicle'])
      await sql("insert into schooltap_guardian_short_private.invites(code_hash,kind,issuer_hash,expires_at,admin_wrap) values($1,$2,$3,clock_timestamp()+interval '10 minutes','fixture-wrap')",[digest('fixture-'+role),role,issuer]);

    for (const role of ['anon','authenticated']) {
      await db.exec('set role '+role);
      await assert.rejects(redeem('admin','fixture-admin'),/permission denied/);
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    for (let n=0; n<12; n++) assert.equal((await redeem('admin','typing-error')).error,'denied');
    for (let n=0; n<2; n++) assert.equal((await redeem('admin','fixture-admin')).admin_wrap,'fixture-wrap');
    assert.equal((await redeem('admin','fixture-admin',digest('other device'))).error,'denied');
    assert.equal((await redeem('admin','fixture-guardian')).error,'denied');
    assert.equal((await redeem('guardian','fixture-guardian')).binding_id,guardianId);
    assert.equal((await redeem('vehicle','fixture-vehicle')).ok,true);
    assert.equal((await redeem('vehicle','fixture-vehicle')).ok,true);
    assert.equal((await sql('select count(*)::int as n from schooltap_guardian_reader_private.credential'))[0].n,1);
    // Two distinct errors from the first device, then six more reach its one-minute limit.
    for (let n=0; n<6; n++) assert.equal((await redeem('admin','typo-'+n)).error,'denied');
    const blocked=await redeem('admin','new-typo');
    assert.equal(blocked.error,'rate_limited');
    assert.ok(blocked.retry_after_seconds>=1 && blocked.retry_after_seconds<=60);
    assert.equal((await redeem('admin','new-typo',digest('second installation'))).error,'denied');
  } finally { await db.close(); }
});
