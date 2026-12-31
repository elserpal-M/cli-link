# Notices

CLI Link coordinates local work across Codex Desktop, Codex CLI, Claude Code,
Antigravity App and CLI. The optional Gemini browser extension ships with
its own source archive and licenses.

Its workflow direction was informed by
[AgentBridge](https://github.com/raysonmeng/agent-bridge), which is released
under the MIT License. A comparison on 2026-09-15 with
[upstream commit 0244dfa2](https://github.com/raysonmeng/agent-bridge/tree/0244dfa2d6dfd36a67531426b01714eda1b215eb)
found no identical whole files. This limited comparison and the available local
history do not establish whether portions were adapted from upstream.
Retain this acknowledgment. Any upstream code or adapted portions distributed
with this project must retain the applicable copyright and MIT license notice.

The direct and transitive runtime dependency license summary is recorded in
`DEPENDENCY_LICENSES.md`. License metadata is also pinned in `package-lock.json`;
run `npm run licenses` to verify that every locked package declares a license.

Windows portable packages include the official Node.js runtime and its complete
upstream license in each release's `runtime/LICENSE`. The npm dependencies
retain their license files in `app/node_modules`. The ZIP builder uses `yazl`
only during development; it is excluded from the installed runtime.

## Sharp image preparation

Copyright 2013 Lovell Fuller and contributors. Sharp 0.34.5 is licensed under
Apache-2.0. Its unmodified Windows x64 native package includes LGPL-3.0-or-later
libraries and other third-party components. The package's full LICENSE,
README licensing table and versions.json are retained in
`app/node_modules/@img/sharp-win32-x64`. Sharp's notices remain in
`app/node_modules/sharp`. The bundled libvips libraries are covered by the
[GNU LGPL v3](licenses/LGPL-3.txt) and its incorporated [GNU GPL v3](licenses/GPL-3.txt).
See [Windows image library sources and build recipes](DEPENDENCY_LICENSES.md#windows-image-libraries).

## Bundled fonts

The portable package includes four font files in `app/web/`. Their copyright notices and full SIL Open Font License texts are included with the source and beside the application.

| File | License |
| --- | --- |
| `lunar-ui.woff2` | [Inter](licenses/lunar-ui-OFL.txt) |
| `lunar-mono.woff2` | [JetBrains Mono](licenses/lunar-mono-OFL.txt) |
| `lunar-serif.woff2` | [Cormorant](licenses/lunar-serif-OFL.txt) |
| `lunar-serif-sc.woff2` | [Copyright and OFL](licenses/lunar-serif-sc-OFL.txt) |

## Lunar artwork

The light and dark lunar images in `web/` and the optional Gemini extension
were rendered for CLI Link from a procedural canvas design. The surface uses
seeded noise, lighting and drawn craters, without a third-party photo or texture.

## Lucide dashboard icons

The dashboard uses Lucide for interface controls. The `lucide` dependency
supplies the runtime icon library and its full license, including notices for
Feather-derived icons. Browser tabs use the CLI Link artwork in `web/icon*`.

ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
