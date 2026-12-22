import rawSignals from "../../../signals.json";

export type SpeakerId = 1 | 2 | 3 | 4;
export type Channel = "left" | "right";

export interface SpeakerSignal {
  readonly id: SpeakerId;
  readonly slotSec: number;
  readonly startHz: number;
  readonly endHz: number;
}

export interface SignalsConfig {
  readonly version: number;
  readonly periodSec: number;
  readonly chirpSec: number;
  readonly fadeSec: number;
  readonly amplitude: number;
  readonly speakers: readonly SpeakerSignal[];
}

export const SPEAKER_IDS: readonly SpeakerId[] = [1, 2, 3, 4];

export function isSpeakerId(value: unknown): value is SpeakerId {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function validateSignals(data: unknown): SignalsConfig {
  if (typeof data !== "object" || data === null) {
    throw new Error("signals.json の形式が不正です");
  }
  const obj = data as Record<string, unknown>;
  const { version, periodSec, chirpSec, fadeSec, amplitude, speakers } = obj;

  if (
    typeof version !== "number" ||
    typeof periodSec !== "number" ||
    typeof chirpSec !== "number" ||
    typeof fadeSec !== "number" ||
    typeof amplitude !== "number" ||
    !Array.isArray(speakers)
  ) {
    throw new Error("signals.json の必須項目が不足または不正です");
  }

  const parsedSpeakers: SpeakerSignal[] = speakers.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw new Error("speakers の要素が不正です");
    }
    const s = item as Record<string, unknown>;
    if (
      !isSpeakerId(s.id) ||
      typeof s.slotSec !== "number" ||
      typeof s.startHz !== "number" ||
      typeof s.endHz !== "number"
    ) {
      throw new Error("speakers の項目が不正です");
    }
    return {
      id: s.id,
      slotSec: s.slotSec,
      startHz: s.startHz,
      endHz: s.endHz,
    };
  });

  return {
    version,
    periodSec,
    chirpSec,
    fadeSec,
    amplitude,
    speakers: parsedSpeakers,
  };
}

export const SIGNALS: SignalsConfig = validateSignals(rawSignals);

export function getSpeakerSignal(
  speakerId: SpeakerId,
  config: SignalsConfig = SIGNALS,
): SpeakerSignal {
  const speaker = config.speakers.find((s) => s.id === speakerId);
  if (!speaker) {
    throw new Error(`スピーカー ${speakerId} の定義が見つかりません`);
  }
  return speaker;
}

export function getChirpDirectionLabel(speaker: SpeakerSignal): string {
  return speaker.endHz >= speaker.startHz ? "上昇" : "下降";
}
