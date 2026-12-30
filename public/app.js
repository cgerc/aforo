/* Vive Ticket — portada.
   Diseño tomado de la demo (missger.github.io/viveticket-demo), conectado a los
   datos reales: /api/eventos, /api/publicidad, checkout real (Mercado Pago) y
   formulario "Recibe mayor información" (/api/inscribir). Primero los talleres
   próximos y después los ya realizados. El banner principal lo escribe el
   servidor en el HTML (se ve antes de que cargue este archivo). */
(() => {
  'use strict';
  const $ = (s, c = document) => c.querySelector(s);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- utilidades ----------
  // [SEGURIDAD] Todo texto que viene de la BD se escapa antes de ir al HTML.
  // Precios ocultos temporalmente en la portada (el checkout sigue mostrando el total).
  const MOSTRAR_PRECIOS = false;
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clp = n => '$' + Math.round(Number(n) || 0).toLocaleString('es-CL');
  const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const DIAS = ['DOM', 'LUN', 'MAR', 'MIÉ', 'JUE', 'VIE', 'SÁB'];
  const MESES = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
  const NOMBRE_MES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const dos = n => String(n).padStart(2, '0');
  const hora = d => dos(d.getHours()) + ':' + dos(d.getMinutes());
  const corto = d => `${DIAS[d.getDay()]} ${dos(d.getDate())} ${MESES[d.getMonth()]}`;
  const largo = d => {
    const s = d.toLocaleDateString('es-CL', { weekday: 'long', day: 'numeric', month: 'long' });
    return s.charAt(0).toUpperCase() + s.slice(1) + ' · ' + hora(d) + ' h';
  };
  const diaISO = d => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`;
  const titulo = s => String(s || '').toLowerCase().replace(/(^|\s)(\S)/g, (m, a, b) => a + b.toUpperCase());
  const resumen = s => {
    s = String(s || '');
    if (s.length < 260) return s;
    const cut = s.slice(0, s.lastIndexOf(' ', 255));
    return cut.replace(/[\s,.:;¡!]+$/, '') + '…';
  };
  const iniciales = n => String(n || '').replace(/^(mg|dr|dra|ps|sr|sra)\.?\s+/i, '').split(/\s+/).slice(0, 2).map(w => w[0] || '').join('').toUpperCase();

  // Fecha guardada como "AAAA-MM-DDTHH:MM" (hora de Chile). Se interpreta en hora local.
  function leerFecha(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(v || ''));
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
    return isNaN(d) ? null : d;
  }

  // [RENDIMIENTO] Las fotos llegan como /api/img/...?v=hash; el servidor las entrega en WebP al ancho pedido.
  const conAncho = (url, w) => (!url || !url.startsWith('/api/img/')) ? url : url + (url.includes('?') ? '&' : '?') + 'w=' + w;
  function imgAttrs(url, sizes, ancho = 800) {
    if (!url) return '';
    if (!url.startsWith('/api/img/')) return `src="${esc(url)}"`;
    const srcset = [400, 800, 1200].map(w => `${esc(conAncho(url, w))} ${w}w`).join(', ');
    return `src="${esc(conAncho(url, ancho))}" srcset="${srcset}" sizes="${sizes}"`;
  }
  // Afiches o ilustraciones (verticales, o de fondo claro y con texto propio): se muestran
  // completos, sin recortar ni ponerles texto encima. Las fotos se mantienen a todo el ancho.
  function esAfiche(img) {
    if (!img.naturalWidth) return false;
    if (img.naturalWidth / img.naturalHeight < 1.25) return true;
    try {
      const c = document.createElement('canvas'); c.width = 16; c.height = 16;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, 16, 16);
      const d = g.getImageData(0, 0, 16, 16).data;
      let claros = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114 > 205) claros++;
      return claros / 256 > .55; // más de la mitad de la imagen casi blanca: afiche
    } catch (_) { return false; }
  }
  function marcarSiEsAfiche(img, alMarcar) {
    const revisar = () => { if (esAfiche(img)) alMarcar(); };
    if (img.complete && img.naturalWidth) revisar(); else img.addEventListener('load', revisar, { once: true });
  }
  // Color del borde del banner para rellenar el espacio que deja al mostrarse completo.
  function colorDeBorde(img, destino) {
    try {
      const c = document.createElement('canvas'); c.width = 8; c.height = 8;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, 0, 0, 8, 8);
      const d = g.getImageData(0, 0, 8, 8).data, borde = [];
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        if (x > 0 && x < 7 && y > 0 && y < 7) continue;
        const i = (y * 8 + x) * 4; borde.push([d[i], d[i + 1], d[i + 2]]);
      }
      borde.sort((p, q) => (p[0] * 299 + p[1] * 587 + p[2] * 114) - (q[0] * 299 + q[1] * 587 + q[2] * 114));
      const [r, gg, b] = borde[borde.length >> 1];
      destino.style.background = `rgb(${r},${gg},${b})`;
    } catch (_) { /* imagen de otro origen: queda el fondo */ }
  }

  // ---------- datos ----------
  let T = [];          // talleres: próximos primero, luego los realizados
  let cargaFallo = false;
  let publicidad = [];
  const porId = new Map();

  function normalizar(ev) {
    const d = leerFecha(ev.fecha);
    const precios = (Array.isArray(ev.categorias) ? ev.categorias : []).map(c => Number(c && c.precio)).filter(n => Number.isFinite(n) && n >= 0);
    const cupos = Number(ev.tickets_max) || 0, vendidos = Number(ev.tickets_vendidos) || 0;
    return {
      id: Number(ev.id), raw: ev, d,
      titulo: ev.titulo || 'Taller', categoria: ev.categoria || 'General',
      comuna: titulo(ev.comuna), direccion: ev.direccion || '',
      descripcion: ev.descripcion || '', precio: precios.length ? Math.min(...precios) : 0,
      cupos, vendidos, quedan: cupos > 0 ? Math.max(0, cupos - vendidos) : null,
      sinCupo: cupos > 0 && vendidos >= cupos,
      pasado: !!d && d < new Date(),
      img: ev.imagen || '', profesional: ev.profesional_nombre || '', profesionalImg: ev.profesional_imagen || '',
      lat: Number(ev.lat), lng: Number(ev.lng)
    };
  }

  async function leerJSON(url) {
    try {
      const r = await fetch(url, { credentials: 'same-origin' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { console.error('No se pudo cargar ' + url, e); return null; }
  }

  // ---------- header ----------
  const top = $('#top');
  const onScroll = () => top.classList.toggle('scrolled', scrollY > 10);
  addEventListener('scroll', onScroll, { passive: true }); onScroll();
  const menuBtn = $('#menuBtn');
  menuBtn.addEventListener('click', () => {
    const abierto = top.classList.toggle('menu-open');
    menuBtn.setAttribute('aria-expanded', abierto ? 'true' : 'false');
    menuBtn.setAttribute('aria-label', abierto ? 'Cerrar menú' : 'Abrir menú');
  });
  top.addEventListener('click', e => {
    if (e.target.closest('.nav a') && top.classList.contains('menu-open')) menuBtn.click();
  });

  function renderizarSesion() {
    const cont = $('#contenedor-boton-sesion');
    if (!cont || !localStorage.getItem('usuario_autenticado')) return;
    let nombre = 'Organizador';
    try { nombre = JSON.parse(localStorage.getItem('usuario_ticketera') || '{}').nombre || nombre; } catch (_) { localStorage.removeItem('usuario_ticketera'); }
    cont.innerHTML = `<a class="portal-link" href="dashboard.html">Hola, ${esc(nombre)}</a>`;
  }

  // ---------- acciones reales ----------
  function irAlCheckout(id) {
    const t = porId.get(Number(id));
    if (!t || t.sinCupo || t.pasado) return;
    // checkout.html lee el taller desde aquí, igual que antes.
    localStorage.setItem('evento_seleccionado', JSON.stringify(t.raw));
    location.href = 'checkout.html';
  }
  const textoInfo = t => t && t.sinCupo ? 'Sin cupo — Separa tu cupo para el próximo taller' : 'Próximamente — Recibe mayor información';
  const textoNoCompra = t => t.pasado ? 'Taller finalizado' : t.sinCupo ? 'Sin cupos disponibles' : '';
  const botonComprar = (t, extra = '') => textoNoCompra(t)
    ? `<button class="btn ${extra}" type="button" disabled>${textoNoCompra(t)}</button>`
    : `<button class="btn ${extra}" type="button" data-buy="${t.id}">Comprar entradas</button>`;

  // ---------- carrusel ----------
  const hero = $('.hero'), track = $('#heroTrack'), bars = $('#heroBars');
  const DUR = 6, DUR_PUB = 15;   // segundos por diapositiva (el banner se queda más)
  // Banner principal 1920x1080 (public/img/publicidad-*.webp): va una sola vez, al comienzo.
  // Reemplaza a la publicidad id 2 de la base de datos; otras publicidades activas van una vez después.
  const PUB_PRINCIPAL = { id: 'principal', titulo: 'Publicidad', enlace: null }, PUB_REEMPLAZADA = 2;
  let cur = 0, slides = [], barBtns = [];

  function armarCarrusel() {
    // Orden: banner principal, otras publicidades (una vez cada una) y los talleres. Sin repeticiones.
    const items = [{ pub: PUB_PRINCIPAL }, ...publicidad.filter(p => p.id !== PUB_REEMPLAZADA).map(p => ({ pub: p })), ...T.map(t => ({ t }))];
    const ssr = track.querySelector('.slide.ssr');
    let ssrUsado = false;
    if (!items.length) {
      $('#heroEmptyTxt').textContent = 'Muy pronto publicaremos nuevos talleres. Déjanos tus datos en Postula tu taller o escríbenos a contacto@viveticket.cl.';
      return;
    }
    const vacio = $('#heroEmpty'); if (vacio) vacio.remove();
    $('#heroUi').hidden = false;
    $('#heroTotal').textContent = dos(items.length);
    let primerTitulo = true;
    items.forEach((it, i) => {
      const delServidor = !ssrUsado && it.pub && ssr && ssr.isConnected && ssr.dataset.pubId === String(it.pub.id);
      if (delServidor) ssrUsado = true;
      const s = delServidor ? ssr : document.createElement('div');
      s.setAttribute('role', 'group');
      s.setAttribute('aria-roledescription', 'diapositiva');
      // sin carga diferida: así ninguna diapositiva se ve vacía al cambiar
      const prio = i === 0 ? 'fetchpriority="high" loading="eager"' : 'loading="eager" fetchpriority="low"';
      const bg = document.createElement('div');
      bg.className = 'slide-bg';
      if (it.pub) {
        const p = it.pub;
        s.setAttribute('aria-label', `${i + 1} de ${items.length}: ${p.titulo || 'Publicidad'}`);
        let img;
        if (delServidor) {
          img = s.querySelector('img');
          const bgSsr = s.querySelector('.slide-bg');
          if (img) { if (img.complete && img.naturalWidth) colorDeBorde(img, bgSsr); else img.addEventListener('load', () => colorDeBorde(img, bgSsr), { once: true }); }
          img = null;
          setTimeout(() => s.classList.remove('ssr'), 1500);
        } else {
          s.className = 'slide pub';
          bg.innerHTML = `<img ${imgAttrs(p.imagen, '100vw', 1200)} alt="${esc(p.titulo || 'Publicidad')}" ${prio} decoding="async">`;
          s.appendChild(bg);
          img = bg.querySelector('img');
        }
        if (img) { if (img.complete && img.naturalWidth) colorDeBorde(img, bg); else img.addEventListener('load', () => colorDeBorde(img, bg), { once: true }); }
        s.addEventListener('click', () => {
          if (p.enlace && /^https?:\/\//i.test(p.enlace)) location.href = p.enlace;
          else $('#talleres').scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' });
        });
      } else {
        const t = it.t;
        s.className = 'slide';
        s.setAttribute('aria-label', `${i + 1} de ${items.length}: ${t.titulo}`);
        const h = primerTitulo ? 'h1' : 'h2';
        primerTitulo = false;
        const avatar = t.profesionalImg
          ? `<img src="${esc(conAncho(t.profesionalImg, 400))}" alt="" width="40" height="40" loading="lazy">`
          : `<span class="ini" aria-hidden="true">${esc(iniciales(t.profesional))}</span>`;
        s.innerHTML = `
          <div class="slide-copy">
            <p class="slide-tag"><i></i>${esc(t.categoria)} · ${esc(t.comuna)}${t.pasado ? ' <span class="fin">Realizado</span>' : ''}</p>
            <${h} class="${h === 'h2' ? 'h1-like' : ''}">${esc(t.titulo)}</${h}>
            ${t.profesional ? `<p class="slide-prof">${avatar}<span>Imparte <b>${esc(t.profesional)}</b></span></p>` : ''}
            <p class="slide-date"><span>${corto(t.d)}</span><span>${hora(t.d)}</span>${MOSTRAR_PRECIOS ? `<span class="price">${clp(t.precio)}</span>` : ''}</p>
            <div class="slide-cta">
              ${botonComprar(t)}
              <button class="btn btn-line" type="button" data-info="${t.id}">${textoInfo(t)}</button>
            </div>
          </div>
          ${t.quedan !== null && !t.pasado ? `<div class="stub"><small>Quedan</small><b>${t.quedan} de ${t.cupos} cupos</b><div class="bar"><i style="width:${Math.round((t.vendidos / t.cupos) * 100)}%"></i></div></div>` : ''}`;
        bg.innerHTML = `<img ${imgAttrs(t.img, '100vw', 1200)} alt="" ${prio} decoding="async">`;
        s.prepend(bg);
        const img = bg.querySelector('img');
        if (img) marcarSiEsAfiche(img, () => {
          bg.innerHTML = `<img src="${esc(img.currentSrc || img.src)}" alt="" class="blur"><img src="${esc(img.currentSrc || img.src)}" alt="" class="fit">`;
        });
      }
      if (!delServidor) track.appendChild(s);
      slides.push(s);

      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-label', it.pub ? (it.pub.titulo || 'Publicidad') : it.t.titulo);
      b.innerHTML = '<i></i>';
      b.style.setProperty('--dur', (it.pub ? DUR_PUB : DUR) + 's');
      b.addEventListener('click', () => go(i, true));
      bars.appendChild(b);
      barBtns.push(b);
    });

    // Avance automático: si la foto siguiente aún no termina de cargar, se espera (máx. 4 s) para no mostrar un fondo vacío.
    const avanzar = () => {
      const sig = slides[(cur + 1) % slides.length], img = sig && sig.querySelector('.slide-bg img');
      if (!img || (img.complete && img.naturalWidth)) return go(cur + 1);
      let hecho = false; const ir = () => { if (!hecho) { hecho = true; go(cur + 1); } };
      img.addEventListener('load', ir, { once: true }); img.addEventListener('error', ir, { once: true });
      setTimeout(ir, 4000);
    };
    barBtns.forEach(b => b.querySelector('i').addEventListener('animationend', avanzar));
    $('#heroPrev').addEventListener('click', () => go(cur - 1, true));
    $('#heroNext').addEventListener('click', () => go(cur + 1, true));
    if (items.length < 2) { $('.hero-arrows').hidden = true; bars.hidden = true; }
    go(0);
  }

  function go(i, user) {
    if (!slides.length) return;
    cur = (i + slides.length) % slides.length;
    slides.forEach((s, k) => {
      const on = k === cur;
      s.classList.toggle('is-on', on);
      s.setAttribute('aria-hidden', on ? 'false' : 'true');
      s.querySelectorAll('a,button').forEach(el => { el.tabIndex = on ? 0 : -1; });
    });
    barBtns.forEach((b, k) => {
      b.classList.remove('run', 'done');
      b.setAttribute('aria-selected', k === cur ? 'true' : 'false');
      if (k < cur) b.classList.add('done');
    });
    const activo = barBtns[cur];
    void activo.offsetWidth; // reinicia la animación
    if (!reduce && slides.length > 1) activo.classList.add('run'); else activo.classList.add('done');
    $('#heroNow').textContent = dos(cur + 1);
    hero.classList.toggle('on-pub', slides[cur].classList.contains('pub'));
    if (user) hero.classList.remove('paused');
  }
  hero.addEventListener('mouseenter', () => hero.classList.add('paused'));
  hero.addEventListener('mouseleave', () => hero.classList.remove('paused'));
  hero.addEventListener('focusin', () => hero.classList.add('paused'));
  hero.addEventListener('focusout', e => { if (!hero.contains(e.relatedTarget)) hero.classList.remove('paused'); });
  document.addEventListener('visibilitychange', () => hero.classList.toggle('paused', document.hidden));
  hero.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft') go(cur - 1, true);
    if (e.key === 'ArrowRight') go(cur + 1, true);
  });
  let x0 = null, y0 = null;
  track.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') { x0 = e.clientX; y0 = e.clientY; } });
  track.addEventListener('pointerup', e => {
    if (x0 === null) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) go(cur + (dx < 0 ? 1 : -1), true);
    x0 = null;
  });
  track.addEventListener('pointercancel', () => { x0 = null; });

  // ---------- cartelera y filtros (un solo estado para cartelera y mapa) ----------
  const grid = $('#grid'), chips = $('#chips'), selC = $('#fComuna'), txt = $('#buscador-global');
  const selM = $('#mComuna'), fF = $('#fFecha'), mF = $('#mFecha'), meses = $('#mMeses');
  const state = { cat: '', comuna: '', q: '', fecha: '', mes: '' };
  let cards = [];
  let titulosGrupo = null;
  let mapSync = () => {};

  function syncChips() { chips.querySelectorAll('.chip').forEach(b => b.setAttribute('aria-pressed', b.dataset.cat === state.cat ? 'true' : 'false')); }
  function set(p) {
    Object.assign(state, p);
    selC.value = selM.value = state.comuna;
    fF.value = mF.value = state.fecha;
    txt.value = state.q;
    meses.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.mes === state.mes ? 'true' : 'false'));
    syncChips(); apply();
  }

  function armarCartelera() {
    const mkChip = (label, val, n) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip'; b.dataset.cat = val;
      b.innerHTML = `${esc(label)}<small>${n}</small>`;
      b.addEventListener('click', () => set({ cat: val }));
      chips.appendChild(b);
    };
    mkChip('Todos', '', T.length);
    [...new Set(T.map(t => t.categoria))].sort().forEach(c => mkChip(c, c, T.filter(t => t.categoria === c).length));
    [...new Set(T.map(t => t.comuna).filter(Boolean))].sort().forEach(c => {
      const o = `<option>${esc(c)}</option>`;
      selC.insertAdjacentHTML('beforeend', o); selM.insertAdjacentHTML('beforeend', o);
    });
    if (T.length) {
      const dias = T.map(t => diaISO(t.d)).sort();
      [fF, mF].forEach(i => { i.min = dias[0]; i.max = dias[dias.length - 1]; });
    }
    [...new Set(T.map(t => diaISO(t.d).slice(0, 7)))].sort().forEach(m => {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.mes = m; b.setAttribute('aria-pressed', 'false');
      b.textContent = NOMBRE_MES[Number(m.slice(5, 7)) - 1];
      b.addEventListener('click', () => set({ mes: state.mes === m ? '' : m, fecha: '' }));
      meses.appendChild(b);
    });

    const hayAmbos = T.some(t => t.pasado) && T.some(t => !t.pasado);
    const grupoProx = document.createElement('h3'), grupoAnt = document.createElement('h3');
    grupoProx.className = grupoAnt.className = 'grupo-titulo';
    grupoProx.textContent = 'Próximos talleres'; grupoAnt.textContent = 'Talleres anteriores';
    titulosGrupo = hayAmbos ? { prox: grupoProx, ant: grupoAnt } : null;
    if (hayAmbos) grid.appendChild(grupoProx);
    cards = T.map(t => {
      if (hayAmbos && t.pasado && !grupoAnt.isConnected) grid.appendChild(grupoAnt);
      const el = document.createElement('article');
      el.className = 'ticket reveal' + (t.pasado ? ' pasado' : '');
      const left = t.pasado ? '<span class="tleft fin">Realizado</span>' : t.quedan === null ? '' : t.sinCupo
        ? '<span class="tleft sin">Sin cupos</span>'
        : `<span class="tleft ${t.quedan <= 3 ? 'hot' : ''}">${t.quedan <= 3 ? '¡Últimos ' + t.quedan + '!' : t.quedan + ' cupos'}</span>`;
      el.innerHTML = `
        <button class="ticket-open" type="button" data-open="${t.id}" aria-label="Ver detalle: ${esc(t.titulo)}, ${esc(largo(t.d))}, ${esc(t.comuna)}${MOSTRAR_PRECIOS ? ', ' + clp(t.precio) : ''}"></button>
        <div class="ticket-img"><img ${imgAttrs(t.img, '(min-width: 1024px) 400px, (min-width: 640px) 50vw, 100vw')} alt="" loading="lazy" decoding="async"><span class="ticket-cat">${esc(t.categoria)}</span></div>
        <div class="ticket-cut"></div>
        <div class="ticket-body">
          <div class="tdate" aria-hidden="true"><small>${DIAS[t.d.getDay()]}</small><b>${dos(t.d.getDate())}</b><small>${MESES[t.d.getMonth()]}</small></div>
          <div><h3>${esc(t.titulo)}</h3><p class="tmeta">${hora(t.d)} h · ${esc(t.comuna)}</p></div>
          <div class="tfoot">${MOSTRAR_PRECIOS ? `<span class="tprice">${clp(t.precio)}</span>` : '<span></span>'}${left}</div>
        </div>
        <div class="ticket-actions">
          <button class="btn btn-info" type="button" data-info="${t.id}">${textoInfo(t)}</button>
          ${botonComprar(t)}
        </div>`;
      const img = el.querySelector('.ticket-img img');
      if (img) marcarSiEsAfiche(img, () => img.classList.add('contain'));
      grid.appendChild(el);
      return { t, el, hay: norm([t.titulo, t.descripcion, t.categoria, t.comuna, t.direccion, t.profesional].join(' ')) };
    });

    selC.addEventListener('change', () => set({ comuna: selC.value }));
    selM.addEventListener('change', () => set({ comuna: selM.value }));
    fF.addEventListener('change', () => set({ fecha: fF.value, mes: '' }));
    mF.addEventListener('change', () => set({ fecha: mF.value, mes: '' }));
    const limpiar = () => set({ cat: '', comuna: '', q: '', fecha: '', mes: '' });
    $('#mClear').addEventListener('click', limpiar);
    $('#clearFilters').addEventListener('click', limpiar);
    txt.addEventListener('input', () => { state.q = txt.value; apply(); });

    const q = new URLSearchParams(location.search).get('q');
    set(q ? { q } : {});
  }

  let applyTimer;
  function apply() {
    const q = norm(state.q);
    const ok = c => (!state.cat || c.t.categoria === state.cat) && (!state.comuna || c.t.comuna === state.comuna)
      && (!state.fecha || diaISO(c.t.d) === state.fecha) && (!state.mes || diaISO(c.t.d).slice(0, 7) === state.mes)
      && (!q || q.split(/\s+/).every(w => c.hay.includes(w)));
    const visibles = cards.filter(ok), n = visibles.length;
    const prox = T.filter(t => !t.pasado).length;
    $('#resultCount').textContent = cargaFallo ? 'No pudimos cargar los talleres. Recarga la página en unos segundos.' : !T.length ? '' : n === T.length
      ? `${n} ${n === 1 ? 'taller' : 'talleres'} · ${prox} ${prox === 1 ? 'próximo' : 'próximos'}` : `${n} de ${T.length} talleres`;
    if (titulosGrupo) {
      titulosGrupo.prox.hidden = !visibles.some(c => !c.t.pasado);
      titulosGrupo.ant.hidden = !visibles.some(c => c.t.pasado);
    }
    $('#empty').hidden = n > 0;
    $('#emptyTxt').textContent = T.length ? 'No hay talleres con esos filtros.' : 'Muy pronto publicaremos nuevos talleres.';
    $('#clearFilters').hidden = !T.length;
    $('#mCount').textContent = n ? `${n} ${n === 1 ? 'taller' : 'talleres'} en el mapa` : 'Sin talleres con esos filtros';
    mapSync(cards.filter(ok).map(c => c.t.id));
    clearTimeout(applyTimer);
    cards.forEach(c => { if (!ok(c)) c.el.classList.add('out'); });
    applyTimer = setTimeout(() => {
      cards.forEach(c => {
        const show = ok(c);
        c.el.hidden = !show;
        if (show) requestAnimationFrame(() => c.el.classList.remove('out'));
      });
    }, reduce ? 0 : 220);
  }

  // ---------- mapa (Leaflet, se carga al acercarse) ----------
  function armarMapa() {
    const list = $('#mapList'), box = $('#map');
    const conGeo = T.filter(t => Number.isFinite(t.lat) && Number.isFinite(t.lng) && t.lat && t.lng);
    const num = new Map(T.map((t, i) => [t.id, i + 1]));
    const items = new Map();
    let map = null, visibles = T.map(t => t.id), activo = null;
    const markers = new Map();

    T.forEach(t => {
      const li = document.createElement('li');
      li.innerHTML = `<button type="button"><span class="pin-n">${num.get(t.id)}</span><span><b>${esc(t.titulo)}</b><small>${corto(t.d)}${t.d.getFullYear() !== new Date().getFullYear() ? ' ' + t.d.getFullYear() : ''} · ${esc(t.comuna)}${t.pasado ? ' · Realizado' : ''}</small></span>${MOSTRAR_PRECIOS ? `<span class="mp">${clp(t.precio)}</span>` : ''}</button>`;
      li.querySelector('button').addEventListener('click', () => enfocar(t.id, true));
      list.appendChild(li); items.set(t.id, li);
    });
    const vacio = document.createElement('li');
    vacio.className = 'map-empty'; vacio.hidden = T.length > 0;
    vacio.textContent = T.length ? 'No hay talleres para esa fecha o comuna.' : 'Muy pronto publicaremos nuevos talleres.';
    list.appendChild(vacio);

    function enfocar(id, abrirPopup) {
      activo = id;
      items.forEach((li, k) => li.querySelector('button').classList.toggle('on', k === id));
      if (!map) return;
      markers.forEach((m, k) => m.getElement() && m.getElement().classList.toggle('on', k === id));
      const m = markers.get(id);
      if (m) {
        m.setZIndexOffset(1000); markers.forEach((o, k) => k !== id && o.setZIndexOffset(0));
        map.flyTo(m.getLatLng(), 15, { duration: reduce ? 0 : .8 });
        if (abrirPopup) m.openPopup();
      }
    }
    function encuadrar() {
      if (!map) return;
      const pts = visibles.map(id => markers.get(id)).filter(Boolean).map(m => m.getLatLng());
      if (pts.length === 1) map.setView(pts[0], 15);
      else if (pts.length) map.fitBounds(window.L.latLngBounds(pts), { padding: [60, 60], maxZoom: 15 });
      else map.setView([-33.435, -70.62], 12);
    }
    mapSync = ids => {
      visibles = ids;
      items.forEach((li, id) => { li.hidden = !ids.includes(id); });
      vacio.hidden = ids.length > 0;
      if (!map) return;
      markers.forEach((m, id) => { if (ids.includes(id)) m.addTo(map); else m.remove(); });
      encuadrar();
    };

    function crear() {
      const L = window.L;
      const aviso = $('#mapLoading'); if (aviso) aviso.remove();
      map = L.map(box, { scrollWheelZoom: false });
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19, attribution: 'Tiles &copy; Esri'
      }).addTo(map);
      const vistos = new Map();
      conGeo.forEach(t => {
        // dos talleres en la misma dirección: se separan un poco para que ambos se vean
        const key = t.lat.toFixed(4) + ',' + t.lng.toFixed(4), n = vistos.get(key) || 0; vistos.set(key, n + 1);
        const icon = L.divIcon({ className: 'vt-pin', html: `<span><i>${num.get(t.id)}</i>${MOSTRAR_PRECIOS ? `<em>${clp(t.precio)}</em>` : ''}</span>`, iconSize: [0, 0] });
        const m = L.marker([t.lat + n * .0009, t.lng + n * .0012], { icon, title: t.titulo, keyboard: true, riseOnHover: true });
        m.bindPopup(`<div class="pop"><b>${esc(t.titulo)}</b><p>${esc(largo(t.d))}<br>${esc(t.direccion)}, ${esc(t.comuna)}</p>
          <div class="slide-cta"><button class="btn" type="button" data-open="${t.id}">Ver taller</button>
          <a class="btn btn-ghost" href="https://www.google.com/maps?q=${t.lat},${t.lng}" target="_blank" rel="noopener noreferrer">Google Maps</a></div></div>`, { offset: [0, -34] });
        m.on('click', () => enfocar(t.id, false));
        markers.set(t.id, m);
      });
      mapSync(visibles);
      if (activo) enfocar(activo);
      addEventListener('resize', () => map.invalidateSize());
    }
    function cargar() {
      const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '/vendor/leaflet/leaflet.css'; document.head.appendChild(css);
      const js = document.createElement('script'); js.src = '/vendor/leaflet/leaflet.js'; js.onload = crear;
      js.onerror = () => { const a = $('#mapLoading'); if (a) a.textContent = 'No se pudo cargar el mapa.'; };
      document.body.appendChild(js);
    }
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); cargar(); } }, { rootMargin: '600px 0px' });
      io.observe(box);
    } else cargar();
  }

  // ---------- QR decorativo de "Cómo funciona" ----------
  function pintarPase() {
    const c = $('#qr'), g = c.getContext('2d'), N = 25, s = c.width / N;
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#1E293B';
    const finder = (x, y) => { g.fillRect(x * s, y * s, 7 * s, 7 * s); g.fillStyle = '#fff'; g.fillRect((x + 1) * s, (y + 1) * s, 5 * s, 5 * s); g.fillStyle = '#1E293B'; g.fillRect((x + 2) * s, (y + 2) * s, 3 * s, 3 * s); };
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const inF = (x < 8 && y < 8) || (x > N - 9 && y < 8) || (x < 8 && y > N - 9);
      if (!inF && rnd() > .52) g.fillRect(x * s, y * s, s, s);
    }
    finder(0, 0); finder(N - 7, 0); finder(0, N - 7);
    const prox = T.find(t => !t.pasado);
    if (prox) { $('#passTitle').textContent = prox.titulo; $('#passMeta').textContent = `${corto(prox.d)} · ${hora(prox.d)} · ${prox.comuna}`; }
  }

  // ---------- ficha del taller ----------
  const sheet = $('#sheet'), panel = $('.sheet-panel');
  let actual = null, focoPrevio = null;
  function abrirFicha(id) {
    const t = porId.get(Number(id)); if (!t) return;
    actual = t; focoPrevio = document.activeElement;
    const img = $('#sImg');
    img.className = '';
    img.removeAttribute('srcset');
    if (t.img) { img.src = conAncho(t.img, 800); marcarSiEsAfiche(img, () => img.classList.add('contain')); } else img.removeAttribute('src');
    $('#sCat').textContent = `${t.categoria} · ${t.comuna}`;
    $('#sTitle').textContent = t.titulo;
    $('#sWhen').textContent = largo(t.d);
    $('#sWhere').textContent = [t.direccion, t.comuna].filter(Boolean).join(', ');
    const pr = $('#sProf');
    pr.hidden = !t.profesional;
    if (t.profesional) {
      const av = t.profesionalImg ? `<img src="${esc(conAncho(t.profesionalImg, 400))}" alt="" width="48" height="48">` : `<span class="ini" aria-hidden="true">${esc(iniciales(t.profesional))}</span>`;
      pr.innerHTML = `${av}<span><small>Imparte</small><b>${esc(t.profesional)}</b></span>`;
    }
    $('#sDesc').textContent = resumen(t.descripcion);
    const ml = $('#sMapLink');
    ml.hidden = !(t.lat && t.lng);
    if (t.lat && t.lng) ml.href = `https://www.google.com/maps?q=${t.lat},${t.lng}`;
    $('#sPrice').textContent = MOSTRAR_PRECIOS ? clp(t.precio) : '';
    $('#sPrice').parentElement.hidden = !MOSTRAR_PRECIOS;
    $('#sLeft').textContent = t.pasado ? 'Este taller ya se realizó' : t.quedan === null ? '' : t.sinCupo ? 'Sin cupos disponibles' : `Quedan ${t.quedan} de ${t.cupos} cupos`;
    const buy = $('#sBuy');
    buy.disabled = !!textoNoCompra(t);
    buy.textContent = textoNoCompra(t) || 'Comprar entradas';
    $('#sInfo').textContent = textoInfo(t);
    sheet.hidden = false;
    document.body.style.overflow = 'hidden';
    hero.classList.add('paused');
    requestAnimationFrame(() => requestAnimationFrame(() => { sheet.classList.add('open'); panel.focus(); }));
  }
  function cerrarFicha() {
    if (sheet.hidden) return;
    sheet.classList.remove('open');
    document.body.style.overflow = '';
    hero.classList.remove('paused');
    setTimeout(() => { sheet.hidden = true; }, reduce ? 0 : 420);
    if (focoPrevio) focoPrevio.focus({ preventScroll: true });
  }
  $('#sBuy').addEventListener('click', () => actual && irAlCheckout(actual.id));
  $('#sInfo').addEventListener('click', () => actual && abrirModal(actual.id));
  sheet.addEventListener('click', e => { if (e.target.closest('[data-close]')) cerrarFicha(); });

  // ---------- modal "Recibe mayor información" ----------
  const modal = $('#modal-inscripcion'), form = $('#form-inscripcion');
  const errorDiv = $('#insc-error'), exitoDiv = $('#insc-exito'), btnInsc = $('#btn-inscribir');
  let focoModal = null;
  function abrirModal(id) {
    const t = porId.get(Number(id));
    focoModal = document.activeElement;
    form.reset();
    $('#insc-evento-id').value = t ? t.id : '';
    $('#modal-inscripcion-titulo').textContent = t ? t.titulo : '';
    errorDiv.hidden = exitoDiv.hidden = true;
    modal.hidden = false;
    hero.classList.add('paused');
    setTimeout(() => $('#insc-nombre').focus(), 30);
  }
  function cerrarModal() {
    if (modal.hidden) return;
    modal.hidden = true;
    if (sheet.hidden) hero.classList.remove('paused');
    if (focoModal) focoModal.focus({ preventScroll: true });
  }
  $('#modalX').addEventListener('click', cerrarModal);
  modal.addEventListener('click', e => { if (e.target === modal) cerrarModal(); });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const nombre = $('#insc-nombre').value.trim(), celular = $('#insc-celular').value.trim(), correo = $('#insc-correo').value.trim();
    const eventoId = $('#insc-evento-id').value;
    errorDiv.hidden = exitoDiv.hidden = true;
    if (!nombre || !celular || !correo) { errorDiv.textContent = 'Por favor completa todos los campos.'; errorDiv.hidden = false; return; }
    btnInsc.disabled = true; btnInsc.textContent = 'Enviando…';
    try {
      const res = await fetch('/api/inscribir', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nombre, celular, correo, eventoId: eventoId ? Number(eventoId) : null })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        exitoDiv.textContent = '¡Solicitud enviada! Te contactaremos pronto.';
        exitoDiv.hidden = false; form.reset();
        setTimeout(cerrarModal, 3000);
      } else { errorDiv.textContent = data.error || 'No se pudo enviar la solicitud.'; errorDiv.hidden = false; }
    } catch (_) {
      errorDiv.textContent = 'Error de conexión con el servidor.'; errorDiv.hidden = false;
    } finally { btnInsc.disabled = false; btnInsc.textContent = 'Solicitar información'; }
  });

  // ---------- clics y teclado ----------
  document.addEventListener('click', e => {
    const o = e.target.closest('[data-open]'); if (o) { abrirFicha(o.dataset.open); return; }
    const b = e.target.closest('[data-buy]'); if (b) { e.stopPropagation(); irAlCheckout(b.dataset.buy); return; }
    const i = e.target.closest('[data-info]'); if (i) { e.stopPropagation(); abrirModal(i.dataset.info); }
  });
  document.addEventListener('keydown', e => {
    if (!modal.hidden) { if (e.key === 'Escape') cerrarModal(); return; }
    if (sheet.hidden) return;
    if (e.key === 'Escape') cerrarFicha();
    if (e.key === 'Tab') { // mantener el foco dentro de la ficha
      const f = [...panel.querySelectorAll('button:not([disabled]),[href]')].filter(el => !el.closest('[hidden]'));
      if (!f.length) return;
      const a = f[0], z = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === a || document.activeElement === panel)) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    }
  });

  // ---------- aparecer al hacer scroll ----------
  function revelar() {
    const rv = document.querySelectorAll('.reveal:not(.in)');
    if (reduce || !('IntersectionObserver' in window)) { rv.forEach(el => el.classList.add('in')); return; }
    const io = new IntersectionObserver(es => es.forEach(en => {
      if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
    }), { rootMargin: '0px 0px -8% 0px', threshold: .08 });
    rv.forEach(el => io.observe(el));
  }

  // ---------- inicio ----------
  async function iniciar() {
    renderizarSesion();
    revelar();
    const [eventos, pubs] = await Promise.all([leerJSON('/api/eventos'), leerJSON('/api/publicidad')]);
    const ahora = new Date();
    // Talleres que no se muestran en la portada (siguen existiendo en la base de datos y en el panel).
    const OCULTOS = new Set([17]); // 17: Taller sobre culpa materna
    T = (Array.isArray(eventos) ? eventos : []).filter(e => !OCULTOS.has(Number(e.id))).map(normalizar).filter(t => t.d);
    const proximos = T.filter(t => t.d >= ahora).sort((a, b) => a.d - b.d);
    const realizados = T.filter(t => t.d < ahora).sort((a, b) => b.d - a.d);
    T = [...proximos, ...realizados];
    T.forEach(t => porId.set(t.id, t));
    publicidad = (Array.isArray(pubs) ? pubs : []).filter(p => p && p.imagen);
    cargaFallo = !Array.isArray(eventos);
    armarCarrusel();
    armarCartelera();
    armarMapa();
    apply();
    pintarPase();
    revelar();
    const m = location.hash.match(/^#taller-(\d+)$/); if (m) abrirFicha(m[1]);
  }
  addEventListener('hashchange', () => { const m = location.hash.match(/^#taller-(\d+)$/); if (m) abrirFicha(m[1]); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})();
