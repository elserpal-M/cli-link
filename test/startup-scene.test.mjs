// Loading and preference contracts retained from the approved preview.
import fs from "node:fs/promises";
import vm from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";
const app = await fs.readFile(new URL("../web/app.js", import.meta.url), "utf8");
const appearance = await fs.readFile(new URL("../web/appearance.js", import.meta.url), "utf8");
const lunar = await fs.readFile(new URL("../web/lunar.css", import.meta.url), "utf8");
const html = await fs.readFile(new URL("../web/index.html", import.meta.url), "utf8");
const refresh = app.slice(app.indexOf('let launchEndTimer ='), app.indexOf('function setView('));
assert.ok(refresh.includes('function refresh('));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a,b) => { resolve=a; reject=b; });
  return { promise, resolve, reject };
}
function setup({ client='desktop', enabled=false, reduced=false } = {}) {
  const waits = Object.fromEntries(['partial','snapshot','panel','cli','updates','history','guard'].map(k => [k,deferred()]));
  const seen = { shown:false, errors:0, animations:[], progress:[] };
  const scene = {
    remove:()=>{seen.shown=true;},
    animate:(keyframes,options)=>seen.animations.push({keyframes,options}),
    setAttribute:(name,value)=>{if(name==='aria-valuenow')seen.progress.push(Number(value));},
  };
  let now=0, next=0;
  const timers = new Map();
  const state = {client,view:'terminals',data:null,loading:null,detailOpen:false};
  const panel = {loaded:false,load:()=>waits.panel.promise.then(value=>{panel.loaded=true;return value;})};
  const context = {
    state,panel,AbortController,Promise,recordReadTimer:null,performance:{now:()=>now},
    document:{documentElement:{dataset:{launchAnimation:String(enabled),initialView:'loading'}},getElementById:id=>id==='launch-scene'?(seen.shown?null:scene):null},
    getComputedStyle:()=>({opacity:'1'}),
    matchMedia:()=>({matches:reduced}),
    setTimeout:(fn,ms)=>{const id=++next;timers.set(id,{fn,at:now+ms});return id;},
    clearTimeout:id=>timers.delete(id),
    request:(_url,{signal,onSnapshot})=>{
      void waits.partial.promise.then(value=>{if(!signal.aborted)onSnapshot(value);});
      return waits.snapshot.promise;
    },
    reconcileDesktopArchiveAttempts:()=>{},error:value=>{if(value)seen.errors++;},connectionError:'connection failed',
    renderOverview:()=>{},renderList:()=>{},renderUpdated:()=>{},
    cliControls:{refresh:()=>waits.cli.promise,repaint:()=>{}},appConnections:{refresh:()=>waits.cli.promise},geminiWeb:{refresh:()=>waits.cli.promise},
    updateControls:{load:()=>waits.updates.promise},conversations:{refresh:()=>waits.history.promise,paint:()=>{}},
    recoveryGuard:{refresh:()=>waits.guard.promise},historyShown:false,historyQuery:null,
  };
  vm.createContext(context);vm.runInContext(refresh,context);
  const done=vm.runInContext('refresh();',context);
  const advance=ms=>{const end=now+ms;while(true){const due=[...timers].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!due)break;const [id,t]=due;now=t.at;timers.delete(id);t.fn();}now=end;};
  const ready=async()=>{waits.snapshot.resolve({desktopWake:{}});waits.panel.resolve(true);waits.cli.resolve(true);await tick();};
  const finish=async()=>{for(const w of Object.values(waits))w.resolve({});await done;await tick();advance(2000);};
  return { waits,seen,timers,context,advance,ready,finish };
}
const check = (name, run) => test(name, run);
await check('The moving point follows the existing moon orbit independently of loading progress', () => {
  const scene = html.slice(html.indexOf('id="launch-scene"'), html.indexOf('<aside class="app-sidebar"'));
  assert.match(html, /<ellipse id="lunar-orbit-track" [^>]*rx="365" ry="178" transform="rotate\(-22 450 450\)" pathLength="1"/);
  assert.match(html, /<use href="#lunar-orbit-track" stroke="var\(--orbit-primary\)"/);
  assert.match(scene, /class="lunar-stage launch-sky"[\s\S]*<use href="#lunar-map"/);
  assert.match(lunar, /\.launch-scene \.lunar-stage \{ left: 50%; top: 52%; transform: translate\(-50%,-50%\)/);
  assert.match(lunar, /data-initial-view="ready"\] [^{}]*\.ambient-celestial \{ animation: launch-reveal 180ms/);
  assert.match(scene, /class="lunar-orbit-head" href="#lunar-orbit-track"/);
  assert.doesNotMatch(lunar + app + html, /--launch-progress|lunar-launch-\w+\.webp/);
  const motion = lunar.slice(lunar.indexOf('@media (prefers-reduced-motion: no-preference)', lunar.indexOf('.launch-scene {')));
  assert.match(motion, /data-launch-animation="true"\] \.lunar-orbit-light \{[^}]*animation: launch-orbit 2\.4s linear infinite/);
  assert.match(motion, /@keyframes launch-orbit \{ to \{ stroke-dashoffset: 1/);
});
await check('The accessible loading label fades in during lettering and pauses on dismissal', () => {
  assert.match(html, /aria-labelledby="launch-name launch-label"/);
  assert.match(html, /id="launch-label" class="launch-label" data-i18n="Connecting windows"/);
  const motion = lunar.slice(lunar.indexOf('@media (prefers-reduced-motion: no-preference)', lunar.indexOf('.launch-scene {')));
  assert.match(motion, /\.launch-label \{ animation: launch-reveal 320ms ease-in-out 440ms both;/);
  assert.match(motion, /data-initial-view="ready"\] \.launch-label \{ animation-play-state: paused;/);
});
await check('The launch title stays readable in the original typeface without motion', () => {
  const scene = html.slice(html.indexOf('id="launch-scene"'), html.indexOf('<aside class="app-sidebar"'));
  assert.match(scene, /<span id="launch-name" class="launch-brand">CLI Link<\/span>/);
  assert.match(lunar, /\.launch-brand \{[^}]*font: 600 clamp\(44px, 7vw, 76px\)\/1\.1 var\(--serif\)[^}]*color: var\(--launch-ink\)/);
  assert.match(lunar, /\[data-theme="dark"\] \.launch-scene \{[^}]*--launch-ink:[^}]*--launch-glint:/);
  assert.match(lunar, /@supports \(background-clip: text\) \{\s*@media \(forced-colors: none\) and \(prefers-contrast: no-preference\) \{\s*\.launch-brand \{[^}]*background-clip: text; color: transparent/);
  const motion = lunar.slice(lunar.indexOf('@media (prefers-reduced-motion: no-preference)', lunar.indexOf('.launch-scene {')));
  assert.match(motion, /data-launch-animation="true"\] \.launch-brand \{ mask: url\(#launch-pen\)/);
  assert.match(motion, /data-launch-animation="true"\] .launch-ink path \{[^}]*animation: launch-write/);
  const strokes = [...scene.matchAll(/<path pathLength="1"/g)];
  assert.equal(strokes.length, 10);
  assert.doesNotMatch(scene, /<path pathLength="1" d="M[^"M]*M/);
  assert.equal(strokes.length, [...motion.matchAll(/\.launch-ink path:nth-child\(/g)].length);
});
await check('Both words have a visible base and finish together on early readiness without speeding up the pen', async () => {
  assert.match(html, /<mask id="launch-pen"[^>]*>\s*<rect class="launch-paper" width="1" height="1" fill="white"/);
  assert.match(lunar, /\.launch-paper \{ opacity: \.32; transition: opacity 75ms ease-out/);
  assert.match(lunar, /data-initial-view="ready"\] \.launch-paper \{ opacity: 1;/);
  const times = [...lunar.matchAll(/--pen-time: (\d+)ms; --pen-start: (\d+)ms/g)];
  assert.equal(times.length, 10);
  assert.ok(Number(times[3][2]) < Number(times[0][1]));
  assert.equal(Math.max(...times.map(([, length, start]) => Number(length) + Number(start))), 520);
  const view = setup({ enabled: true });
  view.advance(90);
  await view.ready();
  assert.equal(view.seen.animations.length, 1);
  assert.equal(view.context.document.documentElement.dataset.initialView, 'ready');
  view.advance(180);
  assert.equal(view.seen.shown, true);
  await view.finish();
});
await check('Default off reveals Desktop partial data without a timer',async()=>{
  const c=setup();c.waits.panel.resolve(true);await tick();c.waits.partial.resolve({desktopWake:{}});await tick();assert.equal(c.seen.shown,true);assert.equal(c.timers.size,0);assert.equal(c.seen.animations.length,0);await c.finish();
});
for(const client of ['codex','antigravity-app']) await check(client+' waits for its own data without unrelated reads',async()=>{
  const c=setup({client});c.waits.snapshot.resolve({desktopWake:{}});c.waits.panel.resolve(true);await tick();assert.equal(c.seen.shown,false);c.waits.cli.resolve(true);await tick();assert.equal(c.seen.shown,true);await c.finish();
});
for (const client of ['codex', 'claude', 'antigravity', 'antigravity-app']) {
  for (const last of ['partial', 'panel', 'cli']) {
    await check(client + ' shows its first data when ' + last + ' arrives, before process observations', async () => {
      const c = setup({ client, enabled: true });
      c.advance(2000);
      const ready = { partial: { desktopWake: {} }, panel: true, cli: true };
      for (const [key, value] of Object.entries(ready)) if (key !== last) c.waits[key].resolve(value);
      await tick();
      assert.equal(c.seen.animations.length, 0);
      c.waits[last].resolve(ready[last]);
      await tick();
      assert.equal(c.seen.progress.at(-1), 100);
      assert.equal(c.context.document.documentElement.dataset.initialView, 'ready');
      assert.equal(c.seen.animations.length, 1);
      c.advance(180);
      assert.equal(c.seen.shown, true);
      assert.equal(c.context.document.documentElement.dataset.initialView, 'ready');
      c.waits.snapshot.resolve({ desktopWake: {} });
      await tick();
      assert.equal(c.seen.animations.length, 1);
      await c.finish();
    });
  }
}
await check('Switching clients shares the first frame and waits for the new client', async () => {
  const c = setup({ client: 'codex' });
  const changed = deferred();
  c.waits.panel.resolve(true);
  c.context.state.client = 'claude';
  c.context.cliControls.refresh = () => changed.promise;
  const current = c.context.refresh();
  c.waits.cli.resolve(true);
  c.waits.partial.resolve({ desktopWake: {} });
  await tick();
  assert.equal(c.seen.shown, false);
  changed.resolve(true);
  await tick();
  assert.equal(c.seen.shown, true);
  await c.finish();
  await current;
});
await check('A failed process observation after the first CLI frame still shows its error', async () => {
  const c = setup({ client: 'codex', enabled: true });
  c.waits.panel.resolve(true);
  c.waits.cli.resolve(true);
  c.waits.partial.resolve({ desktopWake: {} });
  await tick();
  assert.equal(c.timers.size, 1);
  c.waits.snapshot.reject(new Error('process observation failed'));
  await tick();
  assert.equal(c.seen.shown, true);
  assert.equal(c.seen.errors, 1);
  assert.equal(c.timers.size, 0);
  await c.finish();
});
await check('Opted-in fast startup reveals ready data as the short fade begins', async () => {
  const c = setup({ enabled: true });
  await c.ready();
  assert.equal(c.seen.progress.at(-1), 100);
  assert.equal(c.context.document.documentElement.dataset.initialView, 'ready');
  assert.equal(c.seen.animations.length, 1);
  c.advance(179);
  assert.equal(c.seen.shown, false);
  c.advance(1);
  assert.equal(c.seen.shown, true);
  assert.equal(c.timers.size, 0);
  await c.finish();
});
await check('A refresh during the fade cannot restart the orbit or extend the fade', async () => {
  const c = setup({ enabled: true });
  c.advance(200);
  c.waits.panel.resolve(true);
  c.waits.partial.resolve({ desktopWake: {} });
  await tick();
  c.advance(50);
  await c.ready();
  await c.context.refresh({ passive: true });
  assert.equal(c.timers.size, 1);
  assert.equal([...c.timers.values()][0].at, 380);
  assert.equal(c.seen.animations.length, 1);
  c.advance(129);
  assert.equal(c.seen.shown, false);
  c.advance(1);
  assert.equal(c.seen.shown, true);
  await c.finish();
});
await check('Slow startup progress stays at completed dependencies instead of advancing with elapsed time',async()=>{
  const c=setup({enabled:true,client:'codex'});c.advance(1800);
  assert.equal(c.seen.progress.at(-1),25);
  c.waits.snapshot.resolve({desktopWake:{}});c.waits.panel.resolve(true);await tick();
  assert.equal(c.seen.progress.at(-1),75);
  c.advance(20000);assert.equal(c.seen.progress.at(-1),75);
  assert.equal(c.seen.shown,false);assert.equal(c.timers.size,0);assert.equal(c.seen.animations.length,0);
  c.waits.cli.resolve(true);await tick();
  assert.equal(c.seen.progress.at(-1),100);
  assert.equal(c.context.document.documentElement.dataset.initialView,'ready');
  assert.equal(c.seen.shown,false);assert.equal(c.seen.animations.length,1);
  assert.deepEqual(c.seen.animations.map(a=>[a.keyframes[0].opacity,a.keyframes[1].opacity,a.options.duration]),[['1',0,180]]);
  c.advance(179);assert.equal(c.seen.shown,false);c.advance(1);assert.equal(c.seen.shown,true);assert.equal(c.timers.size,0);await c.finish();
});
await check('Failed startup bypasses the animation',async()=>{
  const c=setup({enabled:true,client:'codex'});c.waits.snapshot.reject(new Error('offline'));await tick();assert.equal(c.seen.shown,true);assert.equal(c.seen.errors,1);assert.equal(c.timers.size,0);await c.finish();
});
await check('A failure after partial data clears the scene while it fades',async()=>{
  const c=setup({enabled:true});c.waits.panel.resolve(true);await tick();c.waits.partial.resolve({desktopWake:{}});await tick();assert.equal(c.timers.size,1);c.advance(50);c.waits.snapshot.reject(new Error('offline'));await tick();assert.equal(c.seen.shown,true);assert.equal(c.timers.size,0);await c.finish();
});
await check('Reduced motion never holds ready data',async()=>{
  const c=setup({enabled:true,reduced:true});await c.ready();assert.equal(c.seen.shown,true);assert.equal(c.timers.size,0);assert.equal(c.seen.animations.length,0);await c.finish();
});
for(const failed of ['panel','cli']) await check(failed+' explicit failure result bypasses the animation',async()=>{
  const c=setup({enabled:true,client:'codex'});c.waits.snapshot.resolve({desktopWake:{}});c.waits.panel.resolve(failed!=='panel');c.waits.cli.resolve(failed!=='cli');await tick();assert.equal(c.seen.shown,true);assert.equal(c.timers.size,0);await c.finish();
});
function appearanceSetup(saved,storageFails=false) {
  const values=new Map(saved?[['cli-link-launch-animation',saved]]:[]),events={},changes={};
  const toggle={checked:false,addEventListener:(name,fn)=>changes[name]=fn};
  const root={dataset:{}};let removed=false;
  const context={localStorage:{getItem:key=>{if(storageFails)throw Error('disabled');return values.get(key);},setItem:(key,value)=>{if(storageFails)throw Error('disabled');values.set(key,value);}},matchMedia:()=>({matches:false,addEventListener:()=>{}}),document:{documentElement:root,addEventListener:(name,fn)=>events[name]=fn,querySelectorAll:()=>[],querySelector:selector=>selector==='#launch-animation-toggle'?toggle:null,getElementById:()=>({remove:()=>{removed=true;}})}};
  vm.runInNewContext(appearance,context);events.DOMContentLoaded();return {values,root,toggle,changes,removed:()=>removed};
}
await check('Appearance defaults to off and remembers only this browser choice',async()=>{
  const c=appearanceSetup();assert.equal(c.root.dataset.launchAnimation,'false');assert.equal(c.toggle.checked,false);c.toggle.checked=true;c.changes.change();assert.equal(c.values.get('cli-link-launch-animation'),'true');assert.equal(appearanceSetup('true').toggle.checked,true);c.toggle.checked=false;c.changes.change();assert.equal(c.root.dataset.launchAnimation,'false');assert.equal(c.removed(),true);
});
await check('Unavailable browser storage does not block display or toggle',async()=>{
  const c=appearanceSetup(null,true);assert.equal(c.toggle.checked,false);c.toggle.checked=true;c.changes.change();assert.equal(c.root.dataset.launchAnimation,'true');
});
await check('The first data result releases the list placeholder without a display timer',async()=>{
  const c=setup();assert.equal(c.context.document.documentElement.dataset.initialView,'loading');await c.ready();assert.equal(c.context.document.documentElement.dataset.initialView,'ready');assert.equal(c.timers.size,0);await c.finish();
});
await check('A removed optional scene still releases the initial view',async()=>{
  const c=setup();c.seen.shown=true;await c.ready();assert.equal(c.context.document.documentElement.dataset.initialView,'ready');await c.finish();
});
await check('Entry-module failure exposes the error instead of retaining the hidden shell',async()=>{
  const events={};const root={dataset:{},lang:'zh'},notice={hidden:true,textContent:''};let removed=false;
  vm.runInNewContext(appearance,{localStorage:{getItem:()=>null},matchMedia:()=>({matches:false,addEventListener:()=>{}}),document:{documentElement:root,addEventListener:(name,fn)=>events[name]=fn,getElementById:id=>id==='error'?notice:{remove:()=>removed=true}}});
  assert.equal(root.dataset.uiReady,'false');events.error({target:{id:'app-entry'}});assert.equal(root.dataset.uiReady,'true');assert.equal(root.dataset.initialView,'failed');assert.equal(notice.hidden,false);assert.equal(removed,true);
});
