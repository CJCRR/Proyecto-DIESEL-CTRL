const db = require('../db');
const { validationError } = require('./validationUtils');

function mapDeposito(row) {
  if (!row) return null;
  return {
    id: row.id,
    empresa_id: row.empresa_id,
    nombre: row.nombre,
    codigo: row.codigo || null,
    es_principal: row.es_principal === 1,
    activo: row.activo !== 0,
    creado_en: row.creado_en,
    actualizado_en: row.actualizado_en,
  };
}

function listDepositos(empresaId, { soloActivos } = {}) {
  if (!empresaId) return [];
  const where = ['empresa_id = ?'];
  const params = [empresaId];
  if (soloActivos) {
    // Incluir también depósitos legacy donde "activo" quedó NULL (tratados como activos)
    where.push('(activo IS NULL OR activo = 1)');
  }
  const sql = `
    SELECT *
    FROM depositos
    WHERE ${where.join(' AND ')}
    ORDER BY es_principal DESC, nombre ASC
  `;
  let rows = db.prepare(sql).all(...params);

  // Si la empresa no tiene ningún depósito, crear automáticamente un "Depósito Principal"
  if (!rows.length) {
    try {
      const info = db.prepare(`
        INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo)
        VALUES (?, 'Depósito Principal', 'PRINCIPAL', 1, 1)
      `).run(empresaId);
      // Volver a cargar usando el mismo filtro (soloActivos respeta el nuevo registro)
      rows = db.prepare(sql).all(...params);
    } catch (e) {
      console.error('Error creando depósito principal automático:', e.message);
    }
  }

  return rows.map(mapDeposito);
}

function getDeposito(id, empresaId) {
  const row = db.prepare('SELECT * FROM depositos WHERE id = ? AND empresa_id = ?').get(id, empresaId);
  return mapDeposito(row);
}

function createDeposito(empresaId, payload = {}) {
  if (!empresaId) {
    throw validationError('Usuario sin empresa asociada', 'DEPOSITO_SIN_EMPRESA');
  }
  const nombre = (payload.nombre || '').toString().trim().slice(0, 160);
  if (!nombre) {
    throw validationError('Nombre de depósito requerido', 'DEPOSITO_NOMBRE_REQUERIDO');
  }
  const codigo = (payload.codigo || '').toString().trim().slice(0, 80) || null;
  const esPrincipal = payload.es_principal ? 1 : 0;

  const tx = db.transaction(() => {
    // si se marca como principal, limpiar otros principales de esta empresa
    if (esPrincipal) {
      db.prepare('UPDATE depositos SET es_principal = 0 WHERE empresa_id = ?').run(empresaId);
    }
    const info = db.prepare(`
      INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo)
      VALUES (?, ?, ?, ?, 1)
    `).run(empresaId, nombre, codigo, esPrincipal);
    return info.lastInsertRowid;
  });

  const id = tx();
  return getDeposito(id, empresaId);
}

function updateDeposito(id, empresaId, payload = {}) {
  const actual = getDeposito(id, empresaId);
  if (!actual) return null;

  const nombre = payload.nombre !== undefined
    ? (payload.nombre || '').toString().trim().slice(0, 160)
    : actual.nombre;
  if (!nombre) {
    throw validationError('Nombre de depósito requerido', 'DEPOSITO_NOMBRE_REQUERIDO');
  }
  const codigo = payload.codigo !== undefined
    ? ((payload.codigo || '').toString().trim().slice(0, 80) || null)
    : actual.codigo;
  const activo = payload.activo !== undefined ? (payload.activo ? 1 : 0) : (actual.activo ? 1 : 0);
  const esPrincipal = payload.es_principal !== undefined
    ? (payload.es_principal ? 1 : 0)
    : (actual.es_principal ? 1 : 0);

  const tx = db.transaction(() => {
    if (esPrincipal) {
      db.prepare('UPDATE depositos SET es_principal = 0 WHERE empresa_id = ?').run(empresaId);
    }
    db.prepare(`
      UPDATE depositos
      SET nombre = ?, codigo = ?, es_principal = ?, activo = ?, actualizado_en = datetime('now')
      WHERE id = ? AND empresa_id = ?
    `).run(nombre, codigo, esPrincipal, activo, id, empresaId);
  });

  tx();
  return getDeposito(id, empresaId);
}

// Persiste automáticamente el desglose por marca de un depósito cuando un producto
// tiene stock en ese depósito pero nunca se guardó su reparto por marca.
// Prefiere la marca descriptiva del producto (p.ej. RTC); si no, deja ''.
// Así el POS encuentra stock por marca sin que el usuario tenga que guardar a mano.
function autoPersistMarcaBreakdown({ productoId, empresaId, depositoId, total, productoMarca }) {
  try {
    if (!productoId || !depositoId) return;
    const totalNum = Number(total || 0) || 0;
    if (totalNum <= 0) return;

    const existe = db.prepare(`
      SELECT COUNT(*) AS c FROM stock_por_deposito_marca
      WHERE producto_id = ? AND deposito_id = ?
    `).get(productoId, depositoId);
    if (existe && existe.c > 0) return;

    const marca = (productoMarca || '').toString().trim();
    db.prepare(`
      INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad)
      VALUES (?, ?, ?, ?, ?)
    `).run(empresaId, productoId, depositoId, marca, totalNum);
  } catch (err) {
    console.warn('No se pudo persistir desglose por marca automáticamente:', err.message);
  }
}

module.exports = {
  listDepositos,
  getDeposito,
  createDeposito,
  updateDeposito,
  autoPersistMarcaBreakdown,
};
