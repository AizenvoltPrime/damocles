# Third-Party Notices

This file contains notices for third-party software whose code or design patterns were incorporated into this project, and for third-party data bundled with it.

---

## Usage4Claude

The subscription usage feature (`src/core/pi-session/subscription-usage.ts`, `src/webview/components/SubscriptionUsageOverlay.vue`) is based on the endpoint and response-shape research from the Usage4Claude menu-bar app.

- **Source**: https://github.com/f-is-h/Usage4Claude
- **Ported patterns**: Claude `/api/oauth/usage` and Codex `/backend-api/wham/usage` endpoint URLs and required request headers (including the browser-like Cloudflare header set), usage/rate-limit and extra-usage/credits response shapes, and the string/int/double credits-balance normalization approach

```
MIT License

Copyright (c) 2025 f-is-h

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Agency Agents (AgentLand)

The team module's specialist agent profiles (`agent-profiles/`) are based on agent personality definitions from the Agency Agents project. The native subagent prompts (`src/core/pi-session/subagents/default-agents.ts`) also distill three of its engineering templates: Explore from codebase-onboarding-engineer, Plan from software-architect, and general-purpose from minimal-change-engineer.

- **Source**: https://github.com/msitarzewski/agency-agents
- **Ported patterns**: Agent identity profiles, domain expertise definitions, core mission descriptions, critical rules and guardrails; distilled exploration/planning/minimal-change guidance for the native subagents

```
MIT License

Copyright (c) 2025 AgentLand Contributors (msitarzewski)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Caveman

The custom system prompt (`src/core/pi-session/system-prompt.ts`) integrates caveman-lite output rules, a terse communication style adapted from the Caveman Claude Code skill.

- **Source**: https://github.com/JuliusBrussee/caveman
- **Ported patterns**: Lite-level filler/hedging/pleasantry elimination rules, action-first response pattern, auto-clarity exception for safety-critical text, code/commit boundary rules

```
MIT License

Copyright (c) 2026 Julius Brussee

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Code Review Graph

The compass module (`src/core/compass/`) v2 rewrite (v1.7.0) is a TypeScript port of the code-review-graph Python project's architecture: SQLite schema, AST extraction pipeline, impact analysis via BFS, execution flow tracing, community detection, FTS5 search, and incremental update strategy.

- **Source**: https://github.com/tirth8205/code-review-graph
- **Ported patterns**: SQLite graph schema (nodes/edges/flows/communities tables), FTS5 content-sync triggers, recursive impact traversal, git-based incremental updates, risk scoring factors, flow criticality formula, Louvain community detection pipeline, Vue SFC script block extraction, tsconfig path alias resolution

```
MIT License

Copyright (c) 2026 Tirth Kanani

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Material Icon Theme

The desktop app's Material file icons (`src/desktop/shell/material-icons.ts`) are the SVG icons of the material-icon-theme npm package, bundled to `dist/desktop-shell/file-icons/` with this licence beside them, and its file and folder associations, generated into `src/desktop/shell/generated/file-icons.json` by `scripts/generate-file-icons.ts`.

- **Source**: https://github.com/material-extensions/vscode-material-icon-theme

```
The MIT License (MIT)
Copyright (c) 2025 Material Extensions

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

---

## Material Color Utilities

The desktop app's theme render page (`dist/desktop-shell/assets/theme-render.js`) bundles @material/material-color-utilities 0.4.0 to propose a theme's colors from a wallpaper (`src/desktop/shell/themes/wallpaper-palette.ts`). No other bundle includes it.

- **Source**: https://github.com/material-foundation/material-color-utilities
- **License**: Apache License 2.0 (full text under "Apache License 2.0" below)

```
Copyright 2021 Google LLC

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

     http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

---

## fflate

Damocles Core (`dist/extension.cjs` and the desktop app's `dist/core-host.js`) and the desktop app's main process (`dist/desktop/main.js`) bundle fflate 0.8.3's zip writer and deflate as the bundle and export zip writer (`src/core/bundles/zip-write.ts`), which writes artifact, design and theme bundles and a design's image export. It reads no file itself, and Damocles reads zips with Node's zlib (`src/core/bundles/zip-read.ts`). The desktop app's PDF merge worker (`dist/pdf-merge-worker.js`) and PDF view (`dist/desktop-viewer/assets/pdf.js`) bundle it with pdf-lib (below).

- **Source**: https://github.com/101arrowz/fflate
- **License**: MIT

```
MIT License

Copyright (c) 2026 Arjun Barrett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## es-module-lexer

Damocles Core (`dist/extension.cjs` and the desktop app's `dist/core-host.js`) bundles es-module-lexer 3.0.6's pure JavaScript build (`dist/lexer.asm.js`, its only module in the bundle) to find the imports of a standalone page's module scripts (`src/core/page-folders/standalone-page.ts`). Core loads none of its WebAssembly builds.

- **Source**: https://github.com/guybedford/es-module-lexer
- **License**: MIT

```
MIT License
-----------

Copyright (C) 2018-2022 Guy Bedford

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## pdf-lib (@cantoo/pdf-lib), the PDF merge worker's bundle and the PDF view's print copy

The desktop app's PDF merge worker (`dist/pdf-merge-worker.js`, `src/desktop/pdf-merge-worker/`) bundles @cantoo/pdf-lib 2.11.1 to merge the pages of a design's PDF export into one file with its bookmarks and metadata. esbuild bundles pdf-lib's ES build whole, so the worker also holds what pdf-lib carries and imports, each listed below: its vendored standard font metrics and UPNG, code it ported from base64-arraybuffer, PDFKit, pdf.js and XPDF, and its dependencies fflate 0.8.3, tslib 2.8.1, culori 4.0.2 (color conversion), node-html-better-parser 1.5.9 (pdf-lib's SVG and XFA form parsing) and html-entities 2.6.0 (that parser's entities).

The desktop app's PDF view (`dist/desktop-viewer/assets/pdf.js`, built by `vite.viewer.config.ts`) bundles the same pdf-lib, with everything above, to build the clean copy a PDF tab prints (`src/desktop/viewer/clean-print-copy.ts`). Per the build's module list it also holds @cantoo/fontkit 2.0.12, which embeds the Liberation Sans font the view already ships for a filled field pdf.js drew no appearance for, and what fontkit carries and imports, each listed below: its vendored unicode-properties and unicode-trie, restructure 3.0.2, dfa 1.2.0, brotli 1.3.3 (its decoder only) and base64-js 1.5.1. No other bundle of the app holds pdf-lib or fontkit.

### @cantoo/pdf-lib

- **Source**: https://github.com/cantoo-scribe/pdf-lib (a maintained fork of https://github.com/Hopding/pdf-lib)
- **License**: MIT

```
MIT License

Copyright (c) 2019 Andrew Dillon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### pdf-lib's standard fonts (vendored `@pdf-lib/standard-fonts`)

The metrics of the 14 standard PDF fonts, from Adobe's Core 14 AFM files, packaged by Andrew Dillon.

- **License**: MIT (the package); the AFM files' own terms (the metrics)

```
MIT License

Copyright (c) 2018 Andrew Dillon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Each font's metrics keep its AFM file's notice: Copyright (c) 1985, 1987, 1988, 1989, 1990, 1991, 1992, 1993, 1997 Adobe
Systems Incorporated (the years vary by font). All Rights Reserved. Helvetica and Times are trademarks of Linotype-Hell AG
and/or its subsidiaries; ITC Zapf Dingbats is a registered trademark of International Typeface Corporation. Adobe's terms
for the AFM files (`MustRead.html`):

```
This file and the 14 PostScript(R) AFM files it accompanies may be used, copied, and distributed for any purpose and
without charge, with or without modification, provided that all copyright notices are retained; that the AFM files are not
distributed without this file; that all modifications to this file or any of the AFM files are prominently noted in the
modified file(s); and that this paragraph is not modified. Adobe Systems has no responsibility or obligation to support the
use of the AFM files.
```

pdf-lib modified the AFM files by converting each into compressed JSON of its fields, its copyright `Notice` kept.

### UPNG (vendored `@pdf-lib/upng`)

- **Source**: https://github.com/photopea/UPNG.js
- **License**: MIT

```
MIT License

Copyright (c) 2017 Photopea

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Code pdf-lib ported

- **base64-arraybuffer**: MIT, Copyright (c) 2012 Niklas von Hertzen, https://github.com/niklasvh/base64-arraybuffer.
  The base64 tables and coders of pdf-lib's `utils/base64.js` and its standard fonts' `utils.js`.
- **PDFKit**: MIT, Copyright (c) 2014 Devon Govett, https://github.com/foliojs/pdfkit.
  The SVG path parser of pdf-lib's `api/svgPath.js`.
- **pdf.js**: Apache-2.0, Copyright 2012 Mozilla Foundation, https://github.com/mozilla/pdf.js.
  pdf-lib's stream decoders (`core/streams/`) and `core/crypto.js`.
- **XPDF**: Apache-2.0 as ported by pdf.js, Copyright 1996-2003 Glyph & Cog, LLC, https://www.xpdfreader.com.
  The flate decoder of pdf-lib's `core/streams/FlateStream.js`.

The Apache-2.0 ports are distributed under the Apache License 2.0, whose full text is under "Apache License 2.0" below.

### fflate

fflate 0.8.3, under the MIT license whose text is in the "fflate" section above, inflates and deflates pdf-lib's streams.

### tslib

- **Source**: https://github.com/Microsoft/tslib
- **License**: 0BSD

```
Copyright (c) Microsoft Corporation.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```

### culori

- **Source**: https://github.com/Evercoder/culori
- **License**: MIT

```
MIT License

Copyright (c) 2018 Dan Burzo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### node-html-better-parser

- **Source**: https://github.com/Sharcoux/node-html-parser
- **License**: MIT

```
Copyright 2019 Tao Qiufeng

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### html-entities

- **Source**: https://github.com/mdevils/html-entities
- **License**: MIT

```
Copyright (c) 2021 Dulin Marat

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### @cantoo/fontkit

In the PDF view's bundle only. Its vendored unicode-properties and unicode-trie (Devon Govett, MIT, the same terms below)
carry character properties derived from the Unicode Character Database, © Unicode, Inc., under the Unicode License v3
(https://www.unicode.org/license.txt).

- **Source**: https://github.com/cantoo-scribe/fontkit (a maintained fork of https://github.com/foliojs/fontkit)
- **License**: MIT

```
MIT License

Copyright (c) 2014-present Devon Govett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### restructure

In the PDF view's bundle only, fontkit's binary table reader.

- **Source**: https://github.com/foliojs/restructure
- **License**: MIT, Copyright (c) 2015-present Devon Govett, under the MIT terms quoted for @cantoo/fontkit above.

### dfa

In the PDF view's bundle only, fontkit's state machines for complex script shaping.

- **Source**: https://github.com/foliojs/dfa
- **License**: MIT, Copyright (c) Devon Govett, under the MIT terms quoted for @cantoo/fontkit above.

### brotli

In the PDF view's bundle only, fontkit's WOFF2 decoder (`brotli/decompress.js`; the encoder is not bundled). brotli.js is
MIT, Copyright (c) Devon Govett, under the MIT terms quoted for @cantoo/fontkit above; its decoder is a port of Google's
Brotli decoder, Copyright 2013 Google Inc., under the Apache License 2.0, whose full text is under "Apache License 2.0" below.

- **Source**: https://github.com/foliojs/brotli.js

### base64-js

In the PDF view's bundle only, brotli's decoder dictionary's decoder.

- **Source**: https://github.com/beatgammit/base64-js
- **License**: MIT

```
The MIT License (MIT)

Copyright (c) 2014 Jameson Little

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## axe-core

The desktop app's main bundle (`dist/desktop/main.js`) carries axe-core 4.14.0 unmodified, with its own copyright notice kept in place, and the design renderer process runs it in an isolated world of an artifact page to find accessibility problems after an agent's turn (`src/desktop/main/design/design-runner.ts`). Its Source Code Form is available from the source below and from the npm package `axe-core@4.14.0`.

- **Source**: https://github.com/dequelabs/axe-core
- **License**: MPL-2.0 (https://mozilla.org/MPL/2.0/)

```
axe v4.14.0
Copyright (c) 2015 - 2026 Deque Systems, Inc.

Your use of this Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at http://mozilla.org/MPL/2.0/.

This entire copyright notice must appear in every copy of this file you
distribute or in any file that contains substantial portions of this source
code.
```

## jsonc-parser

Damocles Core (`dist/extension.cjs` and the desktop app's `dist/core-host.js`) bundles jsonc-parser 3.3.1 to read VS Code color themes written as JSON with comments (`src/core/themes/vscode-import.ts`) and `models.json` (`src/core/pi-session/user-models/`). It reads no file itself.

- **Source**: https://github.com/microsoft/node-jsonc-parser
- **License**: MIT

```
The MIT License (MIT)

Copyright (c) Microsoft

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Ajv and its runtime dependencies

Damocles Core (`dist/extension.cjs`, the desktop app's `dist/core-host.js` and each server package's `dist/core-host.js`) bundles Ajv 8.20.0 to validate `models.json` against pi's shipped JSON Schema (`src/core/pi-session/user-models/validate.ts`), and with it the three packages Ajv's draft 2020-12 validator loads: fast-deep-equal 3.1.3, fast-uri 3.1.0 and json-schema-traverse 1.0.0. None of them reads a file.

### Ajv

- **Source**: https://github.com/ajv-validator/ajv
- **License**: MIT

```
The MIT License (MIT)

Copyright (c) 2015-2021 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### fast-deep-equal

- **Source**: https://github.com/epoberezkin/fast-deep-equal
- **License**: MIT

```
MIT License

Copyright (c) 2017 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### fast-uri

- **Source**: https://github.com/fastify/fast-uri
- **License**: BSD-3-Clause

```
Copyright (c) 2011-2021, Gary Court until https://github.com/garycourt/uri-js/commit/a1acf730b4bba3f1097c9f52e7d9d3aba8cdcaae
Copyright (c) 2021-present The Fastify team
All rights reserved.

The Fastify team members are listed at https://github.com/fastify/fastify#team.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * The names of any contributors may not be used to endorse or promote
      products derived from this software without specific prior written
      permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS AND CONTRIBUTORS BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

                                  *   *   *

The complete list of contributors can be found at:
- https://github.com/garycourt/uri-js/graphs/contributors
```

### json-schema-traverse

- **Source**: https://github.com/epoberezkin/json-schema-traverse
- **License**: MIT

```
MIT License

Copyright (c) 2017 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## yaml

Damocles Core (`dist/extension.cjs` and the desktop app's `dist/core-host.js`) bundles yaml 2.9.0 to read design front matter (`src/core/design/`) and base16 and base24 color schemes (`src/core/themes/base16-import.ts`). It reads no file itself.

- **Source**: https://github.com/eemeli/yaml
- **License**: ISC

```
Copyright Eemeli Aro <eemeli@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

## CSSTree

Damocles Core (`dist/extension.cjs` and the desktop app's `dist/core-host.js`), the desktop main process and the shell page bundle css-tree 3.2.1's parser, walker and generator to sanitize a theme's custom CSS (`src/shared/themes/css-sanitizer.ts`). Its generator brings source-map-js 1.2.1 (BSD-3-Clause, below). css-tree's lexer and its mdn-data definitions are not bundled.

- **Source**: https://github.com/csstree/csstree
- **License**: MIT

```
Copyright (C) 2016-2026 by Roman Dvornov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### source-map-js

- **Source**: https://github.com/7rulnik/source-map-js
- **License**: BSD-3-Clause

```
Copyright (c) 2009-2011, Mozilla Foundation and contributors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the names of the Mozilla Foundation nor the names of project
  contributors may be used to endorse or promote products derived from this
  software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## pi-anthropic-auth

Each server package ships the pi extension `@gotgenes/pi-anthropic-auth` at the commit pinned in `src/core/pi-session/subscription-pin.json`, in `dist/subscription-plugin/` with this licence beside it. A daemon's core sends a Claude subscription request through it when the client behind the request chose the included allowance.

- **Source**: https://github.com/gotgenes/pi-anthropic-auth

```
MIT License

Copyright (c) 2026 Christopher D. Lasher

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Voice sidecar model and runtime attribution

The voice sidecar (`python/damocles_voice_sidecar/`) downloads and loads several
third-party models at runtime, and ships against several third-party Python
packages installed into the sidecar venv. This section lists every model and
runtime component whose license requires attribution or whose origin we want
recorded for supply-chain provenance.

### Parakeet TDT 0.6B v2 (NVIDIA), CC-BY-4.0

The English ASR model used by the wake-word path is NVIDIA's
`parakeet-tdt-0.6b-v2`. CC-BY-4.0 requires visible attribution.

- **Model**: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2
- **License**: Creative Commons Attribution 4.0 International (CC-BY-4.0),
  https://creativecommons.org/licenses/by/4.0/
- **Use**: downloaded by the voice runtime installer to
  `<modelsDir>/parakeet_tdt_0_6b_v2/v2.0.0/parakeet-tdt-0.6b-v2.nemo` and
  loaded by `engines/asr_parakeet.py` via NeMo's
  `EncDecRNNTBPEModel.restore_from`. No modifications are made; the model
  is used as published.
- **Attribution**: "Parakeet TDT 0.6B v2 by NVIDIA, licensed under
  CC-BY-4.0."

### NeMo Toolkit (NVIDIA), Apache-2.0

`nemo_toolkit[asr]` is the inference framework loading Parakeet.

- **Source**: https://github.com/NVIDIA/NeMo
- **License**: Apache License 2.0 (full text under "Apache License 2.0" below)
- **Use**: `engines/asr_parakeet.py` imports `nemo.collections.asr`.

### sherpa-onnx (k2-fsa), Apache-2.0

The wake-phrase detector: streaming keyword spotting for the phrase set in
`damocles.voice.wakeWord`. The `sherpa_onnx` Python package (pinned at
1.13.8) is installed into the sidecar venv; its native libraries come from
`sherpa-onnx-core`, below.

- **Source**: https://github.com/k2-fsa/sherpa-onnx
- **License**: Apache License 2.0 (full text under "Apache License 2.0" below)
- **Use**: the sidecar's wake engine imports `sherpa_onnx` and runs its
  keyword spotter on the bundled model below.

### sherpa-onnx-core (k2-fsa), Apache-2.0

The native half of sherpa-onnx, which `sherpa-onnx==1.13.8` requires at
the same version: the sherpa-onnx C and C++ API libraries and their own
build of onnxruntime (MIT, see below), installed into the sidecar venv.

- **Source**: https://github.com/k2-fsa/sherpa-onnx
- **Package**: https://pypi.org/project/sherpa-onnx-core/1.13.8/
- **License**: Apache License 2.0 (`License: Apache-2.0` in the wheel's
  metadata; the repository's `LICENSE` is the Apache License 2.0; full text
  under "Apache License 2.0" below)
- **Use**: loaded by `sherpa_onnx` when the wake engine creates its
  keyword spotter.

### SentencePiece (Google), Apache-2.0

The tokenizer that turns the wake phrase into the keyword-spotting
model's BPE pieces.

- **Source**: https://github.com/google/sentencepiece
- **Package**: https://pypi.org/project/sentencepiece/0.2.2/ (pinned at
  0.2.2)
- **License**: Apache License 2.0 (`License-Expression: Apache-2.0` in the
  wheel's metadata; the `LICENSE` at tag v0.2.2 is the Apache License 2.0;
  full text under "Apache License 2.0" below)
- **Use**: the wake engine encodes the phrase with the bundled
  `bpe.model` through `sentencepiece.SentencePieceProcessor`.

### sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01, Apache-2.0

The keyword-spotting model, a 3.3M-parameter streaming zipformer
transducer. Its int8 encoder, decoder and joiner (`.onnx`), `tokens.txt`
and `bpe.model` are extracted from the release archive at build time and
bundled in
`python/damocles_voice_sidecar/damocles_voice_sidecar/models/wake/`.

- **Source**: https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models
- **Archive**:
  https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2
  (size and SHA-256 of the archive and of each file pinned in
  `MODEL_MANIFEST.json`'s `wake_model`)
- **License**: Apache License 2.0. The model's authors license the weights
  under Apache-2.0 (full text under "Apache License 2.0" below).
- **Training data**: trained on GigaSpeech XL
  (https://github.com/SpeechColab/GigaSpeech), whose dataset terms permit
  non-commercial research and education use. Those terms govern the
  dataset; the released weights are licensed by their authors under
  Apache-2.0.

### Silero VAD, MIT

Voice-activity detection inserted between the wake detector and ASR.

- **Source**: https://github.com/snakers4/silero-vad
- **License**: MIT
- **Use**: `engines/vad_silero.py` loads the bundled `silero_vad.onnx`
  via `onnxruntime`.

### PyTorch, BSD-3-Clause

The tensor + inference backend for VibeVoice and Parakeet.

- **Source**: https://github.com/pytorch/pytorch
- **License**: BSD 3-Clause
- **Use**: installed into the sidecar venv via the indygreg
  python-build-standalone runtime, with CUDA wheels matched to the host
  driver.

### Hugging Face Transformers, Apache-2.0

VibeVoice's `from_pretrained` plumbing.

- **Source**: https://github.com/huggingface/transformers
- **License**: Apache License 2.0 (full text under "Apache License 2.0" below)
- **Use**: vendored VibeVoice modules subclass `PreTrainedModel`.

### diffusers + accelerate (Hugging Face), Apache-2.0

The DPM-Solver scheduler used by VibeVoice's diffusion head.

- **Sources**: https://github.com/huggingface/diffusers,
  https://github.com/huggingface/accelerate
- **License**: Apache License 2.0 (full text under "Apache License 2.0" below)

### websockets (Aymeric Augustin), BSD-3-Clause

The Python WebSocket server.

- **Source**: https://github.com/python-websockets/websockets
- **License**: BSD 3-Clause
- **Use**: `server.py`.

### sounddevice (Matthias Geier), MIT

Native microphone capture in the sidecar.

- **Source**: https://github.com/spatialaudio/python-sounddevice
- **License**: MIT
- **Use**: `mic_input.py`.

### NumPy, BSD-3-Clause

Tensor / array math throughout the sidecar (frame buffering, PCM
conversions, ASR input prep).

- **Source**: https://github.com/numpy/numpy
- **License**: BSD 3-Clause
- **Use**: `pipeline.py`, every `engines/*.py` module, mic frame
  reshaping in `mic_input.py`.

### torchaudio, BSD-2-Clause

Required by VibeVoice's vendored streaming-inference path for
resampling and tensor I/O.

- **Source**: https://github.com/pytorch/audio
- **License**: BSD 2-Clause
- **Use**: pulled in alongside torch by the runtime installer; imported
  transitively from `engines/tts_vibevoice.py`.

### soundfile (PySoundFile), BSD-3-Clause

Backend for `sounddevice`'s file-IO helpers and used directly by
`engines/audio_utils.py` (vendored VibeVoice's `AudioNormalizer`) for
PCM resampling routines.

- **Source**: https://github.com/bastibe/python-soundfile
- **License**: BSD 3-Clause
- **Use**: pulled into the sidecar venv as a `sounddevice`/VibeVoice
  transitive dep.

### onnxruntime (Microsoft), MIT

Inference runtime for the ONNX VAD model, and the runtime the
sherpa-onnx-core wheel carries for the keyword-spotting model.

- **Source**: https://github.com/microsoft/onnxruntime
- **License**: MIT
- **Use**: loaded by `engines/vad_silero.py` (Silero VAD); sherpa-onnx's
  keyword spotter runs on its own bundled build.

### cuda-python (NVIDIA), Apache-2.0

Required by NeMo's conditional compute graphs on CUDA. Installed only
when the runtime detects a CUDA-capable GPU and selects the cu121
torch channel; absent on CPU-only installs.

- **Source**: https://github.com/NVIDIA/cuda-python
- **License**: Apache License 2.0 (full text under "Apache License 2.0" below)
- **Use**: imported transitively by `nemo.collections.asr` for
  conditional graphs on Parakeet's TDT decoder.

### node-tar (npm), ISC

Streaming tarball extractor used by the runtime installer to unpack
the python-build-standalone interpreter bundle.

- **Source**: https://github.com/isaacs/node-tar
- **License**: ISC
- **Use**: `src/core/voice/runtime/python-installer.ts`.

### ws (websockets/ws), MIT

Node WebSocket client connecting the extension host to the Python
sidecar's local server.

- **Source**: https://github.com/websockets/ws
- **License**: MIT
- **Use**: `src/core/voice/sidecar/manager.ts`.

### python-build-standalone (indygreg), Python Software Foundation License

The hermetic Python interpreter the runtime installer downloads to
`~/.damocles/voice/runtime/python/`.

- **Source**: https://github.com/indygreg/python-build-standalone
- **License**: Python Software Foundation License
- **SHA-256 verified**: `src/core/voice/runtime/tarball-checksums.json`
  records the expected digest of every supported tarball; the installer
  refuses to extract a non-matching archive.

---

## VibeVoice

The voice sidecar's TTS engine vendors a subset of microsoft/VibeVoice: the model architecture, processor, and DPM-Solver scheduler required to run `VibeVoice-Realtime-0.5B`. The upstream `streamingtts` install pulls heavy unused dependencies (gradio, fastapi, uvicorn, aiortc), so only the streaming-inference closure is copied.

- **Source**: https://github.com/microsoft/VibeVoice
- **Pinned commit**: `e73d1e17c3754f046352014856a922f8208fb5d3`
- **Vendored path**: `python/damocles_voice_sidecar/damocles_voice_sidecar/vendor/vibevoice/`
- **Vendored modules**: `modular/configuration_vibevoice.py`, `modular/configuration_vibevoice_streaming.py`, `modular/modeling_vibevoice_streaming.py`, `modular/modeling_vibevoice_streaming_inference.py`, `modular/modular_vibevoice_diffusion_head.py`, `modular/modular_vibevoice_text_tokenizer.py`, `modular/modular_vibevoice_tokenizer.py`, `modular/streamer.py`, `processor/audio_utils.py`, `processor/vibevoice_streaming_processor.py`, `processor/vibevoice_tokenizer_processor.py`, `schedule/dpm_solver.py`
- **Local modifications**:
  - Every absolute `from vibevoice.X …` import was rewritten to a relative form so the vendored package resolves without a top-level `vibevoice` install on `sys.path`. Specifically: two `from vibevoice.schedule.dpm_solver import DPMSolverMultistepScheduler` (in `modular/modeling_vibevoice_streaming.py` and `modular/modeling_vibevoice_streaming_inference.py`) → `from ..schedule.dpm_solver import …`, and one in-function `from vibevoice.modular.modular_vibevoice_text_tokenizer import …` (inside `processor/vibevoice_streaming_processor.py:VibeVoiceStreamingProcessor.from_pretrained`) → `from ..modular.modular_vibevoice_text_tokenizer import …`
  - `processor/audio_utils.py` was reduced to just the `AudioNormalizer` class. The upstream file's ffmpeg-based decoders (`load_audio_use_ffmpeg`, `load_audio_bytes_use_ffmpeg`, `_run_ffmpeg`, `_FFMPEG_SEM`, `COMMON_AUDIO_EXTS`) were removed because the streaming-inference path receives PCM directly from the sidecar. Those helpers were unreachable in our build, and shelling out to ffmpeg with raw filenames is an attractive nuisance for a future caller.
```
MIT License

Copyright (c) 2025 Microsoft

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## pi (agent runtime)

Damocles runs on the **pi** agent runtime and redistributes it: the `@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-codemode` and `@earendil-works/pi-telemetry` packages ship in the VSIX and the desktop app as real `node_modules` (kept external and loaded via dynamic `import()`, not bundled into `dist/extension.cjs`). They are the agent engine behind every session: provider auth, the streaming agent loop, tool dispatch, the extension plumbing Damocles builds on, (pi-mcp) the MCP client protocol, transports and OAuth, (pi-schema) the validation of tool arguments, (pi-codemode) sandboxed JavaScript that calls injected tools, and (pi-telemetry) pi-ai's telemetry contracts. Listed here for attribution and MIT compliance because the published packages declare `"license": "MIT"` but do not carry their own `LICENSE` file. `@earendil-works/pi-schema` adapts TypeBox's string format checks (`dist/formats/typebox/`) and ships TypeBox's license as `THIRD_PARTY_NOTICES/typebox-LICENSE`, which the VSIX and the desktop app keep.

- **Source**: https://github.com/earendil-works/pi
- **Packages**: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-codemode`, `@earendil-works/pi-telemetry`
- **Use**: the sole agent backend (`PiSession` / `PiRuntime` in `src/core/pi-session/`) and the MCP client layer under Damocles' host layer (`src/core/pi-session/mcp/`), redistributed as node_modules

```
MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## pi-subagents

The native subagent engine (`src/core/pi-session/subagents/`) is a port of the pi-subagents extension's core engine: the agent registry, markdown-agent frontmatter parser, embedded default agents, concurrency-limited agent manager, session runner, prompt builder, skill preloader, enabled-models scope resolver, JSONL transcript writer, and filesystem-safety helpers. The source repo's TUI, CLI, scheduler, worktree isolation, context-inheritance, agent-memory, and cross-extension RPC were dropped; the pi-runtime boundary was rewired onto Damocles' own runtime, permission gate, and webview.

- **Source**: https://github.com/tintinweb/pi-subagents (`@tintinweb/pi-subagents` v0.10.3)
- **Ported patterns**: unified default+markdown agent registry, `tools:`/`extensions:`/`skills:` frontmatter parsing, embedded `general-purpose`/`Explore`/`Plan` agents, background concurrency queue with FIFO drain, per-agent session lifecycle + steering + graceful turn-limit enforcement, `replace`/`append` system-prompt builder, skill preloading, `enabledModels` scope resolution, JSONL output transcripts, symlink/path-traversal filesystem guards

```
MIT License

Copyright (c) 2026 tintinweb

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Visual Studio Code (Code - OSS)

Parts of the desktop app adapt Visual Studio Code source, rewritten for Damocles: the Quick Open file scoring, the search view's case-preserving replace and query rules, the Search Editor's `.code-search` format and the grammar that colours its results, the integrated terminal's shell detection, pty handling, flow control, link detection, paste warning, shell integration scripts, command marks and navigation, the sidebar's section sizing, and source control's git output parsers, status groups, decorations, discard confirmations, repository discovery, list sorting, menus, commit flow and questions, commit message history and its recall keys, branch name input, remotes, fetch, pull, push, sync, clone, askpass and autofetch, branches, stash, tags and worktrees, the Repositories view, settings and palette titles, and the editor's git integration: hunk staging and revert (`applyLineChanges` and the selected-range rules of git's `staging.ts`), the merge conflict parser and merge editor labels, the quick diff and its provider rules, blame and the timeline, and the Graph: its lanes and its history view logic; and the remote Ports: finding URLs in terminal output, listening sockets as forwarding candidates, port attributes, restored forwards and their expiry, the automatic-forwarding fallback and its Undo, and Change Local Port's check; and the server build's clamp of Node's PT_LOAD alignment, so a server package runs on WSL 1; and the Keep both names of Files' copies; and the GitHub sign-in flows (PKCE through a loopback redirect, device code, the token scope check and revoke) and the typed server URL rules; and the GitHub file and commit links, their published check, and the clone picker's GitHub listing; and the protected branches GitHub's rulesets give; and the commit authors' GitHub pictures (the no-reply address, assignable users and commit author queries); and publish and fork on a denied push: the flow of `extensions/github/src/publish.ts` and `pushErrorHandler.ts`, the repository name sanitizer, and `PR_TEMPLATE_FILES` (`src/core/forge/publish.ts`, `src/shared/forge/publish.ts`, `src/desktop/main/forge/publish-flow.ts`).

- **Source**: https://github.com/microsoft/vscode
- **Adapted code**:
  - `src/core/quick-open/fuzzy-match.ts` from `src/vs/base/common/fuzzyScorer.ts` (`scoreFuzzy`, `prepareQuery`, `scoreItemFuzzy`, `compareItemsByFuzzyScore`)
  - `src/shared/text-search.ts` from `src/vs/base/common/search.ts` (`buildReplaceStringWithCasePreserved`), `isMultilineRegexSource` from `src/vs/editor/common/model/textModelSearch.ts` and the `parseReplaceString` escapes from `src/vs/editor/contrib/find/browser/replacePattern.ts`; its line-break handling (`crlfLineBreaks`) from `src/vs/workbench/services/search/node/ripgrepTextSearchEngine.ts` (`fixRegexNewline`, `fixNewline`)
  - `src/desktop/main/search/search-service.ts` (`findBufferMatches`) from `src/vs/editor/common/model/textModelSearch.ts`
  - `src/desktop/main/search/search-editor-format.ts` from `src/vs/workbench/contrib/searchEditor/browser/searchEditorSerialization.ts`
  - `src/desktop/shell/editor/search-result-language.ts` from `extensions/search-result/syntaxes/generateTMLanguage.js`
  - `src/desktop/workspace/search/rg-args.ts` (`splitGlobAware` and the include and exclude glob rules) from `src/vs/base/common/glob.ts`
  - `src/desktop/shell/terminal/pty-resize.ts` from `src/vs/workbench/contrib/terminal/browser/terminalResizeDebouncer.ts` (the resize delay)
  - `src/desktop/main/terminal/terminal-service.ts` (the split group model: a pane right of its source, equal sizes after a split or a removal, the active pane after a removal, pane focus wrapping, Unsplit, Focus Next and Previous Terminal Group) from `src/vs/workbench/contrib/terminal/browser/terminalGroup.ts` and `terminalGroupService.ts`
  - `src/desktop/main/commands.ts` (the Split, Unsplit, Focus Pane, Focus Terminal Group and Resize Pane titles, keys and `when` clauses) from `src/vs/workbench/contrib/terminal/browser/terminalActions.ts`
  - `src/desktop/main/terminal/user-profiles.ts` and `executable-path.ts` (user profiles merged over detected ones, the first existing path, the PATH and PATHEXT lookup) from `src/vs/platform/terminal/node/terminalProfiles.ts` (`applyConfigProfilesToMap`, `validateProfilePaths`) and `src/vs/base/node/processes.ts` (`findExecutable`), and the `damocles.desktop.terminal.profiles` schema from `src/vs/platform/terminal/common/terminalPlatformConfiguration.ts`
  - `src/desktop/shell/terminal/terminal-split.ts` and `TerminalPanes.vue` (split pane sizing: SplitPaneMinSize, ResizePartCellCount, resizePane, distributeViewSizes) from `terminalGroup.ts`, and the sash resize order from `src/vs/base/browser/ui/splitview/splitview.ts`
  - `src/desktop/shell/terminal/TerminalList.vue` (the split group prefixes and aria label) from `src/vs/workbench/contrib/terminal/browser/terminalTabsList.ts`
  - `src/desktop/main/commands.ts` (`keyFires`) and `src/desktop/main/menu.ts` (an accelerator run as a keybinding resolved against its when clause) from `src/vs/platform/menubar/electron-main/menubar.ts`
  - `src/desktop/preload/file-names.ts` (`fileNameProblem`) from `src/vs/workbench/contrib/files/browser/fileActions.ts` (`validateFileName`), and the Files name box's Enter, Escape and blur rules in `src/desktop/shell/components/FilesSection.vue` from `src/vs/workbench/contrib/files/browser/views/explorerViewer.ts`
  - `src/desktop/main/documents/document-service.ts` (`moved`) and `src/desktop/main/editor-pane.ts` (`fileMoved`) from `src/vs/workbench/services/editor/browser/editorService.ts` (`handleMovedFile`); the orphaned document rules and the Deleted tab decoration from `src/vs/workbench/services/textfile/common/textFileEditorModel.ts` (`setOrphaned`) and `src/vs/workbench/services/textfile/browser/textFileService.ts`
  - `src/desktop/main/editor-pane.ts` (`showResolved`) and `src/desktop/shell/editor/ConflictBar.vue` (the Compare tab's actions) from `src/vs/workbench/contrib/files/browser/editors/textFileSaveErrorHandler.ts`
  - `src/desktop/main/documents/document-service.ts` (`openMissing`) and `src/desktop/main/editor-pane.ts` (`restoreBackup`) from `src/vs/workbench/services/textfile/common/textFileEditorModel.ts` (`resolveFromBackup`, `doResolveFromBackup`) and `src/vs/workbench/services/workingCopy/common/workingCopyBackupTracker.ts` (`restoreBackups`)
  - `src/desktop/local-services/confine.ts` (`confineOrCreateFolder`) from `src/vs/platform/files/common/fileService.ts` (`writeFile`, `mkdirp`)
  - `src/desktop/shell/editor/editor-store.ts` (`moveModel`) from `src/vs/workbench/services/textfile/common/textFileEditorModelManager.ts` (`onWillRunWorkingCopyFileOperation`, `onDidRunWorkingCopyFileOperation`), and the view-state carry-over from `src/vs/workbench/contrib/files/browser/editors/textFileEditor.ts` (`moveEditorViewState`)
  - `src/desktop/main/documents/document-service.ts` (`write`, `inTurn`) and `src/desktop/shell/editor/editor-store.ts` (`save`, `startSave`, `saveNow`) from `src/vs/workbench/services/textfile/common/textFileEditorModel.ts` (`doSave`, `handleSaveSuccess`, `saveSequentializer`) and `src/vs/base/common/async.ts` (`TaskSequentializer`)
  - `src/shared/text-search.ts` (`compareSearchResults`) from `src/vs/workbench/contrib/search/browser/searchCompare.ts` (`searchMatchComparer`) and `src/vs/base/common/comparers.ts` (`compareFileNames`, `compareFileExtensions`, `comparePaths`); its replace case operations from `src/vs/workbench/services/search/common/replace.ts` (`ReplacePattern`)
  - `src/desktop/quick-open-worker/file-search.ts` (scoring only the previous result set when a query extends it, and scoring in batches between event-loop turns) from `src/vs/workbench/services/search/node/rawSearchService.ts` (`getResultsFromCache`, `sortResults`)
  - `src/shared/relative-path.ts` (the reserved Windows names) from `src/vs/base/common/extpath.ts` (`WINDOWS_FORBIDDEN_NAMES`)
  - `src/desktop/workspace/terminal/terminal-env.ts` (`langFromLocale`, the `LANG` check, and the integration variables a terminal never inherits) from `src/vs/workbench/contrib/terminal/common/terminalEnvironment.ts` (`shouldSetLangEnvVariable`, `getLangEnvVariable`) and `src/vs/base/common/processes.ts` (`sanitizeProcessEnvironment`); the Windows launch failure codes in `src/desktop/main/terminal/terminal-service.ts` from `src/vs/workbench/contrib/terminal/browser/terminalInstance.ts` (`parseExitResult`)
  - `src/desktop/main/editor-pane.ts` (diff titles from the file they show) from `src/vs/workbench/common/editor/diffEditorInput.ts` (`computeLabels`)
  - `src/desktop/main/files/increment-name.ts` (`incrementFileName`, its `simple` mode) from `src/vs/workbench/contrib/files/browser/fileActions.ts` (`incrementFileName`), and its cases in `src/desktop/main/files/__tests__/increment-name.test.ts` from `src/vs/workbench/contrib/files/test/browser/fileActions.test.ts`
  - `src/desktop/main/files/file-tree.ts` (`delete`, `deletePermanently`), `src/desktop/workspace/file-system.ts` (`deleteEntry`) and `src/desktop/main/files/files-failure.ts` from `src/vs/workbench/contrib/files/browser/fileActions.ts` (`deleteFiles`)
  - `src/desktop/workspace/terminal/profiles.ts` from `src/vs/base/node/powershell.ts` (where PowerShell 7 is looked for, in order) and `src/vs/platform/terminal/node/terminalProfiles.ts` (WSL distros, Docker Desktop's skipped)
  - `src/desktop/shell/terminal/terminal-link-parsing.ts` and its tests from `src/vs/workbench/contrib/terminalContrib/links/browser/terminalLinkParsing.ts` and `test/browser/terminalLinkParsing.test.ts`; `src/desktop/shell/terminal/terminal-links.ts` from `terminalLocalLinkDetector.ts` and `terminalLinkHelpers.ts`; `src/desktop/main/terminal/terminal-links.ts` from `terminalLinkResolver.ts`
  - `src/desktop/main/terminal/terminal-paste.ts` from `src/vs/workbench/contrib/terminalContrib/clipboard/browser/terminalClipboard.ts`, with xterm.js's paste preparation (`src/browser/Clipboard.ts`)
  - `resources/shell-integration/` (`shellIntegration-bash.sh`, `shellIntegration-{env,profile,rc,login}.zsh`, `shellIntegration.fish`, `shellIntegration.ps1`) from `src/vs/workbench/contrib/terminal/common/scripts/`, each keeping VS Code's MIT header
  - `src/desktop/workspace/terminal/shell-integration-injection.ts` from `getShellIntegrationInjection` in `src/vs/platform/terminal/node/terminalEnvironment.ts`; `src/desktop/main/terminal/shell-integration.ts` (OSC 633 parsing and value escapes) from `src/vs/platform/terminal/common/xterm/shellIntegrationAddon.ts`; the kill confirmation wording from `src/vs/workbench/contrib/terminal/browser/terminalService.ts`
  - `src/desktop/pty-host/screen.ts` (a headless xterm per pty, serialized for a page that loads again) from `src/vs/platform/terminal/node/ptyService.ts` (`XtermSerializer`)
  - `src/remote/persistent-protocol.ts` (the message header, sequenced messages with acks riding on outgoing traffic, the standalone ack and the keepalive with its event-loop load check) from `src/vs/base/parts/ipc/common/ipc.net.ts` (`PersistentProtocol`, `ProtocolConstants`)
  - `src/desktop/shell/terminal/terminal-commands.ts`, `terminal-marks.ts` and the command items of `terminal-menu.ts` from `src/vs/workbench/contrib/terminal/browser/xterm/markNavigationAddon.ts`, `decorationAddon.ts` and `src/vs/platform/terminal/common/capabilities/` (command and partial command detection)
  - `src/core/scm/parsers.ts` (`GitStatusParser`, `parseGitmodules`, the config section parser, the dubious-ownership match and `stripCommitMessageComments`) and its tests from `extensions/git/src/git.ts`, `extensions/git/src/model.ts` and `extensions/git/src/test/git.test.ts`; `splitInChunks` in `src/core/scm/git-runner.ts` from `extensions/git/src/util.ts`
  - `src/core/scm/repository.ts` (the status groups, letters, colours and strike-through, the commit, reset and clean arguments, the operation-in-progress checks, the .gitignore append and the conflict-marker check) from `extensions/git/src/repository.ts`, `git.ts` and `commands.ts`; `src/core/scm/discovery.ts` (the scan, the parent and unsafe repository rules, submodules) from `extensions/git/src/model.ts`; `src/core/scm/scm-service.ts` (the discard and stage confirmations, the parent repository notice; the tracked discard's "This is IRREVERSIBLE!" warning is replaced by where the trash keeps the changes, since Damocles trashes them first) and `src/desktop/main/scm/scm-host.ts` (the diff sides, titles and group views) from `extensions/git/src/commands.ts`, `repository.ts` and `decorationProvider.ts`; the git palette titles and when clauses in `src/desktop/main/commands.ts` and the git settings in `src/desktop/local-services/desktop-configuration.ts` from `extensions/git/package.json` and `package.nls.json`; the commit flow and its questions in `src/core/scm/scm-service.ts` (`commit`, `undoLastCommit`), the commit options, template read and undo in `src/core/scm/repository.ts`, and the save-before-commit prompt, branch name input, rename, delete, Open All Changes and Close All Unmodified Editors in `src/desktop/main/scm/scm-host.ts` from `extensions/git/src/commands.ts` (`smartCommit`, `undoCommit`, `promptForBranchName`, `rename`, `delete`, `openChanges`, `closeUnmodifiedEditors`), `repository.ts` (`commit`, `isBranchProtected`) and `git.ts` (`commit`, `getCommitTemplate`); the history rules in `src/core/scm/commit-history.ts` from `src/vs/base/common/history.ts` (`HistoryNavigator2`) and `src/vs/workbench/contrib/scm/common/scmService.ts`
  - `src/desktop/shell/scm/CommitBox.vue` (the history recall on Up and Down at the box's first and last position, and Alt to force it) from `src/vs/workbench/contrib/scm/browser/scm.contribution.ts` (`scm.viewPreviousCommit`, `scm.viewNextCommit`, `scm.forceViewPreviousCommit`, `scm.forceViewNextCommit`) and `src/vs/workbench/contrib/scm/browser/scmViewPane.ts` (`scmInputIsInFirstPosition`, `scmInputIsInLastPosition`)
  - `src/desktop/shell/scm/scm-list.ts` (the list order by name, path or status, and the tree's folders first) from `src/vs/workbench/contrib/scm/browser/scmViewPane.ts` (`SCMTreeSorter`)
  - `src/desktop/shell/scm/scm-menus.ts` (the `git.commit` submenu, the `scm/title` More Actions menu and the resource group and resource state menus and inline actions) from `extensions/git/package.json` (`menus`, `submenus`)
  - `src/desktop/shell/layout/section-sizes.ts` (`fitSections`, `yieldTo`) from `src/vs/base/browser/ui/splitview/splitview.ts` (`SplitView.layout`, `onViewChange`)
  - `src/desktop/pty-host/sessions.ts` and the terminal channels' flow control from `src/vs/platform/terminal/node/terminalProcess.ts` and `src/vs/platform/terminal/common/terminal.ts` (the exit flush window, the conpty spawn and kill throttle, the ignored resize-after-exit errors, and the 100,000 / 5,000 / 5,000 watermarks)
  - `src/core/scm/askpass/askpass-server.ts`, `src/desktop/askpass/askpass-main.ts` and `resources/askpass/askpass.sh`, `ssh-askpass.sh` (the askpass protocol shape: per-call environment naming a helper the scripts run as Node, one request carrying git's or ssh's prompt arguments and one answer, and the prompt classification) from `extensions/git/src/askpass.ts`, `askpass-main.ts`, `askpass.sh`, `ssh-askpass.sh` and `ipc/ipcServer.ts`
  - `src/core/scm/autofetch.ts` (fetch at once and then every period, and stop after a refused credential) from `extensions/git/src/autofetch.ts`
  - `src/core/forge/remote-url.ts` (the GitHub `owner/repo` form over https and scp-like ssh, generalized to every GitHub server) and the GitHub cases of `src/core/forge/__tests__/remote-url.test.ts` from `extensions/github/src/util.ts` (`getRepositoryFromUrl`)
  - `src/core/scm/sync.ts`, `remotes.ts`, `clone.ts` and the remote flows of `src/core/scm/scm-service.ts` and `src/desktop/main/scm/scm-host.ts` (the fetch, pull, push, force-with-lease, autostash, sync, publish, Add Remote and clone arguments, pickers, questions and folder naming) from `extensions/git/src/git.ts`, `repository.ts`, `commands.ts` and `cloneManager.ts`
  - `src/core/scm/artifacts.ts` (`parseStashes` from `parseGitStashes`, the for-each-ref format and ref rows from `getRefs` and `parseRefs`, the name-status letters from `parseGitChanges`, a detached HEAD's tag from `getHEADRef`, the stash view's base and untracked side from `_viewStash`) from `extensions/git/src/git.ts`, `commands.ts` and `artifactProvider.ts`; `src/core/scm/branches.ts`, `stash.ts`, `tags.ts` and `worktrees.ts` (the checkout, branch, delete, rename, merge, rebase, fast-forward, remote ref delete, stash, tag, ls-remote and worktree arguments and refusals, the worktree folder name and default path, and `sanitizeBranchName`, with its tests in `src/core/scm/__tests__/branch-name.test.ts`) from `extensions/git/src/git.ts`, `repository.ts` and `commands.ts`; `src/core/scm/worktree-roots.ts` (the worktree folder remembered per repository root) from `extensions/git/src/repository.ts` (`createWorktree`); `src/desktop/main/scm/ref-flows.ts` (the branch, ref, stash, tag, remote and worktree pickers, the branch name and worktree path inputs, the worktree path's folder button, the dirty checkout, unmerged branch, stash, tag and dirty worktree questions, save-before-stash, and the messages) from `extensions/git/src/commands.ts` (`_checkout`, `_branch`, `promptForBranchName`, `_deleteBranch`, `renameBranch`, `merge`, `rebase`, `_stash`, `pickStash`, `_stashDrop`, `stashDropAll`, `_viewStash`, `_createTag`, `deleteTag`, `deleteRemoteTag`, `pushTags`, `_createWorktree`, `getWorktreePath`, `deleteWorktree` and the `git.repositories.*` artifact commands) and `repository.ts` (`checkout`, `fastForwardBranch`, `createWorktree`, `deleteWorktree`)
  - `src/desktop/shell/scm/repositories-tree.ts` (`sortRefByName`, the worktree order, the branch, tag, stash and worktree rows and descriptions, the folder tree with its merged single-child chains, and the repeated-time hiding) and its tests from `extensions/git/src/artifactProvider.ts` (`sortRefByName`, `sortByWorktreeTypeAndNameAsc`, `provideArtifacts`) and `src/vs/workbench/contrib/scm/browser/scmRepositoriesViewPane.ts` (`RepositoryTreeDataSource`, `RepositoriesTreeCompressionDelegate`, `ArtifactRenderer`); `src/desktop/shell/scm/RepositoriesSection.vue` and `ArtifactRow.vue` (selection, expansion on the twistie or a double-click, the repeated time shown on hover, the inline actions) from `scmRepositoriesViewPane.ts` and `media/scm.css`; the Repositories row menus and titles in `src/desktop/shell/scm/scm-menus.ts` from `extensions/git/package.json` (`scm/artifactGroup/context`, `scm/artifact/context`, `git.repositories.stash`) and `package.nls.json`; Compare with... and the row copies in `src/desktop/main/scm/ref-flows.ts` and `scm-host.ts` from `extensions/git/src/commands.ts` (`artifactCompareWith`, `_openChangesBetweenRefs`, the `git.repositories.*Copy*` commands)
  - `src/core/scm/graph-lanes.ts` (the lane algorithm `toISCMHistoryItemViewModelArray`, `addIncomingOutgoingChangesHistoryItems`, `compareHistoryItemRefs` and the row geometry of `renderSCMHistoryItemGraph`) and its tests from `src/vs/workbench/contrib/scm/browser/scmHistory.ts` and `src/vs/workbench/contrib/scm/test/browser/scmHistory.test.ts`
  - `src/core/scm/history.ts` and the Graph's flows in `src/desktop/main/scm/scm-host.ts` and `ref-flows.ts` (the history log and its decorations, the merge base, the base ref resolution, the ref choice, cherry pick, Compare with Remote and Merge Base, the graph's Delete Remote Branch refusal) from `extensions/git/src/git.ts` (`log`, `getMergeBase`, `cherryPick`), `extensions/git/src/repository.ts` (`getBranchBase`, `getBranchBaseFromReflog`, `getDefaultRemote`), `extensions/git/src/historyProvider.ts`, `extensions/git/src/commands.ts` (`cherryPick`, `compareRef`, `compareWithRemote`, `compareWithMergeBase`, `deleteBranch2`) and `src/vs/workbench/contrib/scm/browser/scmHistoryViewPane.ts`
  - `src/shared/scm/apply-line-changes.ts` (`applyLineChanges`, `invertLineChange`, `compareLineChanges`, `intersectDiffWithRange`, `touchesModifiedSide`) from `extensions/git/src/staging.ts` (`applyLineChanges`, `invertLineChange`, `compareLineChanges`, `intersectDiffWithRange`, `getModifiedRange`)
  - `src/core/scm/staging.ts` (Stage and Unstage Selected Ranges, the index blob written from core, and the quick diff's original sides) from `extensions/git/src/commands.ts` (`_stageChanges`, `stageSelectedRanges`, `unstageSelectedRanges`) and `extensions/git/src/quickDiffProvider.ts`
  - `src/desktop/shell/editor/merge/conflict-parser.ts` and `code-lens.ts` (the conflict scan, the blocks and their replacement text, the lenses and the Accept and Compare commands) from `extensions/merge-conflict/src/mergeConflictParser.ts`, `documentMergeConflict.ts`, `codelensProvider.ts` and `commandHandler.ts`
  - `src/core/scm/merge.ts` (the merge editor's inputs and labels, the rebase swap and git's merge of the stages) from `extensions/git/src/commands.ts` (`openMergeEditor`, `runGitMerge`) and `extensions/git/src/git.ts` (`mergeFile`); `src/desktop/shell/editor/merge/MergeEditor.vue` (the layout and title actions) from `src/vs/workbench/contrib/mergeEditor/browser/view/mergeEditor.ts` and `browser/commands/commands.ts`
  - `src/desktop/shell/editor/quick-diff/quick-diff-compute.ts`, `gutter.ts` and `peek.ts` (the primary and secondary diffs, the change kinds and navigation, the gutter marks and the peek zone) from `src/vs/workbench/contrib/scm/browser/quickDiffModel.ts`, `quickDiffDecorator.ts`, `quickDiffWidget.ts` and `src/vs/editor/contrib/zoneWidget/browser/zoneWidget.ts`
  - `src/core/scm/blame.ts` and `src/desktop/shell/editor/blame.ts` (HEAD's blame, the line mapping through the quick diff's changes and the Not Committed Yet texts) from `extensions/git/src/blame.ts`
  - `src/core/scm/timeline.ts` (the file's history through renames, 50 entries a page, led by Staged Changes) from `extensions/git/src/timelineProvider.ts`
  - `src/shared/uri-template.ts` (the RFC 6570 template parser) from `src/vs/base/common/uriTemplate.ts`; in both hosts, the MCP resource picker (`src/webview/components/McpResourcePicker.vue`: Browse Resources shown while a server's capability is unknown, the template form and its 300 ms completion debounce, directory navigation) from `src/vs/workbench/contrib/mcp/browser/mcpServerActions.ts` (`BrowseResourcesAction`) and `mcpResourceQuickAccess.ts`, and the directory rule in `src/core/chat-panel/mcp-resource-attachments.ts` (`directoryChildren`) from `src/vs/workbench/contrib/mcp/common/mcpResourceFilesystem.ts` (`stat`, `readdir`)

  - `src/desktop/local-services/url-finder.ts` (the loopback and hostname URLs it reports, the hostname mapped to localhost, the Node inspector exception and Python's `HTTP on ... port` line; rewritten as a linear-time scanner) from `src/vs/workbench/contrib/remote/browser/urlFinder.ts`
  - `src/desktop/daemon/ports/linux-ports.ts` and `port-detector.ts` (every listening socket of the user as a candidate, matched to its process through the socket inodes of `/proc/<pid>/fd`, and the polling interval of twenty times the average scan, at least 2 s) from `src/vs/workbench/api/node/extHostTunnelService.ts` (`loadListeningPorts`, `loadConnectionTable`, `findPorts`, `NodeRemoteTunnel`'s candidate polling)
  - `src/desktop/main/remote/ports/port-forwarding.ts` (port attributes by port or range with an exact port over a range, the onAutoForward actions, restoring forwards per workspace and their two-week expiry) from `src/vs/workbench/services/remote/common/tunnelModel.ts` (`PortsAttributes`, `TUNNELS_TO_RESTORE`, `RESTORE_EXPIRATION_TIME`, `restoreForwarded`), and the fallback to output-only forwarding after the automatic-forward threshold and its Undo from `src/vs/workbench/contrib/remote/browser/remoteExplorer.ts` (`AutomaticPortForwarding`)
  - `src/desktop/main/remote/ports/ports-controller.ts` (Change Local Port's digits-only, 1 to 65535 check, and Forward a Port's `host:port` input) from `src/vs/workbench/contrib/remote/browser/tunnelView.ts` (`ChangeLocalPortAction`, `ForwardPortAction`)
  - `src/remote/mux.ts` and `src/remote/tunnel-pipe.ts` (one stream per forwarded TCP connection, the daemon connecting the loopback form of the bound address) from `src/vs/platform/remote/common/remoteAgentConnection.ts` (`ConnectionType.Tunnel`) and `src/vs/server/node/remoteExtensionHostAgentServer.ts`
  - `scripts/elf-load-align.ts` (every PT_LOAD `p_align` above 4 KiB of an x86-64 ELF executable clamped to 4 KiB, by a walk of its 56-byte program headers) from `build/gulpfile.reh.ts` (`patchElfLoadAlign`)
  - `resources/bin/damocles` and `damocles.cmd` (the app's binary run as Node on `cli.js` with `ELECTRON_RUN_AS_NODE`, the WSL branch that passes it through `WSLENV`, and the Git Bash, MSYS2 and Cygwin branch that names `cli.js` with `cygpath -m`) from `resources/win32/bin/code.sh`, `code.cmd`, `resources/linux/bin/code.sh` and `resources/darwin/bin/code.sh`
  - `resources/server-bin/remote-cli/damocles`, `damocles.cmd` and `helpers/browser.sh` (the server's own Node running the remote command, and `BROWSER` handing the address to the client) from `resources/server/bin/remote-cli/code-linux.sh`, `code.cmd` and `resources/server/bin/helpers/browser-linux.sh`, with `code.sh`'s `cygpath -m` branch for Git Bash, MSYS2 and Cygwin on a Windows host
  - `src/core/forge/oauth/pkce.ts`, `loopback-receiver.ts`, `web-flow.ts`, `device-flow.ts` and `token-sign-in.ts`, and `src/core/forge/providers/github/auth.ts` (PKCE S256, the loopback redirect receiver, `prompt=select_account` and `login=`, the device code poll, the token scope check through `X-OAuth-Scopes`, the token page with its scopes, and the app token revoke) from `extensions/github-authentication/src/flows.ts` and `githubServer.ts`; the typed server URL rules of `src/core/forge/server-url.ts` from `extensions/github-authentication/src/common/enterpriseConfiguration.ts` (`parseEnterpriseUri`)
  - `src/core/forge/links.ts` (each path segment encoded apart, the `#L<a>-L<b>` range and the blob and commit links) from `extensions/github/src/links.ts` (`encodeURIComponentExceptSlashes`, `rangeString`, `getLink`, `getCommitLink`); the published check of `ScmService.commitOnRemote` in `src/core/scm/scm-service.ts` from `ensurePublished` there; `src/core/forge/clone-sources.ts` (the account's repositories by last update, the search merged with that listing, `owner/name` searched under the owner, https or ssh by a setting) from `extensions/github/src/remoteSourceProvider.ts` (`GithubRemoteSourceProvider`)
  - `src/core/forge/providers/github/protection.ts` (the repository and rulesets GraphQL queries, the active branch rulesets that require a pull request, `includeParents`, the write-permission check and `~ALL` and `~DEFAULT_BRANCH` as globs) from `extensions/github/src/branchProtection.ts` (`GitHubBranchProtectionProvider`); `src/core/scm/branch-protection.ts` (the setting's globs, then the upstream remote's rules, each matched as included and not excluded) from `extensions/git/src/repository.ts` (`isBranchProtected`, `updateBranchProtectionMatchers`)
  - `src/core/forge/providers/github/history.ts` (the `assignableUsers(first: 100)` query, the commit author query, here aliased per commit, and the user id of a `users.noreply.github.com` address as an `avatars.githubusercontent.com/u/<id>` picture) and the per-repository user cache and email-then-name match of `src/core/forge/history.ts` from `extensions/github/src/historyItemDetailsProvider.ts` (`GitHubSourceControlHistoryItemDetailsProvider`) and `links.ts` (`getAvatarLink`)
```
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## GitLab Workflow

Damocles adapts the GitLab sign-in, token refresh, remote URL parsing, account resolution, CI, link, clone and publish code of the GitLab Workflow extension for VS Code in its Git hosting accounts, CI views, links, clone picker and Publish dialog (desktop). Each adapted file carries a header naming its source and this license.

- **Source**: https://gitlab.com/gitlab-org/gitlab-vscode-extension
- **Adapted code**:
  - `src/core/forge/providers/gitlab/auth.ts` from `src/desktop/accounts/auth_flows/oauth_flow.ts` (the authorize URL with PKCE S256 and the code exchange), `pat_flow.ts` (the token page and the token check), `src/desktop/gitlab/token_exchange_service.ts` and `src/desktop/gitlab/gitlab_service.ts` (`exchangeToken`: the `/oauth/token` refresh with the client id only)
  - `src/core/forge/providers/gitlab/user.ts` from `pat_flow.ts` (`GET /user` for a token's account)
  - `src/core/forge/accounts/refresh.ts` (one refresh in flight per account, the rotated tokens stored before use) from `src/desktop/gitlab/token_exchange_service.ts`
  - `src/core/forge/accounts/account-store.ts` (`makeAccountId`, `<server>|<user id>`) from `src/common/platform/gitlab_account.ts`
  - `src/core/forge/remote-url.ts` (`parseRemoteUrl` and `matchServer`: scp-like and bracketed ssh remotes, nested groups, the optional path prefix of an ssh remote) and the GitLab cases of `src/core/forge/__tests__/remote-url.test.ts` from `src/desktop/git/git_remote_parser.ts` (`normalizeSshRemote`, `parseGitLabRemote`) and `git_remote_parser.test.ts`
  - `src/core/forge/bindings/resolve.ts` (the resolution order and the access check that singles out the account able to reach the project) from `src/desktop/accounts/workspace_account_manager.ts` and `account_preselection_service.ts`
  - `src/core/forge/tools/gitlab.ts` (the pipelines of a ref, a pipeline's jobs with their retried attempts and the latest attempt of each, a job's retry and cancel, its trace) from `src/desktop/gitlab/get_pipeline_and_mr_for_branch.ts`, `api/get_pipelines_for_ref.ts` and `gitlab_service.ts` (`getJobsForPipeline`, `keepLatestAttempts`, `cancelOrRetryJob`, `getJobTrace`)
  - `src/core/forge/ci-gitlab.ts` (the pipeline a branch shows: its merge request's, else the branch's; the latest attempt of each job; the trace read again while the job runs) from `src/desktop/gitlab/get_pipeline_and_mr_for_branch.ts` and `src/desktop/ci/job_log_refresher.ts`
  - `src/core/forge/links.ts` (the GitLab `/-/blob/<sha>/<path>#L<a>-<b>` permalink) from `src/desktop/commands/openers.ts` (`getActiveFile`)
  - `src/core/forge/clone-sources.ts` (the GraphQL `projects(search, membership, first: 30, searchNamespaces)` query, empty repositories left out, the ssh and https clone URLs of each project) from `src/desktop/gitlab/clone/gitlab_remote_source.ts` (`getRemoteSources`, `remoteForProject`) and `src/desktop/gitlab/api/get_projects_with_repository_info.ts`
  - `src/core/forge/publish.ts` (the GraphQL `currentUser.groups(permissionScope: CREATE_PROJECTS)` namespace lookup, and `POST /projects` with `namespace_id`, `path` and `visibility`) from `src/desktop/gitlab/api/get_namespaces_where_user_can_create_projects.ts`, `src/desktop/gitlab/clone/pick_namespace.ts` and `src/desktop/gitlab/api/create_project.ts`
  - `CiLogParser` in `src/shared/forge/ci-log.ts` (SGR codes and the 256-color table, section markers and their times, runner timestamps and their continuation flag, folding ranges) from `src/desktop/ci/ansi.ts`, `ansi_decoration_provider.ts` and `job_log_folding_provider.ts`; `ansi.ts` is itself adapted from ANSI Colors (see iliazeus/vscode-ansi below)

```
MIT License

Copyright (c) 2020-present GitLab Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## ANSI Colors (iliazeus/vscode-ansi)

GitLab Workflow's `src/desktop/ci/ansi.ts`, which `CiLogParser` in `src/shared/forge/ci-log.ts` ports, is adapted from the ANSI Colors extension for VS Code: its SGR attribute and colour handling and its 256-colour table.

- **Source**: https://github.com/iliazeus/vscode-ansi
- **Adapted code**: `CiLogParser` in `src/shared/forge/ci-log.ts` (`applySgr`, `color256`) from `src/ansi.ts`

```
MIT License

Copyright (c) 2020 Ilia Pozdnyakov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## gopsutil

Damocles' remote daemon reads listening TCP sockets the way gopsutil does, rewritten in TypeScript: the `/proc/net/tcp` and `tcp6` rows and the socket-inode map read from `/proc/<pid>/fd` links without a shell, `lsof -F` on macOS, and on Windows the `MIB_TCPROW_OWNER_PID` and `MIB_TCP6ROW_OWNER_PID` row layouts of `GetExtendedTcpTable`, the port in network byte order in the low 16 bits, and the call that grows its buffer while the table outgrows it.

- **Source**: https://github.com/shirou/gopsutil
- **License**: BSD 3-Clause
- **Adapted code**:
  - `src/desktop/daemon/ports/linux-ports.ts` from `net/net_linux.go` (`processInet`, `getProcInodes`, `decodeAddress`)
  - `src/desktop/daemon/ports/darwin-ports.ts` from `net/net_unix.go` and `internal/common/common_unix.go` (`CallLsofWithContext`)
  - `src/desktop/daemon/ports/win32-ports.ts` from `net/net_windows.go` (`mibTCPRowOwnerPid`, `mibTCP6RowOwnerPid`, `getTableUintptr`, `getTCPConnections`)

```
gopsutil is distributed under BSD license reproduced below.

Copyright (c) 2014, WAKAYAMA Shirou
All rights reserved.

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

 * Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.
 * Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.
 * Neither the name of the gopsutil authors nor the names of its contributors
   may be used to endorse or promote products derived from this software without
   specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## MCP TypeScript SDK

`@earendil-works/pi-mcp` adapts OAuth code from the MCP TypeScript SDK and ships the SDK's license as `THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt`, which the VSIX and the desktop app keep. Damocles also ports the SDK's stdio environment allowlist (`DEFAULT_INHERITED_ENV_VARS` and `getDefaultEnvironment()`, from `@modelcontextprotocol/sdk` 1.29.0 `dist/esm/client/stdio.js`) into `src/core/pi-session/mcp/stdio-env.ts`, which esbuild bundles into `dist/extension.cjs` and `dist/desktop/main.js`. The SDK package itself is a development dependency and does not ship.

- **Source**: https://github.com/modelcontextprotocol/typescript-sdk (`@modelcontextprotocol/sdk`)

```
MIT License

Copyright (c) 2024 Anthropic, PBC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## pi-mcp-adapter

Damocles' MCP host layer (`src/core/pi-session/mcp/`) began as a port of pi-mcp-adapter. The protocol client, the stdio framing (`PipeTransport`, over Damocles' own process pipe), the streamable-HTTP transport, the OAuth authorization flow, the output limit of tool results and the normalization of tool input schemas now come from `@earendil-works/pi-mcp`. These files still carry code adapted from pi-mcp-adapter and say so in their headers: `server-manager.ts` (the connection pool: connect dedup, tool and resource discovery), `lifecycle.ts` (health checks, reconnect and idle shutdown), `metadata-cache.ts`, `npx-resolver.ts`, `mcp-auth.ts` (OAuth credential storage), `mcp-callback-server.ts` (the localhost OAuth callback), `content.ts` (MCP content to text and image blocks), `elicitation-handler.ts` and `utils.ts`. The source repo's TUI, MCP-UI (`ui://` iframes / AppBridge / host HTTP server), single proxy `mcp` tool + proxy regex search, sampling handler, consent manager, slash commands, CLI, and onboarding state were dropped; the pi-runtime boundary was rewired onto Damocles' shared extension, central permission gate, `ExtensionUIContext`, and webview, and the `{server}_{tool}` tool-naming scheme was replaced with the `mcp__{server}__{tool}` scheme.

- **Source**: pi-mcp-adapter (`pi-mcp-adapter`)
- **Ported patterns**: connect dedup + 60s failure backoff + health checks + idle shutdown + keep-alive reconnect, paginated `tools/list`/`resources/list` collection, on-disk metadata cache keyed by config hash with atomic temp+rename writes, `${VAR}`/`$env:VAR` interpolation, npx/npm-exec real-binary resolution, OAuth credential storage + localhost callback server, MCP content → text/image block transformation, resource-name → `get_*` tool slugging, form elicitation request handling

```
MIT License

Copyright (c) 2026 Nico Bailon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## pi-web-access

The native web tools (`src/core/pi-session/web-access/`) port the key-free core of the pi-web-access extension: the free Exa MCP client (`web_search_exa` / `get_code_context_exa` over `https://mcp.exa.ai/mcp`, with SSE-or-JSON response parsing and the code-context → web-search fallback), the HTTP fetch + extraction pipeline (Readability over linkedom + Turndown, the dependency-free Next.js RSC flight-payload parser, the inline PDF text extractor via unpdf, and the `r.jina.ai` reader fallback). The source repo's keyed Exa Answer/Search API path, `~/.pi` usage tracking and config, activity monitor, Gemini/Perplexity providers, browser-cookie scraping, YouTube/video analysis, GitHub repo cloning, the curator browser UI, result storage + retrieval tool, and the slash commands/CLI were all dropped; the PDF extractor's `~/Downloads` write was removed (text is returned inline), and the tools were rewrapped as native per-session `pi.defineTool`s behind Damocles' central permission gate.

- **Source**: https://github.com/nicobailon/pi-web-access (`pi-web-access` v0.10.7)
- **Ported patterns**: free Exa MCP JSON-RPC `tools/call` client with SSE/JSON dual parsing, `Title:/URL:/Text:` result parsing + answer/source assembly, code-context tool with sticky web-search fallback, browser-like HTTP fetch with size caps + recoverable/non-recoverable error tiers, Readability(linkedom)+Turndown HTML→markdown, Next.js RSC `self.__next_f` flight-payload extractor, unpdf page-text extraction, Jina Reader (`r.jina.ai`) markdown fallback

```
MIT License

Copyright (c) 2025 Nico Bailon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Bundled web-extraction libraries (WebFetch)

`WebFetch`'s extraction pipeline (`src/core/pi-session/web-access/extract.ts`) depends on four npm
packages that esbuild bundles directly into `dist/extension.cjs` and the desktop app's `dist/core-host.js` (they are not
externals), so their code physically ships in the VSIX and the desktop app. Listed here for attribution and marketplace
compliance.

- **@mozilla/readability** (v0.6.0): Apache-2.0, https://github.com/mozilla/readability.
  HTML article extraction (`new Readability(...).parse()`).
- **pdf.js** (vendored, serverless build of pdf.js 6.5): Apache-2.0, https://github.com/mozilla/pdf.js.
  Shipped inside `unpdf`'s bundle; powers the inline PDF text extraction.
- **unpdf** (v2.2.3): MIT, Copyright (c) 2023-PRESENT Johann Schopplich, https://github.com/unjs/unpdf.
  The `getDocumentProxy` wrapper around the vendored pdf.js build. Per the build's metafile, the bundle holds unpdf's
  `dist/index.mjs`, `pdfjs.mjs`, `pdfjs-loader.mjs`, `pdfjs-rolldown-runtime.mjs`, `pdfjs-decoders.mjs` and pdf.js's
  JBIG2 and OpenJPEG image decoders (`pdfjs-jbig2.mjs`, `pdfjs-openjpeg.mjs` and their JavaScript fallbacks), whose
  licenses are under "pdf.js's image and color decoders" below. It names `@napi-rs/canvas` only in an error message and
  never loads it.
- **linkedom** (v0.18.12): ISC, Copyright (c) Andrea Giammarchi, https://github.com/WebReflection/linkedom.
  The server-side DOM that Readability parses.
- **turndown** (v7.2.4): MIT, Copyright (c) Dom Christie, https://github.com/mixmark-io/turndown.
  HTML → markdown conversion of the extracted article.

The Apache-2.0 components (`@mozilla/readability` and the vendored pdf.js) are distributed under the
Apache License 2.0, whose full text is under "Apache License 2.0" below.

---

## pdf.js in the desktop app's PDF viewer (pdfjs-dist)

The desktop app's PDF view (`src/desktop/viewer/pdf.ts`, built by `vite.viewer.config.ts`) bundles pdfjs-dist 6.5.438 into
`dist/desktop-viewer/assets/pdf.js`; per the build's module list, the bundle holds pdfjs-dist's `build/pdf.mjs` and
`web/pdf_viewer.mjs`, and otherwise only the print copy's pdf-lib and fontkit with what they carry (see "pdf-lib
(@cantoo/pdf-lib), the PDF merge worker's bundle and the PDF view's print copy" above). The viewer build copies, unchanged, into `dist/desktop-viewer/pdfjs/`: pdf.js's
worker (`build/pdf.worker.min.mjs`), `web/pdf_viewer.css` with the images it names, the Adobe CMaps, the standard fonts, the
JBIG2, OpenJPEG and qcms WebAssembly decoders, the CMYK ICC profile, pdf.js's English and Greek strings, and every license
file below next to the files it covers (`src/desktop/main/file-viewer/pdfjs-files.ts`). pdf.js's script sandbox (QuickJS)
and the decoders' JavaScript fallbacks are not shipped.

### pdf.js

- **Source**: https://github.com/mozilla/pdf.js (npm `pdfjs-dist`)
- **License**: Apache-2.0, Copyright Mozilla Foundation; full text under "Apache License 2.0" below and in
  `dist/desktop-viewer/pdfjs/LICENSE`.

### pdf.js's strings (`l10n/en-US/viewer.ftl`, `l10n/el/viewer.ftl`)

From the pdf.js repository at tag `v6.5.438` (pdfjs-dist ships none), kept with their headers in `resources/pdfjs-l10n/`
and shipped as `dist/desktop-viewer/pdfjs/locale/`.

- **License**: Mozilla Public License 2.0, https://mozilla.org/MPL/2.0/; the files are unmodified and their source is the
  pdf.js repository above.

### Adobe CMaps (`cmaps/*.bcmap`)

- **License**: BSD-3-Clause, also shipped as `dist/desktop-viewer/pdfjs/cmaps/LICENSE`

```
Copyright 1990-2009 Adobe Systems Incorporated.
All rights reserved.

Redistribution and use in source and binary forms, with or
without modification, are permitted provided that the
following conditions are met:

Redistributions of source code must retain the above
copyright notice, this list of conditions and the following
disclaimer.

Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following
disclaimer in the documentation and/or other materials
provided with the distribution.

Neither the name of Adobe Systems Incorporated nor the names
of its contributors may be used to endorse or promote
products derived from this software without specific prior
written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND
CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Foxit standard fonts (`standard_fonts/Foxit*.pfb`)

- **License**: BSD-3-Clause (PDFium), also shipped as `dist/desktop-viewer/pdfjs/standard_fonts/LICENSE_FOXIT`

```
Copyright 2014 PDFium Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google Inc. nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Liberation Sans (`standard_fonts/LiberationSans-*.ttf`)

- **Source**: https://github.com/liberationfonts/liberation-fonts (Red Hat, Inc.)
- **License**: the Liberation Font Software license (GNU GPL v2 with the font embedding exception), shipped whole and
  unmodified beside the fonts as `dist/desktop-viewer/pdfjs/standard_fonts/LICENSE_LIBERATION`. The fonts are unmodified.

### pdf.js's image and color decoders (`wasm/jbig2.wasm`, `wasm/openjpeg.wasm`, `wasm/qcms_bg.wasm`)

pdf.js compiles three libraries to WebAssembly. The viewer ships the `.wasm` files with each license file beside them in
`dist/desktop-viewer/pdfjs/wasm/`; Damocles Core bundles the JBIG2 and OpenJPEG ones inside unpdf (above).

- **JBIG2 decoder (PDFium)**: BSD-3-Clause, Copyright 2014 The PDFium Authors; pdf.js's wrapper Apache-2.0, Copyright
  Mozilla Foundation (`LICENSE_JBIG2`, `LICENSE_PDFJS_JBIG2`).
- **OpenJPEG**: BSD-2-Clause, Copyright (c) 2002-2014 Universite catholique de Louvain (UCL), Belgium, and the other
  holders its license names; pdf.js's wrapper BSD-2-Clause, Copyright (c) 2024 Mozilla Foundation (`LICENSE_OPENJPEG`,
  `LICENSE_PDFJS_OPENJPEG`).
- **qcms**: MIT, Copyright (C) 2009-2024 Mozilla Corporation, Copyright (C) 1998-2007 Marti Maria; pdf.js's wrapper MIT
  (`LICENSE_QCMS`, `LICENSE_PDFJS_QCMS`).

OpenJPEG:

```
Copyright (c) 2002-2014, Universite catholique de Louvain (UCL), Belgium
Copyright (c) 2002-2014, Professor Benoit Macq
Copyright (c) 2003-2014, Antonin Descampe
Copyright (c) 2003-2009, Francois-Olivier Devaux
Copyright (c) 2005, Herve Drolon, FreeImage Team
Copyright (c) 2002-2003, Yannick Verschueren
Copyright (c) 2001-2003, David Janssens
Copyright (c) 2011-2012, Centre National d'Etudes Spatiales (CNES), France
Copyright (c) 2012, CS Systemes d'Information, France

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS `AS IS'
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

pdf.js's OpenJPEG wrapper:

```
Copyright (c) 2024, Mozilla Foundation

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

The JBIG2 decoder's PDFium license is the BSD-3-Clause text quoted under "Foxit standard fonts" above with the holder
"The PDFium Authors". qcms:

```
qcms
Copyright (C) 2009-2024 Mozilla Corporation
Copyright (C) 1998-2007 Marti Maria

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the "Software"),
to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### CMYK ICC profile (`iccs/CGATS001Compat-v2-micro.icc`)

- **License**: CC0 1.0 Universal, shipped as `dist/desktop-viewer/pdfjs/iccs/LICENSE`

---

## Apache License 2.0

Every component this file lists as Apache-2.0 is distributed under the following license: Material Color
Utilities, `@mozilla/readability`, the vendored pdf.js, pdf.js in the PDF viewer and its JBIG2 wrapper, pdf-lib's ports of pdf.js and XPDF, brotli.js's port of Google's Brotli decoder in fontkit, detect-libc, and the voice sidecar's NeMo Toolkit, sherpa-onnx,
sherpa-onnx-core, SentencePiece, wake model, Hugging Face Transformers, diffusers, accelerate, cuda-python and the
SGLang mark (Copyright 2023-2024 SGLang Team).

```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or Derivative
          Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```

---

## Supermemory

The memory module (`src/core/memory/`) revamp is a conceptual, local-first reimplementation inspired by supermemory's published memory model. No supermemory code was incorporated; its core engine is closed-source and was not used; the graph storage mechanics are ported separately from code-review-graph (see Compass), and this implementation uses no embeddings or vector store.

- **Source**: https://github.com/supermemoryai/supermemory
- **Inspired concepts** (ideas / data-model only, not code): fact-over-fact graph with `updates`/`extends`/`derives` relation semantics and version chains, temporal forgetting (`forget_after`/`forgotten`/`forget_reason`), content-hash deduplication with repetition strengthening, and the static/dynamic user-profile split.

```
MIT License

Copyright (c) 2025 supermemory

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Agent Reach

The web tools' capability set for `FeedRead` and `YouTubeTranscript` (`src/core/pi-session/web-access/feed.ts`, `src/core/pi-session/web-access/youtube.ts`) was informed by Agent Reach's channel design: which capabilities are worth giving an agent (RSS/Atom feed reading, YouTube transcript retrieval) and which to leave out (social/auth platforms, the Whisper audio pipeline). No Agent Reach code was incorporated: it is a Python CLI/installer that routes an agent to external CLIs/MCP servers/public APIs, so it is not importable into this TypeScript extension. Only the *capability patterns* (what to build and, deliberately, what not to) were ported; the implementations here are original, dependency-free, and SSRF-guarded.

- **Source**: https://github.com/Panniantong/Agent-Reach
- **Referenced patterns** (design/scope only, not code): treating RSS/Atom feed reading and YouTube transcript retrieval as first-class agent web capabilities; the dependency-light, key-free posture; and the explicit scope exclusion of social/auth platforms and the audio-transcription (Whisper/`yt-dlp`/`ffmpeg`) pipeline

```
MIT License

Copyright (c) 2025 Agent Eyes

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dev Containers CLI

`@devcontainers/cli` ships unmodified in the desktop app (unpacked from `app.asar`) and in every server package, where Damocles runs it to build, start and read dev containers. Its own `LICENSE.txt` and `ThirdPartyNotices.txt` (the notices of the code its bundle carries) ship beside it in `node_modules/@devcontainers/cli/`.

https://github.com/devcontainers/cli

```
MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

---

## smol-toml

Bundled and minified into `dist/extension.cjs`; used to read `~/.codex/config.toml`.
BSD-3-Clause requires this notice in binary redistributions.

https://github.com/squirrelchat/smol-toml

```
Copyright (c) Squirrel Chat et al., All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software without
   specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## Bundled runtime libraries (file locking, gitignore matching, desktop networking, watching and editing)

These npm packages ship inside the VSIX, the desktop app or both. esbuild bundles the first eight into the bundle each entry names (they are not externals; Vite also bundles jsdiff into the webview and the desktop shell), Vite bundles Monaco into the desktop app's `dist/webview/assets/monaco-*`, and the rest ship as `node_modules` where each entry says. Listed here for attribution and license compliance.

- **proper-lockfile** (v4.1.2): MIT, Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>, https://github.com/moxystudio/node-proper-lockfile.
  Cross-process locks for config, auth and session-lease writes; bundled into `dist/extension.cjs` and `dist/desktop/main.js`.
- **graceful-fs** (v4.2.11): ISC, Copyright (c) 2011-2022 Isaac Z. Schlueter, Ben Noordhuis, and Contributors, https://github.com/isaacs/node-graceful-fs.
  proper-lockfile's file system layer; bundled with it.
- **signal-exit** (v3.0.7): ISC, Copyright (c) 2015, Contributors, https://github.com/tapjs/signal-exit.
  Releases proper-lockfile's locks on exit; bundled with it.
- **retry** (v0.12.0): MIT, Copyright (c) 2011: Tim Koschützki (tim@debuggable.com), Felix Geisendörfer (felix@debuggable.com), https://github.com/tim-kos/node-retry.
  proper-lockfile's retry backoff; bundled with it.
- **undici** (v8.12.4): MIT, Copyright (c) Matteo Collina and Undici contributors, https://github.com/nodejs/undici.
  The desktop app's process-wide HTTP dispatcher and proxy support; bundled into `dist/desktop/main.js`.
- **picomatch** (v4.0.7): MIT, Copyright (c) 2017-present, Jon Schlinkert, https://github.com/micromatch/picomatch.
  Glob matching for the desktop file watchers; bundled into `dist/desktop/main.js`, and shipped as `node_modules/picomatch` with @parcel/watcher, whose loader requires it.
- **ignore** (v7.0.12): MIT, Copyright (c) 2013 Kael Zhang <i@kael.me>, contributors, https://github.com/kaelzhang/node-ignore.
  Gitignore-style path matching for permission rules; bundled into `dist/extension.cjs` and `dist/desktop/main.js`.
- **jsdiff** (`diff`, v8.0.4): BSD-3-Clause, Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>, https://github.com/kpdecker/jsdiff.
  Line and patch diffs, bundled into `dist/extension.cjs` and `dist/desktop/main.js` (tool patches, edit proposals and chat review), the chat webview (`dist/webview/`) and the desktop shell, its quick diff worker included.
- **monaco-editor** (v0.57.0): MIT, Copyright (c) 2016 - present Microsoft Corporation, https://github.com/microsoft/monaco-editor.
  The desktop app's file and diff editor. Monaco vendors further components (among them marked and DOMPurify); their notices are in Monaco's `ThirdPartyNotices.txt`, which the desktop app ships as `resources/monaco-editor-ThirdPartyNotices.txt`, and DOMPurify's license comment stays in the bundle.
- **koffi** (v3.1.6): MIT, Copyright (C) 2026 Niels Martignène <niels.martignene@protonmail.com>, https://github.com/Koromix/koffi.
  Windows API calls (job objects, process identity and kill, terminal console processes, ports, DOS device paths, network share folders); shipped as `node_modules/koffi` with its license file in the VSIX, the desktop app and Windows server packages, never bundled.
- **electron-updater** (v6.8.9): MIT, Copyright (c) 2015 Loopline Systems, https://github.com/electron-userland/electron-builder.
  The desktop app's update client; shipped as `node_modules/electron-updater` with its dependencies and their license files.
- **@parcel/watcher** (v2.6.0): MIT, Copyright (c) 2017-present Devon Govett, https://github.com/parcel-bundler/watcher.
  The native file watcher on macOS of the desktop app and of the extension's link index; shipped as `node_modules/@parcel/watcher` with its license file and platform prebuild in the VSIX (of the package itself only its loader), the macOS, Linux and Alpine server packages and the desktop app on macOS and Linux; the Windows desktop package carries no prebuild, since nothing there loads it.
- **detect-libc** (v2.1.2): Apache-2.0 (full text under "Apache License 2.0" above), Copyright 2017 Lovell Fuller and others, https://github.com/lovell/detect-libc.
  @parcel/watcher's loader's check of the C library on Linux; shipped with it as `node_modules/detect-libc`.
- **is-glob** (v4.0.3): MIT, Copyright (c) 2014-2017, Jon Schlinkert, https://github.com/micromatch/is-glob.
  @parcel/watcher's reading of its ignore option; shipped with it as `node_modules/is-glob`.
- **is-extglob** (v2.1.1): MIT, Copyright (c) 2014-2016, Jon Schlinkert, https://github.com/jonschlinkert/is-extglob.
  is-glob's extglob test; shipped with it as `node_modules/is-extglob`.
- **node-addon-api** (v7.1.1): MIT, Copyright (c) 2017 Node.js API collaborators, https://github.com/nodejs/node-addon-api.
  The C++ headers @parcel/watcher's prebuild is compiled against, a dependency it declares; shipped with it as `node_modules/node-addon-api` in the macOS, Linux and Alpine server packages and the desktop app, where nothing loads it, and left out of the VSIX.

The desktop app also ships Electron (MIT, Copyright (c) Electron contributors, Copyright (c) 2013-2020 GitHub Inc.), whose license and Chromium's third-party licenses (`LICENSE.electron.txt`, `LICENSES.chromium.html`) electron-builder packages with the app.

The MIT components are distributed under the following license, with the copyright line given for each above:

```
MIT License

Copyright (c) <year> <copyright holders>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The ISC components (graceful-fs, signal-exit) are distributed under the following license, with the copyright line given for each above:

```
ISC License

Copyright (c) <year> <copyright holders>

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
```

jsdiff is distributed under the following license:

```
BSD 3-Clause License

Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## node-diff3 (MIT)

The desktop merge editor aligns the base, Current and Incoming texts of a conflicted file with `diff3Merge` from node-diff3 3.2.1 (https://github.com/bhousel/node-diff3), which Vite bundles into the desktop shell.

```
diff function extracted from Project Synchrotron.

For more detail please visit:
- https://leastfixedpoint.com/tonyg/kcbbs/projects/synchrotron.html
- https://github.com/tonyg/synchrotron

Copyright (c) 2006, 2008 Tony Garnock-Jones <tonyg@lshift.net>
Copyright (c) 2006, 2008 LShift Ltd. <query@lshift.net>
Copyright (c) 2019-2026 Bryan Housel <bhousel@gmail.com>

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation files
(the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of the Software,
and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS
BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Desktop terminal: xterm.js and node-pty, MIT

The desktop app's integrated terminal. Vite bundles xterm.js and its addons into the shell renderer (`dist/desktop-shell/`), and esbuild bundles the headless xterm.js with the serialize and Unicode 11 addons into the pty host (`dist/pty-host.js`); electron-builder ships node-pty as `node_modules/node-pty` with its license file and only the target platform's prebuild. Each remote server package (`damocles-server-<version>-<target>`) carries the terminal host (`dist/terminal-host.js`), into which esbuild bundles the same headless xterm.js and addons, and node-pty as `node_modules/node-pty`, with node-pty's license file and only its target's prebuild (on Alpine, node-pty compiled against musl).

- **@xterm/xterm** (v6.0.0): MIT, Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js); Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com); Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/), https://github.com/xtermjs/xterm.js.
  The terminal emulator.
- **@xterm/addon-fit** (v0.11.0): MIT, Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js).
  Fitting the terminal to its pane.
- The URL pattern in `src/desktop/shell/terminal/terminal-links.ts` is adapted from **@xterm/addon-web-links** (v0.12.0), MIT, Copyright (c) 2017, The xterm.js authors (https://github.com/xtermjs/xterm.js).
- **@xterm/addon-search** (v0.16.0): MIT, Copyright (c) 2017, The xterm.js authors (https://github.com/xtermjs/xterm.js).
  Find in the terminal.
- **@xterm/addon-unicode11** (v0.9.0): MIT, Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js).
  Unicode 11 character widths.
- **@xterm/headless** (v6.0.0): MIT, Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js); Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com); Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/), https://github.com/xtermjs/xterm.js.
  Each terminal's screen, kept in the pty host or the terminal host.
- **@xterm/addon-serialize** (v0.14.0): MIT, Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js).
  The screen as the sequences that redraw it.
- **node-pty** (v1.2.0-beta.15): MIT, Copyright (c) 2012-2015, Christopher Jeffrey (https://github.com/chjj/); Copyright (c) 2016, Daniel Imms (http://www.growingwiththeweb.com); Copyright (c) 2018 - present Microsoft Corporation, https://github.com/microsoft/node-pty.
  The pseudoterminal the pty host and the terminal host run shells in. Its Windows prebuild includes `conpty.dll` and `OpenConsole.exe` from Microsoft's Windows Terminal (MIT, Copyright (c) Microsoft Corporation, https://github.com/microsoft/terminal).

These components are distributed under the MIT License, with the copyright lines given for each above:

```
MIT License

Copyright (c) <year> <copyright holders>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Node.js (remote server packages), MIT and bundled licenses

Each remote server package (`damocles-server-<version>-<target>`) runs on its own Node.js: the `node` binary of the release the desktop app's Electron embeds, from nodejs.org (or unofficial-builds.nodejs.org for Alpine's musl builds), pinned by SHA-256 in `scripts/server-targets.ts`.

- **Source**: https://github.com/nodejs/node
- **License**: MIT, Copyright Node.js contributors, Copyright Joyent, Inc. and other Node contributors. The package ships the release's own `LICENSE` file as `node/LICENSE`, which holds Node.js's license and the licenses of the third-party code compiled into the binary (V8, libuv, OpenSSL, ICU, zlib and others).

---

## English word frequencies (Google Books Ngram), CC-BY-3.0

The memory injection gate bundles the Porter stems of the 49,104 most frequent single-token English words (`src/core/memory/injection/reference-stems.generated.ts`, generated from `english-reference.generated.ts`), used to tell ordinary English words from names and identifiers.

- **Source data**: Google Books Ngram Viewer, English 1-grams, version 20120701 (years 1950 to 2012), by Google, https://storage.googleapis.com/books/ngrams/books/datasetsv3.html
- **Intermediate list**: top-english-wordlists by david47k, https://github.com/david47k/top-english-wordlists (commit b7585f32cee8e140001054ad5b0bbf373245c360, `top_english_words_lower_50000.txt`)
- **License**: both the dataset and the compilation are licensed under Creative Commons Attribution 3.0 Unported (CC-BY-3.0), https://creativecommons.org/licenses/by/3.0/
- **Modifications**: filtered to lowercase `[a-z]{2,}` tokens, deduplicated and reduced to Porter stems by `scripts/generate-reference-words.ts`. The source is a ranked word list with no frequency counts, and only the rank order is kept.
- **Attribution**: "English word frequencies from top-english-wordlists by david47k, derived from the Google Books Ngram dataset by Google, both licensed under CC-BY-3.0." The same attribution ships in the extension bundle as a legal comment.

---

## Software vocabulary (cspell-dicts), MIT

The memory injection gate bundles the Porter stems of 3,682 software words absent from the English list above (`reference-stems.generated.ts`, generated from `software-reference.generated.ts`), such as `repo`, `json` and `regex`, so that everyday software vocabulary is not mistaken for a name.

- **Source**: cspell-dicts by Street Side Software, https://github.com/streetsidesoftware/cspell-dicts (commit 1d7d9f649f61c9402050a3a56450337bf165c1ba): `@cspell/dict-software-terms` 5.4.5 (`software-terms.txt`, `coding-terms.txt`, `computing-acronyms.txt`, `software-tools.txt`, `software-services.txt`, `network-protocols.txt`, `network-os.txt`, `cybersecurity-terms.txt`) and `@cspell/dict-filetypes` 3.0.18 (`filetypes.txt`)
- **Modifications**: comments and forbidden-word entries removed, lowercased, filtered to `[a-z]{2,}` tokens, deduplicated, words already in the English list removed, and reduced to Porter stems, by `scripts/generate-reference-words.ts`. The same license notice ships in the extension bundle as a legal comment.

```
The MIT License (MIT)

Copyright (c) 2017-2025 Street Side Software <support@streetsidesoftware.nl>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
---

## Desktop fonts: Geist, Geist Mono and Inter, OFL-1.1

The desktop app ships the upright variable woff2 subsets of Geist and Geist Mono and the Greek subsets of Inter in `dist/desktop-shell/fonts/` (`src/desktop/main/desktop-fonts.ts`), each with its license text beside it. The fonts come from the Fontsource packages `@fontsource-variable/geist`, `@fontsource-variable/geist-mono` and `@fontsource-variable/inter` 5.3.0 (https://github.com/fontsource/font-files) and are unmodified. The VS Code extension ships no font.

- **Geist and Geist Mono**: Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font)
- **Inter**: Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)

The three fonts are licensed under the SIL Open Font License, Version 1.1:

```
This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## Provider logos: Lobe Icons, MIT

The model provider logos in `src/webview/components/icons/provider-logos.ts` (Anthropic Claude, OpenAI, DeepSeek, StepFun, MiniMax, xAI, Kimi, Meta, OpenRouter, Google Gemini and GitHub Copilot) are SVGs copied from `@lobehub/icons-static-svg` 1.45.0 (https://github.com/lobehub/lobe-icons), with their `<title>` and sizing attributes removed. The endpoint and model-family logos in `src/webview/components/icons/endpoint-logos.ts` (LM Studio, Ollama, vLLM, Qwen, Gemma, ChatGLM, Cohere and Perplexity) and the pi provider logos in `src/webview/components/icons/pi-provider-logos.ts` (Amazon Bedrock, Ling, Azure, Baseten, Cerebras, Cloudflare, Fireworks, Vertex AI, Groq, Hugging Face, Mistral, Moonshot, NVIDIA, OpenCode, Together, Vercel, Xiaomi MiMo and Z.ai) are SVGs copied from `@lobehub/icons-static-svg` 1.106.0 the same way, with their gradient ids renamed. The logos are trademarks of their respective owners.

```
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## llama.cpp, SGLang and LiteLLM marks

`src/webview/components/icons/endpoint-logos.ts` holds three project marks as SVG. The logos are trademarks of their respective owners; Damocles uses them only to name those servers.

- llama.cpp: `ui/lib/ui/static/favicon.svg` of https://github.com/ggml-org/llama.cpp, with its fill replaced by `currentColor`. MIT License, Copyright (c) 2023-2026 The ggml authors; the license text is the MIT text above with that copyright line.
- SGLang: the vector paths of `assets/logo_square.svg` of https://github.com/sgl-project/sglang, without its blurred shadow layer, and with the code glyph that the source embeds as a PNG redrawn as a vector path. Apache License 2.0 (see the Apache License 2.0 section), Copyright 2023-2024 SGLang Team.
- LiteLLM: `litellm/proxy/_experimental/out/assets/logos/litellm_monogram.svg` of https://github.com/BerriAI/litellm, with its style block turned into a fill attribute. MIT License, Copyright (c) 2023 Berri AI; the license text is the MIT text above with that copyright line.

---

## GitHub and GitLab marks: Simple Icons (CC0-1.0)

The GitHub and GitLab marks in `src/webview/components/icons/GithubMark.vue` and `GitlabMark.vue` are the SVG paths of the `github` and `gitlab` icons of Simple Icons 16.37.0 (https://github.com/simple-icons/simple-icons), dedicated to the public domain under CC0 1.0 Universal (https://creativecommons.org/publicdomain/zero/1.0/). The logos are trademarks of GitHub, Inc. and GitLab Inc.; Damocles uses them only to name those services.

---

## open-codesign, MIT

Design mode's skills and its parity judge are adapted from open-codesign.

- **Source**: https://github.com/OpenCoworkAI/open-codesign
- **Design skills**: the four skills in `design-skills/*.md` (accessibility-states, empty-states, loading-skeleton, responsive-layout), compiled into `src/core/design/skills.generated.ts`, are adapted from `apps/desktop/resources/templates/skills/*.md`.
- **Parity judge**: the 12 questions of `PARITY_CHECKS` and the status thresholds of `parityStatus` in `src/core/design/parity.ts` are adapted from `STANDARD_VISUAL_PARITY_CHECKS` and `visualParityStatusFromChecks` in `packages/core/src/tools/verify-ui-kit-visual-parity.ts`.

```
MIT License

Copyright (c) 2026 OpenCoworkAI Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
