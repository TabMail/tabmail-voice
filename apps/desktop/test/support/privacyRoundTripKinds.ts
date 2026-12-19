// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** A kind the privacy filter writes, with a text it detects and the exact value it hides there. */
export interface RoundTripKind {
  readonly kind: string;
  readonly text: string;
  readonly original: string;
}

/** Every kind a detector or the literal rule writes. The round-trip tests run every row; a new kind is one more row.
 * Synthetic values only. */
export const ROUND_TRIP_KINDS: readonly RoundTripKind[] = [
  { kind: "CODE", text: "Your verification code is 482193.", original: "482193" },
  { kind: "LINK", text: "Sign in: https://login.example.com/magic?token=7f3a9c2e11. Thanks", original: "https://login.example.com/magic?token=7f3a9c2e11" },
  // A quote and a backslash: an answer read as JSON text would break or change it.
  { kind: "PASSWORD", text: 'Password: Xk7"mQ2\\p', original: 'Xk7"mQ2\\p' },
  { kind: "CARD", text: "Card 4111 1111 1111 1111 was charged.", original: "4111 1111 1111 1111" },
  // A random-looking id with no cue word: only the ID rule finds it.
  { kind: "ID", text: "Ref q7Zx9Lm2Pw8Rt4Kv here.", original: "q7Zx9Lm2Pw8Rt4Kv" },
  // Text already shaped like a placeholder travels as its own placeholder and comes back as written.
  { kind: "TEXT", text: "Quoted: [TEXT_a1b2c] here", original: "[TEXT_a1b2c]" },
];

/** The first placeholder of `kind` in `text` (a request body as sent), or "" when none. */
export function placeholderOf(kind: string, text: string): string {
  return new RegExp(`\\[${kind}_[a-z0-9]+(?: [^\\]"]+)?\\]`).exec(text)?.[0] ?? "";
}

/** Whether any of `bodies` holds `original`, as written or JSON-escaped once or twice (a packed field). */
export function leaks(original: string, bodies: readonly string[]): boolean {
  const once = JSON.stringify(original).slice(1, -1);
  const twice = JSON.stringify(once).slice(1, -1);
  return bodies.some((body) => body.includes(original) || body.includes(once) || body.includes(twice));
}
