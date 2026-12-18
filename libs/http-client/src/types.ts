/**
 * The public shapes. Everything an integrator touches is here, in one file, on purpose:
 * an agent reading this repo should be able to learn the whole surface without following
 * imports.
 *
 * Naming is camelCase throughout. The HTTP wire is snake_case and strict — that translation
 * happens once, inside `client.ts`, and nowhere else.
 *
 * ── WHERE A TYPE COMES FROM ────────────────────────────────────────────────────────────
 *
 *   zod schemas on the platform  (a different repo — the origin, not editable here)
 *     -> https://realtimeavatar.ai/openapi.json          the published contract
 *     -> spec/realtime-avatar.openapi.json               vendored, so a build needs no network
 *     -> src/generated/openapi.ts                        `npm run spec` regenerates; never hand-edit
 *     -> THIS FILE                                       curated, camelCased, derived
 *
 * `npm run spec:check` reports drift between the vendored copy and the live one, and exits 0
 * offline so a fork or an air-gapped runner does not go red for it.
 *
 * TWO types here are NOT derived, and each has a reason rather than an oversight:
 *
 *   TranscriptPayload     the transcript webhook body is not in the published contract at all.
 *                         Same upstream gap, bigger: nothing describes this shape publicly.
 *   VideoPolicy/VideoEdits curate renderer and look-editing options. Clip behavior is declared
 *                         on the avatar, never translated from a second per-call state map.
 *
 * Everything else indexes into the contract, so `npm run check` is what catches a divergence.
 * Verified by mutation: renaming `participant_token` in the generated file fails the typecheck.
 */

import type { z } from "zod";
import type { avatarResponseSchema, createAnimaAvatarInputSchema, explicitAvatarVoiceSchema } from "./generated/avatar.ts";
import type { components, operations } from "./generated/openapi.ts";
import type { toSessionsPage } from "./generated/usage-sessions.ts";
import type { RecordingMode, RecordingArtifact } from "./generated/recording.ts";
import type { voiceWebhookToWire } from "./generated/voice-webhook.ts";
import type { externalLlmToWire } from "./generated/external-llm.ts";
import type { readSpeechHeaders, SpeechContentType } from "./generated/speech.ts";
export type { CreateSpeechInput, CreateSpeechStreamRequest, SpeechStreamEvent, SpeechAlignedText } from "./generated/speech.ts";
/** DERIVATION: binary bytes are SDK-owned; media types and billing derive from createSpeech's operation. */
export type SpeechResult = ReturnType<typeof readSpeechHeaders> & {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: SpeechContentType;
  requestId: string | null;
};
export type { RecordingMode, RecordingArtifactStatus, RecordingArtifact, ListRecordingsQuery, ListRecordingsResponse, RecordingAccessResponse } from "./generated/recording.ts";
export type { RenderStatus, RenderFailureCode, RenderPlayback, ShotTiming, Render, ListRendersQuery, ListRendersResponse, RenderAccessResponse } from "./generated/render.ts";

/**
 * The wire shapes, from the published contract at https://realtimeavatar.ai/openapi.json.
 *
 * The public types below are DERIVED from these rather than declared beside them, so a field
 * whose type changes upstream changes here too, and a field that disappears fails to compile
 * instead of going quietly `undefined` at runtime.
 *
 * What stays hand-written is the CURATION — which fields surface and what they are called.
 * That is a product decision the spec cannot make: the platform's `Avatar` carries a tenant
 * id, a model id and an idle-video status that an integrator has no use for, and `publicUrl`
 * reads better as `url` at the call site. `Pick` keeps that choice explicit and makes it fail
 * loudly if the field it names ever goes away.
 */
type Wire = components["schemas"];

/**
 * Live video and audio (default), or audio only.
 *
 * `mode` picks the RENDERER, not the turn-taking. Both modes run the same full-duplex
 * loop — she listens the entire time she is speaking, and she stops when you cut in.
 * `voice` skips rendering video entirely (cheaper, no video track); `avatar` publishes it.
 *
 * There is deliberately no `duplex` option. An earlier version of this SDK had one, and
 * `{ mode: "avatar", duplex: "full" }` silently rewrote `mode` to `"voice"` — so asking for
 * full duplex cost you the video track. Both modes are full duplex now, so that trade-off
 * is gone. Interruption is not a mode you select — it is how calls work.
 */
export type CallMode = NonNullable<Wire["LiveKitSessionRequest"]["mode"]>;

/**
  * A prior message replayed as memory when the call opens.
  *
  * The contract declares this shape inline inside the request rather than as a named schema, so
  * it is indexed out of the array. At most 32, and `content` is capped at 4,000 characters.
  */
export type ContextMessage = NonNullable<Wire["LiveKitSessionRequest"]["initial_context"]>[number];

/**
 * DERIVATION: camelCase editing options curate the wire's snake_case support_edits fields.
 * Rewrite the clip instead of replaying it as shot: her loop, streamed through a video
 * editing model under a prose instruction, then lip-synced by the same path as an unedited
 * one. An OPTION on `looping`, not a third mode — the character, the voice, the lip-sync
 * and the response latency are all a plain looping call. Only the pixels behind her change.
 */
export interface VideoEdits {
  /**
   * What to make it look like **when the call opens** — "turn the room into a snowy cabin
   * at night", "give her a red wool scarf". Plain prose, read by a video editing model,
   * NOT by the character: it changes the picture, never her behavior. Behavior goes in
   * `instructions`. 1–1000 chars.
   */
  instruction: string;
  /** Reference image for reference-guided editing ("put THIS hat on her"). Accepted; not yet honored. */
  referenceUrl?: string;
  /**
   * Let the clip be **re-edited during the call**, following the conversation. Omit it and
   * `instruction` is the look for the whole session — the object's PRESENCE is the switch;
   * there is no `enabled` flag to drift from it.
   */
  live?: {
    /**
     * What may be re-edited, when, and what must not — plain prose, read by a model.
     * 1–2000 chars.
     *
     * Three things worth being deliberate about:
     *
     * 1. **These are YOUR rules, not your user's.** They are the policy about what an end
     *    user may do to your character's appearance, so they belong on your server next to
     *    `instructions` — never accepted from a request body.
     * 2. **Say what must NOT change.** The negative clause is the one that does the work:
     *    "only the room — never her face, hair or clothes".
     * 3. **Passthrough is a legitimate brief.** "Re-edit the set to whatever the user
     *    describes" is a complete rule — say so explicitly if that is what you want.
     */
    rules: string;
    /**
     * Seconds a look must hold before the next edit may run, 5–600. Absent ⇒ the server
     * default (30). A floor, not a preference: every edit re-processes the clip and lands
     * as a visible cut.
     */
    cooldownSeconds?: number;
    /**
     * Which machinery runs the re-edit. Omit it and the server picks its default
     * (`"editor"`). A deploy that cannot provide the requested renderer serves the editor
     * lane and says so in its logs — the call still connects.
     */
    renderer?: "editor" | "generative";
  };
}

/**
 * DERIVATION: combines render_backend and support_edits into one exclusive product choice.
 * How the character is rendered.
 *
 * A union rather than optional fields: clips on a generative call is a contradiction, and
 * this makes it unrepresentable instead of silently ignored. `edits` lives on the looping
 * arm BY CONSTRUCTION — edits need a clip to edit, and a generative session has none.
 */
export type VideoPolicy =
  | {
      mode?: "looping";
      /** Rewrite the clip under a prose instruction — one clip, many worlds. */
      edits?: VideoEdits;
    }
  | { mode: "generative" };

/** The session `llm` on the wire, from the published contract. */
type WireLlm = NonNullable<Wire["LiveKitSessionRequest"]["llm"]>;

/**
 * DERIVATION: `backend` and `model` index the contract's `llm`. The endpoint fields are sent as
 * `external_llm`, which the platform marks server-authoritative and therefore REDACTS from the
 * published document; they are generated from the platform's canonical `ExternalLLMEndpoint`
 * JSON Schema, vendored as `spec/external-llm.schema.json` (see `generate-clip-schema.mjs`).
 *
 * Answer this call's turns from an OpenAI-compatible endpoint YOUR SERVER hosts. The platform
 * keeps listening, turn-taking, interruption, her voice and her face; each reply is streamed
 * from `POST {baseUrl}/chat/completions` (https only, `stream: true`) instead of the platform's
 * model. `token` is sent as `Authorization: Bearer <token>` on every turn of this call: mint it
 * per call and short-lived, 16–4096 characters.
 *
 * Enabled per workspace: a workspace without it, or an endpoint host it has not allowlisted, is
 * refused with 403. A failure before the first token of a reply (an error, a stall, an empty
 * answer) speaks that reply from the platform's model instead, so the call never goes silent —
 * unless `failClosed: true`: then that reply fails and no other model speaks for your character.
 *
 * `visibleCharacter: { renderer: "external" }` says YOUR app draws her, independent of `mode`:
 * a `voice` call stays audio-only, and its model is no longer told the caller cannot see her.
 * `performance: "v1"` adds `rta_context` (session, generation, purpose, draft/accepted) to each
 * request, the same identity on each voice-webhook sentence, and admission/cancellation frames
 * for `externalPerformance` on the client. It reports no playout timing.
 */
export type ExternalLlm = Parameters<typeof externalLlmToWire>[0] & {
  backend: Extract<NonNullable<WireLlm["backend"]>, "external">;
  /** Sent as `model`. Omit it to let your endpoint choose. */
  model?: NonNullable<WireLlm["model"]>;
};

/**
 * Speak this call with your own voice. Each sentence she is about to say is POSTed to `url`,
 * signed with `secret` (verify it with `verifyVoiceWebhook`), and the audio you stream back is what
 * she says, lip-synced in both modes.
 *
 * `url` must be https and resolve to a public address; redirects are never followed. `secret` is
 * 16–200 characters and never reaches room or participant metadata. `voiceId` and `language` are
 * echoed in every request. `sampleRate` (default 24000) is the rate of raw `audio/pcm` replies.
 * `timeoutMs` (1000–15000, default 5000) bounds the first audio byte of each attempt and every
 * later gap between chunks.
 *
 * It replaces the built-in voice: a mint carrying `voice` as well is refused with 422.
 */
export type VoiceWebhook = Parameters<typeof voiceWebhookToWire>[0];

/** The signed `voice.synthesize` request your `VoiceWebhook.url` receives, as `verifyVoiceWebhook` returns it. */
export type VoiceWebhookRequest = Wire["VoiceWebhookRequest"];

/** Why your voice webhook failed: the `code` of an in-call voice error. */
export type VoiceWebhookErrorCode = Wire["VoiceWebhookErrorCode"];

/** What YOUR SERVER decides about a call. Never accept any of this from a browser. */
export interface CallPolicy {
  /** Optional server-owned content safety policy. Never accept a selection or disable from the browser. */
  contentPolicy?: Wire["LiveKitSessionRequest"]["content_policy"];
  /** Ask the platform to grant the SDK's optional LiveKit connection history collector. */
  connectionHistory?: boolean;
  /** Optional server recording policy. Omitted means off; obtain user consent before enabling. */
  recording?: RecordingMode;
  /** Her behavior contract — who she is and how she speaks. Max 8000 chars. */
  instructions?: string;
  /** Up to 32 prior messages, replayed as memory. */
  context?: readonly ContextMessage[];
  /** Hard stop in seconds, max 1800. Compute it from the balance you just admitted. */
  maxSeconds?: number;
  /** Speech recognition. `server` for a spoken conversation, `off` if you drive turns. */
  listen?: boolean;
  camera?: Wire["LiveKitSessionRequest"]["camera"];
  /** Optional language and vocabulary hints for speech recognition. Omit languages for automatic detection. */
  transcription?: {
    languageCodes?: NonNullable<Wire["LiveKitSessionRequest"]["transcription"]>["language_codes"];
    /** Prefer at most 100 relevant names or terms; these are recognition hints, not instructions. */
    customVocabulary?: NonNullable<Wire["LiveKitSessionRequest"]["transcription"]>["custom_vocabulary"];
  };
  /** How she is rendered. */
  video?: VideoPolicy;
  /** Voice override for this call; omit to use the avatar's default. */
  voice?: unknown;
  /**
   * Speak with your own voice: your endpoint answers each sentence with audio. Carries a secret,
   * so like `llm` the browser entries of this package cannot send it. See {@link VoiceWebhook}.
   */
  voiceWebhook?: VoiceWebhook;
  /**
   * Let the browser register tools the model may call.
   *
   * This is a CAPABILITY, granted at mint time by your server — it is the gate, and the only
   * off switch. Without it the worker never exposes the registration method, so no page code
   * is reachable from the model at all. Never grant it from a request body.
   *
   * Note the manifest does NOT ride this request: it is registered over RPC after the client
   * connects. Putting tools on the mint returns 422 (the request schema is strict).
   */
  clientTools?: boolean;
  /**
   * Who answers her turns: an endpoint your server hosts. Omit it and the platform's model does.
   * It carries a credential, so it is a server decision like everything here, and the browser
   * entries of this package cannot send it.
   */
  llm?: ExternalLlm;

  /** Receive the two-sided transcript, signed, after the call ends. */
  transcript?: { url: string; secret: string };
  /** Up to 16 string pairs, echoed verbatim on that transcript. */
  metadata?: Record<string, string>;
}

/**
 * What a client needs to join. Treat it as OPAQUE and relay it byte-for-byte — the browser
 * SDK validates it strictly, and adding or wrapping a key throws.
 */
type Grant = Wire["LiveKitSessionGrant"];

export interface CallConnection {
  /** Anima player descriptor when the avatar uses the `anima` renderer (`player_url`, optional `character_id`, `mouth`). */
  anima?: Grant["anima"];
  /** Durable recording metadata. Retrieve a temporary playback URL separately after it is ready. */
  recording?: RecordingArtifact;
  recordingMode?: Grant["recording_mode"];
  recordings?: Grant["recordings"];
  status: Grant["status"];
  sessionId: Grant["session_id"];
  roomName: Grant["room_name"];
  /** Hand these two to `livekit-client` if you are not using the browser SDK. */
  livekitUrl: Grant["livekit_url"];
  participantToken: Grant["participant_token"];
  participantIdentity: Grant["participant_identity"];
  maxSessionSeconds: Grant["max_session_seconds"];
  idleTimeoutSeconds: Grant["idle_timeout_seconds"];
  /** Join before this or the slot returns to the pool. */
  reservationExpiresAt: Grant["reservation_expires_at"];
  /**
   * The untouched server payload. Relay THIS, not the parsed object above.
   *
   * Deliberately NOT derived. It is the whole grant including fields this SDK does not surface,
   * and typing it as the contract's grant would invite reading it field-by-field — which is the
   * habit rule 2 exists to stop. It is opaque on purpose.
   */
  raw: Record<string, unknown>;
}

/**
 * Every slot is busy. Not an error — hold and retry.
 *
 * The field NAMES are this SDK's; the types come from the contract, so a widening upstream
 * cannot silently disagree with what a caller branches on.
 */
export interface CallQueued {
  /** Invented here, not on the wire — it is what makes {@link isQueued} a one-word check. */
  queued: true;
  /**
   * `queue_position` is optional in the contract. `client.ts` coerces an absent one to `null`
   * rather than `undefined`, so this widens deliberately: a caller renders "position unknown"
   * instead of crashing on a queue that has not placed them yet.
   */
  position: NonNullable<Wire["CapacityBusyResponse"]["queue_position"]> | null;
  size: Wire["CapacityBusyResponse"]["queue_size"];
  retryAfterMs: Wire["CapacityBusyResponse"]["recommended_retry_ms"];
  /**
   * The queue's own handle on this attempt. A queued call holds no session id yet, so this is
   * the ONLY thing that can release the place in line — without it a user who closes the tab
   * while waiting keeps their slot until it times out. `null` when the platform did not issue
   * one, which is why it is read rather than assumed.
   */
  queueTicketId: NonNullable<Wire["CapacityBusyResponse"]["queue_ticket_id"]> | null;
}

/**
 * DERIVATION: transitive. A union of {@link CallConnection} and {@link CallQueued}, both of
 * which index the contract — so this follows it without naming it.
 */
export type StartCallResult = CallConnection | CallQueued;

export function isQueued(result: StartCallResult): result is CallQueued {
  return "queued" in result;
}

/**
 * Why a call ended. Diagnostic — it shows on the session record, and every reason frees the
 * slot identically. `page_hide` is the one a tab-close beacon sends; `manual` is an explicit
 * server-side decision.
 */
export type EndCallReason = NonNullable<Wire["LiveKitSessionReleaseRequest"]["reason"]>;

/** The release wire, as the contract declares it. Internal: the two methods below build it. */
export type ReleaseRequest = Wire["LiveKitSessionReleaseRequest"];

export interface EndCallOptions {
  reason?: EndCallReason;
  /**
   * The grant's `capacity_pool` (`call.raw.capacity_pool`), naming where the slot is held so
   * the release cannot miss it. Optional — without it the platform frees against its default
   * placement, which is where calls land today — but if the grant is in hand, pass it.
   */
  capacityPool?: Wire["LiveKitSessionReleaseRequest"]["capacity_pool"];
}

/** The kinds the contract accepts. Derived, so adding one upstream is not a second edit here. */
export type AssetKind = Wire["Asset"]["kind"];

export type Asset = Pick<Wire["Asset"], "id" | "kind"> & {
  /**
   * The contract declares these REQUIRED and non-nullable. This half of the SDK does no
   * runtime validation, and client.ts coerces a missing or wrong-typed value to `null` rather
   * than handing back `undefined` — so the type says `| null` deliberately, widening what the
   * contract promises rather than deriving it unchanged. A proxy that drops a field, or a
   * server a version behind, is the case that coercion exists for.
   */
  contentType: Wire["Asset"]["contentType"] | null;
  sizeBytes: Wire["Asset"]["sizeBytes"] | null;
  /**
   * Public, unguessable, range-capable. Feed straight into a state url.
   *
   * The contract calls this `publicUrl`; it is surfaced as `url` because that is what it is
   * used for. Black-box testing caught the mapper reading the wrong name and handing back
   * `undefined` — hence the regression test. The RENAME is the ergonomics; the type comes
   * from the contract, so the two cannot drift apart.
   */
  url: Wire["Asset"]["publicUrl"];
  /**
   * Open on purpose: this is a response field, and a reader that treats a status it has
   * never heard of as an error breaks the next time one is added. `(string & {})` rather
   * than a bare `string`, which would absorb the literals and lose the autocomplete — so
   * this widens what the contract declares rather than deriving it unchanged.
   */
  status: Wire["Asset"]["status"] | (string & {});
};

/**
 * How an Anima character's body is rendered:
 * - `"rig"`: full 2.5D layered rig (head + body).
 * - `"video"`: stacked-alpha video body below the collar composited with the live 2.5D rig head.
 */
export const ANIMA_BODY_MODES = ["rig", "video"] as const;

/** DERIVATION: SDK-owned Anima body presentation mode (`"rig"` vs `"video"`), persisted in `settings.anima.body` until promoted to a top-level contract field. */
export type AnimaBodyMode = (typeof ANIMA_BODY_MODES)[number];

/** The character renderer: platform-rendered video (`"video"`) or interactive 2.5D Anima (`"anima"`). */
export type AvatarRenderer = Wire["Avatar"]["renderer"];

/** DERIVATION: the explicit voice selector derives from the generated `explicitAvatarVoiceSchema` (OpenAPI's required-only union widens to `unknown` in `openapi-typescript`). */
export type ExplicitAvatarVoice = z.input<typeof explicitAvatarVoiceSchema>;

/**
 * Motion library declaration for an Anima video body (`anima.body === "video"`).
 * Reuses the exact same `clips` / `idle` / `on` / `actions` contract as video avatars (`setClipLibrary`),
 * without `expectedRevision` because avatar creation has no prior revision.
 */
export type AnimaVideoBodyMotion = Omit<Wire["PutAvatarClipsRequest"], "expectedRevision">;

type AnimaPlayerAnchor =
  | NonNullable<Wire["CreateAvatarRequest"]["anima"]>
  | { playerUrl?: never; characterId?: never };

type NoAnimaVideoBodyMotion = {
  clips?: never;
  idle?: never;
  on?: never;
  actions?: never;
};

/**
 * DERIVATION: combines the wire's `CreateAvatarRequest["anima"]` with SDK-owned `body` (`"rig"` | `"video"`)
 * and reuses `AnimaVideoBodyMotion` (`PutAvatarClipsRequest` without `expectedRevision`) on the `"video"` arm only,
 * making rig-with-video-clips unrepresentable at compile time.
 *
 * Anima character descriptor passed to `createAvatar({ renderer: "anima", ... })`.
 * Either attach a hosted Anima player (`playerUrl`, optional `characterId`, optional `body`),
 * or declare `body` (`"rig"` | `"video"`) ahead of attaching `playerUrl` via `updateAvatar`.
 * When `body: "video"`, you may also declare `clips` / `idle` / `on` / `actions` using the
 * same motion library contract as video avatars.
 */
export type AnimaCreateSpec =
  | (NonNullable<Wire["CreateAvatarRequest"]["anima"]> & { body?: Extract<AnimaBodyMode, "rig"> } & NoAnimaVideoBodyMotion)
  | ({ playerUrl?: never; characterId?: never; body: Extract<AnimaBodyMode, "rig"> } & NoAnimaVideoBodyMotion)
  | (AnimaPlayerAnchor & { body: Extract<AnimaBodyMode, "video"> } & (AnimaVideoBodyMotion | NoAnimaVideoBodyMotion));

/** DERIVATION: the generated creation schema curates an explicit voice for an Anima avatar (app-owned rig and rendering). */
export type CreateAnimaAvatarInput = z.input<typeof createAnimaAvatarInputSchema>;

/**
 * DERIVATION: converges `createAvatar` across video (`renderer?: "video"`) and Anima (`renderer: "anima"`)
 * while indexing the platform's `CreateAvatarRequest` fields and rejecting incompatible cross-renderer combinations.
 */
export type CreateVideoAvatarInput =
  | {
      displayName: Wire["CreateAvatarRequest"]["displayName"];
      renderer?: Extract<Wire["Avatar"]["renderer"], "video">;
      /** Public portrait image URL; the SDK registers a remote image asset before creating the avatar. */
      imageUrl: string;
      sourceKind?: never;
      sourceAssetId?: never;
      /** Art direction for the generated resting loop. */
      motionPrompt?: Wire["CreateAvatarRequest"]["motionPrompt"];
      voice?: unknown;
      settings?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      anima?: never;
    }
  | {
      displayName: Wire["CreateAvatarRequest"]["displayName"];
      renderer?: Extract<Wire["Avatar"]["renderer"], "video">;
      sourceKind: Wire["CreateAvatarRequest"]["sourceKind"];
      sourceAssetId: NonNullable<Wire["CreateAvatarRequest"]["sourceAssetId"]>;
      imageUrl?: never;
      /** Art direction for the generated resting loop (image sources only). */
      motionPrompt?: Wire["CreateAvatarRequest"]["motionPrompt"];
      voice?: unknown;
      settings?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      anima?: never;
    };

/**
 * DERIVATION: extends `CreateAnimaAvatarInput` with the `"anima"` renderer discriminant and `AnimaCreateSpec`
 * (`body?: "rig"` vs `body: "video"`). Top-level `motionPrompt` (resting video-body loop prompt) is accepted
 * on the `body: "video"` arm — matching video avatars — and forbidden on rig avatars.
 */
export type CreateAnimaAvatarUnifiedInput =
  | (Omit<CreateAnimaAvatarInput, "anima"> & {
      renderer: Extract<Wire["Avatar"]["renderer"], "anima">;
      anima?: Extract<AnimaCreateSpec, { body?: "rig" }>;
      motionPrompt?: never;
    })
  | (Omit<CreateAnimaAvatarInput, "anima"> & {
      renderer: Extract<Wire["Avatar"]["renderer"], "anima">;
      anima: Extract<AnimaCreateSpec, { body: "video" }>;
      /** Art direction for the Anima video body's resting loop (same contract as video avatars). */
      motionPrompt?: Wire["CreateAvatarRequest"]["motionPrompt"];
    });

/**
 * DERIVATION: transitive union of {@link CreateVideoAvatarInput} and {@link CreateAnimaAvatarUnifiedInput},
 * giving callers one `createAvatar(...)` entry point for both video and Anima avatars.
 */
export type CreateAvatarInput = CreateVideoAvatarInput | CreateAnimaAvatarUnifiedInput;

/** DERIVATION: the complete generated platform response, validated by createAvatar({ renderer: "anima" }) and createAnimaAvatar. */
export type RegisteredAvatar = z.output<typeof avatarResponseSchema>;

export type Avatar = Pick<
  Wire["Avatar"],
  | "id"
  | "displayName"
  | "renderer"
  | "sourceKind"
  | "status"
  | "defaultVoiceId"
  | "sourceAssetId"
  | "error"
  | "idleVideoStatus"
  | "anima"
>;

/**
 * The patch `updateAvatar` sends — the two fields an integrator re-points after creation.
 * The contract's `UpdateAvatarRequest` carries more (llm, persona, art direction…); that is
 * dashboard machinery this surface deliberately does not model.
 *
 * `sourceAssetId` and `anchorTimeMs` are deliberately NOT here: the platform refuses them
 * alongside any other field, so folding them in would let this type spell a request that can
 * only ever 422. They get their own methods — `swapSource` and `retimeAnchor`.
 */
export type AvatarUpdate = Pick<Wire["UpdateAvatarRequest"], "displayName" | "defaultVoiceId" | "anima">;

/**
 * Re-shoot the character: `sourceAssetId` becomes the avatar's new resting loop, and the
 * whole clip library re-renders against an anchor re-derived from that footage.
 *
 * `anchorTimeMs` picks the anchor frame OF THE NEW SOURCE (default 0) — frame 0 of a real
 * take is sometimes mid-blink. It is the only field that may accompany a source swap.
 */
export type AvatarSourceSwap = Required<Pick<Wire["UpdateAvatarRequest"], "sourceAssetId">> &
  Pick<Wire["UpdateAvatarRequest"], "anchorTimeMs">;

/**
 * One billable session — when it ran, how long it was billable for, what it cost.
 *
 * `activeSeconds` is billable wall time in SECONDS and is null until the session settles;
 * `metadata` is whatever you passed to `startCall`, `{}` if you passed nothing.
 * DERIVATION: the generated runtime page preserves finite propertyNames records that
 * openapi-typescript currently widens to string index signatures.
 */
export type UsageSession = UsageSessionPage["sessions"][number];

/** The validated wire page with `data` renamed to `sessions`; pagination is unchanged. */
export type UsageSessionPage = ReturnType<typeof toSessionsPage>;

/**
 * Session window, tenant-owned user filter and pagination from the canonical query contract.
 * DERIVATION: speechDiagnostics is a product boolean for the canonical header's opt-in ability,
 * not a query parameter. Only true sends that header; false and omission leave it absent.
 */
export type ListSessionsOptions = NonNullable<operations["listUsageSessions"]["parameters"]["query"]> & {
  speechDiagnostics?: NonNullable<operations["listUsageSessions"]["parameters"]["header"]>["X-RTA-Speech-Diagnostics"] extends "1" | undefined ? boolean : never;
};

type CreateRenderWire = Wire["CreateRenderRequest"];
type OptionalModel<V> = V extends { model: unknown } ? Omit<V, "model"> & Partial<Pick<V, "model">> : V;

/**
 * A pre-rendered video request: the avatar, an optional voice, and the script as `shots`.
 * Everything in one shot happens at the same time; shots play one after another. The body is
 * camelCase on the wire too, so it is sent exactly as given, except the inline `voice`, which is
 * the live call's snake_case voice object (`voice_id`).
 *
 * The voice is `voiceId` (a voice from the workspace's voice library), or `voice` (an inline Fish
 * voice), or neither (the avatar's own). Only a Fish voice renders: an inline voice of another
 * provider, and an avatar whose own voice is not Fish when neither was sent, are
 * `422 voice_unavailable`.
 *
 * DERIVATION: every field indexes `CreateRenderRequest`; two rules the generator drops are
 * restated. The published `not: { required: ["voice", "voiceId"] }` (the platform refuses both
 * with 422) is the either/or union, so sending both fails to compile. And `voice.model` has a
 * published default that openapi-typescript renders as required; the wire accepts it omitted.
 */
export type CreateRenderInput = Omit<CreateRenderWire, "voice" | "voiceId"> & (
  | { voice?: OptionalModel<NonNullable<CreateRenderWire["voice"]>>; voiceId?: never }
  | { voice?: never; voiceId?: CreateRenderWire["voiceId"] }
);

/** One shot: `clipId` is what she does, `say` what she says, `pauseAfterMs` the silence after it. */
export type RenderShot = Wire["CreateRenderRequest"]["shots"][number];

export type CreditBalance = Pick<
  Wire["CreditBalance"],
  "balanceCreditMicros" | "reservedCreditMicros"
>;

/**
 * Complete desired sources and behavior; expectedRevision protects concurrent edits.
 *
 * The avatar's stored source is the implicit rest state — never declared here, so "primary"
 * is a reserved id. `idle.clips` are variations on resting, drawn uniformly and never twice
 * running; `idle.weight` says how often a variation plays instead of resting. `actions` are
 * requestable by description, never automatic.
 */
export type ClipLibraryDeclaration = Wire["PutAvatarClipsRequest"];
export type ClipDeclaration = Wire["PutAvatarClipsRequest"]["clips"][string];

/** The two ways a declared clip gets its pixels. Exactly one — an object carrying both is rejected. */
export type ClipSource = Wire["PutAvatarClipsRequest"]["clips"][string]["source"];

/**
 * One clip row as the platform reports it. `status` is JOB state, not serveability: `url` is
 * the SERVING asset and may stay non-null while a re-render is `generating` or has `failed` —
 * the previous take keeps serving. An uploaded clip that fails pose validation carries the
 * structured verdict in `poseCheck` and the reason in `error`.
 */
export type AvatarClip = Wire["ListAvatarClipsResponse"]["data"][number];

/**
 * The library as `listClips` reports it: every non-retired clip plus the avatar-level facts —
 * the declaration `revision` (0 = still creation-owned), the anchor generation, and the
 * rest-pose `anchor` the clips splice against (null only while a video-sourced avatar's
 * anchor frame has not been derived yet).
 */
export type ClipLibrary = Wire["ListAvatarClipsResponse"];

/** How a declaration reconciled against the previous library — by `clipId`. */
export type ClipLibraryPlan = Wire["PutAvatarClipsResponse"]["plan"];

/** The accepted declaration's answer: the post-apply library plus how it reconciled. */
export type ClipLibraryUpdate = Wire["PutAvatarClipsResponse"];

/**
 * The accepted re-direct. `servingUrl` is the loop she is playing RIGHT NOW — the previous
 * one, which keeps serving for the whole render. A caller that treated the new description
 * as live on acceptance would be lying to its user for minutes; this is the field that lets
 * it say "being re-directed" while still showing the real thing.
 */
export type LoopRedirect = Wire["PutAvatarLoopResponse"];

/**
 * DERIVATION: preserves the SDK's existing, shipped webhook surface.
 *
 * The public contract now describes this body plus optional provenance fields. Worker
 * emission of that extension is still unverified, so room-message input attribution does
 * not add it to the SDK's webhook API. Keep this declaration until that delivery path is
 * verified; verifyTranscript continues to preserve all JSON fields at runtime.
 */
/** The signed payload delivered to `CallPolicy.transcript.url` after a call ends. */
export interface TranscriptPayload {
  type: "session.transcript";
  session_id: string;
  avatar_id: string;
  mode: CallMode;
  started_at: number;
  ended_at: number;
  seconds: number;
  /** True when a very long call exceeded the buffer and the transcript is partial. */
  truncated: boolean;
  segments: Array<{
    role: "user" | "assistant";
    text: string;
    ts: number;
    /** She was cut off — this text is only what she actually said out loud. */
    interrupted?: boolean;
  }>;
  /**
   * The tool calls the model acted on, in order — absent when the session ran none. An
   * entry without `ok` means the call produced nothing the model saw. `arguments` and
   * `result`/`error` are truncated to 2,000 chars each: this is a history, not a replay.
   */
  tool_calls?: Array<{
    name: string;
    call_id: string;
    /** The raw JSON arguments string, exactly as the model sent it. */
    arguments: string;
    ts: number;
    ok?: boolean;
    result?: string;
    error?: string;
    duration_ms?: number;
  }>;
  /** True when the session ran more tool calls than the buffer holds — the tail is missing. */
  tool_calls_truncated?: boolean;
  client_metadata: Record<string, string>;
}
