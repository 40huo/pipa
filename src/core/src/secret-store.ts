function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(plain: string, secret?: string): Promise<string> {
  if (!plain) return "";
  if (!secret) return `plain:${plain}`;
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain)),
  );
  return `aesgcm:v1:${toBase64(iv)}.${toBase64(cipher)}`;
}

export async function decryptSecret(stored: string, secret?: string): Promise<string> {
  if (!stored) return "";
  if (stored.startsWith("plain:")) return stored.slice("plain:".length);
  if (stored.startsWith("aesgcm:v1:")) {
    if (!secret) {
      throw new Error("无法解密已加密的配置：缺少后端主密钥");
    }
    const body = stored.slice("aesgcm:v1:".length);
    const [ivB64, dataB64] = body.split(".");
    if (!ivB64 || !dataB64) throw new Error("已损坏的加密密钥格式");
    const key = await deriveAesKey(secret);
    const iv = new Uint8Array(fromBase64(ivB64));
    const data = new Uint8Array(fromBase64(dataB64));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
    return new TextDecoder().decode(plain);
  }
  return stored;
}
