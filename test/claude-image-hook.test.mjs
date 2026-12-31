import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { compressClaudeReadImage } from "../src/claude-image-hook.mjs";
import { transformTerminalImage } from "../src/terminal-activity.mjs";

const asResponse = (bytes, dimensions, type = "image/png") => ({ type: "image", file: {
  type, base64: bytes.toString("base64"), originalSize: bytes.length,
  ...(dimensions ? { dimensions } : {}) } });
async function noisyPng(width = 512, height = 512, tile = 1) {
  const raw = { width: width / tile, height: height / tile, channels: 3 };
  const pixels = Buffer.alloc(raw.width * raw.height * raw.channels);
  let seed = 73;
  for (let i = 0; i < pixels.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels[i] = seed & 255;
  }
  return sharp(pixels, { raw }).resize(width, height, { kernel: "nearest" }).png().toBuffer();
}
async function largePng() {
  return sharp({ create: { width: 3000, height: 1500, channels: 4,
    background: { r: 20, g: 45, b: 100, alpha: 0.5 } } }).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
}
const largeDimensions = { originalWidth: 6000, originalHeight: 3000, displayWidth: 3000, displayHeight: 1500 };

test("large native Read bytes become a smaller real WebP without enlarging or mutating the result", async () => {
  const png = await noisyPng();
  assert(png.length > 512 * 1024);
  const response = asResponse(png), before = structuredClone(response);
  const changed = await compressClaudeReadImage(response);
  assert.equal(changed.file.type, "image/webp");
  const output = Buffer.from(changed.file.base64, "base64"), metadata = await sharp(output).metadata();
  assert.equal(metadata.format, "webp"); assert(output.length < png.length);
  assert.deepEqual([metadata.width, metadata.height], [512, 512]);
  assert.equal(changed.file.originalSize, png.length);
  assert.deepEqual(changed.file.dimensions, {originalWidth:512, originalHeight:512, displayWidth:512, displayHeight:512});
  assert.deepEqual(response, before);
});

// Lossy fixtures fit inside the dimension limit: only the byte threshold can
// trigger their conversion. The larger tiled PNG also exercises downscaling.
for (const [format, width, height, tile, quality] of [
  ["jpeg", 1200, 900, 4, 85], ["webp", 1200, 900, 4, 95], ["png", 1600, 1120, 5],
]) {
  test(`native Read ${format} below the 512000-byte cap becomes a smaller WebP`, async t => {
    const png = await noisyPng(width, height, tile);
    const input = quality ? await sharp(png)[format]({ quality }).toBuffer() : png;
    assert(input.length >= 250 * 1024 && input.length < 512000, `${input.length} bytes`);
    const response = asResponse(input, { displayWidth: width, displayHeight: height }, `image/${format}`);
    response.file.originalSize = 3 * 1024 * 1024;
    const before = structuredClone(response);
    const start = performance.now();
    const changed = await compressClaudeReadImage(response);
    const elapsed = Math.round(performance.now() - start);
    assert.equal(changed?.file.type, "image/webp");
    const output = Buffer.from(changed.file.base64, "base64"), metadata = await sharp(output).metadata();
    t.diagnostic(`${format}: ${input.length} -> ${output.length} bytes, ${metadata.width}x${metadata.height}, ${elapsed} ms`);
    assert.equal(metadata.format, "webp");
    assert(output.length < input.length);
    const displayWidth = Math.min(1280, width), displayHeight = height * displayWidth / width;
    assert.deepEqual([metadata.width, metadata.height], [displayWidth, displayHeight]);
    assert.deepEqual(changed.file.dimensions, { originalWidth: width, originalHeight: height, displayWidth, displayHeight });
    assert.equal(changed.file.originalSize, before.file.originalSize);
    assert.deepEqual(response, before);
  });
}

test("small Read results are judged by transport bytes, not the original file size", async () => {
  const tiny = asResponse(await noisyPng(120, 120));
  tiny.file.originalSize = 2 * 1024 * 1024;
  assert.equal(await compressClaudeReadImage(tiny), null);
  const png = await noisyPng(160, 160);
  assert(png.length >= 64 * 1024 && png.length < 96 * 1024);
  assert.equal((await compressClaudeReadImage(asResponse(png)))?.file.type, "image/webp");
});

test("light and dark UI lettering keeps distinct strokes after scaling from 20 to 16 pixels", async () => {
  // Outline CLI directly so the contrast check needs no installed fonts or OCR.
  const letters = "M22 10 H10 V30 H22 M30 10 V30 H42 M50 10 H62 M56 10 V30 M50 30 H62";
  const strip = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="80">
    <rect width="1600" height="40" fill="#f1f1f2"/><rect y="40" width="1600" height="40" fill="#181818"/>
    <g fill="none" stroke-width="3"><path stroke="#181818" d="${letters}"/>
    <path transform="translate(0,40)" stroke="#f1f1f2" d="${letters}"/></g></svg>`;
  const input = await sharp(Buffer.from(strip)).jpeg({ quality: 90 }).toBuffer();
  const result = await compressClaudeReadImage(asResponse(input, { displayWidth: 1600, displayHeight: 80 }, "image/jpeg"));
  const gray = data => sharp(data).resize(1280).greyscale().raw().toBuffer();
  const before = await gray(input), after = await gray(Buffer.from(result.file.base64, "base64"));
  // Ignore antialiased edges and compare only the glyphs and their immediate background.
  for (let y = 0; y < 64; y++) for (let x = 0; x < 60; x++) {
    const index = y * 1280 + x;
    if (before[index] < 80) assert(after[index] < 120);
    if (before[index] > 180) assert(after[index] > 140);
  }
});

test("an already compact WebP that would grow at quality 80 stays untouched", async () => {
  const input = await sharp(await noisyPng(1024, 768, 4)).webp({ quality: 20 }).toBuffer();
  assert(input.length >= 64 * 1024);
  assert((await sharp(input).webp({ quality: 80 }).toBuffer()).length > input.length);
  const response = asResponse(input, undefined, "image/webp"), before = structuredClone(response);
  assert.equal(await compressClaudeReadImage(response), null);
  assert.deepEqual(response, before);
});

test("resize preserves original coordinate dimensions and alpha while changing displayed dimensions", async () => {
  const png = await largePng(), response = asResponse(png, largeDimensions);
  assert(png.length < 64 * 1024);
  const changed = await compressClaudeReadImage(response);
  const metadata = await sharp(Buffer.from(changed.file.base64, "base64")).metadata();
  assert.deepEqual([metadata.width, metadata.height], [1280, 640]);
  assert.equal(metadata.hasAlpha, true);
  assert.deepEqual(changed.file.dimensions, {...largeDimensions, displayWidth:1280, displayHeight:640});
  assert.equal(changed.file.originalSize, png.length);
});

test("EXIF orientation is honored and removed without changing source bytes", async () => {
  const bytes = await sharp(await largePng()).jpeg().withMetadata({orientation:6}).toBuffer();
  const response = asResponse(bytes, {originalWidth:1500, originalHeight:3000, displayWidth:1500, displayHeight:3000}, "image/jpeg");
  const changed = await compressClaudeReadImage(response);
  const metadata = await sharp(Buffer.from(changed.file.base64, "base64")).metadata();
  assert.deepEqual([metadata.width, metadata.height], [640, 1280]);
  assert.equal(metadata.exif, undefined);
  assert.equal((await sharp(bytes).metadata()).orientation, 6);
});

test("small, unsupported, corrupt, non-image and over-budget results are left intact", async () => {
  const small = await sharp({create:{width:10,height:10,channels:3,background:'#123456'}}).png().toBuffer();
  const responses = [asResponse(small), {type:'text',file:{content:'private text'}},
    asResponse(Buffer.from('bad image'),largeDimensions), asResponse(small,largeDimensions,'image/gif'),
    asResponse(Buffer.alloc(20*1024*1024+1),largeDimensions),
    {type:'image',file:{type:'image/png',base64:'not-base64',originalSize:10}},
  ];
  for (const response of responses) assert.equal(await compressClaudeReadImage(response), null);
  const frames = Buffer.alloc(100*200*3, 30); frames.fill(180, 100*100*3);
  const animated = await sharp(frames,{raw:{width:100,height:200,channels:3,pageHeight:100}})
    .webp({loop:0,delay:[100,100]}).toBuffer();
  assert.equal((await sharp(animated).metadata()).pages,2);
  assert.equal(await compressClaudeReadImage(asResponse(animated,largeDimensions,'image/webp')),null);
});

test("APNG is not flattened even when the decoder reports only the default frame", async () => {
  function chunk(type, data) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(type, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  const frame = background => sharp({ create: { width: 100, height: 100, channels: 4, background } }).png().toBuffer();
  const first = await frame("red"), second = await frame("green");
  const control = Buffer.alloc(8), frameControl = Buffer.alloc(26);
  control.writeUInt32BE(2);
  frameControl.writeUInt32BE(100, 4); frameControl.writeUInt32BE(100, 8);
  frameControl.writeUInt16BE(10, 20);
  const firstFrame = chunk("fcTL", frameControl);
  frameControl.writeUInt32BE(1);
  const secondData = second.subarray(second.indexOf("IDAT") + 4, -16);
  const animated = Buffer.concat([first.subarray(0, 33), chunk("acTL", control), firstFrame, first.subarray(33, -12),
    chunk("fcTL", frameControl), chunk("fdAT", Buffer.concat([Buffer.from([0, 0, 0, 2]), secondData])), first.subarray(-12)]);
  assert((await sharp(animated).webp({ quality: 80 }).toBuffer()).length < animated.length);
  assert.equal(await compressClaudeReadImage(asResponse(animated, largeDimensions)), null);
});

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cli-link-image-hook-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.match(path.basename(directory), /^cli-link-image-hook-/);
    await rm(directory, {recursive:true,force:true});
  });
  const root = path.join(directory,'store');
  const record = {schemaVersion:1,project:'image-hook',id:randomUUID(),runId:randomUUID(),
    agentType:'claude',agentId:'terminal-claude-image',nativeSessionId:randomUUID(),
    candidateSessionId:null,homeDirectory:path.join(directory,'home'),cwd:path.join(directory,'中文源码')};
  const recordPath=path.join(root,'.runtime','terminals',record.project,`${record.id}.json`);
  await mkdir(path.dirname(recordPath),{recursive:true}); await mkdir(record.cwd);
  await mkdir(record.homeDirectory); await writeFile(recordPath,JSON.stringify(record));
  const identity={project:record.project,terminalId:record.id,runId:record.runId};
  const event={hook_event_name:'PostToolUse',session_id:record.nativeSessionId,cwd:record.cwd,tool_name:'Read',
    tool_input:{file_path:path.join(directory,'this-original-must-not-be-opened.png')},
    tool_response:asResponse(await largePng(),largeDimensions)};
  return {directory,root,record,recordPath,identity,event};
}

test("authorized root-session output is transformed without reading a source file or writing activity", async t => {
  const f=await fixture(t), before=await readFile(f.recordPath);
  const output=await transformTerminalImage(f.root,f.identity,f.event);
  assert.equal(output.hookSpecificOutput.hookEventName,'PostToolUse');
  assert.equal(output.hookSpecificOutput.updatedToolOutput.file.type,'image/webp');
  assert.equal(output.hookSpecificOutput.permissionDecision,undefined);
  assert.equal(output.hookSpecificOutput.updatedInput,undefined);
  assert.deepEqual(await readFile(f.recordPath),before);
  assert.deepEqual(await readdir(f.record.homeDirectory),[]);
});

test("another run/session/agent, outside cwd, failed Read and text output cannot use the image handler", async t => {
  const f=await fixture(t);
  for(const patch of [{session_id:randomUUID()},{agent_id:'subagent'}, {agent_transcript_path:'child'},
    {cwd:f.directory},{tool_name:'Bash'},{hook_event_name:'PreToolUse'},{hook_event_name:'PostToolUseFailure'},
    {tool_response:{type:'text',file:{content:'private'}}}]) {
    assert.deepEqual(await transformTerminalImage(f.root,f.identity,{...f.event,...patch},{listTasks:async()=>[]}),{});
  }
  assert.deepEqual(await transformTerminalImage(f.root,{...f.identity,runId:randomUUID()},f.event),{});
  await writeFile(f.recordPath,JSON.stringify({...f.record,agentType:'codex'}));
  assert.deepEqual(await transformTerminalImage(f.root,f.identity,f.event),{});
});

test("real image hook process accepts native JSON and returns only a valid replacement", {timeout:20000}, async t => {
  const f=await fixture(t);
  const args=['--no-warnings',path.resolve('scripts/terminal-hook.mjs'),'--root',f.root,
    '--project',f.identity.project,'--terminal-id',f.identity.terminalId,'--run-id',f.identity.runId,'--image'];
  const child=spawn(process.execPath,args,{windowsHide:true,stdio:['pipe','pipe','pipe']});
  t.after(() => { if(child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout='',stderr=''; child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data',s=>stdout+=s); child.stderr.on('data',s=>stderr+=s);
  const closed=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>resolve(code));});
  child.stdin.end(JSON.stringify(f.event));
  assert.equal(await closed,0); assert.equal(stderr,'');
  const output=JSON.parse(stdout);
  assert.equal(output.hookSpecificOutput.updatedToolOutput.file.type,'image/webp');
  assert.deepEqual(Object.keys(output),['hookSpecificOutput']);
  assert.equal((await sharp(Buffer.from(output.hookSpecificOutput.updatedToolOutput.file.base64,'base64')).metadata()).width,1280);
});

test("large image hook output is complete when its reader applies backpressure", {timeout:20000}, async t => {
  const f=await fixture(t);
  f.event.tool_response=asResponse(await noisyPng());
  const expected=await transformTerminalImage(f.root,f.identity,f.event);
  const encoded=JSON.stringify(expected);
  assert(Buffer.byteLength(encoded)>128*1024, 'the response must exceed a small pipe buffer');
  const child=spawn(process.execPath,['--no-warnings',path.resolve('scripts/terminal-hook.mjs'),
    '--root',f.root,'--project',f.identity.project,'--terminal-id',f.identity.terminalId,
    '--run-id',f.identity.runId,'--image'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  t.after(() => { if(child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stderr.on('data',s=>stderr+=s);
  const closed=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>resolve(code));});
  const readable=new Promise(resolve=>child.stdout.once('readable',resolve));
  child.stdin.end(JSON.stringify(f.event));
  await readable;
  await new Promise(resolve=>setTimeout(resolve,100));
  child.stdout.on('data',s=>stdout+=s); child.stdout.resume();
  assert.equal(await closed,0); assert.equal(stderr,'');
  assert.equal(stdout.length,encoded.length, 'the complete image replacement must reach the reader before process exit');
  assert.deepEqual(JSON.parse(stdout),expected);
});
