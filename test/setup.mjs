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
