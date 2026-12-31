import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { temporaryDirectory } from "./support/temporary-directory.mjs";
import { requestCorrelation, requestTurn } from "../src/request-correlation.mjs";
import { recordGuardIncident, readGuardIncidents } from "../src/guard-incidents.mjs";

const fresh = () => ({ requestId:randomUUID(), client:"claude", windowId:randomUUID(), runId:randomUUID(),
  sessionId:randomUUID(), nativeEventId:randomUUID(), title:"Local test window" });
const root = () => temporaryDirectory("request-correlation-");

test("separate relays share opaque context without a per-request file or plaintext identities", async () => {
  const directory=await root(), a=requestCorrelation(directory), b=requestCorrelation(directory), value=fresh();
  const tokens=await Promise.all([a.seal({...value, prompt:"PRIVATE_PROMPT"}), b.seal(value)]);
  assert.notEqual(tokens[0],tokens[1]);
  for(const token of tokens){
    assert.equal(typeof token,"string");
    assert.deepEqual(await requestCorrelation(directory).open(token),value);
    assert.doesNotMatch(Buffer.from(token.slice(2),"base64url").toString("utf8"), /PRIVATE_PROMPT|Local test window/);
    assert(!token.includes(value.windowId));
  }
  const file=path.join(directory,".runtime/request-correlation.key"), before=await stat(file);
  await a.seal(fresh());await b.open(tokens[0]);
  assert.equal((await stat(file)).mtimeMs,before.mtimeMs);
});

test("an intermediate refusal does not swallow a later native failure in the same turn", async () => {
  const directory=await root(),ctx=fresh(),common={client:ctx.client,windowId:ctx.windowId,sessionId:ctx.sessionId,
    nativeEventId:ctx.nativeEventId,code:"cyber_policy"};
  await recordGuardIncident(directory,{...common,requestId:ctx.requestId,sourceType:"request",sourceId:"intermediate"});
  await recordGuardIncident(directory,{...common,sourceId:"later-native"});
  assert.equal((await readGuardIncidents(directory)).records.length,2);
});

test("corrupt, foreign-root and arbitrary contexts cannot become window associations", async () => {
  const a=requestCorrelation(await root()), b=requestCorrelation(await root()), token=await a.seal(fresh());
  assert.equal(await b.open(token),null);
  const bytes=Buffer.from(token.slice(2),"base64url");bytes[30]^=1;
  assert.equal(await a.open("1."+bytes.toString("base64url")),null);
  for(const input of ["", "1.bad", "1."+"a".repeat(2049), {}, JSON.stringify(fresh())]) assert.equal(await a.open(input),null);
  assert.equal(await a.seal({...fresh(),windowId:"../outside"}),null);
  const directory=await root();await mkdir(path.join(directory,".runtime"));
  const file=path.join(directory,".runtime/request-correlation.key");await writeFile(file,"corrupt");
  assert.equal(await requestCorrelation(directory).seal(fresh()),null);
  assert.equal(await readFile(file,"utf8"),"corrupt");
});

test("a native turn label is accepted only with the same native session", () => {
  const session=randomUUID(),turn=randomUUID(),headers={"x-codex-turn-metadata":JSON.stringify({thread_id:session,turn_id:turn})};
  assert.equal(requestTurn(headers,session),turn);
  assert.equal(requestTurn(headers,randomUUID()),null);
  assert.equal(requestTurn({"x-codex-turn-metadata":"{}"},session),null);
  assert.equal(requestTurn({"x-codex-turn-metadata":"PRIVATE"},session),null);
});

test("native and final summaries merge in either order while distinct upstream refusals remain distinct", async () => {
  for(const lateRequest of [false,true]){
    const directory=await root(),ctx=fresh(),common={client:ctx.client,windowId:ctx.windowId,sessionId:ctx.sessionId,
      nativeEventId:ctx.nativeEventId,code:"cyber_policy"};
    const native={...common,sourceId:"native"}, aggregate={...common,requestId:ctx.requestId,sourceType:"aggregate",sourceId:"aggregate"};
    const first={...common,requestId:ctx.requestId,sourceType:"request",sourceId:"request-a",channel:{id:"a",name:"A"},channelSource:"at_failure"};
    if(lateRequest){await recordGuardIncident(directory,native);await recordGuardIncident(directory,aggregate);}
    await recordGuardIncident(directory,first);
    await recordGuardIncident(directory,{...first,sourceId:"request-b",channel:{id:"b",name:"B"}});
    await recordGuardIncident(directory,native);await recordGuardIncident(directory,aggregate);await recordGuardIncident(directory,first);
    const result=await readGuardIncidents(directory);
    assert.equal(result.records.length,2);assert.deepEqual(result.records.map(row=>row.channel.id).sort(),["a","b"]);
    await recordGuardIncident(directory,{...native,sourceId:"other-turn",nativeEventId:randomUUID()});
    await recordGuardIncident(directory,{...native,sourceId:"other-session",sessionId:randomUUID()});
    await recordGuardIncident(directory,{...native,sourceId:"other-code",code:"content_filter"});
    assert.equal((await readGuardIncidents(directory)).records.length,5);
  }
});
