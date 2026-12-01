import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {academyBootstrap,academyMigrations} from './fixtures/academy.mjs';

test('active pairings outlive invites, resume only with their secret and stop at revocation',async()=>{
  const {PGlite}=await import(process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH).href : '@electric-sql/pglite');
  const db=new PGlite();
  const hash=s=>createHash('sha256').update(s).digest('hex');
  const q=async(sql,args=[]) => (await db.query(sql,args)).rows[0]?.r;
  try {
    await db.exec(academyBootstrap);
    for (const file of [...academyMigrations,'guardian-dashboard.sql','vehicle-gps.sql','migrations/20261201090000_persistent_device_pairing.sql'])
      await db.exec(await readFile(new URL('../'+file,import.meta.url),'utf8'));
    const school='ST-PILOT-D9BA56A6E736',child='STU-'+randomUUID(),vehicle='BUS-01';
    await db.query('insert into public.schooltap_schools(id,name_ko) values($1,$2) on conflict do nothing',[school,'QA']);
    await db.query('insert into public.schooltap_students(id,school_id,name_ko,invite_code) values($1,$2,$3,$4)',
      [child,school,'Pairing QA',randomUUID()]);
    const device=hash('guardian proof'), reader=hash('reader proof'), expired=hash('expired'), other=hash('another');
    const receipt=randomUUID();
    for (const [key,time] of [[reader,'1 day'],[other,'1 day'],[expired,'-1 day']])
      await db.query("insert into schooltap_guardian_reader_private.credential(school_id,vehicle_id,secret_hash,expires_at) values($1,$2,$3,now()+$4::interval)",[school,vehicle,key,time]);
    const auth=role=>db.exec('set role '+role);
    const bind=(key,scope=school)=>q('select public.schooltap_vehicle_reader_bind($1,$2) r',[key,scope]);
    const resume=proof=>q('select public.schooltap_guardian_resume($1) r',[proof]);
    const disconnect=key=>q('select public.schooltap_vehicle_reader_disconnect($1) r',[key]);
    for (const role of ['anon','authenticated']) {
      await auth(role);
      for(const fn of [()=>resume(device),()=>bind(reader),()=>disconnect(reader)]) await assert.rejects(fn(),{code:'42501'});
      await db.exec('reset role');
    }
    await auth('service_role');
    const code=await q('select public.schooltap_guardian_issue_code($1,$2) r',[school,child]);
    const id=await q('select public.schooltap_guardian_enroll($1,$2,$3,$4) r',[hash(code),device,'fixture-fcm-token-only','ko']);
    assert.ok(id);
    await db.query("update schooltap_guardian.pairs set expires_at=now()-interval '1 day' where code_hash=$1",[hash(code)]);
    assert.equal(await resume(device),id);
    assert.equal(await resume(hash('foreign device')),null);
    await q('select public.schooltap_guardian_revoke($1) r',[device]);
    assert.equal(await resume(device),null);
    assert.equal((await bind(expired)).status,'denied');
    assert.equal((await bind(reader,'another school')).status,'wrong_school');
    assert.equal(await q('select isfinite(expires_at) r from schooltap_guardian_reader_private.credential where secret_hash=$1',[reader]),true);
    // A trip started under the finite credential cannot later be replayed after promotion.
    await db.query('insert into schooltap_gps_private.start_receipts(id,credential_id,expires_at) select $1,id,expires_at from schooltap_guardian_reader_private.credential where secret_hash=$2',[receipt,reader]);
    assert.equal((await bind(reader)).school_id,school);
    assert.equal((await bind(reader)).vehicle_id,vehicle);
    assert.equal(await q('select isfinite(expires_at) r from schooltap_gps_private.start_receipts where id=$1',[receipt]),false);
    assert.equal(await q('select isfinite(expires_at) r from schooltap_guardian_reader_private.credential where secret_hash=$1',[reader]),false);
    assert.equal((await disconnect(reader)).status,'ok');
    assert.equal((await disconnect(reader)).status,'ok');
    assert.equal((await bind(reader)).status,'denied');
    assert.equal(await q('select exists(select from schooltap_gps_private.start_receipts where id=$1) r',[receipt]),false);
    assert.equal((await bind(other)).status,'ok');
  } finally {await db.close();}
});
