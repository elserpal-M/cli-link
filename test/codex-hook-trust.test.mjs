import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,writeFile,readFile,rm} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {parse,stringify} from "smol-toml";
import {trustCodexHooks} from "../src/codex-hook-trust.mjs";

test("exact owned hooks get native hashes without trusting other sources or enabling disabled hooks", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(),"bridge-hook-trust-"));
  t.after(async()=>{assert.equal(path.dirname(home),path.resolve(os.tmpdir())); await rm(home,{recursive:true,force:true});});
  const record={homeDirectory:home,cwd:home}, file=path.join(home,"config.toml");
  await writeFile(file,stringify({hooks:{state:{owned:{enabled:false},foreign:{trusted_hash:"old"}}},sandbox_mode:"read-only"}));
  const base={handlerType:"command",sourcePath:path.join(home,"hooks.json"),isManaged:false,eventName:"permissionRequest",command:"owned-command",key:"owned",currentHash:"sha256:"+"a".repeat(64)};
  const hooks=[base,{...base,key:"foreign",command:"foreign-command"},{...base,key:"project",sourcePath:path.join(home,"project/hooks.json")},
    {...base,key:"managed",isManaged:true}];
  assert.equal((await trustCodexHooks(record,["owned-command"],{readHooks:async()=>({data:[{cwd:home,hooks,errors:[]}]})})).trusted,1);
  const saved=parse(await readFile(file,"utf8"));
  assert.deepEqual(saved.hooks.state,{owned:{enabled:false,trusted_hash:base.currentHash},foreign:{trusted_hash:"old"}});
  assert.equal(saved.sandbox_mode,"read-only");
  const before=await readFile(file,"utf8");
  for(const changed of [[{...base,currentHash:"invalid"}],[{...base,command:"other"}]]) {
    await assert.rejects(trustCodexHooks(record,["owned-command"],{readHooks:async()=>({data:[{cwd:home,hooks:changed,errors:[]}]})}),{code:"invalid_cli_configuration"});
    assert.equal(await readFile(file,"utf8"),before);
  }
});
