import assert from "node:assert/strict";
import { test } from "node:test";
import { AnimaPlayerBridge } from "../src/react/anima-avatar-surface.ts";
import { liveKitSessionGrantSchema } from "../src/wire.ts";

test("liveKitSessionGrantSchema accepts optional anima grant and rejects malformed anima fields", () => {
  const base = {
    session_id: "ses_1",
    room_name: "rm_1",
    livekit_url: "wss://livekit.example.com",
    participant_token: "tok_1",
    participant_identity: "usr_1",
    reservation_expires_at: "2026-12-18T00:00:00Z",
  };
  const parsed = liveKitSessionGrantSchema.parse({
    ...base,
    anima: {
      player_url: "https://anima.example.com/talk/engine/?character=yinfeng",
      character_id: "yinfeng",
      mouth: "v1",
    },
  });
  assert.equal(parsed.anima?.player_url, "https://anima.example.com/talk/engine/?character=yinfeng");
  assert.equal(parsed.anima?.character_id, "yinfeng");
  assert.equal(parsed.anima?.mouth, "v1");

  assert.equal(
    liveKitSessionGrantSchema.safeParse({
      ...base,
      anima: { player_url: "not-a-url", mouth: "v1" },
    }).success,
    false,
  );
  assert.equal(
    liveKitSessionGrantSchema.safeParse({
      ...base,
      anima: { player_url: "https://anima.example.com/p", mouth: "v2" },
    }).success,
    false,
  );
});

test("AnimaPlayerBridge posts frame on ready, opens/streams/closes speech utterances, and interrupts cleanly", () => {
  const sent: { msg: Record<string, unknown>; origin: string }[] = [];
  const bridge = new AnimaPlayerBridge();
  bridge.configure(
    {
      postMessage(msg, origin) {
        sent.push({ msg: msg as Record<string, unknown>, origin });
      },
    },
    "https://anima.example.com",
    "yinfeng",
  );

  // Before ready, mouth frames are ignored and hello pings the iframe for cached loads
  bridge.pushMouth({ utteranceId: "u0", elapsedMs: 10, open: 0.5, jaw: 0.5, spread: 0, tuck: 0, press: 0, speaking: true });
  assert.equal(sent.length, 0);
  bridge.hello();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].msg.type, "hello");

  // markReady configures transparent stage, framing, presence, and follow once (idempotent)
  bridge.markReady();
  bridge.markReady();
  bridge.hello();
  assert.equal(sent.length, 5);
  assert.equal(sent[1].origin, "https://anima.example.com");
  assert.equal(sent[1].msg.channel, "avatar-player");
  assert.equal(sent[1].msg.character, "yinfeng");
  assert.deepEqual(
    sent.slice(1, 5).map((s) => s.msg.type),
    ["theme", "frame", "presence", "follow"],
  );
  assert.equal(sent[1].msg.theme, "transparent");

  // First speaking frame opens SPEECH_STARTED then sends mouth
  bridge.pushMouth({ utteranceId: "u1", elapsedMs: 20, open: 0.7, jaw: 0.6, spread: 0.3, tuck: 0.1, press: 0, speaking: true });
  assert.equal(sent.length, 7);
  assert.equal(sent[5].msg.type, "SPEECH_STARTED");
  assert.equal(sent[5].msg.utteranceId, "u1");
  assert.equal(sent[6].msg.type, "mouth");
  assert.equal(sent[6].msg.value, 0.7);
  assert.equal(sent[6].msg.contour, true);

  // Second frame of same utterance sends only mouth
  bridge.pushMouth({ utteranceId: "u1", elapsedMs: 40, open: 0.4, jaw: 0.3, spread: -0.2, tuck: 0, press: 0.5, speaking: true });
  assert.equal(sent.length, 8);
  assert.equal(sent[7].msg.type, "mouth");

  // Closing frame zeros mouth and emits SPEECH_ENDED
  bridge.pushMouth({ utteranceId: "u1", elapsedMs: 60, open: 0, jaw: 0, spread: 0, tuck: 0, press: 0, speaking: false });
  assert.equal(sent.length, 10);
  assert.equal(sent[8].msg.type, "mouth");
  assert.equal(sent[8].msg.value, 0);
  assert.equal(sent[9].msg.type, "SPEECH_ENDED");
  assert.equal(sent[9].msg.utteranceId, "u1");

  // New utterance + interrupt closes active utterance and sends interrupt
  bridge.pushMouth({ utteranceId: "u2", elapsedMs: 10, open: 0.5, jaw: 0.5, spread: 0, tuck: 0, press: 0, speaking: true });
  bridge.interrupt();
  assert.equal(sent.at(-2)?.msg.type, "SPEECH_ENDED");
  assert.equal(sent.at(-2)?.msg.utteranceId, "u2");
  assert.equal(sent.at(-1)?.msg.type, "interrupt");
});

test("AnimaPlayerBridge forwards conversation states and directive video-body clips without cutting active speech", () => {
  const sent: Record<string, unknown>[] = [];
  const bridge = new AnimaPlayerBridge();
  bridge.configure(
    {
      postMessage(msg) {
        sent.push(msg as Record<string, unknown>);
      },
    },
    "https://anima.example.com",
    "yinfeng",
  );

  // State arriving before ready is remembered and flushed once ready; action clips before ready are ignored
  bridge.pushBehavior(null, "listening");
  bridge.playBodyClip("wave_hi");
  assert.equal(sent.length, 0);

  bridge.markReady();
  assert.deepEqual(
    sent.map((m) => m.type),
    ["theme", "frame", "presence", "follow", "state"],
  );
  assert.equal(sent.at(-1)?.state, "listening");

  // Duplicate state is skipped; thinking transitions cleanly
  bridge.pushBehavior({ state: "listening", clipId: "listen_nod", trigger: "listen", loop: false, prevClipId: "primary" }, "listening");
  assert.equal(sent.length, 5);
  bridge.pushBehavior(null, "thinking");
  assert.equal(sent.length, 6);
  assert.deepEqual(sent.at(-1), { channel: "avatar-player", character: "yinfeng", type: "state", state: "thinking" });

  // Directive action clip posts body-clip by stable clip id, dedupes, and re-arms after returning to primary
  bridge.pushBehavior({ state: "wave", clipId: "wave_hi", trigger: "directive", loop: false, prevClipId: "primary" }, "quiet");
  assert.equal(sent.at(-2)?.type, "state");
  assert.equal(sent.at(-2)?.state, "idle");
  assert.deepEqual(sent.at(-1), { channel: "avatar-player", character: "yinfeng", type: "body-clip", id: "wave_hi" });

  const countAfterWave = sent.length;
  bridge.pushBehavior({ state: "wave", clipId: "wave_hi", trigger: "directive", loop: false, prevClipId: "primary" }, "quiet");
  assert.equal(sent.length, countAfterWave);

  bridge.pushBehavior({ state: "idle", clipId: "primary", trigger: "idle", loop: true, prevClipId: "wave_hi" }, "quiet");
  bridge.pushBehavior({ state: "wave", clipId: "wave_hi", trigger: "directive", loop: false, prevClipId: "primary" }, "quiet");
  assert.deepEqual(sent.at(-1), { channel: "avatar-player", character: "yinfeng", type: "body-clip", id: "wave_hi" });

  // Idle state during active speech is deferred until SPEECH_ENDED so it never cuts speech short
  bridge.pushMouth({ utteranceId: "u3", elapsedMs: 10, open: 0.6, jaw: 0.5, spread: 0.1, tuck: 0, press: 0, speaking: true });
  const countSpeaking = sent.length;
  bridge.pushState("idle");
  assert.equal(sent.length, countSpeaking);

  bridge.pushMouth({ utteranceId: "u3", elapsedMs: 30, open: 0, jaw: 0, spread: 0, tuck: 0, press: 0, speaking: false });
  assert.deepEqual(
    sent.slice(countSpeaking).map((m) => (m.type === "state" ? `state:${m.state}` : m.type)),
    ["mouth", "SPEECH_ENDED", "state:idle"],
  );
});
