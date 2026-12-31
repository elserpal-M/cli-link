import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { temporaryDirectory } from "./support/temporary-directory.mjs";
import { startChannelDiagnostics } from "../src/channel-diagnostics.mjs";
import { recordGuardIncident, readGuardIncidents } from "../src/guard-incidents.mjs";
import { CORRELATION_HEADER } from "../src/request-correlation.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

async function until(check) {
  const end=Date.now()+5000;
  while(!await check()){assert(Date.now()<end,"condition timeout");await new Promise(resolve=>setTimeout(resolve,10));}
}

const body=Buffer.from(JSON.stringify({model:"fixture",input:"PRIVATE_PROMPT",messages:[{role:"user",content:"PRIVATE_PROMPT"}]}));
function exchange(url,{headers={},data=body}={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{method:"POST",agent:false,signal:AbortSignal.timeout(10000),headers:{"content-type":"application/json",authorization:"Bearer FIXTURE_KEY",...headers}},res=>{
      const chunks=[];res.on("data",chunk=>chunks.push(chunk));res.on("error",reject);
      res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
    });req.on("error",reject);req.end(data);
  });
}
async function fixture(t,protocol="responses",options={}) {
  const root=await temporaryDirectory("ccs-incidents-"),servers=[],relays=[],upstreamSeen=[],ccsSeen=[];
  t.after(async()=>{for(const relay of relays.reverse())await relay.close();for(const server of servers.reverse())await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});});
  async function listen(handler){const server=http.createServer(handler);servers.push(server);await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));return "http://127.0.0.1:"+server.address().port;}
  async function inner(side){
    const upstream=await listen(async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      upstreamSeen.push({side,headers:req.headers,body:Buffer.concat(chunks)});
      res.writeHead(side==="a"?403:200,{"content-type":"application/json"});
      res.end(side==="a"?JSON.stringify({error:{code:"cyber_policy",message:"cyber policy PRIVATE_ERROR"}}):JSON.stringify({status:"completed",output:[],stop_reason:"end_turn"}));
    });
    const identity={client:"codex-desktop",serviceId:randomUUID(),project:"desktop",runId:randomUUID()};
    const relay=await startChannelDiagnostics({root,...identity,protocol,upstream,channel:{id:side,name:side.toUpperCase()},context:async()=>({capture:false})});
    relays.push(relay);return relay;
  }
  const a=await inner("a"),b=await inner("b");
  const suffix=protocol==="messages"?"/v1/messages":"/responses";
  const ccs=await listen(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);const data=Buffer.concat(chunks);
      ccsSeen.push(req.headers);
      // Matches the pinned CCS outbound policy: native and tracing headers may
      // disappear; unknown extension headers survive. This is a contract fixture,
      // not a claim that the installed CCS process was relaunched here.
      const headers=Object.fromEntries(Object.entries(req.headers).filter(([key])=>!["host","content-length","connection","session_id"].includes(key)&&!key.startsWith("x-codex-")&&!key.startsWith("x-request-")));
      if(options.dropContext)delete headers[CORRELATION_HEADER];
      if(options.corruptContext)headers[CORRELATION_HEADER]="1.tampered";
      const first=await exchange(a.baseUrl+suffix,{headers,data});
      if(options.delay)await new Promise(resolve=>setTimeout(resolve,options.delay));
      const final=options.allFail?first:await exchange(b.baseUrl+suffix,{headers,data});
      res.writeHead(final.status,{"content-type":"application/json"});res.end(final.body);
    }catch{res.writeHead(500);res.end("fixture_failed");}
  });
  async function outer(onLink){
    const identity={project:"fixture",terminalId:randomUUID(),runId:randomUUID()},sessionId=randomUUID(),turnId=randomUUID();
    const channel={id:protocol==="messages"?"ccs-routing:claude":"ccs-routing:codex",name:"CCS"};
    const relay=await startChannelDiagnostics({root,...identity,client:protocol==="messages"?"claude":"codex-cli",protocol,channel,upstream:ccs,dynamicRoute:true,
      context:async()=>({capture:false,sessionId,nativeEventId:turnId,get title(){onLink?.();return "Synthetic window";},route:{upstream:ccs,channel,...(protocol==="messages"?{headers:{"x-api-key":"fixture-only"}}:{authorization:"Bearer fixture-only"})}})});
    relays.push(relay);
    return {relay,identity,sessionId,turnId,url:relay.baseUrl+suffix,headers:{session_id:sessionId,"x-codex-turn-metadata":JSON.stringify({thread_id:sessionId,turn_id:turnId})}};
  }
  async function settled(){const end=Date.now()+5000;while(relays.some(relay=>relay.snapshot().inflight)){assert(Date.now()<end,"relay settle timeout");await new Promise(resolve=>setTimeout(resolve,10));}for(const relay of relays)await relay.flush();}
  return {root,outer,settled,upstreamSeen,ccsSeen,relays};
}

for(const protocol of ["responses","messages"]) test(`${protocol}: a hidden intermediate refusal belongs to the exact concurrent window with diagnostics off`,async t=>{
  const f=await fixture(t,protocol,{delay:15}),one=await f.outer(),two=await f.outer();
  const result=await Promise.all([one,two].map(x=>exchange(x.url,{headers:{...x.headers,[CORRELATION_HEADER]:"1.forged"}})));
  assert(result.every(x=>x.status===200));await f.settled();
  const incidents=await readGuardIncidents(f.root);
  assert.equal(incidents.records.length,2);
  for(const native of [one,two]){
    const entry=incidents.records.find(row=>row.windowId===native.identity.terminalId);
    assert(entry);assert.equal(entry.sessionId,native.sessionId);assert.equal(entry.nativeEventId,native.turnId);
    assert.equal(entry.channel.id,"a");assert.equal(entry.channelSource,"at_failure");assert.equal(entry.sourceType,"request");
    assert.equal(entry.code,"cyber_policy");assert.equal(entry.title,"Synthetic window");assert.equal(entry.timeSource,"observed");
    assert.equal(native.relay.snapshot().records.length,0,"capture-off still avoids general request logging");
  }
  assert(f.ccsSeen.every(headers=>headers[CORRELATION_HEADER]?.startsWith("1.")&&headers[CORRELATION_HEADER]!=="1.forged"));
  for(const seen of f.upstreamSeen){assert.equal(seen.headers[CORRELATION_HEADER],undefined);assert.deepEqual(seen.body,body);}
  assert.doesNotMatch(JSON.stringify(incidents),/PRIVATE_|FIXTURE_KEY|fixture-only/);
  for(const relay of f.relays)assert.doesNotMatch(JSON.stringify(relay.snapshot()),/request-context|PRIVATE_|FIXTURE_KEY/);
});

test("the final failed response and native failure do not duplicate the observed upstream refusal",async t=>{
  const f=await fixture(t,"responses",{allFail:true}),native=await f.outer();
  assert.equal((await exchange(native.url,{headers:native.headers})).status,403);await f.settled();
  let result=await readGuardIncidents(f.root);assert.equal(result.records.length,1);assert.equal(result.records[0].sourceType,"request");
  await recordGuardIncident(f.root,{client:"codex-cli",windowId:native.identity.terminalId,sessionId:native.sessionId,turnId:native.turnId,sourceId:"native-final",code:"cyber_policy"});
  result=await readGuardIncidents(f.root);assert.equal(result.records.length,1);assert.equal(result.records[0].channel.id,"a");
});

for(const option of ["dropContext","corruptContext"]) test(`${option}: missing or invalid context never attributes an inner failure by timing`,async t=>{
  const f=await fixture(t,"responses",{[option]:true}),native=await f.outer();
  assert.equal((await exchange(native.url,{headers:native.headers})).status,200);await f.settled();
  assert.equal((await readGuardIncidents(f.root)).records.length,0);
  assert(f.upstreamSeen.every(row=>row.headers[CORRELATION_HEADER]===undefined));
});

test("when no inner evidence exists, a final failure is retained with unknown upstream channel",async t=>{
  const f=await fixture(t,"responses",{dropContext:true,allFail:true}),native=await f.outer();
  assert.equal((await exchange(native.url,{headers:native.headers})).status,403);await f.settled();
  const result=await readGuardIncidents(f.root);assert.equal(result.records.length,1);
  assert.equal(result.records[0].sourceType,"aggregate");assert.equal(result.records[0].channel,null);
});

test("closing during correlation preparation never starts a late upstream request",async t=>{
  let entered;const linking=new Promise(resolve=>{entered=resolve;});
  const f=await fixture(t),native=await f.outer(entered);
  const unlock=await acquireDirectoryLock(path.join(f.root,".runtime/request-correlation.key.lock"));
  const pending=exchange(native.url,{headers:native.headers}).then(value=>value,error=>error);
  try {
    await linking;
    assert.equal(native.relay.snapshot().inflight,1);
    await native.relay.close();
  } finally {await unlock();}
  await pending;
  await until(()=>stat(path.join(f.root,".runtime/request-correlation.key")).then(()=>true,()=>false));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(native.relay.snapshot().state,"stopped");
  assert.equal(f.ccsSeen.length,0);assert.equal(f.upstreamSeen.length,0);
});
