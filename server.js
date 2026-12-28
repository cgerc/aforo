import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import { MercadoPagoConfig, Preference, Payment } from 'mercadopago';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import { Resend } from 'resend';
import cron from 'node-cron';
import { verificarConexion, pool, createOrder, getOrderById, getOrderByPreference, markOrderPaid, deductSeats, createTickets, getTicketsByOrder, getTicketByToken, getTicketByUuid, countPendingTickets, countTicketsByOrder, markTicketUsedAtomic, finalizePaidOrder } from './db.js';

// Importar middleware de autenticación
import { requireAuth, usuarioEsDuenoDeEvento, leerTokenSesion } from './middleware/auth.js';
import { rateLimitCompartido as rateLimit } from './middleware/rateLimit.js';
import { crearTokenOrden, calcularExpTicket, crearFirmaWebhookValida } from './utils/seguridad.js';
import { validarImagen, validarEnlace } from './utils/validacion.js';
import { FUENTES_IMAGEN, urlImagen, anchoValido, imagenOptimizada, COLUMNAS_EVENTO_SIN_IMAGENES, resumenImagenSql, urlImagenResumen, htmlBannerInicial } from './utils/imagenes.js';

// Importar rutas de autenticación
import authRoutes from './routes/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Blindaje anti-crash: en Node >= 15 un unhandledRejection/uncaughtException mata
// el proceso y deja la web en blanco sin aviso. Aquí se registra y se sigue sirviendo.
process.on('unhandledRejection', (reason) => {
  console.error('[CRASH-GUARD] unhandledRejection (el servidor sigue activo):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[CRASH-GUARD] uncaughtException (el servidor sigue activo):', err);
});

const app = express();
const port = Number(process.env.PORT) || 3000;

// [SEGURIDAD] Secretos obligatorios: NO hay fallbacks hardcodeados.
// Sin secretos suficientemente largos el servidor no arranca: con uno débil
// se pueden forjar sesiones, tokens de orden y QRs.
const MIN_SECRET_LENGTH = 32;
const JWT_SECRET = process.env.JWT_SECRET || '';
const qrSecret = process.env.QR_SECRET || '';

function secretoSuficiente(valor) {
  return typeof valor === 'string' && valor.length >= MIN_SECRET_LENGTH;
}

if (!secretoSuficiente(JWT_SECRET)) {
  console.error(`[SEGURIDAD] JWT_SECRET ausente o demasiado corto (mínimo ${MIN_SECRET_LENGTH} caracteres). El servidor no puede arrancar sin secretos seguros.`);
  process.exit(1);
}
if (!secretoSuficiente(qrSecret)) {
  console.error(`[SEGURIDAD] QR_SECRET ausente o demasiado corto (mínimo ${MIN_SECRET_LENGTH} caracteres). No se pueden emitir QRs seguros.`);
  process.exit(1);
}
if (qrSecret === JWT_SECRET) {
  console.error('[SEGURIDAD] QR_SECRET debe ser distinto de JWT_SECRET. Usa secretos independientes.');
  process.exit(1);
}

// Helpers puros de seguridad (token de orden, expiración de tickets, firma de webhook).
const { orderConfirmToken, orderConfirmTokenOk } = crearTokenOrden(qrSecret);

function tokenDeOrdenValido(order, token) {
  if (!token || !order) return false;
  if (order.qr_token && String(order.qr_token) === String(token)) return true;
  try {
    const decoded = jwt.verify(String(token), qrSecret, { algorithms: ['HS256'] });
    return !!decoded && String(decoded.order_id) === String(order.id);
  } catch (e) {
    return false;
  }
}
async function accesoOrdenPermitido(req, order, accessFromBodyOrQuery) {
  const bodyOrQuery = accessFromBodyOrQuery || req.query?.at || req.body?.at || req.query?.t || req.body?.t || '';
  if (bodyOrQuery && orderConfirmTokenOk(order.id, bodyOrQuery)) return true;

  // Headers: x-order-access (solo acepta el token temporal firmado)
  // y x-order-confirm (t temporal firrado explícito).
  const headerAt = req.get('x-order-access') || '';
  const headerT = req.get('x-order-confirm') || '';
  if (headerAt && orderConfirmTokenOk(order.id, headerAt)) return true;
  if (headerT && orderConfirmTokenOk(order.id, headerT)) return true;

  const authHeader = req.headers?.authorization || '';
  let bearerToken = '';
  if (authHeader.startsWith('Bearer ')) bearerToken = authHeader.split(' ')[1];

  const cookieToken = (() => {
    const raw = req.headers?.cookie || '';
    for (const parte of raw.split(';')) {
      const idx = parte.indexOf('=');
      if (idx === -1) continue;
      if (parte.slice(0, idx).trim() === 'org_session') {
        try { return decodeURIComponent(parte.slice(idx + 1).trim()); } catch (_) { return ''; }
      }
    }
    return '';
  })();

  for (const token of [bearerToken, cookieToken]) {
    if (!token) continue;
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      if (decoded?.id && await usuarioEsDuenoDeEvento(decoded.id, order.taller_id)) return true;
    } catch (_) {}
  }

  const tokenParam = req.query?.token || req.body?.token;
  return tokenDeOrdenValido(order, tokenParam);
}

// 1. Configuración de Supabase
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = supabaseUrl && supabaseServiceRoleKey
  ? createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    })
  : null;

if (!supabase) {
  console.warn('Supabase no está configurado. Define SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en tu .env');
}

// 2. Inicialización del SDK v2 de Mercado Pago
const mpAccessToken = process.env.MERCADOPAGO_ACCESS_TOKEN;
let mpClient = null;

if (mpAccessToken) {
  mpClient = new MercadoPagoConfig({ accessToken: mpAccessToken });
} else {
  console.warn('Mercado Pago no está configurado. Define MERCADOPAGO_ACCESS_TOKEN en tu .env');
}
// [SEGURIDAD] Secreto del webhook de MP. Obligatorio: sin él el webhook rechaza
// las notificaciones (fail-closed). Con él se valida X-Signature + anti-replay.
const mpWebhookSecret = process.env.MERCADOPAGO_WEBHOOK_SECRET || '';
if (mpWebhookSecret) {
  console.log('>>> Webhook de MP verificará firma X-Signature.');
} else {
  console.warn('⚠️ MERCADOPAGO_WEBHOOK_SECRET no configurado: el webhook rechazará las notificaciones (fail-closed). Define el secreto en .env para que procese pagos.');
}
const firmaWebhookValida = crearFirmaWebhookValida(mpWebhookSecret);

const resend = new Resend(process.env.RESEND_API_KEY);

const sanitizeText = (value) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, 200);
};

// [SEGURIDAD] Escapa HTML para interpolación en correos/HTML. No modifica el dato almacenado.
const htmlEscape = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[ch]));

// Redacta un correo en logs: solo local-part de 2 chars + dominio.
const redactEmail = (email) => {
  const s = String(email || '').trim();
  if (!s.includes('@')) return '[oculto]';
  const [local, dominio] = s.split('@');
  return `${local.slice(0, 2)}***@${dominio}`;
};

const baseUrl = (process.env.CLIENT_URL || 'https://viveticket.cl').replace(/\/+$/, '');
const cronSecret = process.env.CRON_SECRET || '';

function cronAutorizado(req) {
  if (!cronSecret) return false;
  const provided = String(req.get('authorization') || '');
  const expected = `Bearer ${cronSecret}`;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Limpieza idempotente de datos temporales. Se ejecuta por Vercel Cron en
// producción y por node-cron en VPS/local.
async function limpiarDatosExpirados() {
  let pendientes = 0;
  let rateLimits = 0;
  try {
    const { rowCount } = await pool.query('DELETE FROM registros_pendientes WHERE expira < $1', [Date.now()]);
    pendientes = rowCount || 0;
    if (pendientes > 0) console.log(`🧹 Registros pendientes expirados eliminados: ${pendientes}`);
  } catch (e) {
    console.warn('No se pudieron limpiar registros pendientes expirados:', e.message);
  }
  try {
    const { rowCount } = await pool.query('DELETE FROM rate_limits WHERE reset_at < $1', [Date.now() - 24 * 60 * 60 * 1000]);
    rateLimits = rowCount || 0;
    if (rateLimits > 0) console.log(`🧹 Rate limits antiguos eliminados: ${rateLimits}`);
  } catch (e) {
    console.warn('No se pudieron limpiar rate limits antiguos:', e.message);
  }
  return { pendientes, rateLimits };
}

// --- Helpers compartidos (entradas / QR por ticket) ---
function normalizarFecha(f) {
  if (!f) return '';
  const s = String(f).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{2})[-\/](\d{2})[-\/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return s;
}

async function ordenLookup(id) {
  let order = null;
  if (supabase) {
    try {
      const { data } = await supabase.from('ordenes').select('*').eq('id', Number(id)).single();
      order = data;
    } catch (e) { order = null; }
  }
  if (!order) {
    try { order = await getOrderById(Number(id)); } catch (e) { order = null; }
  }
  return order;
}

// [SEGURIDAD] Devuelve solo la parte pública de un evento: NUNCA validador_token ni usuario_id.
function eventoPublico(evento) {
  if (!evento) return null;
  const { validador_token, usuario_id, tutor_id, password, ...resto } = evento;
  return resto;
}

// [RENDIMIENTO] Versión (hash) o URL externa de cada foto, calculada en la BD:
// no descarga los base64. Devuelve Map id → { col: {version, externa} } o null si falla.
// tabla y columnas vienen siempre del código, nunca del cliente.
async function resumenesImagenes(tabla, columnas) {
  try {
    const r = await pool.query(`SELECT id, ${columnas.map(resumenImagenSql).join(', ')} FROM ${tabla}`);
    const mapa = new Map();
    for (const fila of r.rows) {
      const item = {};
      for (const c of columnas) item[c] = { version: fila[`${c}_v`] || null, externa: fila[`${c}_ext`] || null };
      mapa.set(Number(fila.id), item);
    }
    return mapa;
  } catch (e) {
    console.error('No se pudieron resumir imágenes (se usa la consulta completa):', e.message || e);
    return null;
  }
}

async function eventoLookup(eventoId) {
  let evento = null;
  if (supabase) {
    try {
      const { data } = await supabase.from('eventos').select(COLUMNAS_EVENTO_SIN_IMAGENES).eq('id', Number(eventoId)).maybeSingle();
      evento = data;
    } catch (e) { evento = null; }
  }
  if (!evento) {
    try {
      const r = await pool.query(`SELECT ${COLUMNAS_EVENTO_SIN_IMAGENES} FROM eventos WHERE id = $1 LIMIT 1`, [Number(eventoId)]);
      if (r.rowCount > 0) evento = r.rows[0];
    } catch (e) { evento = null; }
  }
  return evento;
}

async function obtenerFechaEvento(tallerId) {
  if (!tallerId) return null;
  const ev = await eventoLookup(tallerId);
  return ev ? ev.fecha : null;
}

async function hasOrderTickets(orderId) {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('entradas').select('id').eq('order_id', Number(orderId)).limit(1);
      if (!error && data && data.length > 0) return data.length;
    } catch (e) { /* seguir a pool */ }
  }
  try { return await countTicketsByOrder(orderId); } catch (e) { return 0; }
}

async function leerEntradasOrden(orderId) {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('entradas').select('*').eq('order_id', Number(orderId)).order('id', { ascending: true });
      if (!error && data && data.length > 0) return data;
    } catch (e) { /* seguir a pool */ }
  }
  try { return await getTicketsByOrder(orderId); } catch (e) { return []; }
}

async function buscarEntradaPorUuid(ticketUuid) {
  if (supabase) {
    try {
      const { data } = await supabase.from('entradas').select('*').eq('ticket_uuid', ticketUuid).maybeSingle();
      if (data) return data;
    } catch (e) { /* seguir a pool */ }
  }
  try { return await getTicketByUuid(ticketUuid); } catch (e) { return null; }
}

async function buscarEntradaPorToken(token) {
  if (supabase) {
    try {
      const { data } = await supabase.from('entradas').select('*').eq('token', token).maybeSingle();
      if (data) return data;
    } catch (e) { /* seguir a pool */ }
  }
  try { return await getTicketByToken(token); } catch (e) { return null; }
}

async function marcarUsadaTicket(ticketUuid) {
  let usedAt = null;
  try { usedAt = await markTicketUsedAtomic(ticketUuid); } catch (e) { console.warn('marcarUsadaTicket (pool):', e.message); }
  if (!usedAt && supabase) {
    try {
      const { data, error } = await supabase
        .from('entradas')
        .update({ status: 'USADA', used_at: new Date().toISOString() })
        .eq('ticket_uuid', ticketUuid)
        .eq('status', 'PAGADA')
        .select('used_at');
      if (!error && data && data.length > 0) usedAt = data[0].used_at;
    } catch (e) { console.warn('marcarUsadaTicket (supabase):', e.message); }
  }
  return usedAt;
}

async function contarRestantes(orderId) {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('entradas').select('id').eq('order_id', Number(orderId)).eq('status', 'PAGADA');
      if (!error && data) return data.length;
    } catch (e) { /* seguir a pool */ }
  }
  try { return await countPendingTickets(orderId); } catch (e) { return 0; }
}

async function resolverTituloEvento(order) {
  let titulo = sanitizeText(order?.titulo_evento) || sanitizeText(order?.tituloEvento) || sanitizeText(order?.taller_nombre) || sanitizeText(order?.titulo) || '';
  if (!titulo && order?.taller_id) {
    const ev = await eventoLookup(order.taller_id);
    if (ev && ev.titulo) titulo = ev.titulo;
  }
  return titulo;
}

// [SEGURIDAD] Lista de entradas + data-URL del QR (compartida por varios endpoints)
async function entradasConQr(tickets, order) {
  const entradas = [];
  for (const t of tickets || []) {
    entradas.push({
      ticket_uuid: t.ticket_uuid,
      token: t.token,
      qr_data_url: await QRCode.toDataURL(t.token),
      status: t.status,
      used_at: t.used_at
    });
  }
  if (entradas.length === 0 && order?.qr_token) {
    entradas.push({
      ticket_uuid: null,
      token: order.qr_token,
      qr_data_url: await QRCode.toDataURL(order.qr_token),
      status: order.status,
      used_at: null
    });
  }
  return entradas;
}

// [SEGURIDAD] Verifica en Mercado Pago que exista un pago aprobado para esta orden.
// Es la única prueba válida para marcar una orden como pagada sin el webhook.
async function obtenerPagoAprobadoDeOrden(order) {
  if (!mpClient || !order) return null;
  try {
    const payment = new Payment(mpClient);
    const busqueda = await payment.search({
      options: { external_reference: String(order.id), sort: 'date_created', criteria: 'desc', limit: 5 }
    });
    const results = busqueda?.results || [];
    const aprobado = results.find(
      (p) => String(p?.status || '').toLowerCase() === 'approved' && String(p?.external_reference ?? '') === String(order.id)
    );
    return aprobado || null;
  } catch (e) {
    console.warn('No se pudo verificar el pago en Mercado Pago:', e.message);
    return null;
  }
}

// Middlewares globales
// [SEGURIDAD] A7: confiar solo en el primer proxy (Vercel). En localhost sin
// X-Forwarded-For req.ip vuelve a la IP real; en Vercel permite rate limit por IP real.
app.set('trust proxy', 1);

// [SEGURIDAD] CSP con nonce por respuesta. Los <script> inline reciben un nonce
// aleatorio inyectado al servir el HTML; así se elimina 'unsafe-inline' para
// scripts. Tailwind ya va compilado en /css/app.css (sin CDN). 'unsafe-eval' se mantiene
// por las librerías de terceros (html2pdf/jsPDF y SDK de Mercado Pago).
// script-src-attr se deja por compatibilidad con handlers existentes (defensa en
// profundidad: el vector principal se corrige escapando toda salida HTML).
app.use(helmet({ contentSecurityPolicy: false }));
app.use((req, res, next) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.cspNonce = nonce;
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://sdk.mercadopago.com`,
    "script-src-attr 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "connect-src 'self' https://sdk.mercadopago.com https://api.mercadopago.com https://nominatim.openstreetmap.org https://server.arcgisonline.com",
    "frame-src 'self' https://*.mercadopago.com",
    "form-action 'self' https://*.mercadopago.com",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "upgrade-insecure-requests"
  ].join('; '));
  // [SEGURIDAD] Solo este sitio puede pedir la cámara (validador QR); nada más.
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), usb=(), interest-cohort=()');
  next();
});

// [SEGURIDAD] Inyecta el nonce en cada <script> inline antes de entregar HTML.
function inyectarNonceHtml(html, nonce) {
  return html.replace(/<script\b(?![^>]*\bsrc\s*=)([^>]*)>/gi, (match, attrs) => {
    if (/\bnonce\s*=/i.test(attrs)) return match;
    return `<script${attrs} nonce="${nonce}">`;
  });
}

// [RENDIMIENTO] Banner principal de la portada (el más reciente activo), en memoria 60 s.
let bannerCache = { hasta: 0, html: { preload: '', slide: '' } };
async function bannerPortada() {
  if (Date.now() < bannerCache.hasta) return bannerCache.html;
  const consulta = pool.query(
    `SELECT id, titulo, ${resumenImagenSql('imagen')} FROM publicidad WHERE activo = true ORDER BY created_at DESC LIMIT 1`
  ).then((r) => {
    const f = r.rows[0];
    const html = f ? htmlBannerInicial({ id: f.id, titulo: f.titulo, version: f.imagen_v, externa: f.imagen_ext }) : { preload: '', slide: '' };
    bannerCache = { hasta: Date.now() + 60_000, html };
    return html;
  }).catch((e) => {
    console.error('Banner de portada no disponible:', e.message || e);
    return null;
  });
  const limite = new Promise((resolve) => setTimeout(() => resolve(null), 600));
  try {
    return (await Promise.race([consulta, limite])) || bannerCache.html;
  } catch (e) {
    console.error('Banner de portada no disponible:', e.message || e);
    return bannerCache.html;
  }
}

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let rel = req.path || '/';
  if (rel === '/' || rel === '') rel = '/index.html';
  if (!rel.toLowerCase().endsWith('.html')) return next();
  const base = path.join(__dirname, 'views');
  const file = path.normalize(path.join(base, rel));
  if (!file.startsWith(base)) return next();
  fs.readFile(file, 'utf8', async (err, html) => {
    if (err) return next();
    if (rel === '/index.html') {
      const banner = await bannerPortada().catch(() => ({ preload: '', slide: '' }));
      html = html.replace('<!--BANNER_PRELOAD-->', banner.preload).replace('<!--BANNER_SLIDE-->', banner.slide);
    }
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.type('html').send(inyectarNonceHtml(html, res.locals.cspNonce));
  });
});

// [SEGURIDAD] CORS restrictivo: solo CLIENT_URL y localhost de desarrollo.
let origenBase = baseUrl;
try { origenBase = new URL(baseUrl).origin; } catch (_) {}
const origenesPermitidos = [
  origenBase,
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || origenesPermitidos.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  credentials: true
}));
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// [SEGURIDAD] CSRF: las peticiones de escritura con cookies deben venir del
// origen permitido. Los webhooks de MP se validan por firma y quedan excluidos.
const METODOS_SEGUROS = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use('/api', (req, res, next) => {
  if (METODOS_SEGUROS.has(req.method)) return next();
  if (req.path.startsWith('/webhook')) return next();

  const origin = req.get('origin');
  const referer = req.get('referer');
  const origenValido = (valor) => {
    try {
      const origen = new URL(valor).origin;
      if (origenesPermitidos.includes(origen)) return true;
      // Mismo host real (incluye previews de Vercel y localhost).
      const propio = `${req.protocol}://${req.get('host')}`;
      return origen === propio;
    } catch (_) {
      return false;
    }
  };

  if (origin) {
    return origenValido(origin)
      ? next()
      : res.status(403).json({ error: 'Origen no permitido.' });
  }
  if (referer) {
    return origenValido(referer)
      ? next()
      : res.status(403).json({ error: 'Origen no permitido.' });
  }
  // Sin Origin/Referer: solo se permite si no hay cookies (clientes API).
  if (req.headers.cookie) {
    return res.status(403).json({ error: 'Origen requerido para peticiones con sesión.' });
  }
  return next();
});

app.use(express.json({ limit: '6mb' }));
app.use(express.urlencoded({ limit: '6mb', extended: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    const versionado = Boolean(res.req?.query?.v);
    if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
      // Con ?v=<hash> (npm run build) el archivo nunca cambia: caché de 1 año.
      res.setHeader('Cache-Control', versionado ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate');
    } else if (/\.(webp|png|jpe?g|svg|ico|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  }
}));

// Servir favicon explícitamente para evitar 500 / 404
app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'favicon.ico'), (err) => {
    if (err) res.status(204).end();
  });
});

// IMÁGENES OPTIMIZADAS (WebP redimensionado desde el data URI guardado en la BD)
// /api/img/:tipo/:id?w=400|800|1200&v=<hash>. Solo lectura y solo columnas de imagen.
app.get('/api/img/:tipo/:id',
  rateLimit({ windowMs: 60 * 1000, max: 300, keyFn: (req) => `img:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const fuente = FUENTES_IMAGEN[req.params.tipo];
    const id = Number(req.params.id);
    if (!fuente || !Number.isInteger(id) || id <= 0) return res.status(404).end();
    if (!supabase) return res.status(503).end();

    let consulta = supabase.from(fuente.tabla).select(fuente.columna).eq('id', id);
    if (fuente.tabla === 'publicidad') consulta = consulta.eq('activo', true);
    const { data, error } = await consulta.maybeSingle();
    const valor = !error && data ? data[fuente.columna] : null;
    if (!valor) return res.status(404).end();

    // URL externa guardada: redirigir a ella.
    if (!/^data:/i.test(valor)) {
      const destino = validarImagen(valor);
      return destino.ok && destino.value ? res.redirect(302, destino.value) : res.status(404).end();
    }

    const buffer = await imagenOptimizada(valor, anchoValido(req.query.w));
    if (!buffer) return res.status(404).end();

    // La URL lleva ?v=<hash del contenido>: si la imagen cambia, cambia la URL.
    res.setHeader('Cache-Control', req.query.v
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=300, s-maxage=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    return res.type('image/webp').send(buffer);
  } catch (err) {
    console.error('Error sirviendo imagen optimizada:', err.message || err);
    return res.status(500).end();
  }
});

// RUTAS API
app.use('/api/auth', authRoutes);

// [SEGURIDAD] Health check sin filtrar estado interno (está públicamente expuesto).
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ ok: true, uptime: Math.round(process.uptime()), time: new Date().toISOString() });
  } catch (_) {
    return res.status(503).json({ ok: false, error: 'Base de datos no disponible.' });
  }
});

// [SEGURIDAD] Vercel Cron: limpieza diaria autenticada por CRON_SECRET.
app.get('/api/internal/cleanup', async (req, res) => {
  if (!cronSecret) {
    return res.status(503).json({ ok: false, error: 'CRON_SECRET no configurado.' });
  }
  if (!cronAutorizado(req)) {
    return res.status(401).json({ ok: false, error: 'No autorizado.' });
  }
  try {
    const resultado = await limpiarDatosExpirados();
    return res.json({ ok: true, ...resultado });
  } catch (error) {
    console.error('Error en limpieza programada:', error);
    return res.status(500).json({ ok: false, error: 'Error interno.' });
  }
});

// INSCRIPCIÓN A TALLER - Enviar correo a contacto@viveticket.cl
app.post('/api/inscribir',
  rateLimit({ windowMs: 60 * 60 * 1000, max: 5, keyFn: (req) => `inscribir:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const nombre = sanitizeText(req.body.nombre);
    const celular = sanitizeText(req.body.celular);
    const correo = sanitizeText(req.body.correo).toLowerCase();
    const eventoId = req.body.eventoId || null;
    const eventoNombre = sanitizeText(req.body.eventoNombre);

    if (!nombre || !celular || !correo) {
      return res.status(400).json({ error: 'Nombre, celular y correo son requeridos.' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(correo)) {
      return res.status(400).json({ error: 'El correo electrónico no es válido.' });
    }

    let tituloEvento = eventoNombre || 'Taller no especificado';
    if (eventoId && !eventoNombre && supabase) {
      try {
        const { data: ev } = await supabase.from('eventos').select('titulo').eq('id', Number(eventoId)).single();
        if (ev) tituloEvento = ev.titulo;
      } catch (_) {}
    }

    await resend.emails.send({
      from: 'Vive Ticket <contacto@viveticket.cl>',
      to: 'contacto@viveticket.cl',
      subject: `Nueva inscripción: ${tituloEvento}`,
      html: `
        <div style="font-family: Arial, sans-serif; padding: 20px; background: #f9fafb; border-radius: 12px;">
          <h2 style="color: #10b981;">Nueva inscripción a un taller</h2>
          <table style="width: 100%; border-collapse: collapse; margin-top: 16px;">
            <tr>
              <td style="padding: 8px; font-weight: bold; color: #374151;">Taller:</td>
              <td style="padding: 8px; color: #111827;">${htmlEscape(tituloEvento)}</td>
            </tr>
            <tr style="background: #f3f4f6;">
              <td style="padding: 8px; font-weight: bold; color: #374151;">Nombre:</td>
              <td style="padding: 8px; color: #111827;">${htmlEscape(nombre)}</td>
            </tr>
            <tr>
              <td style="padding: 8px; font-weight: bold; color: #374151;">Celular:</td>
              <td style="padding: 8px; color: #111827;">${htmlEscape(celular)}</td>
            </tr>
            <tr style="background: #f3f4f6;">
              <td style="padding: 8px; font-weight: bold; color: #374151;">Correo:</td>
              <td style="padding: 8px; color: #111827;">${htmlEscape(correo)}</td>
            </tr>
          </table>
          <p style="margin-top: 20px; font-size: 12px; color: #9ca3af;">Mensaje enviado desde Vive Ticket — ${new Date().toLocaleString('es-CL')}</p>
        </div>
      `
    });

    return res.json({ message: 'Inscripción enviada correctamente.' });
  } catch (error) {
    console.error('Error en /api/inscribir:', error);
    return res.status(500).json({ error: 'No se pudo procesar la inscripción.' });
  }
});

// OBTENER TODOS LOS EVENTOS
// [SEGURIDAD] Proyección explícita: NUNCA se exponen validador_token ni usuario_id.
app.get('/api/eventos',
  rateLimit({ windowMs: 60 * 1000, max: 120, keyFn: (req) => `eventos:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado. Revisa SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en tu .env' });
    }

    const columnasPublicas = 'id, titulo, descripcion, fecha, categoria, comuna, direccion, lat, lng, categorias, tickets_vendidos, tickets_max, profesional_nombre, created_at';

    // [RENDIMIENTO] Las fotos (base64) no se descargan: solo su versión, en paralelo.
    const [consulta, resumenes] = await Promise.all([
      supabase.from('eventos').select(columnasPublicas).order('created_at', { ascending: false }),
      resumenesImagenes('eventos', ['imagen', 'profesional_imagen'])
    ]);
    let { data, error } = consulta;
    if (!error && !resumenes) {
      ({ data, error } = await supabase
        .from('eventos')
        .select(columnasPublicas + ', imagen, profesional_imagen')
        .order('created_at', { ascending: false }));
    }
    const fotoEvento = (evento, col, tipo) => resumenes
      ? urlImagenResumen(tipo, evento.id, resumenes.get(Number(evento.id))?.[col])
      : urlImagen(tipo, evento.id, evento[col]);

    if (error) {
      console.error('Error al consultar eventos en Supabase:', error.message || error);
      return res.status(500).json({ error: 'No se pudieron cargar los eventos.' });
    }

    const eventos = (data || []).map((evento) => ({
      id: evento.id,
      categorias: Array.isArray(evento.categorias) ? evento.categorias : [],
      fecha: evento.fecha || null,
      imagen: fotoEvento(evento, 'imagen', 'evento'),
      titulo: evento.titulo || 'Sin título',
      descripcion: evento.descripcion || '',
      categoria: evento.categoria || 'General',
      comuna: evento.comuna || '',
      direccion: evento.direccion || '',
      lat: evento.lat ?? null,
      lng: evento.lng ?? null,
      tickets_vendidos: evento.tickets_vendidos ?? 0,
      tickets_max: evento.tickets_max ?? 0,
      profesional_nombre: evento.profesional_nombre || '',
      profesional_imagen: fotoEvento(evento, 'profesional_imagen', 'profesional')
    }));

    // [RENDIMIENTO] Respuesta pública e igual para todos: el CDN la reutiliza 15 s.
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=15, stale-while-revalidate=60');
    return res.json(eventos);
  } catch (error) {
    console.error('Error interno al leer eventos:', error.message || error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// OBTENER EVENTOS DEL USUARIO AUTENTICADO
app.get('/api/eventos/mios', requireAuth, async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado.' });
    }

    const { data, error } = await supabase
      .from('eventos')
      .select('*')
      .eq('usuario_id', req.user.id)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error al consultar eventos del usuario:', error.message || error);
      return res.status(500).json({ error: 'No se pudieron cargar tus eventos.' });
    }

    const eventos = (data || []).map((evento) => ({
      ...evento,
      categorias: Array.isArray(evento.categorias) ? evento.categorias : [],
      fecha: evento.fecha || null,
      imagen: evento.imagen || null,
      titulo: evento.titulo || 'Sin título',
      descripcion: evento.descripcion || '',
      categoria: evento.categoria || 'General',
      comuna: evento.comuna || '',
      direccion: evento.direccion || '',
      lat: evento.lat ?? null,
      lng: evento.lng ?? null,
      profesional_nombre: evento.profesional_nombre || '',
      profesional_imagen: evento.profesional_imagen || null,
      validador_token: evento.validador_token || null
    }));

    return res.json(eventos);
  } catch (error) {
    console.error('Error interno al leer eventos del usuario:', error.message || error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// CREAR UN NUEVO EVENTO
app.post('/api/eventos', requireAuth, async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado.' });
    }

    const {
      titulo,
      descripcion,
      fecha,
      categoria,
      comuna,
      direccion,
      lat,
      lng,
      categorias,
      ticketsMax,
      imagen,
      profesionalNombre,
      profesionalImagen
    } = req.body;

    const imagenValida = validarImagen(imagen);
    const profImagenValida = validarImagen(profesionalImagen);
    if (!imagenValida.ok || !profImagenValida.ok) {
      return res.status(400).json({ error: 'La imagen o la foto del profesional no es una URL válida.' });
    }

    const newEvent = {
      usuario_id: req.user.id,
      titulo: sanitizeText(titulo),
      descripcion: sanitizeText(descripcion),
      fecha: fecha || null,
      categoria: sanitizeText(categoria),
      comuna: sanitizeText(comuna),
      direccion: sanitizeText(direccion),
      lat: Number(lat) || null,
      lng: Number(lng) || null,
      categorias: Array.isArray(categorias) ? categorias : [],
      tickets_max: Number(ticketsMax) || 40,
      imagen: imagenValida.value ?? null,
      profesional_nombre: sanitizeText(profesionalNombre) || null,
      profesional_imagen: profImagenValida.value ?? null,
      validador_token: crypto.randomUUID()
    };

    const { data, error } = await supabase
      .from('eventos')
      .insert([newEvent])
      .select();

    if (error) {
      console.error('Error al crear evento en Supabase:', error.message || error);
      return res.status(500).json({ error: 'No se pudo crear el evento.' });
    }

    return res.status(201).json({ message: 'Evento creado exitosamente', evento: data[0] });
  } catch (error) {
    console.error('Error interno al crear evento:', error.message || error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// EDITAR UN EVENTO EXISTENTE
app.put('/api/eventos/:id', requireAuth, async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado.' });
    }

    const { id } = req.params;

    // Verificar que el evento pertenece al usuario autenticado
    const { data: existing, error: checkErr } = await supabase
      .from('eventos')
      .select('id, usuario_id')
      .eq('id', Number(id))
      .single();

    if (checkErr || !existing) {
      return res.status(404).json({ error: 'Evento no encontrado.' });
    }

    if (existing.usuario_id !== req.user.id) {
      return res.status(403).json({ error: 'No tienes permiso para editar este evento.' });
    }

    const {
      titulo,
      descripcion,
      fecha,
      categoria,
      comuna,
      direccion,
      lat,
      lng,
      categorias,
      ticketsMax,
      imagen,
      profesionalNombre,
      profesionalImagen
    } = req.body;

    const imagenValida = validarImagen(imagen);
    const profImagenValida = validarImagen(profesionalImagen);
    if (!imagenValida.ok || !profImagenValida.ok) {
      return res.status(400).json({ error: 'La imagen o la foto del profesional no es una URL válida.' });
    }

    const updateData = {
      titulo: sanitizeText(titulo),
      descripcion: sanitizeText(descripcion),
      fecha: fecha || null,
      categoria: sanitizeText(categoria),
      comuna: sanitizeText(comuna),
      direccion: sanitizeText(direccion),
      lat: Number(lat) || null,
      lng: Number(lng) || null,
      categorias: Array.isArray(categorias) ? categorias : [],
      tickets_max: Number(ticketsMax) || 40,
      profesional_nombre: sanitizeText(profesionalNombre) ?? null,
      profesional_imagen: profImagenValida.value ?? null
    };

    if (imagenValida.value) {
      updateData.imagen = imagenValida.value;
    }

    const { data, error } = await supabase
      .from('eventos')
      .update(updateData)
      .eq('id', id)
      .select();

    if (error) {
      console.error('Error al actualizar evento en Supabase:', error.message || error);
      return res.status(500).json({ error: 'No se pudo actualizar el evento.' });
    }

    if (!data || data.length === 0) {
      return res.status(404).json({ error: 'El evento no existe o no fue encontrado.' });
    }

    return res.json({ message: 'Evento actualizado exitosamente', evento: data[0] });
  } catch (error) {
    console.error('Error interno al editar evento:', error.message || error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ELIMINAR UN EVENTO EXISTENTE
app.delete('/api/eventos/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'ID de evento requerido.' });

    // [SEGURIDAD] Verificar dueño SIEMPRE (independiente de Supabase/pool):
    // el chequeo no puede vivir dentro de un if(supabase) o un fallo de esa
    // conexión dejaría el endpoint abierto a borrado de eventos ajenos.
    const eventoIdNum = Number(id);
    if (!Number.isInteger(eventoIdNum) || eventoIdNum <= 0) {
      return res.status(400).json({ error: 'ID de evento inválido.' });
    }

    let existing = null;
    if (supabase) {
      const { data, error: checkErr } = await supabase
        .from('eventos')
        .select('id, usuario_id')
        .eq('id', eventoIdNum)
        .single();
      if (checkErr && !data) {
        return res.status(404).json({ error: 'Evento no encontrado.' });
      }
      existing = data;
    }
    if (!existing && pool) {
      try {
        const r = await pool.query('SELECT id, usuario_id FROM eventos WHERE id = $1 LIMIT 1', [eventoIdNum]);
        if (r.rowCount > 0) existing = r.rows[0];
      } catch (e) {
        console.warn('Error consultando evento en pool:', e.message);
      }
    }

    if (!existing) {
      return res.status(404).json({ error: 'Evento no encontrado.' });
    }

    // [SEGURIDAD] Denegar si no hay dueño verificable o no coincide (null/undefined
    // nunca puede confirmar propiedad de otro usuario autenticado).
    if (existing.usuario_id === undefined || existing.usuario_id === null ||
        String(existing.usuario_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'No tienes permiso para eliminar este evento.' });
    }

    // [SEGURIDAD] Nunca borrar compras pagadas ni entradas ya usadas (registro
    // contable y de acceso). Si el evento tiene ventas, no se elimina.
    let tieneVentas = false;
    if (supabase) {
      const { count, error: errVentas } = await supabase
        .from('ordenes')
        .select('id', { count: 'exact', head: true })
        .eq('taller_id', eventoIdNum)
        .in('status', ['PAGADA', 'USADA']);
      if (errVentas) return res.status(500).json({ error: 'No se pudo verificar las ventas del evento.' });
      tieneVentas = (count || 0) > 0;
    } else if (pool) {
      const r = await pool.query(`SELECT 1 FROM ordenes WHERE taller_id = $1 AND status IN ('PAGADA','USADA') LIMIT 1`, [eventoIdNum]);
      tieneVentas = r.rowCount > 0;
    }
    if (tieneVentas) {
      return res.status(409).json({ error: 'Este evento tiene entradas vendidas y no se puede eliminar. Escríbenos si necesitas cancelarlo.' });
    }

    // 1. Eliminar en Supabase (solo quedan órdenes sin pagar)
    if (supabase) {
      await supabase.from('ordenes').delete().eq('taller_id', eventoIdNum).not('status', 'in', '(PAGADA,USADA)');

      const { error } = await supabase
        .from('eventos')
        .delete()
        .eq('id', eventoIdNum);

      if (error) {
        console.error('Error eliminando evento en Supabase:', error.message);
        return res.status(500).json({ error: 'No se pudo eliminar el evento.' });
      }
    }

    // 2. Eliminar en BD local pool si aplica
    if (pool) {
      try {
        await pool.query(`DELETE FROM ordenes WHERE taller_id = $1 AND status NOT IN ('PAGADA','USADA')`, [eventoIdNum]);
        await pool.query('DELETE FROM eventos WHERE id = $1', [eventoIdNum]);
      } catch (err) {
        console.warn('Advertencia borrando evento local:', err.message);
      }
    }

    return res.json({ ok: true, message: 'Evento eliminado exitosamente' });
  } catch (error) {
    console.error('Error interno al eliminar evento:', error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ==================== PUBLICIDAD (carrusel de la portada) ====================
// GET publico: solo activas, la MAS RECIENTE primero (created_at desc)
// Si llega un Bearer token valido (organizador), filtra por su usuario_id (para "Mis publicidades")
app.get('/api/publicidad',
  rateLimit({ windowMs: 60 * 1000, max: 120, keyFn: (req) => `publicidad:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado.' });
    }

    let usuarioId = null;
    const tokenSesion = leerTokenSesion(req);
    if (tokenSesion) {
      try {
        const decoded = jwt.verify(tokenSesion, JWT_SECRET, { algorithms: ['HS256'] });
        usuarioId = decoded?.id ?? null;
      } catch (_) { usuarioId = null; }
    }

    let query = supabase
      .from('publicidad')
      .select('id, titulo, enlace, created_at')
      .eq('activo', true)
      .order('created_at', { ascending: false });

    if (usuarioId) {
      query = query.eq('usuario_id', Number(usuarioId));
    }

    // [RENDIMIENTO] Sin descargar el base64 del banner: solo su versión.
    const [consulta, resumenes] = await Promise.all([query, resumenesImagenes('publicidad', ['imagen'])]);
    let { data, error } = consulta;
    if (!error && !resumenes) {
      let completa = supabase.from('publicidad').select('*').eq('activo', true).order('created_at', { ascending: false });
      if (usuarioId) completa = completa.eq('usuario_id', Number(usuarioId));
      ({ data, error } = await completa);
    }

    if (error) {
      console.error('Error leyendo publicidad desde Supabase:', error.message || error);
      return res.status(500).json({ error: 'No se pudieron cargar las publicidades.' });
    }

    const lista = (data || []).map((pub) => ({
      id: pub.id,
      titulo: pub.titulo || '',
      imagen: (resumenes ? urlImagenResumen('publicidad', pub.id, resumenes.get(Number(pub.id))?.imagen) : urlImagen('publicidad', pub.id, pub.imagen)) || '',
      enlace: pub.enlace || null,
      created_at: pub.created_at || null
    }));
    res.json(lista);
  } catch (err) {
    console.error('Error interno al listar publicidades:', err.message || err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// POST: crear publicidad (solo organizador autenticado)
app.post('/api/publicidad', requireAuth, async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado.' });
    }
    const { titulo, imagen, enlace } = req.body || {};
    if (!imagen) {
      return res.status(400).json({ error: 'La imagen es obligatoria.' });
    }
    const imagenValida = validarImagen(imagen);
    const enlaceValido = validarEnlace(enlace);
    if (!imagenValida.ok || !imagenValida.value) {
      return res.status(400).json({ error: 'La imagen no es una URL válida.' });
    }
    if (!enlaceValido.ok) {
      return res.status(400).json({ error: 'El enlace no es una URL válida.' });
    }

    const nuevo = {
      usuario_id: req.user.id,
      titulo: titulo ? sanitizeText(titulo) : 'Publicidad',
      imagen: imagenValida.value,
      enlace: enlaceValido.value
    };

    const { data, error } = await supabase
      .from('publicidad')
      .insert([nuevo])
      .select();

    if (error) {
      console.error('Error creando publicidad en Supabase:', error.message || error);
      return res.status(500).json({ error: 'No se pudo publicar la publicidad.' });
    }

    res.status(201).json({ message: 'Publicidad publicada correctamente', publicidad: data[0] });
  } catch (err) {
    console.error('Error interno al crear publicidad:', err.message || err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// DELETE: desactivar publicidad (solo dueno)
app.delete('/api/publicidad/:id', requireAuth, async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ error: 'Supabase no está configurado.' });
    }
    const { id } = req.params;
    const numId = Number(id);
    if (!numId) {
      return res.status(400).json({ error: 'ID de publicidad requerido.' });
    }

    const { data: existente, error: chkErr } = await supabase
      .from('publicidad')
      .select('id, usuario_id, activo')
      .eq('id', numId)
      .single();

    if (chkErr || !existente) {
      return res.status(404).json({ error: 'Publicidad no encontrada.' });
    }
    if (existente.usuario_id !== req.user.id) {
      return res.status(403).json({ error: 'No tienes permiso para desactivar esta publicidad.' });
    }

    const { error: updErr } = await supabase
      .from('publicidad')
      .update({ activo: false })
      .eq('id', numId);

    if (updErr) {
      console.error('Error desactivando publicidad:', updErr.message || updErr);
      return res.status(500).json({ error: 'No se pudo desactivar la publicidad.' });
    }

    res.json({ ok: true, message: 'Publicidad desactivada.' });
  } catch (err) {
    console.error('Error interno al desactivar publicidad:', err.message || err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// MERCADO PAGO - CREAR PREFERENCIA
app.post('/api/create-preference',
  rateLimit({ windowMs: 15 * 60 * 1000, max: 20, keyFn: (req) => `preference:${req.ip || 'x'}` }),
  async (req, res) => {
  if (!mpClient) {
    return res.status(503).json({ error: 'Mercado Pago no está configurado. Define MERCADOPAGO_ACCESS_TOKEN en .env' });
  }

  const { titulo, precioUnitario, cantidad, comprador } = req.body || {};
  // [SEGURIDAD] El user_id NUNCA se toma del cliente: se deriva de la sesión.
  let usuarioSesionId = null;
  const tokenSesion = leerTokenSesion(req);
  if (tokenSesion) {
    try {
      const decoded = jwt.verify(tokenSesion, JWT_SECRET, { algorithms: ['HS256'] });
      usuarioSesionId = decoded?.id ?? null;
    } catch (_) { usuarioSesionId = null; }
  }
  const taller_id = Number(req.body?.taller_id || req.body?.evento_id || req.body?.tallerId || req.body?.id || NaN);
  const tallerIdValido = Number.isInteger(taller_id) && taller_id > 0;

  if (!tallerIdValido) {
    return res.status(400).json({ error: 'Falta el taller/evento vinculado a la compra (taller_id). No se puede generar una orden sin taller.' });
  }
  if (!Number.isFinite(Number(cantidad)) || Number(cantidad) <= 0 || Number(cantidad) > 8) {
    return res.status(400).json({ error: 'Cantidad inválida (máximo 8 entradas por compra).' });
  }

  // [SEGURIDAD] Precio/cantidad/título SIEMPRE desde la base de datos, nunca del cliente.
  const evento = await eventoLookup(taller_id);
  if (!evento) {
    return res.status(404).json({ error: 'El taller/evento vinculado no existe. Verifica el evento seleccionado.' });
  }

  const preciosValidos = Array.isArray(evento.categorias)
    ? evento.categorias.map((c) => Number(c && c.precio)).filter((p) => Number.isFinite(p) && p > 0)
    : [];
  const precioEnviado = Number(precioUnitario);
  if (preciosValidos.length === 0) {
    return res.status(400).json({ error: 'El taller no tiene precios configurados.' });
  }
  if (!preciosValidos.includes(precioEnviado)) {
    return res.status(400).json({ error: 'El precio enviado no corresponde al taller seleccionado.' });
  }

  const vendidos = Number(evento.tickets_vendidos) || 0;
  const max = Number(evento.tickets_max) || 0;
  const restantes = max > 0 ? Math.max(0, max - vendidos) : Infinity;
  const cantidadFinal = Number(cantidad);
  if (max > 0 && restantes <= 0) {
    return res.status(409).json({ error: 'No quedan cupos disponibles para este taller.' });
  }
  if (cantidadFinal > restantes) {
    return res.status(409).json({ error: `Solo quedan ${restantes} cupo(s) disponibles.` });
  }

  const nombreComprador = sanitizeText(comprador?.nombre);
  const emailComprador = (sanitizeText(comprador?.email) || '').toLowerCase();
  const whatsappComprador = sanitizeText(comprador?.whatsapp);

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!nombreComprador || !emailComprador) {
    return res.status(400).json({ error: 'Faltan datos del comprador.' });
  }
  if (!emailRegex.test(emailComprador)) {
    return res.status(400).json({ error: 'El correo del comprador no es válido.' });
  }

  try {
    let order = null;
    try {
      order = await createOrder({ 
        user_id: usuarioSesionId,
        taller_id: taller_id, 
        cantidad: cantidadFinal, 
        preference_id: null,
        email_comprador: emailComprador,
        nombre_comprador: nombreComprador
      });
    } catch (dbErr) {
      console.warn('Fallo al crear orden con helper local, usando Supabase:', dbErr.message);
    }

    if (!order && supabase) {
      const { data: ordenSupabase, error: errSupabase } = await supabase
        .from('ordenes')
        .insert([{
          user_id: usuarioSesionId,
          taller_id: taller_id,
          cantidad: cantidadFinal,
          status: 'PENDIENTE',
          email_comprador: emailComprador || null,
          nombre_comprador: nombreComprador || null
        }])
        .select()
        .single();

      if (errSupabase) throw errSupabase;
      order = ordenSupabase;
    }

    if (!order) {
      throw new Error('No se pudo inicializar la orden en la base de datos.');
    }

    // [SEGURIDAD] `at` y `t` son tokens temporales firmados (12h). Ya no se
    // emite el HMAC permanente; se sigue aceptando solo por retrocompatibilidad.
    const confirmToken = orderConfirmToken(order.id);
    const accessToken = confirmToken;

    // [SEGURIDAD] Nunca construir URLs de retorno desde el header Host del
    // cliente (host header injection). Solo se usa la URL de confianza configurada.
    const clientUrl = baseUrl;
    const webhookUrl = process.env.WEBHOOK_URL || null;

    const preference = new Preference(mpClient);
    const preferencePayload = {
      body: {
        items: [
          {
            title: sanitizeText(evento.titulo) || sanitizeText(titulo) || 'Entrada',
            quantity: cantidadFinal,
            unit_price: precioEnviado,
            currency_id: 'CLP',
          }
        ],
        payer: {
          name: nombreComprador,
          email: emailComprador,
          phone: { number: whatsappComprador || '' }
        },
        external_reference: String(order.id),
        back_urls: {
          success: `${clientUrl}/confirmacion.html?order_id=${order.id}&t=${confirmToken}`,
          failure: `${clientUrl}/checkout.html`,
          pending: `${clientUrl}/checkout.html`
        },
        auto_return: 'approved',
        metadata: {
          email_comprador: emailComprador || '',
          nombre_comprador: nombreComprador || '',
          taller_id: taller_id || ''
        }
      }
    };

    if (webhookUrl) {
      preferencePayload.body.notification_url = webhookUrl;
    }

    const preferenceResult = await preference.create(preferencePayload);

    try {
      if (pool) {
        await pool.query(
          `UPDATE ordenes SET preference_id = $1, taller_id = COALESCE(taller_id, $2) WHERE id = $3`, 
          [preferenceResult.id, taller_id ? Number(taller_id) : null, order.id]
        );
      }
    } catch (e) {
      console.warn('No se pudo actualizar DB local pool:', e.message);
    }

    if (supabase) {
      const { error: errUpdate } = await supabase
        .from('ordenes')
        .update({ 
          preference_id: preferenceResult.id,
          taller_id: taller_id || order.taller_id,
          email_comprador: emailComprador || order.email_comprador || '',
          nombre_comprador: nombreComprador || order.nombre_comprador || ''
        })
        .eq('id', order.id)
        .select('id, taller_id, status');

      if (errUpdate) {
        console.error('Error actualizando preferencia/taller en Supabase:', errUpdate.message);
      }
    }

    return res.status(200).json({ preference_id: preferenceResult.id, init_point: preferenceResult.init_point, order_id: order.id, access_token: accessToken, at: accessToken });
  } catch (error) {
    console.error('Error creando preferencia de Mercado Pago o guardando orden:', error);
    return res.status(500).json({ error: 'Error al crear la preferencia de pago' });
  }
});

// Crea la orden PAGADA y genera un QR (registro en `entradas`) por cada entrada de la compra.
// Es idempotente: si la orden ya tiene entradas, no las duplica.
// Atlógico: flip + cupos + entradas en UNA transacción (evita sobreventa y doble emisión).
async function processOrderPayment(orderId, tallerId, cantidad) {
  const tallerIdFinal = tallerId ? Number(tallerId) : null;

  const fechaTaller = await obtenerFechaEvento(tallerIdFinal);
  const expSeg = calcularExpTicket(fechaTaller);
  const tokens = [];
  const cant = Number(cantidad) || 1;
  for (let i = 0; i < cant; i++) {
    const ticketUuid = crypto.randomUUID();
    tokens.push({
      ticket_uuid: ticketUuid,
      jwt: jwt.sign(
        { ticket_id: ticketUuid, order_id: Number(orderId), taller_id: tallerIdFinal, fecha: fechaTaller, exp: expSeg },
        qrSecret
      )
    });
  }

  // 1. Vía pool: todo dentro de una misma transacción (recomendado).
  if (pool) {
    const resultado = await finalizePaidOrder({ order_id: orderId, taller_id: tallerIdFinal, cantidad: cant, tokens });
    if (resultado.error) {
      console.error(`⚠️ Error finalizando orden #${orderId} (pool):`, resultado.error);
    }
    if (!resultado.winner && resultado.alreadyPaid) {
      return { cuposOk: true, token: resultado.tickets?.[0]?.token || null, tickets: resultado.tickets || [] };
    }
    if (!resultado.winner) {
      return { cuposOk: false, error: resultado.error || 'Race perdido', token: null, tickets: [] };
    }
    if (!resultado.cuposOk) {
      console.error(`🚨 SOBREVENTA DETECTADA: orden #${orderId} (taller ${tallerIdFinal}) sin cupo. ${resultado.reason || ''}`);
      return { cuposOk: false, reason: resultado.reason || 'SIN_CUPOS', available: resultado.available, token: null, tickets: [] };
    }
    return { cuposOk: true, token: resultado.tickets?.[0]?.token || null, tickets: resultado.tickets || [] };
  }

  // 2. Fallback sin pool: Supabase (flip condicional + check de cupo antes de emitir).
  let flipped = false;
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('ordenes')
        .update({ status: 'PAGADA' })
        .eq('id', Number(orderId))
        .eq('status', 'PENDIENTE')
        .select('id');
      if (data && data.length > 0) flipped = true;
      if (error) console.warn('Error flipeando estado en Supabase:', error.message);
    } catch (err) {
      console.warn('Error marcando PAGADA en Supabase:', err.message);
    }
  }

  if (flipped) {
    let hayCupo = true;
    if (tallerIdFinal) {
      const ev = await eventoLookup(tallerIdFinal);
      const vendidos = Number(ev?.tickets_vendidos) || 0;
      const max = Number(ev?.tickets_max) || 0;
      if (max > 0 && max - vendidos < cant) hayCupo = false;
    }
    if (!hayCupo) {
      console.error(`🚨 SOBREVENTA DETECTADA (Supabase): orden #${orderId} sin cupo.`);
      return { cuposOk: false, reason: 'SIN_CUPOS', token: null, tickets: [] };
    }
    try {
      const filas = tokens.map(t => ({
        ticket_uuid: t.ticket_uuid,
        order_id: Number(orderId),
        taller_id: tallerIdFinal,
        token: t.jwt,
        status: 'PAGADA'
      }));
      const { error } = await supabase.from('entradas').insert(filas).select('id');
      if (error) console.warn('No se pudieron crear entradas (Supabase):', error.message);
    } catch (err) {
      console.warn('Error creando entradas en Supabase:', err.message);
    }
  }

  const tickets = await leerEntradasOrden(orderId);
  return { cuposOk: tickets && tickets.length > 0, token: tickets && tickets.length > 0 ? tickets[0].token : null, tickets: tickets || [] };
}

// [SEGURIDAD/UX] Resuelve el correo del comprador con varios orígenes, en orden:
// 1) orden (email_comprador / email), 2) fuente del pago (payer/metadata de MP o
// merchant_order), 3) el usuario registrado asociado a la orden (Supabase -> pool).
async function resolverEmailComprador(order, fuente = null) {
  const candidatos = [
    order?.email_comprador,
    order?.email,
    fuente?.payer?.email,
    fuente?.metadata?.email_comprador,
    fuente?.buyer?.email,
    fuente?.collector?.email
  ];
  for (const c of candidatos) {
    const v = typeof c === 'string' ? c.trim() : '';
    if (v && /\S+@\S+\.\S+/.test(v)) return v;
  }
  if (order?.user_id) {
    try {
      if (supabase) {
        const { data } = await supabase.from('usuarios').select('email').eq('id', Number(order.user_id)).maybeSingle();
        const v = typeof data?.email === 'string' ? data.email.trim() : '';
        if (v && /\S+@\S+\.\S+/.test(v)) return v;
      }
    } catch (e) { /* seguir a pool */ }
    try {
      const r = await pool.query('SELECT email FROM usuarios WHERE id = $1 LIMIT 1', [Number(order.user_id)]);
      const v = typeof r?.rows?.[0]?.email === 'string' ? r.rows[0].email.trim() : '';
      if (v && /\S+@\S+\.\S+/.test(v)) return v;
    } catch (e) { /* sin pool */ }
  }
  return '';
}

async function enviarQRAlComprador({ orderId = null, tickets = [], token = null, email, nombreComprador, tituloEvento }) {
  const destino = typeof email === 'string' && /\S+@\S+\.\S+/.test(email.trim()) ? email.trim() : null;
  if (!destino) {
    console.error('❌ No se pudo enviar QR por correo: falta email del comprador (order_id=' + orderId + ').');
    return;
  }
  if (!process.env.RESEND_API_KEY) {
    console.error('❌ No se envió el correo: falta RESEND_API_KEY (order_id=' + orderId + ', to=' + redactEmail(destino) + ').');
    return;
  }
  if (!Array.isArray(tickets) || tickets.length === 0) {
    if (!token) {
      console.warn('⚠️ No hay QR/entradas para enviar (order_id=' + orderId + ').');
      return;
    }
    tickets = [{ token, ticket_uuid: null }];
  }

  // Los QR se generan SOLO en memoria: en serverless (Vercel) el disco es de
  // solo lectura, así que nada de fs.mkdirSync / QRCode.toFile aquí.
  const adjuntos = [];
  const qrInline = [];
  try {
    for (let i = 0; i < tickets.length; i++) {
      const t = tickets[i];
      if (!t || !t.token) continue;
      const png = await QRCode.toBuffer(t.token, { type: 'png', width: 512, margin: 2 });
      const b64 = png.toString('base64');
      const num = i + 1;

      adjuntos.push({
        filename: `entrada-${num}.png`,
        content: b64,
        contentType: 'image/png',
        content_id: `entrada-${num}`
      });

      // <img src="cid:entrada-${num}" alt="Entrada ${num}" style="width:170px;height:170px;border:2px solid #e5e7eb;border-radius:12px;background:#fff;"/>
      qrInline.push(`
        <div style="display:inline-block;margin:10px;text-align:center;">
          <p style="font-weight:bold;color:#374151;margin-bottom:6px;">Entrada ${num}</p>
          <br/>
          <a href="${baseUrl}/ticket.html?ticket=${encodeURIComponent(t.token)}" style="font-size:12px;color:#059669;text-decoration:underline;">Ver / descargar esta entrada</a>
        </div>
      `);
    }
  } catch (err) {
    console.warn('No se pudieron generar los QR adjuntos:', err.message);
  }

  if (adjuntos.length === 0) {
    console.error('❌ No se generó ningún QR para enviar (order_id=' + orderId + ').');
    return;
  }

  // Registro de auditoría (qr_archivo ya no se genera en disco: queda NULL)
  try {
    if (pool) {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS envios_qr (
          id BIGSERIAL PRIMARY KEY,
          order_id BIGINT,
          qr_token TEXT,
          qr_archivo TEXT,
          email_to TEXT,
          titulo_evento TEXT,
          created_at TIMESTAMPTZ DEFAULT now()
        )`
      );
      await pool.query(`ALTER TABLE envios_qr ENABLE ROW LEVEL SECURITY;`);
      await pool.query(
        `INSERT INTO envios_qr (order_id, qr_token, qr_archivo, email_to, titulo_evento) VALUES ($1, $2, NULL, $3, $4)`,
        [orderId ? Number(orderId) : null, tickets[0].token, destino, tituloEvento || null]
      );
      console.log('🗄️ Referencia del envío registrada en envios_qr (order_id=' + orderId + ', email=' + redactEmail(destino) + ')');
    }
  } catch (err) {
    console.warn('No se pudo registrar referencia del envío en BD:', err.message);
  }

  const plural = tickets.length === 1 ? 'tu entrada' : `tus ${tickets.length} entradas`;
  const html = `
    <div style="font-family: Arial, sans-serif; padding: 20px; background: #f9fafb; border-radius: 12px;">
      <h2 style="color: #10b981;">¡Pago confirmado!</h2>
      <p style="color: #374151;">Hola ${htmlEscape(nombreComprador) || ''}, aquí ${plural === 'tu entrada' ? 'está tu entrada' : 'están tus entradas'} con código QR.</p>
      <p style="margin-top: 16px;">Cada QR va <strong>adjunto</strong> a este correo y también lo puedes abrir aquí debajo. Muéstralo en la entrada del taller para canjear tu cupo (cada QR se consume de forma individual).</p>
      <div style="margin-top: 16px; text-align: center;">${qrInline.join('')}</div>
      <p style="margin-top: 20px; font-size: 12px; color: #9ca3af;">Vive Ticket — ${new Date().toLocaleString('es-CL')}</p>
    </div>
  `;

  const remitente = process.env.RESEND_FROM || 'Vive Ticket <contacto@viveticket.cl>';

  const intentarEnvio = () => resend.emails.send({
    from: remitente,
    to: destino,
    subject: `🎟️ Tu entrada - ${htmlEscape(tituloEvento) || 'Taller Vive Ticket'}`,
    html,
    attachments: adjuntos
  });

  // [RESEND] Loguear claramente cualquier error devuelto por la API
  // (incluyendo dominio no verificado o API key inválida).
  const logErrorResend = (err, ctx) => {
    const detalle = err?.name || err?.statusCode || '';
    console.error('❌ Error Resend ' + (ctx || '') + ' (order_id=' + orderId + '):', (detalle ? detalle + ' - ' : '') + (err?.message || JSON.stringify(err)));
  };

  try {
    const enviado = await intentarEnvio();
    if (enviado?.error) {
      logErrorResend(enviado.error, 'al enviar QR');
      return;
    }
    console.log(`📨 QR(s) enviado(s) a ${redactEmail(destino)} (order_id=` + orderId + ')');
  } catch (e) {
    console.error('Error enviando correo con QR al comprador:', e.message);
    // Un reintento inmediato antes de rendirse
    try {
      const reenviado = await intentarEnvio();
      if (reenviado?.error) {
        logErrorResend(reenviado.error, 'en reintento');
        return;
      }
      console.log(`📨 QR(s) enviado(s) en reintento a ${redactEmail(destino)} (order_id=` + orderId + ')');
    } catch (e2) {
      console.error('❌ Reintento de envío de QR fallido:', e2.message);
    }
  }
}

// Endpoint de respaldo para confirmar el pago desde confirmacion.html
// [SEGURIDAD] Confirma el pago/entradas de una orden SOLO si el cliente demuestra
// el token de acceso de la orden (at) o es el organizador dueño del taller.
// La existencia de un pago aprobado NO es prueba de acceso (evita IDOR por order_id
// secuencial). Además lleva rate limit para impedir barridos de órdenes.
app.post('/api/orders/confirm-payment',
  rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyFn: (req) => `confirm:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const { order_id, email, nombre_comprador } = req.body || {};
    if (!order_id) return res.status(400).json({ error: 'Falta order_id' });

    const orderId = Number(order_id);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ error: 'order_id inválido' });
    }

    let order = null;
    if (supabase) {
      const { data } = await supabase.from('ordenes').select('*').eq('id', orderId).single();
      order = data;
    }

    if (!order && pool) {
      order = await getOrderById(orderId);
    }

    if (!order) return res.status(404).json({ error: 'Orden no encontrada' });

    // [SEGURIDAD] Prueba de acceso ya verificada: at HMAC, token de orden o
    // sesión del organizador dueño. Sin esto, no se revelan datos ni se procesa nada.
    const accesoOrden = await accesoOrdenPermitido(req, order, req.body?.at);

    if (order.status === 'PENDIENTE') {
      if (!accesoOrden) {
        return res.status(403).json({ error: 'Acceso no autorizado a esta orden.' });
      }
      // [SEGURIDAD] Solo con prueba real de pago en Mercado Pago se marca pagada.
      const pagoAprobado = await obtenerPagoAprobadoDeOrden(order);
      if (!pagoAprobado) {
        return res.status(403).json({ error: 'No se encontró un pago aprobado para esta orden. Si ya pagaste, espera unos segundos y vuelve a cargar.' });
      }
    }

    if (order.status === 'PAGADA') {
      if (!accesoOrden) {
        return res.status(403).json({ error: 'Acceso no autorizado a información de esta orden.' });
      }
      const tickets = await leerEntradasOrden(order.id);
      const entradas = await entradasConQr(tickets, order);
      return res.json({
        ok: true,
        message: 'La orden ya estaba registrada como PAGADA',
        qr_token: (entradas && entradas[0]) ? entradas[0].token : (order.qr_token || null),
        at: orderConfirmToken(order.id),
        entradas
      });
    }

    if (order.status === 'USADA') {
      return res.status(409).json({ error: 'La orden ya fue utilizada.' });
    }

    // [SEGURIDAD] Solo se procesa el pago desde aquí si la orden está PENDIENTE,
    // con acceso verificado y pago aprobado confirmado en Mercado Pago.
    if (order.status !== 'PENDIENTE' || !accesoOrden) {
      return res.status(403).json({ error: 'Acceso no autorizado a esta orden.' });
    }

    // Solo se llega aquí con un pago aprobado verificado en Mercado Pago.
    const resultado = await processOrderPayment(order.id, order.taller_id, order.cantidad);
    if (!resultado.cuposOk) {
      console.error(`🚨 confirm-payment: orden #${order.id} con pago aprobado pero SIN CUPO.`);
      return res.status(409).json({ error: 'El evento ya no tiene cupos disponibles para esta orden. Contáctanos para resolver tu pago.' });
    }
    const emailEnvio = await resolverEmailComprador(order, { payer: { email: email } }) || '';
    if (emailEnvio) {
      await enviarQRAlComprador({
        orderId: order.id,
        tickets: resultado.tickets,
        token: resultado.token,
        email: emailEnvio,
        nombreComprador: sanitizeText(order?.nombre_comprador) || sanitizeText(nombre_comprador) || sanitizeText(order?.nombre) || '',
        tituloEvento: await resolverTituloEvento(order)
      });
    }
    const entradas = await entradasConQr(resultado.tickets, order);
    return res.json({ ok: true, qr_token: resultado.token, at: orderConfirmToken(order.id), entradas });
  } catch (err) {
    console.error('Error confirmando pago desde frontend:', err);
    return res.status(500).json({ error: 'Error interno procesando la confirmación' });
  }
});

// Webhook de Mercado Pago
// [SEGURIDAD] A4: rate limit por IP + validación de firma/frescura/preference/monto.
app.post('/api/webhook/mercadopago',
  rateLimit({ windowMs: 60 * 1000, max: 120, keyFn: (req) => `webhook:${req.ip || 'x'}` }),
  express.raw({ type: '*/*' }), async (req, res) => {
  try {
    if (!mpClient) {
      return res.status(503).json({ ok: false, error: 'Mercado Pago no está configurado.' });
    }
    if (!mpWebhookSecret) {
      // [SEGURIDAD] A4: fail-closed. Sin MERCADOPAGO_WEBHOOK_SECRET no se aceptan notificaciones.
      console.warn('Webhook rechazado: falta MERCADOPAGO_WEBHOOK_SECRET para validar la firma.');
      return res.status(503).json({ ok: false, error: 'Webhook no configurado: falta MERCADOPAGO_WEBHOOK_SECRET.' });
    }

    // [SEGURIDAD] Validar firma X-Signature (obligatoria, con anti-replay en ts).
    if (!firmaWebhookValida(req)) {
      return res.status(401).json({ ok: false, error: 'Firma de webhook inválida.' });
    }

    let body;
    try { body = JSON.parse(req.body.toString()); } catch (e) { body = req.body; }

    // [MP] Detectar el tipo de evento. Procesamos notificaciones de pago y de
    // merchant_order (Checkout Pro suele notificar SOLO merchant_order, por eso
    // ya no se ignora: se consulta la orden en MP para verificar el Pago).
    const tipoQuery = String(req.query?.topic || req.query?.type || '').toLowerCase();
    const tipoBody = String(body?.topic || body?.type || '').toLowerCase();
    const accion = String(body?.action || '').toLowerCase();
    const esPayment = tipoQuery.includes('payment') || tipoBody.includes('payment') || accion.startsWith('payment');
    const esMerchantOrder = tipoQuery.includes('merchant_order') || tipoBody.includes('merchant_order') || accion.includes('merchant_order');

    if (!esPayment && !esMerchantOrder) {
      console.warn('Webhook ignorado (evento no de pago):', tipoQuery || tipoBody || accion);
      return res.status(200).json({ ok: true, message: 'Evento ignorado' });
    }

    const eventId = body?.data?.id || body?.id || req.query?.id || req.query?.['data.id'] || null;

    if (!eventId) {
      return res.status(400).json({ ok: false, error: 'No se encontró id en la notificación' });
    }

    let status = '';
    let externalRef = null;
    let prefId = null;
    let metaEmail = '';
    let metaNombre = '';
    let metaTitulo = '';
    let metaMonto = 0;

    if (esMerchantOrder) {
      // Consultar la orden de MP para extraer el id interno (external_reference)
      // y saber si ya hay un Pago aprobado.
      let mo;
      try {
        const resp = await fetch(`https://api.mercadopago.com/merchant_orders/${eventId}`, {
          headers: { Authorization: `Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}` }
        });
        if (resp.status === 404) {
          console.warn('Merchant order no encontrada; se acusa recibo para evitar reintentos:', eventId);
          return res.status(200).json({ ok: true, message: 'Merchant order no encontrada' });
        }
        if (!resp.ok) {
          const detalle = (await resp.text()).slice(0, 200);
          console.warn('Error consultando merchant_order en MP (se acusa recibo):', resp.status, detalle);
          return res.status(200).json({ ok: true, message: 'Merchant order consultada sin éxito' });
        }
        mo = await resp.json();
      } catch (err) {
        console.warn('Error de red consultando merchant_order (se acusa recibo):', err.message);
        return res.status(200).json({ ok: true, message: 'Merchant order consultada' });
      }

      const pagosAprobados = (mo?.payments || []).filter(
        (p) => String(p?.status || '').toLowerCase() === 'approved'
      );
      status = pagosAprobados.length > 0 ? 'approved' : (String(mo?.status || '')).toLowerCase();
      externalRef = mo?.external_reference || null;
      prefId = mo?.preference_id || null;
      if (pagosAprobados.length > 0 && pagosAprobados[0]?.external_reference) {
        externalRef = pagosAprobados[0].external_reference || externalRef;
      }
      metaMonto = pagosAprobados.reduce((sum, p) => sum + (Number(p?.transaction_amount) || 0), 0);
      if (!metaMonto && Number(mo?.total_amount)) metaMonto = Number(mo.total_amount);
      metaEmail = sanitizeText((mo?.payer?.email) || (mo?.buyer?.email) || '');
      metaNombre = sanitizeText((mo?.payer?.first_name) || (mo?.buyer)?.first_name || '');
    } else {
      let payment;
      try {
        const paymentInstance = new Payment(mpClient);
        payment = await paymentInstance.get({ id: eventId });
      } catch (err) {
        const msgPay = String(err?.message || err || '');
        if (err?.status === 404 || /payment not found/i.test(msgPay)) {
          console.warn('Pago no encontrado; se acusa recibo para evitar reintentos:', eventId);
          return res.status(200).json({ ok: true, message: 'Pago no encontrado' });
        }
        throw err;
      }
      status = (payment?.status || payment?.collection?.status || '').toString().toLowerCase();
      externalRef = (payment?.external_reference) || (payment?.order?.external_reference) || (payment?.collection?.external_reference) || externalRef;
      prefId = (payment?.preference_id) || (payment?.collection?.preference_id) || null;
      metaMonto = Number(payment?.transaction_amount) || Number(payment?.collection?.transaction_amount) || Number(payment?.order?.total_amount) || 0;
      metaEmail = sanitizeText((payment?.metadata?.email_comprador) || (payment?.payer?.email) || '');
      metaNombre = sanitizeText((payment?.metadata?.nombre_comprador) || (payment?.payer?.first_name) || '');
      metaTitulo = sanitizeText((payment?.metadata?.titulo_evento) || '');
    }

    let order = null;
    if (externalRef && /^\d+$/.test(String(externalRef))) {
      if (supabase) {
        const { data } = await supabase.from('ordenes').select('*').eq('id', Number(externalRef)).single();
        order = data;
      }
      if (!order && pool) {
        order = await getOrderById(Number(externalRef));
      }
    }

    if (!order && prefId) {
      if (supabase) {
        const { data } = await supabase.from('ordenes').select('*').eq('preference_id', prefId).single();
        order = data;
      }
      if (!order && pool) {
        order = await getOrderByPreference(prefId);
      }
    }

    if (!order) {
      return res.status(200).json({ ok: true, message: 'Orden no encontrada aún' });
    }

    // [SEGURIDAD] A4: el merchant_order/payment debe corresponder a la preferencia
    // esperada por la orden y al monto esperado (cantidad * precio del evento).
    if (order.preference_id && prefId && String(prefId) !== String(order.preference_id)) {
      console.error('Webhook MP con preference_id ajeno a la orden:', { orderId: order.id, esperado: order.preference_id, recibido: prefId });
      return res.status(400).json({ ok: false, error: 'preference_id no corresponde a la orden' });
    }

    if (metaMonto > 0) {
      const evPrecios = await eventoLookup(order.taller_id);
      const preciosValidos = Array.isArray(evPrecios?.categorias)
        ? evPrecios.categorias.map((c) => Number(c && c.precio)).filter((p) => Number.isFinite(p) && p > 0)
        : [];
      const cantidadOrd = Number(order.cantidad) || 1;
      const montoEsperado = preciosValidos.map((p) => cantidadOrd * p);
      // Pago aprobado pero por un monto que no coincide con ninguna tarifa válida.
      if (montoEsperado.length > 0 && !montoEsperado.includes(metaMonto)) {
        console.error('Webhook MP con monto inesperado:', { orderId: order.id, recibido: metaMonto, esperado: montoEsperado });
        return res.status(400).json({ ok: false, error: 'Monto del pago no coincide con la orden' });
      }
    }

    if (status === 'approved') {
      if (order.status === 'PAGADA') {
        return res.status(200).json({ ok: true, message: 'Orden ya registrada como PAGADA' });
      }

      const resultado = await processOrderPayment(order.id, order.taller_id, order.cantidad);
      if (!resultado.cuposOk) {
        console.error(`🚨 Webhook: orden #${order.id} con pago aprobado pero SIN CUPO. Revisión/reembolso requerido.`, resultado.reason || '');
        return res.status(409).json({ ok: false, error: `No hay cupos disponibles para esta orden #${order.id}. Contacta al organizador.` });
      }
      const emailCompradorPago = await resolverEmailComprador(order, { payer: { email: metaEmail }, metadata: { email_comprador: metaEmail } });
      const nombreCompradorPago = sanitizeText(order?.nombre_comprador) || metaNombre;
      const tituloEventoWebhook = metaTitulo || await resolverTituloEvento(order);
      await enviarQRAlComprador({
        orderId: order.id,
        tickets: resultado.tickets,
        token: resultado.token,
        email: emailCompradorPago || '',
        nombreComprador: nombreCompradorPago,
        tituloEvento: tituloEventoWebhook
      });
      return res.status(200).json({ ok: true });
    }

    return res.status(200).json({ ok: true, status });
  } catch (err) {
    console.error('Error en webhook mercadopago:', err);
    return res.status(500).json({ ok: false, error: err.message || err });
  }
});

// Obtener QR/token de la orden (multi-entrada; conserva compat con qr_data_url único)
app.get('/api/orders/:id/qr',
  rateLimit({ windowMs: 60 * 1000, max: 60, keyFn: (req) => `qr:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const { id } = req.params;
    const orderId = Number(id);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'ID inválido' });
    const order = await ordenLookup(orderId);

    if (!order) return res.status(404).json({ error: 'Orden no encontrada' });
    if (order.status !== 'PAGADA') return res.status(403).json({ error: 'Orden no está pagada' });

    // [SEGURIDAD] A1: acceso solo con token HMAC de la orden, JWT de organizador dueño, o QR válido.
    const autorizado = await accesoOrdenPermitido(req, order, null);
    if (!autorizado) return res.status(403).json({ error: 'Acceso no autorizado a esta orden. Usa el enlace enviado por correo.' });

    const entradas = await entradasConQr(await leerEntradasOrden(orderId), order);

    if (entradas.length === 0) return res.status(404).json({ error: 'QR no disponible' });

    return res.json({
      qr_token: entradas[0].token,
      qr_data_url: entradas[0].qr_data_url,
      entradas
    });
  } catch (err) {
    console.error('Error obteniendo QR:', err);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// Listar todas las entradas (QR) de una orden pagada
app.get('/api/orders/:id/entradas',
  rateLimit({ windowMs: 60 * 1000, max: 60, keyFn: (req) => `entradas:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const { id } = req.params;
    const orderId = Number(id);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'ID inválido' });
    const order = await ordenLookup(orderId);
    if (!order) return res.status(404).json({ error: 'Orden no encontrada' });
    if (order.status !== 'PAGADA') return res.status(403).json({ error: 'Orden no está pagada' });

    // [SEGURIDAD] A1: mismo control de acceso que /qr.
    const autorizado = await accesoOrdenPermitido(req, order, null);
    if (!autorizado) return res.status(403).json({ error: 'Acceso no autorizado a esta orden.' });

    const entradas = await entradasConQr(await leerEntradasOrden(orderId), order);

    return res.json({ ok: true, order_id: orderId, cantidad: Number(order.cantidad) || 1, entradas });
  } catch (err) {
    console.error('Error listando entradas:', err);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// Página pública de una entrada individual (usada por ticket.html desde el correo)
app.get('/api/entradas/:token', async (req, res) => {
  try {
    const { token } = req.params;
    if (!token) return res.status(400).json({ error: 'Falta el token de la entrada' });

    const ticket = await buscarEntradaPorToken(token);
    // Retrocompatibilidad: si el QR es un token legacy de la orden completa
    if (!ticket) {
      const decoded = (() => { try { return jwt.verify(token, qrSecret, { algorithms: ['HS256'] }); } catch { return null; } })();
      if (decoded && decoded.order_id) {
        const order = await ordenLookup(decoded.order_id);
        if (order && (order.qr_token === token || (decoded.ticket_id == null))) {
          const evento = order.taller_id ? await eventoLookup(order.taller_id) : null;
          const qrDataUrl = await QRCode.toDataURL(token);
          return res.json({
            ok: true,
            ticket: { order_id: order.id, status: order.status, used_at: null, taller_id: order.taller_id, ticket_uuid: `order_${order.id}` },
            evento: eventoPublico(evento),
            qr_data_url: qrDataUrl
          });
        }
      }
      return res.status(404).json({ error: 'Entrada no encontrada' });
    }

    let evento = null;
    if (ticket.taller_id) {
      evento = await eventoLookup(ticket.taller_id);
    }

    const qrDataUrl = await QRCode.toDataURL(token);
    return res.json({
      ok: true,
      ticket: {
        ticket_uuid: ticket.ticket_uuid,
        token: ticket.token,
        status: ticket.status,
        used_at: ticket.used_at,
        order_id: ticket.order_id,
        taller_id: ticket.taller_id
      },
      evento: eventoPublico(evento),
      qr_data_url: qrDataUrl
    });
  } catch (err) {
    console.error('Error obteniendo entrada:', err);
    return res.status(500).json({ error: 'Error interno' });
  }
});

// Reenviar correo con el/los QR al comprador (panel del comprador)
// [SEGURIDAD] A4: limite estricto por orden para evitar abuso de reenvío.
app.post('/api/orders/:id/re-enviar-qr',
  rateLimit({ windowMs: 15 * 60 * 1000, max: 4, keyFn: (req) => `reenvio:${req.params.id}:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const { id } = req.params;
    const orderId = Number(id);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'ID inválido' });
    const { email, nombre_comprador } = req.body || {};
    const order = await ordenLookup(orderId);

    if (!order) return res.status(404).json({ error: 'Orden no encontrada' });
    if (order.status !== 'PAGADA') return res.status(403).json({ error: 'La orden no está pagada' });

    // [SEGURIDAD] A1: mismo control de acceso (HMAC/JWT/QR válido).
    const autorizado = await accesoOrdenPermitido(req, order, req.body?.at);
    if (!autorizado) return res.status(403).json({ error: 'Acceso no autorizado a esta orden.' });

    const tickets = await leerEntradasOrden(orderId);
    if (tickets.length === 0 && !order.qr_token) {
      return res.status(404).json({ error: 'No hay QR disponible para esta orden' });
    }

    const emailEnvio = await resolverEmailComprador(order, { payer: { email } }) || '';
    if (!emailEnvio) {
      return res.status(400).json({ error: 'Falta el correo del comprador para reenviar el QR.' });
    }

    await enviarQRAlComprador({
      orderId: order.id,
      tickets,
      token: tickets[0] ? tickets[0].token : order.qr_token,
      email: emailEnvio,
      nombreComprador: sanitizeText(order?.nombre_comprador) || sanitizeText(nombre_comprador) || sanitizeText(order?.nombre) || '',
      tituloEvento: await resolverTituloEvento(order)
    });
    return res.json({ ok: true, message: 'QR reenviado por correo.' });
  } catch (err) {
    console.error('Error reenviando QR:', err);
    return res.status(500).json({ error: 'Error interno reenviando el QR' });
  }
});

// OBTENER INFORMACIÓN DEL EVENTO PARA VALIDADOR.HTML
app.get('/api/validador/info/:token', async (req, res) => {
  try {
    const { token } = req.params;
    if (!token) return res.status(400).json({ error: 'Token requerido' });

    let evento = null;
    const esUUID = String(token).includes('-');

    if (supabase) {
      const query = supabase.from('eventos').select('id, titulo, fecha, comuna, validador_token');
      const { data } = esUUID 
        ? await query.eq('validador_token', token).single()
        : await query.eq('id', Number(token)).single();
      evento = data;
    }

    if (!evento && pool) {
      const sql = esUUID 
        ? 'SELECT id, titulo, fecha, comuna, validador_token FROM eventos WHERE validador_token = $1'
        : 'SELECT id, titulo, fecha, comuna, validador_token FROM eventos WHERE id = $1';
      const result = await pool.query(sql, [token]);
      if (result.rowCount > 0) evento = result.rows[0];
    }

    if (!evento) {
      return res.status(404).json({ error: 'Evento no encontrado o token inválido' });
    }

    // [SEGURIDAD] A3: por ID numérico solo se permite en eventos legacy SIN enlace protegido.
    if (!esUUID && evento.validador_token) {
      return res.status(403).json({ error: 'Este evento usa un enlace de validador protegido. Usa el enlace con token.' });
    }

    const { validador_token, ...dataPublica } = evento;
    return res.json({ ok: true, evento: dataPublica });
  } catch (error) {
    console.error('Error obteniendo info del validador:', error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// VALIDAR CÓDIGO QR ESCANEADO DESDE VALIDADOR.HTML
app.post('/api/validador/scan',
  rateLimit({ windowMs: 60 * 1000, max: 60, keyFn: (req) => `scan:${req.ip || 'x'}` }),
  async (req, res) => {
  try {
    const { qr_token, organizador_token, taller_id_actual } = req.body;
    const tokenRecibido = organizador_token || taller_id_actual;

    if (!qr_token || !tokenRecibido) {
      return res.status(400).json({ valid: false, message: 'Faltan datos para validar.' });
    }

    const qrSecretUsado = qrSecret;

    // 1. Desencriptar el token JWT del QR
    let decoded;
    try {
      decoded = jwt.verify(qr_token, qrSecretUsado, { algorithms: ['HS256'] });
    } catch (err) {
      return res.status(401).json({ valid: false, message: 'Código QR inválido o falsificado.' });
    }

    // 2. Resolver el ID del evento según si recibimos un UUID seguro o un ID numérico
    let eventoIdAutorizado = null;
    const esUUID = String(tokenRecibido).includes('-');

    if (esUUID) {
      if (supabase) {
        const { data: eventoData } = await supabase
          .from('eventos')
          .select('id, titulo, validador_token')
          .eq('validador_token', tokenRecibido)
          .single();
        if (eventoData) eventoIdAutorizado = eventoData.id;
      }
      if (!eventoIdAutorizado && pool) {
        const result = await pool.query('SELECT id, titulo, validador_token FROM eventos WHERE validador_token = $1', [tokenRecibido]);
        if (result.rowCount > 0) eventoIdAutorizado = result.rows[0].id;
      }
    } else {
      // [SEGURIDAD] A3: un ID numérico solo es válido para eventos legacy SIN enlace protegido.
      const eventoNumerico = await eventoLookup(Number(tokenRecibido));
      if (eventoNumerico) {
        if (eventoNumerico.validador_token) {
          return res.status(403).json({ valid: false, message: 'Este evento usa un enlace de validador protegido. Usa el enlace con token.' });
        }
        eventoIdAutorizado = Number(eventoNumerico.id);
      }
    }

    if (!eventoIdAutorizado) {
      return res.status(403).json({ valid: false, message: 'Enlace de validador no autorizado o caducado.' });
    }

    // 3. Verificar que el QR pertenezca al taller correspondiente
    if (String(decoded.taller_id) !== String(eventoIdAutorizado)) {
      return res.status(403).json({ valid: false, message: 'Este QR pertenece a otro taller/evento.' });
    }

    // FLUJO NUEVO POR ENTRADA: cada QR representa UNA entrada de la compra (se consume individual)
    if (decoded.ticket_id) {
      const ticket = await buscarEntradaPorUuid(decoded.ticket_id);
      if (!ticket) {
        return res.status(404).json({ valid: false, message: 'Entrada no encontrada en la base de datos.' });
      }

      // Control de fecha: la entrada debe corresponder a la fecha del taller/evento
      if (decoded.fecha) {
        const evAutorizado = await eventoLookup(eventoIdAutorizado);
        const fechaValidador = evAutorizado ? normalizarFecha(evAutorizado.fecha) : '';
        const fechaTicket = normalizarFecha(decoded.fecha);
        if (fechaValidador && fechaTicket && fechaValidador !== fechaTicket) {
          return res.status(403).json({ valid: false, message: 'Esta entrada no corresponde a la fecha de este taller/evento.' });
        }
      }

      // Estado de uso de ESTA entrada (el resto de la compra no se afecta)
      if (ticket.status === 'USADA') {
        const cuando = ticket.used_at ? ` (${new Date(ticket.used_at).toLocaleString('es-CL')})` : '';
        return res.status(409).json({ valid: false, message: '¡ALERTA! Esta entrada ya fue escaneada y utilizada.' + cuando });
      }
      if (ticket.status !== 'PAGADA') {
        return res.status(400).json({ valid: false, message: `La entrada tiene estado: ${ticket.status}. No autorizada.` });
      }

      // Marcado individual atómico: solo "gana" un escaneo; el resto permanece PAGADA
      const usedAt = await marcarUsadaTicket(ticket.ticket_uuid);
      if (!usedAt) {
        return res.status(409).json({ valid: false, message: '¡ALERTA! Esta entrada ya fue escaneada y utilizada.' });
      }

      const restantes = await contarRestantes(ticket.order_id);
      const msgRestantes = restantes > 0
        ? `Entrada válida. Quedan ${restantes} entrada(s) de esta compra.`
        : 'Entrada válida. ¡Acceso permitido!';
      return res.json({ valid: true, message: msgRestantes, order_id: ticket.order_id, ticket_id: ticket.ticket_uuid });
    }

    // FLUJO LEGACY: QR antiguo referenciaba a la orden completa (retrocompatibilidad)
    let order = null;
    if (supabase) {
      const { data } = await supabase.from('ordenes').select('*').eq('id', decoded.order_id).single();
      order = data;
    }

    if (!order && pool) {
      order = await getOrderById(decoded.order_id);
    }

    if (!order) {
      return res.status(404).json({ valid: false, message: 'Orden no encontrada en la base de datos.' });
    }

    if (order.status === 'USADA') {
      return res.status(409).json({ valid: false, message: '¡ALERTA! Esta entrada ya fue escaneada y utilizada.' });
    }

    if (order.status !== 'PAGADA') {
      return res.status(400).json({ valid: false, message: `La entrada tiene estado: ${order.status}. No autorizada.` });
    }

    // [SEGURIDAD] Marcado atómico: solo "gana" el escaneo que encuentra la orden
    // todavía PAGADA. Dos lectores simultáneos ya no pueden aceptar la misma entrada.
    let marcada = false;
    if (supabase) {
      const { data: filas, error: errUpd } = await supabase
        .from('ordenes')
        .update({ status: 'USADA' })
        .eq('id', order.id)
        .eq('status', 'PAGADA')
        .select('id');
      if (!errUpd) marcada = Array.isArray(filas) && filas.length > 0;
    }
    if (!marcada && pool) {
      try {
        const r = await pool.query(`UPDATE ordenes SET status = 'USADA' WHERE id = $1 AND status = 'PAGADA' RETURNING id`, [order.id]);
        marcada = r.rowCount > 0;
      } catch (e) {
        console.warn('No se pudo actualizar DB local pool:', e.message);
      }
    }
    if (!marcada) {
      return res.status(409).json({ valid: false, message: '¡ALERTA! Esta entrada ya fue escaneada y utilizada.' });
    }

    return res.json({ valid: true, message: 'Entrada Válida. ¡Acceso permitido!', order_id: order.id });

  } catch (error) {
    console.error('Error validando QR:', error);
    return res.status(500).json({ valid: false, message: 'Error interno del servidor.' });
  }
});

// Manejo centralizado de rutas 404
app.use((req, res) => {
  res.status(404).json({ error: 'Ruta no encontrada' });
});

verificarConexion()
  .then(() => {
    const server = app.listen(port, () => {
      console.log(`Servidor corriendo en http://localhost:${port}`);
    });

    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE') {
        console.error(`Puerto ${port} ocupado. Usa PORT=... para cambiar el puerto.`);
        process.exit(1);
      }

      console.error('Error al iniciar el servidor:', error.message || error);
      process.exit(1);
    });

    // [SEGURIDAD] En VPS/local se mantiene la limpieza diaria con node-cron.
    // En Vercel no se programa aquí: la ejecuta Vercel Cron vía
    // GET /api/internal/cleanup con CRON_SECRET.
    if (!process.env.VERCEL) {
      cron.schedule('0 4 * * *', limpiarDatosExpirados);
      setTimeout(limpiarDatosExpirados, 30 * 60 * 1000);
    }
  })
  .catch((err) => {
    console.error('No se pudo conectar a la base de datos al arrancar:', err.message || err);
    process.exit(1);
  });
