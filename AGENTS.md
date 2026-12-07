# AGENTS.md — building with Realtime Avatar

You are a coding agent. This file is the contract for using this SDK correctly. Read it
before writing code; it is short because the surface is small.

`CLAUDE.md` is a symlink to this file. Codex, Claude Code, Cursor and Copilot all read it.

---

## What this is

A live character your users can talk to — voice, or voice and video. You start a call from
your **server**, and your **client** joins it and renders her.

```
your client  ──▶  your backend  ──▶  Realtime Avatar
                  (holds the key,      (capacity, listening,
                   decides the call)    thinking, speaking, rendering)
     ◀────────── live audio + video, and she is listening ──────────
```

Two facts that shape every integration:

1. **The API key is server-only.** A browser holding it can start unlimited calls on the
   account. `new RealtimeAvatar()` throws in a browser runtime to make that fail loudly.
2. **The connection payload is opaque.** Relay it to the client byte-for-byte.

---

## The 30-second version

```ts
import { RealtimeAvatar, isQueued } from "realtime-avatar";

const rta = new RealtimeAvatar({ apiKey: process.env.REALTIME_AVATAR_API_KEY! });

const call = await rta.startCall({
  avatarId: "ava_…",
  instructions: "You are Rin. Short, warm, specific sentences.",
  maxSeconds: 600,
});

if (isQueued(call)) return { queued: true, position: call.position };
return call.raw;          // ← relay THIS to the browser, untouched
```

---

## Rules that are not negotiable

These are the ones that cost real time when broken. Each has been observed, not theorised.

### 1. Never accept call policy from the client

`instructions`, `context`, `transcription`, `maxSeconds`, `voice`, `voiceWebhook`, `video`, `contentPolicy` are **your server's decisions**.
A request body that supplies them is a request body that owns your character and your bill.

Set `contentPolicy: "minor-sexual-content-v1"` or `"safe-content-v1"` only in server `startCall` options or the proxy's
`session` callback. It serializes to `content_policy`; omission leaves existing calls unchanged.
Invalid values are rejected, not treated as off. The proxy strips both client spellings, so a
browser cannot choose, override or disable this policy. The platform's generated HTTP request
owns the vocabulary; do not mirror the enum in handwritten SDK code.

```ts
// ✗ WRONG — the caller now writes your system prompt and sets their own time limit
const call = await rta.startCall({ avatarId, ...req.body });

// ✓ RIGHT — the client picks WHO to call; you decide everything about the call
const character = await db.character(req.body.avatarId);
const call = await rta.startCall({
  avatarId: character.avatarId,
  instructions: character.prompt,
  maxSeconds: secondsTheBalanceAffords(user),
});
```

`maxSeconds` is the one to get right on day one — it is what stops a call the balance cannot
cover.

### 2. Relay `call.raw`, not a reshaped object

```ts
return call.raw;                     // ✓
return { ...call.raw, mine: 1 };     // ✗ throws in the browser SDK
return { data: call.raw };           // ✗ same
```

The browser SDK validates strictly and throws
`RealtimeAvatarValidationError: LiveKit session grant did not match the SDK contract`. If you
need to send your own data alongside, put it in a sibling field the client unwraps *before*
handing the payload to the SDK.

### 3. One still image is the whole source — and now the only one

```ts
await rta.createAvatarFromImage({
  displayName: "Rin",
  imageUrl: "https://…/portrait.png",
  motionPrompt: "settles into frame, breathes gently, a slow blink",  // optional
});
```

The platform renders the resting loop and a starter motion library from that one frame.
Creation returns while she is still `preprocessing`; poll `getAvatar` until she leaves it.

**`createAvatarFromVideo` is closed** — it answers `422` unless your tenant was already using
it, and existing video-sourced avatars keep working untouched. The reason is the splice rule:
every clip has to start and end on ONE rest pose, and the platform can only guarantee that
when it rendered the loop and the clips from the same portrait.

**This reverses older guidance, twice over.** These docs used to say the opposite — use a
video source, because an image-sourced avatar reaches `ready` and publishes a *black track*.
That was true, and was fixed when image-only creation shipped. If you find that warning in an
editor tooltip or a cached copy of the docs, it is stale.

**Frame the portrait tight on the face.** Head-and-shoulders, not a presenter in a dressed
set. This was learned on video sources — a medium shot preprocessed, reported `ready`, minted
calls, and then **the render worker never joined the room**: no error, no failed status, just
a call connected to nobody. The renderer crops to the face either way, so aspect ratio is not
the variable (1:1 and 9:16 both work); framing is.

### 4. Every call is full duplex; `mode` only picks the renderer

She listens the whole time she speaks, so a user can cut her off mid-sentence. That is true
of **both** modes — it is not a setting. `mode` chooses whether you also get a video track.

```ts
await rta.startCall({ avatarId });                    // video + audio, full duplex (default)
await rta.startCall({ avatarId, mode: "avatar" });    // the same thing, said explicitly
await rta.startCall({ avatarId, mode: "voice" });     // audio only, cheaper — still full duplex
```

There is no `duplex` option, and passing one is a type error. Until 2026-08 this SDK had one,
and `{ mode: "avatar", duplex: "full" }` silently rewrote `mode` to `"voice"`, because full
duplex was then served by a separate audio-only path. Both modes are full duplex now, so the
trade-off it forced no longer exists. If you wrote code around it, delete the workaround.

If you are drawing your own visuals on `mode: "voice"`, render from the audio level.

Speech recognition hints belong in `transcription`, separately from character instructions:

```ts
await rta.startCall({
  avatarId: character.avatarId,
  instructions: character.prompt,
  transcription: { customVocabulary: [character.name] },
  maxSeconds: secondsTheBalanceAffords(user),
});
```

Use a small set of relevant names, aliases or terms already known to your server.
Omit `languageCodes` for automatic multilingual recognition. Recognition languages
do not choose the character's response language; that policy belongs in `instructions`.
Hints bias recognition without requiring those words to appear, and are set when
the call starts. Do not put a whole persona or conversation history in the vocabulary.

### 5. The browser half is not free: the mic can fail six ways, and none of them throw where you are looking

`await room.localParticipant.setMicrophoneEnabled(true)` is one line, so it gets written with
no catch — and its failure is then INVISIBLE. The call is already connected, the page is
mid-`await`, and the rejection becomes an unhandled promise nobody is watching. What gets
reported back is one sentence, "the mic won't start", covering causes with different fixes.

```ts
import { enableMicrophone, attachRemoteAudio, prepareAvatarRoom } from "realtime-avatar/browser";

const room = new Room();
prepareAvatarRoom(room);                                // the freeze-free receiver buffer — see below
const audio = attachRemoteAudio(room, {                 // BEFORE connect — see below
  onPlaybackBlocked: (unblock) => { btn.hidden = unblock === null; btn.onclick = () => unblock?.(); },
});
room.on(RoomEvent.TrackSubscribed, (track) => {
  if (track.kind === Track.Kind.Video) track.attach(videoEl);
});
await room.connect(grant.livekit_url, grant.participant_token);
const mic = await enableMicrophone(room);
if (!mic.ok) show(mic.message, mic.hint);               // never throws; the cause is a value
```

The four that are expensive to guess:

- **A macOS denial is not a browser denial.** Chromium reports both as `NotAllowedError`, but
  `"Permission denied by system"` means System Settings > Privacy & Security > Microphone, and
  the browser must then be **restarted**. Telling that user to click the address bar is a dead
  end, and it is the most common wrong answer to this failure.
- **A prompt that is never answered may never settle.** Per spec `getUserMedia` can "neither
  resolve nor reject". Awaited in a connect path that is a permanent hang with no error —
  always race it against a deadline.
- **Attach remote audio INTO the DOM, before `connect`.** `track.attach()` returns a detached
  element; left out of the document there is nothing to play and nothing to click. Subscribing
  after `connect` also loses tracks that arrive during it — a race that only shows on a fast
  connection, and it presents as a silent call rather than an error.
- **Autoplay is blocked until a gesture.** `room.startAudio()` clears it but must be called
  *from* the gesture, so the page has to know it is blocked in order to offer a button.
  `RoomEvent.AudioPlaybackStatusChanged` is that signal.
- **The browser's default receiver buffer freezes her on every lost packet.** The avatar comes
  from a GPU datacenter over the public internet, where a few percent of loss is normal, and a
  shallow buffer stalls on each one waiting for the retransmit. A 0.5s receiver cushion fixes it
  (measured at ~5% loss: ~11fps with multi-second freezes → a steady 25fps), and you should not
  have to know that: `prepareAvatarRoom(room)` applies it to every track the room subscribes,
  `attachRemoteAudio` calls it for you, and `RealtimeAvatarLiveKitRoom` does the same room-wide in
  React — whatever you render inside it. It is applied to audio and video alike because WebRTC
  syncs the pair to the larger hint, so an unequal pair lets the lips lag the voice. The one way
  to miss it is a bare `new Room()` with neither call; `applyPlayoutDelay(track)` is the primitive
  if you need to reach in by hand.

**React Native on iOS has one more, and it is silent.** A server-closed room can leave iOS 26's
per-app input mute set (the mechanism is in `clearStaleInputMute`'s comment, `react-native/room.ts`),
and every later call then publishes a microphone that reads unmuted and carries zeros.
`RealtimeAvatarLiveKitRoom` clears it each time its microphone goes live; a room you compose yourself
needs `useClearStaleInputMute(room)` inside it.

**React Native on Android publishes the microphone after her first video frame**, because its WebRTC
runs every operation on one native thread and a capture at join queues ahead of her video. The
microphone reads `pending` until her first frame, a voice agent, or 12 seconds. A grant
`useLiveKitAvatarGrant` minted with `mode: "voice"` is not held; for a voice grant minted any other
way, pass `microphoneAfterVideo={false}` to `RealtimeAvatarLiveKitRoom`. Do not add a second
`setMicrophoneEnabled(true)` writer to work around the wait. It defeats the hold, and an explicit
unmute already publishes at once; after one, the release leaves the microphone to the app. Mute
through the room's `audio` prop: a mute with nothing published is invisible to the release.

`RealtimeAvatarLiveKitRoom` (web and native) starts connecting on the commit its grant mounts it,
one room per grant, instead of one commit later as LiveKit's own room component does. A room you
pass as `room` is adopted and connected the same way, so there is no need to call `room.connect` yourself.
If the room unmounts before LiveKit's component adopted the room, the bridge disconnects a room it
started connecting (never one you had already connected); after adoption, LiveKit's unmount does.

Mic capture needs a secure origin: https, or `http://localhost`. A LAN address over plain
HTTP leaves `navigator.mediaDevices` undefined, which surfaces as a `TypeError` naming a
property rather than the reason.

**In React, both are states of the call, not something you wire.** `AvatarCall` and
`useAvatarCall` put them on the handle, derived from LiveKit's own events:

```tsx
<AvatarCall
  client={client}
  avatarId="ava_…"
  onMicrophoneProblem={(mic) => toast(`${mic.message} — ${mic.hint}`)}  // blocked | unavailable
>
  {(call) => (
    <>
      {call.microphone.status === "blocked" && <button onClick={call.retryMicrophone}>Try the microphone again</button>}
      <button onClick={() => call.setMicrophoneEnabled(call.microphone.status !== "on")}>Mute</button>
    </>
  )}
</AvatarCall>
```

- `call.microphone.status` is `off` (not listening, not connected, or ended), `pending` (asked,
  not answered: the prompt may be open, and may stay open), `on`, `muted`, `blocked` (browser,
  OS or insecure origin; the user must change a setting) or `unavailable` (no device, a busy
  device, one that stopped mid-call: `device-lost`). The last two carry `reason`, `message` and
  `hint` from the same classifier as `enableMicrophone`. A device that ends mid-call is
  `pending` while LiveKit retries the default device, and `device-lost` only if that fails.
- `call.audio` is `unknown` before the room connects (and after the call ends), `allowed`, or
  `blocked`. Blocked means her voice is muted by the browser until `call.startAudio()` runs
  inside a click or tap handler (it never rejects; it resolves whether playback is allowed).
  `AvatarCall` draws a "Tap to turn on sound" button, top-centre, while it is blocked; pass
  `audioUnlockPrompt` a function to draw your own, or `false`. The SDK also tries `startAudio()`
  once as the room starts connecting, while the click that started the call may still count.
- Muting before the call connects is kept: `setMicrophoneEnabled(false)` while waiting records
  the choice, nothing is captured, and the call goes live muted.
- `useRealtimeSession()` carries the same facts as `microphone`, `audioPlayback`, `startAudio`,
  `setMicrophoneEnabled` and `microphoneMuted`, once `SessionLifecycleRoomBridge` is mounted in
  the room. Pass the bridge `microphone={listens}` and the room `audio={listens && !microphoneMuted}`.

### 6. A tool has 2.5 seconds, and the abort is cooperative

The platform abandons a tool call after **2.5s** and tells her it failed. That is a
conversational floor, not a tunable: past a couple of seconds of dead air the call stops
feeling live.

So a tool that calls a model, or your database across a region, does not fit. Return
immediately and deliver the real answer another way:

```ts
// ✗ she waits, the deadline passes, and she apologises for a tool that then succeeds
execute: async ({ spec }) => await model.generate(spec),

// ✓ acknowledge inside the deadline, put the result on screen when it lands
execute: ({ spec }) => { void generateAndStream(spec); return "Working on it — watch the pane."; },
```

`AbortSignal` is passed to every tool, but the guarantee is **asymmetric**: a handler that
ignores it still runs to completion and can commit a side effect — only its *result* is
discarded. Make anything slow idempotent, or check `signal.aborted` before you write.

### 7. Transient failures are retried for you; `429` is not one of them

Every request carries a `User-Agent` and, if it mutates anything, an `Idempotency-Key` that is
**reused across retries** — so a 503 on a call that upstream actually started replays the
original result instead of billing you twice. Two extra attempts by default:

```ts
new RealtimeAvatar({ apiKey, maxRetries: 0, userAgent: "acme-web/2.1" });
```

`429` is deliberately **not** retried. A capacity queue returns `isQueued()`. A concurrency
refusal or rate limit throws `RealtimeAvatarHttpError`; never show it as a queue position.
For `concurrency_limit_reached`, active, connecting and starting sessions all occupy slots.
End a session or wait for pending starts to clear before retrying; avoid duplicate parallel
starts. The error retains safe counts at `.concurrency` and a correlation ID at `.requestId`.
The proxy relays these safely, and the browser client throws a structured error with the
same code and response body. Display the message and retain the request ID for support.

What that is worth, measured against an upstream that fails the way that hurts — it starts the
session, *then* loses the response, so the call has already been charged for:

| Run | Config | Connected | Billed for 12 calls |
| --- | --- | --- | --- |
| Before | `maxRetries: 0` | 9/12 | 12 |
| Retry, no key | `maxRetries: 2`, key ignored | 12/12 | **17** |
| After | `maxRetries: 2`, key honoured | 12/12 | **12** |

No-retry is not no-charge: the first row bills 12 while connecting 9 — you pay for calls your
user never got. And retrying *without* an idempotency key is worse than not retrying: it buys
the missing calls back and overbills by ~40% doing it. The key is what makes the retry safe,
which is why every mutating request carries one and reuses it across attempts.

The numbers move run to run — the failure injection is random — but the ordering does not.

**The browser client never retries a mint.** `createProxyClient` sends `/connect` once and
throws what your route answered. The one retry owner is the server client inside the route: it
has already retried a transient platform failure under one idempotency key. A second retry loop
in the browser would multiply each click into up to nine platform mints, and every re-ask of a
route that had already forwarded the mint would risk a session the page never hears of. The `429` queue
is unchanged: re-asking on the queue's own hint is the grant hook's queue (`autoRetryBusy`), not
a transport retry.

The `realtime-avatar/*` route adapters (Next.js, Hono, Express, TanStack Start) answer every
platform failure as JSON carrying its `status`, `code`, `requestId` (also in `X-Request-ID`,
with `cache-control: no-store`) and the platform's own `retryable` verdict, never rewritten and
omitted when the platform gave none. The platform's private diagnostics are not relayed. A
platform `401` or `403` is about the route's own key, so both answer `500` with `code: "internal_error"` and
`retryable: false` rather than sending the page to sign in, to a plan wall, or to a retry button
that cannot work: a refused key does not fix itself. The server-side error is
`RealtimeAvatarHttpError`, whose `.retryable` carries the platform's verdict.

**The route's deadline sits inside the browser's.** The route spends at most `timeoutMs`
(default 50s) on one platform request, every retry and backoff included, and starts a retry
only if it can take as long as the attempt before it and still finish inside that budget. When
the platform has not answered by then, the route answers `504` `upstream_timeout`, the same
classified timeout the browser raises at its own deadline. `createProxyClient` waits 60s by
default, so the route's answer arrives first. If you raise one, raise the other, and keep the
route's under your host's max function duration: a route still retrying after the page stopped
listening mints a session nobody hears of, and holds its seat until the join timeout.

```ts
realtimeAvatarHono({ apiKey, session, timeoutMs: 25_000 });            // the route's budget
createProxyClient({ proxyUrl: "/api/realtime-avatar", timeoutMs: 35_000 }); // the page's wait
```

**These failures are answered, not thrown, so your framework's error handler (Next.js
`onRequestError`, Express error middleware, Hono `onError`) no longer sees them.** The route
logs each one once with `console.error`: the operation, the platform status, `code` and
`requestId`, and the status it answered with; never the key or the platform's message. A refused
route key and a spent budget are logged the same way. Alert on that line, or wrap the handler,
if you were alerting on the framework hook.

```ts
const client = createProxyClient({ proxyUrl: "/api/realtime-avatar", timeoutMs: 60_000 });
```

**A route on another origin.** If the page is `app.example.com` and the route is
`api.example.com` and authorizes on a cookie, pass `credentials: "include"` and have the route's
CORS answer with `Access-Control-Allow-Credentials: true` and the page's exact origin.
`createProxyClient` applies that mode to every request, the release it sends when the page is
hidden included. Unset, it sets no `credentials` at all, so `fetch`'s default (`same-origin`) or
your own `fetch` wrapper decides. The page-hide release is a `sendBeacon` where a beacon's fixed
`include` matches (a same-origin route, or `credentials: "include"`), and otherwise a `keepalive`
fetch through your `fetch`. Neither carries per-request `requestOptions.headers`, and a beacon
carries no header at all, so a route that authorizes the release by header sees none. Only
Chromium has been measured; Firefox before 133 ignores `keepalive`, which matters only for a
cross-origin route without `credentials: "include"`.

```ts
const client = createProxyClient({ proxyUrl: "https://api.example.com/realtime-avatar", credentials: "include" });
```

The thrown error is a `RealtimeAvatarApiError` with `.status`, `.code`, `.retryable` and the
correlation ID at `.requestId` (the body's `requestId`, else the `X-Request-ID` header). Show
the message, keep the request ID for support, and offer a retry button when `.retryable` is
true; do not loop on it.

**A timed-out mint is not a failed mint.** A deadline that runs out throws the same class with
`code: "upstream_timeout"`, `status: 504` (the status that code accompanies, so
`normalizeRealtimeAvatarError` reads it back unchanged) and `response: null`. Your route may
still be minting, so **never re-send a timed-out `connect` automatically**: if a session id
reached you, release it first; otherwise wait for the server-side join timeout
to reclaim the seat before starting another, or leave the retry to the user's button. A
caller's abort is still an `AbortError`, because an unmount is not a failure.

### 8. `creditBalance` is a balance, not a bill

To reconcile an invoice — or to re-bill your own users — you need per-session detail, and
that is `listSessions`. Billing is **per second**, and `activeSeconds` is the billable wall
time, not a rounded-up minute.

```ts
for await (const s of rta.iterateSessions({ from: "2026-08-01T00:00:00Z" })) {
  // s.startedAt / s.endedAt   — when your user was on the call
  // s.activeSeconds           — how long it was billable for
  // s.billedCreditMicros      — what it cost
  // s.metadata                — what YOU set on startCall, e.g. { userId }
}
```

**Attributing a session to one of your users is optional.** With no setup you get every
session with its times, duration and cost. If you also want to know *whose* session it was,
tag the call when you start it — use the key `user_id`, which is what `endUserId` filters on:

```ts
await rta.startCall({ avatarId, metadata: { user_id: user.id } });   // optional
// ...
await rta.listSessions({ endUserId: user.id });                       // just that user
```

Values are strings, at most 16 entries. Nothing degrades if you skip it.

Requires a key with the `usage:read` scope. The window defaults to the trailing 30 days and
is clamped to 90 — a wider range is served narrowed, not refused, so read back `page.from`
and `page.to` rather than assuming you got what you asked for.

Every page is validated against the generated platform contract before `data` is renamed to
`sessions`. A malformed page throws the public `RealtimeAvatarError` with a contract-mismatch
message and no rejected response or validation details; do not treat it as an empty bill or
default its fields. Malformed successful JSON uses that same safe error. Every own metadata
key is retained without prototype mutation, including `__proto__`. Required nullable
fields must still be present. Page and session objects are strict, while metadata is open
and retained, as are optional contract fields such as `releaseIdentity` when returned.
`iterateSessions` validates each page and forwards cursors without changing their semantics.

For speech measurements, use `{ speechDiagnostics: true }` with either method. Only true
sends `X-RTA-Speech-Diagnostics: 1`, on every page; it is never query data or caller-owned
metadata. The optional response field is `available` with whole-session dialogue per-leg
`latency_ms` (`count`, `p50`, `p90`, `max`) and nullable log timestamps plus line count, or
`unavailable` with a reason. Do not pool these percentiles, slice them to the query window,
or describe them as browser-audible latency. Missing legs and old-server field absence
stay absent, not healthy zero. No raw logs or warnings are exposed. The API caps opt-in
pages at 50, summaries at 65,536 bytes, total page work at 5,000 ms and concurrency at 4;
the SDK forwards limits and cursors unchanged. Invalid diagnostics reject the whole page.

### 9. `queued` is not an error

Every slot busy → `{ queued: true, position, retryAfterMs }`. Render the position and retry.
Showing a failure here is the most common bad first impression.

### 10. Declare the clip library; never edit it piecemeal

An avatar's clip library is **declared**, not patched: `setClipLibrary` takes the full
desired set, and the platform reconciles it — unchanged clips are `kept` (still serving),
new or changed ones are `queued` to render, dropped ones are `retired`. The 202 is
acceptance, not readiness: poll `listClips` until no row is `queued` or `generating` — a
rejected upload settles `failed`, which is terminal, so waiting for all-`ready` waits
forever. While a re-render is in flight the previous take keeps serving, so a declaration
never blanks a live avatar.

```ts
const update = await rta.setClipLibrary(avatarId, {
  expectedRevision: library.revision,   // CAS — a concurrent writer 409s instead of losing
  clips: {
    idle_soft: { source: { motionPrompt: "breathing gently, a slow blink" } },
    nod_along: { source: { motionPrompt: "nodding once, attentive" } },
    wave_hi: { source: { assetId: "ast_…" } },
  },
  idle: { clips: ["idle_soft"] },
  on: {
    userSpeechStarted: { clips: ["nod_along"] },
  },
  actions: {
    greet: { description: "When greeting", clips: ["wave_hi"] },
  },
});
// update.plan → { kept, queued, retired }
```

Resting is implicit: the avatar's stored source is the rest state — weight 1, the one clip that may repeat, and never declared, so the id `primary` is reserved. `idle.clips` are variations drawn uniformly that never immediately repeat, with `idle.weight` saying how often a variation plays instead of resting (absent ⇒ 1, `0` ⇒ declared but off). `userSpeechStarted` requests one response per valid speech episode; `actions` supply semantic actions for the replying model, requestable rather than automatic. Actions run on the server and retain current-clip lip-sync. `session.performAction("greet")` requests an action from an authorized client; acceptance is not playback completion.

An uploaded clip (`assetId`) must start AND end on the avatar's rest pose. Pose validation
rejects one that does not — `status: "failed"` on that row with the structured verdict in
`poseCheck`, extracted first/last frames included so the rejection is shown, not described.
The rest of the library is untouched.

### 11. Re-shooting her is asynchronous, and a failed re-shoot leaves her `ready`

`swapSource` replaces the footage she rests in; `retimeAnchor` keeps the footage and moves
the rest frame. Both re-render the whole clip library, and both return the moment the change
is *accepted* — not when it is live.

```ts
const asset = await rta.createRemoteAsset({ kind: "video", remoteUrl: "https://…/reshoot.mp4" });
await rta.swapSource(avatarId, { sourceAssetId: asset.id, anchorTimeMs: 1200 });
```

**Both of those take footage. There is a third lane that takes a sentence** — re-direct the
resting loop by description, which is the one that applies to an image-sourced avatar (it has
no footage to swap, and its rest pose is the portrait rather than a frame of the loop):

```ts
const { servingUrl } = await rta.setLoop(avatarId, {
  motionPrompt: "leans in, listening, a slow blink, settles back",
});
// servingUrl = the loop she is playing RIGHT NOW, for the whole render
await rta.waitForLoop(avatarId);   // throws if the render gave up
```

**Do not hand-roll the poll.** A failed re-direct leaves her `status: "ready"` — she is
still serving the old loop, which is the design — and writes nothing to `error`. The only
field that moves is `idleVideoStatus` (`queued` → `generating` → `ready` | `failed`), so a
loop watching `status` or `error` waits for a change that never arrives. Same trap one
level over: `waitForClips` settles when nothing is still RENDERING, because waiting for
every clip to reach `ready` hangs forever on a pose-rejected upload, which is terminal at
`failed`.

It differs from a re-shoot in the way that matters most: **the clip library is untouched**, because clips render
against the portrait, not against the loop, so nothing re-queues. `422 loop_not_generatable`
means a grandfathered video-sourced avatar with no portrait to re-animate — terminal, not a
retry; `409 loop_pending` means one is already in flight.

Three things follow, and each one bites a different assumption:

- **She keeps serving the OLD loop until the new one is prepared.** A call minted right after
  this returns is a normal call on the previous footage. There is no window where she is
  unavailable, and no status to wait on that means "swapped".
- **The library empties and refills.** Old takes are footage of the old source and cannot
  splice against the new loop, so they are dropped and re-rendered. In between she rests on
  the new loop with less variety — plainer, never broken. Do not gate your UI on a full library.
- **A refused swap does not fail the avatar.** She stays `ready` and keeps serving; the reason
  lands on `error`. So polling for `status === "failed"` will never see it:

  ```ts
  const avatar = await rta.getAvatar(avatarId);
  if (avatar.error) show(avatar.error);        // ← a ready avatar CAN carry one
  ```

`anchorTimeMs` picks the frame she rests on (frame 0 of a real take is sometimes mid-blink)
and is clamped server-side, so read the avatar back rather than assuming your number stuck.
Video-sourced avatars only — a portrait-anchored one is a 422, and its re-shoot is the
motion-attach action instead.

### 12. Verify transcripts over the RAW bytes

Parsing and re-serializing changes the whitespace and the signature will never match.

```ts
const raw = Buffer.from(await request.arrayBuffer());
const transcript = await verifyTranscript(raw, request.headers, secret);
```

### 13. End a call the moment your user abandons it

The shared React/native lifecycle also bounds startup: a connected room without the character's
agent is still waiting. `readyTimeoutSeconds` defaults to 30 seconds from the first grant,
across automatic retries; bare room connections do not reset it. On expiry the SDK releases and
leaves the room, emitting `ended` with `reason: "error"` and a bounded diagnostic `code`
(`agent_timeout` or `connection_timeout`). Show a failure/retry, never a successful-call receipt.
Only an explicit `reconnect()` starts a fresh budget. See the SDK README's readiness contract.

The slot is held from the moment `startCall` returns — **including the window before the
client has joined the room**. A user who closes the tab right there leaves the call running
until the join timeout reclaims it (measured: over a minute of held slot for a page that
lived seconds). Give the page a same-origin route that ends the call, and hit it with
`navigator.sendBeacon` on `pagehide` — the one send that outlives a closing page:

```ts
// server — remember what YOU minted; only ever end those. A route that relays an
// arbitrary id from the request body lets any visitor hang up any call on your account.
started.set(call.sessionId, true);                                   // at mint time
if (started.delete(session_id)) await rta.endCall(session_id, { reason: "page_hide" });
```

```js
// page
addEventListener("pagehide", () => {
  if (sessionId) navigator.sendBeacon("/api/end", JSON.stringify({ session_id: sessionId }));
});
```

`endCall` is best-effort and idempotent: `true` when acknowledged, `false` for anything
else, never a throw. A beacon and a disconnect handler may both fire for the same call
without error, and a release that is lost is a slower release — the join timeout is the
backstop. Every app in `apps/demo/` carries the full pattern end to end.

A call still **waiting in line** has no session yet: `startCall` returned `isQueued(call)` with a
`queueTicketId`, and that ticket is the only handle on the place. Release it with
`rta.leaveQueue(queueTicketId, { reason })`, never by passing the ticket to `endCall`: the release
contract carries the two in separate fields, and a ticket sent as a session id names nothing, is
acknowledged as a no-op, and holds the place at the front of the queue until its TTL. The
`realtime-avatar/*` route adapters already do this for `POST …/end` with `{ queue_ticket_id }`, and
answer `422` to a body that names neither handle or is not a JSON object (a body naming both
releases both).

### 14. Your own brain is a server decision, a credential, and a fallback

`llm` routes the call's REPLIES to an OpenAI-compatible endpoint your server hosts, while the
platform keeps listening, turn-taking, interruption, her voice and her face:

```ts
const call = await rta.startCall({
  avatarId,
  instructions,
  llm: { backend: "external", baseUrl: "https://api.you.example/brain/v1", token: perCallToken },
});
```

- **The token is a credential.** The worker sends it as `Authorization: Bearer …` on every turn
  of the call. Mint one per call, short-lived, scoped to answering that call — never your
  account key. It is sent as `external_llm`, which only the server entries of this package can
  emit; the browser and native entries do not name it.
- **It is enabled per workspace.** Without it the mint is `403 external_llm_not_enabled`; with it,
  an endpoint whose host is not allowlisted for your workspace is `403
  external_llm_host_not_allowed`. Both are refusals, not retries.
- **A failure before the first token is not silence.** An error, an empty answer, or no first
  token within about 3.5 s speaks that reply from the platform's model instead. Your endpoint
  should answer its status before any slow work, so a refusal is fast. After the first token the
  reply is yours: a later failure ends it. `failClosed: true` turns the fallback off: that reply
  fails, and no other model speaks for your character.
- **Do not combine it with `clientTools`.** Tool calls need the platform's own model, so a
  session granted client tools takes that model and does not reach your endpoint. Run your tools
  inside your endpoint instead.
- **When your app draws her, say so; do not invent a mode.** `visibleCharacter: { renderer:
  "external" }` keeps `mode: "voice"` audio-only and stops telling the model the caller cannot see
  her. `performance: "v1"` adds `rta_context` (`session_id`, `generation_id`, `purpose`,
  `admission: "draft" | "accepted"`) to each request — validate it with
  `externalTurnContextSchema` — puts the `generation_id` plus a retry-stable `utterance_id` on each
  voice-webhook sentence, and lets the client pass `externalPerformance: { onFrame,
  onInvalidated }` to `useRealtimeSession`. SDK 0.34.0 and the hosted platform support these
  fields; the README section "Drawing the character yourself" has the whole flow.
- **Those frames are admission and cancellation, never playback.** `accepted`, `dropped`,
  `audio_released` and `cancelled` say what the worker decided, not what the caller heard:
  `audible_checkpoint` and `audio_mapping` are literally `"unavailable"`. Never start an animation
  or mark text heard from a frame's arrival, and discard everything pending on `onInvalidated`.

### 15. Custom voice (webhook): your endpoint speaks every sentence, and it holds a secret

`voiceWebhook` replaces her voice with yours. Each sentence she is about to say is POSTed to your
URL, signed, and the audio you stream back is what she says, lip-synced, in `avatar` and `voice`
mode alike:

```ts
await rta.startCall({
  avatarId,
  instructions,
  voiceWebhook: { url: "https://api.you.example/voice", secret: process.env.VOICE_WEBHOOK_SECRET!, voiceId: "narrator" },
});
```

```ts
// POST https://api.you.example/voice
const raw = Buffer.from(await request.arrayBuffer());
const { text, voice_id, output } = await verifyVoiceWebhook(raw, request.headers, process.env.VOICE_WEBHOOK_SECRET!);
return new Response(await myTts(text, voice_id), { headers: { "content-type": "audio/pcm;rate=24000" } });
```

- **The secret is a credential, so this is server-only.** It is sent as `voice_webhook`, which only
  the key-holding entries of this package emit; the browser and native entries do not name it, and
  the platform never puts the secret in room or participant metadata.
- **It replaces the built-in voice.** A mint that also sets `voice` is refused with `422`. Any
  API key may use it; there is no per-workspace switch. The URL must be https, and the worker
  also refuses a host that resolves to a non-public address and never follows a redirect.
- **Verify over the RAW bytes**, exactly as for transcripts (rule 12). `verifyVoiceWebhook`
  returns the typed `VoiceWebhookRequest` or throws `RealtimeAvatarWebhookError` with a `code`:
  `missing_signature`, `bad_signature`, `stale_timestamp` or `invalid_body`.
- **Stream the audio as soon as you have it.** `timeoutMs` (default 5000) bounds the first audio
  byte of each attempt and every later gap between chunks. Reply `audio/pcm` (alias `audio/raw`):
  raw signed 16-bit little-endian mono at `output.sample_rate` (`sampleRate` on the mint, default
  24000), or say the rate with `audio/pcm;rate=…`. No other raw type is accepted. OpenAI's
  `response_format: "pcm"` is exactly 24 kHz `audio/pcm`. A 2xx with no body (a `204`,
  `Content-Length: 0`, or an empty first chunk) is `voice_webhook_empty_audio`. When the user
  interrupts, the worker closes the connection mid-body; that is normal.
- **Your status codes steer the call.** A `401` or `403` ends it (`voice_webhook_unauthorized`),
  so answer one only when the signature fails. A timeout, an unreachable endpoint, or a `408`,
  `429` or 5xx is retried once, only before any audio has arrived, as a new POST with a new
  `request_id`; a receiver cannot de-duplicate it. Any other failure, or a retry that fails too,
  drops the rest of that reply: the sentences after it are not POSTed, and the next reply tries
  again. Repeated failures make the call end with a fatal `voice_error` carrying the last
  failure's code, whatever it is, so fatal is not only `401`, `403` or a refused URL.
- **Failures reach the client.** `onVoiceError` on `useRealtimeSession` and `AvatarCall` fires with
  `{ code, message, status?, fatal, requestId? }`, and `voiceError` holds the last one of this
  call; the next call starts at null. `code` is a `VoiceErrorCode`; a code newer than your SDK
  still arrives as a string. `fatal` means the call is ending, and `onEnded` follows with `failed`.

The quickstarts carry a working endpoint: `apps/quickstart/nextjs-app-router/app/api/voice/route.ts`
and `POST /api/voice` in `apps/quickstart/python-fastapi/main.py`.

---

## Deciding how she looks

`video` on a call. **Two modes** — `looping` (default) animates real video you supply,
`generative` synthesizes it — and one option on `looping`:

```ts
video: {}                                     // rest in the avatar's stored source (default)
video: { mode: "generative" }                 // no clips at all; synthesized
video: {                                      // her stored clip, in a different world
  edits: { instruction: "turn the room into a snowy cabin at night" },
}
```

`setClipLibrary` declares the character's sources and behavior once (rule 10). Calls inherit
that library without a per-call state map. The platform hosts and prepares the takes, and
pose-checks uploads against the avatar's anchor before they can serve.

The clip she **rests** in is deliberately not a call option. A call identifies the character,
and the character's stored source video is what she rests in — upload it once at creation,
not as a URL per call. A call that carries its own rest media is rejected outright.

An action's `description` is read **by the character**, not by a rules engine you write. Brief it like an actor.
`sentiment > 0.7` does nothing — nothing evaluates it.

### The one rule that decides whether multi-clip looks good

**Every clip must start and end on the same frame** — the same rest pose, the same position,
the same expression, the same lighting. Not "similar". The same.

This is what makes a switch a *splice* instead of a *jump*. Playback moves between clips at
whatever moment the conversation turns, so the last frame of the clip she is leaving lands
directly against the first frame of the clip she is entering. If those two frames match, the
cut is invisible. If they don't, every state change is a visible snap — and because the
switch is driven by conversation, it happens most often at exactly the moments a viewer is
paying closest attention.

The same rule applies *within* a clip: the last frame has to match its own first frame, or a
clip that repeats before a switch will hitch every time it wraps.

Practical version:

- **Shoot from and return to one neutral pose.** Start recording in it, do the motion, come
  back to it, stop recording. One rest pose across the whole set, not one per clip.
- **Hold still for a beat at both ends.** A held frame gives you something exact to cut on
  and hides small drift.
- **Lock the camera, the framing and the light.** A zoom, a re-frame, or a cloud moving
  across a window between takes will read as a jump even with a matched pose.
- **6–8 seconds each.** Three or four of them give ~30–50s of non-repeating motion.

If you have footage where the ends nearly match, trim to the matching frames rather than
using the whole take. A shorter clip that splices cleanly beats a longer one that snaps.

### You don't have to author any of this

Matched-endpoint clips are the highest-effort option, and they're optional. Two lower-effort
paths produce the loop for you:

```ts
video: { mode: "generative" }                 // no clips at all — motion is synthesized
video: {}                                     // rest in the avatar's stored source
```

The same applies at avatar creation: give a **single looping video** and the rest pose is
taken from it, or a **single still image** and the motion is generated around it. Either way
you get a usable resting loop without cutting anything by hand.

So treat an authored clip library as an upgrade, not a prerequisite. Ship on `generative` or a single
loop, then author clips for the states that are actually worth directing — and only then does
the matched-frame rule apply to you.

### `edits` — one clip, many worlds

An **option on `looping`**, not a third mode, and that is the honest shape: the character,
the voice, the lip-sync and the response latency are all a plain looping call. Only the
pixels behind her change.

`instruction` is read by a **video editing model**, not by the character. It changes the
picture, never her behavior — behavior belongs in `instructions`. Backgrounds, weather,
wardrobe, art style, props: "give her a red wool scarf", "make it look hand-painted".

Three things worth knowing before you reach for it:

1. **It edits the clip, not the performance.** The instruction is applied to her body and
   her set; her lips are synced after, by the same path a plain looping call uses. So an
   edited call has the same response latency as an unedited one — the editing does not sit
   between her thinking and her speaking.
2. **The first loop is the expensive one.** We edit your clip once, then replay the result.
   A fixed instruction costs one pass over your 8 seconds; it does not cost a GPU for the
   length of the call. Long "loops" are refused for that reason — keep it under ~30s.
3. **Edits that cannot run show the plain clip.** If the editor is unreachable, the call
   still happens and she still talks — she is just wearing what you uploaded. The one
   failure that refuses the call is having no clip to edit: give the avatar a source video.

### Live edit — letting the conversation re-edit the clip

`instruction` is the edit the call **opens** with. Add `live` and it stops being fixed —
what the user says is read against your rules, the clip is re-edited, and the picture follows:

```ts
video: {
  edits: {
    instruction: "a warm study at golden hour",
    live: {
      rules: "Re-edit the room when the user says where they'd rather be. " +
             "Only the room — never her face, hair or clothes.",
      cooldownSeconds: 45,        // default 30
    },
  },
}
```

The object's **presence** is the switch. There is no `enabled` flag, because something whose
only job is to carry rules already answers "should this change?".

Four things to get right, in the order they bite:

1. **`live.rules` is YOURS, not your caller's.** It is the policy about what an end user
   may do to your character's appearance. It belongs on your server next to `instructions`,
   and a request body that supplies it is a request body that can turn your character into
   anything. Same rule as §1, sharper consequence.
2. **Say what must not change.** The negative clause is the one that does the work. "Only
   the room" is worth more than three sentences about what a good room looks like.
3. **Passthrough is a legitimate brief.** "Re-edit the set to whatever the user describes"
   gives you a call where the user paints the background by talking. If that is what you
   want, write it — a permissive-sounding rule is not read that way by default.
4. **The cooldown is a floor, not a preference.** Every edit re-processes your clip and lands
   as a visible cut. A look that chases every sentence is both expensive and worse to watch.

Rules are read once per finished user turn, never mid-sentence, and deciding to re-edit costs
nothing on the reply path — she keeps talking at the same latency while the set catches up.

Not built: directing the set yourself mid-call without going through the conversation, and
giving *her* a tool to redress her own room.

---

## When this file is not enough

This file is the contract for the SDK. When you need the platform's own reference — the wire
shapes, the pricing, the endpoint table — fetch it rather than guessing. Every page below is
also served as raw markdown by appending `.md`, and there is an agent guide at
<https://realtimeavatar.ai/llms.txt> plus the whole corpus in one file at
<https://realtimeavatar.ai/llms-full.txt>.

| Need | Fetch |
| --- | --- |
| Key → a live call, end to end | <https://realtimeavatar.ai/docs/quickstart.md> |
| What belongs on the server, and why | <https://realtimeavatar.ai/docs/authentication.md> |
| What the mint decides; what the client reports | <https://realtimeavatar.ai/docs/sessions.md> |
| Creating a character from one photo | <https://realtimeavatar.ai/docs/video.md> |
| Tool calling, and the 2.5s deadline | <https://realtimeavatar.ai/docs/tool-calling.md> |
| Every endpoint, request and response | <https://realtimeavatar.ai/openapi.json> |
| What a live minute costs | <https://realtimeavatar.ai/pricing.md> |

**Do not guess an avatar id.** They are not derivable, and a plausible-looking one 404s at the
mint. Either call `listAvatars()`, or run the MCP server — `npx -y realtime-avatar-mcp`, see
<https://realtimeavatar.ai/docs/mcp.md> — which exists so you can read the real account instead
of inventing shapes.

---

## What is NOT here

Say so plainly rather than working around it:

- **No hosted tool execution.** The platform never runs your tools. They run in YOUR page —
  the client tool plane: `clientTools: true` at mint, `attachAvatarTools` in the browser —
  and a call has 2.5s to answer.
- **No Python SDK.** The live call is rendered by a browser or native client, so Python's
  half is plain HTTP — see `apps/quickstart/python-fastapi`.

---

## Recording a call

Recording policy belongs on the server. `recording: "participants"` retains one
continuous file per participant, with only that participant's voice and permitted
video. Camera permission is separate; camera toggles do not start new files.
Use `call.recordings` for the initial metadata and list by session after finalization.
`call.recording` remains the legacy single-file result.

`recording: "tracks"` retains published audio and video tracks separately, including
new segments when a camera is republished. Find those artifacts with
`listRecordings({ sessionId: call.sessionId })`, following every `nextCursor`.
The initial call grant intentionally omits recording fields for this policy so
older installed clients can still join the call.

For synchronized web replay, load authorized URLs through your backend and pass
`{ recording, url }` assets to `RecordingPlayer` from `realtime-avatar/react`.
Continuous `audio_video` files contain their own voices. Separate `video` tracks
are silent and play alongside that participant's `audio` track; the player handles
both formats and sequential replacement tracks on one clock. Never add a mixed
soundtrack on top of participant voices. When `mediaStartOffsetMs` is present, it
marks the first native media timestamp; keep that leading gap and seek relative to
`mediaStartedAt`, without subtracting the offset. Native container duration can
underreport a WebM tail until it is decoded; use the artifact's media timestamps.
`mediaMutedIntervalsMs` masks camera video on that same native clock; it must not
pause the track or silence audio carried by a combined legacy file.
Keep original files and per-file failures visible; never infer synchronization
from request or creation timestamps when media timestamps are missing.

---

## Pre-rendered video

`createRender` turns a script of `shots` into an MP4 of the avatar, offline, with no call: the
same face, clips, voice and lip-sync. **Everything in one shot happens at the same time; shots
play one after another.** It needs `renders:write`, and the reads need `renders:read`; both are
off on a new key.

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
return (await rta.getRenderAccess(done.id)).url;   // signed for an hour
```

The avatar id is a placeholder: use your own `avatarId`, and clip ids from
`listClips(avatarId)`.

- A shot has three optional fields, and needs at least one: `clipId` (what she does: a READY
  library clip, or `"primary"` for her own video; omit it to keep the current loop clip), `say`
  (what she says, 1 to 1,000 characters after trimming whitespace, starting when the shot
  starts), `pauseAfterMs` (silence after speaking, 0 to 10,000 ms).
- The voice is one of:
  - `voiceId`: a voice from your workspace's voice library.
  - `voice`: an inline Fish voice, the same object a call takes (`{ provider: "fish", voice_id,
    model?, speed?, emotion?, language? }`; snake_case inside, like a call).
  - Neither: the avatar's own voice.

  Sending both does not compile (the platform refuses it with `422`). Only a Fish voice renders:
  an inline voice of another provider, a `voiceId` that is not Fish, or, when neither was sent, an
  avatar whose own voice is not Fish (none, or a retired Cartesia voice) is `422 voice_unavailable`
  before anything is charged. It is never quietly spoken in the house voice, so pass `voice` or
  `voiceId` for an avatar like that. `render.voiceId` is the library voice used, `null` for an
  inline `voice`.
- A clip loops if it is `"primary"` or in the avatar's idle pool
  (`listClips(avatarId).behavior.idle.clips`); every other clip plays once. A listening clip or
  an action plays once unless it is also in the idle pool. The clip list has no per-clip
  `playback`; read `behavior.idle.clips` from it.
- A shot lasts its speech plus `pauseAfterMs`, or a once clip's action if longer, rounded up to
  200 ms. A loop clip does not set the length: a shot with only a loop clip lasts 200 ms, so add
  `pauseAfterMs` to hold it.
- A once clip plays exactly once from its first frame and is never cut; if the shot runs longer,
  she continues on the loop clip from before the shot. The same once clip in two shots in a row
  plays twice. A loop clip fills the shot and carries on, without restarting, into the next shot
  that keeps it.
- A `ready` render's `timeline` has one entry per shot (`startMs`, `endMs`, `clipId`,
  `playback`, `speechStartMs`, `speechEndMs`, `clipEndMs`, `afterClipId`), in video time.
  Align captions or cuts to it instead of estimating.
- **`waitForRender` returns a failed render; it does not throw one.** Branch on `status` and
  `error.code`. It throws only on timeout, and a timeout is not a failure.
- **A `clipId` must already be READY.** A clip still rendering is `422 render_clip_unavailable`;
  call `waitForClips` first. Nothing is charged for a refused create.
- **Store the render id, never the URL.** Ask `getRenderAccess` again when the hour is up.

---

## Errors worth branching on

```ts
import { RealtimeAvatarHttpError } from "realtime-avatar";

try {
  await rta.startCall({ avatarId, instructions, maxSeconds });
} catch (err) {
  if (err instanceof RealtimeAvatarHttpError && err.isBilling) {
    return paywall();                    // 402 insufficient_credits / spend_limit_exceeded
  }
  throw err;
}
```

| Status | Means | Do |
| --- | --- | --- |
| 401 | Bad/missing/revoked key | Check the bearer and the environment tag |
| 402 | Out of credits or over the key's spend limit | Paywall, not an error screen |
| 403 | Key lacks the scope | Mint a key with it; do not widen to `*` |
| 409 | `expectedRevision` is behind — someone else declared the clip library first | Re-read `listClips`, re-decide, re-declare |
| 422 | Schema rejection | An unknown or mis-cased field — the wire is strict |
| 429 | Capacity queue, concurrent session limit, or rate limited | Only capacity returns a queue; other refusals throw. Release/wait for occupied slots or back off. Not auto-retried |
| 503 | Transient upstream | Retried for you, up to `maxRetries`, by the server client only. `createProxyClient` never retries a mint |

The canonical error vocabulary includes `capacity_full`, `capacity_no_workers` and
`capacity_draining`, all retryable 429 refusals with published copy. The normalized default
for a known code on the wrong 429 status is now `capacity_full`, following the platform's
published ordering; do not infer that every 429 is a queue response.

### The vocabulary is derived, never restated

`libs/http-client/src/generated/error-semantics.ts` is GENERATED from the platform's OpenAPI
document (`x-error-semantics`, `x-error-codes-uncopied`, `x-error-message-shape`) by
`scripts/generate-error-semantics.mjs`. It owns every error code, its user-facing copy, its
retryability, and the message-shape patterns. Do not edit it, and do not hand-write a code
list, a copy string, a retry decision or a message regex anywhere else in this repo.

This is not style. `libs/client/src/errors.ts` used to keep its own 11-code union and its own
`userSafeMessage`; both were correct when written, and an 18-case probe found four inputs
where this SDK and the platform gave a caller a different code or a different `retryable` for
the same response. A 500 read as `internal_error` here and `service_unavailable` there.

`npm run spec:verify` fails when the generated file is stale. Verified by mutating one code in
it: exit 1, "generated source is stale"; restored, exit 0. Run `npm run spec:types` after any
spec update.

`RealtimeAvatarErrorCode` is `KnownErrorCode | (string & {})` on purpose — a newer server can
send a code this build has never heard of, and that still has to type without us pretending we
recognise it.

### No casts on the error path

`as`, `<T>value` and `!` assert what the compiler cannot check. On this path they hide a wrong
ANSWER, not just a wrong type, because this code decides what a caller is told and whether
they retry. The three casts in `errors.ts` were replaced with a single `readRecord()` guard.
`as const` and `satisfies` are the opposite and are encouraged.

---

## Streaming speech without a live call

`createSpeechStream(voiceId, { text, speed?, language? }, { signal? })` is a server-only,
unreleased candidate returning an async generator. Iterate it to start the paid request.
It shares `createSpeech` authentication and HTTP errors, not its completed-file response:
there is no `format`, no LiveKit and no full-duplex session. Do not put the API key or this
method in browser or React entries. Existing `createSpeech` stays unchanged.

Forward or consume PCM incrementally; never gather the whole response before forwarding it.
The generated `SpeechStreamEvent` union owns `started`, `audio`, `alignment`, `completed` and
`failed`. Validate external input through the generated schemas, not a handwritten mirror.
The generator reads `CreateSpeechStreamRequest`, `SpeechStreamEvent`, `SpeechAlignedText`
and `x-speech-stream-contract` from platform OpenAPI. The extension preserves canonical
cross-field alignment ordering and exact decoded audio limits that JSON Schema cannot express.
Run `generate-clip-schema.mjs --sync <absolute platform root>` and `npm run spec:types` after
platform generation, then `npm run spec:verify`; do not edit generated files. A missing extension
fails generation. No source-only metadata or handwritten replacement may ship.

All events share one UUID; one `started` precedes contiguous PCM audio (`pcm_s16le`, 24 kHz,
mono, whole samples, at most 16 KiB per audio event and 180 seconds total). Alignment uses
absolute seconds and updates replace by `chunkSeq`; absence stays unknown. Do not derive
current-word timing or audible playback from delivery timestamps. One terminal ends the
sequence: completed sample count must match delivered PCM; failed is a typed event, including
after partial audio. Read to EOF to verify there are no events after the terminal.

The SDK rejects malformed/truncated streams and bounds event and total receive work. It uses
pinned `eventsource-parser`, not an ad-hoc SSE decoder. Caller abort, `break` or `return()` cancels
fetch and reader even during an outstanding `next()`. Timeout covers the entire body. Never
retry this paid operation automatically, even if `maxRetries` is configured or a failed event
says retryable: an ambiguous request may already have cost money. Cancellation is not a refund.

## Working in this repo

```bash
npm install
npm run check          # typecheck + tests + build, all of it
```

Layout follows the fal-js convention — libraries in `libs/`, runnable demos in `apps/`:

```
libs/sdk-server   realtime-avatar          ← the WHOLE SDK, one install
                    .  ./server              server client. HOLDS YOUR API KEY
                    ./nextjs ./hono ./express ./tanstack-start   route adapters. Key-holding
                    ./react ./react-native   React and Expo bindings. Never hold a key
                    ./browser ./tools        mic + playback, and the browser tool plane
libs/mcp          realtime-avatar-mcp      ← a CLI run with npx, never installed by an app

libs/http-client  private   the core the key-holding entries bundle
libs/client       private   the carried upstream SDK; source of the React bindings
libs/proxy        private   source of the route-adapter entries
libs/tools        private   source of ./tools
libs/browser      private   source of ./browser

apps/quickstart/* the smallest correct integration per stack
apps/demo/*       showcases — larger, read these second
```

**One package. An app installs exactly one thing.** There were six until 2026-08, then three, and
now `realtime-avatar` plus `realtime-avatar-mcp` — and the MCP one is run with `npx`, so no app
ever installs it.

The credential boundary is real and it is enforced HARDER than before, by a mechanism rather than
by a name. webpack 5 with `target: "web"` compiled a literal secret key into a 966 KB browser
bundle at **exit 0, with no error and no warning** — that measurement stands. What was wrong was
the conclusion drawn from it, that only a separate npm name could prevent it.
Measured 2026-08-26 on a fixture: a subpath whose `browser` condition points at a throwing stub
keeps the server file out of the module graph entirely — the secret appears **0 times** in an
esbuild `--platform=browser` bundle and 1 time in the `--platform=node` control. A condition does
decide WHETHER, not just which. Do not use `"browser": null` for this: Vite 8/rolldown ignores it
and silently bundles the server file WITH the secret, which is worse than no guard. Use a stub
that throws.

A different npm name buys a review signal; a condition buys a build failure. So the six
key-holding subpaths now carry `browser` and `react-native` conditions pointing at
`src/server-only-guard.ts`, whose only statement is a `throw`. Measured on the real package: a
browser bundle importing both halves contains **0** occurrences of `Bearer` or `apiKey`.

**The guard must know who NOT to fire on.** Cloudflare Workers are key-holding server
runtimes, and wrangler and `@cloudflare/vite-plugin` resolve with the conditions
`workerd, worker, browser` — so a map with only `browser` sends a Worker build to the stub, and
the build dies with `MISSING_EXPORT` (measured 2026-08-27, on a consumer Worker that had been
green for weeks). Each guarded subpath therefore lists `workerd` → the real entry AHEAD of
`browser`. Condition matching is order-sensitive and browsers never set `workerd` — web workers
set `worker`, which deliberately has no key, so they still hit the stub.
`libs/sdk-server/test/exports-conditions.test.ts` replays the resolution for every consumer
class and fails on a reorder.

**Two traps, both of which silently disarm this.** `"browser": null` looks like the obvious
spelling and is worse than nothing — webpack errors, but Vite 8/rolldown ignores it and bundles the
server file WITH the secret. And `"sideEffects": false` lets a bundler treeshake a throw-only
module away; the guard tested as doing NOTHING until `sideEffects` was narrowed to name it. If you
touch either field, re-run the bundle-and-grep before believing the guard is armed.

For what it is worth, 0 of 11 SDKs surveyed put a React binding on its own npm name for a
credential reason — and fal, whose conventions this layout follows, publishes no React binding at
all and only `console.warn`s about a key in the browser.

Everything else is a subpath, because tsup treeshakes per entry: `realtime-avatar/server` is
18.8 KB with no React and no LiveKit in it. Paying for what you do not import is the cost
separate packages exist to avoid, and it does not happen here.

**That gap is closed.** The React entries used to bundle `RealtimeAvatarClient` — an `apiKey`
field and a `Bearer` header path, in the browser half — because `react/provider.ts` imported
the class as a VALUE to build a fallback. The provider itself turned out to be dead: every
hook takes `client` as a required prop, and nothing ever read its context. Deleting it took
the value import with it. Measured on the built entries: `apiKey`/`Bearer` 17 occurrences → 0,
the wire translator 6 → 0, and the bundles 124.4 KB → 94.3 KB (react) and 110.1 KB → 82.6 KB
(react-native).

> **Source of truth.** `libs/client` originated as a scrubbed carry of
> `@theinfluencecompany/realtime-avatar`. The split platform repository no longer
> contains that client tree; the shared web/native room bindings are maintained here.
> The platform still owns generated HTTP contracts; update those through spec generation.
>
> `SessionLifecycleRoomBridge.onMediaModeChange` reads the bound agent's persistent
> `rta.media_mode` participant attribute (`video` -> public `avatar`, or `voice`).
> Missing/unknown attributes mean unknown, never inferred voice. Workers publish their
> selected entrypoint, including voice-floor fallback; late joiners read stored state.
> Consumers change presentation without changing grant, room or requested transport.
>
> `libs/http-client`, `libs/proxy`, `libs/tools` and `libs/browser` are **hand-authored here**
> and are the public SDK proper — 1,798 lines against the carry's 8,796. The two are easy to
> tell apart by size of surface: the upstream server entry hands out a dozen names, most of
> them operational machinery an integrator has no use for, while `libs/http-client` exports
> seven values an integrator calls: `RealtimeAvatar`, its three error classes, `isQueued`,
> `verifyTranscript` and `verifyVoiceWebhook`.
>
> **The second HTTP client is gone.** It was here because the React bindings named its class in
> a prop type; once that prop was widened to a five-method interface, a module-graph walk showed
> the class — and `index.ts`, `api-keys.ts`, `llm.ts`, `platform.ts`, `proxy-contract.ts`,
> `schemas.ts` — were reachable from nothing. 1,230 lines deleted. `npm run reachable` is that
> walk, and it now fails the build if the number goes above zero again.
>
> What the carry still brings is the second WIRE translator, `src/wire.ts`, and it stays because
> the React bindings genuinely use its zod schemas. `libs/client/test/wire-parity.test.ts` is what
> keeps it honest, and it now drives both translators from SOURCE — it used to import the deleted
> client from `dist`, which is the only reason that file survived as long as it did.

- `libs/http-client/src/types.ts` is the whole public surface. Read it first.
- `libs/http-client/src/client.ts` owns the camelCase → snake_case translation. Never add a
  second one — that is how a wire drifts, and it already did. `libs/client/src/wire.ts` carries a
  second translator, and for the same minimal `startCall({ avatarId })` the two sent opposite
  bytes: `stt_mode: "server"` from `realtime-avatar`, `"off"` from `realtime-avatar/react`. A
  call minted by the React package therefore did not listen — the user talks, she never answers,
  and nothing errors — against rule 4, which says full duplex is not a setting.
  Fixed in 0.3.0 (wire.ts:297,382 now default `"server"`), and `libs/client/test/wire-parity.test.ts`
  now asserts that every wire key the two both emit carries the same value, so the next
  divergence fails the build instead of shipping. Collapsing the two translators into one is
  still the real fix, and belongs upstream.
- `libs/proxy` is the shortest correct way to mount a route: `authorize` gates, `session`
  decides. Prefer it over hand-rolling; the hand-rolled version is where policy leaks in.
- Example apps are standalone — no shared local imports, so one can be copied out and still
  run. `apps/README.md` says which tier a new one belongs in. There is no archive: a
  superseded example is deleted rather than parked, so everything under `apps/` is current.
- **Adding a schema field is a product decision, not a sync task.** The surface here is
  deliberately narrower than what the API can express — if a field is not in `libs/client/src/wire.ts`,
  a caller has no reason to set it. `npm run boundary` fails the build if an internal
  identifier reaches shipped output, sourcemaps included.

When you add a capability, add it to `src/types.ts` and `src/client.ts` **and** to the rules
above if it has a trap in it. A rule that is only in someone's head is not a rule.

### Releasing

Every release is **manual**. Nothing publishes on a merge — cutting a version is a decision,
and a trigger you cannot decline is not one.

Three packages ship in lockstep at one version, and `libs/mcp` pins `realtime-avatar` at an
**exact** version. Bump with the script rather than by hand; it is the pinned dep, not the
`version` fields, that gets missed:

```bash
npm run set-version 0.3.0        # the published packages + the pinned internal dep
npm install --package-lock-only
npm run check
git commit -am "release: 0.3.0"
git tag -a v0.3.0 -m "0.3.0" && git push origin main v0.3.0   # -> release.yml publishes
```

Missing a pinned dep is silent locally — the workspace link resolves whatever the manifest
says, so it typechecks, builds and tests clean, and only breaks at a consumer after publish.

Prefer a dry run first: **Actions → Release all packages → Run workflow**, `dry_run` on
(the default). `packages:` narrows a run to named workspaces, which is how a new package name
gets its first version out.

**Auth has two modes, and the second one is temporary.** OIDC trusted publishing is the
destination — no stored credential, nothing to leak or rotate. But OIDC **cannot publish a
package's first version**: the trusted publisher lives in package settings on npmjs.com that do
not exist until the name does. So each name is bootstrapped once with `NPM_TOKEN`, then
configured on npmjs.com, and the secret is deleted once every name is done. `release.yml` picks
the mode by whether the secret is present, so that last step is a deletion, not an edit.

npm now refuses a publish unless the account has 2FA **or** the token is a granular token with
"bypass 2FA" checked — and a bypass-2FA token is in turn refused for org and account changes
(that restriction landed 2026-08). With 2FA off, no single token does both jobs.

**The re-bootstrap happened: `realtime-avatar@0.3.0` and `realtime-avatar-mcp@0.3.0` published
2026-08-27** (via `NPM_TOKEN` — every name had been unpublished in the 2026-08-26 sweep, and a
first publish cannot use OIDC), and the owner then moved both names under the
`theinfluencecompany` npm org. The other four names stay dead on purpose: `realtime-avatar-proxy`,
`-browser` and `-tools` were superseded by subpaths the day they shipped, and `-react`'s job is
done by `realtime-avatar/react`. What remains of the auth migration: configure trusted publishers
for the two live names on npmjs.com, then delete `NPM_TOKEN` — as above, `release.yml` switches
modes by the secret's presence. A version number, once unpublished, is burned permanently: 0.2.1
can never be republished, which is why the re-bootstrap started at 0.3.0.

### TypeScript 7 is worth 3x on typecheck, and is blocked on tsup

Measured on this repo: the root project typechecks in **2.42s on 5.9.3 and 0.77s on 7.0.2**,
and all four projects finish in 1.52s on 7 — less than one project takes on 5. The only source
change needed is dropping `baseUrl`, which 7 removed (`paths` then resolve relative to the
tsconfig, which is what these configs want anyway).

What blocks it is the declaration build: `tsup` 8.5.1 — the latest — crashes generating `.d.ts`
under 7 with `Cannot read properties of undefined (reading 'useCaseSensitiveFileNames')`.
Pinning 5 inside the tsup workspaces does not help, because tsup itself hoists to the root and
resolves TypeScript from there. Revisit when tsup supports 7.
