// Actualiza el ?v= de /css/app.css, /css/portada.css y /app.js en views/ con el hash de su contenido,
// para poder cachearlos un año sin servir versiones viejas. Uso: npm run build
import fs from 'node:fs';
import crypto from 'node:crypto';
const hash = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex').slice(0, 10);
const v = { css: hash('public/css/app.css'), portada: hash('public/css/portada.css'), app: hash('public/app.js') };
for (const f of fs.readdirSync('views').filter((x) => x.endsWith('.html'))) {
  const p = `views/${f}`;
  const s = fs.readFileSync(p, 'utf8')
    .replace(/\/css\/app\.css\?v=[\w-]*/g, `/css/app.css?v=${v.css}`)
    .replace(/\/css\/portada\.css\?v=[\w-]*/g, `/css/portada.css?v=${v.portada}`)
    .replace(/(["/])app\.js\?v=[\w-]*/g, `$1app.js?v=${v.app}`);
  fs.writeFileSync(p, s);
}
console.log('assets versionados', v);
