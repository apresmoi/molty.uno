// SPDX-License-Identifier: MIT
// A failure with a code an agent can act on, and a promise bounded in time (the room's, kept out of room.ts: its size).

import type { Clock } from "./store.js";

export class CodedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function errorCode(e: unknown): string {
  if (e instanceof CodedError) return e.code;
  const msg = e instanceof Error ? e.message : String(e);
  return msg.slice(0, 200) || "internal";
}

export function withTimeout<T>(clock: Clock, p: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = clock.setTimeout(() => reject(new CodedError(code)), ms);
    p.then(
      (v) => {
        clock.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clock.clearTimeout(timer);
        reject(e);
      },
    );
  });
}
