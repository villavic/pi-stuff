/**
 * no-inline-edit — block bash calls whose inline interpreter program bypasses
 * the harness file tools by editing a file in place, opening a file for writing
 * and writing to it, or writing inline content directly to disk.
 *
 * The failure this prevents: a one-liner that modifies a file in memory and
 * writes it back, or stuffs file contents into an inline script instead of
 * calling the harness `read`/`replace`/`replace_match`/`insert`/`write` tools.
 * Such edits are invisible to the edit record, leave no checkpoint, and the
 * script itself is lost to the chat transcript instead of living on disk.
 *
 * The rule is deliberately narrower than "no inline code". Pure reads, script
 * files (`python check.py`), bash/awk redirects, lone opens with no write, and
 * data-extraction one-liners that parse another data source and write computed
 * output to a different path are allowed.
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
  /\b(python\d*(?:\.\d+)?|node|nodejs|iojs|ruby\d*(?:\.\d+)?|lua\d*(?:\.\d+)?|awk|gawk|mawk)\b/;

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

type OpKind = "read" | "seek" | "write" | "open-write";

interface Op {
  kind: OpKind;
  /** Resolved-ish path text as written in the program. */
  path: string;
  /** How the operation happened, for the reason text. */
  via: string;
  /** Open mode/flags when this op is an open call. */
  mode?: string;
  /** True when a write's payload is inline literal content or raw stdin. */
  inlinePayload?: boolean;
  at: number;
  end: number;
}

interface CallInfo {
  /** Receiver text, e.g. `fh`, `File`, `fs`, `io`. */
  receiver: string;
  /** Receiver AST node when present (supports chained calls & holders). */
  receiverNode?: Node;
  /** Method or function name, e.g. `open`, `read`, `writeFileSync`. */
  name: string;
  /** Separator between receiver and name (`:` for Lua methods, `.` otherwise). */
  sep?: string;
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

  if (lang === "ruby") {
    const method = node.childForFieldName("method");
    const receiver = node.childForFieldName("receiver") ?? undefined;
    if (!method) return undefined;
    return {
      receiver: receiver?.text ?? "",
      receiverNode: receiver,
      name: method.text,
      args,
    };
  }
  const fn =
    node.childForFieldName("function") ??
    node.children.find((c) => CALLEE_TYPES.has(c.type));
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
    return {
      receiver: object?.text ?? "",
      receiverNode: object,
      name: property.text,
      args,
    };
  }
  if (fn.type === "dot_index_expression") {
    const table = fn.childForFieldName("table") ?? undefined;
    const field = fn.childForFieldName("field") ?? undefined;
    if (table && field) {
      return {
        receiver: table.text,
        receiverNode: table,
        name: field.text,
        sep: ".",
        args,
      };
    }
    const parts = fn.children
      .filter((c) => c.type === "identifier")
      .map((c) => c.text);
    const name = parts[parts.length - 1];
    if (parts.length < 2 || name === undefined) return undefined;
    return { receiver: parts.slice(0, -1).join("."), name, sep: ".", args };
  }
  if (fn.type === "method_index_expression") {
    const table = fn.childForFieldName("table") ?? undefined;
    const method = fn.childForFieldName("method") ?? undefined;
    if (table && method) {
      return {
        receiver: table.text,
        receiverNode: table,
        name: method.text,
        sep: ":",
        args,
      };
    }
    const parts = fn.children
      .filter((c) => c.type === "identifier")
      .map((c) => c.text);
    const name = parts[parts.length - 1];
    if (parts.length < 2 || name === undefined) return undefined;
    return { receiver: parts.slice(0, -1).join("."), name, sep: ":", args };
  }
  if (fn.type === "identifier") return { receiver: "", name: fn.text, args };
  return undefined;
}

/** Literal text of an argument node, or undefined if not a plain literal. */
function literalOf(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "string" || node.type === "template_string") {
    if (
      node.children.some(
        (c) =>
          c.type === "escape_sequence" ||
          c.type === "interpolation" ||
          c.type === "template_substitution",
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

interface ProgramEnv {
  /** Variables bound to inline literal payloads (reassigned away -> removed). */
  literalVars: Set<string>;
  /** Variables bound directly to raw stdin reads (e.g. `sys.stdin.read()`). */
  stdinVars: Set<string>;
  /** Node module aliases bound to `fs` or `fs/promises`. */
  fsAliases: Set<string>;
  /** Node destructured/imported fs functions (`localName -> fsMethodName`). */
  fsFuncs: Map<string, string>;
  /** Lua default output/input path from `io.output(p)` / `io.input(p)`. */
  luaOutput?: string;
  luaInput?: string;
}

const ENVS = new WeakMap<Vars, ProgramEnv>();

function envOf(vars: Vars): ProgramEnv {
  let env = ENVS.get(vars);
  if (!env) {
    env = {
      literalVars: new Set(),
      stdinVars: new Set(),
      fsAliases: new Set(),
      fsFuncs: new Map(),
    };
    ENVS.set(vars, env);
  }
  return env;
}

/** Path an expression refers to: a literal, or a bound variable. */
function pathOf(node: Node | undefined, vars: Vars): string | undefined {
  if (!node) return undefined;
  const literal = literalOf(node);
  if (literal !== undefined) return literal;
  if (node.type === "identifier") return vars.get(node.text);
  return undefined;
}

/** Open op kind implied by an explicit mode string. */
function openModeKind(mode: string | undefined, lang: Lang): OpKind {
  if (mode === undefined) return "read";
  // Ruby mode strings can carry `:encoding` (e.g. `r:ascii`, `r:windows-1252`).
  const base = lang === "ruby" ? (mode.split(":")[0] ?? mode) : mode;
  if (/[wax+]/.test(base)) return "open-write";
  return "read";
}

const WRITE_FLAG_RE = /\b(?:O_)?(WRONLY|RDWR|CREAT|APPEND|TRUNC)\b/;

/** Recognize integer/constant write flags such as `os.O_WRONLY | os.O_CREAT`. */
function writeFlagMode(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (
    node.type === "arrow_function" ||
    node.type === "function_expression" ||
    node.type === "function" ||
    node.type === "string" ||
    node.type === "raw_string" ||
    node.type === "template_string"
  ) {
    return undefined;
  }
  return WRITE_FLAG_RE.test(node.text) ? node.text : undefined;
}

/** Python keyword argument value for `key=...`, if present. */
function pythonKeywordArg(args: Node[], key: string): Node | undefined {
  for (const arg of args) {
    if (arg.type !== "keyword_argument") continue;
    if (arg.childForFieldName("name")?.text === key) {
      return arg.childForFieldName("value") ?? undefined;
    }
  }
  return undefined;
}

/** Positional arguments only (strips Python `keyword_argument` nodes). */
function positionalArgs(args: Node[], lang: Lang): Node[] {
  if (lang !== "python") return args;
  return args.filter((a) => a.type !== "keyword_argument");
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
    gets: "read",
    sysread: "read",
    readpartial: "read",
    read_nonblock: "read",
    pread: "read",
    each_line: "read",
    seek: "seek",
    write: "write",
    syswrite: "write",
    write_nonblock: "write",
    pwrite: "write",
    "<<": "write",
    print: "write",
    puts: "write",
    printf: "write",
    putc: "write",
    truncate: "write",
  },
  node: {
    readFile: "read",
    readFileSync: "read",
    readSync: "read",
    read: "read",
    readv: "read",
    readLines: "read",
    write: "write",
    writev: "write",
    writeFile: "write",
    writeFileSync: "write",
    writeSync: "write",
    appendFile: "write",
    appendFileSync: "write",
    truncate: "write",
    end: "write",
  },
  lua: {
    read: "read",
    lines: "read",
    seek: "seek",
    write: "write",
  },
  awk: {},
};

/** Names that open a path and hand back a handle or stream. */
const OPENERS: Record<Lang, Set<string>> = {
  python: new Set(["open", "fdopen"]),
  ruby: new Set(["open", "new", "sysopen", "for_fd"]),
  node: new Set([
    "openSync",
    "open",
    "createWriteStream",
    "createReadStream",
  ]),
  lua: new Set(["open", "output", "input"]),
  awk: new Set(),
};

/** Modules whose `open`/read/write calls carry the path as first arg. */
const MODULES: Record<Lang, Set<string>> = {
  python: new Set([
    "pathlib",
    "Path",
    "PosixPath",
    "WindowsPath",
    "io",
    "codecs",
    "os",
    "gzip",
    "bz2",
    "lzma",
  ]),
  ruby: new Set(["File", "IO", "Dir", "Pathname"]),
  node: new Set(["fs", "require"]),
  lua: new Set(["io"]),
  awk: new Set(),
};

/** Constructors that name a path without opening it. */
const HOLDERS: Record<Lang, Set<string>> = {
  python: new Set(["Path", "PosixPath", "WindowsPath"]),
  ruby: new Set(["Pathname"]),
  node: new Set(),
  lua: new Set(),
  awk: new Set(),
};

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

/** Root module of a receiver: `fs.promises` and `require("fs").promises`. */
function moduleRoot(receiver: string): string {
  return receiver.replace(/\(.*$/, "").split(".")[0] ?? "";
}

function isModuleReceiver(
  receiver: string,
  lang: Lang,
  env: ProgramEnv,
): boolean {
  const root = moduleRoot(receiver);
  if (MODULES[lang].has(root)) return true;
  if (lang === "node" && env.fsAliases.has(root)) return true;
  return false;
}

/** Resolve a path holder call AST node (`Path(p)`, `Pathname.new(p)`, etc.). */
function holderCallPath(
  node: Node | undefined,
  lang: Lang,
  vars: Vars,
  env: ProgramEnv,
): string | undefined {
  if (!node || !CALL_TYPES.has(node.type)) return undefined;
  const call = calleeParts(node, lang);
  if (!call) return undefined;
  if (HOLDERS[lang].has(call.name)) {
    if (call.receiver !== "" && !isModuleReceiver(call.receiver, lang, env)) {
      return undefined;
    }
    return pathOf(positionalArgs(call.args, lang)[0], vars);
  }
  if (
    lang === "ruby" &&
    call.name === "new" &&
    HOLDERS.ruby.has(moduleRoot(call.receiver))
  ) {
    return pathOf(call.args[0], vars);
  }
  return undefined;
}

interface OpenResult {
  path: string;
  kind?: OpKind;
  mode?: string;
  holder?: boolean;
}

function extractMode(
  modeNode: Node | undefined,
  lang: Lang,
): { kind: OpKind; mode?: string } {
  const lit = literalOf(modeNode);
  if (lit !== undefined) {
    return { kind: openModeKind(lit, lang), mode: lit };
  }
  const flag = writeFlagMode(modeNode);
  if (flag !== undefined) {
    return { kind: "open-write", mode: flag };
  }
  return { kind: "read" };
}

function openTarget(
  call: CallInfo,
  lang: Lang,
  vars: Vars,
  env: ProgramEnv = envOf(vars),
): OpenResult | undefined {
  const pos = positionalArgs(call.args, lang);

  // Path holder constructors: `Path(p)`, `pathlib.Path(p)`, `Pathname(p)`,
  // `Pathname.new(p)` name a path without opening it.
  if (HOLDERS[lang].has(call.name)) {
    if (call.receiver !== "" && !isModuleReceiver(call.receiver, lang, env)) {
      return undefined;
    }
    const path = pathOf(pos[0], vars);
    return path !== undefined ? { path, holder: true } : undefined;
  }
  if (
    lang === "ruby" &&
    call.name === "new" &&
    HOLDERS.ruby.has(moduleRoot(call.receiver))
  ) {
    const path = pathOf(pos[0], vars);
    return path !== undefined ? { path, holder: true } : undefined;
  }

  // Resolve destructured/imported Node fs functions (`openSync(...)`).
  const effectiveName =
    lang === "node" && call.receiver === ""
      ? (env.fsFuncs.get(call.name) ?? call.name)
      : call.name;
  const fromFsImport =
    lang === "node" && call.receiver === "" && env.fsFuncs.has(call.name);

  if (!OPENERS[lang].has(effectiveName)) return undefined;

  // Holder or bound-Path receiver: `Path('a.txt').open('w')`,
  // `p = Path('a.txt'); p.open('w')`, `Pathname('a.txt').open('w')`.
  // Here the path comes from the receiver and the mode is `args[0]`.
  if (call.receiver !== "" && effectiveName === "open") {
    const fromHolder = holderCallPath(call.receiverNode, lang, vars, env);
    const fromVar =
      fromHolder === undefined && !isModuleReceiver(call.receiver, lang, env)
        ? vars.get(call.receiver)
        : undefined;
    const recvPath = fromHolder ?? fromVar;
    if (recvPath !== undefined) {
      const modeNode =
        pos[0] ??
        (lang === "python" ? pythonKeywordArg(call.args, "mode") : undefined);
      const { kind, mode } = extractMode(modeNode, lang);
      return { path: recvPath, kind, mode };
    }
  }

  if (
    call.receiver !== "" &&
    !isModuleReceiver(call.receiver, lang, env)
  ) {
    return undefined;
  }
  if (lang === "node" && call.receiver === "" && !fromFsImport) {
    return undefined;
  }

  // Resolve path from `args[0]` (or Python `file=` kwarg, or nested opener
  // call such as `IO.open(IO.sysopen(p, 'w'))` / `os.fdopen(os.open(...))`).
  const arg0 =
    pos[0] ??
    (lang === "python" ? pythonKeywordArg(call.args, "file") : undefined);
  let path = pathOf(arg0, vars);
  if (path === undefined && arg0 && CALL_TYPES.has(arg0.type)) {
    const nested = calleeParts(arg0, lang);
    const nestedTarget = nested ? openTarget(nested, lang, vars, env) : undefined;
    if (nestedTarget) path = nestedTarget.path;
  }
  if (path === undefined) return undefined;

  // Special openers with fixed direction.
  if (lang === "node" && effectiveName === "createWriteStream") {
    return { path, kind: "open-write", mode: "w" };
  }
  if (lang === "node" && effectiveName === "createReadStream") {
    return { path, kind: "read", mode: "r" };
  }
  if (lang === "lua" && effectiveName === "output") {
    return { path, kind: "open-write", mode: "w" };
  }
  if (lang === "lua" && effectiveName === "input") {
    return { path, kind: "read", mode: "r" };
  }

  const modeNode =
    pos[1] ??
    (lang === "python" ? pythonKeywordArg(call.args, "mode") : undefined);
  // Wrapping an existing file descriptor (`IO.open(fd)`, `os.fdopen(fd)`)
  // without an explicit mode inherits the underlying open; bind the handle
  // without emitting a separate `read` op.
  const isFdWrapper =
    (lang === "ruby" &&
      call.receiver === "IO" &&
      (effectiveName === "open" ||
        effectiveName === "new" ||
        effectiveName === "for_fd")) ||
    (lang === "python" && effectiveName === "fdopen");
  if (modeNode === undefined && isFdWrapper) {
    return { path, holder: true };
  }
  const { kind, mode } = extractMode(modeNode, lang);
  return { path, kind, mode };
}

/** True when a Node/JS require/import source refers to `fs` or `fs/promises`. */
function isFsSpecifier(spec: string | undefined): boolean {
  return (
    spec === "fs" ||
    spec === "node:fs" ||
    spec === "fs/promises" ||
    spec === "node:fs/promises"
  );
}

/** True when a node reads raw stdin without parsing/transforming it. */
function isStdinNode(
  node: Node | undefined,
  lang: Lang,
  env: ProgramEnv,
): boolean {
  if (!node) return false;
  if (node.type === "parenthesized_expression" || node.type === "parenthesized") {
    return isStdinNode(node.namedChildren[0], lang, env);
  }
  if (node.type === "identifier") return env.stdinVars.has(node.text);
  if (!CALL_TYPES.has(node.type)) return false;
  const call = calleeParts(node, lang);
  if (!call) return false;
  if (lang === "python") {
    if (
      (call.receiver === "sys.stdin" || call.receiver === "sys.stdin.buffer") &&
      (call.name === "read" ||
        call.name === "readline" ||
        call.name === "readlines")
    ) {
      return true;
    }
    return false;
  }
  if (lang === "ruby") {
    if (
      (call.receiver === "$stdin" ||
        call.receiver === "STDIN" ||
        call.receiver === "ARGF") &&
      (call.name === "read" ||
        call.name === "readlines" ||
        call.name === "gets")
    ) {
      return true;
    }
    return false;
  }
  if (lang === "node") {
    const fnName =
      call.receiver === ""
        ? (env.fsFuncs.get(call.name) ?? call.name)
        : call.name;
    const isFs =
      call.receiver === ""
        ? env.fsFuncs.has(call.name)
        : isModuleReceiver(call.receiver, "node", env);
    if (isFs && (fnName === "readFileSync" || fnName === "readFile")) {
      const target = call.args[0];
      if (target?.text === "0" || literalOf(target) === "/dev/stdin") {
        return true;
      }
    }
    return false;
  }
  if (lang === "lua") {
    if (
      call.receiver === "io" &&
      call.name === "read" &&
      env.luaInput === undefined
    ) {
      return true;
    }
    return false;
  }
  return false;
}

const SCALAR_LITERAL_TYPES = new Set([
  "number",
  "integer",
  "float",
  "true",
  "false",
  "none",
  "null",
  "nil",
  "raw_string",
  "string_literal",
  "heredoc_body",
]);

const CONTAINER_LITERAL_TYPES = new Set([
  "list",
  "tuple",
  "array",
  "dictionary",
  "object",
  "hash",
  "table_constructor",
]);

/**
 * True when an AST expression holds inline literal content (including
 * escape sequences like `\n`, variables bound to literals, concatenations,
 * literal containers, or pure literal wrappers like `Buffer.from("...")`).
 */
function isLiteralPayload(
  node: Node | undefined,
  lang: Lang,
  env: ProgramEnv,
  depth = 0,
): boolean {
  if (!node || depth > 12) return false;
  if (
    node.type === "parenthesized_expression" ||
    node.type === "parenthesized" ||
    node.type === "expression"
  ) {
    return isLiteralPayload(node.namedChildren[0], lang, env, depth + 1);
  }
  if (SCALAR_LITERAL_TYPES.has(node.type)) return true;
  if (node.type === "string" || node.type === "template_string") {
    const interps = node.children.filter(
      (c) => c.type === "interpolation" || c.type === "template_substitution",
    );
    if (interps.length === 0) return true;
    return interps.every((interp) => {
      const expr =
        interp.childForFieldName("expression") ?? interp.namedChildren[0];
      return isLiteralPayload(expr, lang, env, depth + 1);
    });
  }
  if (node.type === "concatenated_string") {
    return node.namedChildren.every((c) =>
      isLiteralPayload(c, lang, env, depth + 1),
    );
  }
  if (node.type === "identifier") return env.literalVars.has(node.text);
  if (CONTAINER_LITERAL_TYPES.has(node.type)) {
    return node.namedChildren.every((child) => {
      if (child.type === "pair" || child.type === "field") {
        const val = child.childForFieldName("value") ?? child.namedChildren[1];
        return isLiteralPayload(val, lang, env, depth + 1);
      }
      if (child.type === "shorthand_property_identifier") {
        return env.literalVars.has(child.text);
      }
      return isLiteralPayload(child, lang, env, depth + 1);
    });
  }
  if (
    node.type === "binary_operator" ||
    node.type === "binary_expression" ||
    node.type === "binary"
  ) {
    const op =
      node.childForFieldName("operator")?.text ??
      node.children.find((c) => !c.isNamed)?.text ??
      "";
    if (op !== "+" && op !== ".." && op !== "*") return false;
    const left = node.childForFieldName("left") ?? node.namedChildren[0];
    const right = node.childForFieldName("right") ?? node.namedChildren[1];
    return (
      isLiteralPayload(left, lang, env, depth + 1) &&
      isLiteralPayload(right, lang, env, depth + 1)
    );
  }
  if (CALL_TYPES.has(node.type)) {
    const call = calleeParts(node, lang);
    if (!call) return false;
    const pos = positionalArgs(call.args, lang);
    // `Buffer.from("...")`
    if (lang === "node" && call.receiver === "Buffer" && call.name === "from") {
      return isLiteralPayload(pos[0], lang, env, depth + 1);
    }
    // `bytes("...", "utf-8")`, `textwrap.dedent("...")`
    if (
      lang === "python" &&
      ((call.receiver === "" && call.name === "bytes") ||
        (call.receiver === "textwrap" && call.name === "dedent"))
    ) {
      return isLiteralPayload(pos[0], lang, env, depth + 1);
    }
    // `json.dumps({...})` / `JSON.stringify({...})`
    if (
      (call.receiver === "json" && call.name === "dumps") ||
      (call.receiver === "JSON" && call.name === "stringify")
    ) {
      return isLiteralPayload(pos[0], lang, env, depth + 1);
    }
    // `<lit>.encode()`, `<lit>.strip()`, `<lit>.trim()`, `<lit>.to_json`
    if (
      call.receiverNode &&
      (call.name === "encode" ||
        call.name === "strip" ||
        call.name === "lstrip" ||
        call.name === "rstrip" ||
        call.name === "trim" ||
        call.name === "to_json")
    ) {
      return isLiteralPayload(call.receiverNode, lang, env, depth + 1);
    }
    // `"\n".join(["a", "b"])` or `["a", "b"].join("\n")`
    if (call.receiverNode && call.name === "join") {
      const recvLit = isLiteralPayload(call.receiverNode, lang, env, depth + 1);
      if (!recvLit) return false;
      return (
        pos.length === 0 ||
        pos.every((a) => isLiteralPayload(a, lang, env, depth + 1))
      );
    }
  }
  return false;
}

/** True when every payload argument is inline literal content or raw stdin. */
function isInlineWritePayload(
  payloadNodes: (Node | undefined)[],
  lang: Lang,
  env: ProgramEnv,
): boolean {
  const present = payloadNodes.filter((n): n is Node => n !== undefined);
  if (present.length === 0) return false;
  return present.every(
    (n) => isLiteralPayload(n, lang, env) || isStdinNode(n, lang, env),
  );
}

/** Record Node `fs` module aliases and destructured imports into `env`. */
function collectNodeFsImports(root: Node, env: ProgramEnv): void {
  walk(root, (node) => {
    if (node.type === "variable_declarator") {
      const name = node.childForFieldName("name");
      const value = node.childForFieldName("value");
      if (!name || !value) return;
      // Match `require('fs')`, `require('node:fs')`, `require('fs/promises')`,
      // and `require('fs').promises`.
      let reqCall: Node | undefined;
      if (CALL_TYPES.has(value.type)) {
        reqCall = value;
      } else if (value.type === "member_expression") {
        const obj = value.childForFieldName("object");
        if (obj && CALL_TYPES.has(obj.type)) reqCall = obj;
      }
      if (!reqCall) return;
      const call = calleeParts(reqCall, "node");
      if (!call || call.receiver !== "" || call.name !== "require") return;
      if (!isFsSpecifier(literalOf(call.args[0]))) return;
      if (name.type === "identifier") {
        env.fsAliases.add(name.text);
      } else if (name.type === "object_pattern") {
        for (const prop of name.namedChildren) {
          if (prop.type === "shorthand_property_identifier_pattern") {
            env.fsFuncs.set(prop.text, prop.text);
          } else if (prop.type === "pair_pattern") {
            const key = prop.childForFieldName("key")?.text;
            const alias = prop.childForFieldName("value")?.text;
            if (key && alias) env.fsFuncs.set(alias, key);
          }
        }
      }
      return;
    }
    if (node.type === "import_statement") {
      const source = node.childForFieldName("source");
      if (!isFsSpecifier(literalOf(source ?? undefined))) return;
      walk(node, (sub) => {
        if (sub.type === "import_clause") {
          for (const child of sub.namedChildren) {
            if (child.type === "identifier") env.fsAliases.add(child.text);
          }
        } else if (sub.type === "namespace_import") {
          const id = sub.namedChildren.find((c) => c.type === "identifier");
          if (id) env.fsAliases.add(id.text);
        } else if (sub.type === "import_specifier") {
          const orig = sub.childForFieldName("name")?.text;
          const alias = sub.childForFieldName("alias")?.text ?? orig;
          if (orig && alias) env.fsFuncs.set(alias, orig);
        }
      });
    }
  });
}

/** Extract the Nth identifier parameter of a JS callback/arrow function. */
function jsFnParam(fn: Node | undefined, index: number): string | undefined {
  if (!fn) return undefined;
  if (fn.type !== "arrow_function" && fn.type !== "function_expression") {
    return undefined;
  }
  const single = fn.childForFieldName("parameter");
  if (single) {
    return index === 0 && single.type === "identifier"
      ? single.text
      : undefined;
  }
  const params = fn.childForFieldName("parameters");
  if (!params) return undefined;
  const param = params.namedChildren[index];
  return param?.type === "identifier" ? param.text : undefined;
}

/** Extract Ruby block parameter identifier: `{ |f| ... }` or `do |f| ... end`. */
function rubyBlockParam(callNode: Node): string | undefined {
  const block = callNode.childForFieldName("block");
  const params = block?.childForFieldName("parameters");
  const id = params?.namedChildren.find((c) => c.type === "identifier");
  return id?.text;
}

/**
 * Bind names to paths: handles (`fh = open(p)`, `with open(p) as g`,
 * `File.open(p) { |f| ... }`, `fs.promises.open(p).then(h => ...)`), plain
 * string path variables (`p = 'a.txt'`), and inline-literal / stdin variables.
 */
function collectBindings(root: Node, lang: Lang, vars: Vars): void {
  const env = envOf(vars);
  if (lang === "node") collectNodeFsImports(root, env);

  walk(root, (node) => {
    // Track literal-valued and stdin-valued variables from assignments.
    if (
      node.type === "assignment" ||
      node.type === "assignment_expression" ||
      node.type === "variable_declarator"
    ) {
      const left =
        node.childForFieldName("left") ?? node.childForFieldName("name");
      const right =
        node.childForFieldName("right") ?? node.childForFieldName("value");
      if (left?.type === "identifier" && right) {
        if (isLiteralPayload(right, lang, env)) {
          env.literalVars.add(left.text);
        } else {
          env.literalVars.delete(left.text);
        }
        if (isStdinNode(right, lang, env)) {
          env.stdinVars.add(left.text);
        } else {
          env.stdinVars.delete(left.text);
        }
      }
    } else if (lang === "lua" && node.type === "assignment_statement") {
      const varList = node.children.find((c) => c.type === "variable_list");
      const expList = node.children.find((c) => c.type === "expression_list");
      const id = varList?.children.find((c) => c.type === "identifier");
      const rhs = expList?.namedChildren[0];
      if (id && rhs) {
        if (isLiteralPayload(rhs, lang, env)) env.literalVars.add(id.text);
        else env.literalVars.delete(id.text);
        if (isStdinNode(rhs, lang, env)) env.stdinVars.add(id.text);
        else env.stdinVars.delete(id.text);
      }
    }

    const call = CALL_TYPES.has(node.type)
      ? calleeParts(node, lang)
      : undefined;
    if (call) {
      const target = openTarget(call, lang, vars, env);
      if (target) {
        if (lang === "lua" && call.receiver === "io") {
          if (call.name === "output") env.luaOutput = target.path;
          if (call.name === "input") env.luaInput = target.path;
        }
        const name = bindingNameOf(node, lang);
        if (name) vars.set(name, target.path);
        if (lang === "ruby") {
          const blockVar = rubyBlockParam(node);
          if (blockVar) vars.set(blockVar, target.path);
        }
        if (lang === "node") {
          // `fs.open(p, flags, (err, fd) => ...)` -> 2nd callback param is fd.
          const lastArg = call.args[call.args.length - 1];
          const fdParam = jsFnParam(lastArg, 1);
          if (fdParam) vars.set(fdParam, target.path);
        }
      }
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
  let parent = node.parent;
  if (!parent) return undefined;
  if (lang === "node" && parent.type === "await_expression") {
    parent = parent.parent;
    if (!parent) return undefined;
  }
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
  if (lang === "node" && parent.type === "member_expression") {
    // `fs.promises.open(p, 'w').then(h => ...)`
    const prop = parent.childForFieldName("property")?.text;
    const thenCall = parent.parent;
    if (prop === "then" && thenCall && CALL_TYPES.has(thenCall.type)) {
      const thenInfo = calleeParts(thenCall, "node");
      const h = jsFnParam(thenInfo?.args[0], 0);
      if (h) return h;
    }
  }
  if (
    parent.type === "assignment" ||
    parent.type === "augmented_assignment" ||
    parent.type === "assignment_expression"
  ) {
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

/** Resolve a handle expression (bound var or chained non-holder opener call). */
function handlePathOf(
  receiver: string,
  receiverNode: Node | undefined,
  lang: Lang,
  vars: Vars,
  env: ProgramEnv,
): string | undefined {
  if (receiver !== "") {
    const bound = vars.get(receiver);
    if (bound !== undefined) return bound;
  }
  if (receiverNode && CALL_TYPES.has(receiverNode.type)) {
    const inner = calleeParts(receiverNode, lang);
    if (inner) {
      const target = openTarget(inner, lang, vars, env);
      if (target && !target.holder) return target.path;
    }
  }
  return undefined;
}

/** Read/seek/write through a handle receiver bound to a path or chained open. */
function handleOps(node: Node, lang: Lang, vars: Vars): Op[] {
  const env = envOf(vars);
  const ops: Op[] = [];
  walk(node, (n) => {
    // Ruby `f << 'x'` parses as a `binary` node, not a `call`.
    if (lang === "ruby" && n.type === "binary") {
      const op =
        n.childForFieldName("operator")?.text ??
        n.children.find((c) => !c.isNamed)?.text;
      if (op !== "<<") return;
      const left = n.childForFieldName("left") ?? undefined;
      const right = n.childForFieldName("right") ?? undefined;
      if (!left) return;
      const path = handlePathOf(left.text, left, lang, vars, env);
      if (path === undefined) return;
      ops.push({
        kind: "write",
        path,
        via: `${left.text} << ...`,
        inlinePayload: isInlineWritePayload([right], lang, env),
        at: n.startIndex,
        end: n.endIndex,
      });
      return;
    }

    if (!CALL_TYPES.has(n.type)) return;
    const call = calleeParts(n, lang);
    if (!call) return;

    // Python `print('...', file=f)` writes through the bound handle `f`.
    if (lang === "python" && call.receiver === "" && call.name === "print") {
      const fileArg = pythonKeywordArg(call.args, "file");
      if (fileArg) {
        const path = handlePathOf(fileArg.text, fileArg, lang, vars, env);
        if (path !== undefined) {
          const pos = positionalArgs(call.args, lang);
          ops.push({
            kind: "write",
            path,
            via: `print(..., file=${fileArg.text})`,
            inlinePayload: isInlineWritePayload(pos, lang, env),
            at: n.startIndex,
            end: n.endIndex,
          });
          return;
        }
      }
    }

    // Python `json.dump(obj, f)` / `yaml.dump(obj, f)` / `pickle.dump(obj, f)`.
    if (
      lang === "python" &&
      (call.name === "dump" || call.name === "safe_dump") &&
      (call.receiver === "json" ||
        call.receiver === "yaml" ||
        call.receiver === "pickle")
    ) {
      const pos = positionalArgs(call.args, lang);
      const handleArg = pos[1];
      if (handleArg) {
        const path = handlePathOf(handleArg.text, handleArg, lang, vars, env);
        if (path !== undefined) {
          ops.push({
            kind: "write",
            path,
            via: `${call.receiver}.${call.name}()`,
            inlinePayload: isInlineWritePayload([pos[0]], lang, env),
            at: n.startIndex,
            end: n.endIndex,
          });
          return;
        }
      }
    }

    const target = openTarget(call, lang, vars, env);
    if (target) {
      if (!target.holder && target.kind !== undefined) {
        const sep = call.sep ?? ".";
        ops.push({
          kind: target.kind,
          path: target.path,
          via: `${call.receiver ? call.receiver + sep : ""}${call.name}()`,
          ...(target.mode !== undefined ? { mode: target.mode } : {}),
          at: n.startIndex,
          end: n.endIndex,
        });
      }
      return;
    }

    const methodKind = METHODS[lang][call.name];
    if (methodKind === undefined) return;
    // Node `ws.end()` with 0 args closes the stream without writing content.
    if (lang === "node" && call.name === "end" && call.args.length === 0) {
      return;
    }
    const path = handlePathOf(
      call.receiver,
      call.receiverNode,
      lang,
      vars,
      env,
    );
    if (path === undefined) return;

    const sep = call.sep ?? ".";
    const op: Op = {
      kind: methodKind,
      path,
      via: `${call.receiver}${sep}${call.name}()`,
      at: n.startIndex,
      end: n.endIndex,
    };
    if (methodKind === "write") {
      if (call.name === "truncate") {
        op.inlinePayload = true;
      } else {
        const pos = positionalArgs(call.args, lang);
        op.inlinePayload = isInlineWritePayload(pos, lang, env);
      }
    }
    ops.push(op);
  });
  return ops;
}

/**
 * Static module / holder calls that carry path + content, e.g.
 * `fs.writeFileSync(p, s)`, `fs.writeSync(fd, s)`, `File.write(p, s)`,
 * `Path(p).write_text(s)`, `os.write(fd, b)`, and Lua `io.write(...)`.
 */
function staticOps(root: Node, lang: Lang, vars: Vars): Op[] {
  const env = envOf(vars);
  const ops: Op[] = [];
  const direct: Record<Lang, { read: string[]; write: string[] }> = {
    python: {
      read: ["read", "read_text", "read_bytes", "readlines"],
      write: ["write", "write_text", "write_bytes"],
    },
    ruby: {
      read: ["read", "readlines", "binread", "foreach"],
      write: ["write", "binwrite", "truncate"],
    },
    node: {
      read: ["readFileSync", "readFile", "readSync", "read", "readvSync", "readv"],
      write: [
        "writeFileSync",
        "writeFile",
        "appendFileSync",
        "appendFile",
        "writeSync",
        "write",
        "writevSync",
        "writev",
        "truncateSync",
        "truncate",
        "ftruncateSync",
        "ftruncate",
      ],
    },
    lua: { read: ["lines", "read"], write: ["write"] },
    awk: { read: [], write: [] },
  };
  walk(root, (node) => {
    if (!CALL_TYPES.has(node.type)) return;
    const call = calleeParts(node, lang);
    if (!call) return;

    // Lua `io.write(...)` / `io.read(...)` using default `io.output`/`io.input`.
    if (lang === "lua" && call.receiver === "io") {
      if (call.name === "write" && env.luaOutput !== undefined) {
        ops.push({
          kind: "write",
          path: env.luaOutput,
          via: "io.write()",
          inlinePayload: isInlineWritePayload(call.args, lang, env),
          at: node.startIndex,
          end: node.endIndex,
        });
        return;
      }
      if (call.name === "read" && env.luaInput !== undefined) {
        ops.push({
          kind: "read",
          path: env.luaInput,
          via: "io.read()",
          at: node.startIndex,
          end: node.endIndex,
        });
        return;
      }
    }

    // Resolve destructured Node fs functions (`writeFileSync(...)`).
    const effectiveName =
      lang === "node" && call.receiver === ""
        ? (env.fsFuncs.get(call.name) ?? call.name)
        : call.name;
    const fromFsImport =
      lang === "node" && call.receiver === "" && env.fsFuncs.has(call.name);

    const holder = holderCallPath(call.receiverNode, lang, vars, env);
    if (holder === undefined) {
      if (call.receiver === "" && !fromFsImport) return;
      if (
        call.receiver !== "" &&
        !isModuleReceiver(call.receiver, lang, env)
      ) {
        return;
      }
    }

    const pos = positionalArgs(call.args, lang);
    const path = holder ?? pathOf(pos[0], vars);
    if (path === undefined) return;
    // Do not count reading `/dev/stdin` as reading an external data file.
    if (path === "/dev/stdin") return;

    const table = direct[lang];
    const via = `${call.receiver ? call.receiver + "." : ""}${call.name}()`;
    if (table.read.includes(effectiveName)) {
      ops.push({
        kind: "read",
        path,
        via,
        at: node.startIndex,
        end: node.endIndex,
      });
    } else if (table.write.includes(effectiveName)) {
      const isTruncate =
        effectiveName === "truncate" ||
        effectiveName === "truncateSync" ||
        effectiveName === "ftruncate" ||
        effectiveName === "ftruncateSync";
      const payloadNodes = holder !== undefined ? pos : [pos[1]];
      ops.push({
        kind: "write",
        path,
        via,
        inlinePayload: isTruncate
          ? true
          : isInlineWritePayload(payloadNodes, lang, env),
        at: node.startIndex,
        end: node.endIndex,
      });
    }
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
  return [...handleOps(root, lang, vars), ...staticOps(root, lang, vars)];
}

// ---------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------

type FindingKind = "read-write" | "open-write" | "inline-write";

interface Finding {
  kind: FindingKind;
  lang: Lang;
  path: string;
  readVia: string;
  writeVia: string;
  openMode?: string;
}

/** One file operation, as the log records it. */
interface OpTrace {
  kind: OpKind;
  path: string;
  via: string;
  mode?: string;
  inlinePayload?: boolean;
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
        (o.kind === "read" ||
          o.kind === "seek" ||
          (o.kind === "open-write" && /[r+]/.test(o.mode ?? ""))) &&
        samePath(o.path, target, cwd),
    );
    if (!read) continue;
    return {
      kind: "read-write",
      lang,
      path: read.path,
      readVia: read.via,
      writeVia: `shell redirect > ${JSON.stringify(target)}`,
    };
  }
  return undefined;
}

/**
 * Rules:
 * 1. Read-modify-write: a path is read/seeked and written in the same program,
 *    regardless of statement order.
 * 2. Inline-content write: a write call emits inline literal content (or raw
 *    stdin passthrough) directly to a file instead of using the harness tools.
 * 3. Open-for-write + write: a path is opened in a write-permitting mode and
 *    written to, unless the program is extracting data from a different file
 *    with a non-literal payload.
 */
function orderFinding(
  ops: Op[],
  lang: Lang,
  cwd: string,
): Finding | undefined {
  let best: (Finding & { at: number }) | undefined;
  for (const write of ops.filter((o) => o.kind === "write")) {
    // Rule 1: same-file read/seek + write (order is not a defence).
    const readPartner = ops.find(
      (o) =>
        o !== write &&
        (o.kind === "read" || o.kind === "seek") &&
        samePath(o.path, write.path, cwd),
    );
    let candidate: (Finding & { at: number }) | undefined;
    if (readPartner) {
      candidate = {
        kind: "read-write",
        lang,
        path: readPartner.path,
        readVia: readPartner.via,
        writeVia: write.via,
        at: write.at,
      };
    } else if (lang !== "awk") {
      const openPartner = ops.find(
        (o) =>
          o !== write &&
          o.kind === "open-write" &&
          samePath(o.path, write.path, cwd),
      );
      const hasOtherRead = ops.some(
        (o) => o.kind === "read" && !samePath(o.path, write.path, cwd),
      );
      if (write.inlinePayload === true) {
        candidate = openPartner
          ? {
              kind: "open-write",
              lang,
              path: openPartner.path,
              readVia: openPartner.via,
              writeVia: write.via,
              openMode: openPartner.mode,
              at: write.at,
            }
          : {
              kind: "inline-write",
              lang,
              path: write.path,
              readVia: "inline",
              writeVia: write.via,
              at: write.at,
            };
      } else if (openPartner && !hasOtherRead) {
        candidate = {
          kind: "open-write",
          lang,
          path: openPartner.path,
          readVia: openPartner.via,
          writeVia: write.via,
          openMode: openPartner.mode,
          at: write.at,
        };
      }
    }
    if (!candidate) continue;
    if (
      !best ||
      candidate.at < best.at ||
      (candidate.at === best.at &&
        candidate.kind === "read-write" &&
        best.kind !== "read-write")
    ) {
      best = candidate;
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
            ...(o.mode !== undefined ? { mode: o.mode } : {}),
            ...(o.inlinePayload !== undefined
              ? { inlinePayload: o.inlinePayload }
              : {}),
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
  "Use the harness file tools: `read` and `replace`/`replace_match`/`insert` " +
  "to edit an existing file, or `write` to create or overwrite one. For a " +
  "multi-step script, `write` it to disk (e.g. a scratch directory) and " +
  "execute that file instead — running a script file is allowed.";

function reasonFor(verdict: Verdict): string {
  const parts: string[] = [];
  for (const f of verdict.findings) {
    if (f.kind === "open-write") {
      const modeText =
        f.openMode !== undefined ? ` (mode ${JSON.stringify(f.openMode)})` : "";
      parts.push(
        `the inline ${f.lang} program opens ${JSON.stringify(f.path)} ` +
          `for writing${modeText} via ${f.readVia} and writes content to ` +
          `the same file (${f.writeVia})`,
      );
    } else if (f.kind === "inline-write") {
      parts.push(
        `the inline ${f.lang} program writes inline content directly to ` +
          `${JSON.stringify(f.path)} (${f.writeVia})`,
      );
    } else {
      parts.push(
        `the inline ${f.lang} program reads ${JSON.stringify(f.path)} ` +
          `(${f.readVia}) and writes content to the same file ` +
          `(${f.writeVia})`,
      );
    }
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
