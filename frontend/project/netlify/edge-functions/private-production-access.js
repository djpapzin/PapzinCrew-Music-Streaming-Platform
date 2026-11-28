const PRODUCTION_HOSTS = new Set([
  "mixes.djpapzin.com",
  "papzincrew.netlify.app",
]);

const LOGIN_PATH = "/__private-access";
const COOKIE_NAME = "papzin_private_access";
const PASSWORD_ENV_NAME = "PAPZIN_PRODUCTION_ACCESS_PASSWORD";
const SESSION_SECONDS = 60 * 60 * 24 * 7;
const encoder = new TextEncoder();

const securityHeaders = {
  "cache-control": "no-store, max-age=0",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow, noarchive",
};

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      ...securityHeaders,
      "content-type": "text/html; charset=utf-8",
    },
  });
}

function safeReturnPath(value) {
  if (!value || !value.startsWith("/") || value.startsWith("//")) {
    return "/";
  }

  return value;
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function sha256(value) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sessionToken(password) {
  return sha256(`papzin-production-access-v1\0${password}`);
}

async function passwordsMatch(candidate, expected) {
  const [candidateHash, expectedHash] = await Promise.all([
    sha256(candidate),
    sha256(expected),
  ]);

  let difference = 0;
  for (let index = 0; index < expectedHash.length; index += 1) {
    difference |= candidateHash.charCodeAt(index) ^ expectedHash.charCodeAt(index);
  }

  return difference === 0;
}

function loginPage(returnPath, invalid = false) {
  const action = `${LOGIN_PATH}?return=${encodeURIComponent(returnPath)}`;
  const error = invalid
    ? '<p class="error" role="alert">That passcode was not accepted. Please try again.</p>'
    : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Private access | Papzin &amp; Crew</title>
    <style>
      :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #08050d; color: #f7f0ff; }
      main { width: min(100%, 420px); padding: 34px; border: 1px solid #4c2a62; border-radius: 22px; background: linear-gradient(145deg, #17101f, #0d0912); box-shadow: 0 24px 80px #0009; }
      .eyebrow { margin: 0 0 8px; color: #cf98ee; font-size: 12px; font-weight: 800; letter-spacing: .14em; text-transform: uppercase; }
      h1 { margin: 0; font-size: clamp(28px, 8vw, 40px); line-height: 1.05; }
      .copy { margin: 16px 0 26px; color: #c8bdcf; line-height: 1.55; }
      label { display: block; margin-bottom: 8px; font-weight: 700; }
      input { width: 100%; min-height: 48px; padding: 12px 14px; border: 1px solid #69457e; border-radius: 12px; background: #08050d; color: #fff; font: inherit; }
      input:focus { outline: 3px solid #b45bd955; border-color: #cf7bf4; }
      button { width: 100%; min-height: 48px; margin-top: 14px; border: 0; border-radius: 12px; background: #bd64e6; color: #16091d; font: inherit; font-weight: 900; cursor: pointer; }
      .error { padding: 11px 12px; border: 1px solid #a74364; border-radius: 10px; background: #3a1220; color: #ffd8e4; }
      .note { margin: 18px 0 0; color: #8f8298; font-size: 13px; line-height: 1.45; }
    </style>
  </head>
  <body>
    <main>
      <p class="eyebrow">Papzin &amp; Crew</p>
      <h1>Private for now.</h1>
      <p class="copy">This production site is currently available to DJ Papzin only.</p>
      ${error}
      <form method="post" action="${escapeHtml(action)}">
        <label for="password">6-digit passcode</label>
        <input id="password" name="password" type="password" required autofocus autocomplete="off" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" />
        <button type="submit">Enter site</button>
      </form>
      <p class="note">Access is stored only in this browser for seven days.</p>
    </main>
  </body>
</html>`;
}

function configurationError() {
  return htmlResponse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private access unavailable</title></head>
<body><main><h1>Private access is being configured.</h1><p>Please try again shortly.</p></main></body></html>`, 503);
}

export default async function privateProductionAccess(request, context) {
  const url = new URL(request.url);

  if (!PRODUCTION_HOSTS.has(url.hostname)) {
    return;
  }

  const password = Netlify.env.get(PASSWORD_ENV_NAME);
  if (!password || !/^[0-9]{6}$/.test(password)) {
    return configurationError();
  }

  const token = await sessionToken(password);
  if (context.cookies.get(COOKIE_NAME) === token) {
    if (url.pathname === LOGIN_PATH) {
      return Response.redirect(new URL(safeReturnPath(url.searchParams.get("return")), url), 303);
    }

    return context.next();
  }

  const returnPath = safeReturnPath(
    url.pathname === LOGIN_PATH
      ? url.searchParams.get("return")
      : `${url.pathname}${url.search}`,
  );

  if (url.pathname !== LOGIN_PATH || request.method === "GET") {
    return htmlResponse(loginPage(returnPath));
  }

  const requestOrigin = request.headers.get("origin");
  if (
    request.method !== "POST"
    || (
      requestOrigin !== null
      && requestOrigin !== "null"
      && requestOrigin !== url.origin
    )
  ) {
    return htmlResponse(loginPage(returnPath, true), 403);
  }

  const form = await request.formData();
  const candidate = form.get("password");
  if (
    typeof candidate !== "string"
    || !/^[0-9]{6}$/.test(candidate)
    || !(await passwordsMatch(candidate, password))
  ) {
    return htmlResponse(loginPage(returnPath, true), 401);
  }

  context.cookies.set({
    name: COOKIE_NAME,
    value: token,
    domain: url.hostname,
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
    maxAge: SESSION_SECONDS,
  });

  return Response.redirect(new URL(returnPath, url), 303);
}

export const config = {
  path: "/*",
};

