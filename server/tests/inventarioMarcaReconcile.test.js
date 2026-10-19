const fs = require('fs');
const path = require('path');

// Extrae la función real desde el archivo del navegador para probar su comportamiento.
function loadReconcileMarcaRowsWithTotal() {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'inventario.js'), 'utf8');
  const start = src.indexOf('function reconcileMarcaRowsWithTotal');
  if (start < 0) throw new Error('No se encontró reconcileMarcaRowsWithTotal en inventario.js');
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) throw new Error('No se pudo delimitar el cuerpo de reconcileMarcaRowsWithTotal');
  const fnSrc = src.slice(start, end + 1);
  return new Function(`${fnSrc}; return reconcileMarcaRowsWithTotal;`)();
}

describe('reconcileMarcaRowsWithTotal (aviso de desglose por marca)', () => {
  const reconcile = loadReconcileMarcaRowsWithTotal();

  test('desglose correcto con restos de marcas en 0 NO dispara el aviso de autoajuste', () => {
    // Caso real: producto con LYC 2 + MAHLE 10 en Principal (total 12) y
    // filas históricas de marcas agotadas en 0 (RTC, ISUZU).
    const res = reconcile(12, [
      { marca: 'ISUZU', cantidad: 0 },
      { marca: 'LYC', cantidad: 2 },
      { marca: 'MAHLE', cantidad: 10 },
      { marca: 'RTC', cantidad: 0 },
    ]);
    expect(res.adjusted).toBe(false);
    expect(res.rows).toEqual([
      { marca: 'LYC', cantidad: 2 },
      { marca: 'MAHLE', cantidad: 10 },
    ]);
  });

  test('desglose sin filas de marca usa el total del depósito y sí marca autoajuste', () => {
    const res = reconcile(2, []);
    expect(res.adjusted).toBe(true);
    expect(res.rows).toEqual([{ marca: '', cantidad: 2 }]);
  });

  test('desglose incompleto completa la diferencia en la última marca con nombre', () => {
    const res = reconcile(12, [
      { marca: 'LYC', cantidad: 2 },
      { marca: 'MAHLE', cantidad: 8 },
    ]);
    expect(res.adjusted).toBe(true);
    expect(res.rows).toEqual([
      { marca: 'LYC', cantidad: 2 },
      { marca: 'MAHLE', cantidad: 10 },
    ]);
  });

  test('desglose con exceso lo reduce desde las últimas filas', () => {
    const res = reconcile(12, [
      { marca: 'LYC', cantidad: 5 },
      { marca: 'MAHLE', cantidad: 10 },
    ]);
    expect(res.adjusted).toBe(true);
    // El exceso se descuenta desde las últimas filas: MAHLE 10 -> 7.
    expect(res.rows).toEqual([
      { marca: 'LYC', cantidad: 5 },
      { marca: 'MAHLE', cantidad: 7 },
    ]);
  });

  test('todas las filas en 0 con stock en el depósito da una fila vacía con el total', () => {
    const res = reconcile(4, [
      { marca: 'RTC', cantidad: 0 },
      { marca: 'LYC', cantidad: 0 },
    ]);
    expect(res.adjusted).toBe(true);
    expect(res.rows).toEqual([{ marca: '', cantidad: 4 }]);
  });

  test('depósito sin stock y sin marcas queda vacío sin aviso', () => {
    const res = reconcile(0, []);
    expect(res.adjusted).toBe(false);
    expect(res.rows).toEqual([]);
  });
});
