# prompt-capture

Capture what Pi sends to the model, on demand, and read the size report
without leaving the session.

Nothing is captured until you arm it.

```
/prompt-capture              capture the next request into the project root
/prompt-capture ~/captures   capture into an absolute or ~-prefixed path
/prompt-capture lab/out      relative paths resolve against the working dir
```

Arming is one-shot: the next provider request is written, the report is
shown, and capture stops. Run the command again to arm another.

## What lands on disk

Per capture, three files sharing one stem, `pi-prompt-capture-turn<N>`:

| File                  | Contents                                       |
| --------------------- | ---------------------------------------------- |
| `.json`               | the provider request payload, verbatim          |
| `.yaml`               | the same data with literal block scalars        |
| `.structure.json`     | Pi's prompt inputs: sections, tools, bytes     |

`<N>` is the turn index Pi reports on `turn_start`. A session restarts that
counter, so a second capture into a directory that already holds
`…-turn3.json` writes `…-turn3.1.json`, then `…-turn3.2.json`, and so on —
two sessions sharing a directory cannot overwrite each other.

Only a leading `~` expands. `~user` is left alone.

## Install

From npm:

```bash
pi install npm:@villavic/prompt-capture
```

Or copy the directory:

```bash
cp -a extensions/prompt-capture ~/.pi/agent/extensions/
```

Nothing to install either way: the extension has no dependencies of its own,
and every import is host-provided. `package.json` exists for publishing and
for the repo's typecheck, not for runtime.

## The `yaml` dependency

`yaml` ships inside the Pi release, hoisted to
`install/releases/<v>/node_modules`, but it is not reachable from an
extension: the host's jiti alias table covers only the `@earendil-works/*`,
`@mariozechner/*` and `typebox` packages, and the release `node_modules` is
not an ancestor of `~/.pi/agent/extensions/`. A bare `import "yaml"` fails
with `ERR_MODULE_NOT_FOUND`.

So the extension resolves it from the host package directory, where the
hoisted copy is a sibling, and dynamic-imports whatever that returns. If a
future Pi release drops `yaml`, the capture still completes — the JSON and
structure are written, and the notify marks the run a warning rather than a
failure.

`getAgentDir()` is deliberately not the anchor: it follows
`PI_CODING_AGENT_DIR`, so a lab or test run pointed at another agent dir
would silently lose the YAML while the JSON still landed. That is exactly
what the first version did, and `node lab/probes/p99-prompt-capture.mjs`
caught it: the probe points `PI_CODING_AGENT_DIR` somewhere else and still
expects the `.yaml`.

## Verify

```bash
npm run typecheck
node lab/probes/p99-prompt-capture.mjs
```

`lab/probes/p99-prompt-capture.mjs` drives the module through jiti with a
fake `ExtensionAPI` and both contexts: it arms, fires one request, checks
the three files, the overwrite suffix, the one-shot disarm, the widget
placement and its clear on `before_agent_start`, the YAML block scalars, and
the packaging claim that nothing has to be installed at runtime. The CI
`test` job runs every `lab/probes/*.mjs`, so this is checked on every push.
No model, no sandbox, no pi process.
