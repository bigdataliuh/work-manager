import crypto from "node:crypto";

// Derives a 32-byte encryption key for sensitive at-rest config (AI API keys, DingTalk secrets).
// Uses explicit APP_SECRET / AI_CONFIG_SECRET when set, falling back to DB credentials so
// zero extra setup is required while still avoiding plaintext secret storage in MySQL.
function getEncryptionKey() {
  const seed = process.env.APP_SECRET || process.env.AI_CONFIG_SECRET || `${process.env.DB_HOST || "local"}:${process.env.DB_NAME || "wm"}:${process.env.DB_PASSWORD || "dev-fallback"}`;
  return crypto.createHash("sha256").update(`work-manager:aes-gcm:v1:${seed}`).digest();
}

export function encryptSecret(plaintext) {
  const text = String(plaintext ?? "");
  if (!text) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptSecret(stored) {
  const raw = String(stored ?? "");
  if (!raw) return "";
  if (!raw.startsWith("enc1:")) return raw;
  const parts = raw.split(":");
  if (parts.length !== 4) return "";
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", getEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function maskSecret(value, { prefix = 4, suffix = 4 } = {}) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.length <= prefix + suffix) return `${text.slice(0, 2)}****`;
  return `${text.slice(0, prefix)}****${text.slice(-suffix)}`;
}
