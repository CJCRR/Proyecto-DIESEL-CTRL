const db = require('../db');

function reservarAplicacionEvento({ empresaId, eventoUid, tipo, entidad }) {
  if (!empresaId || !eventoUid || !tipo || !entidad) {
    return { reservado: false, estado: 'invalido' };
  }

  const result = db.prepare(`
    INSERT OR IGNORE INTO sync_aplicaciones (empresa_id, evento_uid, tipo, entidad)
    VALUES (?, ?, ?, ?)
  `).run(empresaId, String(eventoUid), String(tipo), String(entidad));

  if (result.changes > 0) return { reservado: true, estado: 'pendiente' };

  const existente = db.prepare(`
    SELECT empresa_id, estado, detalle
    FROM sync_aplicaciones
    WHERE evento_uid = ?
  `).get(String(eventoUid));

  if (!existente || Number(existente.empresa_id) !== Number(empresaId)) {
    return { reservado: false, estado: 'conflicto_empresa' };
  }

  return { reservado: false, estado: existente.estado, detalle: existente.detalle || null };
}

function marcarAplicacionEvento({ empresaId, eventoUid, estado, aplicadoPor = null, detalle = null }) {
  const estadosValidos = new Set(['pendiente', 'aplicado', 'error']);
  if (!empresaId || !eventoUid || !estadosValidos.has(estado)) return false;

  const result = db.prepare(`
    UPDATE sync_aplicaciones
    SET estado = ?,
        actualizado_en = datetime('now'),
        aplicado_en = CASE WHEN ? = 'aplicado' THEN datetime('now') ELSE aplicado_en END,
        aplicado_por = CASE WHEN ? = 'aplicado' THEN ? ELSE aplicado_por END,
        detalle = ?
    WHERE empresa_id = ? AND evento_uid = ?
  `).run(estado, estado, estado, aplicadoPor, detalle, empresaId, String(eventoUid));

  return result.changes > 0;
}

module.exports = {
  reservarAplicacionEvento,
  marcarAplicacionEvento,
};