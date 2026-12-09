export async function isScheduler(request, secret) {
  const value = request.headers.get("X-RepsCentral-TikTok-Check") || "";
  if (!value || value.length > 512 || typeof secret !== "string" || secret.length < 32) return false;
  const encoder = new TextEncoder();
  const [supplied, expected] = await Promise.all([value, secret].map(
    text => crypto.subtle.digest("SHA-256", encoder.encode(text)).then(hash => new Uint8Array(hash))
  ));
  return supplied.reduce((difference, byte, index) => difference | (byte ^ expected[index]), 0) === 0;
}
