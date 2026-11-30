// Run against a disposable PostgreSQL WASM instance:
// node supabase/tests/hq-owner-integration.mjs [path-to-pglite-dist/index.js]
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const {PGlite} = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : "@electric-sql/pglite");
const db = new PGlite();
const sha = v => createHash("sha256").update(v).digest("hex");
const result = async (sql,args=[]) => (await db.query(sql,args)).rows[0]?.result;
const owner = randomUUID(), session = randomUUID(), outsider=randomUUID(), outsiderSession=randomUUID();
const api = (action,school=null,director=null,text=null,code=null,user=owner,sid=session) =>
  result("select public.schooltap_hq_owner($1,$2,$3,$4,$5,$6,$7) as result",[user,sid,action,school,director,text,code]);
const activate = (code,device="a",key="x",ip="school") => result(
  "select public.schooltap_hq_activate($1,$2,$3,$4) as result",[sha(code),sha(device),sha(key),sha(ip)]);
const status = token => result("select public.schooltap_hq_director_status($1) as result",[sha(token)]);
try {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,is_anonymous boolean,phone text);
    create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
    create table auth.identities(user_id uuid,provider text,identity_data jsonb);
    create table auth.mfa_amr_claims(session_id uuid,authentication_method text);`);
  await db.exec(await readFile(new URL("../code-activation-limits.sql",import.meta.url),"utf8"));
  await db.exec(await readFile(new URL("../hq-owner.sql",import.meta.url),"utf8"));
  // A deployment upgrading an existing schema installs the same function body.
  const definition = "select pg_get_functiondef('public.schooltap_hq_activate(text,text,text,text)'::regprocedure)";
  const fresh = (await db.query(definition)).rows[0];
  await db.exec(await readFile(new URL("../hq-activation-retry.sql",import.meta.url),"utf8"));
  assert.deepEqual((await db.query(definition)).rows[0],fresh);
  await db.query("insert into auth.users values($1,'owner@example.invalid',now(),false,null),($2,'outsider@example.invalid',now(),false,null)",[owner,outsider]);
  await db.query("insert into auth.sessions values($1,$2,null),($3,$4,null)",[session,owner,outsiderSession,outsider]);
  await db.query("insert into auth.identities select id,'email',jsonb_build_object('email',email) from auth.users");
  await db.query("insert into auth.mfa_amr_claims values($1,'password'),($2,'otp')",[session,outsiderSession]);
  await db.exec("insert into schooltap_hq_private.owner_approvals(email) values('owner@example.invalid')");
  for (const role of ["anon","authenticated"]) {
    await db.exec("set role "+role);
    await assert.rejects(api("list"),err=>err.code==="42501");
    await assert.rejects(db.query("select * from schooltap_hq_private.schools"),err=>err.code==="42501");
    await assert.rejects(db.query("select * from schooltap_code_limit_private.failures"),err=>err.code==="42501");
    await db.exec("reset role");
  }
  await db.exec("set role service_role");
  assert.deepEqual(await api("list"),{error:"denied"},"unverified password flow cannot claim ownership");
  assert.deepEqual(await api("list",null,null,null,null,outsider,outsiderSession),{error:"denied"});
  assert.deepEqual(await api("list",null,null,null,null,owner,outsiderSession),{error:"denied"});
  await db.exec("reset role");
  await db.query("insert into auth.mfa_amr_claims values($1,'magiclink')",[session]);
  await db.exec("set role service_role");
  assert.deepEqual(await api("list"),{schools:[],directors:[]});
  const school=(await api("create_school",null,null,"Fixture A")).school;
  assert.equal(school.name,"Fixture A");
  assert.deepEqual(await api("create_school",null,null,"fixture a"),{error:"conflict"});
  const other=(await api("create_school",null,null,"Fixture B")).school;
  const first=await api("issue_admin",school.id,null,"Director",sha("A6K9"));
  assert.ok(first.id && first.expires_at);
  const otherGrant=await api("issue_admin",other.id,null,"Director",sha("X2W3"));
  assert.deepEqual(await api("issue_admin",school.id,null,"Director",sha("X2W3")),{error:"collision"});
  const second=await api("issue_admin",school.id,null,"Director",sha("Q8A4"));
  assert.deepEqual(await activate("A6K9"),{error:"denied"},"replaced invite");
  const active=await activate("Q8A4");
  assert.match(active.credential,/^sth1_[a-f0-9]{64}$/);
  assert.equal(active.school_id,school.id);
  assert.deepEqual(await activate("Q8A4"),active,"safe retry on same device");
  assert.deepEqual(await activate("Q8A4","b"),{error:"denied"});
  assert.deepEqual(await api("issue_admin",school.id,null,"Director",sha("Y8H2")),{error:"conflict"});
  assert.deepEqual(await api("revoke",null,second.id,"pending"),{error:"conflict"},"cannot revoke an active director from stale pending UI");
  assert.deepEqual(await status(active.credential),{school_id:school.id,school_name:school.name,label:"Director"});
  assert.deepEqual(await api("revoke",null,second.id,"active"),{ok:true});
  assert.deepEqual(await status(active.credential),{error:"denied"});
  assert.deepEqual(await api("revoke",null,otherGrant.id,"pending"),{ok:true});
  assert.deepEqual(await activate("X2W3"),{error:"denied"});
  assert.deepEqual(await activate("A6K9"),{error:"denied"},"same typo does not exhaust the attempt budget");
  const exp=await api("issue_admin",school.id,null,"Expired",sha("T2M8"));
  await db.exec("reset role");
  await db.query("update schooltap_hq_private.directors set expires_at=now()-interval '1 minute' where id=$1",[exp.id]);
  await db.exec("set role service_role");
  assert.deepEqual(await activate("T2M8","x","x","other"),{error:"denied"});
  const list=await api("list");
  assert.equal(list.schools.length,2);
  assert.equal(list.directors.find(d=>d.id===exp.id).status,"expired");
  assert.equal(JSON.stringify(list).includes("hash"),false);
  await db.exec("reset role");
  assert.equal(await result("select count(*)::int as result from schooltap_hq_private.audit where event='activated'"),1);
  await verifyRetryPolicy(school.id);
  await db.query("delete from schooltap_hq_private.owners where user_id=$1",[owner]);
  await db.exec("set role service_role");
  assert.deepEqual(await api("list"),{error:"denied"},"consumed preapproval cannot restore removed owner");
  console.log("HQ PostgreSQL integration passed, including role grants, verified single-use owner signup, live session binding, school scopes, code collision/reissue/replay/expiry, rate limits, audit and revocation.");
} finally {await db.close();}

async function verifyRetryPolicy(schoolId) {
  const clear = () => db.exec("truncate schooltap_code_limit_private.failures");
  const count = () => result("select count(*)::int as result from schooltap_code_limit_private.failures");
  const seed = async (n,device,ip,age = "0 seconds") => {
    for (let i=0; i<n; i++) {
      const key=randomUUID();
      await db.query(`insert into schooltap_code_limit_private.failures
        select 'hq',$1,$2,$3,t,t,t from (select clock_timestamp()-$4::interval as t) seeded`,
        [sha(device ?? key),sha(key),sha(ip ?? key),age]);
    }
  };
  const denied = {error:"denied"};
  await clear();
  await Promise.all(Array.from({length:6}, () => activate("typo"))).then(
    responses => responses.forEach(response => assert.deepEqual(response,denied)));
  assert.equal(await count(),1);
  const firstCharge = (await db.query("select device_charged_at::text as t from schooltap_code_limit_private.failures")).rows[0];
  assert.deepEqual(await activate("typo"),denied);
  assert.deepEqual((await db.query("select device_charged_at::text as t from schooltap_code_limit_private.failures")).rows[0],firstCharge);
  assert.deepEqual(await activate("second typo"),denied);
  const grant = await api("issue_admin",schoolId,null,"Retry fixture",sha("E6S2"));
  const connected = await activate("E6S2");
  assert.ok(grant.id && connected.credential);
  assert.deepEqual(await activate("E6S2"),connected);
  assert.equal(await count(),2,"success and successful same-device retries are free");
  await api("issue_admin",schoolId,null,"Code subsequently issued",sha("typo"));
  assert.ok((await activate("typo")).credential,"an earlier typo can later be a valid new invitation");
  assert.deepEqual(await activate("typo","other device"),denied,"stolen/replayed invitation remains invalid");
  await clear();
  await seed(7,"near limit","school");
  const [x,y] = await Promise.all([activate("new wrong A","near limit"),activate("new wrong B","near limit")]);
  assert.deepEqual([x.error,y.error].sort(),["denied","rate_limited"]);
  const limited = x.error==="rate_limited" ? x : y;
  assert.ok(limited.retry_after_seconds>0 && limited.retry_after_seconds<=60);
  assert.equal(await count(),8,"blocked requests do not reserve failures");
  await db.exec("update schooltap_code_limit_private.failures set device_charged_at=clock_timestamp()-interval '61 seconds'");
  assert.deepEqual(await activate("another wrong","near limit"),denied,"short device cooldown recovered");
  await clear();
  await seed(20,null,"shared network","2 minutes");
  const network = await activate("new","device","key","shared network");
  assert.equal(network.error,"rate_limited");
  assert.ok(network.retry_after_seconds>170 && network.retry_after_seconds<=180);
  assert.deepEqual(await activate("new","device","key","other network"),denied,"IP limit is scoped");
  await clear();
  await seed(30,null,null,"4 minutes");
  const global = await activate("new","device","key","other network");
  assert.equal(global.error,"rate_limited");
  assert.ok(global.retry_after_seconds>50 && global.retry_after_seconds<=60);
  assert.equal(await result("select schooltap_code_limit_private.check_code_attempt('pilot',$1,$2,$3) as result",
    [sha("new"),sha("device"),sha("other network")]),0,"HQ mistakes cannot lock the pilot lane");
  await db.exec(`update schooltap_code_limit_private.failures set
    device_charged_at=now()-interval '6 minutes',address_charged_at=now()-interval '6 minutes',
    global_charged_at=now()-interval '6 minutes'`);
  assert.deepEqual(await activate("new","device","key","other network"),denied);
  assert.equal(await count(),1,"expired rolling-window rows are removed");
}
