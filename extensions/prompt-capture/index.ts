/**
 * prompt-capture — capture what Pi sends to the model, on demand.
 *
 *   /prompt-capture [path]
 *       Arm a one-shot capture. The next provider request is written to
 *       <path>/pi-prompt-capture-turn<N>.json, its readable form to .yaml,
 *       and Pi's prompt-structure dump to .structure.json. A size report
 *       renders as a two-column widget above the editor and clears when the
 *       next prompt starts or a new session begins.
 *
 * Nothing happens until the command runs. Arming again re-arms; capturing
 * disarms, so one arm yields one capture.
 *
 * Install: copy this single file to
 *   ~/.pi/agent/extensions/prompt-capture/index.ts
 * Every import is host-provided. `yaml` ships with the Pi release but is
 * not on an extension's resolution chain, so it is reached by absolute path
 * (see loadYaml); if a future Pi drops it the capture still completes and
 * the widget says the YAML was skipped.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  getPackageDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";

const WIDGET = "prompt-capture";
const PREFIX = "pi-prompt-capture";
/** How many rows each ranked list shows before it collapses. */
const TOP = 10;

/** Matches lab/tmp/prompt-yaml.mjs: literal blocks, never folded. */
const YAML_OPTIONS = {
  blockQuote: "literal",
  lineWidth: 0,
  indentSeq: false,
};

type Stringify = (value: unknown, options?: unknown) => string;

let yamlLoader: Promise<Stringify | undefined> | undefined;

/**
 * `yaml` ships with the Pi release but is not on an extension's resolution
 * chain: the host's jiti alias table covers only the @earendil-works/*,
 * @mariozechner/* and typebox packages, and the release node_modules is not
 * an ancestor of ~/.pi/agent/extensions/, so a bare import fails with
 * ERR_MODULE_NOT_FOUND.
 *
 * Resolve from the host package directory instead, where the hoisted copy is
 * a sibling. getAgentDir() would be the wrong anchor: it follows
 * PI_CODING_AGENT_DIR, so a lab or test run pointed at another agent dir
 * would silently lose the YAML while the JSON still landed.
 */
function loadYaml(): Promise<Stringify | undefined> {
  yamlLoader ??= (async () => {
    try {
      const from = join(getPackageDir(), "index.js");
      const entry = createRequire(from).resolve("yaml");
      const mod = (await import(pathToFileURL(entry).href)) as {
        stringify?: Stringify;
        default?: { stringify?: Stringify };
      };
      return mod.stringify ?? mod.default?.stringify;
    } catch {
      return undefined;
    }
  })();
  return yamlLoader;
}

/** Only a leading `~` is expanded; `~user` is left alone on purpose. */
function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function targetDir(arg: string, cwd: string): string {
  const trimmed = arg.trim();
  if (trimmed === "") return resolve(cwd);
  return resolve(expandTilde(trimmed));
}

/**
 * Avoid clobbering an earlier capture: turn3, turn3.1, turn3.2, ...
 * Sessions restart their turn counter, so the suffix is what keeps two
 * sessions writing to one directory from overwriting each other.
 */
function uniqueStem(dir: string, base: string): string {
  let stem = join(dir, base);
  let n = 0;
  while (existsSync(`${stem}.json`)) {
    n += 1;
    stem = join(dir, `${base}.${n}`);
  }
  return stem;
}

// --- measurement ----------------------------------------------------------

const bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value ?? null));


interface Instructions {
  text: string;
  bytes: number;
  inlineToolBytes: number;
  where: string;
}

/** Instruction text for both wire shapes (openai-completions, anthropic). */
function instructions(payload: any): Instructions {
  const out: Instructions = {
    text: "",
    bytes: 0,
    inlineToolBytes: 0,
    where: "none",
  };
  if (Array.isArray(payload?.system)) {
    out.where = "payload.system";
    for (const block of payload.system) {
      out.text += `${block?.text ?? ""}\n`;
      out.bytes += bytes(block);
    }
    return out;
  }
  if (typeof payload?.system === "string") {
    out.where = "payload.system";
    out.text = payload.system;
    out.bytes = bytes(payload.system);
    return out;
  }
  for (const message of payload?.messages ?? []) {
    if (!["system", "developer", "instructions"].includes(message?.role)) {
      continue;
    }
    if (Array.isArray(message.tools)) {
      out.inlineToolBytes += bytes(message.tools);
      continue;
    }
    out.where = `messages[] role=${message.role}`;
    const content = Array.isArray(message.content)
      ? message.content.map((part: any) => part?.text ?? "").join("\n")
      : String(message.content ?? "");
    out.text += `${content}\n`;
    out.bytes += bytes(message);
  }
  return out;
}

/** Split Pi's prompt text into its <name> wrapped sections. */
function sections(text: string): Array<{ name: string; bytes: number }> {
  const lines = text.split("\n");
  const out: Array<{ name: string; bytes: number }> = [];
  let head = 0;
  let open: { name: string; start: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const opened = /^<([a-z][a-z0-9_-]*)>$/.exec(line);
    const closed = /^<\/([a-z][a-z0-9_-]*)>$/.exec(line);
    if (!open && opened?.[1]) {
      open = { name: opened[1], start: i };
    } else if (open && closed?.[1] === open.name) {
      out.push({
        name: open.name,
        bytes: Buffer.byteLength(lines.slice(open.start, i + 1).join("\n")),
      });
      open = null;
      head = i + 1;
    }
  }
  const rest = lines.slice(head).join("\n");
  if (Buffer.byteLength(rest.trim()) > 0) {
    out.unshift({ name: "(preamble)", bytes: Buffer.byteLength(rest.trim()) });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

function mcpServer(name: string): string | null {
  const parts = name.split("__");
  return parts[0] === "mcp" && parts.length >= 2 ? `mcp:${parts[1]}` : null;
}

function toolName(tool: any): string {
  return tool?.function?.name ?? tool?.name ?? "?";
}

function byRole(messages: any): Map<string, number> {
  const map = new Map<string, number>();
  for (const message of messages ?? []) {
    if (["system", "developer", "instructions"].includes(message?.role)) {
      continue;
    }
    const key = message?.role ?? "?";
    map.set(key, (map.get(key) ?? 0) + bytes(message));
  }
  return map;
}

// --- structure dump -------------------------------------------------------

interface Structure {
  cwd: string;
  model?: string;
  systemPromptBytes: number;
  selectedTools?: unknown;
  hiddenTools?: unknown;
  promptSnippets: string[];
  sections: Array<{ name: string; bytes: number }>;
  activeTools: string[];
  toolDeclarations: Array<{
    name: string;
    source: string;
    path?: string;
    descriptionBytes: number;
    schemaBytes: number;
  }>;
  declarationBytesBySource: Array<{ source: string; bytes: number }>;
}

function declarationBytes(tool: ToolInfo): number {
  return bytes({
    name: tool.name,
    description: tool.description ?? "",
    parameters: (tool as { parameters?: unknown }).parameters ?? {},
  });
}

/** The subset of BuildSystemPromptOptions the dump uses. */
interface PromptOptions {
  sections?: Record<string, unknown>;
  selectedTools?: unknown;
  hiddenTools?: unknown;
  toolSnippets?: Record<string, unknown>;
}

function buildStructure(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options?: PromptOptions,
): Structure {
  const sectionMap = options?.sections ?? {};
  const active = pi.getActiveTools();
  const activeSet = new Set(active);
  const declared = pi.getAllTools().filter((tool) => activeSet.has(tool.name));
  const bySource = new Map<string, number>();
  for (const tool of declared) {
    const key = tool.sourceInfo?.source ?? "unknown";
    bySource.set(key, (bySource.get(key) ?? 0) + declarationBytes(tool));
  }
  return {
    cwd: ctx.cwd,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    systemPromptBytes: Buffer.byteLength(ctx.getSystemPrompt()),
    selectedTools: options?.selectedTools,
    hiddenTools: options?.hiddenTools,
    promptSnippets: Object.keys(options?.toolSnippets ?? {}),
    sections: Object.entries(sectionMap).map(([name, body]) => ({
      name,
      bytes: Buffer.byteLength(String(body ?? "")),
    })),
    activeTools: active,
    toolDeclarations: declared.map((tool) => ({
      name: tool.name,
      source: tool.sourceInfo?.source ?? "unknown",
      path: tool.sourceInfo?.path,
      descriptionBytes: Buffer.byteLength(tool.description ?? ""),
      schemaBytes: bytes((tool as { parameters?: unknown }).parameters ?? {}),
    })),
    declarationBytesBySource: [...bySource.entries()]
      .map(([source, size]) => ({ source, bytes: size }))
      .sort((a, b) => b.bytes - a.bytes),
  };
}

// --- report ---------------------------------------------------------------

interface Block {
  title: string;
  lines: string[];
}

type BlockKey = "totals" | "sections" | "sources" | "tools" | "roles";

/**
 * Column assignment. Rearranging the report means editing these two lists;
 * nothing else has to change.
 */
const LEFT: BlockKey[] = ["totals", "sections"];
const RIGHT: BlockKey[] = ["sources", "tools", "roles"];

/** Field widths: two columns plus a two-space gutter fit an 80-col term. */
const LABEL_W = 22;
const NUM_W = 7;

function row(label: string, n: number, of: number): string {
  const share = of > 0 ? ` ${((n / of) * 100).toFixed(0)}%` : "";
  const name =
    label.length > LABEL_W ? `${label.slice(0, LABEL_W - 1)}…` : label;
  return `${name.padEnd(LABEL_W)}${String(n).padStart(NUM_W)} B${share}`;
}

function buildBlocks(payload: any, structure: Structure): Map<BlockKey, Block> {
  const total = bytes(payload);
  const instr = instructions(payload);
  const tools = payload.tools ?? [];
  const toolBytes = bytes(tools);
  const perTool = tools
    .map((tool: any) => ({ name: toolName(tool), bytes: bytes(tool) }))
    .sort((a: any, b: any) => b.bytes - a.bytes);
  const roles = byRole(payload.messages);
  const transcriptBytes = [...roles.values()].reduce((a, b) => a + b, 0);

  const servers = new Map<string, number>();
  for (const entry of perTool) {
    const key = mcpServer(entry.name) ?? "core/extension";
    servers.set(key, (servers.get(key) ?? 0) + entry.bytes);
  }

  const blocks = new Map<BlockKey, Block>();

  blocks.set("totals", {
    title: `request  model=${payload.model ?? "?"}`,
    lines: [
      row("body total", total, total),
      row("system prompt", instr.bytes, total),
      `  at ${instr.where}`,
      row(`tools (${tools.length})`, toolBytes, total),
      ...(instr.inlineToolBytes
        ? [row("tools in system msgs", instr.inlineToolBytes, total)]
        : []),
      row("transcript", transcriptBytes, total),
      `~tokens ${Math.round(total / 4)} (bytes/4)`,
    ],
  });

  blocks.set("sections", {
    title: "system prompt sections",
    lines: sections(instr.text)
      .slice(0, TOP)
      .map((s) => row(`<${s.name}>`, s.bytes, instr.bytes)),
  });

  blocks.set("sources", {
    title: "tool declarations by source",
    lines: [...servers]
      .sort((a, b) => b[1] - a[1])
      .map(([name, n]) => row(name, n, toolBytes)),
  });

  blocks.set("tools", {
    title:
      `largest declarations (${Math.min(TOP, perTool.length)}` +
        `/${perTool.length})`,
    lines: perTool
      .slice(0, TOP)
      .map((entry: any) => row(entry.name, entry.bytes, toolBytes)),
  });

  blocks.set("roles", {
    title: "transcript by role",
    lines: [...roles]
      .sort((a, b) => b[1] - a[1])
      .map(([role, n]) => row(role, n, transcriptBytes)),
  });

  return blocks;
}

function flatten(blocks: Map<BlockKey, Block>, keys: BlockKey[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const block = blocks.get(key);
    if (!block) continue;
    out.push(block.title);
    out.push(...block.lines);
    out.push("");
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

/** Zip two columns, padding the left to its own widest row. */
function zipColumns(left: string[], right: string[]): string[] {
  const width = left.reduce((m, line) => Math.max(m, line.length), 0);
  const rows = Math.max(left.length, right.length);
  const out: string[] = [];
  for (let i = 0; i < rows; i += 1) {
    out.push(`${(left[i] ?? "").padEnd(width)}  ${right[i] ?? ""}`.trimEnd());
  }
  return out;
}

function renderReport(
  payload: any,
  structure: Structure,
  paths: string[],
): string[] {
  const blocks = buildBlocks(payload, structure);
  const lines = zipColumns(flatten(blocks, LEFT), flatten(blocks, RIGHT));
  lines.push("");
  for (const path of paths) lines.push(path);
  return lines;
}

// --- extension ------------------------------------------------------------

export default function promptCapture(pi: ExtensionAPI) {
  let armed = false;
  let dir = "";
  let turn = 0;
  /**
   * Built when the command runs, because getSystemPromptOptions() exists
   * only on the command context, not on the request-time context.
   */
  let pendingStructure: Structure | undefined;

  const clear = (ctx: ExtensionContext) => {
    if (ctx.hasUI) ctx.ui.setWidget(WIDGET, undefined);
  };

  pi.on("session_start", (_event, ctx) => clear(ctx));
  pi.on("before_agent_start", (_event, ctx) => clear(ctx));
  pi.on("turn_start", (event) => {
    turn = event.turnIndex;
  });

  pi.on("before_provider_request", async (event, ctx) => {
    if (!armed) return;
    armed = false;
    const target = dir;
    try {
      mkdirSync(target, { recursive: true });
      const stem = uniqueStem(target, `${PREFIX}-turn${turn}`);
      const structure = pendingStructure ?? buildStructure(pi, ctx);

      writeFileSync(
        `${stem}.json`,
        `${JSON.stringify(event.payload, null, 2)}\n`,
        "utf8",
      );
      writeFileSync(
        `${stem}.structure.json`,
        `${JSON.stringify(structure, null, 2)}\n`,
        "utf8",
      );

      const written = [`${stem}.json`, `${stem}.structure.json`];
      const stringify = await loadYaml();
      if (stringify) {
        writeFileSync(
          `${stem}.yaml`,
          stringify(event.payload, YAML_OPTIONS),
          "utf8",
        );
        written.push(`${stem}.yaml`);
      }

      const report = renderReport(event.payload, structure, written);
      if (ctx.hasUI) {
        ctx.ui.setWidget(WIDGET, report, { placement: "aboveEditor" });
      }
      ctx.ui.notify(
        stringify
          ? `prompt-capture: ${written.length} files -> ${stem}`
          : `prompt-capture: ${written.length} files -> ${stem} ` +
            "(yaml skipped: module not found)",
        stringify ? "info" : "warning",
      );
    } catch (err) {
      ctx.ui.notify(
        `prompt-capture failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        "error",
      );
    }
  });

  pi.registerCommand("prompt-capture", {
    description: "Capture the next provider request and show its size report",
    handler: async (args, ctx) => {
      dir = targetDir(args, ctx.cwd);
      pendingStructure = buildStructure(
        pi,
        ctx,
        ctx.getSystemPromptOptions() as PromptOptions,
      );
      armed = true;
      ctx.ui.notify(
        `prompt-capture armed: the next request goes to ${dir}`,
        "info",
      );
    },
  });
}
