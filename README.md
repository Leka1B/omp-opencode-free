# omp-opencode-free

Use OpenCode's free models in [Oh My Pi](https://omp.sh) with your own OpenCode Console login. The extension registers an `opencode` provider, reads the active credential from OpenCode's local database, lists the models the catalog currently marks free and tool-capable, and sends requests with the OpenCode CLI's identity and chat-completions shape.

Not affiliated with OpenCode or Oh My Pi.

## Requirements

- Oh My Pi 18.22.2 (the extension uses its public provider and streaming APIs).
- For the standalone tests: Node.js >= 22.19 (`node:sqlite`) and `npm install`.
- An existing OpenCode Console login: `opencode auth login opencode`.
- Your account's current free-model entitlement. This extension does not grant free quota, bypass billing, or work without a logged-in OpenCode credential.

## Install

```sh
omp plugin install /absolute/path/to/omp-opencode-free
```

Start a new OMP session, then confirm discovery:

```sh
omp models opencode
```

Or load it for one session without installing:

```sh
omp models opencode --no-extensions --extension ./extensions/index.ts
```

Project-local install:

```sh
omp plugin install --local /absolute/path/to/omp-opencode-free
```

## Use

Pick a model from `omp models opencode`, for example:

```sh
omp --model opencode/hy4-flash-free
```

The list is fetched live from `https://opencode.ai/inference/v1/models` and cached by OMP for 24 hours. Models disappear when the catalog marks them paid, deprecated, or no longer tool-capable; there is no hard-coded fallback list.

## What it sends

- `Authorization`, `User-Agent: opencode/<version>`, `x-opencode-client`, `x-opencode-project`, `x-opencode-request`, and a stable `x-opencode-session`.
- OpenCode-compatible `ses_`/`msg_` IDs and the 11-tool chat-completions roster.
- The expected `<env>Working directory: ...</env>` system block.
- No `stream_options`, `temperature`, `top_p`, or `reasoning_effort` on tool-bearing requests.

Injected tools are internal fingerprinting aids and are removed from the model's visible tool calls.

## Credentials

The extension reads the newest active `integration_id = 'opencode'` row from OpenCode's SQLite credential table:

1. absolute `$OPENCODE_DB`;
2. relative `$OPENCODE_DB` under `$XDG_DATA_HOME/opencode`;
3. otherwise `opencode.db` in `~/.local/share/opencode` (or `$XDG_DATA_HOME/opencode` when set).

Expired OAuth tokens are refreshed five minutes before expiry, shared across concurrent calls, and written back with a compare-and-swap so another OpenCode process's rotated login is never overwritten. Tokens and refresh tokens are never logged or included in errors.

## Limitations

- Free-tier rate limits and model availability are controlled by OpenCode and can change without notice.
- Only OpenAI-compatible chat completions are supported.
- The extension depends on OpenCode's current credential schema, headers, and payload contract; upstream changes can break it until updated.

## Development

```sh
npm install
npm run typecheck
npm test
npm run smoke
```

`npm run smoke` loads the extension explicitly and prints the live `opencode` model list. It talks to the real OpenCode catalog and requires a logged-in credential.
