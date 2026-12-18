# realtime-avatar: the Realtime Avatar (realtimeavatar.ai) SDK for real-time AI avatars

The TypeScript SDK for [Realtime Avatar](https://realtimeavatar.ai/?utm_source=npm), the
real-time AI avatar API: a live character your users can talk to, with voice, or voice and
lip-synced video. She listens while she speaks, so you can interrupt her mid-sentence and she
stops, the way a person stops. One install gives you the server client, route adapters for
Next.js, Express, Hono and TanStack Start, and React and React Native bindings.

- **Pricing:** one meter, seconds on air, billed by the second. Current plans and per-minute
  rates: [realtimeavatar.ai/pricing](https://realtimeavatar.ai/pricing?utm_source=npm).
- **Free sandbox:** a [test key](https://realtimeavatar.ai/signup?utm_source=npm) with enough
  credit to build one avatar and try a call. No card.

```bash
npm install --save-exact realtime-avatar@0.46.0
```

```ts
import { RealtimeAvatar, isQueued } from "realtime-avatar";

const rta = new RealtimeAvatar({ apiKey: process.env.REALTIME_AVATAR_API_KEY! });

// On your server. The client picks WHO to call; you decide everything about the call.
const call = await rta.startCall({
  avatarId: "ava_…",
  instructions: "You are Rin. Short, warm, specific sentences.",
  maxSeconds: 600,
});

// Every slot busy: a place in line, not a call. 429 is how the browser client tells them apart.
if (isQueued(call)) return Response.json(call, { status: 429 });
return Response.json(call.raw);   // relay to the browser byte-for-byte
```

That is the whole server half. The client joins with the payload and renders her.

## React Native compatibility

`/react-native` requires **LiveKit React Native 3** and accepts either WebRTC stack it ships on.
Peer ranges: `@livekit/react-native` `^3.0.0`, `@livekit/react-native-webrtc` `^144.2.0 || ^150.2.0`,
`livekit-client` `^2.22.3`. The SDK's tests run on this exact group:

```bash
npm install --save-exact @livekit/react-native@3.2.0 @livekit/react-native-webrtc@150.2.0 livekit-client@2.26.2 @livekit/components-react@2.9.26
```

The previous group, which the tests ran on from 0.24.0 through 0.41.0, is still accepted for
binaries already built on it:

```bash
npm install --save-exact @livekit/react-native@3.0.0 @livekit/react-native-webrtc@144.2.0 livekit-client@2.22.3 @livekit/components-react@2.9.21
```

Do not mix them: `@livekit/react-native` 3.1 and later require WebRTC 150, and 3.0 requires 144.
WebRTC 150 renames its Android native package from `com.oney.WebRTCModule` to
`io.livekit.reactnative.webrtc`; the SDK names neither, but an app with its own native code,
ProGuard/R8 keep rules or a config plugin that names the old package must update them.
`@livekit/components-react@2.9.26` resolves `@livekit/components-core@0.12.17`. Keep a single resolved
components-react instance: the native room provides its context and the SDK's shared hooks consume
that same context. SDK checks use React 19.2.7 and React Native 0.81.5, and the web binding uses
the same client. Client 2.22.3 and later bring `machina@7.0.1`, whose Node engine is `>=22.22`; use
Node 22.22 or newer for client/native tooling. This does not change the dependency-free server
entry's Node floor.

Call the SDK's re-exported `registerGlobals()` once at app startup, before creating rooms. RN3
configures iOS audio natively by default; do not reintroduce the deprecated JavaScript audio
management callback. `RealtimeAvatarLiveKitRoom` retains the existing `AudioSession.startAudioSession`
and `stopAudioSession` lifecycle while a grant and `connect` intent are present. Apps that own audio
configuration or coordinate overlapping calls must pass `manageAudioSession={false}` and own that
lifecycle; the hook is not a shared audio-session lease. Camera publication still requires both the
server grant's permission and the caller's opt-in. Room callbacks/options continue to use LiveKit's
public types and implementation; no separate connection state machine is introduced.

**The room connects on the commit its grant mounts it.** LiveKit's room component adopts a room in
one commit and connects it in the next, after the whole in-room tree has rendered and run its
effects. `RealtimeAvatarLiveKitRoom` (web and native) instead builds one room per grant with the SDK's
room options, or adopts the `room` you pass, and starts `connect` itself; LiveKit's own connect then
joins that attempt. Unmount, or a new grant, disconnects it. If the signal connects before LiveKit's
component is listening, the room still publishes your `audio`/`video` once.

**With `connect={false}` and a grant, the room prepares the grant's connection** with
`prepareConnection(url, token)` on that same room. On LiveKit Cloud this picks and pins the region the
later `connect` dials, which only works on the room instance that connects. The first grant of a
session starts connecting immediately, so there it is not called: `connect` fetches the region
settings itself, and a prepare racing it cannot pin anything. Before any grant exists, the SDK warms
only the LiveKit host, without a token (there is none yet).

**On Android, the microphone is published after her first video frame.** Android's
react-native-webrtc runs every WebRTC operation on one native thread, so a microphone capture and
publish started at join queues ahead of the avatar video's subscription answer and its first frame.
`RealtimeAvatarLiveKitRoom` holds the microphone until her video receiver reports a frame, the agent
declares a voice call, or 12 seconds pass, whichever is first, and never holds it again for that
grant. Meanwhile `microphone.status` reads `pending`. A grant `useLiveKitAvatarGrant` minted with
`mode: "voice"` is not held. Pass `microphoneAfterVideo={false}` for a voice grant minted any other way,
or to publish at join. That includes a native app minting through `realtime-avatar/react` (a separate
bundle that does not share the record) or copying the grant into a new object: either loses the voice
default. An explicit unmute during the hold publishes at once, and the release then
leaves the microphone as the app set it. Mute through the room's `audio` prop (as
`useRealtimeSession`'s `microphoneMuted` does): a mute made while nothing is published is not visible
to the release. Her video's stats are read for the first frame every 500 ms, starting 500 ms after
the subscription. iOS does not hold.

**On WebRTC 150 the room keeps SCTP snap on.** `@livekit/react-native` 3.1 and later enable it by
default in the `RTCPeerConnection` constructor, but livekit-client re-applies its configuration when
the join answers, and react-native-webrtc rebuilds that configuration without the flag. The room
therefore joins with `connectOptions.rtcConfig.enableSctpSnap: true` unless you set it; WebRTC 144
ignores the key.

**On iOS, the room also clears an input mute an earlier call left on the app.** A server-closed room
can leave iOS 26's per-app input mute set, so later calls publish an unmuted track of silence. Each
time the room's own microphone goes live, `RealtimeAvatarLiveKitRoom` round-trips the audio engine's
mute once so the engine writes "unmuted" itself (iOS with the Voice Processing mute mode only; never
on Android). A room you compose yourself needs `useClearStaleInputMute(room)` inside it.

**Moving between the two WebRTC stacks is a native build upgrade, not an OTA-only change.** Rebuild
the iOS and Android binaries before shipping JavaScript that requires the new group, and keep each
installed binary's OTA runtime/channel on the group it was built with.

The packaged-entry regression suite mounts the built `/react-native` adapter with the installed
RN3 room and audio implementations, real React/LiveKit hooks, and shared contexts. It checks room
props, microphone/camera policy, callbacks, start/stop intent, redial, listener cleanup, the connect
on the grant's commit, the Android microphone hold and the SCTP snap connect option. It mocks
native module calls, network connection and media capture; it does **not** prove native binary
linking, `registerGlobals`, RTCView rendering, permissions, Bluetooth/speaker routing, interruption
recovery, asynchronous OS audio teardown, or overlapping-room ownership. Test these on iOS and
Android devices, including repeated call/redial and background/foreground transitions, before a
consumer release.

## Optional call recordings

Your server decides whether to record after your application obtains consent:

```ts
const call = await rta.startCall({ avatarId, recording: "audio_video" });
if (!isQueued(call) && call.recording) {
  await saveRecordingId(call.sessionId, call.recording.recordingId);
}

// Later, in your authenticated admin backend:
const recording = await rta.getRecording(recordingId);
if (recording.status === "ready") {
  const { url, expiresAt } = await rta.getRecordingAccess(recordingId);
  // Return this short-lived access to the authorized viewer.
}
```

Omitted or `"off"` disables recording. `"audio"` records published user and avatar audio;
`"video"` records published video without audio; `"audio_video"` keeps both on one media timeline.
`"participants"` keeps each participant's voice and camera in its own continuous file.
`"tracks"` saves separate published audio/video tracks and replacement-camera segments;
use `listRecordings({ sessionId: call.sessionId })` because its initial grant omits recording
metadata so older installed clients remain compatible.
Recording does not enable the microphone, camera, or screen sharing. Only tracks that participants
authorize and publish can be recorded.

Recordings may finish processing after a call ends. Use `listRecordings({ sessionId })` to find
them, or refresh `getRecording(recordingId)` while processing. These methods and
`getRecordingAccess` require a server key with `recordings:read`.

Save `recordingId`, not a playback URL. Files are retained until `retainedUntil` (the platform's
existing default is 36,500 days); each URL expires at `expiresAt` (up to one hour, capped by retention). Obtain fresh
access before replaying or seeking after expiry. An expired URL does not delete the file.
Treat the URL as private: anyone who has it can play that file until it expires.
This is the existing platform retention policy, not a new SDK setting or extension.

For participant replay, pass every ready `{ recording, url }` asset to `RecordingPlayer`
from `realtime-avatar/react`. It accepts combined participant MP4s and separate audio/video
segments, including camera republication. Follow `nextCursor` when listing a session's recordings.
The optional `mediaStartOffsetMs` preserves a file's first native media timestamp; it delays
that track's visibility without shifting its playback clock. The player preserves native
timestamps across gaps and uses the artifact's duration instead of an initially truncated
WebM container duration. `mediaMutedIntervalsMs` hides a muted camera while keeping media
clocks and audio running, including audio carried by a legacy combined file.

## Optional connection history

Set `connectionHistory: true` in the server's `startCall` policy when the caller needs a
tenant-scoped LiveKit quality timeline. The SDK enables its collector only when RTA grants the
single-session capability. It receives the bridge's existing LiveKit connection snapshots,
deduplicates changes, batches at most 32 observations, and stops at 240; it does not poll WebRTC
statistics or own reconnect logic. Upload failures are bounded and never interrupt a call.

```ts
const call = await rta.startCall({ avatarId, connectionHistory: true });
// Relay call.raw unchanged. The browser SDK uploads capability-gated observations automatically.
const history = await rta.getConnectionHistory(call.sessionId);
```

History is an observation of native connection state and publisher quality. It is not a recording,
packet-loss report, or proof that a device rendered or played a track. The read requires
`usage:read`; store the session ID and fetch history from your authorized backend.

Transcript delivery remains the signed `transcript` webhook configured on `startCall`. Join the
transcript and recordings by `sessionId`; keep your own script revision with that call. Transcript
timestamps describe conversation turns and do not by themselves establish frame-accurate media
alignment for lip-sync analysis.

Client-safe Zod schemas and derived types are available from `realtime-avatar/recording`.
They are the same executable contract used by the service, verified against the published digest.

```mermaid
---
title: Recording ownership and private playback
---
flowchart LR
  App[Application server: consent and recording policy] --> RTA[RTA: call and recording lifecycle]
  RTA --> Media[Media provider: record published tracks]
  Media --> Storage[Private media storage]
  RTA --> Metadata[Recording ID and session ID]
  Admin[Authorized admin backend] --> RTA
  RTA --> Access[Temporary playback URL]
  Access --> Player[Video or audio player]
  Storage --> Player
```

New here? The [quickstart](https://realtimeavatar.ai/docs/quickstart?utm_source=npm) goes from an API key to a
working call, and a [sandbox key](https://realtimeavatar.ai/signup?utm_source=npm) is free with no card. Mount
the server half on your framework:
[Next.js](https://realtimeavatar.ai/docs/nextjs?utm_source=npm) ·
[Express](https://realtimeavatar.ai/docs/express?utm_source=npm) ·
[Hono, Workers, Bun, Deno](https://realtimeavatar.ai/docs/hono?utm_source=npm) ·
[TanStack Start](https://realtimeavatar.ai/docs/tanstack-start?utm_source=npm), and render it with
[React or React Native](https://realtimeavatar.ai/docs/react?utm_source=npm).

Using a coding agent? Point it at [`AGENTS.md`](../../AGENTS.md) and give it the
[MCP server](https://realtimeavatar.ai/docs/mcp?utm_source=npm) so it can read your real avatar ids instead of
inventing them.

---

## What you get

| | |
| --- | --- |
| **Voice or video** | The same call, the same code. `mode: "voice"` is audio-only and cheaper. |
| **Full-duplex** | Interrupt her and she stops. A cough does not derail her. A pause is not the end of your turn. |
| **Your character** | Your footage, your voice, your persona — not a stock presenter. |
| **Your tools** | You run them; you feed the result back into a turn. Nothing calls your API on your behalf. |
| **One meter, by the second** | Seconds on air, not rounded up to the minute, with speech recognition, the LLM, the voice and the video included. Plans and per-minute rates: [pricing](https://realtimeavatar.ai/pricing?utm_source=npm). |

---

## The shape of an integration

```
your client  ──▶  your backend  ──▶  Realtime Avatar
                  (holds the key,      (capacity, listening,
                   decides the call)    thinking, speaking, rendering)
     ◀────────── live audio + video, and she is listening ──────────
```

Two facts follow from that picture and drive everything else:

1. **The key is server-only.** A browser holding it can start unlimited calls on your
   account. The constructor throws in a browser runtime so that fails loudly, not silently.
2. **The connection payload is opaque.** Relay `call.raw` untouched — the browser client
   validates it strictly.

---

## Speech without a live call

```ts
const speech = await rta.createSpeech(voiceId, { text: "Hello!", format: "wav" }, { signal });
return new Response(speech.bytes, { headers: { "content-type": speech.contentType } });
```

Available only from the server entries, `createSpeech` wraps the existing HTTP speech endpoint.
It returns completed audio, **not streaming audio**, and uses **no LiveKit** or live call.
It does not listen or provide full-duplex conversation; live calls remain full duplex.

The exported `createSpeechRequestSchema` owns `CreateSpeechInput`: text is trimmed and must
contain 1–2,000 characters; `format` defaults to `mp3` (or choose `wav`); optional `speed` is
0.5–2 and `language` is a BCP-47 tag. Unknown fields reject. Use a real workspace-accessible
`vce_…` or `voice_…` ID. `SpeechResult` contains `Uint8Array<ArrayBuffer>` bytes, validated
`audio/mpeg` or `audio/wav` content type, and nullable `billedBytes`, `billedCredits`, `requestId`.
Missing metadata stays null; invalid metadata, mismatched media, empty audio or more than
24 MiB rejects. Container signatures are checked, not the full audio codec.

Existing RTA authorization and billing apply: `speech:write`, a paid workspace or purchased
credits, and an accessible voice. Billing counts UTF-8 bytes of trimmed text (one credit per
90 bytes, rounded up, minimum one). The endpoint stores neither text nor audio; callers may
save and replay bytes. Limits are 20 requests per minute and one in progress per workspace.

**No automatic retries**, regardless of client `maxRetries`: the endpoint is not idempotent,
and an ambiguous failure may already be billed. `signal`, `timeoutMs` and `totalTimeoutMs`
cover the request and binary body; an abort does not guarantee that upstream billing stopped.
Caller aborts propagate, timeout aborts are `TimeoutError`, and HTTP errors use the existing
`RealtimeAvatarHttpError` class.

### Streaming speech (unreleased)

`createSpeechStream(voiceId, { text, speed?, language? }, { signal? })` returns an async generator
of `SpeechStreamEvent`, starting the paid request on first iteration. It is server-only, uses
no LiveKit, and leaves `createSpeech` unchanged. Requires platform streaming support; not yet
published. The root/server exports include canonical generated `createSpeechStreamRequestSchema`,
`speechStreamEventSchema`, `speechAlignedTextSchema`, `CreateSpeechStreamRequest`,
`SpeechStreamEvent` and `SpeechAlignedText`. There is no streaming `format` option.

Consume incrementally with `for await`. `started` declares signed 16-bit little-endian PCM,
24 kHz mono. `audio` carries base64 PCM, contiguous zero-based `sequence` and mono-sample
`sampleOffset`; chunks contain whole samples and at most 16 KiB, with a 180-second total cap.
`alignment` carries absolute-second text segments; replace earlier segments with the same
`chunkSeq`, without inferring current-word timing. All events share one UUID `requestId`.
Exactly one terminal follows: `completed` confirms matching `totalSamples`, `billedCredits`
and `billedBytes`; `failed` yields a typed canonical API error even after partial audio.
Read through EOF to reject trailing events. Malformed or truncated streams throw
`RealtimeAvatarError`, while HTTP refusals retain `RealtimeAvatarHttpError`.

The SDK never collects all audio and bounds receive work to 24 MiB total, 256 KiB per event,
and 64 KiB for HTTP error text. `break`, iterator `return()` and caller abort cancel the reader
and fetch, including a pending `next()`. The smaller of `timeoutMs` and `totalTimeoutMs`
covers the entire request/body, including pauses between iterations. **Never automatically
retry** an ambiguous paid request. Cancellation does not prove that billing stopped.

## Custom voice (webhook)

Speak a call in your own voice. Each sentence she is about to say is POSTed, signed, to an
endpoint your server hosts, and the audio it streams back is what she says, lip-synced, in
`avatar` and `voice` mode alike:

```ts
const call = await rta.startCall({
  avatarId,
  voiceWebhook: { url: "https://api.example.com/voice", secret: process.env.VOICE_WEBHOOK_SECRET!, voiceId: "narrator" },
});
```

```ts
// POST https://api.example.com/voice
import { verifyVoiceWebhook } from "realtime-avatar";

const raw = Buffer.from(await request.arrayBuffer());   // the RAW bytes, as for transcripts
const { text, voice_id, output } = await verifyVoiceWebhook(raw, request.headers, process.env.VOICE_WEBHOOK_SECRET!);
return new Response(await myTts(text, voice_id), { headers: { "content-type": "audio/pcm;rate=24000" } });
```

- `voiceWebhook` is `{ url, secret, voiceId?, language?, sampleRate?, timeoutMs? }`, derived from
  the platform's `voice_webhook`. It carries a secret, so only the server entries send it; it
  replaces `voice`, and a mint with both is refused with `422`. The URL must be https.
- Reply `200` with audio, streamed as soon as you have it. `timeoutMs` (default 5000) bounds the
  first audio byte of each attempt and every later gap between chunks. `audio/pcm` (alias
  `audio/raw`) is raw signed 16-bit little-endian mono at `output.sample_rate` (default 24000), or
  name the rate with `audio/pcm;rate=…`; no other raw type is accepted. OpenAI's
  `response_format: "pcm"` is exactly 24 kHz `audio/pcm`. A 2xx with no body (a `204`,
  `Content-Length: 0`, or an empty first chunk) is `voice_webhook_empty_audio`.
- `verifyVoiceWebhook` throws `RealtimeAvatarWebhookError` with a `code` (`missing_signature`,
  `bad_signature`, `stale_timestamp`, `invalid_body`).
- A `401` or `403` from your endpoint ends the call. A timeout, an unreachable endpoint, or a
  `408`, `429` or 5xx is retried once, only before any audio has arrived, as a new POST with a new
  `request_id`. Any other failure, or a retry that fails too, drops the rest of that reply: the
  sentences after it are not POSTed, and the next reply tries again. Repeated failures end the
  call with a fatal error carrying the last failure's code.
- In the client, `onVoiceError` on `useRealtimeSession` and `AvatarCall` fires with
  `{ code, message, status?, fatal, requestId? }`, and `voiceError` holds the last one of this
  call. `fatal` means the call is ending; `onEnded` follows with `failed`.

Working endpoints: `apps/quickstart/nextjs-app-router/app/api/voice/route.ts` and `POST /api/voice`
in `apps/quickstart/python-fastapi/main.py`.

## Pre-rendered video

**Everything in one shot happens at the same time; shots play one after another.**

```ts
const render = await rta.createRender({
  avatarId: "ava_0123456789abcdef0123456789abcdef",
  shots: [
    { clipId: "gesture_send_flower", say: "你终于来了。今天……我有话想对你说。" },
    { clipId: "idle_touch_collar", say: "别笑，我是认真的。", pauseAfterMs: 800 },
    { say: "所以，今晚留下来。" },
  ],
});
const done = await rta.waitForRender(render.id);
if (done.status === "failed") throw new Error(done.error?.message);
const { url, expiresAt } = await rta.getRenderAccess(done.id);   // <video src={url}> plays it
```

She sends the flower while she says the first line, touches her collar while she says the
second and then stays quiet for 800 ms, and says the last line without a new clip. The result is
an MP4 (H.264 + AAC, 25 fps) with the same face, clips, voice and lip-sync as a call, made
offline with no call and no LiveKit room. The avatar id is a placeholder: use your own
`avatarId`, and clip ids from `listClips(avatarId)`.

| Field | What it is |
| --- | --- |
| `avatarId` | The avatar. |
| `voiceId` | A voice from your workspace's voice library. |
| `voice` | An inline Fish voice, the same object a call takes: `{ provider: "fish", voice_id, model?, speed?, emotion?, language? }`. |
| `lipGain` | Mouth-motion amplitude, as on a call. Omit it for the default. |
| `shots` | The script: 1 to 50 shots, played one after another. |
| `shots[].clipId` | What she does: a ready clip from the avatar's clip library, or `"primary"` for the avatar's own video. Omit it to keep the current loop clip. |
| `shots[].say` | What she says, 1 to 1,000 characters after trimming whitespace; a blank `say` is refused. Speech starts when the shot starts. |
| `shots[].pauseAfterMs` | How long she stays silent after speaking, 0 to 10,000 ms. Default 0. |

**How long a shot lasts.** Its speech plus `pauseAfterMs`, or its clip's action if that is
longer, rounded up to 200 ms. A loop clip does not set a shot's length: a shot with only a loop
clip lasts 200 ms, so add `pauseAfterMs` to hold it.

**Which clips loop.** A clip loops if it is `"primary"` or in the avatar's idle pool
(`listClips(avatarId).behavior.idle.clips`); every other clip plays once, so a listening clip
or an action that is not also in the idle pool plays once. The clip list has no per-clip
`playback`; read `behavior.idle.clips` from it.

- **once**, an action: it plays exactly once from its first frame and is never cut. If the shot
  runs longer, she continues on the loop clip from before the shot. The same clip in two shots
  in a row plays twice.
- **loop**: it fills the shot, and the same loop clip in shots in a row continues without
  restarting.

The video opens with about 400 ms and closes with about 600 ms on the current loop clip.

**Where each shot landed.** A `ready` render carries `timeline`, one entry per shot, in order.
Every time is milliseconds from the start of the video.

| Field | What it is |
| --- | --- |
| `index` | The shot's position in your `shots`, from 0. |
| `startMs` · `endMs` | When the shot starts and ends; the next shot starts at `endMs`. |
| `clipId` | The clip the shot played: the one you named, else the loop clip it kept, else `"primary"`. |
| `playback` | `"once"` or `"loop"`. |
| `speechStartMs` · `speechEndMs` | When she starts and stops speaking. `null` when the shot has no `say`. |
| `clipEndMs` | When the action finished. Once clips only, else `null`. |
| `afterClipId` | The loop clip shown after the action, when the shot outlasts it. Once clips only, else `null`. |

- **The key needs `renders:write` to create and `renders:read` to read.** Both are off on a new
  key until you tick them; a key without the scope answers `403 insufficient_scope`.
- **`createRender` returns on acceptance.** A render is `queued`, then `rendering`, then `ready`
  or `failed`. `waitForRender` returns a failed render rather than throwing, so `error.code`
  (`asset_unavailable`, `tts_failed`, `too_long`, `render_failed`) stays a value you can branch
  on. It throws only when its timeout (30 minutes by default) runs out, and that is not a
  failure.
- **A `clipId` must be a READY clip of the avatar, or `"primary"`.** Otherwise the create is
  refused with `422 render_clip_unavailable` before anything is charged. Run `waitForClips`
  after changing the library.
- **The voice is `voiceId`, or `voice`, or neither for the avatar's own.** Sending both does not
  compile, and the platform refuses it with `422`. Only a Fish voice renders: a `voiceId` the
  workspace cannot see is `404 voice_not_found`, and an inline voice of another provider, a
  `voiceId` that is not Fish, or, when neither was sent, an avatar whose own voice is not Fish
  is `422 voice_unavailable`, refused before anything is charged. A render is never quietly
  spoken in another voice. `render.voiceId` is the library voice it spoke with, `null` for an
  inline `voice`.
- **Keep the render id, not the URL.** The URL is signed for an hour; ask `getRenderAccess`
  again for a fresh one. The file itself is kept until you delete the account.
- **Limits.** Every shot sets at least one field (`pauseAfterMs: 0` alone does not count), at
  least one shot has `say`, at most 4,000 characters of `say` in total and 16 different clips
  besides `"primary"`. A script whose video would run past 180 seconds is refused with
  `400 render_too_long` before any credits are held. A workspace may have 4 renders queued or rendering at once; the
  next is `429 concurrency_limit_reached`, which clears when one settles.
- **Billing.** Per second of rendered video at the live per-second rate. A failed render is not
  charged.

## Input source on room messages

On React and React Native, `session.sendTurn(text)` automatically observes text.
For already recognized speech, bind
`session.createTranscriptSender({ inputSource: "client_stt" })` once per session.
The adapter defaults to `client_stt`; it captures its own default, and accepts a
per-send `{ inputSource: "text" }` override. `sendTurn` accepts the same optional
declaration. Only `text` and `client_stt` are valid client declarations. No speech
recognition engine is included. `instructions` still work on either sender.

`retryTurn()` preserves the resolved source and declaration scope after a timeout,
with a new `turn_id` and `retry_of_turn_id` pointing to the previous attempt.
Room consumers receive the attributes through the existing `lk.chat` text stream.
`useChat().chatMessages` exposes them as `message.attributes`; an imperative receiver
can read `reader.info.attributes` in `registerTextStreamHandler("lk.chat", handler)`.
The observation is `rta.observed_input_source`; the optional declaration and scope
are `rta.declared_input_source` and `rta.input_source_declaration_scope`. Missing
legacy attributes remain unknown. Use one handler owner per topic; a `useChat`
consumer should not register a duplicate raw handler on the same room.

This path needs no inference or platform changes. The consumer must already be
connected to the room, and text-stream messages are not durable webhook deliveries.
The legacy `lk-chat-topic` compatibility path omits attributes. Automatic RTA server
STT attribution and final transcript webhook provenance are separate work. Existing
webhook types and behavior are unchanged.

## Correlated browser audio (opt-in)

For an application-owned character that needs a sentence clock, set server
`llm.audioOutput: "correlated_pcm_v1"` with `performance: "v1"`, `failClosed: true`,
`mode: "voice"`, and `voiceWebhook`; do not also set `voice`. The browser uses
`attachCorrelatedAudio` from `realtime-avatar/browser`, or passes `correlatedAudio:
{ onPosition, onInvalidated, onPlaybackBlocked? }` to `useRealtimeSession`/`AvatarCall`.
The existing room bridge binds to the held grant and actual assistant. `AvatarCall`
disables ordinary audio automatically; composed rooms must use `renderRoomAudio={false}`
and must not mount `RoomAudioRenderer` or `attachRemoteAudio`.

The attachment returns `startAudio(): Promise<void>` and `dispose(): Promise<void>`.
Position callbacks contain header-derived `session_id`, `generation_id`, `utterance_id`,
`stream_id`, `epoch`, consumed integer `samples`, `sampleRate`, and `state:
"playing" | "finished"`. They report source PCM output-clock progress, not physical
audibility. No PCM or analysis is exposed. The player bounds buffering to two seconds,
returns consumed-sample credit, rejects unbound senders and stale epochs, and clears
pending playback on cancellation. Reconnection/agent loss fails closed; obtain a fresh
grant rather than replaying old audio. Default calls are unchanged. This requires the
corresponding platform and worker release; see the root README for the full integration.

## API

Everything is on one class. The full types are in
[`libs/http-client/src/types.ts`](../http-client/src/types.ts) — one file, no import chasing.
Almost every shape in it is **derived** from the published OpenAPI contract rather than declared
beside it, so a field that changes upstream fails the typecheck here. The exceptions are named at
the top of that file with the reason for each: two are gaps in the contract itself (it declares no
query parameters for `GET /v1/usage/sessions`, and the transcript webhook body is not in it at
all), and the `video` policy types are deliberately not one-to-one with the wire.

`contentPolicy: "minor-sexual-content-v1"` is an optional **server-owned** call policy,
serialized as `content_policy`. Omission sends no policy field and preserves existing behavior.
Unknown values, `null`, and disable values are refused before the request is sent. Set it in
`startCall` or a proxy `session` callback, never from browser input: the proxy strips both
`contentPolicy` and `content_policy` from incoming client bodies.

Pre-release contract provenance: this field was generated with
`node scripts/generate-clip-schema.mjs --sync <absolute sibling realtime-policy-platform root>`
from `packages/realtime-avatar-contracts/openapi/realtime-avatar.openapi.json`, then
`npm run spec:types`. The checked-in snapshot is that reviewed platform artifact, not the
older deployed spec. **Before release, deploy the platform and regenerate with `npm run spec`
against its deployed OpenAPI, then run `npm run check`.** Do not hand-edit the generated enum.

```ts
// calls
rta.startCall({ avatarId, mode?, instructions?, context?, maxSeconds?, video?, recording?, connectionHistory?, contentPolicy?, transcript?, metadata?, llm?, voiceWebhook? })
rta.endCall(sessionId, { reason? })     // free an abandoned call's slot; idempotent, never throws
rta.leaveQueue(queueTicketId, { reason? }) // give up a queued call's place in line; idempotent, never throws

// optional recordings; server only, requires recordings:read
rta.listRecordings({ sessionId, limit?, cursor? })
rta.getRecording(recordingId)
rta.getRecordingAccess(recordingId)
rta.getConnectionHistory(sessionId)    // bounded LiveKit observations; requires usage:read

// completed speech audio; server only, no LiveKit, never retried; requires speech:write
rta.createSpeech(voiceId, { text, format?, speed?, language? }, { signal? })
// unreleased streaming candidate; generated SSE events, never retried
rta.createSpeechStream(voiceId, { text, speed?, language? }, { signal? })

// pre-rendered video (MP4, no live call); server only, requires renders:write / renders:read
rta.createRender({ avatarId, voiceId? | voice?, lipGain?, shots })  // 202 queued; one Idempotency-Key across retries
rta.waitForRender(renderId)            // block until ready | failed; RETURNS a failed render, throws only on timeout
rta.getRender(renderId)
rta.listRenders({ limit?, cursor? })
rta.iterateRenders({ limit? })         // every render, paging handled
rta.getRenderAccess(renderId)          // { id, url, expiresAt }; signed for an hour, renew when needed

// avatars
rta.createAvatar({ displayName, imageUrl, motionPrompt?, voice? })                             // video avatar from one portrait image (default)
rta.createAvatar({ displayName, renderer: "anima", voice, motionPrompt?, anima?: { playerUrl?, characterId?, body?: "rig" | "video", clips?, idle?, on?, actions? } })  // interactive 2.5D Anima avatar
rta.createAnimaAvatar({ displayName, voice, anima?, settings?, metadata? })                    // legacy alias for createAvatar({ renderer: "anima", ... })
rta.createAvatarFromImage({ displayName, imageUrl, motionPrompt?, voice? })                    // legacy alias for createAvatar({ imageUrl, ... })
rta.createAvatarFromVideo({ displayName, videoUrl, voice? })                                   // DEPRECATED — closed, 422
rta.listAvatars()
rta.getAvatar(avatarId)
rta.updateAvatar(avatarId, patch)       // re-point displayName / defaultVoiceId / anima
rta.swapSource(avatarId, { sourceAssetId, anchorTimeMs? })  // re-shoot her: new loop, library re-renders
rta.retimeAnchor(avatarId, anchorTimeMs)                    // same loop, different rest frame
rta.deleteAvatar(avatarId)

// clip library — declared as JSON, never as URLs
rta.setClipLibrary(avatarId, { expectedRevision, clips, idle?, on?, actions? })  // full source record + behavior; revision required
rta.setLoop(avatarId, { motionPrompt })     // re-direct the RESTING LOOP; clips untouched
rta.waitForLoop(avatarId)               // block until it settles; THROWS if it failed
rta.waitForClips(avatarId)              // block until nothing is still rendering
rta.listClips(avatarId)                 // rows + revision, anchor, eligibility

// assets
rta.createRemoteAsset({ kind, remoteUrl })
rta.uploadAsset(file, { kind })

// billing
rta.creditBalance()                                 // balance + reserved
rta.listSessions({ from, to, endUserId })           // per-session: when, how long, what it cost
rta.iterateSessions({ from, to })                   // the same, paging handled

// webhooks
verifyTranscript(rawBytes, headers, secret)
verifyVoiceWebhook(rawBytes, headers, secret)   // one sentence to speak, typed; see "Custom voice (webhook)"

// contract values; also exported by realtime-avatar/react and /react-native
fishTtsModelSchema.safeParse(storedModelId)     // a Fish model id you stored -> FishTtsModel, or a failure
DEFAULT_FISH_TTS_MODEL                          // the platform's Fish default model
```

**A Fish model id you stored is validated once, with the SDK's own list.** Both values are
generated from the platform's contract: every live and deprecated id it accepts, and its
default. `fishTtsModelSchema.safeParse(row.model)` returns the public `FishTtsModel` on success,
so the voice you build needs no cast and your code keeps no copy of the list. Do it where the
stored string enters your server, and decide there what a refused id falls back to.

```ts
import { DEFAULT_FISH_TTS_MODEL, fishTtsModelSchema, type VoiceSpecInput } from "realtime-avatar/react";

const parsed = fishTtsModelSchema.safeParse(row.model);
const voice: VoiceSpecInput = {
  provider: "fish",
  voice_id: row.voiceId,
  model: parsed.success ? parsed.data : DEFAULT_FISH_TTS_MODEL,
};
```

### Create a video or Anima avatar through `createAvatar`

```ts
// Video avatar (default renderer: "video")
const videoAvatar = await rta.createAvatar({
  displayName: "Rin",
  imageUrl: "https://example.com/rin.png",
  motionPrompt: "settles into frame, breathes gently, a slow blink",
});

// Interactive 2.5D Anima avatar (rig or video body — video body shares video avatar motionPrompt + clips)
const animaAvatar = await rta.createAvatar({
  displayName: "Yinfeng",
  renderer: "anima",
  voice: { provider: "fish", voice_id: "your-provider-voice-id", model: "s2-pro" },
  motionPrompt: "gentle natural breathing, relaxed shoulders, subtle fabric motion",
  anima: {
    playerUrl: "https://anima.example.com/talk/engine/?character=yinfeng&host=rta",
    characterId: "yinfeng",
    body: "video", // "rig" | "video"
    clips: {
      listen_nod: { source: { motionPrompt: "softly leans in with an attentive nod", durationSeconds: 5 } },
      wave_hi: { source: { motionPrompt: "raises one hand to wave warmly, then lowers to rest", durationSeconds: 5 } },
    },
    on: { userSpeechStarted: { clips: ["listen_nod"] } },
    actions: {
      wave: { description: "Warm greeting wave", clips: ["wave_hi"] },
    },
  },
  metadata: { characterId: "yinfeng" },
});
const call = await rta.startCall({ avatarId: animaAvatar.id, mode: "avatar" });
```

`rta.createAvatar(...)` converges avatar creation for both video and Anima renderers
(`createAvatarFromImage` and `createAnimaAvatar` delegate to it as legacy aliases). For
`renderer: "anima"`, one `POST /avatars` sends `renderer: "anima"`, `sourceKind: "image"`, the
explicit voice selector, strict `anima: { playerUrl, characterId? }` when `playerUrl` is provided,
and persists `anima.body` (`"rig"` | `"video"`), optional video-body `motionPrompt`, and validated
clip library `motion` (`clips` / `idle` / `on` / `actions`, sharing `clipLibraryDeclarationSchema`
with video avatars) under `settings.anima`. Source fields, `motionPrompt` or clip fields when
`anima.body !== "video"`, invalid `anima.body`, `characterId` without `playerUrl`, malformed clip
declarations, and automatic voice descriptions are refused before network I/O. `startCall` also
surfaces typed `call.anima` when `grant.anima` is present while leaving `call.raw` untouched, and
`<AvatarCall />` bridges mouth articulation, conversation states (`listening` / `thinking` /
`idle`), and directive video-body clips to the Anima player automatically.

The exported `CreateAvatarInput`, `CreateAnimaAvatarInput`, `AnimaBodyMode`, `AnimaVideoBodyMotion`,
`ANIMA_BODY_MODES`, and complete `RegisteredAvatar` derive from canonical generated schemas. The
response is parsed once; malformed successful responses throw `RealtimeAvatarError` without the
rejected body. Existing avatar methods retain `renderer`, defaulting older responses that omit it
to `"video"`.

`renderer: "anima"` replaced `live2d` in 0.38.0 with no alias: the platform refuses `live2d` and
SDK 0.37.0 and earlier cannot parse an `anima` avatar, so upgrade once the platform serves `anima`.

### Validate persisted grants and proxy requests

The server root (`realtime-avatar` or `realtime-avatar/server`) exports the existing
`liveKitSessionGrantSchema`, `capacityBusyResponseSchema`, `proxyConnectRequestSchema` and
`proxyEndRequestSchema`. Use their `safeParse` at your unknown storage or HTTP boundary rather
than writing mirror schemas. Connect parsing strips client policy; end parsing requires a
session or queue ticket. Parsing does not authorize access: bind avatars, grants and sessions
to the authenticated user on your server.

### Session page validation

`listSessions` parses the complete response using the generated platform contract and
returns `{ sessions, nextCursor, from, to }`. Missing required fields, invalid statuses,
invalid billing numbers and unknown page or session fields throw
the public `RealtimeAvatarError` with a contract-mismatch message, without retaining the
rejected response or validation details, including when successful response bytes are not JSON.
They are not coerced into empty pages, failed sessions or null values. Every own metadata key,
including `__proto__`, is preserved without prototype mutation. Metadata is an open
record and keeps its contents, and optional contract fields such as `releaseIdentity` are
preserved when returned. `iterateSessions` applies the same validation on every page;
cursor forwarding and the served window remain unchanged.

### Optional speech diagnostics

```ts
for await (const session of rta.iterateSessions({ from, to, speechDiagnostics: true })) {
  const diagnostics = session.speechDiagnostics;
  if (diagnostics?.status === "available") {
    const endToEndMs = diagnostics.latency_ms.e2e?.p50;
    // An absent leg is unknown, not zero.
  } else if (diagnostics?.status === "unavailable") {
    console.log(diagnostics.reason);
  }
}
```

`listSessions` accepts the same option. Only `true` sends `X-RTA-Speech-Diagnostics: 1`;
false and omission send no header. Iteration keeps it on every page without adding a query
parameter, request body or call metadata. There is no general request-header override.
The `available` branch carries whole-session dialogue per-leg `latency_ms` statistics
(`count`, `p50`, `p90`, `max`) and coverage (`first_at`, `last_at`, `lines`). Coverage timestamps
may be null or log timestamps without a timezone. Missing legs remain absent. These are
not pooled turn percentiles, query-date-window slices, or browser-audible latency. The
`unavailable` branch carries a canonical reason, never fabricated healthy zero. Older servers
may omit `speechDiagnostics` even when requested; preserve that absence. No raw logs or
warnings are returned. Malformed diagnostics throw the same public `RealtimeAvatarError`.

The API owns opt-in limits: at most 50 sessions per page, 65,536 bytes per summary,
a 5,000 ms total page deadline and concurrency 4. The SDK does not clamp `limit` locally or
reimplement server budgets; it follows the returned cursor and served window.

---

## Subpaths

**One install.** tsup treeshakes per entry, so a server-only app importing `realtime-avatar/server`
gets 18.8 KB with no React and no LiveKit in it, even though they sit in the same tarball.

Server — these hold your API key:

| Import | What it is |
| --- | --- |
| `realtime-avatar` | `RealtimeAvatar`, `isQueued`, `verifyTranscript`, `verifyVoiceWebhook`, the three error classes |
| `realtime-avatar/server` | The same client with no route adapters — 18.8 KB |
| `realtime-avatar/nextjs` | `createRealtimeAvatarRoute` — App Router `{ GET, POST }` |
| `realtime-avatar/hono` | `realtimeAvatarHono` — Hono, Workers, Bun, Deno |
| `realtime-avatar/express` | `realtimeAvatarExpress` |
| `realtime-avatar/tanstack-start` | TanStack Start server route |

Browser — these never can:

| Import | What it is |
| --- | --- |
| `realtime-avatar/react` | `AvatarCall`, `useAvatarCall`, `useRealtimeSession`, `useSessionLifecycle` |
| `realtime-avatar/react-native` | The same surface for Expo / React Native |
| `realtime-avatar/browser` | `enableMicrophone`, `attachRemoteAudio`, `prepareAvatarRoom` — no React |
| `realtime-avatar/tools` | `attachAvatarTools` — the browser tool plane |
| `realtime-avatar/recording` | Client-safe Zod recording schemas and derived types |

Every adapter takes the same two hooks: `authorize` gates the request, `session` decides the
call. Policy — `instructions`, `maxSeconds`, `voice`, `video` — is decided in `session`, on
your server. A route that spreads the request body into `startCall` hands your caller your
system prompt and your bill.

### Styling

`AvatarCall` and `AvatarVideoSurface` lay themselves out with inline styles, so they need no
CSS build and no configuration: no stylesheet to import and no Tailwind `@source` for this
package. The surface fills its container; give that container a definite size (an aspect
ratio plus a height, say). `className` on the surface adds your own classes; to change a
property the surface sets itself, such as its 100% size, pass `style`.

`AvatarCall`'s `children` render in a layer that fills the call's box above the video and
the live badge, so an absolutely positioned control places itself against the box and stays
clickable while she is live.

### Microphone and sound

The handle reports the two local failures a "live" call can hide. `call.microphone` says
whether she can hear the user (`off`, `pending`, `on`, `muted`, `blocked`, `unavailable`; the
last two carry `reason`, `message` and `hint`), and `onMicrophoneProblem` fires once per new
problem. A device that stops mid-call reads `pending` while LiveKit retries the default device,
and `unavailable` (`device-lost`) only once that fails. `call.retryMicrophone()` asks again after
the user fixes it, and `call.setMicrophoneEnabled(enabled)` mutes and unmutes. While the call is
waiting or connecting those only record the choice (nothing is captured before the room
connects), a mute made then is kept when the call goes live, and after `end()` they do nothing.

`call.audio` says whether the user can hear her (`unknown`, `allowed`, `blocked`; `unknown` again
once the call ended). While it is `blocked`, `AvatarCall` shows a "Tap to turn on sound" button,
top-centre in a polite live region, that calls `call.startAudio()`. Pass `audioUnlockPrompt` a
function to render your own (your words, your placement), or `false` for nothing.
The small "live" badge over the video is on by default; pass `showLiveBadge={false}` when your own
UI already shows the call's status. `AvatarVideoSurface` takes the same prop, plus `debug` to show
the live layer's resolution on the badge while you develop.
`startAudio()` must run inside a click or tap handler; it never rejects and resolves whether
playback is allowed afterwards.

Every state is derived from LiveKit's public events, and LiveKit still owns the device: it
captures on connect and stops when the room leaves. A microphone error from an earlier call on
the same room is not reported for the next one. A publish that fails after the microphone was
captured reaches only the room's `onError` and stays `pending`: that callback also carries
unrelated failures, so it is not guessed into a microphone problem.

### Ending a call

`call.end()` (and `useRealtimeSession().end()`) is terminal from every phase, including
`waiting` in the queue and `connecting`. It stops the queue retry and the reconnect ladder,
releases the held session or the queue ticket, leaves the room (which stops the microphone),
moves `status` to `"ended"` and fires `onEnded({ reason: "user_ended" })` once. Ending a call
that is already over does nothing. `sayAndEnd(text)` is the graceful path when she should speak
a last line first.

**After `end()`, nothing starts a call except you, explicitly.** Changing `avatarId`, `mode` or
`listen` on an ended `AvatarCall` does not redial; remount it, for example with a `key`:

```tsx
<AvatarCall key={callId} client={client} avatarId={avatarId} />   // new callId → new call
```

On the lower-level hooks, `reconnect()` redials (a double tap mints once), and so does setting
`active` to false and back. `reset()` does not undo an end.

### Waiting for the character

Joining the room is not enough to start a conversation: the character's agent must also
arrive. The shared React and React Native lifecycle allows at most 30 seconds from the first
held grant to that readiness, including automatic retries and signaling reconnects. The
existing connect watchdog (12 seconds by default) also recovers a connected room whose agent
never arrives. A transport connection alone does not reset the retry count or buy more time.

When the budget or retry count runs out, the SDK releases the session, leaves the room and
ends with `phase.reason: "error"` / `onEnded({ reason: "failed" })`. The optional `phase.code`
distinguishes `agent_timeout` from `connection_timeout`; these are client observations, not
HTTP status codes. `agent_timeout` means at least one room connected but the call never became
ready; retries may also have transport delays. `connection_timeout` means no room connected.
While connecting, `phase.waitingFor` distinguishes `agent` from `transport`.
No automatic mint follows that failure; `reconnect()` starts a fresh budget. A call that
already reached live keeps LiveKit's normal recovery of its existing room.

On `useRealtimeSession` or `useSessionLifecycle`, `readyTimeoutSeconds` changes the total
budget (positive, default 30). `connectWatchdogSeconds` changes the per-attempt wait; disabling
that watchdog with zero still leaves the total budget in force. Neither setting fabricates
media readiness or changes the application's first-video-frame gate.

### Optional connection details

`AvatarCall` provides call status, actions and end reasons for your default UI. To show
connection diagnostics, opt in with `onConnectionDetailsChange`. It supplies data for
your own UI; enabling it adds no built-in network notice or controls.

```tsx
import { useState } from "react";
import { AvatarCall, type AvatarCallProps, type AvatarConnectionDetails } from "realtime-avatar/react";

function CallWithDetails(props: Pick<AvatarCallProps, "client" | "avatarId">) {
  const [details, setDetails] = useState<AvatarConnectionDetails | null>(null);

  return (
    <>
      <AvatarCall {...props} onConnectionDetailsChange={setDetails} />
      {details && <p>Connection: {details.connectionState}. Local quality: {details.localQuality}.</p>}
    </>
  );
}
```

Once bound to a call, the callback receives an initial snapshot, then changed facts only. It receives `null`
when its room or session binding is retired, before a replacement binding's snapshot.
Clearing the session grant keeps details reset until a new grant arrives.
Keep this state scoped to one call and clear it on `null`, as the example does. This is
a current snapshot, not a lossless event history. Replacing the handler does not restart
the call, and errors in your handler do not interrupt it. Omitting the callback adds no
reporting listeners; the callback adds no timers, stats polling or uploads.

Each field preserves LiveKit's native type and meaning:

| Field | Source |
| --- | --- |
| `connectionState` | The bound room's `state`. |
| `localQuality` | The local participant's `connectionQuality`. |
| `audio.publisherQuality` | The selected audio publisher's `connectionQuality`. |
| `video.publisherQuality` | The selected video publisher's `connectionQuality`. |
| `audio.streamState`, `video.streamState` | The corresponding remote track's `streamState`, or `null` before the track exists. |

Audio and video publishers are selected independently and can differ. Neither field
substitutes the control agent or an arbitrary remote participant. `audio` or `video` is
`null` when no corresponding track reference is selected; LiveKit's `Unknown` quality
means a publisher exists but its quality is unknown. An active or subscribed track does
not prove that video has rendered or audio is audible. Continue using call status for
the call lifecycle.

Native and custom integrations pass the same optional callback to their existing
`SessionLifecycleRoomBridge` inside `RealtimeAvatarLiveKitRoom`. Both
`realtime-avatar/react` and `realtime-avatar/react-native` export `AvatarConnectionDetails`.
For deeper receiver measurements, use LiveKit's public `RemoteVideoTrack.getReceiverStats()`
and `RemoteAudioTrack.getReceiverStats()` methods and their native return types.

Retain the app's session-to-room association (`room_name`, timestamps and participant
identity), adding the server-observed room SID when exact room-lifetime lookup needs it.
LiveKit owns participant connection history; a participant SID identifies one incarnation.
Use these references to look up details in LiveKit's own diagnostics. The existing quality governor
and opt-in adaptive playout are product policies over LiveKit facts; setting
`adaptiveQuality={false}` releases the manual quality ceiling while LiveKit's bandwidth
adaptation continues. Adaptive playout reads only public LiveKit track reports.

### Importing a server entry into a browser build throws

Not a lint rule and not a naming convention — the six server subpaths carry `browser` and
`react-native` export conditions pointing at a module whose only statement is a `throw`, so the
key-holding code never enters a client module graph. Measured: a browser bundle that imports both
halves contains **0** occurrences of `Bearer` or `apiKey`.

This lived under a second npm name (`realtime-avatar-react`) until 2026-08-26, on the theory that a
condition "chooses which file is bundled, never whether the package is". That was tested and is
false. Two things worth knowing if you copy the pattern: do **not** use `"browser": null` — Vite 8
and rolldown ignore it and bundle the server file *with* the secret — and do not leave
`"sideEffects": false` in place, which lets a bundler treeshake a throw-only module away and
silently disarms the whole guard.

## The two subpaths that are not React

`enableMicrophone` returns the cause as a value instead of throwing, because "the mic won't
start" is one sentence covering six causes with different fixes — and one of them, a macOS
system denial, cannot be fixed from the address bar and needs the browser restarted.
`attachRemoteAudio` attaches into the DOM *before* `connect`, which is what stops a track
arriving mid-connect from being lost on a fast connection.
`prepareAvatarRoom(room)` — one call after `new Room()` — gives every track the room subscribes
the same 0.5s receiver cushion the React surface applies on its own: the avatar crosses the public
internet, a shallow buffer freezes on every lost packet, and a deeper one recovers it before
playout (measured at ~5% loss: ~11fps with multi-second freezes → a steady 25fps). It covers audio
and video alike so the pair stays lip-locked, and `attachRemoteAudio` calls it for you, so a page
that follows the pattern above never has to know the knob exists. `applyPlayoutDelay(track)` is the
per-track primitive underneath. Until these lived here the cushion was only reachable through
`/react`, which is why every plain-DOM page — this repo's demos included — froze that way; and in
React it was applied only by `AvatarVideoSurface`, so `RealtimeAvatarLiveKitRoom` now applies it
room-wide to whatever you render inside it (`playoutDelaySeconds={false}` opts out).

`attachAvatarTools` runs your functions in the page. Nothing is executed on the platform, and
a tool has **2.5 seconds** to answer before the call gives up on it and tells her it failed.

A failed registration throws `ToolRegistrationError`, whose `retryable` says whether trying again
can help: the agent not there or not armed by the deadline (a slow start, or a session minted
without `client_tools`; one attempt cannot tell which), or an RPC transport failure, is retryable;
an oversized manifest or a request LiveKit or the agent refused is not.

In React, `useCharacterTools(tools)` registers them while the room is connected and returns
their state: `idle`, `registering` (with `attempt`), `ready` (`registered`, `rejected`) or
`error`. A retryable failure is retried twice (after 1s, then 3s) while the room stays
connected; only then is it `error`. It re-registers when the manifest changes (names,
descriptions, parameters), not when the `tools` object does, so an inline object is fine and
each call reaches your latest `execute`. With `AvatarCall`, call it from a component you render
as a child, which runs inside the call's room, and show its state rather than ignore it:

```tsx
function Tools() {
  const tools = useCharacterTools(myTools);
  return tools.status === "error" ? <p role="status">Tools are off for this call: {tools.error}</p> : null;
}

<AvatarCall client={client} avatarId="ava_…">{() => <Tools />}</AvatarCall>
```

## What `/react` exports, and what it deliberately does not

31 names, down from 82 on 2026-08-26. Two groups came out and are not coming back:

**LiveKit symbols.** `Room`, `RoomEvent`, `Track`, `useRoomContext` and 20 others were
re-exported from here. `livekit-client` and `@livekit/components-react` are peer dependencies, so
import them from LiveKit directly and you get the version you installed — re-exporting put their
types in this package's public surface, which meant a LiveKit major could break ours without a
line of our code changing.

**State-machine internals.** `acquireMicLease`, `stepQualityGovernor`, `retryStep`,
`resolveWarnBeforeMs` and 27 more were the individual steps the hooks drive. None was callable in
a useful order from outside, and every one was a name we would have had to keep working forever.

What stayed: the components and hooks, the `DEFAULT_*` constants (so you can read the timings
rather than guess them), the two capacity mappers `capacityErrorFromBusy` / `capacityStateFromGrant`
for building your own queue UI, the zod schemas `sessionBehaviorSchema` / `sessionClipSchema`, and
the Fish model validator `fishTtsModelSchema` with its `DEFAULT_FISH_TTS_MODEL`.


---

## Docs and support

- Full documentation: [realtimeavatar.ai/docs](https://realtimeavatar.ai/docs?utm_source=npm)
- [Quickstart](https://realtimeavatar.ai/docs/quickstart?utm_source=npm) — key to a live call
- [Authentication](https://realtimeavatar.ai/docs/authentication?utm_source=npm) — what belongs on your server, and why
- [Calls](https://realtimeavatar.ai/docs/sessions?utm_source=npm) — what your server decides and what the client reports
- [Creating an avatar](https://realtimeavatar.ai/docs/video?utm_source=npm) — one photo in, a moving character out
- [Tool calling](https://realtimeavatar.ai/docs/tool-calling?utm_source=npm) — your handlers, your server, no hosted executor
- [MCP server](https://realtimeavatar.ai/docs/mcp?utm_source=npm) — give a coding agent the account itself
- [API reference](https://realtimeavatar.ai/docs/api-reference?utm_source=npm) · [OpenAPI 3.1](https://realtimeavatar.ai/openapi.json)
- [Pricing](https://realtimeavatar.ai/pricing?utm_source=npm) — one meter, seconds on air
- Issues and feature requests: this repo
- The API is versioned at `/api/v1`; breaking changes get a new version, not a silent edit.

MIT licensed.


### Continuous participant recordings

Use `recording: "participants"` on your server to retain the two participants
separately. A camera-enabled call has four logical media tracks in two MP4 files:
user camera/microphone and character video/voice. Each file is continuous through
camera mute, unpublish and republish; the user's microphone continues while their
camera is off. `camera: true` is still a separate publication permission, and
recording alone never opens a camera. Voice-only participants get audio-only MP4s.

The returned `call.recordings` contains both pending artifacts, while legacy
modes retain `call.recording`. Once finalized, use `listRecordings({ sessionId })`
and `getRecordingAccess(recordingId)` to retrieve authorized, renewable URLs.
`recording.participant.role` identifies the user or character; media timestamps
align the files without fixing their visual layout. Keep failed/missing files
visible instead of treating the surviving participant as a complete recording.

```tsx
import { RecordingPlayer } from "realtime-avatar/react";

// assets comes from your authenticated application endpoint.
// Each item is { recording, url }; refresh expiring URLs through your server.
<RecordingPlayer assets={assets} />
```

The player provides one play/pause control and one seek bar for both files. It
plays each file's audio once, preserves start offsets, waits for buffering and
refuses to guess synchronization when media timestamps are missing. Original
files remain independently playable and editable. Participant departure ends
that file; a new call is a new session, not an automatic concatenation.
