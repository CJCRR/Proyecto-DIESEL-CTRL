// One-off: pase de copy (acentos y mensajes) en los archivos de novedades.
const fs = require('fs');

const fixes = [
  ['POS movil', 'POS móvil'],
  ['Flujo de venta mas agil en telefono', 'Flujo de venta más ágil en teléfono'],
  ['agregar mas rapido', 'agregar más rápido'],
  ['Busqueda con menos saltos', 'Búsqueda con menos saltos'],
  ['teclado numerico', 'teclado numérico'],
  ["tag: 'Sesion'", "tag: 'Sesión'"],
  ['"tag": "Sesion"', '"tag": "Sesión"'],
  ['Sesion mas estable y coherente', 'Sesión más estable y coherente'],
  ['La sesion larga ahora', 'La sesión larga ahora'],
  ['con renovacion solo cuando', 'con renovación solo cuando'],
  ['Logout invalida mejor', 'Logout inválida mejor'],
  ['Cedula y telefono con ayuda en vivo', 'Cédula y teléfono con ayuda en vivo'],
  ['Formato automatico para cedula, RIF y telefono.', 'Formato automático para cédula, RIF y teléfono.'],
  ['tag: \'Catalogo\'', 'tag: \'Catálogo\''],
  ['"tag": "Catalogo"', '"tag": "Catálogo"'],
  ['Control mas claro de marca y metodo de pago', 'Control más claro de marca y método de pago'],
  ['el POS ahora lo deja mas visible', 'el POS ahora lo deja más visible'],
  ['Nuevo metodo de pago Cambio Devolucion.', 'Nuevo método de pago Cambio Devolución.'],
  ['alineado con el nuevo metodo.', 'alineado con el nuevo método.'],
  ["tag: 'Actualizacion'", "tag: 'Actualización'"],
  ['"tag": "Actualizacion"', '"tag": "Actualización"'],
  ["'Nueva actualizacion'", "'Nueva actualización'"],
  ['>Nueva actualizacion<', '>Nueva actualización<'],
  ['No hay novedades publicadas todavia.', 'No hay novedades publicadas todavía.'],
  ['metodo de pago', 'método de pago'],
  ['Mas rapido', 'Más rápido'],
];

for (const file of ['public/js/app-updates.js', 'public/config/app-updates.json']) {
  let text = fs.readFileSync(file, 'utf8');
  let count = 0;
  for (const [from, to] of fixes) {
    while (text.includes(from)) {
      text = text.replace(from, to);
      count++;
    }
  }
  fs.writeFileSync(file, text);
  console.log(`${file}: ${count} reemplazos`);
}
