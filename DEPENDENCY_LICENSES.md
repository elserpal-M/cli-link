# Dependency license summary

This snapshot has seven direct runtime dependencies:

| Package | Version | License |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | `1.30.0` | MIT |
| `cross-spawn` | `7.0.6` | MIT |
| `lucide` | `1.42.0` | ISC (selected upstream icons also MIT) |
| `sharp` | `0.34.5` | Apache-2.0 |
| `smol-toml` | `1.8.0` | BSD-3-Clause |
| `yauzl` | `3.2.0` | MIT |
| `zod` | `4.1.5` | MIT |

The build-only dependency is `yazl` 3.3.1 (MIT). It is not installed in the
portable runtime. The lockfile includes development dependencies and optional
native packages for supported platforms; `npm run licenses` reports its exact
package counts and declared licenses.
The dashboard uses Lucide for interface controls. See [the Lucide notice](NOTICE.md#lucide-dashboard-icons).
`npm run licenses` checks that every locked package has a license
field and prints the current counts; run it after changing dependencies.

The Windows portable package also includes the official Node.js 22.22.1
runtime. Its full upstream license and bundled third-party notices are
included beside `node.exe` as `runtime/LICENSE` in each release directory.
The installed npm packages retain their upstream license files under
`app/node_modules`; `app/LICENSE` and `app/NOTICE.md` cover this project.

Portable builds retain Lucide's prebuilt UMD and CommonJS bundles, package
metadata and upstream notices; unused individual ESM icons are omitted.
Across portable dependencies, TypeScript declarations (`.d.ts`, `.d.cts`,
`.d.mts`) and JavaScript/declaration source maps are omitted to reduce package
size and the number of files read during complete startup verification.
Runtime modules, source files, other assets and license notices remain intact.
Dependency stack traces use the shipped JavaScript locations; source-map
debugging and type checking remain available in the development installation.

## Windows image libraries

Image preparation loads Sharp only when requested. Windows x64 packages also
include `@img/sharp-win32-x64` 0.34.5 under Apache-2.0 AND LGPL-3.0-or-later.
Retain its complete LICENSE, README licensing table and versions.json alongside
the native binaries. The full [LGPL v3](licenses/LGPL-3.txt) and
[GPL v3](licenses/GPL-3.txt) texts accompany these libraries.

The Windows x64 package uses the unmodified native files from Sharp 0.34.5.
For this build, follow the versioned upstream sources in order.

1. [Sharp 0.34.5](https://github.com/lovell/sharp/tree/v0.34.5) builds the Node
   module and the libvips C++ wrapper with its [native build rules](https://github.com/lovell/sharp/blob/v0.34.5/src/binding.gyp).
2. [sharp-libvips 1.2.4](https://github.com/lovell/sharp-libvips/tree/v1.2.4)
   prepares the Windows DLL from `vips-dev-w64-web-8.17.3-static.zip` using
   [build/win.sh](https://github.com/lovell/sharp-libvips/blob/v1.2.4/build/win.sh).
3. The [Windows build recipes and patches](https://github.com/libvips/build-win64-mxe/tree/v8.17.3)
   cover [libvips 8.17.3 source](https://github.com/libvips/libvips/releases/tag/v8.17.3)
   and its dependencies. Check `versions.json` for the component versions.

To run with compatible rebuilt DLLs, use a separate [source checkout](README.md)
and run `npm ci`. Place the replacement DLLs in `node_modules/@img/sharp-win32-x64/lib/`
before starting the dashboard. Portable installations verify file hashes on startup.
