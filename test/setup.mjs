import { createHash } from "node:crypto";
import { createRequire, register } from "node:module";

// Bun modules use bare require(); the Responses adapter's websocket module does.
globalThis.require ??= createRequire(import.meta.url);

// Node cannot import the host packages' Bun-targeted TypeScript directly, so
// the loader handles their modules and this shim covers the Bun globals they
// read on import (pi-ai's stream module reads Bun.env).
register("./ts-loader.mjs", import.meta.url);

class CryptoHasher {
	#hash;
	#encoding;
	constructor(algorithm = "sha256", encoding) {
		this.#hash = createHash(algorithm);
		this.#encoding = encoding;
	}
	update(value) {
		this.#hash.update(value);
		return this;
	}
	digest(encoding) {
		const value = this.#hash.digest(this.#encoding ?? "buffer");
		return encoding === "hex" ? value.toString("hex") : value;
	}
}

globalThis.Bun ??= {
	env: process.env,
	hash: (value) =>
		Number.parseInt(createHash("sha1").update(typeof value === "string" ? value : String(value)).digest("hex").slice(0, 8), 16),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	CryptoHasher,
	SHA256: { hash: (value) => createHash("sha256").update(value).digest("hex") },
};

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate every test from the real OpenCode database: XDG_DATA_HOME points at
// a sandbox, so auth path resolution never reads the user's login unless a
// test deliberately overrides OPENCODE_DB.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "omp-opencode-free-"));
process.env.XDG_DATA_HOME = sandbox;
delete process.env.OPENCODE_DB;

process.on("exit", () => {
	try {
		fs.rmSync(sandbox, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup; the OS temp sweep is the fallback.
	}
});
