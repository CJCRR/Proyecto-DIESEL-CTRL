const db = require('../db');

/**
 * Devuelve el id del depósito principal activo de la empresa.
 * Si la empresa no tiene ningún depósito, crea automáticamente uno
 * "Depósito Principal" (mismo comportamiento que depositosService.listDepositos).
 *
 * @param {number|null} empresaId
 * @returns {number|null}
 */
function getOrCreatePrincipalDepositoId(empresaId) {
  const empresa = Number(empresaId) || null;
  if (!empresa) return null;

  const principal = db.prepare(`
    SELECT id FROM depositos
    WHERE empresa_id = ? AND es_principal = 1 AND (activo IS NULL OR activo = 1)
    ORDER BY id LIMIT 1
  `).get(empresa);
  if (principal) return Number(principal.id);

  const algunoActivo = db.prepare(`
    SELECT id FROM depositos
    WHERE empresa_id = ? AND (activo IS NULL OR activo = 1)
    ORDER BY es_principal DESC, id LIMIT 1
  `).get(empresa);
  if (algunoActivo) return Number(algunoActivo.id);

  try {
    const info = db.prepare(`
      INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo)
      VALUES (?, 'Depósito Principal', 'PRINCIPAL', 1, 1)
    `).run(empresa);
    return Number(info.lastInsertRowid);
  } catch (err) {
    console.error('Error creando depósito principal automático:', err.message);
    return null;
  }
}

/**
 * Resuelve el depósito a usar para un producto cuando no viene explícito.
 * Orden de preferencia:
 *  1. Depósito preferido, si pertenece a la empresa y está activo.
 *  2. Depósito donde el producto tenga más stock (si tiene filas en stock_por_deposito).
 *  3. Depósito principal de la empresa (creándolo si no existe).
 *
 * @param {{empresaId:number|null, productoId?:number|null, preferredId?:number|null}} params
 * @returns {number|null}
 */
function resolveDepositForProduct({ empresaId, productoId = null, preferredId = null }) {
  const empresa = Number(empresaId) || null;
  const preferred = Number(preferredId) || null;
  const producto = Number(productoId) || null;

  if (preferred && empresa) {
    const ok = db.prepare(`
      SELECT id FROM depositos
      WHERE id = ? AND empresa_id = ? AND (activo IS NULL OR activo = 1)
    `).get(preferred, empresa);
    if (ok) return Number(ok.id);
  }

  if (producto && empresa) {
    const conStock = db.prepare(`
      SELECT sd.deposito_id AS id
      FROM stock_por_deposito sd
      JOIN depositos d ON d.id = sd.deposito_id
      WHERE sd.producto_id = ? AND d.empresa_id = ? AND (d.activo IS NULL OR d.activo = 1) AND sd.cantidad > 0
      ORDER BY sd.cantidad DESC, sd.deposito_id ASC
      LIMIT 1
    `).get(producto, empresa);
    if (conStock) return Number(conStock.id);
  }

  return getOrCreatePrincipalDepositoId(empresa);
}

module.exports = {
  getOrCreatePrincipalDepositoId,
  resolveDepositForProduct,
};
