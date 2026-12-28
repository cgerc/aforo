// Imágenes optimizadas para eventos y publicidad.
//
// Las imágenes se guardan en la BD como data URI (base64). Mandarlas dentro del
// JSON de /api/eventos hacía que la portada descargara más de 2 MB antes de poder
// mostrar nada. Ahora el JSON lleva una URL corta (/api/img/...) y esta ruta
// entrega la imagen redimensionada en WebP, cacheada en el CDN de Vercel.
// No cambia la BD: se sigue guardando el mismo data URI.
import crypto from 'node:crypto';
import sharp from 'sharp';

export const ANCHOS_IMAGEN = [400, 800, 1200];
const ANCHO_POR_DEFECTO = 800;

// Tipo de imagen pedido en la URL → tabla y columna. Solo estas combinaciones.
export const FUENTES_IMAGEN = {
  evento: { tabla: 'eventos', columna: 'imagen' },
  profesional: { tabla: 'eventos', columna: 'profesional_imagen' },
  publicidad: { tabla: 'publicidad', columna: 'imagen' }
};

export function versionImagen(valor) {
  return crypto.createHash('sha1').update(String(valor)).digest('hex').slice(0, 12);
}

// URL pública para una imagen guardada. Las URLs http(s) externas se dejan igual.
export function urlImagen(tipo, id, valor) {
  if (!valor) return null;
  if (!/^data:/i.test(valor)) return valor;
  return `/api/img/${tipo}/${Number(id)}?v=${versionImagen(valor)}`;
}

// [RENDIMIENTO] Columnas de un evento SIN las fotos (base64 de cientos de KB).
// Pedir '*' traía las fotos en cada compra, webhook, entrada y escaneo QR.
export const COLUMNAS_EVENTO_SIN_IMAGENES =
  'id, titulo, descripcion, fecha, categoria, categorias, comuna, direccion, lat, lng, ' +
  'tickets_vendidos, tickets_max, profesional_nombre, validador_token, usuario_id, created_at';

// SQL que resume una columna de foto sin transferirla: la versión (hash en la BD)
// si es data URI, o la URL si es externa.
export function resumenImagenSql(col) {
  return `CASE WHEN ${col} ~* '^data:' THEN substr(md5(${col}), 1, 12) END AS ${col}_v, ` +
    `CASE WHEN ${col} IS NOT NULL AND ${col} !~* '^data:' THEN ${col} END AS ${col}_ext`;
}

// URL pública a partir de ese resumen.
export function urlImagenResumen(tipo, id, resumen) {
  if (!resumen) return null;
  if (resumen.version) return `/api/img/${tipo}/${Number(id)}?v=${resumen.version}`;
  return resumen.externa || null;
}

export function anchoValido(w) {
  const n = Number(w);
  return ANCHOS_IMAGEN.includes(n) ? n : ANCHO_POR_DEFECTO;
}

function decodificarDataUri(valor) {
  const m = /^data:([\w.+/-]+)?(;base64)?,(.*)$/is.exec(valor || '');
  if (!m) return null;
  return m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
}

// Caché en memoria de la instancia (el CDN es la caché principal).
const cache = new Map();
const MAX_CACHE = 60;

export async function imagenOptimizada(valor, ancho) {
  const clave = `${versionImagen(valor)}:${ancho}`;
  if (cache.has(clave)) return cache.get(clave);

  const original = decodificarDataUri(valor);
  if (!original) return null;

  const buffer = await sharp(original, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize({ width: ancho, withoutEnlargement: true })
    .webp({ quality: 72 })
    .toBuffer();

  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(clave, buffer);
  return buffer;
}

// [RENDIMIENTO] Banner principal escrito directo en el HTML de la portada: se ve
// apenas llega la página, sin esperar a /api/publicidad ni al JavaScript.
// pub = { id, titulo, version, externa } (versión calculada en la BD).
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function htmlBannerInicial(pub) {
  const vacio = { preload: '', slide: '' };
  if (!pub || !Number.isInteger(Number(pub.id))) return vacio;
  const alt = escHtml(pub.titulo || 'Publicidad');
  let src, srcset = '', sizes = '';
  if (pub.version) {
    const base = `/api/img/publicidad/${Number(pub.id)}?v=${encodeURIComponent(pub.version)}`;
    srcset = ANCHOS_IMAGEN.map((w) => `${escHtml(`${base}&w=${w}`)} ${w}w`).join(', ');
    src = escHtml(`${base}&w=1200`);
    sizes = '100vw';
  } else if (/^https:\/\//i.test(pub.externa || '')) {
    src = escHtml(pub.externa);
  } else {
    return vacio;
  }
  const preload = srcset
    ? `<link rel="preload" as="image" imagesrcset="${srcset}" imagesizes="${sizes}" fetchpriority="high">`
    : `<link rel="preload" as="image" href="${src}" fetchpriority="high">`;
  const img = `<img src="${src}"${srcset ? ` srcset="${srcset}" sizes="${sizes}"` : ''} alt="${alt}" fetchpriority="high" loading="eager" decoding="async">`;
  const slide = `<div class="slide pub is-on ssr" data-pub-id="${Number(pub.id)}" role="group" aria-roledescription="diapositiva" aria-label="${alt}"><div class="slide-bg">${img}</div></div>`;
  return { preload, slide };
}
