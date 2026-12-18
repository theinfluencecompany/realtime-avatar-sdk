export {
  attachCorrelatedAudio,
  decodeCorrelatedMouthSpans,
  sampleCorrelatedMouthFrame,
  type AttachCorrelatedAudioOptions,
  type CorrelatedAudioAttachment,
  type CorrelatedAudioObserver,
  type CorrelatedAudioPosition,
  type CorrelatedAudioInvalidation,
  type CorrelatedMouthFrame,
  type CorrelatedMouthSpan,
} from "./correlated-audio.ts";
export { checkVideoSupport, type VideoSupport } from "./video-support.ts";
export {
  describeMicrophoneFailure,
  enableMicrophone,
  type EnableMicrophoneOptions,
  type MicrophoneCapableRoom,
  type MicrophoneFailureReason,
  type MicrophoneProblem,
  type MicrophoneProblemReason,
  type MicrophoneResult,
} from "./microphone.ts";
export {
  attachRemoteAudio,
  type AttachableTrack,
  type AttachRemoteAudioOptions,
  type AudioCapableRoom,
  type RemoteAudioAttachment,
} from "./remote-audio.ts";
export {
  applyAvatarPlayoutDelay,
  applyPlayoutDelay,
  DEFAULT_AVATAR_PLAYOUT_DELAY_SECONDS,
  type PlayoutDelayTarget,
} from "./playout-delay.ts";
export {
  prepareAvatarRoom,
  type PreparableParticipant,
  type PreparableRoom,
  type PrepareAvatarRoomOptions,
  type PreparedAvatarRoom,
} from "./prepare-room.ts";
