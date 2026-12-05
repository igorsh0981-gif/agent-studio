// WebAuthn через UMD-глобал SimpleWebAuthnBrowser (/vendor/simplewebauthn-browser.js).
// Импорт api.js делается лениво, чтобы не было циклической зависимости при загрузке.

function lib() {
  const L = window.SimpleWebAuthnBrowser;
  if (!L) {
    const e = new Error('Библиотека WebAuthn не загружена. Обновите страницу.');
    e.code = 'webauthn_missing';
    throw e;
  }
  return L;
}

export function passkeySupported() {
  try {
    const L = window.SimpleWebAuthnBrowser;
    if (L && typeof L.browserSupportsWebAuthn === 'function') return L.browserSupportsWebAuthn();
    return !!window.PublicKeyCredential;
  } catch { return false; }
}

function humanWebAuthnError(e) {
  const name = e?.name || '';
  const code = e?.code || '';
  if (name === 'NotAllowedError' || code === 'ERROR_CEREMONY_ABORTED') return 'Подтверждение отменено или истекло время ожидания.';
  if (name === 'InvalidStateError' || code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return 'Это устройство уже зарегистрировано.';
  if (name === 'SecurityError') return 'Браузер отклонил запрос: проверьте адрес сайта (нужен HTTPS и правильный домен).';
  if (name === 'NotSupportedError') return 'Это устройство не поддерживает вход по биометрии.';
  return e?.message || 'Не удалось выполнить проверку биометрией.';
}

async function apiMod() { return import('./api.js'); }

/** Вход по passkey (discoverable). → { user, csrf } */
export async function passkeyLogin() {
  const { post, ApiError } = await apiMod();
  const optionsJSON = await post('/api/auth/passkey/login/options', {}, { auth: false });
  let response;
  try {
    response = await lib().startAuthentication({ optionsJSON });
  } catch (e) {
    throw new ApiError(400, 'webauthn', humanWebAuthnError(e));
  }
  return post('/api/auth/passkey/login/verify', { response }, { auth: false });
}

/** Регистрация нового passkey для текущего пользователя. → { ok, passkey } */
export async function passkeyRegister(name) {
  const { post, ApiError } = await apiMod();
  const optionsJSON = await post('/api/auth/passkey/register/options', {});
  let response;
  try {
    response = await lib().startRegistration({ optionsJSON });
  } catch (e) {
    throw new ApiError(400, 'webauthn', humanWebAuthnError(e));
  }
  return post('/api/auth/passkey/register/verify', { response, name: name || defaultDeviceName() });
}

/** Step-up: свежее подтверждение биометрией (5 минут). */
export async function passkeyStepUp() {
  const { post, ApiError } = await apiMod();
  const optionsJSON = await post('/api/auth/stepup/options', {}, { stepup: false });
  let response;
  try {
    response = await lib().startAuthentication({ optionsJSON });
  } catch (e) {
    throw new ApiError(403, 'stepup_cancelled', humanWebAuthnError(e));
  }
  return post('/api/auth/stepup/verify', { response }, { stepup: false });
}

export function defaultDeviceName() {
  const ua = navigator.userAgent || '';
  let os = 'Устройство';
  if (/iPhone/.test(ua)) os = 'iPhone';
  else if (/iPad/.test(ua)) os = 'iPad';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Mac OS X/.test(ua)) os = 'Mac';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux/.test(ua)) os = 'Linux';
  let br = '';
  if (/Edg\//.test(ua)) br = 'Edge';
  else if (/Chrome\//.test(ua)) br = 'Chrome';
  else if (/Firefox\//.test(ua)) br = 'Firefox';
  else if (/Safari\//.test(ua)) br = 'Safari';
  return br ? `${os} · ${br}` : os;
}
