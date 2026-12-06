import type { VoiceProvider } from "./types.js";

export class NoneVoice implements VoiceProvider {
  constructor(readonly name: "none" | "box-only" = "none") {}
  async tts(): Promise<Int16Array> {
    throw new Error("voice_off");
  }
  async stt(): Promise<string> {
    throw new Error("voice_off");
  }
}
