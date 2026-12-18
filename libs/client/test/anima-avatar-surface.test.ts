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

  // Before ready, mouth frames are buffered/ignored cleanly
  bridge.pushMouth({ utteranceId: "u0", elapsedMs: 10, open: 0.5, jaw: 0.5, spread: 0, tuck: 0, press: 0, speaking: true });
  assert.equal(sent.length, 0);

  bridge.markReady();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].origin, "https://anima.example.com");
  assert.equal(sent[0].msg.channel, "avatar-player");
  assert.equal(sent[0].msg.character, "yinfeng");
  assert.equal(sent[0].msg.type, "frame");

  // First speaking frame opens SPEECH_STARTED then sends mouth
  bridge.pushMouth({ utteranceId: "u1", elapsedMs: 20, open: 0.7, jaw: 0.6, spread: 0.3, tuck: 0.1, press: 0, speaking: true });
  assert.equal(sent.length, 3);
  assert.equal(sent[1].msg.type, "SPEECH_STARTED");
  assert.equal(sent[1].msg.utteranceId, "u1");
  assert.equal(sent[2].msg.type, "mouth");
  assert.equal(sent[2].msg.value, 0.7);
  assert.equal(sent[2].msg.contour, true);

  // Second frame of same utterance sends only mouth
  bridge.pushMouth({ utteranceId: "u1", elapsedMs: 40, open: 0.4, jaw: 0.3, spread: -0.2, tuck: 0, press: 0.5, speaking: true });
  assert.equal(sent.length, 4);
  assert.equal(sent[3].msg.type, "mouth");

  // Closing frame zeros mouth and emits SPEECH_ENDED
  bridge.pushMouth({ utteranceId: "u1", elapsedMs: 60, open: 0, jaw: 0, spread: 0, tuck: 0, press: 0, speaking: false });
  assert.equal(sent.length, 6);
  assert.equal(sent[4].msg.type, "mouth");
  assert.equal(sent[4].msg.value, 0);
  assert.equal(sent[5].msg.type, "SPEECH_ENDED");
  assert.equal(sent[5].msg.utteranceId, "u1");

  // New utterance + interrupt closes active utterance and sends interrupt
  bridge.pushMouth({ utteranceId: "u2", elapsedMs: 10, open: 0.5, jaw: 0.5, spread: 0, tuck: 0, press: 0, speaking: true });
  bridge.interrupt();
  assert.equal(sent.at(-2)?.msg.type, "SPEECH_ENDED");
  assert.equal(sent.at(-2)?.msg.utteranceId, "u2");
  assert.equal(sent.at(-1)?.msg.type, "interrupt");
});
