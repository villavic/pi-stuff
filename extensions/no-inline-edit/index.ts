/**
 * no-inline-edit — block a bash call whose inline interpreter program
 * reads a file and writes content back to that same path.
 *
 * The failure this prevents: a one-liner that reads a file, transforms
 * the text in memory, and writes it out. The payload is the file's own
 * content, no harness edit tool is ever called, so the change is
 * invisible to the edit record, and a bug in the transform destroys the
 * file with no checkpoint to come back to.
 *
 * The rule is deliberately narrower than "no inline code". A one-liner
 * that prints, computes, or writes a value it already has is not this
 * failure, so it is allowed.
 *
 * Scope, measured from the tree-sitter grammars this extension loads:
 * Python (`python`, `python3`, `python3.11` …), Ruby (`ruby`, `ruby3.2`),
 * JavaScript/Node (`node`, `nodejs`), Lua (`lua`, `lua5.4`) and awk
 * (`awk`, `gawk`, `mawk`) programs passed inline (`python -c`, `ruby -e`,
 * `node -e`/`-p`, `lua -e`, awk's positional program or `-e`/`--source`),
 * including nested inside `bash -c`, `$( ... )`, and behind
 * `env`/`timeout`/`nohup`. An inline program that reads a file whose name
 * the shell then truncates with `>` is the same failure and is blocked.
 * In-place editors (`sed -i`, `perl -pi -e`) are left to
 * pi-permission-system, which decides those by flag. Perl has no WASM
 * grammar, so inline perl is not analyzed.
 *
 * Shell heredocs (`<<`) are not handled here; `@villavic/no-heredoc`
 * rejects `heredoc_redirect` and is installed alongside this.
 *
 * When a grammar is missing or a parse fails the call is allowed and
 * reported: a shape heuristic over raw text would block legitimate
 * commands, and a false block is worse than a missed one.
 * Every call is recorded. `DEBUG` below writes one JSON line per bash
 * call — including the calls it allows — to
 * `~/.pi/agent/extensions/no-inline-edit/logs/`. A missed shape looks
 * exactly like an extension that never ran, and only the record tells
 * those two apart.
 */

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node, type Tree } from "web-tree-sitter";
import {
  getAgentDir,
  isToolCallEventType,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";


// ---------------------------------------------------------------------
// Debug log
// ---------------------------------------------------------------------

/**
 * While `true`, every bash call this extension sees is written to
 * `~/.pi/agent/extensions/no-inline-edit/logs/gate-YYYY-MM-DD.jsonl`,
 * one JSON object per line: the command, what it parsed to, the file
 * operations found, and the decision. The calls it allows are the reason
 * the log exists — a shape it does not catch looks identical to an
 * extension that never ran, and only a record tells those apart.
 *
 * The toggle is this constant rather than the environment: the log is a
 * property of the code under test, so a run and its log cannot disagree
 * about which build produced them. Set it to `false` and nothing is
 * written.
 */
const DEBUG = false;

/**
 * Absolute, beside the installed extensions: a `pi -e` run from a
 * checkout writes here rather than into the checkout, so one directory
 * holds every run and one `tail` follows them all.
 */
const LOG_DIR = join(getAgentDir(), "extensions", "no-inline-edit", "logs");

/** Tells several processes sharing one day's file apart. */
const RUN_ID = `${process.pid}-${new Date()
  .toISOString()
  .slice(0, 19)
  .replace(/[-:T]/g, "")}`;

/** The inline program is clipped in the log; the command carries it whole. */
const MAX_SOURCE = 4000;
const clip = (text: string) =>
  text.length > MAX_SOURCE ? text.slice(0, MAX_SOURCE) : text;

let logBroken = false;

/** Append one record. Never throws: a broken log must not break the gate. */
function logRecord(record: Record<string, unknown>, dir = LOG_DIR): void {
  if (!DEBUG) return;
  try {
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString();
    appendFileSync(
      join(dir, `gate-${stamp.slice(0, 10)}.jsonl`),
      `${JSON.stringify({ ts: stamp, run: RUN_ID, ...record })}\n`,
    );
  } catch (error) {
    if (!logBroken) {
      logBroken = true;
      console.error(
        `no-inline-edit: debug log write failed: ${String(error)}`,
      );
    }
  }
}

type Lang = "python" | "ruby" | "node" | "lua" | "awk";

/** Cheap gate: only commands naming a candidate program are parsed. */
const MAYBE =
  /\b(python\d*(?:\.\d+)?|nodejs|iojs|ruby\d*(?:\.\d+)?|lua\d*(?:\.\d+)?|awk|gawk|mawk)\b/;

/** Command name -> language: version suffixes and aliases share a family. */
function langOf(name: string): Lang | undefined {
  if (/^python\d*(\.\d+)?$/.test(name)) return "python";
  if (/^ruby\d*(\.\d+)?$/.test(name)) return "ruby";
  if (name === "node" || name === "nodejs" || name === "iojs") return "node";
  if (/^lua\d*(\.\d+)?$/.test(name)) return "lua";
  if (name === "awk" || name === "gawk" || name === "mawk") return "awk";
  return undefined;
}

/** Flags that carry an inline program, per language family. */
const INLINE: Record<Lang, { flags: string[]; positional?: boolean }> = {
  python: { flags: ["-c"] },
  ruby: { flags: ["-e", "--eval"] },
  node: { flags: ["-e", "--eval", "-p", "--print"] },
  lua: { flags: ["-e"] },
  awk: { flags: ["-e", "--source"], positional: true },
};

// In-place editors (`sed -i`, `perl -pi -e`) are deliberately not handled
// here; pi-permission-system decides those commands by flag.
const SHELLS = new Set(["bash", "sh", "zsh"]);
const SHELL_FLAGS = new Set(["-c", "-lc"]);

const WRAPPERS = new Set([
  "env",
  "nohup",
  "nice",
  "timeout",
  "stdbuf",
  "time",
  "xargs",
]);

// ---------------------------------------------------------------------
// Grammars
// ---------------------------------------------------------------------

/**
 * Grammars are vendored in `grammars/` beside this file. The npm
 * grammar packages declare a native `tree-sitter` peer that pi installs
 * with install scripts disabled, `tree-sitter-lua` ships no WASM at all,
 * and loading is by absolute path, so the wasm files are the dependency.
 * An installed npm package is used as a fallback for a dev checkout.
 */
const GRAMMARS: Record<"bash" | Lang, { file: string; spec: string }> = {
  bash: {
    file: "tree-sitter-bash.wasm",
    spec: "tree-sitter-bash/tree-sitter-bash.wasm",
  },
  python: {
    file: "tree-sitter-python.wasm",
    spec: "tree-sitter-python/tree-sitter-python.wasm",
  },
  ruby: {
    file: "tree-sitter-ruby.wasm",
    spec: "tree-sitter-ruby/tree-sitter-ruby.wasm",
  },
  node: {
    file: "tree-sitter-javascript.wasm",
    spec: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  },
  lua: {
    file: "tree-sitter-lua.wasm",
    spec: "tree-sitter-lua/tree-sitter-lua.wasm",
  },
  awk: {
    file: "tree-sitter-awk.wasm",
    spec: "tree-sitter-awk/tree-sitter-awk.wasm",
  },
};

const HERE = dirname(fileURLToPath(import.meta.url));

function wasmPath(kind: "bash" | Lang): string | undefined {
  const vendored = join(HERE, "grammars", GRAMMARS[kind].file);
  if (existsSync(vendored)) return vendored;
  for (const req of [
    createRequire(import.meta.url),
    createRequire(join(getAgentDir(), "npm", "package.json")),
  ]) {
    try {
      return req.resolve(GRAMMARS[kind].spec);
    } catch {
      // Try the next resolution root.
    }
  }
  return undefined;
}

function webWasm(): string | undefined {
  for (const req of [
    createRequire(import.meta.url),
    createRequire(join(getAgentDir(), "npm", "package.json")),
  ]) {
    try {
      return req.resolve("web-tree-sitter/web-tree-sitter.wasm");
    } catch {
      // Try the next resolution root.
    }
  }
  return undefined;
}

let initPromise: Promise<void> | undefined;
const parsers = new Map<string, Promise<Parser | undefined>>();

function getParser(kind: "bash" | Lang): Promise<Parser | undefined> {
  const cached = parsers.get(kind);
  if (cached) return cached;
  const promise = (async () => {
    const wasm = wasmPath(kind);
    const web = webWasm();
    if (!wasm || !web) return undefined;
    initPromise ??= Parser.init({ locateFile: () => web });
    await initPromise;
    const parser = new Parser();
    parser.setLanguage(await Language.load(wasm));
    return parser;
  })().catch(() => undefined);
  parsers.set(kind, promise);
  return promise;
}

/** Parse a program. The caller owns the tree and must `delete()` it. */
function parseTree(parser: Parser, source: string): Tree | undefined {
  try {
    return parser.parse(source) ?? undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------
// Shell level: find the inline programs
// ---------------------------------------------------------------------

const OPERAND_TYPES = new Set([
  "word",
  "string",
  "raw_string",
  "concatenated_string",
  "concatenation",
  "number",
]);

function commandParts(node: Node): { name: string; args: Node[] } {
  let name = "";
  const args: Node[] = [];
  for (const child of node.namedChildren) {
    if (child.type === "command_name") name = child.text;
    else if (OPERAND_TYPES.has(child.type)) args.push(child);
  }
  return { name, args };
}

/**
 * Unquote an operand. `raw_string` is single-quoted and literal;
 * `string` is double-quoted with backslash escapes; concatenations are
 * the raw source, which may hold expansions and is left as written.
 */
function operandText(node: Node): string {
  if (node.type === "raw_string") {
    return node.text.replace(/^'/, "").replace(/'$/, "");
  }
  if (node.type === "string") {
    const inner = node.children
      .filter((c) => c.type === "string_content")
      .map((c) => c.text)
      .join("");
    return inner.replace(/\\(["\\$`])/g, "$1");
  }
  return node.text;
}

/** Files the shell truncates before the command runs: `> f` and `>| f`. */
function truncateTargets(node: Node): string[] {
  const statement = node.parent;
  if (!statement || statement.type !== "redirected_statement") return [];
  const targets: string[] = [];
  for (const redirect of statement.children) {
    if (redirect.type !== "file_redirect") continue;
    const operator = redirect.children.find((c) => !c.isNamed)?.text ?? "";
    if (operator !== ">" && operator !== ">|") continue;
    const destination =
      redirect.childForFieldName("destination") ??
      redirect.children.find((c) => c.isNamed);
    if (destination) targets.push(operandText(destination));
  }
  return targets;
}

/** True for arguments that belong to a wrapper, not to the program. */
function isWrapperArg(text: string): boolean {
  if (text.startsWith("-")) return true;
  if (/^\d/.test(text)) return true; // timeout duration, nice adjustment
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) return true; // env assignment
  return false;
}

/** Step over `env`/`timeout`/`nohup` arguments to reach the program. */
function realProgram(
  name: string,
  args: Node[],
): { program: string; rest: Node[] } {
  let program = name;
  let i = 0;
  while (WRAPPERS.has(program) && i < args.length) {
    while (i < args.length && isWrapperArg(args[i]?.text ?? "")) i += 1;
    program = args[i]?.text ?? "";
    i += 1;
  }
  return { program, rest: args.slice(i) };
}

interface InlineBody {
  lang: Lang;
  program: string;
  source: string;
}

function inlineBodies(
  name: string,
  args: Node[],
): { program: string; bodies: InlineBody[]; shell: string | undefined } {
  const { program, rest } = realProgram(name, args);

  if (SHELLS.has(program) && rest.some((a) => SHELL_FLAGS.has(a.text))) {
    const at = rest.findIndex((a) => SHELL_FLAGS.has(a.text));
    const body = rest[at + 1];
    return {
      program,
      bodies: [],
      shell: body ? operandText(body) : undefined,
    };
  }

  const lang = langOf(program);
  const spec = lang ? INLINE[lang] : undefined;
  const bodies: InlineBody[] = [];
  if (!lang || !spec) return { program, bodies, shell: undefined };
  // `-f`/`--file` runs a script file: no inline program to analyze.
  if (rest.some((a) => a.text === "-f" || a.text === "--file")) {
    return { program, bodies, shell: undefined };
  }

  for (let j = 0; j < rest.length; j += 1) {
    const arg = rest[j];
    if (!arg) break;
    if (spec.flags.includes(arg.text)) {
      const body = rest[j + 1];
      if (body) bodies.push({ lang, program, source: operandText(body) });
      j += 1;
      continue;
    }
    // awk takes the program as a positional operand.
    if (
      spec.positional &&
      (arg.type === "string" || arg.type === "raw_string")
    ) {
      bodies.push({ lang, program, source: operandText(arg) });
      break;
    }
  }
  return { program, bodies, shell: undefined };
}

// ---------------------------------------------------------------------
// Language level: collect the file operations of a program
// ---------------------------------------------------------------------

type OpKind = "read" | "seek" | "write";

interface Op {
  kind: OpKind;
  /** Resolved-ish path text as written in the program. */
  path: string;
  /** How the operation happened, for the reason text. */
  via: string;
  at: number;
  end: number;
}

interface CallInfo {
  /** Receiver text, e.g. `fh`, `File`, `fs`, `io`. */
  receiver: string;
  /** Method or function name, e.g. `open`, `read`, `writeFileSync`. */
  name: string;
  args: Node[];
}

/** Node types that name the callee of a call, across grammars. */
const CALLEE_TYPES = new Set([
  "identifier",
  "attribute",
  "member_expression",
  "dot_index_expression",
  "method_index_expression",
]);

/** Call node types: `call` (python/ruby), `call_expression` (js), lua. */
const CALL_TYPES = new Set(["call", "call_expression", "function_call"]);
function calleeParts(node: Node, lang: Lang): CallInfo | undefined {
  const argsNode =
    node.childForFieldName("arguments") ??
    node.children.find((c) => c.type === "argument_list");
  // Argument commas and parentheses are anonymous; named children only.
  const args = argsNode ? argsNode.namedChildren : [];

  const fn =
    node.childForFieldName("function") ??
    node.children.find((c) => CALLEE_TYPES.has(c.type));
  if (lang === "ruby") {
    const method = node.childForFieldName("method");
    const receiver = node.childForFieldName("receiver");
    if (!method) return undefined;
    return { receiver: receiver?.text ?? "", name: method.text, args };
  }
  if (!fn) return undefined;
  if (fn.type === "attribute" || fn.type === "member_expression") {
    const object =
      fn.childForFieldName("object") ??
      fn.childForFieldName("scope") ??
      undefined;
    const property =
      fn.childForFieldName("attribute") ??
      fn.childForFieldName("property") ??
      fn.childForFieldName("field");
    if (!property) return undefined;
    return { receiver: object?.text ?? "", name: property.text, args };
  }
  if (fn.type === "dot_index_expression") {
    const parts = fn.children
      .filter((c) => c.type === "identifier")
      .map((c) => c.text);
    const name = parts[parts.length - 1];
    if (parts.length < 2 || name === undefined) return undefined;
    return { receiver: parts.slice(0, -1).join("."), name, args };
  }
  if (fn.type === "method_index_expression") {
    const parts = fn.children
      .filter((c) => c.type === "identifier")
      .map((c) => c.text);
    const name = parts[parts.length - 1];
    if (parts.length < 2 || name === undefined) return undefined;
    return { receiver: parts.slice(0, -1).join("."), name, args };
  }
  if (fn.type === "identifier") return { receiver: "", name: fn.text, args };
  return undefined;
}

const STRING_TYPES = new Set(["string", "raw_string", "template_string"]);

/** Literal text of an argument node, or undefined if not a plain literal. */
function literalOf(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "string" || node.type === "template_string") {
    if (
      node.children.some(
        (c) => c.type === "escape_sequence" || c.type === "interpolation",
      )
    ) {
      return undefined;
    }
    const parts = node.children
      .filter(
        (c) => c.type === "string_content" || c.type === "string_fragment",
      )
      .map((c) => c.text);
    if (parts.length > 0) return parts.join("");
    // awk and bare Lua strings emit only quote tokens, no content node.
    const text = node.text;
    if (
      text.length >= 2 &&
      /^["']/.test(text) &&
      (text.endsWith('"') || text.endsWith("'"))
    ) {
      return text.slice(1, -1);
    }
    return undefined;
  }
  if (node.type === "raw_string") {
    return node.text.replace(/^'/, "").replace(/'$/, "");
  }
  return undefined;
}

/** Variable name bound to an opened path, e.g. `fh` -> `src/app.py`. */
type Vars = Map<string, string>;

/** Path an expression refers to: a literal, or a bound variable. */
function pathOf(node: Node | undefined, vars: Vars): string | undefined {
  if (!node) return undefined;
  const literal = literalOf(node);
  if (literal !== undefined) return literal;
  if (node.type === "identifier") return vars.get(node.text);
  return undefined;
}

/** Kinds implied by an open mode string or flag integer. */
function modeKinds(mode: string | undefined): OpKind[] {
  if (mode === undefined) return ["read"];
  const kinds: OpKind[] = [];
  if (/[ra+]/.test(mode)) kinds.push("read");
  if (/[wa+x]/.test(mode) || mode === "a" || mode === "w") kinds.push("write");
  if (mode.includes("+")) return ["read", "write"];
  return kinds;
}

/** Method / function names that read, seek or write through a handle. */
const METHODS: Record<Lang, Record<string, OpKind>> = {
  python: {
    read: "read",
    readline: "read",
    readlines: "read",
    read_text: "read",
    read_bytes: "read",
    seek: "seek",
    write: "write",
    writelines: "write",
    write_text: "write",
    write_bytes: "write",
    truncate: "write",
  },
  ruby: {
    read: "read",
    readline: "read",
    readlines: "read",
    seek: "seek",
    write: "write",
    syswrite: "write",
    "<<": "write",
    print: "write",
  },
  node: {
    readFile: "read",
    readFileSync: "read",
    readSync: "read",
    write: "read", // fs.write(buffer) reads from memory, not the file
    writeFile: "write",
    writeFileSync: "write",
    writeSync: "write",
    appendFile: "write",
    appendFileSync: "write",
    open: "read",
    openSync: "read",
  },
  lua: {
    read: "read",
    lines: "read",
    seek: "seek",
    write: "write",
  },
  awk: {},
};

/** Names that open a path and hand back a handle. */
const OPENERS: Record<Lang, Set<string>> = {
  python: new Set(["open"]),
  ruby: new Set(["open"]),
  node: new Set(["openSync", "open"]),
  lua: new Set(["open"]),
  awk: new Set(),
};

/** Modules whose `open`/read/write calls carry the path as first arg. */
const MODULES: Record<Lang, Set<string>> = {
  python: new Set(["pathlib", "Path"]),
  ruby: new Set(["File", "IO", "Dir"]),
  node: new Set(["fs", "require"]),
  lua: new Set(["io"]),
  awk: new Set(),
};

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

/** Constructors that name a path without opening it. */
const HOLDERS: Record<Lang, Set<string>> = {
  python: new Set(["Path"]),
  ruby: new Set(),
  node: new Set(),
  lua: new Set(),
  awk: new Set(),
};

/**
 * Path carried by a chained holder receiver, e.g. `Path("a.txt")` in
 * `Path("a.txt").write_text(...)`. Text matching is enough here: the
 * receiver is a constructor call with a literal argument or nothing.
 */
function holderPath(receiver: string, lang: Lang): string | undefined {
  for (const holder of HOLDERS[lang]) {
    const m = new RegExp(`^${holder}\\(\\s*["']([^"']+)["']\\s*\\)`).exec(
      receiver,
    );
    if (m) return m[1];
  }
  return undefined;
}
/** Root module of a receiver: `fs.promises` and `require("fs").promises`. */
function moduleRoot(receiver: string): string {
  return receiver.replace(/\(.*$/, "").split(".")[0] ?? "";
}
function openTarget(
  call: CallInfo,
  lang: Lang,
  vars: Vars,
): { path: string; kinds: OpKind[] } | undefined {
  const holder = HOLDERS[lang].has(call.name);
  if (!holder && !OPENERS[lang].has(call.name)) return undefined;
  if (call.receiver !== "" && !MODULES[lang].has(moduleRoot(call.receiver))) {
    return undefined;
  }
  const path = pathOf(call.args[0], vars);
  if (path === undefined) return undefined;
  // A holder names a path without reading or writing it.
  if (holder) return { path, kinds: [] };
  if (lang === "node") {
    const flags = literalOf(call.args[1]);
    return { path, kinds: flags ? modeKinds(flags) : ["read", "write"] };
  }
  return { path, kinds: modeKinds(literalOf(call.args[1])) };
}

/** Bind handle variables: `fh = open(p)`, `with open(p) as g`, `const f`. */
/**
 * Bind names to paths: handles (`fh = open(p)`, `with open(p) as g`) and
 * plain string variables (`p = 'a.txt'`), so a path survives indirection.
 */
function collectBindings(root: Node, lang: Lang, vars: Vars): void {
  walk(root, (node) => {
    const call = CALL_TYPES.has(node.type)
      ? calleeParts(node, lang)
      : undefined;
    if (call) {
      const target = openTarget(call, lang, vars);
      const name = target ? bindingNameOf(node, lang) : undefined;
      if (name && target) vars.set(name, target.path);
      return;
    }
    const bound = bindingNameOf(node, lang);
    if (!bound || vars.has(bound)) return;
    const path = literalOf(node);
    if (path && PATHISH.test(path)) vars.set(bound, path);
  });
}

/** A string literal naming a file, not arbitrary text. */
const PATHISH = /^[^"'\s]*[./][^"'\s]*$/;

/** Name bound to this call expression, if the AST binds it. */
function bindingNameOf(node: Node, lang: Lang): string | undefined {
  const parent = node.parent;
  if (!parent) return undefined;
  if (lang === "lua") {
    // function_call -> expression_list -> assignment_statement -> variable_list
    let level: Node | null = parent;
    for (let depth = 0; depth < 3 && level; depth += 1) {
      const list = level.children.find((c) => c.type === "variable_list");
      const id = list?.children.find((c) => c.type === "identifier");
      if (id) return id.text;
      level = level.parent;
    }
    return undefined;
  }
  if (parent.type === "assignment" || parent.type === "augmented_assignment") {
    const left = parent.childForFieldName("left") ?? parent.children[0];
    if (left?.type === "identifier") return left.text;
    return undefined;
  }
  if (parent.type === "variable_declarator") {
    const name = parent.childForFieldName("name");
    return name?.type === "identifier" ? name.text : undefined;
  }
  if (parent.type === "as_pattern") {
    const target = parent.childForFieldName("pattern") ?? parent.lastChild;
    const id = target?.children.find((c) => c.type === "identifier");
    return (
      id?.text ?? (target?.type === "identifier" ? target.text : undefined)
    );
  }
  return undefined;
}

/** Read/seek/write through a handle receiver bound to a path. */
function handleOps(node: Node, lang: Lang, vars: Vars): Op[] {
  const ops: Op[] = [];
  walk(node, (n) => {
    if (!CALL_TYPES.has(n.type)) return;
    const call = calleeParts(n, lang);
    if (!call) return;

    const target = openTarget(call, lang, vars);
    if (target) {
      for (const kind of target.kinds) {
        ops.push({
          kind,
          path: target.path,
          via: `${call.receiver ? call.receiver + "." : ""}${call.name}()`,
          at: n.startIndex,
          end: n.endIndex,
        });
      }
      return;
    }

    const methodKind = METHODS[lang][call.name];
    if (methodKind === undefined) return;
    const path = vars.get(call.receiver);
    if (path === undefined) return;
    // `fs.write(fd, buf)` writes from a buffer the program holds, and
    // `fs.open*` hands out a descriptor; neither reads then rewrites.
    if (
      lang === "node" && (call.name === "write" || call.name.startsWith("open"))
    ) {
      return;
    }
    ops.push({
      kind: methodKind,
      path,
      via: `${call.receiver}.${call.name}()`,
      at: n.startIndex,
      end: n.endIndex,
    });
  });
  return ops;
}

/**
 * Static module calls that carry both the path and the content, e.g.
 * `fs.writeFileSync(p, s)` after `s = fs.readFileSync(p)`. The read form
 * is `File.read(p)` / `fs.readFileSync(p)` / `Path(p).read_text()`.
 */
function staticOps(root: Node, lang: Lang, vars: Vars): Op[] {
  const ops: Op[] = [];
  const direct: Record<Lang, { read: string[]; write: string[] }> = {
    python: {
      read: ["read", "read_text", "read_bytes", "readlines"],
      write: ["write", "write_text", "write_bytes"],
    },
    ruby: { read: ["read", "readlines"], write: ["write", "binwrite"] },
    node: {
      read: ["readFileSync", "readFile"],
      write: ["writeFileSync", "writeFile", "appendFileSync", "appendFile"],
    },
    lua: { read: ["lines", "read"], write: ["write"] },
    awk: { read: [], write: [] },
  };
  walk(root, (node) => {
    if (!CALL_TYPES.has(node.type)) return;
    const call = calleeParts(node, lang);
    if (!call || call.receiver === "") return;
    // Bound handles are handled by handleOps; here only modules and
    // holders carry the path as their first argument.
    if (!MODULES[lang].has(moduleRoot(call.receiver))) return;
    const path =
      holderPath(call.receiver, lang) ?? pathOf(call.args[0], vars);
    if (path === undefined) return;
    const table = direct[lang];
    if (table.read.includes(call.name)) {
      ops.push({
        kind: "read",
        path,
        via: `${call.receiver}.${call.name}()`,
        at: node.startIndex,
        end: node.endIndex,
      });
    } else if (table.write.includes(call.name)) {
      ops.push({
        kind: "write",
        path,
        via: `${call.receiver}.${call.name}()`,
        at: node.startIndex,
        end: node.endIndex,
      });
    }
  });
  return ops;
}

/** Lua `io.open(p, mode)` returns a handle used as `h:write(...)`. */
function luaHandleOps(root: Node, vars: Vars): Op[] {
  const ops: Op[] = [];
  walk(root, (node) => {
    if (node.type !== "method_index_expression") return;
    const names = node.children
      .filter((c) => c.type === "identifier")
      .map((c) => c.text);
    const method = names[names.length - 1];
    const owner = names.slice(0, -1).join(".");
    const path = vars.get(owner);
    if (path === undefined || !method) return;
    const kind = METHODS.lua[method];
    if (kind === undefined) return;
    const call = node.parent;
    ops.push({
      kind,
      path,
      via: `${owner}:${method}()`,
      at: call?.startIndex ?? node.startIndex,
      end: call?.endIndex ?? node.endIndex,
    });
  });
  return ops;
}

/**
 * awk: `getline v < "f"` reads a file, `print`/`printf ... > "f"` or
 * `>> "f"` writes one. awk's own redirection is the read-then-write
 * shape, so any getline paired with a redirection to the same path
 * counts, regardless of statement order.
 */
function awkOps(root: Node): Op[] {
  const ops: Op[] = [];
  walk(root, (node) => {
    if (node.type === "getline_file") {
      const literal = node.children
        .map((c) => literalOf(c))
        .find((t) => t !== undefined);
      if (literal) {
        ops.push({
          kind: "read",
          path: literal,
          via: "getline < ...",
          at: node.startIndex,
          end: node.endIndex,
        });
      }
      return;
    }
    if (node.type === "redirected_io_statement") {
      const operator = node.children.find(
        (c) => c.type === ">" || c.text === ">" || c.text === ">>",
      );
      if (!operator) return;
      const literal = node.children
        .slice(node.children.indexOf(operator) + 1)
        .map((c) => literalOf(c))
        .find((t) => t !== undefined);
      if (literal) {
        ops.push({
          kind: "write",
          path: literal,
          via: `print ${operator.text} ...`,
          at: node.startIndex,
          end: node.endIndex,
        });
      }
    }
  });
  return ops;
}

function programOps(root: Node, lang: Lang, vars: Vars): Op[] {
  if (lang === "awk") return awkOps(root);
  return [
    ...handleOps(root, lang, vars),
    ...staticOps(root, lang, vars),
    ...(lang === "lua" ? luaHandleOps(root, vars) : []),
  ];
}

/** Literal content handed to a write call, i.e. data the program holds. */
function literalAfter(node: Node, ...operators: string[]): Node | undefined {
  for (const child of node.children) {
    if (operators.includes(child.text)) continue;
    if (STRING_TYPES.has(child.type)) return child;
  }
  return undefined;
}

// ---------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------

interface Finding {
  lang: Lang;
  path: string;
  readVia: string;
  writeVia: string;
}

/** One file operation, as the log records it. */
interface OpTrace {
  kind: OpKind;
  path: string;
  via: string;
  at: number;
}

/** One inline program: what was analyzed and what came out of it. */
interface BodyTrace {
  lang: Lang;
  /** Command name as written, e.g. `python3`. */
  program: string;
  /** Clipped to MAX_SOURCE; the record's command carries it whole. */
  source: string;
  sourceBytes: number;
  sourceTruncated: boolean;
  /** False when the grammar did not load or the parse threw. */
  parsed: boolean;
  /** Names bound to a path: handles and plain string variables. */
  bindings: Record<string, string>;
  ops: OpTrace[];
  finding?: Finding;
}

/** One shell command inside the call. */
interface StepTrace {
  /** 0 is the command as typed; higher nests inside `bash -c`. */
  depth: number;
  name: string;
  /** Program after stepping over `env`/`timeout`/`nohup`. */
  program: string;
  /** Files the shell truncates: `> f`, `>| f`. */
  targets: string[];
  /** Present when this command is a shell with `-c`. */
  shell?: string;
  bodies: BodyTrace[];
}

interface Verdict {
  findings: Finding[];
  /** Languages whose grammar failed to load, reported once per call. */
  unanalyzed: Lang[];
  /** Why nothing was analyzed at all, e.g. a grammar that is not there. */
  note?: string;
  /** Filled only when the caller asks for a trace. */
  steps: StepTrace[];
}

function samePath(a: string, b: string, cwd: string): boolean {
  if (a === b) return true;
  return resolve(cwd, a) === resolve(cwd, b);
}

/** A read inside the program whose file the shell truncates with `>`. */
function redirectFinding(
  ops: Op[],
  lang: Lang,
  targets: string[],
  cwd: string,
): Finding | undefined {
  for (const target of targets) {
    const read = ops.find(
      (o) =>
        (o.kind === "read" || o.kind === "seek") &&
        samePath(o.path, target, cwd),
    );
    if (!read) continue;
    return {
      lang,
      path: read.path,
      readVia: read.via,
      writeVia: `shell redirect > ${JSON.stringify(target)}`,
    };
  }
  return undefined;
}

/**
 * Rule: one path is touched both ways — read or seek, and a write of content.
 * Order is not a defence: `open(p, 'w')` truncates the file before a later
 * read of it, and a read followed by a write overwrites what was read.
 */
function orderFinding(
  ops: Op[],
  lang: Lang,
  cwd: string,
): Finding | undefined {
  let best: (Finding & { at: number }) | undefined;
  for (const write of ops.filter((o) => o.kind === "write")) {
    const reads = ops.filter(
      (o) =>
        o !== write &&
        (o.kind === "read" || o.kind === "seek") &&
        samePath(o.path, write.path, cwd),
    );
    if (reads.length === 0) continue;
    const read = reads[0];
    if (!read) continue;
    if (!best || write.at < best.at) {
      best = {
        lang,
        path: read.path,
        readVia: read.via,
        writeVia: write.via,
        at: write.at,
      };
    }
  }
  return best;
}

// ---------------------------------------------------------------------
// Command analysis
// ---------------------------------------------------------------------

const MAX_SHELL_DEPTH = 3;

async function analyzeCommand(
  command: string,
  cwd: string,
  options: { trace?: boolean } = {},
): Promise<Verdict> {
  const trace = options.trace === true;
  const verdict: Verdict = { findings: [], unanalyzed: [], steps: [] };
  const bash = await getParser("bash");
  if (!bash) {
    verdict.note = "the bash grammar is unavailable, nothing was analyzed";
    return verdict;
  }
  const tree = parseTree(bash, command);
  if (!tree) {
    verdict.note = "the bash parse failed, nothing was analyzed";
    return verdict;
  }
  try {
    await collectCommands(tree.rootNode, cwd, verdict, 0, trace);
  } finally {
    tree.delete();
  }
  return verdict;
}

async function collectCommands(
  root: Node,
  cwd: string,
  verdict: Verdict,
  depth: number,
  trace: boolean,
): Promise<void> {
  const commands: Node[] = [];
  walk(root, (node) => {
    if (node.type === "command") commands.push(node);
  });
  for (const node of commands) {
    const { name, args } = commandParts(node);
    const { program, bodies, shell } = inlineBodies(name, args);
    const targets = truncateTargets(node);
    const step: StepTrace = { depth, name, program, targets, bodies: [] };
    if (trace && shell !== undefined) step.shell = clip(shell);
    if (trace) verdict.steps.push(step);

    for (const body of bodies) {
      const grammar = await getParser(body.lang);
      const bodyTree = grammar ? parseTree(grammar, body.source) : undefined;
      const bodyTrace: BodyTrace = {
        lang: body.lang,
        program: body.program,
        source: clip(body.source),
        sourceBytes: body.source.length,
        sourceTruncated: body.source.length > MAX_SOURCE,
        parsed: bodyTree !== undefined,
        bindings: {},
        ops: [],
      };
      if (trace) step.bodies.push(bodyTrace);
      if (!bodyTree) {
        if (!verdict.unanalyzed.includes(body.lang)) {
          verdict.unanalyzed.push(body.lang);
        }
        continue;
      }
      try {
        const vars: Vars = new Map();
        collectBindings(bodyTree.rootNode, body.lang, vars);
        const ops = programOps(bodyTree.rootNode, body.lang, vars);
        if (trace) {
          bodyTrace.bindings = Object.fromEntries(vars);
          bodyTrace.ops = ops.map((o) => ({
            kind: o.kind,
            path: o.path,
            via: o.via,
            at: o.at,
          }));
        }
        const finding =
          orderFinding(ops, body.lang, cwd) ??
          redirectFinding(ops, body.lang, targets, cwd);
        if (
          finding &&
          !verdict.findings.some((f) => f.path === finding.path)
        ) {
          verdict.findings.push(finding);
          if (trace) bodyTrace.finding = finding;
        }
      } finally {
        bodyTree.delete();
      }
    }

    if (shell && depth < MAX_SHELL_DEPTH) {
      const bashParser = await getParser("bash");
      const inner = bashParser ? parseTree(bashParser, shell) : undefined;
      if (inner) {
        try {
          await collectCommands(
            inner.rootNode,
            cwd,
            verdict,
            depth + 1,
            trace,
          );
        } finally {
          inner.delete();
        }
      }
    }
  }
}

// ---------------------------------------------------------------------
// Reason text
// ---------------------------------------------------------------------

const FIX =
  "Use the harness file tools: `read` the target, then `replace`, " +
  "`replace_match` or `insert` to change it. Do not read a file and write " +
  "it back from inside an interpreter one-liner.";

function reasonFor(verdict: Verdict): string {
  const parts: string[] = [];
  for (const f of verdict.findings) {
    parts.push(
      `the inline ${f.lang} program reads ${JSON.stringify(f.path)} ` +
        `(${f.readVia}) and writes content to the same file ` +
        `(${f.writeVia})`,
    );
  }
  if (parts.length === 0) return "";
  return `BLOCKED: ${parts.join("; ")}.\n${FIX}`;
}


export default function noInlineEditExtension(pi: ExtensionAPI) {
  // One record per process: proves the extension loaded and which grammars
  // it can reach. A verdict only means something if the grammar was there.
  const grammars: Record<string, string | null> = {};
  for (const kind of Object.keys(GRAMMARS) as ("bash" | Lang)[]) {
    grammars[kind] = wasmPath(kind) ?? null;
  }
  logRecord({
    event: "load",
    entry: HERE,
    logDir: LOG_DIR,
    grammars,
    webTreeSitter: webWasm() ?? null,
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return undefined;
    const command = event.input.command;
    if (typeof command !== "string" || command === "") {
      logRecord({ event: "bash", stage: "no-command" });
      return undefined;
    }
    // The cheap gate is a decision too: a call rejected here never reaches
    // the parser, and that is the commonest reason nothing is blocked.
    if (!MAYBE.test(command)) {
      logRecord({ event: "bash", stage: "no-candidate", command });
      return undefined;
    }

    const verdict = await analyzeCommand(command, ctx.cwd, { trace: DEBUG });
    const blocked = verdict.findings.length > 0;
    logRecord({
      event: "bash",
      stage: "analyzed",
      command,
      cwd: ctx.cwd,
      decision: blocked ? "block" : "allow",
      note: verdict.note,
      unanalyzed: verdict.unanalyzed,
      findings: verdict.findings,
      steps: verdict.steps,
    });
    if (!blocked) return undefined;
    return { block: true, reason: reasonFor(verdict) };
  });
}

export {
  analyzeCommand,
  programOps,
  collectBindings,
  reasonFor,
  logRecord,
  LOG_DIR,
};
