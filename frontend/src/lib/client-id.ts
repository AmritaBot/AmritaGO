/** Local message and draft IDs, not authentication tokens. Unlike randomUUID,
 * getRandomValues is available on plain HTTP origins such as LAN addresses. */
export function clientId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
