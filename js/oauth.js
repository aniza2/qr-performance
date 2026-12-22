// Вход через Яндекс: OAuth 2.0, authorization code + PKCE (S256), без client_secret.
// Токены хранятся в localStorage этого устройства; при истечении — повторный вход.

const AUTHORIZE_URL = "https://oauth.yandex.ru/authorize";
const TOKEN_URL = "https://oauth.yandex.ru/token";
const TOKENS_KEY = "perf_web_oauth_v1";
const PENDING_KEY = "perf_web_oauth_pending_v1";
const EXPIRY_MARGIN_MS = 60 * 1000;

export class OAuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "OAuthError";
    this.code = code || "";
  }
}

/** Адрес возврата — его нужно указать в поле Redirect URI приложения на oauth.yandex.ru. */
export function getRedirectUri() {
  const u = new URL(window.location.href);
  u.search = "";
  u.hash = "";
  let p = u.pathname || "/";
  if (p.endsWith("/index.html")) p = p.slice(0, -"index.html".length);
  if (!p.endsWith("/")) p += "/";
  return u.origin + p;
}

function b64url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

async function sha256Challenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return b64url(hash);
}

function safeGet(storage, key) {
  try { return storage.getItem(key); } catch (e) { return null; }
}
function safeSet(storage, key, val) {
  try { storage.setItem(key, val); return true; } catch (e) { return false; }
}
function safeRemove(storage, key) {
  try { storage.removeItem(key); } catch (e) { /* ignore */ }
}

function loadTokens() {
  const raw = safeGet(localStorage, TOKENS_KEY);
  if (!raw) return null;
  try {
    const t = JSON.parse(raw);
    if (t && typeof t.accessToken === "string" && t.accessToken) return t;
  } catch (e) { /* ignore */ }
  return null;
}

function saveTokens(j) {
  const expiresIn = Number(j.expires_in) || 0;
  const tokens = {
    accessToken: j.access_token,
    refreshToken: j.refresh_token || "",
    // 0 — срок не указан, считаем токен действующим до первого отказа (401).
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0,
    obtainedAt: Date.now(),
  };
  safeSet(localStorage, TOKENS_KEY, JSON.stringify(tokens));
  return tokens;
}

export function hasTokens() {
  return !!loadTokens();
}

export function clearTokens() {
  safeRemove(localStorage, TOKENS_KEY);
  safeRemove(sessionStorage, PENDING_KEY);
}

function describeTokenError(j, fallback) {
  const code = j && j.error ? j.error : "";
  const desc = j && j.error_description ? j.error_description : "";
  switch (code) {
    case "invalid_grant":
      return "Код подтверждения устарел или уже использован. Нажмите «Войти через Яндекс» ещё раз.";
    case "invalid_client":
      return "Яндекс не узнал приложение (неверный Client ID). Проверьте Client ID в настройках.";
    case "unauthorized_client":
      return "Приложение отклонено или ещё не прошло модерацию в Яндекс OAuth.";
    case "invalid_request":
      return "Яндекс отклонил запрос входа (invalid_request)" + (desc ? ": " + desc : ".");
    default:
      return desc || code || fallback || "Яндекс не выдал доступ.";
  }
}

/** Запускает вход: генерирует PKCE-пару и уводит на страницу Яндекс OAuth. */
export async function startLogin(clientId) {
  clientId = String(clientId || "").trim();
  if (!clientId) throw new OAuthError("Укажите Client ID приложения.", "no_client_id");
  if (!window.crypto || !window.crypto.subtle) {
    throw new OAuthError("Страница открыта не по HTTPS (или браузер не поддерживает криптографию). Откройте её по адресу https://…", "insecure");
  }
  const verifier = b64url(randomBytes(32)); // 43 символа
  const state = b64url(randomBytes(16));
  const challenge = await sha256Challenge(verifier);
  if (!safeSet(sessionStorage, PENDING_KEY, JSON.stringify({ verifier, state, clientId, ts: Date.now() }))) {
    throw new OAuthError("Браузер не разрешил сохранить данные входа (sessionStorage). Проверьте настройки приватности.", "storage");
  }
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: getRedirectUri(),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  window.location.assign(AUTHORIZE_URL + "?" + params.toString());
}

/**
 * Если страница открыта после редиректа Яндекса (?code=... или ?error=...),
 * обменивает код на токен. Возвращает объект токенов или null, если это обычный вход.
 */
export async function completeLoginIfCallback() {
  const url = new URL(window.location.href);
  const sp = url.searchParams;
  const hasCode = sp.has("code");
  const errCode = sp.get("error");
  if (!hasCode && !errCode) return null;

  const code = sp.get("code") || "";
  const state = sp.get("state") || "";
  const errDesc = sp.get("error_description") || "";
  // Убираем параметры из адресной строки, чтобы обновление страницы не повторяло обмен.
  try {
    window.history.replaceState(null, "", window.location.pathname || "/");
  } catch (e) { /* ignore */ }

  if (errCode) {
    if (errCode === "access_denied") {
      throw new OAuthError("Доступ к Яндекс Диску не разрешён. Нажмите «Войти через Яндекс» и разрешите доступ.", errCode);
    }
    throw new OAuthError(errDesc || `Яндекс OAuth вернул ошибку: ${errCode}`, errCode);
  }

  let pending = null;
  try { pending = JSON.parse(safeGet(sessionStorage, PENDING_KEY) || "null"); } catch (e) { pending = null; }
  safeRemove(sessionStorage, PENDING_KEY);
  if (!pending || !pending.verifier || pending.state !== state) {
    throw new OAuthError("Сессия входа устарела. Нажмите «Войти через Яндекс» ещё раз.", "state_mismatch");
  }

  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: pending.clientId,
        code_verifier: pending.verifier,
      }),
    });
  } catch (e) {
    throw new OAuthError("Нет связи с Яндекс OAuth. Проверьте интернет и попробуйте ещё раз.", "network");
  }
  let j = null;
  try { j = await res.json(); } catch (e) { j = null; }
  if (!res.ok || !j || !j.access_token) {
    throw new OAuthError(describeTokenError(j, `Яндекс OAuth ответил ошибкой ${res.status}`), j && j.error ? j.error : "token_error");
  }
  return saveTokens(j);
}

/**
 * Возвращает действующий access token или null.
 * При истечении срока пробует продлить через refresh_token; если Яндекс
 * не принимает продление без client_secret — потребуется войти заново.
 */
export async function ensureAccessToken(clientId) {
  const t = loadTokens();
  if (!t) return null;
  if (!t.expiresAt || t.expiresAt - Date.now() > EXPIRY_MARGIN_MS) return t.accessToken;
  if (t.refreshToken) {
    try {
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: t.refreshToken,
          client_id: clientId,
        }),
      });
      const j = await res.json().catch(() => null);
      if (res.ok && j && j.access_token) {
        return saveTokens(j).accessToken;
      }
    } catch (e) { /* ignore */ }
  }
  clearTokens();
  return null;
}
