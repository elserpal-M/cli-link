import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { randomUUID } from "node:crypto";

const messages = (await readFile(new URL("../web/recovery-guard.js",import.meta.url),"utf8")).replace(/^export \{[^\n]+\n/gm,"").replace(/^export /gm,"");
const source = (await readFile(new URL("../web/recovery-guard-panel.js",import.meta.url),"utf8")).replace(/^import[^\n]+\n/gm,"").replace(/^export /gm,"");
const clone = value => JSON.parse(JSON.stringify(value));
const walk = node => [node,...node.children.flatMap(walk)];
function documentFixture() {
  const matches = (element,selector) => selector.split(",").some(s => {
    s=s.trim(); const tag=/^[a-z]+/.exec(s)?.[0];
    if(tag && tag!==element.tag) return false;
    for(const part of s.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)) {
      const value=element.getAttribute(part[1]) ?? element[part[1]];
      if(value===undefined || value===null || part[2]!==undefined && String(value)!==part[2]) return false;
    }
    if(s.includes(":checked") && !element.checked || s.includes(":not(:disabled)") && element.disabled) return false;
    return true;
  });
  class Element {
    constructor(tag) { Object.assign(this,{tag,children:[],attributes:{},dataset:{},listeners:new Map(),_text:"",_value:"",disabled:false,hidden:false}); this.classList={toggle(){}}; }
    set textContent(v){this._text=String(v);this.children=[];} get textContent(){return this._text+this.children.map(c=>c.textContent).join("");}
    set value(v){this._value=String(v);} get value(){return this._value;}
    get elements(){return Object.fromEntries(walk(this).filter(e=>e.name).map(e=>[e.name,e]));}
    get options(){return this.children.filter(e=>e.tag==="option");}
    append(...children){for(const c of children){c.parent=this;this.children.push(c);if(this.tag==="select"&&this.children.length===1)this.value=c.value;}}
    replaceChildren(...children){for(const c of this.children)c.parent=null;this.children=[];this._text="";this.append(...children);}
    replaceWith(replacement){if(!this.parent)return;const parent=this.parent,index=parent.children.indexOf(this);parent.children[index]=replacement;replacement.parent=parent;this.parent=null;}
    setAttribute(k,v){this.attributes[k]=String(v);} getAttribute(k){if(k.startsWith("data-"))return this.dataset[k.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]??null;return this.attributes[k]??null;}
    querySelectorAll(selector){return walk(this).slice(1).filter(e=>matches(e,selector));} querySelector(selector){return this.querySelectorAll(selector)[0]??null;}
    contains(child){return walk(this).includes(child);} focus(){document.activeElement=this;}
    addEventListener(name,fn){const list=this.listeners.get(name)??[];list.push(fn);this.listeners.set(name,list);}
    async fire(name){if(this.disabled)return;const event={target:this,preventDefault(){this.defaultPrevented=true;}};let current=this;
      do {for(const fn of current.listeners.get(name)??[])await fn(event);await current["on"+name]?.(event);current=["input","change"].includes(name)?current.parent:null;}while(current);
      await new Promise(setImmediate); await new Promise(setImmediate);
    }
    requestSubmit(){void this.fire("submit");}
    showModal(){this.open=true;} close(){this.open=false;void this.fire("close");} remove(){if(this.parent)this.parent.children=this.parent.children.filter(c=>c!==this);}
  }
  const document={createElement:tag=>new Element(tag),body:new Element("body"),activeElement:null};return document;
}
const defaults={intervalSeconds:1,maxMinutes:0,resumeGoal:true};
const initial=()=>[
  {id:"desktop:one",sessionId:"one",title:"First",client:"codex-desktop",revision:4,enabled:false,settingsSource:"default",baseSettings:{...defaults},effectiveSettings:{...defaults},channel:{id:"a",name:"A"},canEnable:true,canDisable:true,canEdit:true},
  {id:"codex-cli:two",sessionId:"two",title:"Second",client:"codex-cli",revision:8,enabled:true,settingsSource:"custom",baseSettings:{intervalSeconds:9,maxMinutes:15,resumeGoal:false},effectiveSettings:{intervalSeconds:9,maxMinutes:15,resumeGoal:false},channel:{id:"b",name:"B"},canEnable:true,canDisable:true,canEdit:true,restartOnResourceMismatch:true},
];
async function fixture({ errorRules = false, open = {}, channels, rules } = {}) {
  const document=documentFixture(), state={rows:initial(),requests:[],reads:[],policyReads:0,policyRequests:[],readOnly:false,fail:false,policy:{revision:0,defaults:clone(defaults),rules:[],channelsAvailable:true,channels:[{key:"codex:a",id:"a",name:"A"},{key:"codex:b",id:"b",name:"B"}]}};
  if (channels) state.policy.channels = clone(channels);
  if (rules) state.policy.rules = clone(rules);
  state.policy.errorRulesSupported = errorRules;
  const context=vm.createContext({document,Date:class extends Date { static now(){return state.now??Date.now();} },crypto:{randomUUID},readRecoverySessions:async(query,project,client)=>{state.reads.push({query,project,client});const sessions=clone(state.rows.filter(r=>(client==="all"||r.client===client)&&(r.title.includes(query)||r.sessionId===query)));await state.onRead?.({query,project,client});return{sessions,sources:[],truncated:state.truncated??false};},
    readRecoveryPolicy:async()=>{state.policyReads++;return clone(state.policy);},
    setRecoveryPolicy:async input=>{state.policyRequests.push(clone(input));if(state.fail)throw new Error("private");Object.assign(state.policy,clone(input),{revision:state.policy.revision+1});for(const row of state.rows)if(row.settingsSource==="default")row.baseSettings=row.effectiveSettings=clone(state.policy.defaults);const receipt=clone(state.policy);return state.onPolicyReceipt?state.onPolicyReceipt(receipt):receipt;},
    setRecoverySessions:async(input,project)=>{state.requests.push({input:clone(input),project});await state.onSave?.(input);const response={results:input.sessionIds.map(id=>{
      const row=state.rows.find(r=>r.id===id);if(state.fail||row.revision!==input.expectedRevisions[id])return{id,ok:false,code:"revision_conflict"};
      if(input.enabled!==undefined)row.enabled=input.enabled;
      if(input.settingsSource)row.settingsSource=input.settingsSource;
      if(row.settingsSource==="default")row.baseSettings=clone(state.policy.defaults);
      else for(const key of ["intervalSeconds","maxMinutes","resumeGoal","errorRules"])if(input[key]!==undefined)row.baseSettings[key]=input[key];
      row.effectiveSettings=clone(row.baseSettings);row.revision++;
      return{id,ok:true,enabled:row.enabled,revision:row.revision,...(input.continueNow?{continuation:{state:"running",sent:false}}:{})};})};return state.onReceipt?state.onReceipt(response):response;}});
  vm.runInContext(messages+"\n"+source+"\nglobalThis.makeGuard=createRecoveryGuard",context);
  const t=(s,values={})=>s.replace(/\{(\w+)\}/g,(_,k)=>values[k]??"?");
  const guard=context.makeGuard({t,project:()=>"fixture",isReadOnly:()=>state.readOnly});
  guard.open(open);await new Promise(setImmediate);await new Promise(setImmediate);
  const all=()=>walk(document.body), button=text=>all().find(e=>e.tag==="button"&&e.textContent===text), field=name=>all().find(e=>e.name===name);
  const click=async text=>{const b=button(text);assert.ok(b,text);b.focus();await b.fire("click");};
  const edit=async(name,value)=>{const e=field(name);if(e.type==="checkbox")e.checked=value;else e.value=value;await e.fire(e.tag==="select"?"change":"input");};
  return{state,guard,document,all,button,field,click,edit,control:id=>all().find(e=>e.dataset.guardControl===id)};
}

test("the guard shows one actionable Goal notice until native recovery, without suggesting a policy replay", async () => {
  const f = await fixture(), row = f.state.rows[0];
  Object.assign(row, { enabled: true, state: "waiting_for_user", reason: "desktop_policy_rejection" });
  await f.guard.refresh();
  assert.match(f.document.body.textContent, /Request refused by policy/);
  assert.equal(f.button("Reconnect and continue"), undefined);
  Object.assign(row, { goalStatus: "blocked", goalReason: "policy_rejection" });
  for (const state of ["waiting_for_user", "running", "watching"]) {
    row.state = state;
    if (state !== "waiting_for_user") row.reason = null;
    await f.guard.refresh();
    assert.equal(f.document.body.textContent.match(/Goal blocked/g)?.length, 1);
    assert.match(f.document.body.textContent, /after a policy refusal/);
    assert.equal(f.button("Reconnect and continue"), undefined);
  }
  delete row.goalReason;
  await f.guard.refresh();
  assert.match(f.document.body.textContent, /Goal blocked\. Review the conversation/);
  assert.doesNotMatch(f.document.body.textContent, /policy refusal/);
  row.state = "waiting_for_retry";
  await f.guard.refresh();
  assert.doesNotMatch(f.document.body.textContent, /Goal blocked/);
  row.state = "watching"; delete row.goalStatus;
  f.state.now = Date.now() + 6000;
  await f.guard.refresh({ passive: true });
  assert.doesNotMatch(f.document.body.textContent, /Goal blocked|policy refusal/);
  assert.deepEqual(f.state.requests, []);
});

test("switches submit only the selected window and revision and keep focus and row order",async()=>{
 const f=await fixture(),before=f.all().filter(e=>e.dataset.window).map(e=>e.dataset.window);
 const c=f.control("desktop:one");c.focus();c.checked=true;await c.fire("change");
 assert.deepEqual(f.state.requests,[{project:"fixture",input:{sessionIds:["desktop:one"],expectedRevisions:{"desktop:one":4},enabled:true}}]);
 assert.deepEqual(f.all().filter(e=>e.dataset.window).map(e=>e.dataset.window),before);
 assert.equal(f.document.activeElement.dataset.guardControl,"desktop:one");
});
test("editing a disabled window saves an override without enabling it; cancel and restore defaults are draft-only",async()=>{
 const f=await fixture();await f.click("First");await f.edit("intervalSeconds",7);await f.click("Cancel");assert.equal(f.state.requests.length,0);
 await f.click("First");await f.edit("intervalSeconds",7);await f.click("Save");
 assert.equal(f.state.requests[0].input.enabled,undefined);assert.equal(f.state.requests[0].input.settingsSource,"custom");assert.equal(f.state.rows[0].enabled,false);
 await f.click("First");await f.click("Restore defaults");await f.click("Cancel");assert.equal(f.state.rows[0].settingsSource,"custom");
 await f.click("First");await f.click("Restore defaults");await f.click("Save");
 assert.equal(f.state.rows[0].settingsSource,"default");assert.equal(f.state.requests[1].input.intervalSeconds,undefined);assert.equal(f.state.rows[0].enabled,false);
});
test("default changes affect followers only, use explicit unlimited mode, and do not change guard switches",async()=>{
 const f=await fixture();await f.click("Default settings");await f.edit("intervalUnit","60");await f.edit("intervalSeconds",3);await f.edit("deadlineUnit","minutes");await f.edit("maxMinutes",30);await f.click("Save");
 assert.deepEqual(f.state.policyRequests[0],{expectedRevision:0,defaults:{intervalSeconds:180,maxMinutes:30,resumeGoal:true}});
 assert.equal(f.state.rows[0].baseSettings.intervalSeconds,180);assert.equal(f.state.rows[1].baseSettings.intervalSeconds,9);assert.equal(f.state.rows[0].enabled,false);
 await f.click("Default settings");await f.edit("deadlineUnit","unlimited");await f.click("Save");assert.equal(f.state.policy.defaults.maxMinutes,0);
});
test("rule edits use real channel keys and never send a channel switch or enable a window",async()=>{
 const f=await fixture();await f.click("Channel rules");await f.click("Add rule");
 const choice=f.all().find(e=>e.name==="channelKey"&&e.value==="codex:a");choice.checked=true;await choice.fire("change");
 await f.edit("intervalSeconds",180);await f.edit("disableGoal",true);await f.click("Save");
 assert.deepEqual(f.state.policyRequests[0].rules[0].channelKeys,["codex:a"]);assert.equal(f.state.requests.length,0);
 await f.click("Add rule");assert.equal(f.all().find(e=>e.name==="channelKey"&&e.value==="codex:a").disabled,true);
});
test("channel picker separates clients and keeps hidden selections through search and save", async () => {
  const channels = [
    { key: "codex:same-id", id: "same-id", name: "Same name" },
    { key: "claude:same-id", id: "same-id", name: "Same name" },
    { key: "antigravity:account", id: "account", name: "Account" },
  ];
  const f = await fixture({ channels, open: { client: "codex-desktop", tab: "rules" } });
  await f.click("Add rule");
  const choice = key => f.all().find(e => e.name === "channelKey" && e.value === key);
  const view = type => f.all().find(e => e.dataset.channelView === type);
  assert.equal(choice("codex:same-id").parent.hidden, false);
  assert.equal(choice("claude:same-id").parent.hidden, true);
  choice("codex:same-id").checked = true; await choice("codex:same-id").fire("change");
  await view("claude").fire("click");
  assert.equal(choice("codex:same-id").parent.hidden, true);
  assert.equal(choice("claude:same-id").parent.hidden, false);
  await f.edit("channelSearch", "no match");
  assert.equal(choice("claude:same-id").parent.hidden, true);
  await f.edit("channelSearch", "SAME NAME");
  choice("claude:same-id").checked = true; await choice("claude:same-id").fire("change");
  await view("selected").fire("click");
  assert.equal(f.field("channelSearch").value, "");
  assert.equal(view("selected").textContent, "Selected (2)");
  assert.equal(choice("codex:same-id").parent.hidden, false);
  assert.equal(choice("claude:same-id").parent.hidden, false);
  assert.match(choice("claude:same-id").parent.textContent, /Claude Code/);
  await view("antigravity").fire("click"); await f.click("Save");
  assert.deepEqual(f.state.policyRequests[0].rules[0].channelKeys, ["codex:same-id", "claude:same-id"]);
  assert.match(f.document.body.textContent, /Codex · Same name \/ Claude Code · Same name/);
  assert.equal(f.state.requests.length, 0);
});
test("channel picker preserves unavailable selections and distinguishes duplicate names within a client", async () => {
  const rules = [{ id: "existing", channelKeys: ["claude:missing"], enabled: true, intervalSeconds: 180, maxMinutes: 30, disableGoal: true },
    { id: "owned", channelKeys: ["codex:one"], enabled: true, intervalSeconds: 60, maxMinutes: 30, disableGoal: false }];
  const channels = [{ key: "codex:one", id: "one", name: "Duplicate" }, { key: "codex:two", id: "two", name: "Duplicate" }];
  const f = await fixture({ channels, rules, open: { tab: "rules" } });
  await f.control("rule:existing").fire("click");
  const choice = key => f.all().find(e => e.name === "channelKey" && e.value === key);
  assert.equal(choice("claude:missing").checked, true); assert.equal(choice("claude:missing").parent.hidden, false);
  await f.all().find(e => e.dataset.channelView === "codex").fire("click");
  assert.equal(choice("codex:one").disabled, true);
  assert.match(choice("codex:one").parent.textContent, /one/); assert.match(choice("codex:two").parent.textContent, /two/);
  choice("codex:two").checked = true; await choice("codex:two").fire("change");
  f.state.fail = true; await f.click("Save");
  assert.equal(choice("codex:one").disabled, true); assert.equal(choice("codex:two").checked, true);
  f.state.fail = false; await f.click("Save");
  assert.deepEqual(f.state.policy.rules[0].channelKeys, ["codex:two", "claude:missing"]);
  assert.deepEqual(f.state.policy.rules[1], rules[1]);
});
test("selected-channel review can remove one client's channel without removing its namesake", async () => {
  const channels = ["codex", "claude"].map(type => ({ key: type + ":a", id: "a", name: "A" }));
  const rules = [{ id: "both", channelKeys: ["codex:a", "claude:a"], enabled: true, intervalSeconds: 180, maxMinutes: 30, disableGoal: false }];
  const f = await fixture({ channels, rules, open: { tab: "rules" } }); await f.control("rule:both").fire("click");
  const view = f.all().find(e => e.dataset.channelView === "selected"); await view.fire("click");
  const first = f.all().find(e => e.name === "channelKey" && e.value === "codex:a");
  first.checked = false; await first.fire("change");
  assert.equal(first.parent.hidden, true); assert.equal(view.textContent, "Selected (1)");
  await f.click("Save"); assert.deepEqual(f.state.policy.rules[0].channelKeys, ["claude:a"]);
});
test("failed saves retain draft without leaking private errors; readonly permits no writes",async()=>{
 const f=await fixture();await f.click("First");await f.edit("intervalSeconds",45);f.state.fail=true;await f.click("Save");assert.equal(f.field("intervalSeconds").value,"45");assert.equal(f.button("Save").disabled,false);
 assert.doesNotMatch(f.document.body.textContent,/private/);await f.click("Cancel");f.state.readOnly=true;await f.guard.refresh();assert.equal(f.control("desktop:one").disabled,true);assert.equal(f.button("Default settings").disabled,true);
});
test("reconnect remains explicit and a pending save prevents duplicate actions and closing",async()=>{
 const f=await fixture();Object.assign(f.state.rows[0],{enabled:true,state:"paused"});await f.guard.refresh();
 let release;f.state.onSave=()=>new Promise(resolve=>{release=resolve;});
 const pending=f.click("Reconnect and continue");await new Promise(setImmediate);
 assert.equal(f.control("desktop:one").disabled,true);assert.equal(f.button("×").disabled,true);release();await pending;
 assert.equal(f.state.requests.length,1);assert.equal(f.state.requests[0].input.continueNow,true);
});

test("different window switches save concurrently, keep confirmed values, and update only their own rows", async () => {
  const f = await fixture(), releases = new Map(), second = f.control("codex-cli:two");
  f.state.onSave = input => new Promise(resolve => releases.set(input.sessionIds[0], resolve));
  const first = f.control("desktop:one"); first.focus(); first.checked = true;
  const firstSave = first.fire("change"); await new Promise(setImmediate);
  assert.equal(f.control("desktop:one").checked, false, "the switch waits for the service receipt");
  assert.equal(f.control("desktop:one").disabled, true);
  assert.equal(f.control("codex-cli:two"), second, "another row is not replaced");
  assert.equal(second.disabled, false);
  await f.control("desktop:one").fire("change");
  assert.equal(f.state.requests.length, 1, "the same row cannot submit twice");
  second.focus(); second.checked = false;
  const secondSave = second.fire("change"); await new Promise(setImmediate);
  assert.equal(f.state.requests.length, 2);
  assert.equal(f.button("Default settings").disabled, true);
  assert.equal(f.button("Refresh").disabled, true);
  assert.equal(f.button("×").disabled, true);
  f.state.now = Date.now() + 6000;
  await f.guard.refresh({ passive: true }); await f.guard.refresh();
  assert.equal(f.state.reads.length, 1, "catalog reads wait until active row saves finish");
  releases.get("desktop:one")(); await firstSave;
  assert.equal(f.control("desktop:one").checked, true);
  assert.equal(f.control("desktop:one").disabled, false);
  assert.equal(f.control("codex-cli:two").disabled, true);
  releases.get("codex-cli:two")(); await secondSave;
  assert.equal(f.control("codex-cli:two").checked, false);
  assert.equal(f.button("Default settings").disabled, false);
  assert.equal(f.button("Refresh").disabled, false);
  assert.equal(f.button("×").disabled, false);
  assert.equal(f.state.reads.length, 1);
  assert.equal(f.state.policyReads, 1, "row saves do not reload the catalog or policy");
  f.state.onSave = null;
  const again = f.control("desktop:one"); again.checked = false; await again.fire("change");
  assert.equal(f.state.requests.at(-1).input.expectedRevisions["desktop:one"], 5, "the next write uses the confirmed revision");
});

test("an older catalog read cannot replace a window's confirmed write", async () => {
  const f = await fixture(); let release;
  f.state.onRead = () => new Promise(resolve => { release = resolve; });
  const oldRead = f.guard.refresh(); await new Promise(setImmediate);
  const first = f.control("desktop:one"); first.checked = true; await first.fire("change");
  assert.equal(f.control("desktop:one").checked, true);
  release(); await oldRead;
  assert.equal(f.control("desktop:one").checked, true, "the stale read is discarded");
  f.state.onRead = null;
  const again = f.control("desktop:one"); again.checked = false; await again.fire("change");
  assert.equal(f.state.requests.at(-1).input.expectedRevisions["desktop:one"], 5);
});

test("conflicted rows wait for successful explicit readback while other windows remain usable", async () => {
  const f = await fixture(); f.state.rows[0].revision = 5;
  const first = f.control("desktop:one"); first.checked = true; await first.fire("change");
  assert.equal(f.control("desktop:one").disabled, true);
  assert.equal(f.control("desktop:one").checked, false);
  assert.equal(f.control("codex-cli:two").disabled, false);
  assert.match(f.document.body.textContent, /Settings changed/);
  f.state.now = Date.now() + 6000;
  await f.guard.refresh({ passive: true });
  assert.equal(f.state.reads.length, 1, "passive refresh does not clear a conflict");
  f.state.onRead = () => { throw Error("private read detail"); };
  await f.guard.refresh();
  assert.equal(f.control("desktop:one").disabled, true, "failed readback does not unlock the row");
  assert.equal(f.state.requests.length, 1, "there is no automatic retry");
  f.state.onRead = null; await f.guard.refresh();
  assert.equal(f.control("desktop:one").disabled, false);
  const again = f.control("desktop:one"); again.checked = true; await again.fire("change");
  assert.equal(f.state.requests.at(-1).input.expectedRevisions["desktop:one"], 5);
  assert.doesNotMatch(f.document.body.textContent, /private read detail/);
});

test("missing or incomplete receipts keep the old value until explicit readback confirms the applied change", async () => {
  for (const receipt of [() => ({ results: [] }), response => ({ results: response.results.map(({ revision, ...value }) => value) })]) {
    const f = await fixture(); f.state.onReceipt = receipt;
    const first = f.control("desktop:one"); first.checked = true; await first.fire("change");
    assert.equal(f.state.rows[0].enabled, true, "the server did apply the change");
    assert.equal(f.control("desktop:one").checked, false);
    assert.equal(f.control("desktop:one").disabled, true);
    assert.match(f.document.body.textContent, /Recovery settings could not be saved/);
    assert.equal(f.state.requests.length, 1);
    await f.guard.refresh();
    assert.equal(f.control("desktop:one").checked, true);
    assert.equal(f.control("desktop:one").disabled, false);
    assert.equal(f.state.requests.length, 1, "readback does not resubmit an uncertain write");
  }
});

test("transport uncertainty and unsuccessful continuation remain visible without exposing private errors", async () => {
  const f = await fixture();
  f.state.onSave = () => { Object.assign(f.state.rows[0], { enabled: true, revision: 5 }); throw Error("private transport detail"); };
  const first = f.control("desktop:one"); first.checked = true; await first.fire("change");
  assert.equal(f.control("desktop:one").disabled, true);
  assert.equal(f.control("desktop:one").checked, false);
  assert.doesNotMatch(f.document.body.textContent, /private transport detail/);
  f.state.onSave = null; Object.assign(f.state.rows[0], { state: "paused" }); await f.guard.refresh();
  f.state.onReceipt = response => ({ results: response.results.map(value => ({ ...value, ok: false, code: "desktop_continuation_changed", continuation: { code: "desktop_continuation_changed" } })) });
  await f.click("Reconnect and continue");
  assert.equal(f.control("desktop:one").checked, true, "a confirmed enabled field is preserved even when continuation fails");
  assert.equal(f.control("desktop:one").disabled, true);
  assert.match(f.document.body.textContent, /conversation changed or is not ready/);
  assert.equal(f.state.requests.length, 2);
  await f.guard.refresh();
  assert.equal(f.control("desktop:one").disabled, false);
});

test("single-window saves preserve the detail search, client filter, and project scope", async () => {
  const f = await fixture({ open: { search: "Second", client: "codex-cli", project: "other" } });
  assert.deepEqual(f.state.reads, [{ query: "Second", client: "codex-cli", project: "other" }]);
  const second = f.control("codex-cli:two"); second.checked = false; await second.fire("change");
  assert.deepEqual(f.all().filter(element => element.dataset.window).map(element => element.dataset.window), ["codex-cli:two"]);
  assert.equal(f.state.requests[0].project, "other");
  assert.equal(f.state.reads.length, 1);
  assert.equal(f.state.rows[0].enabled, false);
});

test("global edits wait for active row saves and reuse their confirmed policy without reloading hidden windows", async () => {
  const f = await fixture(); let release;
  f.state.onSave = () => new Promise(resolve => { release = resolve; });
  const first = f.control("desktop:one"); first.checked = true;
  const saving = first.fire("change"); await new Promise(setImmediate);
  await f.click("Default settings");
  assert.equal(f.field("intervalSeconds"), undefined);
  await f.click("Channel rules");
  assert.equal(f.button("Add rule").disabled, true);
  release(); await saving;
  assert.equal(f.button("Add rule").disabled, false);
  await f.click("Default settings"); await f.edit("intervalSeconds", 12); await f.click("Save");
  assert.equal(f.state.policyRequests.length, 1);
  assert.equal(f.state.reads.length, 1);
  assert.equal(f.state.policyReads, 1);
  await f.click("Windows");
  assert.equal(f.state.reads.length, 2, "the affected window summaries refresh when their tab is opened");
  assert.equal(f.state.policyReads, 1, "the write returned the new policy revision");
});

test("a saved window editor unlocks immediately while only its effective settings are read back", async () => {
  const f = await fixture(); let release;
  await f.click("First"); await f.edit("intervalSeconds", 12);
  f.state.onRead = () => new Promise(resolve => { release = resolve; });
  await f.click("Save");
  assert.deepEqual(f.state.reads, [{ query: "", project: "fixture", client: "all" },
    { query: "one", project: "fixture", client: "codex-desktop" }]);
  assert.equal(f.state.policyReads, 1);
  assert.equal(f.field("intervalSeconds"), undefined, "confirmed save returns from the editor without waiting for discovery");
  assert.equal(f.button("×").disabled, false);
  assert.equal(f.button("Default settings").disabled, false);
  assert.equal(f.control("edit:desktop:one").disabled, true, "do not reopen an editor with old effective settings");
  assert.equal(f.control("codex-cli:two").disabled, false, "another window stays usable");
  release(); await new Promise(setImmediate); await new Promise(setImmediate);
  assert.equal(f.control("edit:desktop:one").disabled, false);
  await f.click("First"); assert.equal(f.field("intervalSeconds").value, "12");
});

test("slow post-policy summaries cannot lock the dialog or replace a newer policy", async () => {
  const f = await fixture(); let release;
  f.state.onRead = () => new Promise(resolve => { release = resolve; });
  await f.click("Default settings"); await f.edit("intervalSeconds", 12); await f.click("Save");
  assert.equal(f.button("×").disabled, false); assert.equal(f.state.policyReads, 1);
  assert.equal(f.control("edit:desktop:one").disabled, true);
  await f.click("Default settings"); assert.equal(f.field("intervalSeconds").value, "12");
  await f.edit("intervalSeconds", 19);
  const oldRelease = release;
  await f.click("Save");
  assert.equal(f.state.policyRequests[1].expectedRevision, 1);
  oldRelease(); await new Promise(setImmediate);
  assert.equal(f.control("edit:desktop:one").disabled, true, "older summaries cannot unlock a stale editor");
  release(); await new Promise(setImmediate); await new Promise(setImmediate);
  await f.click("First"); assert.equal(f.field("intervalSeconds").value, "19");
});

test("late window settings cannot overwrite a newer switch receipt or a refreshed catalog", async () => {
  const f = await fixture(), releases = [];
  await f.click("First"); await f.edit("intervalSeconds", 12);
  f.state.onRead = () => new Promise(resolve => releases.push(resolve));
  await f.click("Save");
  const toggle = f.control("desktop:one"); toggle.checked = true; await toggle.fire("change");
  releases[0](); await new Promise(setImmediate);
  assert.equal(f.control("desktop:one").checked, true);
  assert.equal(f.control("edit:desktop:one").disabled, true);
  f.state.onRead = null;
  Object.assign(f.state.rows[0], { state: "paused", reason: "desktop_rate_limit_limit" });
  await f.guard.refresh();
  const current = f.control("edit:desktop:one").parent;
  releases[1](); await new Promise(setImmediate);
  assert.equal(f.control("edit:desktop:one").parent, current, "an older read must not replace the freshly discovered row");
  assert.ok(f.button("Reconnect and continue"));
  assert.equal(f.state.requests.length, 2);
});

test("failed settings readback keeps the confirmed write and permits closing without a retry", async () => {
  const f = await fixture();
  await f.click("First"); await f.edit("intervalSeconds", 12);
  f.state.onRead = () => { throw Error("private discovery failure"); };
  await f.click("Save");
  assert.equal(f.state.rows[0].baseSettings.intervalSeconds, 12);
  assert.match(f.document.body.textContent, /Settings saved/);
  assert.doesNotMatch(f.document.body.textContent, /private|could not be saved/);
  assert.equal(f.button("×").disabled, false);
  assert.equal(f.control("codex-cli:two").disabled, false);
  await f.click("×");
  assert.equal(f.state.requests.length, 1);
});

test("policy-only entry loads no history and incomplete save receipts keep the draft", async () => {
  const f = await fixture({ open: { tab: "rules" } });
  assert.equal(f.state.reads.length, 0); assert.equal(f.state.policyReads, 1);
  await f.click("Default settings"); await f.edit("intervalSeconds", 21);
  f.state.onPolicyReceipt = () => undefined;
  await f.click("Save");
  assert.equal(f.field("intervalSeconds").value, "21");
  assert.match(f.document.body.textContent, /could not be saved/);
  assert.equal(f.state.reads.length, 0);
});

test("bulk defaults include disabled overrides, allow exceptions, and report a concurrent edit", async () => {
  const f = await fixture();
  const sample = f.state.rows[1];
  const add = (suffix, fields = {}) => f.state.rows.push({ ...sample, id: "codex-cli:" + suffix, title: "Second " + suffix, ...fields });
  add("keep"); add("changed"); add("off", { enabled: false }); add("inherited", { settingsSource: "default" });
  add("locked", { canEdit: false }); add("archived", { archived: true }); add("other", { title: "Another" });
  f.state.truncated = true;
  const search = f.all().find(e => e.type === "search"); search.value = "Second"; await search.fire("input");
  assert.equal(f.control("bulk").disabled, true);
  await f.click("Refresh"); await f.click("Restore defaults in this list (4)");
  assert.match(f.document.body.textContent, /Recent matches only/);
  await f.click("Cancel"); assert.equal(f.state.requests.length, 0);
  await f.click("Restore defaults in this list (4)");
  const keep = f.all().find(e => e.tag === "input" && e.value === "codex-cli:keep"); keep.checked = false; await keep.fire("change");
  f.state.rows.find(r => r.id === "codex-cli:changed").revision++;
  await f.click("Use defaults for 3 windows");
  assert.deepEqual(f.state.requests.map(r => r.input), [{ sessionIds: [sample.id, "codex-cli:changed", "codex-cli:off"], expectedRevisions: { [sample.id]: 8, "codex-cli:changed": 8, "codex-cli:off": 8 }, settingsSource: "default" }]);
  assert.match(f.document.body.textContent, /2 now use defaults · 1 failed/);
  assert.equal(f.state.rows.find(r => r.id === "codex-cli:off").settingsSource, "default");
  assert.equal(f.state.rows.find(r => r.id === "codex-cli:off").enabled, false);
  assert.equal(f.state.rows.find(r => r.id === "codex-cli:changed").settingsSource, "custom");
  assert.ok(f.control("edit:codex-cli:changed").parent.textContent.includes("Settings changed"));
  assert.equal(f.state.policyRequests.length, 0);
});

test("an automatically paused guard can restore defaults and explicitly resume without an immediate Continue", async () => {
  const f = await fixture(), row = f.state.rows[0];
  Object.assign(row, { settingsSource: "custom", state: "paused", reason: "desktop_rate_limit_limit" });
  const search = f.all().find(e => e.type === "search"); search.value = "First"; await search.fire("input");
  await f.click("Refresh"); await f.click("Restore defaults in this list (1)"); await f.click("Use defaults for 1 windows");
  assert.equal(row.settingsSource, "default"); assert.equal(row.enabled, false);
  assert.deepEqual(row.effectiveSettings, defaults);
  await f.click("Resume recovery");
  assert.deepEqual(f.state.requests.at(-1).input, { sessionIds: [row.id], expectedRevisions: { [row.id]: 5 }, enabled: true });
  Object.assign(row, { enabled: false, state: "disabled", reason: null }); await f.guard.refresh();
  assert.equal(f.button("Resume recovery"), undefined, "a manually disabled guard is not presented as an automatic pause");
});

test("bulk defaults split at the service limit and stop when delivery is uncertain", async () => {
  const f = await fixture();
  const sample = f.state.rows[1];
  f.state.rows = Array.from({ length: 45 }, (_, i) => ({ ...sample, id: "codex-cli:" + i, title: "Window " + i }));
  await f.guard.refresh(); await f.click("Restore defaults in this list (45)");
  f.state.onSave = () => { if (f.state.requests.length === 2) throw Error("private transport detail"); };
  await f.click("Use defaults for 45 windows");
  assert.deepEqual(f.state.requests.map(r => r.input.sessionIds.length), [20, 20]);
  assert.equal(f.state.rows.filter(r => r.settingsSource === "default").length, 20);
  assert.match(f.document.body.textContent, /20 now use defaults · 20 unconfirmed · 5 not sent/);
  assert.doesNotMatch(f.document.body.textContent, /private transport detail/);
});

test("App uses the shared window editor and bulk defaults without unsupported Goal or error controls", async () => {
  const f = await fixture(), row = { ...f.state.rows[0], id: "antigravity-app:sample:chat", sessionId: "chat",
    title: "App conversation", client: "antigravity-app", channel: null, channelSupported: false };
  f.state.rows = [row]; await f.guard.refresh();
  assert.doesNotMatch(f.document.body.textContent, /Channel unconfirmed/);
  await f.click("App conversation");
  assert.equal(f.field("resumeGoal"), undefined); assert.equal(f.field("retryableErrors"), undefined);
  await f.edit("intervalUnit", "60"); await f.edit("intervalSeconds", 3); await f.edit("deadlineUnit", "minutes"); await f.edit("maxMinutes", 30);
  await f.click("Save");
  assert.deepEqual(f.state.requests[0].input, { sessionIds: [row.id], expectedRevisions: { [row.id]: 4 },
    settingsSource: "custom", intervalSeconds: 180, maxMinutes: 30 });
  assert.equal(row.enabled, false);
  await f.click("Restore defaults in this list (1)"); await f.click("Use defaults for 1 windows");
  assert.equal(row.settingsSource, "default"); assert.equal(row.enabled, false);
});

test("an entirely unconfirmed bulk save reads back before allowing another change", async () => {
  const f = await fixture();
  f.state.rows = [f.state.rows[1]]; await f.guard.refresh();
  await f.click("Restore defaults in this list (1)");
  let release;
  f.state.onReceipt = () => ({ results: [] });
  f.state.onRead = () => new Promise(resolve => { release = resolve; });
  await f.click("Use defaults for 1 windows");
  assert.match(f.document.body.textContent, /1 unconfirmed/);
  assert.equal(f.control("codex-cli:two").disabled, true);
  assert.equal(f.control("bulk").disabled, true);
  assert.equal(f.button("×").disabled, false);
  assert.equal(typeof release, "function", "uncertainty triggers readback even with no confirmed saves");
  release(); await new Promise(setImmediate); await new Promise(setImmediate);
  assert.equal(f.control("codex-cli:two").disabled, false);
  assert.equal(f.state.requests.length, 1, "readback never repeats the write");
});

test("Escape and close return one guard level and retain list position without saving a draft", async () => {
  for (const action of ["cancel", "close-button"]) {
    const f = await fixture(), dialog = f.all().find(e => e.tag === "dialog"), body = f.all().find(e => e.className === "gp-body");
    body.scrollTop = 240;
    await f.click("Second"); await f.edit("intervalSeconds", 25);
    if (action === "cancel") await dialog.fire("cancel"); else await f.click("×");
    assert.equal(dialog.open, true);
    assert.equal(f.field("intervalSeconds"), undefined);
    assert.equal(body.scrollTop, 240);
    assert.equal(f.document.activeElement.dataset.guardControl, "edit:codex-cli:two");
    assert.equal(f.state.requests.length, 0);
    if (action === "cancel") await dialog.fire("cancel"); else await f.click("×");
    assert.equal(dialog.open, false);
  }
});

test("default error choices preserve disabled custom phrases and do not enable windows", async () => {
  const f = await fixture({ errorRules: true });
  await f.click("Default settings"); await f.click("Clear all"); await f.edit("retryBuiltin-rate_limit", true);
  await f.click("Add error");
  const text = f.all().find(e => e.getAttribute("aria-label") === "Error text");
  text.value = "temporary relay overload"; await text.fire("input");
  const enabled = f.all().find(e => e.getAttribute("aria-label") === "Enable custom error");
  enabled.checked = false; await enabled.fire("change");
  await f.click("Save");
  assert.deepEqual(f.state.policyRequests[0].defaults.errorRules, { builtin: ["rate_limit"], custom: [{ text: "temporary relay overload", enabled: false }] });
  assert.equal(f.state.requests.length, 0);
  await f.click("Default settings");
  assert.equal(f.all().find(e => e.getAttribute("aria-label") === "Error text").value, "temporary relay overload");
  assert.equal(f.all().find(e => e.getAttribute("aria-label") === "Enable custom error").checked, false);
});

test("window error edits override defaults only on save and restore defaults without sending an override", async () => {
  const f = await fixture({ errorRules: true });
  f.state.policy.defaults.errorRules = { builtin: ["rate_limit"], custom: [{ text: "saved phrase", enabled: false }] };
  f.state.rows[0].baseSettings = clone(f.state.policy.defaults); await f.guard.refresh();
  await f.click("First"); await f.click("Select all"); await f.click("Cancel");
  assert.equal(f.state.requests.length, 0);
  await f.click("First"); await f.edit("retryBuiltin-rate_limit", false); await f.click("Save");
  assert.deepEqual(f.state.requests[0].input.errorRules, { builtin: [], custom: [{ text: "saved phrase", enabled: false }] });
  assert.equal(f.state.requests[0].input.settingsSource, "custom"); assert.equal(f.state.requests[0].input.enabled, undefined);
  await f.click("First"); await f.click("Restore defaults"); await f.click("Save");
  assert.equal(f.state.requests[1].input.settingsSource, "default");
  assert.equal(f.state.requests[1].input.errorRules, undefined);
  assert.equal(f.state.rows[0].enabled, false);
});

test("all clients use the same supported error editor without adding Goal to CLI or agy App", async () => {
  for (const client of ["claude", "codex-cli", "antigravity", "codex-desktop", "antigravity-app"]) {
    const f = await fixture({ errorRules: true }); f.state.rows[0].client = client; await f.guard.refresh();
    await f.click("First");
    const supportsFallback = ["claude", "codex-cli"].includes(client);
    assert.equal(f.all().filter(e => e.name?.startsWith("retryBuiltin-")).length, supportsFallback ? 7 : 6);
    assert.equal(Boolean(f.field("retryBuiltin-quota")), supportsFallback);
    assert.equal(Boolean(f.field("resumeGoal")), client === "codex-desktop");
    await f.click("Clear all"); await f.click("Save");
    assert.deepEqual(f.state.requests[0].input.errorRules, { builtin: [], custom: [] });
    assert.equal(f.state.requests[0].input.enabled, undefined);
  }
});

test("custom rows can be removed and duplicate phrases do not save", async () => {
  const f = await fixture({ errorRules: true }); await f.click("Default settings");
  for (const phrase of ["Shared Error", "shared error"]) {
    await f.click("Add error"); const fields = f.all().filter(e => e.getAttribute("aria-label") === "Error text");
    fields.at(-1).value = phrase; await fields.at(-1).fire("input");
  }
  await f.click("Save"); assert.equal(f.state.policyRequests.length, 0);
  assert.match(f.document.body.textContent, /This error is already listed/);
  const remove = f.all().filter(e => e.getAttribute("aria-label") === "Remove error").at(-1); await remove.fire("click");
  await f.click("Save"); assert.deepEqual(f.state.policyRequests[0].defaults.errorRules.custom, [{ text: "Shared Error", enabled: true }]);
});

test("channel error restrictions are optional and retain selected classes on edit", async () => {
  const f = await fixture({ errorRules: true }); await f.click("Channel rules"); await f.click("Add rule");
  const channel = f.all().find(e => e.name === "channelKey" && e.value === "codex:a"); channel.checked = true;
  await f.edit("limitErrors", true); await f.click("Clear all"); await f.edit("retryBuiltin-rate_limit", true); await f.click("Save");
  assert.deepEqual(f.state.policyRequests[0].rules[0].errorRules, { builtin: ["rate_limit"], custom: [] });
  await f.click("Edit rule"); await f.edit("limitErrors", false); await f.click("Save");
  assert.equal(f.state.policyRequests[1].rules[0].errorRules, undefined);
});

test("Codex keeps the explicit fresh-session opt-out while editing error categories", async () => {
  const f = await fixture({ errorRules: true }); f.state.rows[0].client = "codex-cli"; f.state.rows[0].restartOnResourceMismatch = false;
  await f.guard.refresh(); await f.click("First"); assert.equal(f.field("restartOnResourceMismatch").checked, false);
  await f.click("Clear all"); await f.click("Save"); assert.equal(f.state.requests[0].input.restartOnResourceMismatch, false);
});

test("shared fallback edits save one ordered list and leave windows and their channels alone", async () => {
  const f = await fixture(), before = clone(f.state.rows);
  f.state.policy.channels = [
    { key: "codex:a", id: "a", name: "A", agentType: "codex", fallbackAvailable: true },
    { key: "codex:b", id: "b", name: "B", agentType: "codex", fallbackAvailable: true },
    { key: "claude:c", id: "c", name: "C", agentType: "claude", fallbackAvailable: true },
    { key: "antigravity:d", id: "d", name: "D", agentType: "antigravity", fallbackAvailable: false },
  ];
  f.state.policy.fallbackChannelKeys = ["codex:a"];
  await f.guard.refresh(); await f.click("Auto-switch channels");
  const select = () => f.all().find(e => e.tag === "select" && e.getAttribute("aria-label") === "Add channel");
  assert.deepEqual(select().options.map(e => e.value), ["codex:b", "claude:c"]);
  select().value = "claude:c"; await f.click("Add channel");
  const row = f.all().find(e => e.className === "gp-row gp-fallback-row" && e.children.some(child => child.className === "gp-main" && child.textContent === "C"));
  await row.children.find(e => e.tag === "button" && e.textContent === "Move up").fire("click");
  assert.deepEqual(f.state.policy.fallbackChannelKeys, ["codex:a"], "the list stays a draft until Save");
  assert.equal(f.state.requests.length, 0); await f.click("Save");
  assert.deepEqual(f.state.policyRequests, [{ expectedRevision: 0, fallbackChannelKeys: ["claude:c", "codex:a"] }]);
  assert.deepEqual(f.state.rows, before);
  assert.equal(f.button("Save").disabled, true);
  await f.click("Remove"); await f.click("Save");
  assert.deepEqual(f.state.policy.fallbackChannelKeys, ["codex:a"]);
});

test("shared fallback retains failed edits and readonly prevents list changes", async () => {
  const f = await fixture();
  f.state.policy.channels[0].fallbackAvailable = true;
  await f.guard.refresh(); await f.click("Auto-switch channels"); await f.click("Add channel");
  f.state.fail = true; await f.click("Save");
  assert.equal(f.button("Save").disabled, false);
  assert.match(f.document.body.textContent, /Recovery settings could not be saved/);
  assert.doesNotMatch(f.document.body.textContent, /private/);
  f.state.fail = false; await f.click("Save");
  assert.deepEqual(f.state.policy.fallbackChannelKeys, ["codex:a"]);
  f.state.readOnly = true; await f.guard.refresh();
  assert.equal(f.button("Remove").disabled, true); assert.equal(f.button("Save").disabled, true);
});
