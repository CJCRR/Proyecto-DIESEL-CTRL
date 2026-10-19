// One-off: empty states con mejor contraste (slate-400 -> slate-500, ~3:1 -> 4.76:1 en blanco).
const fs = require('fs');

const files = [
  'public/js/admin-empresas.js',
  'public/js/admin-suscripciones.js',
  'public/js/ajustes.js',
  'public/js/cobranzas.js',
  'public/js/inventario.js',
];

let total = 0;
for (const file of files) {
  let text = fs.readFileSync(file, 'utf8');
  let count = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (
      /text-slate-400/.test(lines[i]) &&
      /No hay |No se encontraron|Sin resultados/.test(lines[i])
    ) {
      lines[i] = lines[i].replace(/text-slate-400/g, 'text-slate-500');
      count++;
    }
  }
  if (count) {
    text = lines.join('\n');
    fs.writeFileSync(file, text);
    total += count;
  }
  console.log(`${file}: ${count} líneas`);
}
console.log(`Total: ${total}`);
