#!/usr/bin/env node
/**
 * check-grammars — report drift in the vendored WASM grammars.
 *
 * The grammars under extensions/no-inline-edit/grammars/ are not
 * dependencies of anything, so nothing marks them stale: a grammar that
 * gains a fix upstream stays unfixed here forever, and a grammar whose
 * licence changes upstream can end up redistributed under terms that no
 * longer apply. scripts/grammar-lock.json records where each artifact came
 * from. This script answers the two questions that file cannot answer by
 * itself:
 *
 *   1. Is the shipped file still the file the lock says it is?
 *   2. Has upstream moved, and did its licence move with it?
 *
 * Exit codes:
 *   0  nothing found, or version drift alone without --strict
 *   1  integrity failure, licence switch, unverifiable upstream, or
 *      version drift with --strict
 *
 * Usage:
 *   node scripts/check-grammars.mjs [--strict] [--offline] [--json]
 *                                   [--lock <path>]
 *
 * --strict   version drift fails instead of warning; run it before tagging.
 * --offline  skip the network, check file integrity only.
 * --json     print one JSON object instead of the report.
 * --lock     read a different lock file (for testing the failure paths).
 *
 * A licence text ships beside a wasm only while that licence carries a
 * notice obligation; the lock's `noticeRequired` says which ones do, so a
 * switch to a licence without one drops the text file rather than
 * duplicating it forever.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const ROOT = new URL("..", import.meta.url).pathname;

function flagValue(argv, flag, fallback) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const args = process.argv.slice(2);
const STRICT = args.includes("--strict");
const OFFLINE = args.includes("--offline");
const AS_JSON = args.includes("--json");
const IN_CI = process.env.GITHUB_ACTIONS === "true";
const LOCK_PATH = flagValue(
  args,
  "--lock",
  join(ROOT, "scripts/grammar-lock.json"),
);

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const short = (hash) => hash.slice(0, 12);

/** npm's package document: dist-tags plus every published version. */
async function npmDoc(pkg) {
  const res = await fetch(`https://registry.npmjs.org/${pkg}`, {
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${pkg}`);
  return res.json();
}

/** Minimal tar reader: { name, bytes } for regular-file entries. */
function tarEntries(bytes) {
  const out = [];
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(
      header
        .subarray(124, 136)
        .toString("utf8")
        .replace(/\0.*$/, "")
        .trim() || "0",
      8,
    );
    const type = String.fromCharCode(header[156] ?? 48);
    offset += 512;
    if (type === "0" || type === "\u0000") {
      out.push({ name, bytes: bytes.subarray(offset, offset + size) });
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return out;
}

/** Hash the wasm and the licence text inside an npm tarball. */
async function tarballHashes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for the tarball`);
  const entries = tarEntries(
    gunzipSync(new Uint8Array(await res.arrayBuffer())),
  );
  const wasm = entries.find((e) => e.name.endsWith(".wasm"));
  const license = entries.find((e) => /\/LICENSE(\.|$)/i.test(e.name));
  return {
    wasmSha: wasm ? sha256(wasm.bytes) : null,
    wasmBytes: wasm ? wasm.bytes.length : null,
    licenseSha: license ? sha256(license.bytes) : null,
  };
}

/** Check one lock entry. Returns drift state and graded problems. */
async function check(entry) {
  const problems = [];
  const error = (text) => problems.push({ sev: "error", text });
  const warn = (text) => problems.push({ sev: "warn", text });
  let wasmState = "ok";
  let licenseState = "ok";
  let latest = null;

  const wasmPath = join(ROOT, entry.wasm);
  if (!existsSync(wasmPath)) {
    wasmState = "missing";
    error(`${entry.wasm} is missing`);
  } else {
    const bytes = readFileSync(wasmPath);
    if (sha256(bytes) !== entry.wasmSha256) {
      wasmState = "moved";
      error(
        `${entry.wasm} hashes ${short(sha256(bytes))} but the lock says ` +
          `${short(entry.wasmSha256)}: the file changed without the lock`,
      );
    } else if (bytes.length !== entry.wasmBytes) {
      wasmState = "size";
      error(
        `${entry.wasm} is ${bytes.length} bytes but the lock says ` +
          `${entry.wasmBytes}`,
      );
    }
  }

  const licensePath = join(ROOT, entry.licenseFile);
  if (entry.noticeRequired) {
    if (!existsSync(licensePath)) {
      licenseState = "notice-missing";
      error(
        `${entry.package} is ${entry.licenseSpdx}, which obliges shipping ` +
          `its notice, and ${entry.licenseFile} is absent`,
      );
    } else if (sha256(readFileSync(licensePath)) !== entry.licenseFileSha256) {
      licenseState = "notice-moved";
      error(
        `${entry.licenseFile} hashes ` +
          `${short(sha256(readFileSync(licensePath)))} but the lock says ` +
          `${short(entry.licenseFileSha256)}`,
      );
    }
  } else if (existsSync(licensePath)) {
    error(
      `${entry.licenseFile} ships although the lock says ${entry.package} ` +
        `carries no notice obligation`,
    );
  }

  if (!OFFLINE) {
    try {
      const doc = await npmDoc(entry.package);
      latest = doc["dist-tags"].latest;
      const version = doc.versions[latest];
      if (!version) throw new Error(`${latest} is absent from the versions`);

      const upstreamSpdx =
        typeof version.license === "string"
          ? version.license
          : version.license?.type ?? null;
      if (upstreamSpdx && upstreamSpdx !== entry.licenseSpdx) {
        licenseState = "switched";
        error(
          `LICENCE SWITCH: ${entry.package}@${latest} declares ` +
            `${upstreamSpdx}, vendored under ${entry.licenseSpdx}. Read the ` +
            `terms at ${entry.repository} before refreshing, and decide ` +
            `whether a notice still has to ship.`,
        );
      }

      if (latest !== entry.packageVersion) {
        // The version moved; only the bytes say whether the grammar did.
        const hashes = await tarballHashes(version.dist.tarball);
        const driftText =
          `behind upstream: vendored ${entry.package}@` +
          `${entry.packageVersion}, latest is ${latest}`;
        if (STRICT) error(driftText);
        else warn(driftText);
        if (hashes.wasmSha && hashes.wasmSha !== entry.wasmSha256) {
          warn(
            `${latest} ships a different wasm (${short(hashes.wasmSha)}, ` +
              `${hashes.wasmBytes} bytes) than the vendored one ` +
              `(${short(entry.wasmSha256)}, ${entry.wasmBytes} bytes): the ` +
              `fixes upstream made are not in this file`,
          );
        }
        const lic = hashes.licenseSha;
        if (lic && lic !== entry.licenseFileSha256) {
          licenseState = "notice-differs";
          error(
            `the licence text at ${latest} (${short(lic)}) ` +
              `differs from the vendored notice ` +
              `(${short(entry.licenseFileSha256)})`,
          );
        }
      }
    } catch (err) {
      error(`upstream could not be checked: ${err.message}`);
    }
  }

  return {
    lang: entry.lang,
    package: entry.package,
    pinned: entry.packageVersion,
    latest,
    wasmState,
    licenseState,
    drift: latest !== null && latest !== entry.packageVersion,
    problems,
  };
}

const lock = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
const results = [];
for (const entry of lock.grammars) results.push(await check(entry));

const fatal = results.some((r) => r.problems.some((p) => p.sev === "error"));
const behind = results.filter((r) => r.drift).length;

if (AS_JSON) {
  console.log(
    JSON.stringify({
      fatal,
      strict: STRICT,
      offline: OFFLINE,
      behind,
      grammars: results,
    }),
  );
} else {
  for (const r of results) {
    console.log(
      `${r.drift ? "behind" : "ok    "} ${r.lang.padEnd(10)} ` +
        `${r.package.padEnd(36)} ${r.pinned.padEnd(8)} ` +
        `${(r.latest ?? "offline").padEnd(8)} wasm=${r.wasmState} ` +
        `licence=${r.licenseState}`,
    );
    for (const p of r.problems) {
      console.log(`       ${p.sev.padEnd(5)} ${p.text}`);
      if (IN_CI) {
        const tag = p.sev === "error" ? "::error::" : "::warning::";
        console.log(`${tag}${r.lang}: ${p.text}`);
      }
    }
  }
  console.log(
    `${results.length} vendored grammars, ${behind} behind upstream, ` +
      `${fatal ? "FAILED" : "passed"}${STRICT ? " (--strict)" : ""}` +
      (OFFLINE ? " (--offline)" : ""),
  );
  if (behind > 0 && !STRICT) {
    const note =
      "Refresh each behind grammar or record why not before committing or " +
      "tagging: node scripts/check-grammars.mjs --strict";
    console.log(note);
    if (IN_CI) console.log(`::warning::${note}`);
  }
}

process.exit(fatal ? 1 : 0);
