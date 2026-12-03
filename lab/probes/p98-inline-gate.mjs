#!/usr/bin/env node
// p98 - deterministic verdicts for the inline-interpreter file gate.
//
// Loads extensions/no-inline-edit/index.ts through the same TS loader pi
// uses (jiti) and asks it what it would block for a corpus of commands.
// No pi, no model, no sandbox: the answer is the code's own decision, so
// a change to the operation tables shows up as a diff.
//
// Usage: node lab/probes/p98-inline-gate.mjs [corpus.json]
// Corpus: { cases: [{ id, family, want: "block"|"allow", command }] }
// Emits TSV: status, name, detail

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const corpusPath = path.resolve(
  process.argv[2] ?? path.join(here, "corpus-inline-edit.json"),
);
const entry = path.join(repo, "extensions", "no-inline-edit", "index.ts");
const grammarsDir = path.join(repo, "extensions", "no-inline-edit", "grammars");
const say = (st, n, d) => process.stdout.write(`${st}\t${n}\t${d}\n`);
const die = (m) => {
  say("FAIL", "harness", m);
  process.exit(0);
};

if (!existsSync(entry)) die(`extension entry not found: ${entry}`);
if (!existsSync(corpusPath)) die(`corpus not found: ${corpusPath}`);

// A missing vendored grammar is a silent hole: the gate allows what it
// cannot parse. Check the files before asking for verdicts.
const wanted = [
  "tree-sitter-bash.wasm",
  "tree-sitter-python.wasm",
  "tree-sitter-ruby.wasm",
  "tree-sitter-javascript.wasm",
  "tree-sitter-lua.wasm",
  "tree-sitter-awk.wasm",
];
const missing = wanted.filter((f) => !existsSync(path.join(grammarsDir, f)));
say(
  missing.length === 0 ? "PASS" : "FAIL",
  "grammars-present",
  missing.join(" "),
);

// jiti is what pi uses to load TypeScript extensions. The host package
// exports "." as ESM only, so alias the specifier to the file the host
// loads instead of letting jiti's CJS interop fail on a bare import.
const alias = {};
const hostPkgJson = path.join(
  repo,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "package.json",
);
if (existsSync(hostPkgJson)) {
  const hostPkg = require(hostPkgJson);
  const imp = hostPkg.exports?.["."]?.import;
  if (imp && !hostPkg.exports["."].require) {
    alias["@earendil-works/pi-coding-agent"] = path.join(
      path.dirname(hostPkgJson),
      imp,
    );
  }
}

let jitiPkg;
try {
  jitiPkg = require.resolve("jiti/package.json");
} catch {
  die("cannot locate jiti; run npm install in the repo first");
}
const { createJiti } = require(require.resolve("jiti", {
  paths: [path.dirname(jitiPkg)],
}));
const jiti = createJiti(import.meta.url, { interopDefault: true, alias });

let mod;
try {
  mod = await jiti.import(entry);
} catch (err) {
  die(`loading ${entry} failed: ${String(err).slice(0, 300)}`);
}
const { analyzeCommand, reasonFor } = mod;
if (typeof analyzeCommand !== "function") die("no analyzeCommand() export");

const corpus = JSON.parse(readFileSync(corpusPath, "utf8"));
let pass = 0;
let fail = 0;
let blind = 0;

for (const c of corpus.cases) {
  let verdict;
  try {
    verdict = await analyzeCommand(c.command, repo);
  } catch (err) {
    fail += 1;
    say("FAIL", c.id, `threw: ${String(err).slice(0, 160)}`);
    continue;
  }
  const blocked = verdict.findings.length > 0 || verdict.inPlace.length > 0;
  const got = blocked ? "block" : "allow";
  const detail = [
    ...verdict.findings.map(
      (f) => `${f.lang}:${f.path} ${f.readVia}->${f.writeVia}`,
    ),
    ...verdict.inPlace.map((i) => `${i.program} -i`),
  ].join(" ");
  if (verdict.unanalyzed.length > 0) {
    blind += 1;
    say("NOTE", c.id, `unanalyzed: ${verdict.unanalyzed.join(",")}`);
  }
  if (got === c.want) {
    pass += 1;
    say("PASS", c.id, detail || "no finding");
  } else {
    fail += 1;
    say("FAIL", c.id, `want=${c.want} got=${got} ${detail}`);
  }
}

// Every block verdict must name the harness tools it wants instead.
const blockedReasons = [];
for (const c of corpus.cases) {
  if (c.want !== "block") continue;
  const verdict = await analyzeCommand(c.command, repo);
  if (verdict.findings.length > 0 || verdict.inPlace.length > 0) {
    blockedReasons.push(reasonFor(verdict));
  }
}
const unhelpful = blockedReasons.filter((r) => !r.includes("`read`")).length;
say(
  unhelpful === 0 ? "PASS" : "FAIL",
  "reason-names-tools",
  `${blockedReasons.length} reasons, ${unhelpful} without the tool fix`,
);

if (blind > 0) {
  say(
    "FAIL",
    "grammars-loaded",
    `${blind} cases had a grammar that failed to load`,
  );
}

const total = corpus.cases.length;
say(fail === 0 ? "PASS" : "FAIL", "summary", `${pass}/${total} cases`);
process.exitCode = fail === 0 ? 0 : 1;
