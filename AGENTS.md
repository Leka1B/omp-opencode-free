# Agent notes

## Layout

- `extensions/index.ts` — OMP entrypoint; re-exports `src/index.ts`.
- `src/index.ts` — registers the `opencode` provider and bridges OMP's custom stream API to the built-in `openai-completions` provider.
- `src/auth.ts` — reads/rotates the active OpenCode credential in SQLite. Never log or surface tokens.
- `src/catalog.ts` — live free-model discovery from the authenticated catalog.
- `src/identity.ts` — OpenCode version lookup, headers, and `ses_`/`msg_` IDs.
- `src/fingerprint.ts` — payload fingerprint and SSE filtering for the injected 11-tool roster.

## Commands

```sh
npm run typecheck
npm test
npm run smoke
```

`smoke` needs `--no-extensions --extension` flags after the `models` subcommand (OMP parses subcommand flags there).

## Invariants

- Tests must never read the user's real credential database; `test/setup.mjs` isolates `XDG_DATA_HOME`.
- Do not add static free-model lists, billing bypasses, or token logging.
- Keep the provider API ID (`opencode-console-chat`) distinct from every built-in provider API to avoid dispatch recursion.
