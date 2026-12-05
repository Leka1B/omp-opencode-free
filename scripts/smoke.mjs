import { spawnSync } from "node:child_process";
import path from "node:path";

// npm prepends node_modules/.bin, where pi-coding-agent's `omp` bun shim
// shadows the real CLI; drop that directory for this verification run.
const localBin = `${path.sep}node_modules${path.sep}.bin`;
const env = {
	...process.env,
	PATH: (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter((entry) => !entry.endsWith(localBin))
		.join(path.delimiter),
};
const result = spawnSync(
	"omp",
	["models", "opencode", "--json", "--kind", "all", "--no-extensions", "--extension", "./extensions/index.ts"],
	{ stdio: "inherit", env },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
