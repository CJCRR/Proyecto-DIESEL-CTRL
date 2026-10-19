// Utilidades compartidas de formato numérico y de moneda para el frontend
// Pensado para uso ligero sin dependencias externas.

/** Convierte un valor a número finito, devolviendo 0 en caso de NaN/null/undefined. */
export function toNumber(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Formatea un número con separador de miles "." y separador decimal ",".
 * Ej: 12345.6 -> "12.345,60" (por defecto, 2 decimales).
 */
export function formatNumber(value, decimals = 2) {
  const n = toNumber(value);
  const fixed = n.toFixed(decimals);
  const [intPart, decPart] = fixed.split('.');
  const intWithSep = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decPart != null && decPart !== '' ? `${intWithSep},${decPart}` : intWithSep;
}

/** Formatea un monto en dólares como "$123.45". */
export function formatMoneyUsd(value) {
  return `$${formatNumber(value, 2)}`;
}

/** Formatea un monto en bolívares como "123.45 Bs". */
export function formatMoneyBs(value) {
  return `${formatNumber(value, 2)} Bs`;
}

/** Formatea una tasa de cambio con 2 decimales. */
export function formatTasa(value) {
  return formatNumber(value, 2);
}

/**
 * Normaliza una cédula/RIF para comparar y almacenar de forma consistente:
 * mayúsculas, sin espacios internos y sin puntos.
 * Ej: " v-12.345.678 " -> "V-12345678".
 */
export function normalizarCedula(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/\./g, '');
}

/**
 * Normaliza un nombre de cliente: mayúsculas y espacios colapsados.
 * Ej: "  juan   pérez " -> "JUAN PÉREZ".
 */
export function normalizarNombreCliente(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Formatea una antigüedad en horas a unidades legibles.
 * Ej: 3.5 -> "3,5h" | 26 -> "1 día 2h" | 400 -> "16 días 16h".
 */
export function formatAntiguedad(hours) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h < 0) return '—';
  if (h < 24) return `${formatNumber(h, 1)}h`;
  const dias = Math.floor(h / 24);
  const resto = Math.floor(h - dias * 24);
  const diasTxt = `${dias} día${dias === 1 ? '' : 's'}`;
  return resto > 0 ? `${diasTxt} ${resto}h` : diasTxt;
}

/**
 * Calcula IVA a partir de un monto base y un porcentaje.
 * Devuelve base normalizada, iva y total.
 */
export function calcularIva(base, ivaPct) {
  const b = toNumber(base);
  const pct = Math.max(0, Math.min(100, Number(ivaPct || 0)));
  const iva = b * (pct / 100);
  return { base: b, iva, total: b + iva, ivaPct: pct };
}
