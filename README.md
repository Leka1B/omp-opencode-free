# omp-opencode-free

Use OpenCode's free models in [Oh My Pi](https://omp.sh) with your own OpenCode Console login. The extension registers an `opencode` provider, reads the active credential from OpenCode's local database, lists the free chat models the catalog marks tool-capable, and sends requests with the OpenCode CLI's identity and chat-completions shape. Free System One decision models (`jev-*`) are registered as native judges.

Not affiliated with OpenCode or Oh My Pi.

## Requirements

- Oh My Pi 18.22.2 (the extension uses its public provider and streaming APIs).
- For the standalone tests: Node.js >= 22.19 (`node:sqlite`) and `npm install`.
- An OpenCode Console login: run `/login` and pick **opencode-free**, or reuse an existing `opencode auth login opencode` credential.
- Your account's current free-model entitlement. This extension does not grant free quota, bypass billing, or work without a logged-in OpenCode credential.

## Install

Install straight from the repository:

```sh
omp plugin install github:Leka1B/omp-opencode-free
```

Update an installed copy from the repository's default branch:

```sh
omp plugin upgrade omp-opencode-free
```

Start a new OMP session, then confirm discovery:

```sh
omp models opencode          # free chat models
omp models opencode --kind judge   # free judges such as jev-1.13-free
```

## Use

Pick a model from `omp models opencode`, or via '/models' inside the chat.

The list is fetched live from `https://opencode.ai/inference/v1/models` and cached by OMP for 24 hours. Chat models disappear when the catalog marks them paid, deprecated, or no longer tool-capable; there is no hard-coded fallback list.

OMP posts System One judgments to `<root>/v1/systemone`; the extension derives `<root>` from the catalog's `<root>/systemone/v1` endpoint and reuses the provider's OpenCode login.

## What it sends

Chat requests send:

- `Authorization`, `User-Agent: opencode/<version>`, `x-opencode-client`, `x-opencode-project`, `x-opencode-request`, and a stable `x-opencode-session`.
- OpenCode-compatible `ses_`/`msg_` IDs and the 11-tool chat-completions roster.
- The expected `<env>Working directory: ...</env>` system block.
- No `stream_options`, `temperature`, `top_p`, or `reasoning_effort` on tool-bearing requests.

Injected tools are internal fingerprinting aids and are removed from the model's visible tool calls.

Judge requests reuse the provider's `Authorization` token, without the chat fingerprint or tool roster.

## Credentials

The extension reads the newest active `integration_id = 'opencode'` row from OpenCode's SQLite credential table:

1. absolute `$OPENCODE_DB`;
2. relative `$OPENCODE_DB` under `$XDG_DATA_HOME/opencode`;
3. otherwise `opencode.db` in `~/.local/share/opencode` (or `$XDG_DATA_HOME/opencode` when set).

Expired OAuth tokens are refreshed five minutes before expiry, shared across concurrent calls, and written back with a compare-and-swap so another OpenCode process's rotated login is never overwritten. Tokens and refresh tokens are never logged or included in errors.

## Limitations

- Free-tier rate limits and model availability are controlled by OpenCode and can change without notice.
- Chat uses OpenAI-compatible chat completions; judges use the TypeSafe System One wire.
- The extension depends on OpenCode's current credential schema, headers, payload contract, and judge route; upstream changes can break it until updated.

## Development

```sh
npm install
npm run typecheck
npm test
npm run smoke
```

`npm run smoke` loads the extension explicitly and prints the live `opencode` chat and judge model list. It talks to the real OpenCode catalog and requires a logged-in credential.
