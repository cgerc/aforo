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
