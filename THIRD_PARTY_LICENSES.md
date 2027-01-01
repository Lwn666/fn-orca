# Third-Party Licenses

This fnOS FPK package (`Lwn666/fn-orca`) bundles and manages the official headless server runtime of **Orca** (`stablyai/orca`) under `app/server/` (or downloaded into `${TRIM_PKGVAR}/server/` during in-console updates).

Per the upstream license terms, the copyright notice and MIT License text for `stablyai/orca` are reproduced below and must remain included in all distributed `.fpk` packages.

---

## Optional Orca Web workspace

The opt-in 1.4.327 Linux x64 build includes unmodified files from the
[official Orca Debian package](https://github.com/stablyai/orca/releases/tag/v1.4.327)
selected by its Web renderer manifest. The console also adapts the verified HTML
response and groups a subset of those modules in a generated `fn-web/startup.json`
with relocated static import specifiers. The Orca MIT notice below applies.
The original font, CMap and WebAssembly notices remain in
`app/server/fn-web/renderer/{standard_fonts,cmaps,wasm}/`. The Debian distribution's
`LICENSE.electron.txt` and `LICENSES.chromium.html` accompany them in
`app/server/fn-web/`. The desktop executable itself is not included.

## stablyai/orca

- **Repository**: <https://github.com/stablyai/orca>
- **License**: MIT License

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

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

## Agent brand marks

The marks identify their respective products and remain the property of their owners. Sources are listed in docs/AGENT_ICONS.md in the project repository.

### GitHub Primer Octicons (Copilot)

MIT License

Copyright (c) 2026 GitHub Inc.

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

## @trimjs/web-app 0.7.0

飞牛官方前端 SDK，来自 [npm 发布包](https://www.npmjs.com/package/@trimjs/web-app/v/0.7.0) 的 `dist/index.js`，原样存放于 `app/console/public/trim-sdk.js`，SHA-256 为 `589e8d1dd5ffce5ac033b9aab54d61f72d39acab3373fc63eeef6d4ef89b65fd`。该包未附独立 LICENSE 文件，权利归原权利人所有。
