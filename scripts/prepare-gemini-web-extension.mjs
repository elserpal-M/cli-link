import { createHash } from 'node:crypto';
import { appendFile, cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The shadow panel uses private font names, without overriding the site's Inter
// or exposing new URLs. The portable build reproduces these bytes from its own tree.
export async function panelFontScript(manifest, assets) {
  if (manifest.options_page !== 'options/index.html' || manifest.version !== '0.3.7') return '';
  let script = '';
  for (const [name, file] of [['CLI Link UI', 'lunar-ui.woff2'], ['CLI Link Serif', 'lunar-serif.woff2']]) {
    const data = await readFile(path.join(assets, file), 'base64');
    const face = `new FontFace("${name}", "url(data:font/woff2;base64,${data})", { weight: "400 600", display: "swap" })`;
    script += `\ndocument.fonts.add(${face});\n`;
  }
  return script;
}

export async function prepareGeminiWebExtension({ sourceDirectory, outputDirectory }) {
  const source = await realpath(sourceDirectory), requestedOutput = path.resolve(outputDirectory);
  const output = path.join(await realpath(path.dirname(requestedOutput)), path.basename(requestedOutput));
  const relative = path.relative(source, output);
  if (!relative || !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
    throw Error('Extension candidate must be outside the source directory');
  const manifest = JSON.parse(await readFile(path.join(source, 'manifest.json'), 'utf8'));
  if (manifest.manifest_version !== 3 || manifest.background?.type !== 'module'
    || manifest.background.service_worker !== 'background.js' || manifest.action?.default_popup)
    throw Error('Expected a module-based extension without an existing toolbar popup');
  await mkdir(output, { recursive: false });
  for (const filename of await readdir(source)) {
    await cp(path.join(source, filename), path.join(output, filename), { recursive: true, errorOnExist: true, force: false, filter: async input => {
      if ((await lstat(input)).isSymbolicLink()) throw Error('Extension source contains a symbolic link');
      return true;
    } });
  }
  const extension = path.join(output, 'cli-link');
  await cp(path.join(import.meta.dirname, 'gemini-web-extension'), extension, { recursive: true, errorOnExist: true, force: false });
  await cp(new URL('../LICENSE', import.meta.url), path.join(extension, 'LICENSE'), { errorOnExist: true, force: false });
  const assets = path.join(extension, 'assets');
  await mkdir(assets);
  for (const name of ['lunar-ui.woff2', 'lunar-serif.woff2', 'lunar-moon-light.png', 'lunar-moon-dark.png'])
    await cp(new URL('../web/' + name, import.meta.url), path.join(assets, name));
  for (const name of ['lunar-ui-OFL.txt', 'lunar-serif-OFL.txt'])
    await cp(new URL('../licenses/' + name, import.meta.url), path.join(assets, name));
  const logo = await readFile(new URL('../web/icon-small.svg', import.meta.url), 'utf8');
  const adaptive = logo.replace('<defs>', '<style>@media (prefers-color-scheme:dark){polyline{stroke:#D8AE76}svg>polyline:nth-of-type(2){stroke:#F2F0ED}}</style><defs>');
  await writeFile(path.join(assets, 'link.svg'), adaptive);
  if (manifest.options_page === 'options/index.html' && manifest.version === '0.3.7') {
    manifest.name = 'CLI Link · Gemini';
    manifest.description = '在网页中使用本地 MCP 工具，在 Gemini 中按需连接 CLI Link 协作。基于 MCP SuperAssistant G。';
    const options = path.join(output, manifest.options_page);
    const html = await readFile(options, 'utf8');
    if (!html.includes('</body>')) throw Error('Expected an Options page with a body');
    const style = '<link rel="stylesheet" href="../cli-link/lunar.css">';
    const script = '<script type="module" src="../cli-link/task-options.mjs"></script>';
    await writeFile(options, html.replace('</body>', style + '\n  ' + script + '\n  </body>'));
    await writeFile(path.join(output, 'icon.svg'), adaptive);
    await appendFile(path.join(extension, 'content.js'), await panelFontScript(manifest, assets));
    if (manifest.icons) {
      const { default: sharp } = await import('sharp');
      for (const size of [16, 34, 128]) {
        if (manifest.icons[size] === 'icon-' + size + '.png')
          await sharp(Buffer.from(logo)).resize(size, size).png().toFile(path.join(output, manifest.icons[size]));
      }
    }
  }
  for (const filename of ['gemini-web-connection.mjs', 'gemini-web-extension.mjs', 'gemini-web-first-send.mjs'])
    await cp(path.join(import.meta.dirname, filename), path.join(extension, filename));
  const originalBackground = await readFile(path.join(source, 'background.js'));
  await writeFile(path.join(output, 'background.js'), Buffer.concat([originalBackground, Buffer.from('\nimport "./cli-link/background.mjs";\n')]));
  manifest.action = { ...(manifest.action ?? {}), default_title: 'CLI Link · Gemini' };
  manifest.content_scripts ??= [];
  manifest.content_scripts.push({ matches: ['https://gemini.google.com/*'], js: ['cli-link/content.js'], run_at: 'document_idle', all_frames: false });
  manifest.web_accessible_resources ??= [];
  manifest.web_accessible_resources.push({ resources: ['cli-link/gemini-web-first-send.mjs'], matches: ['https://gemini.google.com/*'] });
  const { version: cliLinkVersion } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const fingerprint = createHash('sha256').update(cliLinkVersion + '\0');
  // Hash the candidate payload before adding the generated version label and receipt.
  const names = (await readdir(output, { recursive: true })).map(name => name.replaceAll('\\', '/')).sort();
  for (const name of names) {
    const filename = path.join(output, name);
    if (!(await lstat(filename)).isFile()) continue;
    const bytes = name === 'manifest.json' ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n') : await readFile(filename);
    fingerprint.update(name + '\0').update(createHash('sha256').update(bytes).digest('hex') + '\n');
  }
  const integrationSha256 = fingerprint.digest('hex');
  manifest.version_name = `G ${manifest.version} · CLI Link ${cliLinkVersion} · ${integrationSha256.slice(0, 8)}`;
  await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const receipt = { schemaVersion: 1, preparedAt: new Date().toISOString(), sourceVersion: manifest.version, installed: false,
    cliLinkVersion, integrationSha256, versionName: manifest.version_name,
    sourceBackgroundSha256: createHash('sha256').update(originalBackground).digest('hex'),
    permissionsChanged: false, sourceModified: false };
  await writeFile(path.join(output, 'CLI-LINK-CANDIDATE.json'), JSON.stringify(receipt, null, 2) + '\n');
  return { ...receipt, sourceDirectory: source, outputDirectory: output };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceDirectory, outputDirectory, extra] = process.argv.slice(2);
  if (sourceDirectory === '--help' || sourceDirectory === '-h')
    console.log('npm run prepare:gemini-web-extension -- SOURCE_EXTENSION NEW_CANDIDATE_DIRECTORY');
  else if (!sourceDirectory || !outputDirectory || extra) { console.error('invalid_gemini_extension_arguments'); process.exitCode = 1; }
  else {
    try { console.log(JSON.stringify(await prepareGeminiWebExtension({ sourceDirectory, outputDirectory }))); }
    catch { console.error('gemini_extension_candidate_failed'); process.exitCode = 1; }
  }
}
