const MAINTENANCE_ENABLED = false;

async function sessionToken(secret) {
  const payload = new TextEncoder().encode(`repscentral-maintenance-v1:${secret}`);
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function getCookie(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie
    .split(";")
    .map(part => part.trim())
    .find(part => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

async function addSiteStyles(response) {
  const contentType = response.headers.get("Content-Type") || "";
  if (!response.body || !contentType.includes("text/html")) return response;

  const html = await response.text();
  const injected = html.replace(/<\/head\s*>/i, head => {
    const theme = html.includes("/site-viewport-theme.js") ? "" :
      (/<meta\b[^>]*name=["']theme-color["']/i.test(html) ? "" : '<meta name="theme-color" content="#0a0a0b">') +
      '<style>html { background-color: #0a0a0b; color-scheme: dark; }</style>' +
      '<script defer src="/site-viewport-theme.js"></script>';
    const currency = html.includes("/currency-rate-override.js") ? "" :
      '<script src="/currency-rate-override.js"></script>';
    return theme + currency + head;
  });

  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");

  return new Response(injected, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export async function onRequest(context) {
  const { request, env, next } = context;

  if (!MAINTENANCE_ENABLED) {
    return addSiteStyles(await next());
  }

  const url = new URL(request.url);
  const pathname = url.pathname;

  if (
    pathname === "/maintenance" ||
    pathname === "/maintenance/" ||
    pathname === "/maintenance.html" ||
    pathname === "/api/maintenance-bypass" ||
    pathname === "/api/maintenance-bypass/" ||
    /^\/(?:privacy|terms)(?:\.html|\/)?$/.test(pathname)
  ) {
    return addSiteStyles(await next());
  }

  const secret = env.MAINTENANCE_ADMIN_PASSWORD;
  if (secret) {
    const supplied = getCookie(request, "rc_maintenance_session");
    const expected = await sessionToken(secret);
    if (supplied && supplied === expected) {
      return addSiteStyles(await next());
    }
  }

  const returnTo = encodeURIComponent(pathname + url.search);
  return Response.redirect(
    `${url.origin}/maintenance?return=${returnTo}`,
    302
  );
}
