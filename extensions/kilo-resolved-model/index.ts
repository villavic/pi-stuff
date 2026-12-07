/**
 * kilo-resolved-model — show which model the `kilo-auto/free` router is using.
 *
 * Captures the turn context on `turn_start` and `model_select`, and listens to
 * `provider_stream_event` / `after_provider_response` to read the resolved
 * model id from the Kilo Gateway response. The resolved model id is shown in
 * the footer status bar via `ctx.ui.setStatus`.
 *
 * When the selected model is `kilo-auto/*` the badge shows "resolving…" until
 * the router's response reveals the physical model, then updates to just the
 * resolved model name (e.g. "claude-sonnet-4-20250514"). When the selected
 * model is not `kilo-auto/*` the status is cleared. Nothing is written; only
 * provider responses from the Kilo Gateway are observed.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "kilo-resolved-model";
const KILO_PREFIX = "kilo-auto/";

/** Set to true to enable verbose debug logging to a file. */
const DEBUG = false;

const LOG_FILE = "/tmp/kilo-resolved-model/debug.log";

const { appendFileSync, mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
mkdirSync(dirname(LOG_FILE), { recursive: true });

function dlog(...args: unknown[]) {
  if (!DEBUG) return;
  const line = `[kilo-resolved-model] ${args
    .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
    .join(" ")}\n`;
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    // fall through silently
  }
}

let lastCtx: ExtensionContext | null = null;
let lastResolved = "";
function setStatus(ctx: ExtensionContext | null, text: string | undefined) {
  dlog("setStatus called:", { hasCtx: !!ctx, hasUi: !!(ctx?.ui), mode: ctx?.mode, text });
  if (!ctx || !ctx.ui || ctx.mode !== "tui") {
    dlog("setStatus: ABORT - guard failed");
    return;
  }
  try {
    ctx.ui.setStatus(STATUS_KEY, text);
    dlog("setStatus: SUCCESS");
  } catch (e) {
    dlog("setStatus: ERROR -", e);
  }
}

function isKiloModel(modelId: string): boolean {
  const result = modelId.startsWith(KILO_PREFIX);
  dlog("isKiloModel:", modelId, "->", result);
  return result;
}

/**
 * Best-effort extraction of the resolved physical model from a parsed provider
 * stream event. Kilo Gateway is OpenAI-compatible; the resolved model lives in
 * the top-level `model` field of the response object. Generation IDs (`id`:
 * `gen-...`, `chatcmpl-...`) are deliberately ignored — they are not model names.
 */
function tryExtractResolvedModel(
  data: unknown,
  requestedModel: string,
): string | null {
  dlog("tryExtractResolvedModel called, requestedModel:", requestedModel, "data:", JSON.stringify(data).slice(0, 500));
  if (!data || typeof data !== "object") {
    dlog("tryExtractResolvedModel: data is not an object");
    return null;
  }
  const obj = data as Record<string, unknown>;
  const model = obj.model;
  dlog("tryExtractResolvedModel: obj.model =", model);
  if (
    typeof model === "string" &&
    model.length > 0 &&
    model !== requestedModel &&
    !model.startsWith(KILO_PREFIX)
  ) {
    dlog("tryExtractResolvedModel: MATCH ->", model);
    return model;
  }
  dlog("tryExtractResolvedModel: no match");
  return null;
}

/**
 * Best-effort extraction of the resolved model from response headers. Some
 * gateways set `x-kilo-model`, `x-router-model`, or similar.
 */
function tryExtractFromHeaders(headers: Record<string, string>): string | null {
  dlog("tryExtractFromHeaders called, headers:", JSON.stringify(headers).slice(0, 500));
  for (const [key, value] of Object.entries(headers)) {
    const lk = key.toLowerCase();
    if (
      (lk.includes("kilo") || lk.includes("router") || lk.endsWith("-model")) &&
      typeof value === "string" &&
      value.length > 0 &&
      !value.startsWith(KILO_PREFIX)
    ) {
      dlog("tryExtractFromHeaders: MATCH header", key, "->", value);
      return value;
    }
  }
  dlog("tryExtractFromHeaders: no matching header");
  return null;
}

export default function kiloResolvedModel(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    dlog("session_start event received, ctx:", {
      hasCtx: !!ctx,
      hasUi: !!(ctx?.ui),
      mode: ctx?.mode,
      modelId: ctx?.model?.id,
    });
    lastCtx = ctx;
    const modelId = String(ctx.model?.id ?? "");
    dlog("session_start: modelId =", modelId);
    if (isKiloModel(modelId)) {
      setStatus(ctx, `${modelId} → resolving…`);
    }
  });

  pi.on("model_select", (event, ctx) => {
    dlog("model_select event received, ctx:", {
      hasCtx: !!ctx,
      hasUi: !!(ctx?.ui),
      mode: ctx?.mode,
      eventModel: event?.model?.id,
      uiKeys: ctx?.ui ? Object.keys(ctx.ui) : "no ui",
    });
    const modelId = String(event?.model?.id ?? "");
    dlog("model_select: modelId =", modelId);

    // Only update lastCtx if the new context has a valid TUI UI.
    // The session_start context is reliable; model_select might fire with
    // a context that lacks the footer UI (e.g. during model switching).
    if (ctx?.ui && ctx.mode === "tui") {
      dlog("model_select: updating lastCtx with new context");
      lastCtx = ctx;
    } else {
      dlog("model_select: keeping existing lastCtx (new ctx invalid for status)");
    }

    if (!isKiloModel(modelId)) {
      lastResolved = "";
      setStatus(lastCtx, undefined);
      return;
    }
    lastResolved = "";
    setStatus(lastCtx, `${modelId} → resolving…`);
  });

  pi.on("provider_stream_event", (event) => {
    dlog("provider_stream_event received");
    const requested = String(event.model);
    if (!isKiloModel(requested)) {
      dlog("provider_stream_event: requested model is not kilo, skipping");
      return;
    }
    const resolved = tryExtractResolvedModel(event.data, requested);
    if (resolved && resolved !== lastResolved) {
      lastResolved = resolved;
      dlog("provider_stream_event: calling setStatus with lastCtx:", {
        hasLastCtx: !!lastCtx,
        hasUi: !!(lastCtx?.ui),
        mode: lastCtx?.mode,
      });
      setStatus(lastCtx, resolved);
    }
  });

  pi.on("after_provider_response", (event) => {
    dlog("after_provider_response received");
    if (!lastCtx) {
      dlog("after_provider_response: no lastCtx, skipping");
      return;
    }
    const headers = event.headers ?? {};
    const resolved = tryExtractFromHeaders(headers);
    if (resolved && resolved !== lastResolved) {
      lastResolved = resolved;
      dlog("after_provider_response: calling setStatus with lastCtx:", {
        hasLastCtx: !!lastCtx,
        hasUi: !!(lastCtx?.ui),
        mode: lastCtx?.mode,
      });
      setStatus(lastCtx, resolved);
    }
  });
}
