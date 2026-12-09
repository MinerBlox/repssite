export async function fetchWithoutRedirect(url, options = {}, request = fetch) {
  const response = await request(url, { ...options, redirect: "manual" });
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") {
    await response.body?.cancel().catch(() => {});
    const error = new Error("Upstream redirect rejected" + (response.status ? " (HTTP " + response.status + ")" : "") + ".");
    error.status = response.status;
    throw error;
  }
  return response;
}
