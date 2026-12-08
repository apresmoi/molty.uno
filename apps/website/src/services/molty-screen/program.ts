// What a screen does when nobody drives it: one small loop on the screen's own clock (it stops
// while the screen is unseen). Data in, calls on the handle out.
import type { MoltyScreenHandle } from "./screen";

export type Program =
  /** A question comes up after `after` s, waits `wait` s for a tap, and comes back `rest` s
   *  after it went; `then[i]` is the state the cat is sent when option i is tapped. `before`:
   *  each round first sends the next of these states, `gap` s ahead of the question. `said[i]`:
   *  words read `after` s after option i was tapped (once its state has played); the next round
   *  waits for them. */
  | {
      kind: "ask";
      before?: Array<Record<string, unknown>>;
      gap?: number;
      question: { title: string; detail?: string; code?: string; options: string[] };
      then: Array<Record<string, unknown>>;
      said?: Array<{ text: string; wpm: number; after: number } | undefined>;
      after: number;
      wait: number;
      rest: number;
    }
  /** Scenes after `after` s, the first played and the rest queued behind it, as a skill sends
   *  them; again every `every` s. */
  | {
      kind: "scenes";
      scenes: Array<{ layout: string; params: Record<string, unknown>; ttl: number }>;
      after: number;
      every: number;
    }
  /** Words, one at a time at `wpm`, after `after` s, and again `rest` s after the last. */
  | { kind: "say"; text: string; wpm: number; after: number; rest: number };

export interface ProgramRun {
  /** Every frame, with the screen's seconds. */
  frame(seconds: number): void;
  /** The question was answered with this option. */
  answer(index: number): void;
}

/** `from`: the screen's seconds it starts at (`after` counts from there). */
export function runProgram(p: Program, screen: MoltyScreenHandle, from = 0): ProgramRun {
  let on = false; // the question stands
  let round = 0; // ask: rounds begun
  let led = false; // ask: this round's `before` state was sent
  let at = from + p.after; // when the next thing happens
  let now = 0;
  let words: { at: number; text: string; wpm: number } | null = null; // ask: said after an answer
  return {
    // `at` and the flags move before the screen is called: a screen with reduced motion settles
    // and reports a frame from inside the call
    frame(seconds) {
      now = seconds;
      if (words && now >= words.at) {
        screen.state({ state: "text", text: words.text, wpm: words.wpm });
        words = null;
      }
      if (now < at) return;
      if (p.kind === "say") {
        at = now + (p.text.split(/\s+/).length * 60) / p.wpm + p.rest;
        screen.state({ state: "text", text: p.text, wpm: p.wpm });
        return;
      }
      if (p.kind === "scenes") {
        at = now + p.every;
        p.scenes.forEach((s, i) => screen.scene(s.layout, s.params, s.ttl, i > 0));
        return;
      }
      // a still (no clock: reduced motion) goes straight to the question
      if (!on && p.before?.length && !led && now < Infinity) {
        led = true;
        at = now + (p.gap ?? 0);
        screen.state(p.before[round++ % p.before.length]!);
        return;
      }
      if (!on) {
        led = false;
        at = now + p.wait;
        on = screen.ask(p.question);
        return;
      }
      on = false;
      at = now + p.rest;
      screen.askEnd();
    },
    answer(index) {
      if (p.kind !== "ask" || !on) return;
      on = false;
      at = now + p.rest;
      const then = p.then[index];
      if (then) screen.state(then);
      const said = p.said?.[index];
      if (said) {
        words = { at: now + said.after, text: said.text, wpm: said.wpm };
        at = Math.max(at, words.at + (said.text.split(/\s+/).length * 60) / said.wpm + 2);
      }
    },
  };
}
