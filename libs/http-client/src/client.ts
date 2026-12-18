import {
  MUTATING,
  RETRYABLE_STATUS,
  backoffMs,
  isTransient,
  retryFits,
  newIdempotencyKey,
  pollBudget,
  sleep,
  type PollOptions,
} from "./retry.ts";
import { z } from "zod";
import { RealtimeAvatarError, RealtimeAvatarHttpError, isRequestId } from "./errors.ts";
import { clipLibraryDeclarationSchema, clipLibraryResponseSchema, clipLibraryUpdateSchema } from "./generated/clip-library-schema.ts";
import { avatarResponseSchema, createAnimaAvatarInputSchema } from "./generated/avatar.ts";
import { recordingModeSchema, recordingArtifactSchema, listRecordingsQuerySchema, listRecordingsResponseSchema, recordingAccessResponseSchema } from "./generated/recording.ts";
import { renderSchema, listRendersQuerySchema, listRendersResponseSchema, renderAccessResponseSchema } from "./generated/render.ts";
import type { ConnectionHistoryResponse } from "./generated/connection-history.ts";
import type { components, operations } from "./generated/openapi.ts";
import { liveKitSessionGrantSchema } from "../../client/src/wire.ts";
import { transcriptionToWire } from "./generated/transcription.ts";
import { contentPolicySchema } from "./generated/content-policy.ts";
import { createSpeechRequestSchema, createSpeechStreamRequestSchema, speechVoiceIdSchema, speechContentTypeSchema, readSpeechHeaders } from "./generated/speech.ts";
import { speechStreamIterator, boundedSpeechErrorResponse } from "./speech-stream.ts";
import { voiceWebhookToWire } from "./generated/voice-webhook.ts";
import { externalLlmToWire } from "./generated/external-llm.ts";
import { listUsageSessionsResponseSchema, toSessionsPage } from "./generated/usage-sessions.ts";
import {
  ANIMA_BODY_MODES,
  type AnimaVideoBodyMotion,
  type Asset,
  type ListSessionsOptions,
  type UsageSession,
  type UsageSessionPage,
  type AssetKind,
  type Avatar,
  type CreateAnimaAvatarInput,
  type CreateAnimaAvatarUnifiedInput,
  type CreateAvatarInput,
  type CreateVideoAvatarInput,
  type RegisteredAvatar,
  type AvatarSourceSwap,
  type AvatarUpdate,
  type CallMode,
  type CallPolicy,
  type ClipLibraryDeclaration,
  type ClipLibrary,
  type ClipLibraryUpdate,
  type LoopRedirect,
  type CreditBalance,
  type EndCallOptions,
  type ReleaseRequest,
  type StartCallResult,
  type ListRecordingsQuery,
  type ListRecordingsResponse,
  type RecordingArtifact,
  type RecordingAccessResponse,
  type CreateRenderInput,
  type CreateSpeechInput,
  type CreateSpeechStreamRequest,
  type SpeechStreamEvent,
  type SpeechResult,
  type ListRendersQuery,
  type ListRendersResponse,
  type Render,
  type RenderAccessResponse,
} from "./types.ts";

const animaBodyModeSchema = z.enum(ANIMA_BODY_MODES);
const animaMotionPromptSchema = z.string().trim().min(1).max(1200);
const wireAnimaShape = createAnimaAvatarInputSchema.shape.anima.unwrap().shape;
const animaSpecRawSchema = z.strictObject({
  playerUrl: wireAnimaShape.playerUrl.optional(),
  characterId: wireAnimaShape.characterId,
  body: animaBodyModeSchema.optional(),
  clips: z.unknown().optional(),
  idle: z.unknown().optional(),
  on: z.unknown().optional(),
  actions: z.unknown().optional(),
});
const createAnimaUnifiedInputSchema = z.strictObject({
  displayName: createAnimaAvatarInputSchema.shape.displayName,
  renderer: z.literal("anima"),
  settings: createAnimaAvatarInputSchema.shape.settings,
  metadata: createAnimaAvatarInputSchema.shape.metadata,
  anima: animaSpecRawSchema.optional(),
  motionPrompt: animaMotionPromptSchema.optional(),
  voice: createAnimaAvatarInputSchema.shape.voice,
}).superRefine((input, ctx) => {
  const anima = input.anima;
  if (anima !== undefined) {
    if (anima.characterId !== undefined && anima.playerUrl === undefined) {
      ctx.addIssue({ code: "custom", path: ["anima", "characterId"], message: "characterId requires playerUrl" });
    }
    if (anima.playerUrl === undefined && anima.body === undefined) {
      ctx.addIssue({ code: "custom", path: ["anima"], message: "anima requires playerUrl or body" });
    }
  }
  const isVideoBody = anima?.body === "video";
  if (input.motionPrompt !== undefined && !isVideoBody) {
    ctx.addIssue({ code: "custom", path: ["motionPrompt"], message: 'motionPrompt is only supported when anima.body is "video"' });
  }
  const hasMotionFields = anima !== undefined && (
    anima.clips !== undefined || anima.idle !== undefined || anima.on !== undefined || anima.actions !== undefined
  );
  if (hasMotionFields && !isVideoBody) {
    ctx.addIssue({ code: "custom", path: ["anima"], message: 'clips, idle, on, and actions are only supported when anima.body is "video"' });
    return;
  }
  if (hasMotionFields && anima !== undefined) {
    const checked = clipLibraryDeclarationSchema.safeParse({
      expectedRevision: 0,
      clips: anima.clips,
      ...(anima.idle !== undefined ? { idle: anima.idle } : {}),
      ...(anima.on !== undefined ? { on: anima.on } : {}),
      ...(anima.actions !== undefined ? { actions: anima.actions } : {}),
    });
    if (!checked.success) {
      for (const issue of checked.error.issues) {
        ctx.addIssue({ code: "custom", path: ["anima", ...issue.path], message: issue.message });
      }
    }
  }
});

const DEFAULT_BASE_URL = "https://realtimeavatar.ai/api/v1";
const RENDER_MISMATCH = "Render response did not match the SDK contract";
const SPEECH_MISMATCH = "Speech response did not match the SDK contract";
// SDK receive budget, matching the platform's current 24 MiB speech response cap.
// This is a local safety bound, not a generated promise about future platform limits.
const MAX_SPEECH_RESPONSE_BYTES = 24 * 1024 * 1024;

/** Must equal the version in package.json — a test asserts it, so drift fails CI. */
export const SDK_VERSION = "0.46.0";



export interface RealtimeAvatarOptions {
  /** `tic_live_…` or `tic_test_…`. Server-side only — never ship this to a browser. */
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Per-attempt timeout. Default 60s; starting a call does real work upstream. */
  timeoutMs?: number;
  /**
   * The whole request: every attempt and the backoff between them. Default unbounded, so the
   * worst case is `timeoutMs` per attempt plus up to 20s of `Retry-After` between them.
   *
   * Set it when something else is waiting on this request with a deadline of its own (a
   * browser, a serverless max duration). An attempt is cut off at the budget, and a retry is
   * started only if it can take as long as the attempt before it and still finish inside it.
   */
  totalTimeoutMs?: number;
  /**
   * Extra attempts after a transient failure. Default 2, so 3 attempts in total.
   *
   * Set 0 to disable. Every retried write carries the SAME `Idempotency-Key` — but read
   * that as a correctly-formed request, not as a guarantee: **`startCall` is not currently
   * de-duplicated on it server-side.** So a 503 that in fact started a call can, on retry,
   * start a second one and bill for both.
   *
   * If that matters more to you than recovering from a blip, pass 0 here and retry in your
   * own code where you can check first. `endCall` is genuinely idempotent and safe to retry.
   */
  maxRetries?: number;
  /** Appended to the SDK's own User-Agent. Name your app; it shows up in our logs. */
  userAgent?: string;
}

export interface StartCallOptions extends CallPolicy {
  avatarId: string;
  mode?: CallMode;
}

/**
 * The server-side client.
 *
 * Owns authentication, retry policy and the camelCase → snake_case translation, while
 * keeping connection payloads intact for relay. Streaming speech uses a maintained SSE
 * parser and the same generated boundary contracts as completed requests.
 *
 * This class must only ever run on a server. A browser holding the key could start unlimited
 * calls on your account; the constructor refuses to build in a browser-like runtime so that
 * mistake fails at the first call rather than in production.
 */
export class RealtimeAvatar {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #totalTimeoutMs: number | undefined;
  readonly #maxRetries: number;
  readonly #userAgent: string;

  constructor(options: RealtimeAvatarOptions) {
    if (typeof document !== "undefined") {
      throw new RealtimeAvatarError(
        "RealtimeAvatar is server-only — it holds your API key. Call it from your backend " +
          "and hand the browser only the connection payload it returns.",
      );
    }
    if (!options.apiKey) throw new RealtimeAvatarError("apiKey is required");
    this.#apiKey = options.apiKey;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    // workerd's fetch validates its `this`: stored bare and invoked as `this.#fetch(...)`
    // it throws "Illegal invocation" on EVERY request — in exactly the runtime our
    // `workerd` export condition advertises. Wrap rather than bind so a fetch installed
    // after construction (RN registerGlobals, instrumentation) is still honored.
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#totalTimeoutMs = options.totalTimeoutMs;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#userAgent = [`realtime-avatar-sdk/${SDK_VERSION}`, runtimeTag(), options.userAgent]
      .filter(Boolean).join(" ");
  }

  // ── calls ────────────────────────────────────────────────────────────────

  /**
   * Start a call and get back what the client needs to join.
   *
   * Returns `{ queued: true, … }` when every slot is busy — that is a normal state, not a
   * failure. Render the position and retry after `retryAfterMs`.
   *
   * Everything in `options` beyond `avatarId`/`mode` is a POLICY: it is what your server has
   * decided about this call. Never populate it from a request body.
   */
  async startCall(options: StartCallOptions): Promise<StartCallResult> {
    // `mode` selects VIDEO vs render-free — it is not a duplex switch. Both modes run the
    // same full-duplex loop: she listens the whole time she speaks and stops when you cut
    // in. Do not reintroduce a `duplex` option here; see the note on CallMode in types.ts.
    const body: Record<string, unknown> = {
      avatar_id: options.avatarId,
      mode: options.mode ?? "avatar",
      stt_mode: options.listen === false ? "off" : "server",
    };
    if (options.instructions !== undefined) body.instructions = options.instructions;
    if (options.camera !== undefined) body.camera = options.camera;
    if (options.transcription !== undefined) body.transcription = transcriptionToWire(options.transcription);
    if (options.context !== undefined) {
      body.initial_context = options.context.map((m) => ({ role: m.role, content: m.content }));
    }
    if (options.maxSeconds !== undefined) body.max_session_seconds = Math.floor(options.maxSeconds);
    if (options.voice !== undefined) body.voice = options.voice;
    if (options.voiceWebhook !== undefined) body.voice_webhook = voiceWebhookToWire(options.voiceWebhook);
    if (options.metadata !== undefined) body.client_metadata = options.metadata;
    if (options.recording !== undefined) body.recording = recordingModeSchema.parse(options.recording);
    if (options.connectionHistory !== undefined) body.connection_history = options.connectionHistory;
    if (options.contentPolicy !== undefined) body.content_policy = contentPolicySchema.parse(options.contentPolicy);
    // The grant is the gate: the worker only exposes tool registration for a session whose
    // mint carried this capability.
    if (options.clientTools) body.capabilities = ["client_tools"];
    if (options.llm !== undefined) {
      const { backend, model, ...endpoint } = options.llm;
      body.llm = (model === undefined ? { backend } : { backend, model }) satisfies NonNullable<components["schemas"]["LiveKitSessionRequest"]["llm"]>;
      body.external_llm = externalLlmToWire(endpoint);
    }
    if (options.transcript !== undefined) {
      body.transcript_webhook = { url: options.transcript.url, secret: options.transcript.secret };
    }
    if (options.video !== undefined) Object.assign(body, videoToWire(options.video));

    const response = await this.#request("POST", "/realtime/livekit/session", { json: body });

    if (response.status === 429) {
      const busy: unknown = await response.clone().json().catch(() => null);
      // A plan refusal or per-key throttle is not a capacity queue.
      if (isRecord(busy) && !("code" in busy) &&
        typeof busy.queue_size === "number" && Number.isFinite(busy.queue_size) && busy.queue_size >= 0 &&
        typeof busy.recommended_retry_ms === "number" && Number.isFinite(busy.recommended_retry_ms) && busy.recommended_retry_ms >= 0) {
        return {
          queued: true,
          position: typeof busy.queue_position === "number" ? busy.queue_position : null,
          size: busy.queue_size,
          retryAfterMs: busy.recommended_retry_ms,
          queueTicketId: typeof busy.queue_ticket_id === "string" ? busy.queue_ticket_id : null,
        };
      }
    }

    const raw = await this.#json(response);
    const grant = liveKitSessionGrantSchema.parse(raw);
    if (!isRecord(raw)) throw new RealtimeAvatarError("Invalid session grant");
    return {
      status: "ready",
      ...(grant.anima === undefined ? {} : { anima: grant.anima }),
      ...(grant.recording === undefined ? {} : { recording: grant.recording }),
      ...(grant.recording_mode === undefined ? {} : { recordingMode: grant.recording_mode }),
      ...(grant.recordings === undefined ? {} : { recordings: grant.recordings }),
      sessionId: grant.session_id,
      roomName: grant.room_name,
      livekitUrl: grant.livekit_url,
      participantToken: grant.participant_token,
      participantIdentity: grant.participant_identity,
      maxSessionSeconds: grant.max_session_seconds,
      idleTimeoutSeconds: grant.idle_timeout_seconds,
      reservationExpiresAt: grant.reservation_expires_at,
      // The parsed fields above are for YOUR logic. Relay `raw` to the client untouched:
      // the browser SDK accepts provider-issued capability fields through its passthrough
      // grant schema; forwarding verbatim preserves capabilities this wrapper does not model.
      raw,
    };
  }

  /**
   * End a call and free its slot NOW, instead of when a timeout notices.
   *
   * The slot is held from the moment `startCall` returns — **including the window before
   * your user has joined the room**. Someone who closes the tab right there leaves the call
   * running until the join timeout reclaims it. Give the page a same-origin route that calls
   * this, hit it with `navigator.sendBeacon` on `pagehide`, and the abandoned call ends the
   * moment they leave. The demo apps carry the whole pattern.
   *
   * Best-effort, like the hang-up it is: `true` when the platform acknowledged the release,
   * `false` for anything else — never a throw. Ending is idempotent (an unknown or
   * already-ended session still acks), so a pagehide beacon and a disconnect handler may
   * both fire for the same call without error. A release that is lost is a slower release,
   * not a leak — the join timeout is the backstop.
   *
   * This ends whatever the id names, so only pass ids YOUR SERVER minted — remember them at
   * `startCall` time and refuse the rest. A route that relays an arbitrary id from the
   * request body lets any visitor hang up any call on your account.
   */
  async endCall(sessionId: string, options: EndCallOptions = {}): Promise<boolean> {
    if (!sessionId) return false;
    return this.#release({ session_id: sessionId }, options);
  }

  /**
   * Give up a QUEUED call's place in line, by the `queueTicketId` that `startCall` returned.
   *
   * A queued call has no session yet, so {@link endCall} cannot reach it: the release contract
   * carries the ticket in its own field, and a ticket sent as a session id names nothing and is
   * acknowledged as an idempotent no-op. The place is then held until its TTL, at the front of
   * the queue, in front of everyone behind it.
   *
   * Same contract as `endCall`: best-effort, `true` only when the platform acknowledged it,
   * never a throw, and only for tickets YOUR SERVER was handed.
   */
  async leaveQueue(queueTicketId: string, options: Pick<EndCallOptions, "reason"> = {}): Promise<boolean> {
    if (!queueTicketId) return false;
    return this.#release({ queue_ticket_id: queueTicketId }, options);
  }

  async #release(
    target: { session_id: string } | { queue_ticket_id: string },
    options: EndCallOptions,
  ): Promise<boolean> {
    // The wire is strict: exactly these keys, absent rather than null when unset.
    const body: ReleaseRequest = { ...target };
    if (options.reason !== undefined) body.reason = options.reason;
    if (options.capacityPool !== undefined) body.capacity_pool = options.capacityPool;
    try {
      const response = await this.#request("POST", "/realtime/livekit/session/release", { json: body });
      // Only the status matters; discard the body so the socket is not held open.
      await response.body?.cancel().catch(() => {});
      return response.ok;
    } catch {
      return false; // a dropped connection here means the timeout ends it — later, not never
    }
  }

  // ── avatars ──────────────────────────────────────────────────────────────

  /**
   * Register a character from a looping clip you host.
   *
   * @deprecated CLOSED to new callers — this answers `422` unless your tenant was already
   * creating from video, in which case it keeps working and your existing avatars are
   * untouched. Use {@link createAvatarFromImage}: one still, and the platform renders the
   * resting loop and the motion library from it.
   *
   * The reason it closed is not arbitrary. Every clip has to start and end on ONE rest pose
   * or a state switch reads as a jump, and the platform can only guarantee that when it
   * rendered the loop and the clips from the same portrait. A supplied video cannot honour
   * it, so the lane could never be made to look right.
   */
  async createAvatarFromVideo(input: {
    displayName: string;
    videoUrl: string;
    voice?: unknown;
    settings?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }): Promise<Avatar> {
    const asset = await this.createRemoteAsset({ kind: "video", remoteUrl: input.videoUrl });
    return this.createAvatar({
      displayName: input.displayName,
      sourceKind: "video",
      sourceAssetId: asset.id,
      voice: input.voice,
      settings: input.settings,
      metadata: input.metadata,
    });
  }

  /**
   * Register a video character from ONE still image.
   *
   * @deprecated Prefer the converged {@link createAvatar} (`createAvatar({ displayName, imageUrl, ... })`),
   * which supports both video and Anima avatars through one entry point.
   */
  async createAvatarFromImage(input: {
    displayName: string;
    imageUrl: string;
    motionPrompt?: string;
    voice?: unknown;
    settings?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }): Promise<Avatar> {
    return this.createAvatar({ ...input, renderer: "video" });
  }

  /**
   * Register an Anima avatar: your application or Anima service owns the rig and rendering,
   * the platform owns identity, voice and sessions.
   *
   * @deprecated Prefer the converged {@link createAvatar} (`createAvatar({ displayName, renderer: "anima", voice, anima })`),
   * which also supports declaring `anima.body` (`"rig"` | `"video"`).
   */
  async createAnimaAvatar(input: CreateAnimaAvatarInput): Promise<RegisteredAvatar> {
    const parsed = createAnimaAvatarInputSchema.parse(input);
    return this.createAvatar({ ...parsed, renderer: "anima" });
  }

  /**
   * Create a character — either platform-rendered video (default) or interactive 2.5D Anima
   * (`renderer: "anima"`).
   *
   * - **Video (`renderer?: "video"`)**: pass `imageUrl` (or a pre-created `sourceKind` + `sourceAssetId`)
   *   and optional `motionPrompt`. Returns while `preprocessing`; poll {@link getAvatar}.
   * - **Anima (`renderer: "anima"`)**: pass an explicit `voice` and optional `anima`
   *   (`body?: "rig"` or `body: "video"`). When `anima.body === "video"`, you may also pass
   *   top-level `motionPrompt` (resting video-body loop) and `anima.clips` / `idle` / `on` / `actions`
   *   using the same clip-library contract as video avatars. Returns immediately as `ready`,
   *   validated against the full avatar contract.
   */
  async createAvatar(input: CreateAnimaAvatarUnifiedInput): Promise<RegisteredAvatar>;
  async createAvatar(input: CreateVideoAvatarInput): Promise<Avatar>;
  async createAvatar(input: CreateAvatarInput): Promise<Avatar>;
  async createAvatar(input: CreateAvatarInput): Promise<Avatar | RegisteredAvatar> {
    if (input.renderer === "anima") {
      const { voice, anima, settings, motionPrompt, ...identity } = createAnimaUnifiedInputSchema.parse(input);
      const wireAnima = anima?.playerUrl !== undefined
        ? {
            playerUrl: anima.playerUrl,
            ...(anima.characterId !== undefined ? { characterId: anima.characterId } : {}),
          }
        : undefined;
      let parsedMotion: AnimaVideoBodyMotion | undefined;
      if (anima?.body === "video" && anima.clips !== undefined) {
        const { expectedRevision: _expectedRevision, ...motion } = clipLibraryDeclarationSchema.parse({
          expectedRevision: 0,
          clips: anima.clips,
          ...(anima.idle !== undefined ? { idle: anima.idle } : {}),
          ...(anima.on !== undefined ? { on: anima.on } : {}),
          ...(anima.actions !== undefined ? { actions: anima.actions } : {}),
        });
        parsedMotion = motion;
      }
      let mergedSettings = settings;
      if (anima?.body !== undefined) {
        const existingAnima = settings && isRecord(settings.anima) ? settings.anima : {};
        mergedSettings = {
          ...settings,
          anima: {
            ...existingAnima,
            body: anima.body,
            ...(motionPrompt !== undefined ? { motionPrompt } : {}),
            ...(parsedMotion !== undefined ? { motion: parsedMotion } : {}),
          },
        };
      }
      const body: Omit<components["schemas"]["CreateAvatarRequest"], "settings" | "metadata"> &
        Partial<Pick<components["schemas"]["CreateAvatarRequest"], "settings" | "metadata">> = {
        ...identity,
        renderer: "anima",
        sourceKind: "image",
        voice: { voice },
        ...(wireAnima !== undefined ? { anima: wireAnima } : {}),
        ...(mergedSettings !== undefined ? { settings: mergedSettings } : {}),
      };
      return this.#contract(
        await this.#request("POST", "/avatars", { json: body }),
        avatarResponseSchema,
        "Avatar response did not match the SDK contract",
      );
    }

    if (input.renderer !== undefined) {
      avatarResponseSchema.shape.renderer.parse(input.renderer);
    }

    let sourceKind: "image" | "video";
    let sourceAssetId: string;
    if ("imageUrl" in input && input.imageUrl !== undefined) {
      const asset = await this.createRemoteAsset({ kind: "image", remoteUrl: input.imageUrl });
      sourceKind = "image";
      sourceAssetId = asset.id;
    } else {
      sourceKind = input.sourceKind;
      sourceAssetId = input.sourceAssetId;
    }

    const body: Record<string, unknown> = {
      displayName: input.displayName,
      sourceKind,
      sourceAssetId,
    };
    if (input.motionPrompt !== undefined) body.motionPrompt = input.motionPrompt;
    if (input.voice !== undefined) body.voice = input.voice;
    if (input.settings !== undefined) body.settings = input.settings;
    if (input.metadata !== undefined) body.metadata = input.metadata;
    return toAvatar(await this.#json(await this.#request("POST", "/avatars", { json: body })));
  }

  async listAvatars(): Promise<Avatar[]> {
    const data = (await this.#json(await this.#request("GET", "/avatars"))) as { data?: unknown[] };
    return (data.data ?? []).map(toAvatar);
  }

  async getAvatar(avatarId: string): Promise<Avatar> {
    return toAvatar(await this.#json(await this.#request("GET", `/avatars/${avatarId}`)));
  }

  /**
   * Re-point what an avatar already is. `defaultVoiceId: null` clears the default voice.
   *
   * Cheap metadata only. The three things that cost a render have their own methods, because
   * putting them in a patch alongside a rename would hide minutes of GPU work behind a field:
   * {@link retimeAnchor} moves the rest frame, {@link swapSource} replaces the footage, and
   * the resting loop is re-directed by description at `PUT /v1/avatars/{id}/loop`.
   */
  async updateAvatar(avatarId: string, patch: AvatarUpdate): Promise<Avatar> {
    return toAvatar(
      await this.#json(await this.#request("PATCH", `/avatars/${avatarId}`, { json: patch })),
    );
  }

  /**
   * Re-shoot the character — swap in new footage as her resting loop.
   *
   * ASYNCHRONOUS, and that is the whole design. This returns as soon as the swap is
   * accepted; the avatar keeps serving its CURRENT loop, cache and clips the entire time,
   * and cuts over to the new generation in one step once the replacement is prepared.
   * A call minted a second after this returns is a normal call on the old footage.
   *
   * Two consequences worth designing for:
   *
   * - **The clip library empties and refills.** Old takes are footage of the old source and
   *   cannot splice against the new loop, so they are dropped and re-rendered. Between the
   *   cutover and the last re-render she rests on the new loop with less variety — never
   *   broken, just plainer. Do not gate your UI on the library being full.
   * - **A failed swap does not fail the avatar.** She keeps serving, `status` stays `ready`,
   *   and the reason lands on `error`. So poll `getAvatar` and read `error` — a non-null
   *   `error` on a `ready` avatar is the swap that did not take, not an unhealthy character.
   *
   * The frame this rests on comes from the new footage: pass `anchorTimeMs` when frame 0 of
   * the take is mid-blink. Video-sourced avatars only — a portrait-anchored one is a 422.
   */
  async swapSource(avatarId: string, input: AvatarSourceSwap): Promise<Avatar> {
    const json: Record<string, unknown> = { sourceAssetId: input.sourceAssetId };
    if (input.anchorTimeMs !== undefined) json.anchorTimeMs = input.anchorTimeMs;
    return toAvatar(await this.#json(await this.#request("PATCH", `/avatars/${avatarId}`, { json })));
  }

  /**
   * Re-point the anchor at a different frame of the loop she ALREADY has — same footage,
   * different rest pose. `swapSource` replaces the footage; this only moves the frame.
   *
   * Re-renders the clip library the same way, with the same degradation window, and is
   * clamped server-side to the loop's last extractable frame (read the avatar back to see
   * what was actually cut). Video-sourced avatars only.
   */
  async retimeAnchor(avatarId: string, anchorTimeMs: number): Promise<Avatar> {
    return toAvatar(
      await this.#json(await this.#request("PATCH", `/avatars/${avatarId}`, { json: { anchorTimeMs } })),
    );
  }

  async deleteAvatar(avatarId: string): Promise<void> {
    await this.#json(await this.#request("DELETE", `/avatars/${avatarId}`));
  }

  /** Reconcile the complete source registry and behavior; 202 accepts work, not media readiness. */
  async setClipLibrary(
    avatarId: string,
    library: ClipLibraryDeclaration,
  ): Promise<ClipLibraryUpdate> {
    const response = clipLibraryUpdateSchema.safeParse(await this.#json(
      await this.#request("PUT", `/avatars/${avatarId}/clips`, { json: library }),
    ));
    if (!response.success) throw new RealtimeAvatarError("clip library response did not match the contract");
    return response.data;
  }

  /**
   * Re-direct the RESTING LOOP — the video she plays when nothing else is happening — from
   * a new one-sentence description.
   *
   * This changes the stored source — the implicit rest state — not the declared idle
   * variations or ordinary clip assets.
   *
   * `202`, because the render takes minutes. Three properties, all measured against a real
   * render rather than asserted:
   *
   * - **She never goes dark.** She stays `ready` and keeps serving her previous loop for the
   *   entire render — returned as `servingUrl` — then the swap publishes in one step.
   * - **Your clip library is untouched.** Clips render against the portrait, not against the
   *   loop, so a re-direct re-queues nothing and does not move `revision`.
   * - **It bills once**, at the rendering model's rate, per re-direct.
   *
   * Refusals worth telling apart: `409 loop_pending` (one is already in flight — wait) and
   * `422 loop_not_generatable` (a grandfathered video-sourced avatar has no portrait to
   * re-animate — terminal, do not retry).
   */
  async setLoop(avatarId: string, loop: { motionPrompt: string }): Promise<LoopRedirect> {
    return (await this.#json(
      await this.#request("PUT", `/avatars/${avatarId}/loop`, { json: { motionPrompt: loop.motionPrompt } }),
    )) as LoopRedirect;
  }

  /**
   * Block until a loop re-direct settles, and throw if it did not take.
   *
   * `setLoop` returns on ACCEPTANCE; the render runs for minutes afterwards. Every caller
   * therefore writes the same polling loop, and the obvious version of it never terminates
   * on failure — a failed re-direct leaves her `ready` (she is still serving the old loop)
   * and writes nothing to `error`. `idleVideoStatus` is the only field that moves, which is
   * why this exists rather than a doc line telling you to poll.
   *
   * Race-free without a baseline: the platform commits `queued` before `setLoop` returns, so
   * by the time you can call this the status has already left `ready`.
   *
   * Resolves with the settled avatar — `sourceAssetId` is now the new loop. Throws on a
   * failed render and on timeout; a timeout is not a failure, so re-poll or call again.
   */
  async waitForLoop(
    avatarId: string,
    options: PollOptions = {},
  ): Promise<Avatar> {
    const { timeoutMs, pollMs } = pollBudget(options, { timeoutMs: 20 * 60_000, pollMs: 10_000 });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const avatar = await this.getAvatar(avatarId);
      if (avatar.idleVideoStatus === "failed") {
        throw new RealtimeAvatarError(
          `Loop re-direct failed for ${avatarId}. She is still serving her previous loop — ` +
            "nothing was lost, and you can send another description.",
        );
      }
      if (avatar.idleVideoStatus === "ready" || avatar.idleVideoStatus === "none") return avatar;
      if (Date.now() >= deadline) {
        throw new RealtimeAvatarError(
          `Loop re-direct for ${avatarId} was still ${avatar.idleVideoStatus} after ${Math.round(timeoutMs / 1000)}s. ` +
            "This is a timeout, not a failure — the render may still land.",
        );
      }
      await sleep(pollMs);
    }
  }

  /**
   * Block until every clip in the library has stopped moving.
   *
   * Settled means no row is `queued` or `generating` — NOT that every row is `ready`.
   * Waiting for all-`ready` is the intuitive version and it hangs forever: a clip rejected
   * by pose validation settles `failed`, which is terminal. So this returns the library
   * with the failures in it and lets you decide; a partial library is a legitimate outcome
   * and the rest of it is already serving.
   *
   * Throws only on timeout.
   */
  async waitForClips(
    avatarId: string,
    options: PollOptions = {},
  ): Promise<ClipLibrary> {
    const { timeoutMs, pollMs } = pollBudget(options, { timeoutMs: 20 * 60_000, pollMs: 10_000 });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const library = await this.listClips(avatarId);
      const moving = library.data.filter((c) => c.status === "queued" || c.status === "generating");
      if (moving.length === 0) return library;
      if (Date.now() >= deadline) {
        throw new RealtimeAvatarError(
          `${moving.length} clip(s) on ${avatarId} were still rendering after ${Math.round(timeoutMs / 1000)}s: ` +
            `${moving.map((c) => c.clipId).join(", ")}. This is a timeout, not a failure.`,
        );
      }
      await sleep(pollMs);
    }
  }

  /** The avatar's clip library: every non-retired clip, plus revision, anchor and eligibility. */
  async listClips(avatarId: string): Promise<ClipLibrary> {
    const response = clipLibraryResponseSchema.safeParse(await this.#json(
      await this.#request("GET", `/avatars/${avatarId}/clips`),
    ));
    if (!response.success) throw new RealtimeAvatarError("clip library response did not match the contract");
    return response.data;
  }

  // ── assets ───────────────────────────────────────────────────────────────

  /** Hand us a URL and we stream it into storage. Prefer this for anything large. */
  async createRemoteAsset(input: { kind: AssetKind; remoteUrl: string }): Promise<Asset> {
    return toAsset(await this.#json(await this.#request("POST", "/assets/remote", { json: input })));
  }

  /** Upload bytes you already hold. */
  async uploadAsset(file: Blob, options: { kind?: AssetKind; filename?: string } = {}): Promise<Asset> {
    const form = new FormData();
    form.append("file", file, options.filename ?? "upload");
    if (options.kind) form.append("kind", options.kind);
    return toAsset(await this.#json(await this.#request("POST", "/assets", { body: form })));
  }

  // ── billing ──────────────────────────────────────────────────────────────

  /**
   * Billable sessions, newest first — the itemised half of the bill that `creditBalance`
   * cannot give you.
   *
   * Works with no setup: every session is listed with its times, duration and cost. To also
   * know WHICH of your users a session belongs to, tag the call when you start it:
   *
   * ```ts
   * await rta.startCall({ avatarId, metadata: { user_id: user.id } });
   * // ...later
   * await rta.listSessions({ endUserId: user.id });
   * ```
   *
   * Tagging is optional and nothing degrades without it — you just cannot attribute a
   * session to one of your users. Requires a key with the `usage:read` scope.
   *
   * `speechDiagnostics: true` opts into whole-session dialogue per-leg measurements, not
   * browser-audible latency. Unavailable evidence is explicit; old-server absence stays absent.
   * The API owns the opt-in page cap and budgets; the SDK forwards the requested limit.
   */
  async listSessions(options: ListSessionsOptions = {}): Promise<UsageSessionPage> {
    const query = new URLSearchParams();
    if (options.from) query.set("from", options.from);
    if (options.to) query.set("to", options.to);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.endUserId) query.set("endUserId", options.endUserId);
    const suffix = query.size > 0 ? `?${query}` : "";
    const response = await this.#request("GET", `/usage/sessions${suffix}`, {
      headers: options.speechDiagnostics === true ? { "X-RTA-Speech-Diagnostics": "1" } : undefined,
    });
    return toSessionsPage(await this.#contract(
      response,
      listUsageSessionsResponseSchema,
      "Usage sessions response did not match the SDK contract",
    ));
  }

  /**
   * Every session in a window, following the cursor for you.
   *
   * An async iterator rather than an array, because a busy month is a lot of rows and a
   * caller writing a monthly report should not have to hold all of them to start writing.
   */
  async *iterateSessions(options: ListSessionsOptions = {}): AsyncGenerator<UsageSession> {
    let cursor = options.cursor;
    do {
      const page = await this.listSessions({ ...options, cursor });
      yield* page.sessions;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  /** Recording metadata for this account, optionally limited to one call. Requires recordings:read. */
  async listRecordings(options: ListRecordingsQuery = {}): Promise<ListRecordingsResponse> {
    const parsed = listRecordingsQuerySchema.parse(options);
    const query = new URLSearchParams();
    if (parsed.sessionId !== undefined) query.set("sessionId", parsed.sessionId);
    if (options.limit !== undefined) query.set("limit", String(parsed.limit));
    if (parsed.cursor !== undefined) query.set("cursor", parsed.cursor);
    const suffix = query.size ? `?${query}` : "";
    return listRecordingsResponseSchema.parse(await this.#json(await this.#request("GET", `/recordings${suffix}`)));
  }

  /** Current recording status. Final media can become ready after the call has ended. */
  async getRecording(recordingId: string): Promise<RecordingArtifact> {
    return recordingArtifactSchema.parse(await this.#json(await this.#request("GET", `/recordings/${encodeURIComponent(recordingId)}`)));
  }

  /** Renewable playback access. Keep recordingId in storage; URLs expire at expiresAt. */
  async getRecordingAccess(recordingId: string): Promise<RecordingAccessResponse> {
    return recordingAccessResponseSchema.parse(await this.#json(await this.#request("GET", `/recordings/${encodeURIComponent(recordingId)}/access`)));
  }

  // ── renders (pre-rendered video) ─────────────────────────────────────────

  /**
   * Render an MP4 of the avatar performing a script of `shots`, offline, with no live call.
   * Everything in one shot happens at the same time; shots play one after another. Requires
   * `renders:write`, which a new key does not carry unless you tick it.
   *
   * `202` is acceptance: the render is `queued`, and `waitForRender` follows it to the end.
   * Every `clipId` must be a READY clip of this avatar or `"primary"`, or the request is refused
   * with `422 render_clip_unavailable` before anything is charged. The retry carries the same
   * `Idempotency-Key`, so a lost response never starts, or bills, a second render.
   */
  async createRender(input: CreateRenderInput): Promise<Render> {
    return this.#contract(await this.#request("POST", "/renders", { json: input }), renderSchema, RENDER_MISMATCH);
  }

  /** One render's status. Requires `renders:read`. */
  async getRender(renderId: string): Promise<Render> {
    return this.#contract(await this.#request("GET", `/renders/${encodeURIComponent(renderId)}`), renderSchema, RENDER_MISMATCH);
  }

  /** This workspace's renders, newest first, one page. Requires `renders:read`. */
  async listRenders(options: ListRendersQuery = {}): Promise<ListRendersResponse> {
    const checked = listRendersQuerySchema.safeParse(options);
    if (!checked.success) {
      const issues = checked.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ");
      throw new RealtimeAvatarError(`Invalid listRenders options: ${issues}`);
    }
    const parsed = checked.data;
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(parsed.limit));
    if (parsed.cursor !== undefined) query.set("cursor", parsed.cursor);
    const suffix = query.size ? `?${query}` : "";
    return this.#contract(await this.#request("GET", `/renders${suffix}`), listRendersResponseSchema, RENDER_MISMATCH);
  }

  /** Every render, following `nextCursor` for you. */
  async *iterateRenders(options: ListRendersQuery = {}): AsyncGenerator<Render> {
    let cursor = options.cursor;
    do {
      const page = await this.listRenders({ ...options, cursor });
      yield* page.data;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  /**
   * A signed download URL for a ready render. It expires at `expiresAt` (an hour); keep the
   * render id and ask again rather than storing the URL. `409 render_not_ready` before the
   * render is ready, `410 render_gone` if the file is no longer stored.
   */
  async getRenderAccess(renderId: string): Promise<RenderAccessResponse> {
    return this.#contract(
      await this.#request("GET", `/renders/${encodeURIComponent(renderId)}/access`),
      renderAccessResponseSchema,
      RENDER_MISMATCH,
    );
  }

  /**
   * Block until a render settles, and return it: `ready` with its `timeline`, or `failed` with
   * `error.code`.
   *
   * A failed render is returned, not thrown, so its code stays a typed value you can branch on
   * (`too_long` means shorten the script; `tts_failed` and `render_failed` are worth one retry).
   * Throws only on timeout, which is not a failure: the render may still land, so poll again.
   * The default timeout is 30 minutes, the platform's own budget for one render.
   */
  async waitForRender(
    renderId: string,
    options: PollOptions = {},
  ): Promise<Render> {
    const { timeoutMs, pollMs } = pollBudget(options, { timeoutMs: 30 * 60_000, pollMs: 5_000 });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const render = await this.getRender(renderId);
      if (render.status === "ready" || render.status === "failed") return render;
      if (Date.now() >= deadline) {
        throw new RealtimeAvatarError(
          `Render ${renderId} was still ${render.status} after ${Math.round(timeoutMs / 1000)}s. ` +
            "This is a timeout, not a failure — the render may still land.",
        );
      }
      await sleep(pollMs);
    }
  }

  /** Read one session's bounded LiveKit connection history. Requires `usage:read`. */
  async getConnectionHistory(sessionId: string): Promise<ConnectionHistoryResponse> {
    if (!sessionId) throw new RealtimeAvatarError("sessionId is required");
    // Keep the server root free of the optional LiveKit peer. The contract subpath
    // is loaded only by callers that explicitly read this feature.
    const { connectionHistoryResponseSchema } = await import("./generated/connection-history.ts");
    return connectionHistoryResponseSchema.parse(await this.#json(await this.#request("GET", `/sessions/${encodeURIComponent(sessionId)}/connection-history`)));
  }

  async creditBalance(): Promise<CreditBalance> {
    return (await this.#json(await this.#request("GET", "/credits/balance"))) as CreditBalance;
  }

  /** Completed speech audio, without a call or LiveKit. Never automatically retried. */
  async createSpeech(
    voiceId: operations["createSpeech"]["parameters"]["path"]["voiceId"],
    input: CreateSpeechInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<SpeechResult> {
    const id = speechVoiceIdSchema.parse(voiceId);
    const json = createSpeechRequestSchema.parse(input);
    // Unlike JSON calls, the bounded binary read must share the request's entire deadline.
    const timeout = AbortSignal.timeout(Math.max(0, Math.min(this.#timeoutMs, this.#totalTimeoutMs ?? Infinity)));
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await this.#request("POST", `/voices/${encodeURIComponent(id)}/speech`, {
      json, signal, maxRetries: 0,
    });
    if (!response.ok) {
      try {
        await this.#json(response);
      } finally {
        signal.throwIfAborted();
      }
      throw new RealtimeAvatarError(SPEECH_MISMATCH);
    }
    let metadata;
    try {
      const contentType = speechContentTypeSchema.parse(response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase());
      const expected: Record<typeof json.format, SpeechResult["contentType"]> = { wav: "audio/wav", mp3: "audio/mpeg" };
      if (contentType !== expected[json.format]) throw new RealtimeAvatarError(SPEECH_MISMATCH);
      const requestId = response.headers.get("x-request-id");
      if (requestId !== null && !isRequestId(requestId)) throw new RealtimeAvatarError(SPEECH_MISMATCH);
      metadata = { contentType, ...readSpeechHeaders(response.headers), requestId };
      const length = response.headers.get("content-length");
      if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > MAX_SPEECH_RESPONSE_BYTES)) {
        throw new RealtimeAvatarError(SPEECH_MISMATCH);
      }
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new RealtimeAvatarError(SPEECH_MISMATCH);
    }
    const bytes = await readSpeechBytes(response, signal, metadata.contentType);
    return { bytes, ...metadata };
  }

  /**
   * Incremental mono PCM and absolute alignment, without a call or LiveKit. The first next()
   * starts the paid request; break/return or signal abort cancels it. Never retried. A failed
   * terminal is yielded, not thrown; malformed/truncated transport throws RealtimeAvatarError.
   */
  createSpeechStream(
    voiceId: operations["createSpeechStream"]["parameters"]["path"]["voiceId"],
    input: CreateSpeechStreamRequest,
    options: { signal?: AbortSignal } = {},
  ): AsyncGenerator<SpeechStreamEvent, void, unknown> {
    return speechStreamIterator(async signal => {
      const id = speechVoiceIdSchema.parse(voiceId);
      const json = createSpeechStreamRequestSchema.parse(input);
      const response = await this.#request("POST", `/voices/${encodeURIComponent(id)}/speech/stream`, {
        json, signal, maxRetries: 0,
      });
      if (!response.ok) {
        await this.#json(await boundedSpeechErrorResponse(response, signal));
      }
      return response;
    }, Math.max(0, Math.min(this.#timeoutMs, this.#totalTimeoutMs ?? Infinity)), options.signal);
  }

  // ── internals ────────────────────────────────────────────────────────────

  async #request(
    method: string,
    path: string,
    init: {
      json?: unknown;
      body?: BodyInit;
      signal?: AbortSignal;
      maxRetries?: 0;
      headers?: Pick<NonNullable<operations["listUsageSessions"]["parameters"]["header"]>, "X-RTA-Speech-Diagnostics">;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#apiKey}`,
      "user-agent": this.#userAgent,
    };
    if (init.headers?.["X-RTA-Speech-Diagnostics"] === "1") {
      headers["X-RTA-Speech-Diagnostics"] = "1";
    }
    let body = init.body;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    // One key for the whole logical request, REUSED on every retry — that reuse is the entire
    // point. A fresh key per attempt would let a 503 that actually started a call bill you
    // again on the retry.
    if (MUTATING.has(method)) headers["idempotency-key"] = newIdempotencyKey();

    const maxRetries = init.maxRetries ?? this.#maxRetries;
    const deadline = this.#totalTimeoutMs === undefined ? Infinity : Date.now() + this.#totalTimeoutMs;
    let lastError: unknown;
    for (let attempt = 0; ; attempt++) {
      const startedAt = Date.now();
      try {
        // A fresh timeout per attempt, cut short by whatever is left of the total budget.
        const timeout = AbortSignal.timeout(Math.max(0, Math.min(this.#timeoutMs, deadline - startedAt)));
        const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
        signal.throwIfAborted();
        const response = await this.#fetch(`${this.#baseUrl}${path}`, { method, headers, body, signal });
        if (attempt >= maxRetries || !RETRYABLE_STATUS.has(response.status)) return response;
        const wait = backoffMs(attempt, response.headers.get("retry-after"));
        if (!retryFits(startedAt, wait, deadline)) return response;
        // Discard the body we are not going to read, or the socket can be held open.
        await response.body?.cancel().catch(() => {});
        await sleep(wait);
      } catch (cause) {
        init.signal?.throwIfAborted();
        lastError = cause;
        const wait = backoffMs(attempt, null);
        // A retry is only safe if the request can be replayed. Streaming bodies cannot be.
        if (attempt >= maxRetries || !isTransient(cause) || isStream(body) || !retryFits(startedAt, wait, deadline)) {
          throw new RealtimeAvatarError(
            `${method} ${path} failed after ${attempt + 1} attempt(s): ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause: lastError },
          );
        }
        await sleep(wait);
      }
    }
  }

  /** Throw a useful error rather than letting a 4xx flow on as `undefined`. */
  async #json(response: Response): Promise<unknown> {
    if (response.ok) return response.json();
    const text = await response.text().catch(() => "");
    let code: string | undefined;
    try {
      code = (JSON.parse(text) as { code?: string }).code;
    } catch {
      // Not JSON — an HTML body usually means the route is not served at all.
    }
    throw new RealtimeAvatarHttpError(response.status, code, text, response.headers.get("x-request-id") ?? undefined);
  }

  /**
   * A 2xx body validated against its contract schema. A mismatch, malformed JSON included,
   * throws one fixed message with no cause, so the rejected body never reaches a log.
   */
  async #contract<Schema extends z.ZodType>(response: Response, schema: Schema, mismatch: string): Promise<z.output<Schema>> {
    let raw: unknown;
    try {
      raw = await this.#json(response);
    } catch (error) {
      if (error instanceof SyntaxError) throw new RealtimeAvatarError(mismatch);
      throw error;
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new RealtimeAvatarError(mismatch);
    return parsed.data;
  }
}

async function readSpeechBytes(response: Response, signal: AbortSignal, contentType: SpeechResult["contentType"]): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) throw new RealtimeAvatarError(SPEECH_MISMATCH);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SPEECH_RESPONSE_BYTES) throw new RealtimeAvatarError(SPEECH_MISMATCH);
      chunks.push(value);
    }
    if (size === 0) throw new RealtimeAvatarError(SPEECH_MISMATCH);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    // Container signatures reject mislabeled error bodies; codec validity remains the platform's job.
    const matches = (offset: number, text: string) => [...text].every((character, index) => bytes[offset + index] === character.charCodeAt(0));
    const valid = contentType === "audio/wav"
      ? size >= 44 && matches(0, "RIFF") && matches(8, "WAVE")
      : (size >= 10 && matches(0, "ID3")) || (size >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    if (!valid) throw new RealtimeAvatarError(SPEECH_MISMATCH);
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => {});
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** camelCase video policy -> the strict snake_case wire. */
function videoToWire(video: NonNullable<CallPolicy["video"]>): Record<string, unknown> {
  if (video.mode === "generative") return { render_backend: "generative" };
  // Nothing here may carry media for the call itself. A session names an avatar and reads
  // the media stored ON it, so top-level source keys are rejected rather than merged.
  const out: Record<string, unknown> = {};
  if (video.edits) {
    const edits: Record<string, unknown> = { instruction: video.edits.instruction };
    if (video.edits.referenceUrl !== undefined) edits.reference_url = video.edits.referenceUrl;
    // `live` is what makes the look follow the conversation; its PRESENCE is the switch,
    // so absence means the key is omitted entirely — an empty object would read as
    // "enabled, permitting nothing".
    if (video.edits.live !== undefined) {
      const live: Record<string, unknown> = { rules: video.edits.live.rules };
      // Floored: the wire is `.int()`, and a caller computing this from a duration should
      // not 422 on an arithmetic detail unrelated to what they asked for.
      if (video.edits.live.cooldownSeconds !== undefined) {
        live.cooldown_seconds = Math.floor(video.edits.live.cooldownSeconds);
      }
      if (video.edits.live.renderer !== undefined) live.renderer = video.edits.live.renderer;
      edits.live_edit = live;
    }
    out.support_edits = edits;
  }
  return out;
}

function toAvatar(raw: unknown): Avatar {
  const a = raw as Record<string, unknown>;
  return {
    id: String(a.id),
    displayName: String(a.displayName ?? ""),
    renderer: avatarResponseSchema.shape.renderer.default("video").parse(a.renderer),
    sourceKind: a.sourceKind === "video" ? "video" : "image",
    status: (a.status as Avatar["status"]) ?? "draft",
    defaultVoiceId: a.defaultVoiceId ? String(a.defaultVoiceId) : null,
    sourceAssetId: a.sourceAssetId ? String(a.sourceAssetId) : null,
    // Carried because it is the ONLY channel a failed source swap has: she stays `ready`
    // and serving, and this says why the re-shoot did not take.
    error: a.error ? String(a.error) : null,
    // The loop lane's terminal signal, and the reason it is here: a re-direct that fails
    // leaves `status` on `ready` (she is still serving the old loop, which is the whole
    // design) and writes nothing to `error`. Without this field a caller polling after
    // `setLoop` has NO way to distinguish "still rendering" from "gave up", and waits
    // forever. queued → generating → ready | failed.
    idleVideoStatus: (a.idleVideoStatus as Avatar["idleVideoStatus"]) ?? "none",
    ...(a.anima !== undefined ? { anima: avatarResponseSchema.shape.anima.parse(a.anima) } : {}),
  };
}

function toAsset(raw: unknown): Asset {
  const a = raw as Record<string, unknown>;
  // The wire field is `publicUrl`. Reading `url` silently produced "undefined" — a string,
  // so nothing threw and the bad value only surfaced when someone fetched it.
  const url = a.publicUrl ?? a.url;
  if (typeof url !== "string" || !url) {
    throw new RealtimeAvatarError(`asset ${String(a.id)} came back without a public URL`);
  }
  return {
    id: String(a.id),
    kind: (a.kind as AssetKind) ?? "video",
    url,
    status: typeof a.status === "string" ? a.status : "ready",
    contentType: typeof a.contentType === "string" ? a.contentType : null,
    sizeBytes: typeof a.sizeBytes === "number" ? a.sizeBytes : null,
  };
}


/** `node`, `workerd`, `deno`, `bun` — enough to tell where SDK traffic comes from. */
function runtimeTag(): string {
  const g: object = globalThis;
  if ("Deno" in g) return "deno";
  if ("Bun" in g) return "bun";
  if ("navigator" in g && typeof navigator?.userAgent === "string"
      && navigator.userAgent.includes("Cloudflare-Workers")) return "workerd";
  if ("process" in g && typeof process?.versions?.node === "string") return `node/${process.versions.node}`;
  return "unknown";
}





/** A stream can only be sent once, so a request carrying one must not be replayed. */
function isStream(body: BodyInit | undefined): boolean {
  return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}
