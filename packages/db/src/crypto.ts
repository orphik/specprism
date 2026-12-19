import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const VERSION_V1 = "v1";
const VERSION_V2 = "v2";

function deriveKeyBuffer(rawKeyMaterial: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(rawKeyMaterial)) {
    return Buffer.from(rawKeyMaterial, "hex");
  }
  return createHash("sha256").update(rawKeyMaterial, "utf8").digest();
}

export function encryptSecret(plaintext: string, encryptionKey: string, aad?: string): string {
  if (!encryptionKey || encryptionKey.length < 16) {
    throw new Error("Encryption key must be at least 16 characters.");
  }
  const key = deriveKeyBuffer(encryptionKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  const hasAad = typeof aad === "string" && aad.length > 0;
  if (hasAad) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [
    hasAad ? VERSION_V2 : VERSION_V1,
    iv.toString("base64url"),
    authTag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

export function decryptSecret(envelope: string, encryptionKey: string, aad?: string): string {
  const parts = envelope.split(":");
  const version = parts[0];
  if (parts.length !== 4 || (version !== VERSION_V1 && version !== VERSION_V2)) {
    throw new Error("Unsupported or malformed encrypted secret envelope.");
  }
  const [, ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error("Malformed encrypted secret segments.");
  }
  const iv = Buffer.from(ivB64, "base64url");
  const authTag = Buffer.from(tagB64, "base64url");
  if (iv.length !== IV_BYTES) {
    throw new Error("Invalid encrypted secret IV length.");
  }
  if (authTag.length !== AUTH_TAG_BYTES) {
    throw new Error("Invalid encrypted secret authentication tag length.");
  }
  if (version === VERSION_V2 && (!aad || aad.length === 0)) {
    throw new Error("Missing AAD for v2 encrypted secret envelope.");
  }
  const key = deriveKeyBuffer(encryptionKey);
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  if (version === VERSION_V2 && aad) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}
