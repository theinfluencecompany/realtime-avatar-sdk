import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import * as server from "../../sdk-server/src/index.ts";
import { liveKitSessionGrantSchema, capacityBusyResponseSchema } from "../../client/src/wire.ts";
import { proxyConnectRequestSchema, proxyEndRequestSchema } from "../../client/src/proxy-route.ts";
import type { components } from "../src/generated/openapi.ts";
import { avatarResponseSchema } from "../src/generated/avatar.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const exactAvatarOutput: Equal<z.output<typeof avatarResponseSchema>, components["schemas"]["Avatar"]> = true;
void exactAvatarOutput;

const voice = { provider: "fish", voice_id: "voice_anima", model: "s2-pro" } as const;
const avatar: components["schemas"]["Avatar"] = {
  id: "av_anima_123", tenantId: "tenant_123", displayName: "Rin", renderer: "anima",
  sourceKind: "image", modelId: "realtime-avatar-live-v1", sourceAssetId: null,
  status: "ready", error: null, idleVideoStatus: "none", defaultVoiceId: "voice_anima",
  llm: null, createdAt: "2026-11-09T00:00:00Z", updatedAt: "2026-11-09T00:00:00Z",
};

function mock(response: unknown = avatar) {
  const requests: { url: string; method: string | undefined; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.ok(typeof init?.body === "string");
    const body: unknown = JSON.parse(init.body);
    requests.push({ url: String(url), method: init.method, body });
    return Response.json(response);
  };
  return { requests, client: new server.RealtimeAvatar({ apiKey: "test", fetch: fetchImpl }) };
}

test("Anima registration posts only its identity and explicit voice, then returns the full parsed avatar", async () => {
  const { client, requests } = mock();
  const created = await client.createAnimaAvatar({ displayName: "Rin", voice });
  assert.deepEqual(requests, [{
    url: "https://realtimeavatar.ai/api/v1/avatars", method: "POST",
    body: { displayName: "Rin", renderer: "anima", sourceKind: "image", voice: { voice } },
  }]);
  assert.deepEqual(created, avatar);
  assert.equal(created.id, "av_anima_123");
  assert.equal(created.renderer, "anima");
  const canonical: components["schemas"]["Avatar"] = created;
  void canonical;
});

test("Anima registration forwards provided settings and metadata without manufacturing assets", async () => {
  const { client, requests } = mock();
  const input = { displayName: "Rin", voice: { provider: "cartesia", voice_id: "voice_rin" } as const,
    settings: { rig: "rin-v1", nested: { visible: true } }, metadata: { characterId: "char_1" } };
  await client.createAnimaAvatar(input);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.body, { ...input, renderer: "anima", sourceKind: "image", voice: { voice: input.voice } });
});

test("Anima registration and update forward native anima player spec and return parsed anima spec", async () => {
  const anima = { playerUrl: "https://anima.example.com/talk/engine/?character=yinfeng", characterId: "yinfeng" };
  const { client, requests } = mock({ ...avatar, anima });
  const created = await client.createAnimaAvatar({ displayName: "Rin", voice, anima });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.body, { displayName: "Rin", anima, renderer: "anima", sourceKind: "image", voice: { voice } });
  assert.deepEqual(created.anima, anima);
  const updated = await client.updateAvatar(avatar.id, { anima });
  assert.deepEqual(updated.anima, anima);
});

test("Anima registration rejects source controls and malformed or automatic voices before network I/O", async () => {
  const { client, requests } = mock();
  const input = { displayName: "Rin", voice };
  for (const extra of [
    { sourceAssetId: "asset_123" }, { sourceKind: "video" }, { sourceKind: "image" },
    { renderer: "video" }, { motionPrompt: "blink" }, { imageUrl: "https://example.com/portrait.png" },
    { defaultVoiceId: "voice_123" }, { modelId: "realtime-avatar-video-v1" },
  ]) {
    await assert.rejects(client.createAnimaAvatar({ ...input, ...extra }), z.ZodError);
  }
  // @ts-expect-error explicit voice is mandatory
  await assert.rejects(client.createAnimaAvatar({ displayName: "Rin" }), z.ZodError);
  // @ts-expect-error automatic casting is not a Anima voice
  await assert.rejects(client.createAnimaAvatar({ displayName: "Rin", voice: { auto_description: "warm" } }), z.ZodError);
  // @ts-expect-error provider vocabulary comes from the canonical creation request
  await assert.rejects(client.createAnimaAvatar({ displayName: "Rin", voice: { provider: "unknown", voice_id: "voice" } }), z.ZodError);
  for (const invalid of [
    { ...input, displayName: "" }, { ...input, voice: { ...voice, voice_id: "" } },
    { ...input, voice: { ...voice, speed: 3 } }, { ...input, voice: { ...voice, auto_description: "warm" } },
  ]) await assert.rejects(client.createAnimaAvatar(invalid), z.ZodError);
  assert.equal(requests.length, 0);
  const compileOnly = () => {
    // @ts-expect-error source assets cannot accompany Anima registration
    void client.createAnimaAvatar({ ...input, sourceAssetId: "asset_123" });
    // @ts-expect-error the helper owns the renderer selection
    void client.createAnimaAvatar({ ...input, renderer: "video" });
    // @ts-expect-error image URLs cannot trigger hidden staging
    void client.createAnimaAvatar({ ...input, imageUrl: "https://example.com/portrait.png" });
  };
  void compileOnly;
});

test("Anima registration validates the entire response rather than coercing a partial legacy avatar", async () => {
  for (const response of [
    { id: "av_anima_123", renderer: "anima" }, { ...avatar, id: 123 },
    { ...avatar, renderer: "unexpected" }, { ...avatar, renderer: undefined },
    { ...avatar, tenantId: 123 }, { ...avatar, llm: { provider: "unknown" } },
    { ...avatar, createdAt: 123 }, { ...avatar, status: "invented" }, null,
  ]) {
    const { client } = mock(response);
    await assert.rejects(client.createAnimaAvatar({ displayName: "Rin", voice }), server.RealtimeAvatarError);
  }
});

test("legacy avatar reads preserve renderer and default old responses to video", async () => {
  for (const renderer of ["anima", "video", undefined] as const) {
    const fetchImpl: typeof fetch = async () => Response.json({ ...avatar, renderer });
    const client = new server.RealtimeAvatar({ apiKey: "test", fetch: fetchImpl });
    assert.equal((await client.getAvatar(avatar.id)).renderer, renderer ?? "video");
  }
});

test("the retired live2d renderer name is refused, not aliased to anima", async () => {
  const fetchImpl: typeof fetch = async () => Response.json({ ...avatar, renderer: "live2d" });
  const client = new server.RealtimeAvatar({ apiKey: "test", fetch: fetchImpl });
  await assert.rejects(client.getAvatar(avatar.id), z.ZodError);
  assert.equal("createLive2dAvatar" in client, false);
});

test("unified createAvatar supports video from imageUrl through one method", async () => {
  const requests: { url: string; method: string | undefined; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.ok(typeof init?.body === "string");
    const body: unknown = JSON.parse(init.body);
    requests.push({ url: String(url), method: init.method, body });
    if (String(url).endsWith("/assets/remote")) {
      return Response.json({ id: "ast_portrait_1", kind: "image", publicUrl: "https://cdn.example.com/p.png", status: "ready" });
    }
    return Response.json({
      ...avatar,
      id: "av_video_123",
      renderer: "video",
      sourceKind: "image",
      sourceAssetId: "ast_portrait_1",
      status: "preprocessing",
      idleVideoStatus: "queued",
    });
  };
  const client = new server.RealtimeAvatar({ apiKey: "test", fetch: fetchImpl });
  const created = await client.createAvatar({
    displayName: "Rin",
    imageUrl: "https://example.com/rin.png",
    motionPrompt: "gentle breathing, slow blink",
  });
  assert.equal(created.id, "av_video_123");
  assert.equal(created.renderer, "video");
  assert.deepEqual(requests, [
    {
      url: "https://realtimeavatar.ai/api/v1/assets/remote",
      method: "POST",
      body: { kind: "image", remoteUrl: "https://example.com/rin.png" },
    },
    {
      url: "https://realtimeavatar.ai/api/v1/avatars",
      method: "POST",
      body: {
        displayName: "Rin",
        sourceKind: "image",
        sourceAssetId: "ast_portrait_1",
        motionPrompt: "gentle breathing, slow blink",
      },
    },
  ]);
});

test("unified createAvatar supports Anima video body with motionPrompt and clip library while keeping wire anima strict", async () => {
  const playerUrl = "https://anima.example.com/talk/engine/?character=yinfeng";
  const { client, requests } = mock({ ...avatar, anima: { playerUrl, characterId: "yinfeng" } });

  const withVideoBodyMotion = await client.createAvatar({
    displayName: "Yinfeng",
    renderer: "anima",
    voice,
    motionPrompt: "  gentle natural breathing, relaxed shoulders  ",
    anima: {
      playerUrl,
      characterId: "yinfeng",
      body: "video",
      clips: {
        listen_nod: { source: { motionPrompt: "  attentive slow nod  ", durationSeconds: 5 } },
        wave_hi: { source: { motionPrompt: "raises one hand to wave warmly, then lowers back to rest", durationSeconds: 6 } },
        idle_sway: { source: { assetId: "ast_body_sway" } },
      },
      idle: { clips: ["idle_sway"], weight: 0.4 },
      on: { userSpeechStarted: { clips: ["listen_nod"] } },
      actions: {
        wave: { description: "  Warm greeting wave  ", clips: ["wave_hi"] },
      },
    },
    settings: { locale: "zh", anima: { custom: true } },
    metadata: { characterId: "yinfeng" },
  });
  assert.deepEqual(withVideoBodyMotion.anima, { playerUrl, characterId: "yinfeng" });
  assert.deepEqual(requests[0]?.body, {
    displayName: "Yinfeng",
    renderer: "anima",
    sourceKind: "image",
    voice: { voice },
    anima: { playerUrl, characterId: "yinfeng" },
    settings: {
      locale: "zh",
      anima: {
        custom: true,
        body: "video",
        motionPrompt: "gentle natural breathing, relaxed shoulders",
        motion: {
          clips: {
            listen_nod: { source: { motionPrompt: "attentive slow nod", durationSeconds: 5 } },
            wave_hi: { source: { motionPrompt: "raises one hand to wave warmly, then lowers back to rest", durationSeconds: 6 } },
            idle_sway: { source: { assetId: "ast_body_sway" } },
          },
          idle: { clips: ["idle_sway"], weight: 0.4 },
          on: { userSpeechStarted: { clips: ["listen_nod"] } },
          actions: {
            wave: { description: "Warm greeting wave", clips: ["wave_hi"] },
          },
        },
      },
    },
    metadata: { characterId: "yinfeng" },
  });

  const videoBodyPromptOnly = await client.createAvatar({
    displayName: "Yinfeng Draft",
    renderer: "anima",
    voice,
    motionPrompt: "calm resting posture, soft breathing",
    anima: { body: "video" },
  });
  assert.equal(videoBodyPromptOnly.renderer, "anima");
  assert.deepEqual(requests[1]?.body, {
    displayName: "Yinfeng Draft",
    renderer: "anima",
    sourceKind: "image",
    voice: { voice },
    settings: {
      anima: {
        body: "video",
        motionPrompt: "calm resting posture, soft breathing",
      },
    },
  });
  assert.equal("anima" in (requests[1]?.body as Record<string, unknown>), false);
  assert.equal("motionPrompt" in (requests[1]?.body as Record<string, unknown>), false);

  const withRigBodyOnly = await client.createAvatar({
    displayName: "Rin",
    renderer: "anima",
    voice,
    anima: { body: "rig" },
  });
  assert.equal(withRigBodyOnly.renderer, "anima");
  assert.deepEqual(requests[2]?.body, {
    displayName: "Rin",
    renderer: "anima",
    sourceKind: "image",
    voice: { voice },
    settings: { anima: { body: "rig" } },
  });
  assert.equal("anima" in (requests[2]?.body as Record<string, unknown>), false);
});

test("unified createAvatar rejects invalid Anima body modes, rig motion prompts/clips, broken clip libraries, and cross-renderer fields before network I/O", async () => {
  const { client, requests } = mock();
  const protoClips = JSON.parse('{"__proto__":{"source":{"motionPrompt":"gentle sway"}}}');
  for (const invalid of [
    { displayName: "Rin", renderer: "anima", voice, anima: { body: "3d" } },
    { displayName: "Rin", renderer: "anima", voice, anima: { characterId: "yinfeng" } },
    { displayName: "Rin", renderer: "anima", voice, anima: { characterId: "yinfeng", body: "video" } },
    { displayName: "Rin", renderer: "anima", voice, anima: {} },
    { displayName: "Rin", renderer: "anima", voice, imageUrl: "https://example.com/rin.png" },
    { displayName: "Rin", renderer: "anima", voice, sourceAssetId: "ast_1", sourceKind: "image" },
    { displayName: "Rin", renderer: "anima", voice, motionPrompt: "blink" },
    { displayName: "Rin", renderer: "anima", voice, motionPrompt: "blink", anima: { body: "rig" } },
    { displayName: "Rin", renderer: "anima", voice, motionPrompt: "   ", anima: { body: "video" } },
    {
      displayName: "Rin",
      renderer: "anima",
      voice,
      anima: { body: "rig", clips: { wave: { source: { motionPrompt: "waves" } } } },
    },
    {
      displayName: "Rin",
      renderer: "anima",
      voice,
      anima: { body: "video", actions: { wave: { description: "wave", clips: ["wave"] } } },
    },
    {
      displayName: "Rin",
      renderer: "anima",
      voice,
      anima: { body: "video", clips: { primary: { source: { motionPrompt: "idle" } } } },
    },
    {
      displayName: "Rin",
      renderer: "anima",
      voice,
      anima: {
        body: "video",
        clips: { wave: { source: { motionPrompt: "waves", durationSeconds: 12 } } },
      },
    },
    {
      displayName: "Rin",
      renderer: "anima",
      voice,
      anima: {
        body: "video",
        clips: { wave: { source: { motionPrompt: "waves" } } },
        actions: { greet: { description: "greet", clips: ["missing_clip"] } },
      },
    },
    { displayName: "Rin", renderer: "anima", voice, anima: { body: "video", clips: protoClips } },
    { displayName: "Rin", renderer: "live2d", imageUrl: "https://example.com/rin.png" },
  ]) {
    // @ts-expect-error runtime refusal of malformed unified inputs
    await assert.rejects(client.createAvatar(invalid), z.ZodError);
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(server.ANIMA_BODY_MODES, ["rig", "video"]);
});

test("startCall surfaces typed grant.anima on CallConnection while preserving raw grant verbatim", async () => {
  const animaGrant = {
    player_url: "https://anima.example.com/talk/engine/?character=yinfeng&host=rta",
    character_id: "yinfeng",
    mouth: "v1" as const,
  };
  const grant = {
    status: "ready",
    session_id: "sess_anima_1",
    room_name: "room_anima_1",
    livekit_url: "wss://livekit.example.com",
    participant_token: "tok_123",
    participant_identity: "user_123",
    max_session_seconds: 600,
    idle_timeout_seconds: 120,
    reservation_expires_at: "2026-11-09T00:10:00Z",
    anima: animaGrant,
  };
  const { client } = mock(grant);
  const call = await client.startCall({ avatarId: avatar.id, mode: "avatar" });
  assert.equal(server.isQueued(call), false);
  if (server.isQueued(call)) return;
  assert.deepEqual(call.anima, animaGrant);
  assert.deepEqual(call.raw.anima, animaGrant);
});

test("server schemas are existing canonical instances and reject unsafe persistence/proxy fixtures", () => {
  assert.equal(server.liveKitSessionGrantSchema, liveKitSessionGrantSchema);
  assert.equal(server.capacityBusyResponseSchema, capacityBusyResponseSchema);
  assert.equal(server.proxyConnectRequestSchema, proxyConnectRequestSchema);
  assert.equal(server.proxyEndRequestSchema, proxyEndRequestSchema);
  const grant = { session_id: "session_123", room_name: "room_123", livekit_url: "wss://livekit.example.com",
    participant_token: "token", participant_identity: "user_123", reservation_expires_at: "2026-11-09T00:10:00Z" };
  assert.equal(server.liveKitSessionGrantSchema.safeParse(grant).success, true);
  assert.equal(server.liveKitSessionGrantSchema.safeParse({ ...grant, participant_token: 123 }).success, false);
  assert.equal(server.liveKitSessionGrantSchema.safeParse({ ...grant, session_id: "" }).success, false);
  assert.equal(server.proxyConnectRequestSchema.safeParse({ avatarId: "av_123", mode: "voice" }).success, true);
  assert.equal(server.proxyConnectRequestSchema.safeParse({ avatarId: 123 }).success, false);
  assert.equal(server.proxyConnectRequestSchema.safeParse({ avatarId: "av_123", mode: "unsafe" }).success, false);
  assert.deepEqual(server.proxyConnectRequestSchema.parse({ avatarId: "av_123", instructions: "untrusted" }), { avatarId: "av_123" });
  assert.equal(server.proxyEndRequestSchema.safeParse({ session_id: "session_123" }).success, true);
  assert.equal(server.proxyEndRequestSchema.safeParse({}).success, false);
  assert.equal(server.proxyEndRequestSchema.safeParse({ session_id: 123 }).success, false);
  const busy = { message: "Busy", queue_size: 1, recommended_retry_ms: 1000,
    capacity: { max_sessions: 2, worker_count: 1, active_sessions: 2, reserved_sessions: 0,
      observed_worker_active_sessions: 2, available_sessions: 0, queue_size: 1, admission_open: false,
      recommended_retry_ms: 1000, load: 1 } };
  assert.equal(server.capacityBusyResponseSchema.safeParse(busy).success, true);
  assert.equal(server.capacityBusyResponseSchema.safeParse({ ...busy, queue_size: -1 }).success, false);
  assert.equal(server.capacityBusyResponseSchema.safeParse({ ...busy, capacity: {} }).success, false);
});
