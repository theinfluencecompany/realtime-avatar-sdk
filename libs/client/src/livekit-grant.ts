import type {
  CapacityBusyResponse,
  LiveKitCapacitySnapshot,
  LiveKitInitialContextMessage,
  LiveKitSessionGrant,
  LiveKitSessionRequestInput,
  LiveKitSessionWireRequestInput,
  LiveKitSttMode,
  LLMProvider,
  LLMSelectionForProvider,
} from "./wire";
import { toLiveKitSessionWireRequest as toContractLiveKitSessionWireRequest } from "./wire";
import type { VoiceSpecInput } from "./types";

export type {
  CapacityBusyResponse,
  ClientMetadata,
  LiveKitCapacitySnapshot,
  LiveKitInitialContextMessage,
  LiveKitSessionGrant,
  LiveKitSttMode,
  RenderBackend,
  TranscriptWebhook,
} from "./wire";

export type LiveKitSessionRequest<
  TLlmProvider extends LLMProvider = LLMProvider,
> = Omit<LiveKitSessionRequestInput, "llm" | "voice"> & {
  llm?: LLMSelectionForProvider<TLlmProvider> | null;
  // The INPUT voice type — an explicit `provider` (cartesia | breezeblue | fish)
  // is required. The legacy provider-less shim that defaulted to the self-hosted
  // qwen arm was removed in the Qwen TTS teardown; there is no implicit provider.
  voice?: VoiceSpecInput | null;
};

/** The media a call was asked for: `voice` is audio-only, `avatar` (the default) adds her video. */
export type RequestedMediaMode = NonNullable<LiveKitSessionRequest["mode"]>;

// The grant carries no mode, and the room only receives the grant. The grant hook that minted
// it records the request's mode against that grant object, which reaches the room unchanged.
const requestedMediaModes = new WeakMap<LiveKitSessionGrant, RequestedMediaMode>();

/** Record the mode `grant` was minted for. Called by the grant hook when its grant lands. */
export function recordRequestedMediaMode(grant: LiveKitSessionGrant, mode: RequestedMediaMode): void {
  requestedMediaModes.set(grant, mode);
}

/**
 * The mode `grant` was minted for by the SDK's grant hook; undefined for a grant minted elsewhere
 * or a request that left `mode` to the platform's default.
 */
export function requestedMediaMode(grant: LiveKitSessionGrant | null | undefined): RequestedMediaMode | undefined {
  return grant ? requestedMediaModes.get(grant) : undefined;
}

/** Maps the ergonomic SDK request to the snake_case platform contract. */
export function toLiveKitSessionWireRequest<TLlmProvider extends LLMProvider>(
  input: LiveKitSessionRequest<TLlmProvider>,
): LiveKitSessionWireRequestInput {
  return toContractLiveKitSessionWireRequest(input);
}
