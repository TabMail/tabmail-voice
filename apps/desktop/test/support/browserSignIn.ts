// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** The website's half of sign-in through the browser (ADR-DESK-070), for tests: seal a session to the app's
 * one-time key as js/voice-signin.js does, and hand it back to the app's loopback listener. */
import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { request } from "node:http";

/** `c`: the page's public key, the IV, the ciphertext and the tag, sealed to `appKey` with `aad` (the app's key). */
export function seal(payload: string, appKey: string, aad = appKey): string {
  const page = createECDH("prime256v1");
  page.generateKeys();
  const key = Buffer.from(hkdfSync("sha256", page.computeSecret(Buffer.from(appKey, "base64url")), Buffer.alloc(0), "tabmail-voice-signin-v1", 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "base64url"));
  const sealed = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  return Buffer.concat([page.getPublicKey(), iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

/** The browser's redirect to the listener the opened sign-in page names, carrying `session` (Supabase's wire
 * form) sealed to its key; the listener's answer. */
export function handBack(opened: string, session: unknown): Promise<{ status: number; location: string | undefined }> {
  const page = new URL(opened);
  const c = seal(JSON.stringify(session), page.searchParams.get("key") ?? "");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: Number(page.searchParams.get("port")), path: `/callback?c=${c}`, headers: { Connection: "close" } }, (response) => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode ?? 0, location: response.headers.location }));
    });
    req.on("error", reject);
    req.end();
  });
}
