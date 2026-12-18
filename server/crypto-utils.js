import crypto from "node:crypto";

// Derives a 32-byte encryption key for sensitive at-rest config (AI API keys, DingTalk secrets).
// Prefers explicit APP_ENCRYPTION_KEY / APP_SECRET / AI_CONFIG_SECRET.
// Keeps transparent fallback decryption of legacy enc1 keys so existing production secrets remain intact.
function getPrimaryKey() {
  const seed =
    process.env.APP_ENCRYPTION_KEY ||
    process.env.APP_SECRET ||
    process.env.AI_CONFIG_SECRET ||
    `${process.env.DB_HOST || "local"}:${process.env.DB_NAME || "wm"}:${process.env.DB_PASSWORD || "dev-fallback"}`;
  return crypto.createHash("sha256").update(`work-manager:aes-gcm:v1:${seed}`).digest();
}

function getLegacyFallbackKey() {
  const seed = `${process.env.DB_HOST || "local"}:${process.env.DB_NAME || "wm"}:${process.env.DB_PASSWORD || "dev-fallback"}`;
  return crypto.createHash("sha256").update(`work-manager:aes-gcm:v1:${seed}`).digest();
}

function tryDecryptWithKey(key, iv, tag, ciphertext) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function encryptSecret(plaintext) {
  const text = String(plaintext ?? "");
  if (!text) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getPrimaryKey(), iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptSecret(stored) {
  const raw = String(stored ?? "");
  if (!raw) return "";
  if (!raw.startsWith("enc1:") && !raw.startsWith("enc2:")) return raw;
  const parts = raw.split(":");
  if (parts.length !== 4) {
    console.error("[crypto] malformed encrypted secret envelope");
    return "";
  }
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  if (iv.length !== 12 || tag.length !== 16) {
    console.error("[crypto] invalid AES-GCM iv/tag length");
    return "";
  }
  const primary = getPrimaryKey();
  try {
    return tryDecryptWithKey(primary, iv, tag, ciphertext);
  } catch (err) {
    // Allow seamless migration if APP_ENCRYPTION_KEY / APP_SECRET was added after legacy DB-key encryption
    const legacy = getLegacyFallbackKey();
    if (!primary.equals(legacy)) {
      try {
        return tryDecryptWithKey(legacy, iv, tag, ciphertext);
      } catch {
        // fall through to log below
      }
    }
    console.error("[crypto] failed to decrypt stored secret:", err?.message || err);
    return "";
  }
}

export function maskSecret(value, { prefix = 4, suffix = 4 } = {}) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.length <= prefix + suffix) return "****";
  return `${text.slice(0, prefix)}****${text.slice(-suffix)}`;
}
