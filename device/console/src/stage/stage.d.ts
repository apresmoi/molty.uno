export type StageMood = 'idle' | 'listening' | 'thinking' | 'speaking' | 'connecting' | 'sleeping';

export class MoltyStage {
  constructor(px?: number);
  el: HTMLCanvasElement;
  setSize(px: number): void;
  setMood(mood: StageMood, level?: number): void;
  blob(): void;
  word(w: string): void;
}
