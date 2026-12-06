#!/usr/bin/env node
// p99 - deterministic behaviour of the prompt-capture extension.
//
// Loads extensions/prompt-capture/index.ts through the same TS loader pi
// uses (jiti) and drives it with a fake ExtensionAPI: arm the command, fire
// one provider request, then check what landed on disk, the widget calls,
// the one-shot disarm and the overwrite suffix.
//
// It also checks the packaging claim the README makes: the extension needs
// no dependencies of its own inside pi, so the manifest carries none and
// every import is either a node builtin or the host package.
//
// No pi, no model, no sandbox. Emits TSV: status, name, detail.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const extDir = path.join(repo, "extensions", "prompt-capture");
const entry = path.join(extDir, "index.ts");
const manifest = path.join(extDir, "package.json");

const say = (st, n, d) => process.stdout.write(`${st}\t${n}\t${d}\n`);
const die = (m) => {
  say("FAIL", "harness", m);
  process.exit(1);
};

let pass = 0;
let fail = 0;

const check = async (name, fn) => {
  try {
    await fn();
    pass += 1;
    say("PASS", name, "");
  } catch (err) {
    fail += 1;
    const text = err instanceof Error ? err.message : String(err);
    say("FAIL", name, text.slice(0, 200));
  }
};

if (!existsSync(entry)) die(`extension entry not found: ${entry}`);
if (!existsSync(manifest)) die(`manifest not found: ${manifest}`);

// --- packaging: nothing to install inside pi -------------------------------

const pkg = JSON.parse(readFileSync(manifest, "utf8"));

await check("manifest-declares-entry", () => {
  const listed = pkg.pi?.extensions ?? [];
  if (listed.length !== 1) throw new Error(`pi.extensions = ${listed}`);
  const target = path.resolve(extDir, listed[0]);
  if (target !== entry) throw new Error(`pi.extensions[0] = ${listed[0]}`);
});

await check("no-runtime-dependencies", () => {
  const groups = {
    dependencies: Object.keys(pkg.dependencies ?? {}),
    optionalDependencies: Object.keys(pkg.optionalDependencies ?? {}),
    bundledDependencies: Object.keys(pkg.bundledDependencies ?? []),
  };
  const present = Object.entries(groups).filter(([, names]) => names.length);
  if (present.length) throw new Error(JSON.stringify(present));
});

await check("host-is-peer-only", () => {
  const peers = Object.keys(pkg.peerDependencies ?? {});
  if (!peers.includes("@earendil-works/pi-coding-agent")) {
    throw new Error(`peerDependencies = ${peers}`);
  }
  if ((pkg.dependencies ?? {})["@earendil-works/pi-coding-agent"]) {
    throw new Error("the host must not be a regular dependency");
  }
});

await check("yaml-is-dev-only", () => {
  if (!(pkg.devDependencies ?? {}).yaml) {
    throw new Error("yaml missing from devDependencies");
  }
  if ((pkg.dependencies ?? {}).yaml) {
    throw new Error("yaml must not be a runtime dependency");
  }
});

// Every static import in the entry must be a builtin or the host: an
// extension cannot reach a third-party package at runtime. The dynamic
// import() of the YAML path is not a static specifier and is not matched.
await check("imports-are-builtin-or-host", () => {
  const source = readFileSync(entry, "utf8");
  const pattern =
    /^\s*import\s+(?:[^"'"]+?\s+from\s+)?["']([^"']+)["']/gm;
  const specifiers = [...source.matchAll(pattern)].map((m) => m[1]);
  if (specifiers.length === 0) throw new Error("no imports found");
  const foreign = specifiers.filter(
    (s) => !s.startsWith("node:") && !s.startsWith("@earendil-works/"),
  );
  if (foreign.length) throw new Error(`foreign imports: ${foreign}`);
});

// --- drive the extension ---------------------------------------------------

// Captures go under lab/tmp/, which .gitignore covers. CI checks out
// without that directory, so create it first.
const tmpRoot = path.join(repo, "lab", "tmp");
mkdirSync(tmpRoot, { recursive: true });
const sandbox = mkdtempSync(path.join(tmpRoot, "p99-"));
const captureDir = path.join(sandbox, "captures");

// The README's point about the YAML anchor: getAgentDir() follows
// PI_CODING_AGENT_DIR, so a run pointed elsewhere must still produce YAML.
process.env.PI_CODING_AGENT_DIR = path.join(sandbox, "agent-home");

// jiti is what pi uses to load TypeScript extensions. The host package
// exports "." as ESM only, so alias the specifier to the file the host
// loads instead of letting jiti's CJS interop fail on a bare import.
const hostPkgJson = path.join(
  repo,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "package.json",
);
const alias = {};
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
const extension = mod.default;
if (typeof extension !== "function") die("no default export");

const handlers = new Map();
const commands = new Map();
const widgets = [];
const notices = [];

const tool = (name, source, description) => ({
  name,
  description,
  parameters: { type: "object", properties: { p: { type: "string" } } },
  sourceInfo: {
    source,
    path: source === "extension" ? entry : undefined,
  },
});

const CORE = [tool("read", "core", "Read a file.")];
const EXT = [
  tool("bash", "core", "Run a command."),
  tool("mcp__github__get_me", "extension", "Get the signed-in user."),
];

const pi = {
  on: (event, handler) => handlers.set(event, handler),
  registerCommand: (name, def) => commands.set(name, def),
  // getActiveTools() is the declared set of names; getAllTools() is the
  // declarations themselves.
  getActiveTools: () => [...CORE, ...EXT].map((t) => t.name),
  getAllTools: () => [...CORE, ...EXT],
};

const systemText = [
  "<rules>",
  "- Keep every line under eighty columns.",
  "- Never write a sycophantic sentence.",
  "</rules>",
  "<project_context>",
  "Repo notes live here.",
  "</project_context>",
].join("\n");

const makeCtx = (hasUI) => ({
  cwd: sandbox,
  hasUI,
  getSystemPrompt: () => systemText,
  getSystemPromptOptions: () => ({
    sections: { preamble: "Header", rules: systemText },
    selectedTools: ["read", "bash"],
    hiddenTools: [],
    toolSnippets: { read: "Read a file.", bash: "Run a command." },
  }),
  ui: {
    notify: (text, level) => notices.push({ text, level }),
    setWidget: (name, lines, options) =>
      widgets.push({ name, lines, options }),
  },
});

const payload = () => ({
  model: "test-model",
  system: [
    { type: "text", text: systemText, cache_control: { type: "ephemeral" } },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "assistant", content: [{ type: "text", text: "hi" }] },
  ],
  tools: [
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "mcp__github__get_me",
        description: "Get the signed-in user.",
        parameters: { type: "object", properties: {} },
      },
    },
  ],
});

const request = (index = 0) => ({
  type: "llm",
  sessionId: "p99",
  provider: "anthropic",
  model: { id: "test-model", api: "anthropic-messages", provider: "anthropic" },
  modelRequestIndex: index,
  payload: payload(),
});

extension(pi);

await check("registers the handlers and the command", () => {
  const events = [...handlers.keys()].sort();
  const want = [
    "before_agent_start",
    "before_provider_request",
    "session_start",
    "turn_start",
  ].sort();
  if (events.join(",") !== want.join(",")) {
    throw new Error(`handlers = ${events}`);
  }
  if (!commands.has("prompt-capture")) throw new Error("no command");
});

const fire = async (event, ...args) => {
  const handler = handlers.get(event);
  if (!handler) throw new Error(`no handler for ${event}`);
  return handler(...args);
};

const ctx = makeCtx(true);

// Nothing is written until the command arms a capture.
await check("idle-extension-writes-nothing", async () => {
  await fire("before_provider_request", request(), makeCtx(true));
  const stray = readdirSync(sandbox).filter((f) =>
    f.startsWith("pi-prompt-capture"),
  );
  if (stray.length) throw new Error(`wrote ${stray}`);
});

await commands.get("prompt-capture").handler(captureDir, ctx);

await check("command-arms-and-notifies", () => {
  const last = notices.at(-1);
  if (!last || !/armed/.test(last.text)) {
    throw new Error(JSON.stringify(notices));
  }
  if (last.level !== "info") throw new Error(`level = ${last.level}`);
});

await fire("turn_start", { turnIndex: 3 }, ctx);
await fire("before_provider_request", request(), ctx);

const stem = path.join(captureDir, "pi-prompt-capture-turn3");
const files = (name) => {
  const p = `${stem}.${name}`;
  if (!existsSync(p)) throw new Error(`missing ${path.basename(p)}`);
  return readFileSync(p, "utf8");
};

await check("writes-json-payload", () => {
  const parsed = JSON.parse(files("json"));
  if (parsed.model !== "test-model") throw new Error(`model = ${parsed.model}`);
  if (parsed.messages.length !== 2) throw new Error("messages lost");
});

await check("writes-structure-dump", () => {
  const s = JSON.parse(files("structure.json"));
  if (s.cwd !== sandbox) throw new Error(`cwd = ${s.cwd}`);
  if (s.systemPromptBytes <= 0) throw new Error("no system prompt bytes");
  if (!s.sections.some((x) => x.name === "rules")) throw new Error("sections");
  const names = s.toolDeclarations.map((t) => t.name);
  if (!names.includes("mcp__github__get_me")) {
    throw new Error(`declarations = ${names}`);
  }
  const sources = s.declarationBytesBySource.map((x) => x.source);
  if (!sources.includes("extension")) {
    throw new Error(`sources = ${sources}`);
  }
  if (!s.activeTools.includes("read")) throw new Error("no active tools");
});

await check("yaml-round-trips-the-payload", () => {
  const text = files("yaml");
  const parsed = parseYaml(text);
  const json = JSON.parse(files("json"));
  if (JSON.stringify(parsed) !== JSON.stringify(json)) {
    throw new Error("parsed YAML differs from the JSON payload");
  }
  if (!/\|\n/.test(text) && !/\|-/.test(text)) {
    throw new Error("no literal block scalar in the YAML");
  }
});

await check("report-shows-sizes-and-paths", () => {
  const w = widgets.at(-1);
  if (!w) throw new Error("no widget call");
  if (w.name !== "prompt-capture") throw new Error(`widget = ${w.name}`);
  if (w.options?.placement !== "aboveEditor") {
    throw new Error(`placement = ${w.options?.placement}`);
  }
  const text = w.lines.join("\n");
  if (!/body total/.test(text)) throw new Error("no totals block");
  if (!/system prompt sections/.test(text)) throw new Error("no sections");
  if (!/mcp:github/.test(text)) throw new Error("no MCP server block");
  if (!text.includes("pi-prompt-capture-turn3.json")) {
    throw new Error("no written paths in the report");
  }
});

await check("one-shot-disarm", async () => {
  const count = readdirSync(captureDir).length;
  await fire("before_provider_request", request(1), ctx);
  if (readdirSync(captureDir).length !== count) {
    throw new Error("a second request was captured without re-arming");
  }
});

// The same turn again must not clobber the first capture.
await commands.get("prompt-capture").handler(captureDir, ctx);
await fire("turn_start", { turnIndex: 3 }, ctx);
await fire("before_provider_request", request(2), ctx);

await check("re-arming-uses-an-overwrite-suffix", () => {
  const suffixed = readdirSync(captureDir).filter((f) =>
    f.startsWith("pi-prompt-capture-turn3.1"),
  );
  if (suffixed.length !== 3) throw new Error(`suffix files = ${suffixed}`);
});

await check("widget-clears-on-before-agent-start", async () => {
  const marker = widgets.length;
  await fire("before_agent_start", {}, ctx);
  if (widgets.length !== marker + 1) throw new Error("no clear call");
  if (widgets.at(-1).lines !== undefined) throw new Error("not cleared");
});

// A context without a UI still writes the files.
await commands.get("prompt-capture").handler(captureDir, makeCtx(false));
await fire("turn_start", { turnIndex: 4 }, ctx);
await fire("before_provider_request", request(3), ctx);

await check("headless-context-still-writes", () => {
  const headless = readdirSync(captureDir).filter((f) =>
    f.startsWith("pi-prompt-capture-turn4.json"),
  );
  if (headless.length !== 1) throw new Error(`files = ${headless}`);
});
// An empty argument means the session working directory.
await commands.get("prompt-capture").handler("", ctx);
await fire("turn_start", { turnIndex: 5 }, ctx);
await fire("before_provider_request", request(4), ctx);

await check("empty-target-is-the-working-directory", () => {
  const landed = readdirSync(sandbox).filter(
    (f) => f === "pi-prompt-capture-turn5.json",
  );
  if (landed.length !== 1) throw new Error(`cwd files = ${landed}`);
});

// The remaining target forms go through resolve() without a base, so they
// land under the process working directory rather than under ctx.cwd.
// Align the two, and point HOME at the sandbox, so nothing touches the
// real home directory and each reading agrees.
const launched = process.cwd();
const previousHome = process.env.HOME;
const home = path.join(sandbox, "home");
process.env.HOME = home;
process.chdir(sandbox);

const capture = async (arg, turn, index) => {
  await commands.get("prompt-capture").handler(arg, ctx);
  await fire("turn_start", { turnIndex: turn }, ctx);
  await fire("before_provider_request", request(index), ctx);
};

const landedIn = (dir, file) => {
  if (!existsSync(dir)) throw new Error(`no directory ${dir}`);
  const found = readdirSync(dir).filter((f) => f === file);
  if (found.length !== 1) throw new Error(`files in ${dir} = ${found}`);
};

try {
  await capture("~", 6, 5);
  await check("tilde-expands-to-home", () =>
    landedIn(home, "pi-prompt-capture-turn6.json"),
  );

  // Only a leading "~" or "~/" expands, so "~user" stays literal.
  await capture("~user", 7, 6);
  await check("tilde-user-is-not-expanded", () =>
    landedIn(path.join(sandbox, "~user"), "pi-prompt-capture-turn7.json"),
  );

  await capture("rel/out", 8, 7);
  await check("relative-target-is-resolved", () =>
    landedIn(
      path.join(sandbox, "rel", "out"),
      "pi-prompt-capture-turn8.json",
    ),
  );
} finally {
  process.chdir(launched);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
}

rmSync(sandbox, { recursive: true, force: true });

say(fail === 0 ? "PASS" : "FAIL", "summary", `${pass}/${pass + fail} checks`);
process.exitCode = fail === 0 ? 0 : 1;
