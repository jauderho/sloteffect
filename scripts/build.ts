/**
 * build.ts — build the npm package into dist/ with Bun.
 *
 * Emits ESM (index.js), CommonJS (index.cjs), both with source maps, and type
 * declarations (*.d.ts). React stays external. Type errors fail the build.
 *
 * Usage:
 *   bun run build               build dist/ (replacing it)
 *   bun run build --dryrun      type check and bundle in memory; write nothing
 *   bun run build --verbose|-v  list the emitted files on stderr
 *   bun run dev                 rebuild whenever a source file changes
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Imported only so `bun --watch` tracks the library's sources.
import "../src/index";

const ROOT = join(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
const DIST = join(ROOT, "dist");

const args = new Set(process.argv.slice(2));
const verbose = args.has("--verbose") || args.has("-v");
const dryrun = args.has("--dryrun");

const staging = mkdtempSync(join(tmpdir(), "sloteffect-build-"));
try {
  await Bun.$`bun build ${ENTRY} --dts --packages=external --outdir=${join(staging, "types")}`.quiet();
  for (const [format, name] of [
    ["esm", "index.js"],
    ["cjs", "index.cjs"],
  ] as const) {
    await Bun.build({
      entrypoints: [ENTRY],
      outdir: join(staging, "dist"),
      naming: name,
      format,
      packages: "external",
      sourcemap: "linked",
    });
  }
  // --dts also emits bundles; only its declarations are wanted.
  for (const file of new Bun.Glob("*.d.ts").scanSync(join(staging, "types")))
    cpSync(join(staging, "types", file), join(staging, "dist", file));

  if (verbose) {
    for (const file of new Bun.Glob("*").scanSync(join(staging, "dist")))
      console.error(
        `  ${file}  ${Bun.file(join(staging, "dist", file)).size} B`,
      );
  }
  if (!dryrun) {
    rmSync(DIST, { recursive: true, force: true });
    cpSync(join(staging, "dist"), DIST, { recursive: true });
  }
  console.log(dryrun ? "dryrun: nothing written" : "Built dist/");
} finally {
  rmSync(staging, { recursive: true, force: true });
}
