# Third-party notices

This project is licensed under the [MIT License](LICENSE). It contains or is derived from the following third-party
material, each under its own license. Nothing here is bundled as a package; there is no vendored `node_modules`.

## Feather icons (MIT)

`worker/src/icons.js` draws the eye, pencil (edit-3), warning triangle (alert-triangle), GitHub and message-square
shapes after the path data of [Feather](https://github.com/feathericons/feather).

```
The MIT License (MIT)

Copyright (c) 2013-2023 Cole Bemis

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

The GitHub mark is a trademark of GitHub, Inc.; its use is governed by GitHub's logo guidelines, not by any software
license.

## github/github-mcp-server (MIT, Copyright (c) 2025 GitHub)

The runner downloads and starts the official [GitHub MCP server](https://github.com/github/github-mcp-server) at run
time; it is not copied into this repository. `docs/commands/official-tools.json` is a snapshot of that server's tool
list (names, descriptions, input schemas). That project is licensed under the MIT License, Copyright (c) 2025 GitHub.

## github/rest-api-description (MIT)

`worker/src/full-app-catalog.js` and `worker/src/full-app-fields.js` are generated from GitHub's OpenAPI description,
[github/rest-api-description](https://github.com/github/rest-api-description), licensed under the MIT License,
Copyright (c) GitHub, Inc.

## Runtime and container images

Container images built from `Dockerfile` / `Dockerfile.ubi9` include a Node.js base image and operating-system
packages (for example `git`) under their own licenses. Node.js and Cloudflare Workers tooling are used under their
respective licenses and are not redistributed in this repository.
