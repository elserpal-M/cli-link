import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import test from 'node:test';
import {runAntigravityNativeTask} from '../src/antigravity-native.mjs';
const sessionId='00000000-1111-2222-3333-444444444444',agentId=`agy-cli-${sessionId}`;
const cwd=path.resolve('preview');
const task={id:'preview',project:'demo',kind:'implementation',cwd,revision:2,status:'in_progress',attempts:1,maxAttempts:1,
  assignedAgentId:agentId,targetAgentId:agentId,replyToAgentId:'controller',execution:{agentId,attempt:1}};
const input={project:'demo',taskId:'preview',agentId,sessionId,expectedRevision:2,expectedAttempt:1,channelId:'chosen',model:'chosen-model',executable:path.resolve('agy.exe'),nativeDataDir:path.resolve('original')};
function fixture(){
  const calls=[];
  const deps={stat:async()=>{},getTask:async()=>task,listAgents:async()=>[{agentId,agentType:'antigravity',runtime:'external',effectiveStatus:'available',quality:'normal'}],
    channel:async()=>({channel:{id:'chosen',name:'Selected',model:'chosen-model'},settings:{customModelsConfig:{customModels:{chosen:{modelName:'gemini-api://example.invalid/models/chosen-model'}}}},env:{GEMINI_API_KEY:'synthetic-only',GOOGLE_GEMINI_BASE_URL:'https://example.invalid'}}),
    registerAgent:async()=>{},setAgentStatus:async()=>{},
    spawn:(file,args,options)=>{calls.push({file,args,options});const child=new EventEmitter();child.pid=123;setImmediate(()=>child.emit('exit',0));return child;}};
  return {calls,deps};
}
test('visible native launch preserves same task/attempt and routes only selected API through environment',async context=>{
  const timer = context.mock.method(globalThis, 'setInterval');
  const {calls,deps}=fixture();await runAntigravityNativeTask('fixture',input,deps);
  assert.equal(timer.mock.calls.at(-1).arguments[1], 60000);
  assert.equal(calls.length,1);const {args,options}=calls[0];
  assert.equal(options.stdio,'inherit');assert.equal(options.windowsHide,false);
  assert.equal(args[args.indexOf('--conversation')+1],sessionId);
  assert.equal(JSON.parse(args[args.indexOf('--settings')+1]).modelProvider,'gemini');
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]).trustedWorkspaces,[cwd]);
  assert.equal(JSON.parse(args[args.indexOf('--settings')+1]).customModelsConfig.customModels.chosen.modelName,'gemini-api://example.invalid/models/chosen-model');
  assert.equal(options.env.GEMINI_API_KEY,'synthetic-only');assert.ok(!args.join(' ').includes('synthetic-only'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.match(args.at(-1),/continue preview, attempt 1, revision 2 \(already claimed\)/);
  assert.match(args.at(-1),/cli_link_get_task/);
});
test('stale native handoff cannot launch a terminal or manufacture another attempt',async()=>{
  const {calls,deps}=fixture();await assert.rejects(runAntigravityNativeTask('fixture',{...input,expectedAttempt:2},deps),{code:'agy_task_unavailable'});
  assert.equal(calls.length,0);assert.equal(task.attempts,1);
});

test('explicit full access enables native approval mode and records it for this run',async()=>{
  const {calls,deps}=fixture();let started;
  await runAntigravityNativeTask('fixture',{...input,fullAccess:true,onStarted:async value=>{started=value;}},deps);
  assert.ok(calls[0].args.includes('--dangerously-skip-permissions'));
  assert.equal(started.permissionMode,'full-access');
  assert.equal(started.sessionId,sessionId);assert.equal(started.attempt,1);
});
