// The keys sign-in needs (ADR 0020), all derived from the Worker secret SESSION_ENCRYPTION_KEY: one
// encrypts Testers' GitHub tokens in D1, one signs Private products' download URLs.

const encoder = new TextEncoder();

export interface AuthKeys {
  encrypt(plaintext: string): Promise<string>;
  /** Undefined when the value wasn't encrypted with this key, or was altered. */
  decrypt(ciphertext: string): Promise<string | undefined>;
  sign(message: string): Promise<string>;
  verify(message: string, signature: string): Promise<boolean>;
}

const cache = new Map<string, Promise<AuthKeys>>();

/** The keys for a secret, derived once per isolate. */
export function authKeys(secret: string): Promise<AuthKeys> {
  let keys = cache.get(secret);
  if (!keys) {
    keys = deriveKeys(secret);
    cache.set(secret, keys);
  }
  return keys;
}

async function deriveKeys(secret: string): Promise<AuthKeys> {
  const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const derive = (info: string, algorithm: Parameters<SubtleCrypto["deriveKey"]>[2], usages: string[]) =>
    crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(info) }, base, algorithm, false, usages);
  const aes = await derive("drop token encryption", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]);
  const hmac = await derive("drop download signing", { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign", "verify"]);

  return {
    async encrypt(plaintext) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, encoder.encode(plaintext)));
      return `${base64url(iv)}.${base64url(sealed)}`;
    },
    async decrypt(ciphertext) {
      const [iv, sealed] = ciphertext.split(".");
      if (!iv || !sealed) return undefined;
      try {
        const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64url(iv) }, aes, fromBase64url(sealed));
        return new TextDecoder().decode(opened);
      } catch {
        return undefined;
      }
    },
    async sign(message) {
      return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode(message))));
    },
    async verify(message, signature) {
      try {
        return await crypto.subtle.verify("HMAC", hmac, fromBase64url(signature), encoder.encode(message));
      } catch {
        return false;
      }
    },
  };
}

/** A random token for a session or a device sign-in: 32 bytes, base64url. */
export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * What D1 stores for a session or sign-in token: its SHA-256, so a copy of D1 can't be replayed as
 * cookies or bearer tokens.
 */
export async function tokenId(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
