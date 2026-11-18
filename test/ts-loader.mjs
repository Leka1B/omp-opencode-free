// Node refuses to strip types under node_modules, while the host packages ship
// only Bun-targeted TypeScript (extensionless imports, Bun builtins, .md/.json
// assets). This loader covers just enough of Bun's module semantics for the
// bridge test; setup.mjs installs the matching Bun globals.
import { readFileSync } from "node:fs";
import ts from "typescript";

const TS_RE = /\.(ts|mts|cts)$/;
const JSON_RE = /\.json$/;
const TEXT_RE = /\.(md|html|txt)$/;

const dataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const BUN_STUBS = {
	bun: dataModule(
		[
			"export const YAML = { parse: (text) => JSON.parse(text), stringify: (value) => JSON.stringify(value) };",
			"export const plugin = () => {};",
			"export const $ = () => ({ quiet() { return this; }, nothrow() { return this; } });",
			"export const Cookie = class {};",
			"export const CookieMap = class {};",
		].join("\n"),
	),
	"bun:sqlite": dataModule(
		'export class Database { constructor() { throw new Error("bun:sqlite is unavailable under Node tests"); } }\nexport const Statement = class {};',
	),
	"bun:ffi": dataModule(
		"export const FFIType = {};\nexport const dlopen = () => ({});\nexport const ptr = () => 0;",
	),
};

function transpile(url) {
	const source = readFileSync(new URL(url), "utf8").replaceAll("import.meta.dir", "import.meta.dirname");
	return ts.transpileModule(source, {
		fileName: new URL(url).pathname,
		compilerOptions: {
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			esModuleInterop: true,
		},
	}).outputText;
}

/** Inert pi-natives surface: the bridge never calls it, linking must succeed. */
function nativesStub(subpath) {
	if (subpath.endsWith("/path")) {
		return "export const expandWindowsLongPath = (value) => value;\nexport const getWindowsShortPath = (value) => value;";
	}
	if (subpath.endsWith("/sqlite-locks")) {
		return "export const installSqliteLockShim = () => {};\nexport const heldFileKind = () => undefined;";
	}
	const source = readFileSync(new URL("../node_modules/@oh-my-pi/pi-natives/native/index.js", import.meta.url), "utf8");
	return [...source.matchAll(/^export const (\w+)/gm)]
		.map((match) => `export const ${match[1]} = function () { throw new Error("pi-natives is unavailable under Node tests"); };`)
		.join("\n");
}

export async function resolve(specifier, context, nextResolve) {
	if (BUN_STUBS[specifier]) return { url: BUN_STUBS[specifier], format: "module", shortCircuit: true };
	if (specifier.startsWith("@oh-my-pi/pi-natives")) {
		return { url: `pi-natives-stub:${specifier}`, format: "module", shortCircuit: true };
	}
	try {
		return await nextResolve(specifier, context);
	} catch (error) {
		if (!specifier.startsWith(".") && !specifier.startsWith("file:")) throw error;
		for (const candidate of [specifier.replace(/\.js$/, ".ts"), `${specifier}.ts`, `${specifier}/index.ts`, `${specifier}.md`]) {
			try {
				return await nextResolve(candidate, context);
			} catch {}
		}
		throw error;
	}
}

export async function load(url, context, nextLoad) {
	if (url.startsWith("pi-natives-stub:")) {
		return { format: "module", source: nativesStub(url), shortCircuit: true };
	}
	if (TS_RE.test(new URL(url).pathname)) {
		return { format: "module", source: transpile(url), shortCircuit: true };
	}
	if (JSON_RE.test(new URL(url).pathname)) {
		const data = JSON.parse(readFileSync(new URL(url), "utf8"));
		const names = Object.keys(data).filter((key) => /^[A-Za-z_$][\w$]*$/.test(key));
		const named = names.map((key) => `export const ${key} = __data[${JSON.stringify(key)}];`).join("\n");
		return {
			format: "module",
			source: `const __data = ${JSON.stringify(data)};\nexport default __data;\n${named}\n`,
			shortCircuit: true,
		};
	}
	if (TEXT_RE.test(new URL(url).pathname) || context.importAttributes?.type === "text") {
		return {
			format: "module",
			source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};`,
			shortCircuit: true,
		};
	}
	return nextLoad(url, context);
}
