/**
 * build-index.ts — regenerate the showcase (index.html) from src/.
 *
 * index.html is a single static page: it embeds a dependency-free port of the
 * library plus the demo app as plain, pre-compiled JS — no in-browser compiler,
 * so the page loads without Babel-standalone's multi-megabyte download and
 * main-thread compile. The port is *generated* from src/ so it can never drift
 * from the published package — each source module is transpiled (types
 * stripped, JSX compiled to React.createElement against the page's UMD React)
 * and its import/export lines removed, then the modules are concatenated in
 * dependency order, followed by the demo app (scripts/showcase.jsx), and
 * spliced into index.html between the two GENERATED markers.
 *
 * Usage:
 *   bun run build:index            rewrite index.html in place
 *   bun run build:index --check    verify it is up to date; exit 1 if not (CI)
 *   bun run build:index --dryrun   print the would-be file to stdout, write nothing
 *   bun run build:index --verbose  emit step-level progress to stderr
 *
 * Flags may be combined (e.g. --check --verbose). --dryrun implies no write.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");
const INDEX = join(ROOT, "index.html");

// Source modules inlined into the showcase, in dependency order (reel defines
// the primitives; the components build on it and on each other). index.ts (the
// package's barrel of re-exports) is intentionally excluded.
const MODULES = ["reel.ts", "SlotText.tsx", "SlotLetter.tsx", "SlotNumber.tsx"];

// The hand-written demo app (controls, cards, i18n) appended after the modules.
const SHOWCASE = join(ROOT, "scripts", "showcase.jsx");

// The generated block lives between these markers; everything outside them
// (the HTML shell and the React <script> tags) is hand-written.
const BEGIN =
  "// === BEGIN GENERATED: sloteffect inline port — from src/ via `bun run build:index`; do not edit ===";
const END = "// === END GENERATED ===";

// Indentation of the END marker, matching the hand-written <script> around it.
const INDENT = "      ";

const args = new Set(process.argv.slice(2));
const verbose = args.has("--verbose") || args.has("-v");
const check = args.has("--check");
const dryrun = args.has("--dryrun");

const log = (msg: string) => {
  if (verbose) process.stderr.write(`${msg}\n`);
};

// Classic JSX runtime: the page has a global React and no module loader.
const transpiler = new Bun.Transpiler({
  loader: "tsx",
  target: "browser",
  tsconfig: { compilerOptions: { jsx: "react" } },
});

/** Transpile one source module: strip types and comments, compile JSX. */
function transpile(source: string): string {
  return transpiler.transformSync(source);
}

/**
 * Drop module syntax: the modules share one scope in the showcase, so every
 * `import` (React hooks come from the global preamble; cross-module symbols are
 * defined inline) and every `export` keyword is removed.
 */
function stripModuleSyntax(code: string): string {
  return code
    .replace(/^import\b[\s\S]*?;[ \t]*$/gm, "") // import … ; (incl. multiline)
    .replace(/^export\s*\{\s*\};?[ \t]*$/gm, "") // empty `export {};` emit
    .replace(/^export\s+/gm, ""); // export const/function/…
}

/** Build the generated body from all source modules. */
function buildBody(): string {
  const sources = [
    ...MODULES.map((file) => ({ file, path: join(SRC, file) })),
    { file: "showcase.jsx", path: SHOWCASE },
  ];
  const parts = sources.map(({ file, path }) => {
    const source = readFileSync(path, "utf8");
    log(`  transpiling ${file}`);
    const stripped = stripModuleSyntax(transpile(source)).trim();
    return `// ---- ${file} ${"-".repeat(Math.max(0, 66 - file.length))}\n${stripped}`;
  });
  // Emitted verbatim, not re-indented: the transpiler may print a "\\n" string as
  // a multi-line template literal, whose contents must not be touched.
  return parts.join("\n\n");
}

/** Splice a freshly built body between the markers in `html`. */
function render(html: string): string {
  const begin = html.indexOf(BEGIN);
  const end = html.indexOf(END);
  if (begin === -1 || end === -1 || end < begin) {
    throw new Error(
      `index.html is missing the GENERATED markers.\n  expected: ${BEGIN}\n        and ${END}`,
    );
  }
  const before = html.slice(0, begin + BEGIN.length);
  const after = html.slice(end);
  return `${before}\n${buildBody()}\n${INDENT}${after}`;
}

const html = readFileSync(INDEX, "utf8");
const next = render(html);

if (dryrun) {
  process.stdout.write(next);
  log("dryrun: nothing written");
} else if (check) {
  if (next !== html) {
    process.stderr.write(
      "index.html is out of date — run `bun run build:index`.\n",
    );
    process.exit(1);
  }
  log("index.html is up to date");
} else if (next !== html) {
  writeFileSync(INDEX, next);
  log(`wrote ${INDEX}`);
  process.stdout.write("index.html regenerated from src/.\n");
} else {
  process.stdout.write("index.html already up to date.\n");
}
