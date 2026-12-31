import path from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {runAntigravityNativeTask} from '../src/antigravity-native.mjs';
const file=process.argv[2];
if(!path.isAbsolute(file ?? '')) throw new Error('An absolute CLI Link request file is required.');
const {root,receiptFile,...request}=JSON.parse(await readFile(file,'utf8'));
if(!path.isAbsolute(root ?? '') || !path.isAbsolute(receiptFile ?? '')) throw new Error('Use absolute CLI Link data and receipt paths.');
try {
  const result=await runAntigravityNativeTask(root,{...request,onStarted:async started=>{
    await writeFile(receiptFile,JSON.stringify({state:'started',...started,startedAt:new Date().toISOString()},null,2)+'\n');
  }});
  const receipt=JSON.parse(await readFile(receiptFile,'utf8'));
  await writeFile(receiptFile,JSON.stringify({...receipt,state:'exited',exitCode:result.code,endedAt:new Date().toISOString(),taskStatus:result.task.status},null,2)+'\n');
  process.exitCode=result.code ?? 1;
} catch(error) { console.error('CLI Link: '+error.message);process.exitCode=1; }
