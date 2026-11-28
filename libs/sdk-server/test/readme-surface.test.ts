import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { RealtimeAvatar } from "../../http-client/src/client.ts";
import { RealtimeAvatar as PublicRealtimeAvatar, RealtimeAvatarError as PublicRealtimeAvatarError } from "realtime-avatar";
import * as publicRoot from "realtime-avatar";
import * as publicServer from "realtime-avatar/server";

test("both published server entries expose the same canonical boundary validators", () => {
  for (const entry of [publicRoot, publicServer]) {
    assert.equal(typeof entry.RealtimeAvatar.prototype.createAnimaAvatar, "function");
    assert.equal(typeof entry.RealtimeAvatar.prototype.createSpeech, "function");
    assert.equal(typeof entry.RealtimeAvatar.prototype.createSpeechStream, "function");
    assert.equal(entry.createSpeechStreamRequestSchema.safeParse({ text: "Hello", format: "mp3" }).success, false);
    assert.deepEqual(entry.createSpeechStreamRequestSchema.parse({ text: " Hello " }), { text: "Hello" });
    assert.equal(entry.speechAlignedTextSchema.safeParse({ text: "Hello", start: 2, end: 1 }).success, false);
    assert.equal(entry.speechStreamEventSchema.safeParse({ type: "audio" }).success, false);
    assert.equal(entry.createSpeechRequestSchema.safeParse({ text: "Hello", extra: true }).success, false);
    assert.deepEqual(entry.createSpeechRequestSchema.parse({ text: " Hello " }), { text: "Hello", format: "mp3" });
    assert.equal(entry.liveKitSessionGrantSchema.safeParse({ session_id: 123 }).success, false);
    assert.equal(entry.capacityBusyResponseSchema.safeParse({ queue_size: -1 }).success, false);
    assert.equal(entry.proxyConnectRequestSchema.safeParse({ avatarId: 123 }).success, false);
    assert.equal(entry.proxyEndRequestSchema.safeParse({}).success, false);
    assert.equal(entry.liveKitSessionGrantSchema, publicRoot.liveKitSessionGrantSchema);
    assert.equal(entry.proxyConnectRequestSchema, publicRoot.proxyConnectRequestSchema);
    assert.equal(entry.proxyEndRequestSchema, publicRoot.proxyEndRequestSchema);
    assert.equal(entry.capacityBusyResponseSchema, publicRoot.capacityBusyResponseSchema);
  }
});

test("malformed session pages use the public server error hierarchy without response contents", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    data: [{ sessionId: "private-session", activeSeconds: "secret-response-value" }],
    nextCursor: null,
    from: "2026-10-20T00:00:00Z",
    to: "2026-10-20T06:00:00Z",
  }), { headers: { "content-type": "application/json" } });
  const client = new PublicRealtimeAvatar({ apiKey: "secret-api-token", fetch: fetchImpl });
  for (const read of [() => client.listSessions(), () => client.iterateSessions().next()]) {
    await assert.rejects(read(), (error: unknown) => {
      assert.ok(error instanceof PublicRealtimeAvatarError);
      assert.equal(error.name, "RealtimeAvatarError");
      assert.match(error.message, /usage sessions.*contract/i);
      assert.doesNotMatch(`${error}\n${error.stack}\n${JSON.stringify(error)}`,
        /private-session|secret-response-value|secret-api-token/);
      assert.equal(error.cause, undefined);
      assert.equal(Object.hasOwn(error, "value"), false);
      assert.equal(Object.hasOwn(error, "issues"), false);
      return true;
    });
  }
});

/**
 * Two READMEs carry an `## API` block — the repo root's, and this package's, which is the one
 * npm renders on the package page. They must teach the same surface, and twice in one day they
 * did not: #38 (setLoop) and #40 (waitForLoop/waitForClips) each added a client method and
 * updated only the root block, so the package page went stale the moment the feature merged.
 *
 * This replays the check mechanically, against the class itself rather than either README:
 * every public prototype method must appear as `rta.<name>(` in BOTH blocks, and every
 * `rta.<name>(` in a block must exist on the class — so a stale entry fails the same way a
 * missing one does.
 */

// The one deliberate omission: createAvatar is the low-level lane that createAvatarFromImage /
// createAvatarFromVideo call; the blocks document those two instead.
const UNDOCUMENTED = new Set(["createAvatar"]);

const READMES = [
  ["README.md (repo root)", new URL("../../../README.md", import.meta.url)],
  ["libs/sdk-server/README.md", new URL("../README.md", import.meta.url)],
] as const;

const classMethods = Object.getOwnPropertyNames(RealtimeAvatar.prototype).filter(
  (n) => n !== "constructor",
);

function apiBlockMethods(label: string, path: URL): Set<string> {
  const md = readFileSync(path, "utf8");
  const api = md.split(/^## API$/m)[1]?.split(/^## /m)[0];
  assert.ok(api, `${label}: no "## API" section found`);
  const names = new Set<string>();
  for (const m of api.matchAll(/^rta\.(\w+)\(/gm)) names.add(m[1]!);
  assert.ok(names.size > 0, `${label}: the API section lists no rta.* methods`);
  return names;
}

for (const [label, path] of READMES) {
  test(`${label} API block matches the RealtimeAvatar surface`, () => {
    const documented = apiBlockMethods(label, path);
    const missing = classMethods.filter((n) => !UNDOCUMENTED.has(n) && !documented.has(n));
    assert.deepEqual(
      missing,
      [],
      `${label}: class methods absent from the API block (add them, or add to UNDOCUMENTED with a reason): ${missing.join(", ")}`,
    );
    const stale = [...documented].filter((n) => !classMethods.includes(n));
    assert.deepEqual(
      stale,
      [],
      `${label}: API block names methods the class does not have: ${stale.join(", ")}`,
    );
  });
}

/**
 * Both READMEs open with `npm install --save-exact realtime-avatar@<version>`, and nothing moved
 * that pin: it read 0.17.0 on the npm page and the repo front page while 0.40.0 was current, so the
 * first command a reader copied installed a release 23 minors old. set-version.mjs now rewrites it;
 * this holds every pin in both to the version this package publishes.
 */
for (const [label, path] of READMES) {
  test(`${label} installs the version this package publishes`, () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const pins = [...readFileSync(path, "utf8").matchAll(/\brealtime-avatar@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g)]
      .map((m) => m[1]);
    assert.ok(pins.length > 0, `${label}: no realtime-avatar@<version> install line`);
    assert.deepEqual(pins.filter((pin) => pin !== version), [],
      `${label}: install pins disagree with package.json ${version} (run scripts/set-version.mjs)`);
  });
}

/**
 * The LiveKit packages are OPTIONAL peers, so npm installs none of them, and the quickstart's first
 * command installed the SDK alone while its next block imported realtime-avatar/react, which loads
 * both LiveKit packages at module scope. Each platform's install line must carry every optional
 * peer its entry imports (read off the built entry, not a list someone keeps), pinned to the
 * tuple this repo builds and tests with (devDependencies).
 */
const manifestJson: {
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
} = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const optionalPeers = new Set(Object.entries(manifestJson.peerDependenciesMeta ?? {})
  .filter(([, meta]) => meta.optional)
  .map(([name]) => name));

// `import x from "p"`, `import "p"` and `export { x } from "p"`: a peer that is only re-exported
// is still loaded at module scope.
const MODULE_SPECIFIER = /^(?:import|export)\s(?:[^'"]*?\bfrom\s*)?['"]([^'"]+)['"]/gm;

/** Package names an entry loads, following its relative imports into shared chunks. */
function optionalPeersImportedBy(entry: string, appOwned: readonly string[]): string[] {
  const packages = new Set<string>();
  const visited = new Set<string>();
  const visit = (file: URL): void => {
    if (visited.has(file.href)) return;
    visited.add(file.href);
    for (const [, spec = ""] of readFileSync(file, "utf8").matchAll(MODULE_SPECIFIER)) {
      if (spec.startsWith(".")) visit(new URL(spec, file));
      else packages.add(spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/"));
    }
  };
  visit(new URL(`../dist/${entry}`, import.meta.url));
  return [...packages].filter((name) => optionalPeers.has(name) && !appOwned.includes(name)).sort();
}

test("the root quickstart installs the optional peers each client entry imports", () => {
  const md = readFileSync(READMES[0][1], "utf8");
  const quickstart = md.split(/^## Quickstart$/m)[1]?.split(/^## /m)[0] ?? "";
  const lines = quickstart.split("\n").filter((line) => /^npm install .*\brealtime-avatar@/.test(line));
  for (const [entry, appOwned, pick] of [
    ["react.js", ["react", "react-dom"], (line: string) => !line.includes("@livekit/react-native")],
    ["react-native.js", ["react", "react-native"], (line: string) => line.includes("@livekit/react-native@")],
  ] as const) {
    const line = lines.find(pick);
    assert.ok(line, `quickstart: no install line for ${entry}`);
    for (const peer of optionalPeersImportedBy(entry, appOwned)) {
      assert.match(line, new RegExp(` ${peer.replace("/", "\\/")}@`), `quickstart ${entry} line misses ${peer}`);
    }
  }
});

for (const [label, path] of READMES) {
  test(`${label} pins peers to the tuple this repo tests with`, () => {
    for (const [, name = "", version] of readFileSync(path, "utf8").matchAll(/(?<![\w/-])((?:@[\w-]+\/)?[\w-]+)@(\d+\.\d+\.\d+)/g)) {
      if (!Object.hasOwn(manifestJson.peerDependencies, name)) continue;
      assert.equal(version, manifestJson.devDependencies[name],
        `${label}: ${name}@${version} is not the tested ${manifestJson.devDependencies[name]}`);
    }
  });
}

/**
 * The voice webhook's reply contract is the worker's, and every page that teaches it must say the
 * same thing. The first draft told receivers a failure "skips that one sentence" and that only a
 * 401/403 is fatal; the worker drops the rest of the reply and ends the call after repeated
 * failures of any kind, and a receiver built on the draft would budget for neither.
 */
const VOICE_WEBHOOK_PAGES = [
  ["README.md (repo root)", new URL("../../../README.md", import.meta.url)],
  ["libs/sdk-server/README.md", new URL("../README.md", import.meta.url)],
  ["AGENTS.md", new URL("../../../AGENTS.md", import.meta.url)],
  ["CHANGELOG.md", new URL("../../../CHANGELOG.md", import.meta.url)],
] as const;

function voiceWebhookText(label: string, path: URL): string {
  const md = readFileSync(path, "utf8");
  const start = md.search(/^#{2,3} .*(Custom voice \(webhook\)|0\.28\.0)/m);
  assert.ok(start >= 0, `${label}: no voice webhook section found`);
  const rest = md.slice(start);
  const body = rest.indexOf("\n");
  const end = rest.slice(body).search(/^#{2,3} (?!Added|Changed)/m);
  return (end < 0 ? rest : rest.slice(0, body + end)).replace(/\s+/g, " ");
}

for (const [label, path] of VOICE_WEBHOOK_PAGES) {
  test(`${label} states the worker's voice webhook reply contract`, () => {
    const text = voiceWebhookText(label, path);
    assert.match(text, /rest of that reply/, `${label}: a failure drops the rest of that reply`);
    assert.match(text, /next reply tries again/, `${label}: the next reply tries again`);
    assert.match(text, /408`?, `?429`? or 5xx is retried once, only before any audio has arrived, as a new POST with a new `?request_id/,
      `${label}: the retry set and what a retry is`);
    assert.match(text, /every later gap between chunks/, `${label}: timeoutMs bounds every gap, not only the first byte`);
    assert.match(text, /`?204`?/, `${label}: an empty 2xx, a 204 included, is voice_webhook_empty_audio`);
    assert.match(text, /last failure's code/, `${label}: repeated failures end the call with the last failure's code`);
    assert.doesNotMatch(text, /skips (that|this) (one )?sentence|l16/i, `${label}: still teaches the draft contract`);
  });
}

test("the quickstarts never promise a skipped sentence or a big-endian PCM type", () => {
  for (const rel of [
    "../../../apps/quickstart/nextjs-app-router/README.md",
    "../../../apps/quickstart/nextjs-app-router/app/api/voice/route.ts",
    "../../../apps/quickstart/python-fastapi/README.md",
    "../../../apps/quickstart/python-fastapi/main.py",
  ]) {
    const text = readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\s+/g, " ");
    assert.doesNotMatch(text, /skips (that|this) (one )?sentence|l16/i, rel);
    assert.match(text, /rest of (that|this) reply/, `${rel}: a failed 502 drops the rest of the reply`);
  }
});

test("the VoiceError and onVoiceError docs say what fatal and a failure really mean", () => {
  for (const [rel, anchor] of [
    ["../../client/src/react/use-realtime-session.ts", "export type VoiceError = {"],
    ["../../client/src/react/avatar-call.ts", "onVoiceError?: (error: VoiceError) => void;"],
  ] as const) {
    const source = readFileSync(new URL(rel, import.meta.url), "utf8");
    const at = source.indexOf(anchor);
    assert.ok(at > 0, `${rel}: ${anchor} not found`);
    const doc = source.slice(source.lastIndexOf("/**", at), at).replace(/\s*\*\s*/g, " ");
    assert.match(doc, /rest of that reply/, `${rel}: a failure drops the rest of that reply`);
    assert.match(doc, /repeated failures/, `${rel}: fatal is not only a 401/403 or a refused URL`);
    assert.match(doc, /last failure's code/, `${rel}: a fatal close carries the last failure's code`);
  }
});
