// Generated from spec/realtime-avatar.openapi.json by scripts/generate-clip-schema.mjs.
// Do not edit; the platform owns avatar creation and response contracts.
import { z } from "zod";
import type { components } from "./openapi.ts";

type Wire = components["schemas"];
const schema0 = z.string().min(1).max(160);

const schema1 = z.custom<Record<string, unknown>>((value): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value));

const schema2 = z.url().max(2048);

const schema3 = z.strictObject({
  "playerUrl": schema2,
  "characterId": schema0.optional(),
});

const schema4 = z.enum(["cartesia","fish"]);

const schema5 = z.string().min(1).max(240);

const schema6 = z.string().min(1).max(120);

const schema7 = z.number().min(0.5).max(2);

const schema8 = z.null();

const schema9 = z.union([schema7, schema8]);

const schema10 = z.string().min(1).max(80);

const schema11 = z.union([schema10, schema8]);

const schema12 = z.string().min(2).max(16);

const schema13 = z.union([schema12, schema8]);

const schema14 = z.strictObject({
  "provider": schema4,
  "voice_id": schema5,
  "model": schema6.optional(),
  "speed": schema9.optional(),
  "emotion": schema11.optional(),
  "language": schema13.optional(),
});

const schema15 = z.string().min(8).max(80);

const schema16 = z.string();

const schema17 = z.enum(["video","anima"]);

const schema18 = z.enum(["image","video"]);

const schema19 = z.enum(["realtime-avatar-live-v1","realtime-avatar-video-v1"]);

const schema20 = z.union([schema15, schema8]);

const schema21 = z.enum(["draft","preprocessing","ready","failed","disabled","deleted"]);

const schema22 = z.union([schema16, schema8]);

const schema23 = z.enum(["none","queued","generating","ready","failed"]);

const schema24 = z.enum(["local","gemini","openai"]);

const schema25 = z.string().max(200);

const schema26 = z.union([schema25, schema8]);

const schema27 = z.strictObject({
  "provider": schema24,
  "model": schema26.optional(),
});

const schema28 = z.union([schema27, schema8]);

const schema29 = z.boolean();

const schema30 = z.enum(["missing_portrait","missing_motion_loop","preprocessing","missing_anima_rig"]);

const schema31 = z.strictObject({
  "available": schema29,
  "reason": schema30.optional(),
});

const schema32 = z.strictObject({
  "voice": schema31,
  "anima": schema31,
  "videoStandard": schema31,
  "videoAdvanced": schema31,
});

const schema33 = z.strictObject({
  "id": schema15,
  "tenantId": schema15,
  "displayName": schema16,
  "renderer": schema17,
  "sourceKind": schema18,
  "modelId": schema19,
  "sourceAssetId": schema20,
  "status": schema21,
  "error": schema22,
  "idleVideoStatus": schema23,
  "defaultVoiceId": schema22,
  "llm": schema28,
  "anima": schema3.optional(),
  "supportedModes": schema32.optional(),
  "createdAt": schema16,
  "updatedAt": schema16,
});

// OpenAPI's required-only voice union becomes unknown in openapi-typescript. Derive the
// explicit selector from its generated executable schema, not that lossy union.
export const explicitAvatarVoiceSchema = schema14;
export const createAnimaAvatarInputSchema = z.strictObject({
  displayName: schema0,
  settings: schema1.optional(),
  metadata: schema1.optional(),
  anima: schema3.optional(),
  voice: schema14,
});
export const avatarResponseSchema = schema33;
