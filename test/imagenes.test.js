import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { urlImagen, anchoValido, imagenOptimizada, versionImagen } from '../utils/imagenes.js';

test('urlImagen: data URI → ruta corta versionada; URL externa se mantiene', () => {
  const data = 'data:image/png;base64,AAAA';
  assert.equal(urlImagen('evento', 7, data), `/api/img/evento/7?v=${versionImagen(data)}`);
  assert.equal(urlImagen('evento', 7, 'https://x.cl/a.jpg'), 'https://x.cl/a.jpg');
  assert.equal(urlImagen('evento', 7, null), null);
});

test('anchoValido: solo 400/800/1200, por defecto 800', () => {
  assert.equal(anchoValido('400'), 400);
  assert.equal(anchoValido('99999'), 800);
  assert.equal(anchoValido(undefined), 800);
});

test('imagenOptimizada: devuelve WebP al ancho pedido sin agrandar', async () => {
  const png = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#26B488' } }).png().toBuffer();
  const data = `data:image/png;base64,${png.toString('base64')}`;
  const out = await imagenOptimizada(data, 400);
  const meta = await sharp(out).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 400);
  const chica = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#000' } }).png().toBuffer();
  const out2 = await imagenOptimizada(`data:image/png;base64,${chica.toString('base64')}`, 1200);
  assert.equal((await sharp(out2).metadata()).width, 300);
});

// [RENDIMIENTO] Las fotos viven en la BD como base64: las consultas que no las
// muestran no deben traerlas.
import { COLUMNAS_EVENTO_SIN_IMAGENES, urlImagenResumen } from '../utils/imagenes.js';

test('COLUMNAS_EVENTO_SIN_IMAGENES: trae lo que usa el servidor y nunca las fotos', () => {
  const cols = COLUMNAS_EVENTO_SIN_IMAGENES.split(',').map((c) => c.trim());
  for (const c of ['id', 'titulo', 'fecha', 'categorias', 'tickets_vendidos', 'tickets_max', 'validador_token', 'usuario_id', 'lat', 'lng', 'profesional_nombre']) {
    assert.ok(cols.includes(c), `falta ${c}`);
  }
  assert.ok(!cols.includes('imagen'));
  assert.ok(!cols.includes('profesional_imagen'));
  assert.ok(!cols.includes('*'));
});

test('urlImagenResumen: arma la URL con la versión calculada en la BD', () => {
  assert.equal(urlImagenResumen('evento', 7, { version: 'abc123def456', externa: null }), '/api/img/evento/7?v=abc123def456');
  assert.equal(urlImagenResumen('evento', 7, { version: null, externa: 'https://x.cl/a.jpg' }), 'https://x.cl/a.jpg');
  assert.equal(urlImagenResumen('evento', 7, { version: null, externa: null }), null);
  assert.equal(urlImagenResumen('evento', 7, undefined), null);
});

// [RENDIMIENTO] El banner principal va en el HTML para verse sin esperar al JavaScript.
import { htmlBannerInicial } from '../utils/imagenes.js';

test('htmlBannerInicial: precarga y diapositiva con el banner versionado', () => {
  const h = htmlBannerInicial({ id: 2, titulo: 'Publicidad "x" <b>', version: 'abc123def456', externa: null });
  assert.match(h.preload, /rel="preload" as="image"/);
  assert.match(h.preload, /\/api\/img\/publicidad\/2\?v=abc123def456&amp;w=1200 1200w/);
  assert.match(h.slide, /class="slide pub is-on ssr"/);
  assert.match(h.slide, /data-pub-id="2"/);
  assert.match(h.slide, /fetchpriority="high"/);
  assert.ok(!h.slide.includes('<b>'), 'el título se escapa');
  assert.match(h.slide, /alt="Publicidad &quot;x&quot; &lt;b&gt;"/);
});

test('htmlBannerInicial: sin banner o con datos inválidos no agrega nada', () => {
  assert.deepEqual(htmlBannerInicial(null), { preload: '', slide: '' });
  assert.deepEqual(htmlBannerInicial({ id: 2, version: null, externa: null }), { preload: '', slide: '' });
  assert.deepEqual(htmlBannerInicial({ id: 2, version: null, externa: 'javascript:alert(1)' }), { preload: '', slide: '' });
});
