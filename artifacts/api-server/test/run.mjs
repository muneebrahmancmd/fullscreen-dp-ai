// Bundles the TypeScript unit tests with esbuild (node_modules stay external),
// then runs them with the built-in node:test runner. Exit code = test result.
import { build } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Plugins may use `require` (see build.mjs).
globalThis.require = createRequire(import.meta.url);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outdir = path.join(root, ".test-build");
const suites = ["whatsapp.test", "start-errors.test", "picture-ratio.test", "picture-variants.test", "picture-attempts.test", "upload-prep.test", "start-upload.test", "picture-input.test"];

await build({
  entryPoints: suites.map((n) => path.join(root, "test", `${n}.ts`)),
  outdir,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Same externals idea as build.mjs: bundle JS deps, keep native binaries and
  // Baileys' optional (dynamically imported) storage backends external.
  external: ["sharp", "@img/*", "@aws-sdk/*", "@smithy/*", "better-sqlite3", "sqlite3", "@whiskeysockets/baileys", "baileys-core"],
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  logLevel: "warning",
  // Same pino handling as build.mjs (no worker-thread transport inside the bundle).
  plugins: [esbuildPluginPino({ transports: ["pino-pretty"] })],
});

for (const n of suites) {
  execFileSync(process.execPath, ["--test", "--test-reporter=spec", path.join(outdir, `${n}.js`)], {
    cwd: root,
    stdio: "inherit",
  });
}
