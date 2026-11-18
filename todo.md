# Review remarks

From the review of the extension as it stands (not a git checkout; whole tree reviewed, host checked in `node_modules` at 18.22.2).

Load assumed: one developer machine, one OMP session, sometimes the `opencode` CLI writing the same SQLite file.

## Must fix

- [ ] **`tool_choice` is forced to `"auto"`** — `src/fingerprint.ts:330`
  - OMP sends `tool_choice: "required"` for Sharpshooter extraction (one tool) and `"none"` for handoff calls. The roster injection always fires (OMP's tools are `web_search`/`todo`/…), so both are overwritten.
  - Fix: `if (injectedTools.size > 0 && out.tool_choice === undefined) out.tool_choice = "auto";`
  - Risk: memory consolidation and handoff summaries fail silently. Check the live gate before changing.

## Should fix

- [ ] **Dropped placeholder call can leave an empty answer** — `src/fingerprint.ts:352-359`, `386-390`
  - The roster advertises `webfetch`/`websearch`/`todowrite`/`skill` that OMP cannot run. A tool-only reply becomes empty with `stopReason: "stop"`.
  - Fix: when stripping leaves no visible content, add one text block naming the dropped tool. Add a test.
  - pi-ai's empty-completion retry runs before the filter, so it does not catch this.

- [ ] **Lost refresh race is reported as a dead login** — `src/auth.ts:195-200`
  - Two processes can refresh the same token; the loser gets 400 `invalid_grant` while the winner already stored a valid credential.
  - Fix: on 400/401, re-read the row (`reloadAfterConflict` already does this) and return it if usable; throw only if nothing is. Test with the DB changing mid-fetch.

- [ ] **Deactivated credential can be used** — `src/auth.ts:27-28`
  - Query orders by `active` but does not filter it; with only inactive rows, `LIMIT 1` returns a logged-out credential. README says "newest active row".
  - Fix: select `active` and throw the login error when it is `0` (allow NULL), or add `AND active = 1`.

- [ ] **Advertised thinking levels do nothing** — `src/catalog.ts:70-76`, `src/fingerprint.ts:331-335`
  - `thinking: {mode: "effort", …}` is advertised, but `reasoning_effort` is deleted from every request (tools are always present).
  - Fix: drop the `thinking` block and `advertisedEfforts`/`EFFORT_ORDER` (~8 lines), or stop deleting `reasoning_effort` if the gate allows it.

- [ ] **Five provider options the host does not read** — `src/index.ts:81-92`
  - `name`, `kind`, `website`, `dynamicModelsCacheTtlMs`, `dynamicModelsAuthoritative` are absent from 18.22.2 `ProviderConfig`; the registry hardcodes 24 h and authoritative discovery for extension providers. The `as ProviderConfig` cast also disables type checking.
  - Fix: delete the five fields; the literal then typechecks without the cast.

- [ ] **Duplicate branches in `reloadAfterConflict`** — `src/auth.ts:249-266`
  - Identical `if`/`else` bodies (~13 lines).
  - Fix: run the body once.

- [ ] **Stream bridge has no test** — `src/index.ts:28-78`
  - Header merge, `onPayload` chaining, event filtering, and error/abort propagation are only covered by the manual smoke.
  - Fix: one test with a stubbed `fetch` (SSE), a temp DB with a key credential, and a fake `pi`: assert headers, roster in body, and a dropped roster tool call.

## Nice to have

- [ ] **Stray env tag survives** — `src/fingerprint.ts:272`
  - `<env>Working directory: /a</env></env>` keeps the extra closing tag, contradicting "drop every stray tag".
  - Fix: check for extra tags before the early return, or always run the strip keeping the carrying pair.

- [ ] **`tools.length > 0` is always true** — `src/fingerprint.ts:331`
  - The roster adds at least one tool, so the guard never varies.
  - Fix: drop the `if`.

- [ ] **First request can wait 5 s for the version lookup** — `src/identity.ts:19-24`, `37-40`
  - The npm registry lookup is awaited with a 5 s timeout; the fallback UA works.
  - Fix: shorten the timeout (~1.5 s), or don't await the lookup for the first request.

## Not checked

Live requests: I did not read or use the credential and made no network calls. So the gate's real requirements, whether usage still arrives without `stream_options`, the catalog's live field shape, and whether OpenCode's logout deletes the row or sets `active = 0` are unverified.
