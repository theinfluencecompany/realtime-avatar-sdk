import assert from "node:assert/strict";
import { test } from "node:test";
import { RealtimeAvatar, SDK_VERSION } from "../src/client.ts";
import { RealtimeAvatarError, RealtimeAvatarHttpError } from "../src/errors.ts";
import { isQueued, type ClipLibrary } from "../src/types.ts";
import { z } from "zod";
import type { components } from "../src/generated/openapi.ts";
import { clipBehaviorSchema, clipLibraryDeclarationSchema } from "../src/generated/character-motion.ts";
import {
  clipLibraryDeclarationSchema as publicDeclarationSchema,
  clipLibraryResponseSchema, clipLibraryUpdateSchema,
} from "../src/generated/clip-library-schema.ts";
import { CLIP_DECLARATION, CLIP_LIBRARY, CLIP_UPDATE, INVALID_CLIP_DECLARATIONS } from "./clip-library.fixture.ts";
import { listUsageSessionsResponseSchema } from "../src/generated/usage-sessions.ts";
import { externalSpeechSegmentSchema } from "../src/index.ts";
import type { ListSessionsOptions, UsageSession, UsageSessionPage } from "../src/types.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Accepts<Value, Input> = [Value] extends [Input] ? true : false;

test("clip schema outputs exactly match OpenAPI, and every wire value is accepted as input", () => {
  type Wire = components["schemas"];
  const exactOutputs: [
    Equal<z.output<typeof clipLibraryDeclarationSchema>, Wire["PutAvatarClipsRequest"]>,
    Equal<z.output<typeof clipBehaviorSchema>, Wire["ListAvatarClipsResponse"]["behavior"]>,
    Equal<z.output<typeof clipLibraryResponseSchema>, Wire["ListAvatarClipsResponse"]>,
    Equal<z.output<typeof clipLibraryUpdateSchema>, Wire["PutAvatarClipsResponse"]>,
  ] = [true, true, true, true];
  // The input side is one directional, and only because it has to be. See the header of
  // src/generated/clip-library-schema.ts: the vendored character-motion.ts erases the input of
  // its two motion records to `unknown`, so "accepts the wire type AND nothing wider" is no
  // longer a statement TypeScript can make about these schemas. The shapes the wider half used
  // to reject are asserted against the runtime parser further down, which is the guarantee that
  // actually protects a caller.
  const acceptsWire: [
    Accepts<Wire["PutAvatarClipsRequest"], z.input<typeof clipLibraryDeclarationSchema>>,
    Accepts<Wire["ListAvatarClipsResponse"]["behavior"], z.input<typeof clipBehaviorSchema>>,
    Accepts<Wire["ListAvatarClipsResponse"], z.input<typeof clipLibraryResponseSchema>>,
    Accepts<Wire["PutAvatarClipsResponse"], z.input<typeof clipLibraryUpdateSchema>>,
  ] = [true, true, true, true];
  assert.ok([...exactOutputs, ...acceptsWire].every(Boolean));
  const compileOnly = () => {
    const input = (value: z.input<typeof clipLibraryDeclarationSchema>) => value;
    const output = (value: z.output<typeof clipLibraryDeclarationSchema>) => value;
    // @ts-expect-error clips is required even when empty
    input({ expectedRevision: 0 });
    // @ts-expect-error duration is a number in both input and output
    output({ expectedRevision: 0, clips: { wave: { source: { motionPrompt: "wave", durationSeconds: "6" } } } });
    // @ts-expect-error the idle weight remains numeric
    output({ ...CLIP_DECLARATION, idle: { clips: ["nod"], weight: "1" } });
    // @ts-expect-error idle is variations plus one weight, not a bare list
    input({ ...CLIP_DECLARATION, idle: ["nod"] });
    // @ts-expect-error candidate objects are gone — a reference is the clip id itself
    input({ ...CLIP_DECLARATION, idle: { clips: [{ clip: "nod" }] } });
    // @ts-expect-error responseStarted is gone — actions are declared at the root
    input({ ...CLIP_DECLARATION, on: { responseStarted: { actions: {} } } });
    // @ts-expect-error named pools are gone
    input({ ...CLIP_DECLARATION, pools: { expressive: ["wave"] } });
  };
  void compileOnly;
});

// The four cases the erased record input can no longer reject at compile time. They were
// `@ts-expect-error` lines in the block above until the vendored artifact started typing the
// input of `clips` and `actions` as `unknown`. Kept as runtime cases so the guarantee itself
// survives the loss of the compile-time half: a malformed record is still refused, at the
// precise path, which is what stops a bad body reaching the platform.
for (const [name, body, path] of [
  ["clips is not a record", { expectedRevision: 0, clips: 42 }, ["clips"]],
  ["a declared clip carries no source", { expectedRevision: 0, clips: { wave: {} } }, ["clips", "wave", "source"]],
  ["an action carries no description", { ...CLIP_DECLARATION, actions: { greet: { clips: ["wave"] } } },
    ["actions", "greet", "description"]],
  ["actions is not a record", { ...CLIP_DECLARATION, actions: "greet" }, ["actions"]],
] as const) {
  test(`canonical declaration rejects ${name} at runtime`, () => {
    const result = clipLibraryDeclarationSchema.safeParse(body);
    assert.equal(result.success, false);
    if (result.success) return;
    assert.ok(result.error.issues.some(issue => JSON.stringify(issue.path) === JSON.stringify(path)),
      JSON.stringify(result.error.issues));
  });
}

test("the public declaration is the canonical executable schema", () => {
  assert.equal(publicDeclarationSchema, clipLibraryDeclarationSchema);
  assert.equal(clipLibraryResponseSchema.shape.behavior, clipBehaviorSchema);
  assert.equal(clipLibraryUpdateSchema.shape.behavior, clipBehaviorSchema);
  assert.deepEqual(publicDeclarationSchema.parse(CLIP_DECLARATION), CLIP_DECLARATION);
});

for (const { name, body, path } of INVALID_CLIP_DECLARATIONS) {
  test(`canonical declaration rejects ${name} at the precise path`, () => {
    const result = clipLibraryDeclarationSchema.safeParse(body);
    assert.equal(result.success, false);
    if (result.success) return;
    assert.ok(result.error.issues.some(issue => JSON.stringify(issue.path) === JSON.stringify(path)),
      JSON.stringify(result.error.issues));
  });
}

test("canonical parsing trims sources and descriptions but preserves absent and zero weight", () => {
  const parsed = clipLibraryDeclarationSchema.parse({
    expectedRevision: 0,
    clips: {
      rest: { source: { assetId: " ast_rest " } },
      wave: { source: { motionPrompt: " waves hello " } },
    },
    idle: { clips: ["wave"] },
    actions: { greet: { description: " Greeting ", clips: ["wave"] } },
  });
  assert.deepEqual(parsed.clips, {
    rest: { source: { assetId: "ast_rest" } }, wave: { source: { motionPrompt: "waves hello" } },
  });
  assert.equal(parsed.actions?.greet?.description, "Greeting");
  // Absent stays absent (⇒ 1 at selection time); zero stays zero (declared but off).
  assert.equal(Object.hasOwn(parsed.idle ?? {}, "weight"), false);
  const disabled = clipLibraryDeclarationSchema.parse({
    expectedRevision: 0,
    clips: { wave: { source: { motionPrompt: "waves hello" } } },
    idle: { clips: ["wave"], weight: 0 },
  });
  assert.equal(disabled.idle?.weight, 0);
});

for (const { name, body, path } of INVALID_CLIP_DECLARATIONS.filter(({ name }) =>
  !name.includes("unknown reference") && !name.startsWith("reserved clip key") && !name.startsWith("whitespace source"))) {
  test(`both HTTP response validators reuse canonical behavior for ${name}`, async () => {
    const { expectedRevision, clips, ...behavior } = body;
    for (const schema of [clipLibraryResponseSchema, clipLibraryUpdateSchema]) {
      const result = schema.safeParse({ ...(schema === clipLibraryUpdateSchema ? CLIP_UPDATE : CLIP_LIBRARY), behavior });
      assert.equal(result.success, false);
      if (result.success) continue;
      assert.ok(result.error.issues.some(issue => JSON.stringify(issue.path) === JSON.stringify(["behavior", ...path])),
        JSON.stringify(result.error.issues));
    }
    const response = stub({ body: { ...CLIP_LIBRARY, behavior } });
    await assert.rejects(new RealtimeAvatar({ apiKey: "k", fetch: response.fetchImpl }).listClips("ava_1"),
      /clip library response did not match the contract/);
    const update = stub({ body: { ...CLIP_UPDATE, behavior } });
    await assert.rejects(new RealtimeAvatar({ apiKey: "k", fetch: update.fetchImpl }).setClipLibrary("ava_1", CLIP_DECLARATION),
      /clip library response did not match the contract/);
  });
}

/** A fetch stub that records the request and replays a canned response. */
function stub(response: { status?: number; body?: unknown }) {
  const seen: { url?: string; method?: string; body?: Record<string, unknown> } = {};
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.url = String(url);
    seen.method = init.method;
    if (typeof init.body === "string") seen.body = JSON.parse(init.body);
    return new Response(JSON.stringify(response.body ?? {}), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

const GRANT = {
  status: "ready", session_id: "s1", room_name: "r1", livekit_url: "wss://x",
  participant_token: "tok", participant_identity: "id", max_session_seconds: 600,
  idle_timeout_seconds: 120, reservation_expires_at: "2026-08-07T00:00:00Z",
};

test("startCall translates camelCase policy to the strict snake_case wire", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.startCall({
    avatarId: "ava_1",
    instructions: "be kind",
    context: [{ role: "user", content: "hi" }],
    maxSeconds: 300,
    metadata: { userId: "u1" },
  });
  assert.equal(seen.body?.avatar_id, "ava_1");
  assert.equal(seen.body?.instructions, "be kind");
  assert.equal(seen.body?.max_session_seconds, 300);
  assert.deepEqual(seen.body?.initial_context, [{ role: "user", content: "hi" }]);
  assert.deepEqual(seen.body?.client_metadata, { userId: "u1" });
  // camelCase must never reach the wire — the schema is strict and would reject it.
  assert.ok(!("maxSeconds" in (seen.body ?? {})));
});

test("startCall preserves the grant verbatim for relay", async () => {
  const { fetchImpl } = stub({ body: { ...GRANT, future_field: "unknown" } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const call = await rta.startCall({ avatarId: "ava_1" });
  assert.ok(!isQueued(call));
  if (isQueued(call)) return;
  // A field this SDK does not model must still survive to the client.
  assert.equal(call.raw.future_field, "unknown");
  assert.equal(call.livekitUrl, "wss://x");
});

test("a busy pool is a queue, not a throw", async () => {
  const { fetchImpl } = stub({
    status: 429,
    body: { queue_position: 3, queue_size: 5, recommended_retry_ms: 4000 },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const call = await rta.startCall({ avatarId: "ava_1" });
  assert.ok(isQueued(call));
  if (!isQueued(call)) return;
  assert.equal(call.position, 3);
  assert.equal(call.retryAfterMs, 4000);
});

test("per-call state maps cannot override the stored declaration", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.startCall({
    avatarId: "ava_1",
    // @ts-expect-error clips belong to the avatar declaration, never a per-call state map
    video: { states: { happy: { when: "when the user is happy", url: "https://x/h.mp4" } } },
  });
  assert.equal(seen.body?.clip_library, undefined);
  assert.equal("syncClips" in rta, false);
});

test("a call never carries its own media — the rest clip belongs to the avatar", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.startCall({
    avatarId: "ava_1",
    video: {},
  });
  assert.equal(seen.body?.source_kind, undefined);
  assert.equal(seen.body?.source_video_url, undefined);
  assert.equal(seen.body?.portrait_url, undefined);
  assert.equal(seen.body?.video_cache_id, undefined);
});

test("edits carries the clip AND the instruction, and drops no other policy", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.startCall({
    avatarId: "ava_1",
    video: {
      edits: {
        instruction: "turn the room into a snowy cabin at night",
        referenceUrl: "https://x/scarf.png",
      },
    },
    transcript: { url: "https://app.example/hook", secret: "0123456789abcdef" },
    metadata: { user_id: "u1" },
  });
  assert.deepEqual(seen.body?.support_edits, {
    instruction: "turn the room into a snowy cabin at night",
    reference_url: "https://x/scarf.png",
  });
  // Edits rewrite the avatar's STORED source video — a call still carries no media of its
  // own, so no source keys ride the wire. (The old `loop` URL field is gone from the
  // surface for exactly that reason.)
  assert.equal(seen.body?.source_kind, undefined);
  assert.equal(seen.body?.source_video_url, undefined);
  assert.equal(seen.body?.clip_library, undefined);
  assert.ok(seen.body?.transcript_webhook);
  assert.deepEqual(seen.body?.client_metadata, { user_id: "u1" });
});

test("live rides the edits block; its ABSENCE is what fixes the look", async () => {
  const reactive = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: reactive.fetchImpl }).startCall({
    avatarId: "ava_1",
    video: {
      edits: {
        instruction: "a warm study at golden hour",
        live: {
          rules: "Re-edit the room when the user says where they'd rather be. Never change her.",
          cooldownSeconds: 45,
          renderer: "generative",
        },
      },
    },
  });
  // Nested in, nested out. The fields are only meaningful together, so they travel as
  // one object rather than as siblings a caller could half-set. `renderer` rides along
  // untranslated — the wire name and the public name are the same word.
  assert.deepEqual(reactive.seen.body?.support_edits, {
    instruction: "a warm study at golden hour",
    live_edit: {
      rules: "Re-edit the room when the user says where they'd rather be. Never change her.",
      cooldown_seconds: 45,
      renderer: "generative",
    },
  });

  // No live ⇒ the key is absent entirely, not an empty object. Absence is the switch;
  // an empty object would read as "enabled, permitting nothing", which is a different and
  // much more confusing thing to debug.
  const fixed = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: fixed.fetchImpl }).startCall({
    avatarId: "ava_1",
    video: { edits: { instruction: "a warm study at golden hour" } },
  });
  assert.deepEqual(fixed.seen.body?.support_edits, { instruction: "a warm study at golden hour" });
});

test("live without a cooldown omits the key and takes the server default", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({
    avatarId: "ava_1",
    video: { edits: { instruction: "a beach", live: { rules: "follow the user" } } },
  });
  assert.deepEqual((seen.body?.support_edits as Record<string, unknown>)?.live_edit, {
    rules: "follow the user",
  });
});

test("a fractional cooldown is floored, not sent as a float the wire rejects", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({
    avatarId: "ava_1",
    video: {
      edits: {
        instruction: "a beach",
        live: { rules: "follow the user", cooldownSeconds: 12.7 },
      },
    },
  });
  // The wire is `.int()`. A caller computing this from a duration would otherwise 422 on
  // an arithmetic detail that has nothing to do with what they asked for.
  const liveEdit = (seen.body?.support_edits as Record<string, unknown>)?.live_edit;
  assert.equal((liveEdit as Record<string, unknown>)?.cooldown_seconds, 12);
});

test("edits without a reference omits the key rather than sending null", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.startCall({
    avatarId: "ava_1",
    video: { edits: { instruction: "make it snow" } },
  });
  // The wire is .strict() and reference_url is `.url()` — an explicit null or ""
  // would 422 the whole mint. Omitting a loop is also fine: the avatar's stored
  // source video is the clip we edit.
  assert.deepEqual(seen.body?.support_edits, { instruction: "make it snow" });
  assert.ok(!("source_kind" in (seen.body ?? {})));
});

test("402 surfaces as a billing error the caller can branch on", async () => {
  const { fetchImpl } = stub({ status: 402, body: { code: "insufficient_credits" } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await assert.rejects(
    () => rta.startCall({ avatarId: "ava_1" }),
    (err: unknown) => err instanceof RealtimeAvatarHttpError && err.isBilling && err.code === "insufficient_credits",
  );
});

test("assets map the wire's publicUrl, and refuse to hand back a broken one", async () => {
  const { fetchImpl } = stub({
    body: { id: "ast_1", kind: "image", status: "ready", contentType: "image/png", sizeBytes: 12,
            publicUrl: "https://realtimeavatar.ai/api/assets/x.png" },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const asset = await rta.createRemoteAsset({ kind: "image", remoteUrl: "https://x/y.png" });
  // Reading `url` instead of `publicUrl` produced the string "undefined" — no throw, and the
  // failure only appeared when something tried to fetch it.
  assert.equal(asset.url, "https://realtimeavatar.ai/api/assets/x.png");
  assert.equal(asset.contentType, "image/png");

  const missing = stub({ body: { id: "ast_2", kind: "image" } });
  const rta2 = new RealtimeAvatar({ apiKey: "k", fetch: missing.fetchImpl });
  await assert.rejects(() => rta2.createRemoteAsset({ kind: "image", remoteUrl: "https://x/y.png" }),
    /without a public URL/);
});

test("clientTools is sent as a capability, and only when asked for", async () => {
  const on = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl })
    .startCall({ avatarId: "ava_1", clientTools: true });
  assert.deepEqual(on.seen.body?.capabilities, ["client_tools"]);

  // Absent by default: granting tool access is a decision, never an accident.
  const off = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: off.fetchImpl }).startCall({ avatarId: "ava_1" });
  assert.ok(!("capabilities" in (off.seen.body ?? {})));
});

test("llm routes the call's turns to your endpoint, and only when asked for", async () => {
  const llm = {
    backend: "external", baseUrl: "https://brain.example.test/v1", token: "per-call-token-0123456789",
    model: "claude-haiku-4-5",
  } as const;
  const on = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl }).startCall({ avatarId: "ava_1", llm });
  // The routing half rides the published `llm`; the endpoint and its token ride the
  // server-only `external_llm`, which the platform keeps out of its public document.
  assert.deepEqual(on.seen.body?.llm, { backend: "external", model: "claude-haiku-4-5" });
  assert.deepEqual(on.seen.body?.external_llm, { base_url: llm.baseUrl, token: llm.token });

  // No model: the endpoint chooses, and no `model: null` is invented for it.
  const bare = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: bare.fetchImpl })
    .startCall({ avatarId: "ava_1", llm: { backend: "external", baseUrl: llm.baseUrl, token: llm.token } });
  assert.deepEqual(bare.seen.body?.llm, { backend: "external" });

  // Absent by default: the platform's own model answers.
  const off = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: off.fetchImpl }).startCall({ avatarId: "ava_1" });
  assert.ok(!("llm" in (off.seen.body ?? {})));
  assert.ok(!("external_llm" in (off.seen.body ?? {})));
});

test("external rendering is an opt-in server policy on a normal voice call", async () => {
  const on = stub({ body: GRANT });
  const llm = {
    backend: "external", baseUrl: "https://brain.example.test/v1", token: "per-call-token-0123456789",
    failClosed: true, visibleCharacter: { renderer: "external" }, performance: "v1",
  } as const;
  await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl })
    .startCall({ avatarId: "ava_1", mode: "voice", llm });
  assert.equal(on.seen.body?.mode, "voice");
  assert.equal(on.seen.body?.stt_mode, "server");
  assert.deepEqual(on.seen.body?.external_llm, {
    base_url: llm.baseUrl, token: llm.token, fail_closed: true,
    visible_character: { renderer: "external" }, performance: "v1",
  });
});

test("correlated audio camelCase policy reaches the canonical mint wire", async () => {
  const on = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl }).startCall({
    avatarId: "ava_1", mode: "voice",
    llm: { backend: "external", baseUrl: "https://brain.example.test/v1", token: "per-call-token-0123456789", failClosed: true, performance: "v1", audioOutput: "correlated_pcm_v1" },
    voiceWebhook: { url: "https://voice.example.test/speak", secret: "voice-secret-0123456789" },
  });
  assert.deepEqual(on.seen.body?.external_llm, { base_url: "https://brain.example.test/v1", token: "per-call-token-0123456789", fail_closed: true, performance: "v1", audio_output: "correlated_pcm_v1" });
});

test("committed segments derive the strict public boundary from OpenAPI", () => {
  const segment = { version: 1, generation_id: "generation", utterance_id: "utterance", text: "你好。\n世界！" } as const;
  assert.deepEqual(externalSpeechSegmentSchema.parse(segment), segment);
  const parity: Equal<z.output<typeof externalSpeechSegmentSchema>, components["schemas"]["ExternalSpeechSegment"]> = true;
  assert.equal(parity, true);
  for (const override of [{ text: "" }, { text: "x".repeat(5001) }, { text: "\ud800" }, { emotion: "smile" }, { utterance_id: "" }]) {
    assert.equal(externalSpeechSegmentSchema.safeParse({ ...segment, ...override }).success, false);
  }
});

test("committed speech format is generated and reaches the canonical mint wire", async () => {
  const on = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl }).startCall({
    avatarId: "ava_1", mode: "voice",
    llm: { backend: "external", baseUrl: "https://brain.example.test/v1", token: "per-call-token-0123456789", failClosed: true, performance: "v1", audioOutput: "correlated_pcm_v1", textOutput: "speech_segments_v1" },
    voiceWebhook: { url: "https://voice.example.test/speak", secret: "voice-secret-0123456789" },
  });
  assert.deepEqual(on.seen.body?.external_llm, { base_url: "https://brain.example.test/v1", token: "per-call-token-0123456789", fail_closed: true, performance: "v1", audio_output: "correlated_pcm_v1", text_output: "speech_segments_v1" });
});

test("invalid external opt-ins are rejected before any HTTP request", async () => {
  for (const invalid of [
    { audioOutput: "correlated_pcm_v1" }, { audioOutput: "correlated_pcm_v1", performance: "v1", failClosed: false },
    { audioOutput: "unknown", performance: "v1", failClosed: true },
    { textOutput: "speech_segments_v1" },
    { textOutput: "speech_segments_v1", performance: "v1", failClosed: true },
    { textOutput: "unknown", audioOutput: "correlated_pcm_v1", performance: "v1", failClosed: true },
    { failClosed: null }, { performance: "v2" }, { visibleCharacter: { renderer: "anima" } },
    { visibleCharacter: { renderer: "external", emotion: "happy" } }, { epoch: 2 },
  ]) {
    const on = stub({ body: GRANT });
    const llm = { backend: "external", baseUrl: "https://brain.example.test/v1", token: "per-call-token-0123456789", ...invalid };
    // This exercises a JavaScript caller; the typed API separately rejects these in the fixture guard.
    const rta = new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl });
    await assert.rejects(() => Reflect.apply(rta.startCall, rta, [{ avatarId: "ava_1", llm }]));
    assert.equal(on.seen.body, undefined);
  }
});

test("llm.baseUrl is https only, as the platform enforces, and every URL the platform accepts is still sent", async () => {
  const token = "per-call-token-0123456789";
  const refused = stub({ body: GRANT });
  await assert.rejects(() => new RealtimeAvatar({ apiKey: "k", fetch: refused.fetchImpl })
    .startCall({ avatarId: "ava_1", llm: { backend: "external", baseUrl: "http://brain.example.test/v1", token } }));
  assert.equal(refused.seen.body, undefined);
  for (const [baseUrl, sent] of [
    ["  https://brain.example.test/v1 ", "https://brain.example.test/v1"],
    ["HTTPS://brain.example.test/v1", "HTTPS://brain.example.test/v1"],
    [`https://brain.example.test/${"a".repeat(470)}`, `https://brain.example.test/${"a".repeat(470)}`],
  ] as const) {
    const on = stub({ body: GRANT });
    await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl })
      .startCall({ avatarId: "ava_1", llm: { backend: "external", baseUrl, token } });
    assert.deepEqual(on.seen.body?.external_llm, { base_url: sent, token });
  }
});

test("voiceWebhook rides the mint as voice_webhook in the wire's spelling, and only when asked for", async () => {
  const on = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: on.fetchImpl }).startCall({
    avatarId: "ava_1",
    mode: "voice",
    voiceWebhook: {
      url: "https://voice.example.test/speak", secret: "voice-secret-0123456789",
      voiceId: "narrator", language: "en-GB", sampleRate: 16000, timeoutMs: 3000,
    },
  });
  assert.deepEqual(on.seen.body?.voice_webhook, {
    url: "https://voice.example.test/speak", secret: "voice-secret-0123456789",
    voice_id: "narrator", language: "en-GB", sample_rate: 16000, timeout_ms: 3000,
  });

  // Unset options are left for the platform's defaults, never sent as null.
  const bare = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: bare.fetchImpl }).startCall({
    avatarId: "ava_1", voiceWebhook: { url: "https://voice.example.test/speak", secret: "voice-secret-0123456789" },
  });
  assert.deepEqual(bare.seen.body?.voice_webhook, { url: "https://voice.example.test/speak", secret: "voice-secret-0123456789" });

  const off = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: off.fetchImpl }).startCall({ avatarId: "ava_1" });
  assert.ok(!("voice_webhook" in (off.seen.body ?? {})));
});

test("a voiceWebhook the contract refuses never leaves the server", async () => {
  const { seen, fetchImpl } = stub({ body: GRANT });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  for (const voiceWebhook of [
    { url: "https://voice.example.test/speak", secret: "short" },
    { url: "not a url", secret: "voice-secret-0123456789" },
    { url: "http://voice.example.test/speak", secret: "voice-secret-0123456789" },
    { url: "javascript:alert(1)", secret: "voice-secret-0123456789" },
    { url: "https://voice.example.test/speak", secret: "voice-secret-0123456789", timeoutMs: 100 },
  ]) {
    await assert.rejects(() => rta.startCall({ avatarId: "ava_1", voiceWebhook }), Error, voiceWebhook.url);
  }
  assert.equal(seen.url, undefined, "an invalid voice webhook was sent to the platform");
});

test("voiceWebhook is the contract's voice_webhook, camelCased", () => {
  type WireVoiceWebhook = NonNullable<components["schemas"]["LiveKitSessionRequest"]["voice_webhook"]>;
  type Option = NonNullable<import("../src/types.ts").CallPolicy["voiceWebhook"]>;
  const derived: [
    Equal<Option["url"], WireVoiceWebhook["url"]>,
    Equal<Option["sampleRate"], WireVoiceWebhook["sample_rate"]>,
    Equal<Option["timeoutMs"], WireVoiceWebhook["timeout_ms"]>,
    Equal<keyof Option, "url" | "secret" | "voiceId" | "language" | "sampleRate" | "timeoutMs">,
  ] = [true, true, true, true];
  assert.deepEqual(derived, [true, true, true, true]);
});

test("the external backend is the contract's own value, not a copy of it", () => {
  type Wire = components["schemas"];
  type WireBackend = NonNullable<NonNullable<Wire["LiveKitSessionRequest"]["llm"]>["backend"]>;
  const derived: Equal<NonNullable<import("../src/types.ts").CallPolicy["llm"]>["backend"], Extract<WireBackend, "external">> = true;
  assert.equal(derived, true);
});

test("mode picks the renderer and NEVER pins a capacity pool", async () => {
  // The default is video. This SDK used to rewrite mode to "voice" and pin a named pool
  // here, on the belief that full duplex was a separate audio-only path reachable only that
  // way. It no longer is — both modes are full duplex — so pinning aimed the default call
  // at a pool serving no traffic AND threw away the video track. Both are asserted below.
  const dflt = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: dflt.fetchImpl }).startCall({ avatarId: "ava_1" });
  assert.equal(dflt.seen.body?.mode, "avatar");
  assert.ok(!("capacity_pool" in (dflt.seen.body ?? {})));

  const video = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: video.fetchImpl })
    .startCall({ avatarId: "ava_1", mode: "avatar" });
  assert.equal(video.seen.body?.mode, "avatar");
  assert.ok(!("capacity_pool" in (video.seen.body ?? {})));

  // Render-free is a mode, not a duplex setting: it stays "voice" and still pins nothing.
  const voice = stub({ body: GRANT });
  await new RealtimeAvatar({ apiKey: "k", fetch: voice.fetchImpl })
    .startCall({ avatarId: "ava_1", mode: "voice" });
  assert.equal(voice.seen.body?.mode, "voice");
  assert.ok(!("capacity_pool" in (voice.seen.body ?? {})));
});

test("endCall sends the strict release wire — exactly session_id and reason", async () => {
  const { seen, fetchImpl } = stub({ body: { ok: true } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  assert.equal(await rta.endCall("sess_1", { reason: "page_hide" }), true);
  assert.match(seen.url ?? "", /\/realtime\/livekit\/session\/release$/);
  // The schema is strict — an extra or renamed key is a 400, so the body is exactly this.
  assert.deepEqual(seen.body, { session_id: "sess_1", reason: "page_hide" });
});

test("endCall omits reason when none is given — absent, not null", async () => {
  const { seen, fetchImpl } = stub({ body: { ok: true } });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).endCall("sess_1");
  assert.deepEqual(seen.body, { session_id: "sess_1" });
});

test("endCall carries the grant's capacity_pool when the caller has it", async () => {
  const { seen, fetchImpl } = stub({ body: { ok: true } });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl })
    .endCall("sess_1", { capacityPool: "pool-a" });
  assert.deepEqual(seen.body, { session_id: "sess_1", capacity_pool: "pool-a" });
});

test("endCall is best-effort: a non-2xx is false, never a throw", async () => {
  // A beacon-triggered route has nowhere useful to put an exception, and the join timeout
  // reclaims a slot whose release was dropped — a failed release is a slower one.
  const { fetchImpl } = stub({ status: 404, body: "<!DOCTYPE html>" });
  assert.equal(await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).endCall("sess_1"), false);
});

test("endCall swallows a dead connection into false, after the usual retries", async () => {
  const { attempts, fetchImpl } = scripted(["network"]);
  assert.equal(await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).endCall("sess_1"), false);
  assert.equal(attempts.length, 3, "transient handling is shared with every other request");
});

test("leaveQueue releases a queued place by its ticket, in the ticket's own field", async () => {
  const { seen, fetchImpl } = stub({ body: { ok: true } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  assert.equal(await rta.leaveQueue("qt_1", { reason: "unmount" }), true);
  assert.match(seen.url ?? "", /\/realtime\/livekit\/session\/release$/);
  assert.deepEqual(seen.body, { queue_ticket_id: "qt_1", reason: "unmount" });
});

test("leaveQueue with no ticket makes no request", async () => {
  const { attempts, fetchImpl } = scripted([{ body: { ok: true } }]);
  assert.equal(await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).leaveQueue(""), false);
  assert.equal(attempts.length, 0);
});

test("endCall with no id makes no request — there is nothing to end", async () => {
  const { attempts, fetchImpl } = scripted([{ body: { ok: true } }]);
  assert.equal(await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).endCall(""), false);
  assert.equal(attempts.length, 0);
});


/** A fetch stub that replays a SCRIPT of responses and records every attempt. */
function scripted(script: Array<{ status?: number; body?: unknown } | "network">) {
  const attempts: Array<{ headers: Headers; body?: string; url: string }> = [];
  let i = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const step = script[Math.min(i++, script.length - 1)] ?? { status: 200 };
    attempts.push({
      url: String(_url),
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : undefined,
    });
    if (step === "network") throw Object.assign(new TypeError("fetch failed"), { name: "TypeError" });
    return new Response(JSON.stringify(step.body === undefined ? {} : step.body), {
      status: step.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { attempts, fetchImpl };
}

/** `stub` replays one canned response; image creation makes two calls (asset, then avatar). */
function stubSequence(responses: Array<{ status?: number; body?: unknown }>) {
  const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call: { url: string; method?: string; body?: Record<string, unknown> } = {
      url: String(url),
      method: init.method,
    };
    if (typeof init.body === "string") call.body = JSON.parse(init.body);
    calls.push(call);
    const response = responses[calls.length - 1] ?? {};
    return new Response(JSON.stringify(response.body ?? {}), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test("createAvatarFromImage stages the still, then creates an IMAGE source", async () => {
  const { calls, fetchImpl } = stubSequence([
    { body: { id: "ast_1", kind: "image", status: "ready", url: "https://cdn.example/staged.png" } },
    { body: { id: "ava_1", displayName: "Mira", sourceKind: "image", status: "preprocessing" } },
  ]);
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });

  const avatar = await rta.createAvatarFromImage({
    displayName: "Mira",
    imageUrl: "https://cdn.example/portrait.png",
    motionPrompt: "breathes gently, a slow blink",
  });

  assert.ok(calls[0]?.url.endsWith("/assets/remote"));
  assert.deepEqual(calls[0]?.body, { kind: "image", remoteUrl: "https://cdn.example/portrait.png" });
  assert.ok(calls[1]?.url.endsWith("/avatars"));
  assert.equal(calls[1]?.body?.sourceKind, "image");
  assert.equal(calls[1]?.body?.sourceAssetId, "ast_1");
  // The one knob that directs the GENERATED resting loop. Dropping it silently would leave
  // the caller no way to direct the loop at all — there is no re-generate endpoint.
  assert.equal(calls[1]?.body?.motionPrompt, "breathes gently, a slow blink");
  assert.equal(avatar.id, "ava_1");
});

test("createAvatar omits motionPrompt when unset, rather than sending an empty one", async () => {
  const { seen, fetchImpl } = stub({ body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "preprocessing" } });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).createAvatar({
    displayName: "M", sourceKind: "video", sourceAssetId: "ast_1",
  });
  assert.ok(seen.body);
  assert.ok(!("motionPrompt" in seen.body));
});

test("the rest frame moves through retimeAnchor, never through an updateAvatar patch", async () => {
  // Keeping it off the patch is the point: a field that quietly re-renders the whole clip
  // library must not sit in the same object as a rename.
  const { seen, fetchImpl } = stub({ body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "ready" } });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).retimeAnchor("ava_1", 1200);
  assert.equal(seen.body?.anchorTimeMs, 1200);
});

test("setLoop re-directs the resting loop and reports what is still serving", async () => {
  // The response field that matters is servingUrl: the PREVIOUS loop, which plays for the
  // whole render. A caller that treated the new description as live on acceptance would be
  // lying to its user for minutes.
  const { seen, fetchImpl } = stub({ status: 202, body: {
    avatarId: "ava_1", loopStatus: "generating",
    motionPrompt: "leans in, listening",
    servingUrl: "https://cdn.example/previous-loop.mp4",
  } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });

  const out = await rta.setLoop("ava_1", { motionPrompt: "leans in, listening" });

  assert.equal(seen.method, "PUT");
  assert.ok(seen.url?.endsWith("/avatars/ava_1/loop"));
  assert.deepEqual(seen.body, { motionPrompt: "leans in, listening" });
  assert.equal(out.loopStatus, "generating");
  assert.equal(out.servingUrl, "https://cdn.example/previous-loop.mp4");
});

test("setLoop is mutating, so the PUT carries an idempotency key", async () => {
  // Worth more here than on most routes: without it a double-submit is two GPU renders and
  // two charges for one intent.
  const { attempts, fetchImpl } = scripted([{ status: 202, body: {
    avatarId: "ava_1", loopStatus: "generating", motionPrompt: "x", servingUrl: null,
  } }]);
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).setLoop("ava_1", { motionPrompt: "x" });
  assert.match(attempts[0]?.headers.get("idempotency-key") ?? "", /.{16,}/);
});

test("waitForLoop returns when the loop settles", async () => {
  const { fetchImpl } = scripted([
    { body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "ready", sourceAssetId: "ast_a", error: null, idleVideoStatus: "queued" } },
    { body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "ready", sourceAssetId: "ast_a", error: null, idleVideoStatus: "generating" } },
    { body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "ready", sourceAssetId: "ast_NEW", error: null, idleVideoStatus: "ready" } },
  ]);
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const settled = await rta.waitForLoop("ava_1", { pollMs: 1000, timeoutMs: 60_000 });
  assert.equal(settled.idleVideoStatus, "ready");
  assert.equal(settled.sourceAssetId, "ast_NEW");
});

test("waitForLoop THROWS on a failed re-direct instead of polling forever", async () => {
  // The whole reason this helper exists. A failed re-direct leaves her `ready` and serving,
  // and writes nothing to `error` — so a caller watching `status` or `error` waits for a
  // change that never comes. idleVideoStatus is the only field that moves.
  const { fetchImpl } = scripted([
    { body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "ready", sourceAssetId: "ast_a", error: null, idleVideoStatus: "generating" } },
    { body: { id: "ava_1", displayName: "M", sourceKind: "video", status: "ready", sourceAssetId: "ast_a", error: null, idleVideoStatus: "failed" } },
  ]);
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await assert.rejects(
    () => rta.waitForLoop("ava_1", { pollMs: 1000, timeoutMs: 60_000 }),
    /still serving her previous loop/,
  );
});

test("waitForClips settles on failed clips — it does not wait for all-ready", async () => {
  // Waiting for all-`ready` is the intuitive version and it hangs forever: a pose-rejected
  // upload settles `failed`, which is terminal. Settled means nothing is still MOVING.
  const envelope = (status: ClipLibrary["data"][number]["status"]): ClipLibrary => ({
    ...CLIP_LIBRARY,
    data: CLIP_LIBRARY.data.map((clip) => clip.clipId === "wave" ? { ...clip, status } : clip),
  });
  const { fetchImpl } = scripted([
    { body: envelope("generating") },
    { body: envelope("failed") },
  ]);
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const library = await rta.waitForClips("ava_1", { pollMs: 1000, timeoutMs: 60_000 });
  assert.deepEqual(library.data.map((c) => c.status), ["ready", "ready", "failed"]);
  assert.deepEqual(library.behavior, CLIP_LIBRARY.behavior);
  assert.equal(library.defaultSourceAssetId, "ast_default");
});

test("setClipLibrary forwards the complete record and behavior verbatim", async () => {
  const { seen, fetchImpl } = stub({ status: 202, body: CLIP_UPDATE });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const declaration = structuredClone(CLIP_DECLARATION);

  const update = await rta.setClipLibrary("ava_1", declaration);

  assert.equal(seen.method, "PUT");
  assert.ok(seen.url?.endsWith("/avatars/ava_1/clips"));
  assert.deepEqual(seen.body, CLIP_DECLARATION);
  assert.deepEqual(declaration, CLIP_DECLARATION, "the caller's declaration is not mutated");
  assert.deepEqual(update, CLIP_UPDATE);
});

test("setClipLibrary clears with an empty record and preserves revision zero", async () => {
  const { seen, fetchImpl } = stub({ status: 202, body: {
    ...CLIP_UPDATE, data: [], behavior: {},
    plan: { kept: [], queued: [], retired: ["rest", "nod", "wave"] },
  } });
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).setClipLibrary("ava_1", {
    expectedRevision: 0, clips: {},
  });
  assert.deepEqual(seen.body, { expectedRevision: 0, clips: {} });
});

test("listClips retains rows, behavior, default source, revision and anchor", async () => {
  const body = {
    ...CLIP_LIBRARY, revision: 3, anchorVersion: 2,
    anchor: { url: "https://cdn.example/rest.png", source: "source_frame", timeMs: 1200 },
  } satisfies ClipLibrary;
  const { seen, fetchImpl } = stub({ body });
  const library = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listClips("ava_1");
  assert.equal(seen.method, "GET");
  assert.ok(seen.url?.endsWith("/avatars/ava_1/clips"));
  assert.deepEqual(library, body);
});

test("a clip envelope without a revision throws instead of disarming CAS", async () => {
  const { fetchImpl } = stub({ status: 202, body: { data: [], plan: { kept: [], queued: [], retired: [] } } });
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).setClipLibrary("ava_1", {
      expectedRevision: 0, clips: {},
    }),
    (err: unknown) => err instanceof RealtimeAvatarError && /did not match the contract/.test(err.message),
  );
});

test("clip responses must include behavior and the accepted update plan", async () => {
  const { behavior: _behavior, ...withoutBehavior } = CLIP_LIBRARY;
  const missingBehavior = stub({ body: withoutBehavior });
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: missingBehavior.fetchImpl }).listClips("ava_1"),
    RealtimeAvatarError,
  );
  const missingPlan = stub({ status: 202, body: CLIP_LIBRARY });
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: missingPlan.fetchImpl }).setClipLibrary("ava_1", CLIP_DECLARATION),
    RealtimeAvatarError,
  );
});

test("a stale clip revision surfaces as a 409 without retrying", async () => {
  const { attempts, fetchImpl } = scripted([{ status: 409, body: {
    error: "Clip library revision changed", code: "revision_conflict", status: 409,
  } }]);
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).setClipLibrary("ava_1", CLIP_DECLARATION),
    (err: unknown) => err instanceof RealtimeAvatarHttpError && err.status === 409,
  );
  assert.equal(attempts.length, 1);
});

test("setClipLibrary retries the same declaration with the same idempotency key", async () => {
  const { attempts, fetchImpl } = scripted([
    { status: 503 }, { status: 202, body: CLIP_UPDATE },
  ]);
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).setClipLibrary("ava_1", CLIP_DECLARATION);
  assert.equal(attempts.length, 2);
  assert.equal(new Set(attempts.map((attempt) => attempt.body)).size, 1);
  assert.equal(attempts[0]?.body, JSON.stringify(CLIP_DECLARATION));
  assert.equal(new Set(attempts.map((attempt) => attempt.headers.get("idempotency-key"))).size, 1);
  assert.match(attempts[0]?.headers.get("idempotency-key") ?? "", /.{16,}/);
});

test("SDK_VERSION tracks package.json, so the User-Agent cannot go stale", async () => {
  const pkg = JSON.parse(
    await (await import("node:fs/promises")).readFile(
      new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(SDK_VERSION, pkg.version);
});

test("a transient 503 is retried, and the SAME idempotency key is replayed", async () => {
  const { attempts, fetchImpl } = scripted([{ status: 503 }, { status: 503 }, { body: GRANT }]);
  const call = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({ avatarId: "a" });
  assert.equal(isQueued(call), false);
  assert.equal(attempts.length, 3);

  // Key reuse is the whole point: without it a 503 that DID start a call bills twice.
  const keys = attempts.map((a) => a.headers.get("idempotency-key"));
  assert.equal(new Set(keys).size, 1, "one key across all attempts");
  assert.match(keys[0] ?? "", /.{16,}/);
  // The replayed body must be byte-identical too, or dedupe upstream cannot match it.
  assert.equal(new Set(attempts.map((a) => a.body)).size, 1);
});

test("a capacity queue 429 is not automatically retried", async () => {
  const { attempts, fetchImpl } = scripted([{ status: 429, body: { queue_position: 3, queue_size: 5, recommended_retry_ms: 3000 } }]);
  const call = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({ avatarId: "a" });
  assert.equal(attempts.length, 1, "retrying would burn the backoff and still return queued");
  assert.ok(isQueued(call) && call.position === 3);
});

test("concurrency refusals preserve counts and correlation instead of becoming queues", async () => {
  const requestId = "123e4567-e89b-42d3-a456-426614174000";
  const body = { error: "Concurrent session limit reached.", code: "concurrency_limit_reached",
    maxConcurrentSessions: 3, liveSessions: 3, activeSessions: 0, connectingSessions: 1, pendingSessions: 2,
    private_detail: "x".repeat(500), requestId };
  const { attempts, fetchImpl } = scripted([{ status: 429, body }]);
  await assert.rejects(new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({ avatarId: "a" }), (error: unknown) => {
    assert.ok(error instanceof RealtimeAvatarHttpError);
    assert.equal(error.code, "concurrency_limit_reached");
    assert.equal(error.requestId, requestId, "correlation survives the bounded body preview");
    assert.deepEqual(error.concurrency, { maxConcurrentSessions: 3, liveSessions: 3, activeSessions: 0, connectingSessions: 1, pendingSessions: 2 });
    assert.ok(error.body.length <= 400);
    return true;
  });
  assert.equal(attempts.length, 1);
});

test("a coded refusal wins over queue-looking fields and malformed 429s are not queues", async () => {
  for (const body of [
    { code: "concurrency_limit_reached", queue_size: 4, recommended_retry_ms: 3000 },
    { error: "Too many requests" }, null, [],
    { queue_size: -1, recommended_retry_ms: 3000 },
  ]) {
    const { fetchImpl } = stub({ status: 429, body });
    await assert.rejects(new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({ avatarId: "a" }), RealtimeAvatarHttpError);
  }
});

test("a 4xx is final — retrying a rejected schema just wastes time", async () => {
  const { attempts, fetchImpl } = scripted([{ status: 422, body: { code: "bad" } }]);
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).startCall({ avatarId: "a" }),
    RealtimeAvatarHttpError);
  assert.equal(attempts.length, 1);
});

test("a dropped connection is retried; exhausting retries reports the attempt count", async () => {
  const ok = scripted(["network", { body: GRANT }]);
  await new RealtimeAvatar({ apiKey: "k", fetch: ok.fetchImpl }).startCall({ avatarId: "a" });
  assert.equal(ok.attempts.length, 2);

  const dead = scripted(["network"]);
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: dead.fetchImpl }).startCall({ avatarId: "a" }),
    /failed after 3 attempt\(s\)/);
  assert.equal(dead.attempts.length, 3);
});

/** A platform that answers 503 only after `latencyMs`, or never when `latencyMs` is null. */
function slow(latencyMs: number | null) {
  const attempts = { count: 0 };
  const fetchImpl: typeof fetch = (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      attempts.count += 1;
      const signal = init?.signal;
      // Held so node keeps the loop alive the way an open socket would.
      const answer = setTimeout(() => {
        if (latencyMs === null) reject(new Error("the client never gave up"));
        else resolve(new Response(JSON.stringify({ code: "admission_unavailable" }), {
          status: 503, headers: { "content-type": "application/json", "retry-after": "0" },
        }));
      }, latencyMs ?? 30_000);
      signal?.addEventListener("abort", () => {
        clearTimeout(answer);
        reject(signal.reason);
      }, { once: true });
    });
  return { attempts, fetchImpl };
}

test("totalTimeoutMs: a retry the budget cannot hold is not started, and one it can is", async () => {
  const tight = slow(80);
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: tight.fetchImpl, totalTimeoutMs: 120 }).startCall({ avatarId: "a" }),
    (error: unknown) => error instanceof RealtimeAvatarHttpError && error.status === 503);
  assert.equal(tight.attempts.count, 1, "a retry was started that the budget could not let finish");

  const roomy = slow(20);
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: roomy.fetchImpl, totalTimeoutMs: 1_000 }).startCall({ avatarId: "a" }),
    RealtimeAvatarHttpError);
  assert.equal(roomy.attempts.count, 3, "the budget disabled a retry it had room for");
});

test("totalTimeoutMs bounds an attempt that never answers, ahead of the per-attempt timeout", async () => {
  const hung = slow(null);
  const started = Date.now();
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: hung.fetchImpl, timeoutMs: 2_000, totalTimeoutMs: 100 }).startCall({ avatarId: "a" }),
    (error: unknown) => error instanceof RealtimeAvatarError && error.cause instanceof Error && error.cause.name === "TimeoutError");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `the call ran ${elapsed}ms past a 100ms budget`);
  assert.equal(hung.attempts.count, 1);
});

test("maxRetries:0 restores the old single-shot behaviour", async () => {
  const { attempts, fetchImpl } = scripted([{ status: 503 }, { body: GRANT }]);
  await assert.rejects(
    new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl, maxRetries: 0 }).startCall({ avatarId: "a" }),
    RealtimeAvatarHttpError);
  assert.equal(attempts.length, 1);
});

test("every request identifies the SDK, and a caller can name their app", async () => {
  const { attempts, fetchImpl } = scripted([{ body: { data: [] } }]);
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl, userAgent: "acme-web/2.1" }).listAvatars();
  const first = attempts[0];
  assert.ok(first, "the request was made");
  const ua = first.headers.get("user-agent") ?? "";
  assert.match(ua, /^realtime-avatar-sdk\/\d+\.\d+\.\d+ /);
  assert.match(ua, /acme-web\/2\.1$/);
  // A read carries no idempotency key — there is nothing to deduplicate.
  assert.equal(first.headers.get("idempotency-key"), null);
});

const USAGE_SESSION = {
  sessionId: "518b8bad-3287-45f3-bf98-d91db29e2c4f", avatarId: "ava_1", avatarName: "Rin", status: "released",
  startedAt: "2026-08-01T10:00:00Z", endedAt: "2026-08-01T10:01:02Z",
  activeSeconds: 61.5, billedCreditMicros: 2500,
  metadata: { userId: "u_42" }, createdAt: "2026-08-01T10:00:00Z",
} satisfies components["schemas"]["ListUsageSessionsResponse"]["data"][number];
const USAGE_PAGE = {
  data: [USAGE_SESSION], nextCursor: null,
  from: "2026-07-11T00:00:00Z", to: "2026-08-10T00:00:00Z",
} satisfies components["schemas"]["ListUsageSessionsResponse"];

test("speech diagnostics opt-in sends the exact canonical header only when true", async () => {
  const { attempts, fetchImpl } = scripted(Array.from({ length: 3 }, () => ({ body: USAGE_PAGE })));
  const client = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const optedIn = { speechDiagnostics: true };
  const optedOut = { speechDiagnostics: false };
  await client.listSessions({ ...optedIn, limit: 200 });
  await client.listSessions({ ...optedOut });
  await client.listSessions();
  assert.deepEqual(attempts.map(attempt => attempt.headers.get("X-RTA-Speech-Diagnostics")), ["1", null, null]);
  for (const attempt of attempts) {
    const query = new URL(attempt.url).searchParams;
    assert.equal(query.has("speechDiagnostics"), false);
    assert.equal(query.has("speech_diagnostics"), false);
    assert.equal(attempt.headers.get("authorization"), "Bearer k");
    assert.match(attempt.headers.get("user-agent") ?? "", /realtime-avatar-sdk\//);
    assert.equal(attempt.headers.get("idempotency-key"), null);
  }
  assert.equal(new URL(attempts[0]!.url).searchParams.get("limit"), "200", "the server owns the page cap");
});

const speechSchema = listUsageSessionsResponseSchema.shape.data.element.shape.speechDiagnostics.unwrap();
const availableSpeechSchema = speechSchema.options[0];
const unavailableSpeechSchema = speechSchema.options[1];
const LATENCY_STATS = { count: 4, p50: 120.5, p90: 240, max: 300 };
const AVAILABLE_SPEECH = {
  status: "available", sourceRole: "dialogue",
  latency_ms: { e2e: LATENCY_STATS, interrupt_stop: { ...LATENCY_STATS, count: 1, p50: 0, p90: 0, max: 0 } },
  coverage: { first_at: "2026-08-01T10:00:00", last_at: "2026-08-01T10:01:02Z", lines: 8 },
} satisfies Extract<NonNullable<UsageSession["speechDiagnostics"]>, { status: "available" }>;

function speechPage(speechDiagnostics: unknown) {
  return { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, speechDiagnostics }] };
}

test("usage schema input, output and SDK page retain the exact canonical diagnostics types", () => {
  type WirePage = components["schemas"]["ListUsageSessionsResponse"];
  const exact: [
    Accepts<z.output<typeof listUsageSessionsResponseSchema>, WirePage>,
    Accepts<WirePage, z.input<typeof listUsageSessionsResponseSchema>>,
    Equal<z.input<typeof listUsageSessionsResponseSchema>, z.output<typeof listUsageSessionsResponseSchema>>,
    Equal<UsageSession, z.output<typeof listUsageSessionsResponseSchema>["data"][number]>,
    Equal<UsageSessionPage["sessions"][number]["speechDiagnostics"], UsageSession["speechDiagnostics"]>,
  ] = [true, true, true, true, true];
  assert.ok(exact.every(Boolean));
  const compileOnly = (unknownValue: unknown) => {
    const input = (value: z.input<typeof listUsageSessionsResponseSchema>) => value;
    const options = (value: ListSessionsOptions) => value;
    // @ts-expect-error unknown decoded JSON is not a usage page
    input(unknownValue);
    // @ts-expect-error diagnostics opt-in is a product boolean, not the wire literal
    options({ speechDiagnostics: "1" });
    // @ts-expect-error callers cannot override authorization or general headers
    options({ headers: { authorization: "Bearer other" } });
    const row = input(USAGE_PAGE).data[0];
    // @ts-expect-error unknown legs cannot enter the canonical finite record
    row.speechDiagnostics = { ...AVAILABLE_SPEECH, latency_ms: { unknown_leg: LATENCY_STATS } };
    const available = (value: z.input<typeof availableSpeechSchema>) => value;
    // @ts-expect-error p50 remains numeric
    available({ ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, p50: "120" } } });
    // @ts-expect-error unknown legs are not part of the finite record input
    available({ ...AVAILABLE_SPEECH, latency_ms: { unknown_leg: LATENCY_STATS } });
    // @ts-expect-error unknown values cannot become typed diagnostics
    available(unknownValue);
    const session = (value: UsageSession) => value;
    // @ts-expect-error public SDK consumers cannot supply unknown latency legs
    session({ ...USAGE_SESSION, speechDiagnostics: { ...AVAILABLE_SPEECH, latency_ms: { unknown_leg: LATENCY_STATS } } });
    // @ts-expect-error unknown decoded rows must cross the runtime boundary first
    session(unknownValue);
  };
  void compileOnly;
});

test("speech diagnostics preserves every canonical latency leg without pooling or rounding", async () => {
  // Every leg family is an enum since the platform added barge_in beside interrupt_stop (spec 0.41.0).
  const keys = availableSpeechSchema.shape.latency_ms.keyType.options.flatMap(key => key.options);
  const diagnostics = {
    ...AVAILABLE_SPEECH,
    latency_ms: Object.fromEntries(keys.map((key, index) => [key, { ...LATENCY_STATS, p50: index + 0.25 }])),
  };
  const { fetchImpl } = scripted([{ body: speechPage(diagnostics) }]);
  const page = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions({ speechDiagnostics: true });
  assert.deepEqual(page.sessions[0]?.speechDiagnostics, diagnostics);
  assert.deepEqual(Object.keys(diagnostics.latency_ms), keys);
});

test("speech diagnostics preserves gaps, nullable log coverage and old-server absence", async () => {
  const partial = { ...AVAILABLE_SPEECH, latency_ms: { e2e: LATENCY_STATS }, coverage: { first_at: null, last_at: null, lines: 0 } };
  const { fetchImpl } = scripted([{ body: speechPage(partial) }, { body: USAGE_PAGE }]);
  const client = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const diagnostic = (await client.listSessions({ speechDiagnostics: true })).sessions[0]?.speechDiagnostics;
  assert.deepEqual(diagnostic, partial);
  if (diagnostic?.status === "available") {
    assert.equal(Object.hasOwn(diagnostic.latency_ms, "tts"), false);
    assert.equal(Object.hasOwn(diagnostic.latency_ms, "interrupt_stop"), false);
  }
  const old = (await client.listSessions({ speechDiagnostics: true })).sessions[0];
  assert.ok(old);
  assert.equal(Object.hasOwn(old, "speechDiagnostics"), false);
});

for (const reason of unavailableSpeechSchema.shape.reason.options) {
  test(`speech diagnostics preserves explicit unavailable reason ${reason}`, async () => {
    const diagnostics = { status: "unavailable", reason } as const;
    const { fetchImpl } = scripted([{ body: speechPage(diagnostics) }]);
    const page = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions({ speechDiagnostics: true });
    assert.deepEqual(page.sessions[0]?.speechDiagnostics, diagnostics);
  });
}

for (const [name, diagnostics] of [
  ["null diagnostics", null],
  ["unknown status", { ...AVAILABLE_SPEECH, status: "healthy" }],
  ["wrong source", { ...AVAILABLE_SPEECH, sourceRole: "browser" }],
  ["missing source", { status: "available", latency_ms: {}, coverage: AVAILABLE_SPEECH.coverage }],
  ["missing latency", { status: "available", sourceRole: "dialogue", coverage: AVAILABLE_SPEECH.coverage }],
  ["missing coverage", { status: "available", sourceRole: "dialogue", latency_ms: {} }],
  ["unknown leg", { ...AVAILABLE_SPEECH, latency_ms: { unknown_leg: LATENCY_STATS } }],
  ["string p50", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, p50: "120" } } }],
  ["credential-shaped invalid measurement", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, p50: "secret-api-token" } } }],
  ["string p90", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, p90: "240" } } }],
  ["null max", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, max: null } } }],
  ["fractional count", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, count: 0.5 } } }],
  ["zero measured count", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, count: 0 } } }],
  ["negative measured count", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, count: -1 } } }],
  ["negative latency", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, p50: -1 } } }],
  ["missing count", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { p50: 1, p90: 2, max: 3 } } }],
  ["unsafe count", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, count: Number.MAX_SAFE_INTEGER + 1 } } }],
  ["extra statistic", { ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, average: 100 } } }],
  ["invalid first timestamp", { ...AVAILABLE_SPEECH, coverage: { ...AVAILABLE_SPEECH.coverage, first_at: "2026-02-30T10:00:00Z" } }],
  ["invalid last timestamp", { ...AVAILABLE_SPEECH, coverage: { ...AVAILABLE_SPEECH.coverage, last_at: "yesterday" } }],
  ["fractional coverage", { ...AVAILABLE_SPEECH, coverage: { ...AVAILABLE_SPEECH.coverage, lines: 0.5 } }],
  ["extra coverage", { ...AVAILABLE_SPEECH, coverage: { ...AVAILABLE_SPEECH.coverage, raw: "private-log" } }],
  ["raw logs", { ...AVAILABLE_SPEECH, logs: ["private-log"] }],
  ["warnings", { ...AVAILABLE_SPEECH, warnings: ["private-warning"] }],
  ["unknown unavailable reason", { status: "unavailable", reason: "healthy" }],
  ["missing unavailable reason", { status: "unavailable" }],
  ["unavailable measurements", { status: "unavailable", reason: "missing", latency_ms: {} }],
  ["mixed union branches", { ...AVAILABLE_SPEECH, reason: "missing" }],
] as const) {
  test(`speech diagnostics rejects ${name} at the real HTTP boundary`, async () => {
    const { fetchImpl } = scripted([{ body: speechPage(diagnostics) }]);
    await assert.rejects(new RealtimeAvatar({ apiKey: "secret-api-token", fetch: fetchImpl }).listSessions({ speechDiagnostics: true }),
      (error: unknown) => {
        assert.ok(error instanceof RealtimeAvatarError);
        assert.match(error.message, /usage sessions.*contract/i);
        assert.doesNotMatch(String(error), /secret-api-token|private-log|private-warning/);
        return true;
      });
  });
}

for (const value of [NaN, Infinity, -Infinity]) {
  test(`speech diagnostics refuses nonfinite latency ${String(value)}`, () => {
    assert.equal(listUsageSessionsResponseSchema.safeParse(speechPage({
      ...AVAILABLE_SPEECH, latency_ms: { e2e: { ...LATENCY_STATS, p50: value } },
    })).success, false);
  });
}

test("speech diagnostics opt-in survives every iterator page without query or body leakage", async () => {
  const { attempts, fetchImpl } = scripted([
    { body: { ...speechPage(AVAILABLE_SPEECH), nextCursor: "page+/=?" } },
    { body: speechPage({ status: "unavailable", reason: "missing" }) },
  ]);
  const seen = [];
  for await (const session of new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).iterateSessions({
    speechDiagnostics: true, from: USAGE_PAGE.from, to: USAGE_PAGE.to, endUserId: "u_42", limit: 200,
  })) seen.push(session.speechDiagnostics);
  assert.deepEqual(seen, [AVAILABLE_SPEECH, { status: "unavailable", reason: "missing" }]);
  assert.equal(attempts.length, 2);
  for (const attempt of attempts) {
    assert.equal(attempt.headers.get("X-RTA-Speech-Diagnostics"), "1");
    const query = new URL(attempt.url).searchParams;
    assert.deepEqual([...query.keys()].sort(), attempt === attempts[0]
      ? ["endUserId", "from", "limit", "to"] : ["cursor", "endUserId", "from", "limit", "to"]);
    assert.equal(query.get("limit"), "200");
    assert.equal(attempt.body, undefined);
  }
  assert.equal(new URL(attempts[1]!.url).searchParams.get("cursor"), "page+/=?");
});

test("listSessions returns when each session ran, how long, and what it cost", async () => {
  const { attempts, fetchImpl } = scripted([{ body: USAGE_PAGE }]);

  const page = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl })
    .listSessions({ from: "2026-07-11T00:00:00Z", limit: 50 });

  assert.equal(page.sessions.length, 1);
  const s = page.sessions[0];
  assert.ok(s);
  assert.equal(s.activeSeconds, 61.5);     // seconds — never rounded up to a minute
  assert.equal(s.billedCreditMicros, 2500);
  // Your own metadata comes back, so you can tell WHICH of your users this was.
  assert.deepEqual(s.metadata, { userId: "u_42" });
  assert.match(attempts[0]?.headers.get("user-agent") ?? "", /realtime-avatar-sdk\//);
});

for (const [name, body] of [
  ["missing page", null],
  ["missing page data", { nextCursor: null, from: USAGE_PAGE.from, to: USAGE_PAGE.to }],
  ["missing page window", { data: [], nextCursor: null }],
  ["missing row fields", { ...USAGE_PAGE, data: [{ sessionId: USAGE_SESSION.sessionId }] }],
  ["non-object row", { ...USAGE_PAGE, data: [null] }],
  ["invalid status", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, status: "finished" }] }],
  ["string duration", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, activeSeconds: "61.5" }] }],
  ["negative duration", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, activeSeconds: -1 }] }],
  ["string cost", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, billedCreditMicros: "2500" }] }],
  ["fractional cost", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, billedCreditMicros: 0.5 }] }],
  ["unsafe cost", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, billedCreditMicros: Number.MAX_SAFE_INTEGER + 1 }] }],
  ["negative cost", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, billedCreditMicros: -1 }] }],
  ["array metadata", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, metadata: [] }] }],
  ["invalid release evidence", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, releaseIdentity: {} }] }],
  ["invalid cursor", { ...USAGE_PAGE, nextCursor: 1 }],
  ["invalid window date", { ...USAGE_PAGE, from: "2026-02-30T00:00:00Z" }],
  ["unknown page field", { ...USAGE_PAGE, extra: true }],
  ["unknown row field", { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, extra: true }] }],
] as const) {
  test(`listSessions rejects ${name} at the HTTP boundary`, async () => {
    const { attempts, fetchImpl } = scripted([{ body }]);
    await assert.rejects(new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions(),
      (error: unknown) => {
        assert.ok(error instanceof RealtimeAvatarError);
        assert.match(error.message, /usage sessions.*contract/i);
        assert.equal(error.cause, undefined);
        assert.equal(Object.hasOwn(error, "value"), false);
        assert.equal(Object.hasOwn(error, "issues"), false);
        return true;
      });
    assert.equal(attempts.length, 1);
  });
}

test("listSessions sanitizes malformed successful JSON through the public error hierarchy", async () => {
  const fetchImpl: typeof fetch = async () => new Response("private-json-response-sentinel", { headers: { "content-type": "application/json" } });
  const client = new RealtimeAvatar({ apiKey: "private-key-sentinel", fetch: fetchImpl });
  for (const read of [() => client.listSessions(), () => client.iterateSessions().next()]) {
    await assert.rejects(read(), (error: unknown) => {
      assert.ok(error instanceof RealtimeAvatarError);
      assert.doesNotMatch(`${error}\n${error.stack}\n${JSON.stringify(error)}`, /private-json-response-sentinel|private-key-sentinel/);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test("listSessions preserves every own arbitrary metadata key without prototype mutation", async () => {
  const metadata: unknown = JSON.parse('{"__proto__":{"private":"value"},"constructor":"own-value","nested":{"__proto__":"nested-value"}}');
  const { fetchImpl } = scripted([{ body: { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, metadata }] } }]);
  const [session] = (await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions()).sessions;
  assert.ok(session);
  assert.deepEqual(session.metadata, metadata);
  assert.equal(Object.hasOwn(session.metadata, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(session.metadata), Object.prototype);
  assert.equal(Object.hasOwn({}, "private"), false);
});

test("listSessions retains optional release evidence and open metadata without stripping", async () => {
  const session = {
    ...USAGE_SESSION,
    releaseIdentity: {
      deploymentId: "deployment-1", workerRevision: "a".repeat(40),
      provenance: {
        deploymentSource: "cloudflare-worker-version", workerSource: "authenticated-worker-heartbeat",
        workerId: "worker-1", podStartedAtMs: 1_700_000_000_000,
        workerObservedAt: "2026-08-01T12:00:00+02:00",
      },
    },
    metadata: { user_id: "u_42", nested: { values: [1, true, null, { other: "value" }] } },
  } satisfies components["schemas"]["ListUsageSessionsResponse"]["data"][number];
  const { fetchImpl } = scripted([{ body: { ...USAGE_PAGE, data: [session] } }]);
  const page = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions();
  assert.deepEqual(page, {
    sessions: [session], nextCursor: USAGE_PAGE.nextCursor, from: USAGE_PAGE.from, to: USAGE_PAGE.to,
  });
});

test("listSessions preserves explicit nulls for unsettled sessions and an empty last page", async () => {
  const session = {
    ...USAGE_SESSION, avatarId: null, avatarName: null, status: "started",
    startedAt: null, endedAt: null, activeSeconds: null, billedCreditMicros: null,
    releaseIdentity: {
      deploymentId: null, workerRevision: null,
      provenance: {
        deploymentSource: "cloudflare-worker-version", workerSource: null,
        workerId: null, podStartedAtMs: null, workerObservedAt: null,
      },
    },
  } satisfies components["schemas"]["ListUsageSessionsResponse"]["data"][number];
  const { fetchImpl } = scripted([
    { body: { ...USAGE_PAGE, data: [session] } },
    { body: { ...USAGE_PAGE, data: [] } },
  ]);
  const client = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  assert.deepEqual((await client.listSessions()).sessions, [session]);
  assert.deepEqual(await client.listSessions(), {
    sessions: [], nextCursor: null, from: USAGE_PAGE.from, to: USAGE_PAGE.to,
  });
});

test("iterateSessions follows the cursor to the end, exactly once each", async () => {
  const row = (id: string) => ({ ...USAGE_SESSION, sessionId: id });
  const { attempts, fetchImpl } = scripted([
    { body: { ...USAGE_PAGE, data: [row("session-a"), row("session-b")], nextCursor: "cur1" } },
    { body: { ...USAGE_PAGE, data: [row("session-c")] } },
  ]);

  const seen: string[] = [];
  for await (const s of new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).iterateSessions()) {
    seen.push(s.sessionId);
  }
  assert.deepEqual(seen, ["session-a", "session-b", "session-c"]);
  assert.equal(attempts.length, 2);
  assert.match(attempts[1]?.url ?? "", /cursor=cur1/);
});

test("iterateSessions rejects a malformed later page without manufacturing a session", async () => {
  const { fetchImpl } = scripted([
    { body: { ...USAGE_PAGE, nextCursor: "next-page" } },
    { body: { ...USAGE_PAGE, data: [{ ...USAGE_SESSION, status: "finished" }] } },
  ]);
  const sessions = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).iterateSessions();
  assert.deepEqual(await sessions.next(), { value: USAGE_SESSION, done: false });
  await assert.rejects(sessions.next(), RealtimeAvatarError);
});

test("iterateSessions passes duplicate cursors through unchanged", async () => {
  const { attempts, fetchImpl } = scripted([
    { body: { ...USAGE_PAGE, nextCursor: "same+/=?" } },
    { body: { ...USAGE_PAGE, nextCursor: "same+/=?" } },
    { body: USAGE_PAGE },
  ]);
  const seen = [];
  for await (const session of new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).iterateSessions({ cursor: "initial" })) {
    seen.push(session.sessionId);
  }
  assert.deepEqual(seen, Array(3).fill(USAGE_SESSION.sessionId));
  assert.deepEqual(attempts.map(attempt => new URL(attempt.url).searchParams.get("cursor")),
    ["initial", "same+/=?", "same+/=?"]);
});

test("endUserId narrows to one of YOUR users", async () => {
  const { attempts, fetchImpl } = scripted([{ body: { ...USAGE_PAGE, data: [] } }]);
  await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions({ endUserId: "u_42" });
  assert.match(attempts[0]?.url ?? "", /endUserId=u_42/);
});

test("an untagged session still bills, it just has no user on it", async () => {
  // Tagging is opt-in. The row must come back complete either way, or "billing by session"
  // would quietly depend on remembering to set metadata.
  const { fetchImpl } = scripted([{ body: { ...USAGE_PAGE, data: [{
    ...USAGE_SESSION, avatarId: null, avatarName: null, metadata: {},
  }] } }]);
  const page = await new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl }).listSessions();
  const s = page.sessions[0];
  assert.ok(s);
  assert.deepEqual(s.metadata, {});
  assert.equal(s.activeSeconds, 61.5);
  assert.equal(s.billedCreditMicros, 2500);
});

test("updateAvatar PATCHes the curated patch and returns the avatar", async () => {
  const { seen, fetchImpl } = stub({
    body: { id: "ava_1", displayName: "Rin", sourceKind: "video", status: "ready", defaultVoiceId: "v2" },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const avatar = await rta.updateAvatar("ava_1", { defaultVoiceId: "v2" });
  assert.equal(seen.method, "PATCH");
  assert.ok(seen.url?.endsWith("/avatars/ava_1"));
  assert.deepEqual(seen.body, { defaultVoiceId: "v2" });
  assert.equal(avatar.defaultVoiceId, "v2");
});

test("swapSource sends ONLY the swap fields — the platform refuses them beside any other", async () => {
  const { seen, fetchImpl } = stub({
    body: {
      id: "ava_1", displayName: "Rin", sourceKind: "video", status: "ready",
      defaultVoiceId: null, sourceAssetId: "ast_old", error: null,
    },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const avatar = await rta.swapSource("ava_1", { sourceAssetId: "ast_new", anchorTimeMs: 1200 });
  assert.equal(seen.method, "PATCH");
  assert.ok(seen.url?.endsWith("/avatars/ava_1"));
  assert.deepEqual(seen.body, { sourceAssetId: "ast_new", anchorTimeMs: 1200 });
  // Accepted, not applied: the avatar still reads as the generation it is SERVING.
  assert.equal(avatar.sourceAssetId, "ast_old");
  assert.equal(avatar.status, "ready");
});

test("swapSource omits anchorTimeMs entirely when it was not asked for", async () => {
  const { seen, fetchImpl } = stub({
    body: { id: "ava_1", displayName: "Rin", sourceKind: "video", status: "ready", defaultVoiceId: null },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.swapSource("ava_1", { sourceAssetId: "ast_new" });
  assert.deepEqual(seen.body, { sourceAssetId: "ast_new" });
});

test("retimeAnchor moves the frame without naming a source", async () => {
  const { seen, fetchImpl } = stub({
    body: { id: "ava_1", displayName: "Rin", sourceKind: "video", status: "ready", defaultVoiceId: null },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.retimeAnchor("ava_1", 2000);
  assert.equal(seen.method, "PATCH");
  assert.deepEqual(seen.body, { anchorTimeMs: 2000 });
});

test("a failed swap reads as a READY avatar carrying the reason — the only channel it has", async () => {
  const { fetchImpl } = stub({
    body: {
      id: "ava_1", displayName: "Rin", sourceKind: "video", status: "ready", defaultVoiceId: null,
      sourceAssetId: "ast_old", error: "source swap rejected: never returns to rest",
    },
  });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  const avatar = await rta.getAvatar("ava_1");
  // Polling for `status === "failed"` would MISS this — she is still serving.
  assert.equal(avatar.status, "ready");
  assert.match(avatar.error ?? "", /never returns to rest/);
  assert.equal(avatar.sourceAssetId, "ast_old");
});

test("deleteAvatar sends DELETE, and a refusal throws like any other", async () => {
  const { seen, fetchImpl } = stub({ body: { ok: true } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: fetchImpl });
  await rta.deleteAvatar("ava_9");
  assert.equal(seen.method, "DELETE");
  assert.ok(seen.url?.endsWith("/avatars/ava_9"));

  const denied = stub({ status: 403, body: { code: "missing_scope" } });
  const rta2 = new RealtimeAvatar({ apiKey: "k", fetch: denied.fetchImpl, maxRetries: 0 });
  await assert.rejects(rta2.deleteAvatar("ava_9"), (err: unknown) => {
    assert.ok(err instanceof RealtimeAvatarHttpError);
    assert.equal(err.status, 403);
    return true;
  });
});

test("createAvatar forwards settings and metadata only when given", async () => {
  const bare = stub({ body: { id: "ava_1" } });
  const rta = new RealtimeAvatar({ apiKey: "k", fetch: bare.fetchImpl });
  await rta.createAvatar({ displayName: "Rin", sourceKind: "video", sourceAssetId: "as_1" });
  assert.ok(!("settings" in (bare.seen.body ?? {})));
  assert.ok(!("metadata" in (bare.seen.body ?? {})));

  const extras = stub({ body: { id: "ava_1" } });
  const rta2 = new RealtimeAvatar({ apiKey: "k", fetch: extras.fetchImpl });
  await rta2.createAvatar({
    displayName: "Rin",
    sourceKind: "video",
    sourceAssetId: "as_1",
    settings: { persona: "warm, specific" },
    metadata: { characterId: "c1" },
  });
  assert.deepEqual(extras.seen.body?.settings, { persona: "warm, specific" });
  assert.deepEqual(extras.seen.body?.metadata, { characterId: "c1" });
});

test("the default fetch survives a this-sensitive global (workerd)", async (t) => {
  // workerd's fetch throws "Illegal invocation" when called with any `this` other than
  // the global — which is exactly what a stored bare reference invoked as
  // `this.#fetch(...)` does. Replay that contract here so the default path can never
  // regress into it.
  const original = globalThis.fetch;
  globalThis.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
    if (this !== globalThis && this !== undefined) {
      throw new TypeError("Illegal invocation: function called with incorrect `this` reference");
    }
    void args;
    return Promise.resolve(
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  } as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  const rta = new RealtimeAvatar({ apiKey: "k", maxRetries: 0 });
  assert.deepEqual(await rta.listAvatars(), []);
});
