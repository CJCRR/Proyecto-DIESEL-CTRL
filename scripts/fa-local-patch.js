// One-off: reemplaza el CDN de Font Awesome 6.4.0 por la copia local auto-alojada.
const fs = require('fs');
const path = require('path');

const pagesDir = path.join(__dirname, '..', 'public', 'pages');
const CDN = 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css';
const LOCAL = '/vendor/fontawesome/css/all.min.css';

const files = fs.readdirSync(pagesDir).filter((f) => f.endsWith('.html'));
let changed = 0;
for (const f of files) {
  const full = path.join(pagesDir, f);
  const text = fs.readFileSync(full, 'utf8');
  if (!text.includes(CDN)) continue;
  const out = text.split(CDN).join(LOCAL);
  fs.writeFileSync(full, out);
  changed++;
  console.log('actualizado:', f);
}
console.log('Total páginas actualizadas:', changed);
