export interface EncryptedCredential {
  iv: string;
  ciphertext: string;
}

const encoder = new TextEncoder();

function fromBase64(value: string) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function toBase64(value: Uint8Array) {
  return btoa(String.fromCharCode(...value));
}

async function importKey(secret: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const bytes = fromBase64(secret);
  if (bytes.length !== 32) throw new Error("ADMIN_CREDENTIALS_KEY must be a base64-encoded 32-byte key");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

function additionalData(accountId: string) {
  return encoder.encode(`anyrouter:provider-credential:v1:${accountId}`);
}

export async function encryptCredential(master: string, accountId: string, plaintext: string): Promise<EncryptedCredential> {
  const key = await importKey(master, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: additionalData(accountId) }, key,
    encoder.encode(plaintext));
  return { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) };
}

export async function decryptCredential(master: string, accountId: string, credential: EncryptedCredential): Promise<string> {
  const key = await importKey(master, "decrypt");
  const plaintext = await crypto.subtle.decrypt({
    name: "AES-GCM", iv: fromBase64(credential.iv), additionalData: additionalData(accountId),
  }, key, fromBase64(credential.ciphertext));
  return new TextDecoder().decode(plaintext);
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

export async function hashRouterKey(secret: string): Promise<string> {
  return sha256Hex(secret);
}

export function generateRouterKey(): string {
  return `ar_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
}
