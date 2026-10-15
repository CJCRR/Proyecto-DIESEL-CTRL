const db = require('../db');

function aplicarAjusteStock({ empresaId, eventoUid, payload, usuarioId = null }) {
  if (!empresaId || !eventoUid || !payload || typeof payload !== 'object') {
    return { estado: 'invalido' };
  }

  return db.transaction(() => {
    const existente = db.prepare(`
      SELECT empresa_id, estado
      FROM sync_aplicaciones
      WHERE evento_uid = ?
    `).get(String(eventoUid));

    if (existente) {
      if (Number(existente.empresa_id) !== Number(empresaId)) return { estado: 'conflicto_empresa' };
      return { estado: 'duplicado', aplicacion: existente.estado };
    }

    const codigo = String(payload.codigo || '').trim().toUpperCase();
    const diferencia = Number.parseInt(payload.diferencia, 10);
    const stockBase = Number.parseInt(payload.stock_base, 10);
    const motivo = String(payload.motivo || '').trim().slice(0, 500);

    if (!codigo || !Number.isInteger(diferencia) || diferencia === 0 || !Number.isInteger(stockBase) || stockBase < 0 || !motivo) {
      return { estado: 'invalido', detalle: 'Código, diferencia, stock base y motivo son obligatorios' };
    }

    const producto = db.prepare(`
      SELECT id, codigo, stock, deposito_id, empresa_id
      FROM productos
      WHERE codigo = ? AND empresa_id = ? AND activo = 1
    `).get(codigo, empresaId);
    if (!producto) return { estado: 'conflicto', detalle: 'Producto no encontrado en esta empresa' };
    if (Number(producto.stock) !== stockBase) {
      return { estado: 'conflicto', detalle: 'El stock cambió en el servidor mientras el dispositivo estaba offline' };
    }

    const nuevoStock = stockBase + diferencia;
    if (nuevoStock < 0) return { estado: 'conflicto', detalle: 'El ajuste dejaría el stock en negativo' };

    let cantidadDeposito = null;
    if (producto.deposito_id) {
      const fila = db.prepare(`
        SELECT cantidad FROM stock_por_deposito
        WHERE producto_id = ? AND deposito_id = ?
      `).get(producto.id, producto.deposito_id);
      cantidadDeposito = Number(fila?.cantidad || 0) + diferencia;
      if (cantidadDeposito < 0) return { estado: 'conflicto', detalle: 'El ajuste dejaría negativo el stock del depósito' };
    }

    db.prepare(`
      INSERT INTO sync_aplicaciones (empresa_id, evento_uid, tipo, entidad, estado)
      VALUES (?, ?, 'ajuste_stock', 'producto', 'pendiente')
    `).run(empresaId, String(eventoUid));

    db.prepare('UPDATE productos SET stock = ? WHERE id = ? AND empresa_id = ?').run(nuevoStock, producto.id, empresaId);
    if (producto.deposito_id) {
      const fila = db.prepare(`
        SELECT id FROM stock_por_deposito
        WHERE producto_id = ? AND deposito_id = ?
      `).get(producto.id, producto.deposito_id);
      if (fila) {
        db.prepare(`
          UPDATE stock_por_deposito
          SET cantidad = ?, actualizado_en = datetime('now')
          WHERE id = ?
        `).run(cantidadDeposito, fila.id);
      } else {
        db.prepare(`
          INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
          VALUES (?, ?, ?, ?)
        `).run(empresaId, producto.id, producto.deposito_id, cantidadDeposito);
      }
    }

    db.prepare(`
      INSERT INTO ajustes_stock (producto_id, diferencia, motivo, fecha)
      VALUES (?, ?, ?, ?)
    `).run(producto.id, diferencia, motivo, new Date().toISOString());

    db.prepare(`
      UPDATE sync_aplicaciones
      SET estado = 'aplicado', aplicado_en = datetime('now'), aplicado_por = ?, actualizado_en = datetime('now')
      WHERE empresa_id = ? AND evento_uid = ?
    `).run(usuarioId, empresaId, String(eventoUid));

    return { estado: 'aplicado', productoId: producto.id, codigo, stock: nuevoStock };
  })();
}

module.exports = { aplicarAjusteStock };
