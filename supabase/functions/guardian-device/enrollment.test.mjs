import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

test("native pairing, rotation and unlink use only the matched installation", async () => {
  const source = await readFile(new URL("./index.ts", import.meta.url), "utf8");
  const originalFetch = globalThis.fetch;
  let handler, rpc, args, rpcResult, rpcStatus = 200, calls = 0;
  const serverOnly = "test-only-server-credential";
  globalThis.Deno = {
    serve(fn) { handler = fn; },
    env: { get(name) {
      if (name === "SUPABASE_URL") return "https://example.invalid";
      if (name === "SUPABASE_SERVICE_ROLE_KEY") return serverOnly;
    } },
  };
  globalThis.fetch = async (url, opts) => {
    calls++; rpc = new URL(url).pathname; args = JSON.parse(opts.body);
    assert.equal(url.origin, "https://example.invalid");
    assert.equal(opts.headers.Authorization, "Bearer " + serverOnly);
    return new Response(JSON.stringify(rpcResult), { status: rpcStatus });
  };
  try {
    await import("data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(source)).toString("base64"));
    const send = async (body) => handler(new Request("https://example.invalid/guardian-device", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const secret = randomBytes(32).toString("base64url");
    const pairCode = randomBytes(32).toString("base64url");
    const binding = "a7b06088-9012-46bd-84d2-e0d12c7382d1";
    const token = "fcmtoken-test-000000000";
    const hash = s => createHash("sha256").update(s).digest("hex");
    const valid = { action: "pair", pairCode, deviceSecret: secret, token, lang: "en" };
    for (const input of [{...valid, pairCode:"EMMA-1004"}, {...valid,deviceSecret:pairCode}, {...valid,lang:"bad"}, {...valid,action:"issue"}, {...valid,token:"bad"}, {pad:"x".repeat(9000)}]) {
      assert.equal((await send(input)).status, 400);
    }
    assert.equal(calls, 0);
    rpcResult = binding;
    assert.deepEqual(await (await send(valid)).json(), { ok: true, binding_id: binding });
    assert.match(rpc, /schooltap_guardian_enroll$/);
    assert.deepEqual(args, {p_secret_hash:hash(secret), p_token:token, p_lang:"en", p_code_hash:hash(pairCode)});
    assert.equal((await send({...valid, action:"refresh", lang:"ko"})).status, 200);
    assert.match(rpc, /schooltap_guardian_refresh$/);
    assert.equal(args.p_lang, "ko");
    assert.ok(!("p_code_hash" in args));
    const resume = {action:"resume", deviceSecret:secret};
    assert.deepEqual(await (await send(resume)).json(), {ok:true,binding_id:binding});
    assert.match(rpc,/schooltap_guardian_resume$/);
    assert.deepEqual(args,{p_secret_hash:hash(secret)});
    assert.equal((await send({...resume, binding_id:binding})).status,400);
    rpcResult = null;
    assert.equal((await (await send(resume)).json()).code,"device_unlinked");
    rpcStatus = 503;
    const offline = await send(resume);
    assert.equal(offline.status,503);
    assert.equal((await offline.json()).code,undefined);
    rpcStatus = 200;
    assert.equal((await send(valid)).status, 403);
    rpcStatus = 409;
    assert.equal((await send(valid)).status, 409);
    rpcStatus = 500;
    assert.equal((await send(valid)).status, 503);
    rpcStatus = 200;
    assert.deepEqual(await (await send({action:"revoke", deviceSecret:secret})).json(), {ok:true});
    assert.match(rpc, /schooltap_guardian_revoke$/);
    assert.deepEqual(args, {p_secret_hash:hash(secret)});
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.Deno;
  }
});
