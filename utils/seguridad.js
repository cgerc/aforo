// Helpers de seguridad puros (testeables sin arrancar el servidor).
// Los secretos se pasan como parámetro para poder usarlos en tests.

import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// --- Token de acceso por orden (HMAC determinista, sin cambios de esquema) ---
export function crearTokenOrden(qrSecret) {
  function orderAccessToken(orderId) {
    return crypto.createHmac('sha256', qrSecret).update(String(orderId)).digest('hex');
  }
  function orderAccessOk(orderId, provided) {
    if (!provided) return false;
    const expected = orderAccessToken(orderId);
    const a = Buffer.from(String(provided));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  // [SEGURIDAD] A5: token temporal firmado para el back_url de MP.
  function orderConfirmToken(orderId) {
    return jwt.sign({ order_id: orderId, scope: 'confirm' }, qrSecret, { expiresIn: '12h' });
  }
  function orderConfirmTokenOk(orderId, provided) {
    if (!provided) return false;
    try {
      const decoded = jwt.verify(String(provided), qrSecret, { algorithms: ['HS256'] });
      return !!decoded && decoded.scope === 'confirm' && String(decoded.order_id) === String(orderId);
    } catch (_) {
      return false;
    }
  }
  return { orderAccessToken, orderAccessOk, orderConfirmToken, orderConfirmTokenOk };
}

// --- Expiración de los QRs de entrada: fin del día del taller + 1 día ---
export function calcularExpTicket(fechaTaller) {
  let base = null;
  if (fechaTaller) {
    const d = new Date(String(fechaTaller).slice(0, 10) + 'T23:59:59');
    if (!isNaN(d.getTime())) base = d;
  }
  if (!base) base = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  else base.setDate(base.getDate() + 1);
  return Math.floor(base.getTime() / 1000);
}

// --- Firma del webhook de Mercado Pago (X-Signature + anti-replay) ---
export function crearFirmaWebhookValida(mpWebhookSecret) {
  return function firmaWebhookValida(req) {
    const firma = String(req.get('x-signature') || '');
    const requestId = String(req.get('x-request-id') || '');
    const tsMatch = firma.match(/(?:^|;)ts=([^;]+)/);
    const v1Match = firma.match(/(?:^|;)v1=([^;]+)/);
    if (!tsMatch || !v1Match || !requestId) return false;
    // [SEGURIDAD] Anti-replay: el ts firmado no puede ser antiguo ni futuro (±5 min).
    const tsNum = Number(tsMatch[1]);
    if (!Number.isFinite(tsNum)) return false;
    const desviacionSec = Math.abs(Date.now() / 1000 - tsNum);
    if (desviacionSec > 5 * 60) return false;
    let dataId = '';
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      dataId = req.body?.data?.id ?? req.body?.id ?? '';
    } else {
      try {
        const parseado = JSON.parse(req.body.toString());
        dataId = parseado?.data?.id ?? parseado?.id ?? '';
      } catch (e) {
        dataId = req.query?.id || '';
      }
    }
    const firmaString = `id:${dataId};request-id:${requestId};ts:${tsMatch[1]};`;
    const esperada = crypto.createHmac('sha256', mpWebhookSecret).update(firmaString).digest('hex');
    const a = Buffer.from(String(v1Match[1]));
    const b = Buffer.from(esperada);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
}
// [SEGURIDAD] Solo estas cuentas de organizador pueden publicar banners en la
// portada. Por defecto, la cuenta de Vive Ticket (id 3). Se puede sobrescribir
// con PUBLICIDAD_ADMIN_IDS="3,7" en Vercel.
export function idsAdminPublicidad(valorEnv) {
  const ids = String(valorEnv ?? '')
    .split(',')
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length ? ids : [3];
}

export function esAdminPublicidad(userId, valorEnv) {
  const id = Number(userId);
  return Number.isInteger(id) && idsAdminPublicidad(valorEnv).includes(id);
}

// [SEGURIDAD] Solo la cuenta de Vive Ticket puede publicar talleres nuevos.
// El correo autorizado se guarda como hash SHA-256 para no dejarlo en texto
// plano en el repositorio público. Se puede sobrescribir con
// TALLERES_ADMIN_EMAILS="correo1,correo2" en Vercel.
const HASHES_ADMIN_TALLERES = ['7c47f1473b359b59306df19c1af00b428e48c8b7ac5f35d281b93af245a185c2'];

export function hashCorreo(correo) {
  return crypto.createHash('sha256').update(String(correo ?? '').trim().toLowerCase()).digest('hex');
}

export function esAdminTalleres(correo, valorEnv) {
  const limpio = String(correo ?? '').trim().toLowerCase();
  if (!limpio) return false;
  const desdeEnv = String(valorEnv ?? '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
    .map(hashCorreo);
  const permitidos = desdeEnv.length ? desdeEnv : HASHES_ADMIN_TALLERES;
  return permitidos.includes(hashCorreo(limpio));
}

// [SEGURIDAD] El enlace del validador es un UUID o, en eventos antiguos, un ID
// numérico. Cualquier otro formato se rechaza antes de consultar la base.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function formatoTokenValidador(token) {
  const t = String(token ?? '').trim();
  if (UUID_RE.test(t)) return 'uuid';
  if (/^[1-9][0-9]{0,9}$/.test(t)) return 'id';
  return null;
}
