const db = require('../db');
const { resolveDepositForProduct } = require('./depositosUtils');

const MAX_FIELD_LEN = 200;

function normalizarMarca(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, MAX_FIELD_LEN) : null;
}

function aplicarCreacionProducto({ empresaId, eventoUid, payload, usuarioId = null }) {
  if (!empresaId || !eventoUid || !payload || typeof payload !== 'object') {
    return { estado: 'invalido' };
  }

  return db.transaction(() => {
    const existenteAplicacion = db.prepare(`
      SELECT empresa_id, estado, detalle
      FROM sync_aplicaciones
      WHERE evento_uid = ?
    `).get(String(eventoUid));

    if (existenteAplicacion) {
      if (Number(existenteAplicacion.empresa_id) !== Number(empresaId)) {
        return { estado: 'conflicto_empresa' };
      }
      return { estado: 'duplicado', aplicacion: existenteAplicacion.estado };
    }

    const codigo = String(payload.codigo || '').trim().toUpperCase();
    const descripcion = String(payload.descripcion || '').trim();
    const precioUsd = Number(payload.precio_usd);
    const costoUsd = Number(payload.costo_usd || 0);
    const stock = Number.parseInt(payload.stock || 0, 10) || 0;
    const categoria = payload.categoria ? String(payload.categoria).trim().slice(0, MAX_FIELD_LEN) : null;
    const marca = normalizarMarca(payload.marca);
    const depositoSolicitado = Number.parseInt(payload.deposito_id, 10) || null;

    if (codigo.length < 3 || !descripcion || !Number.isFinite(precioUsd) || precioUsd <= 0 || !Number.isFinite(costoUsd) || costoUsd < 0 || stock < 0) {
      return { estado: 'invalido' };
    }

    const deposito = depositoSolicitado
      ? db.prepare('SELECT id FROM depositos WHERE id = ? AND empresa_id = ?').get(depositoSolicitado, empresaId)
      : db.prepare('SELECT id FROM depositos WHERE empresa_id = ? AND es_principal = 1 ORDER BY id LIMIT 1').get(empresaId);
    if (!deposito) return { estado: 'conflicto', detalle: 'No existe un depósito válido para la empresa' };

    const productoExistente = db.prepare('SELECT id, activo FROM productos WHERE codigo = ? AND empresa_id = ?').get(codigo, empresaId);
    if (productoExistente?.activo === 1) return { estado: 'conflicto', detalle: 'El código del producto ya existe' };

    db.prepare(`
      INSERT INTO sync_aplicaciones (empresa_id, evento_uid, tipo, entidad, estado)
      VALUES (?, ?, 'producto_creado', 'producto', 'pendiente')
    `).run(empresaId, String(eventoUid));

    let productoId;
    if (productoExistente) {
      productoId = productoExistente.id;
      db.prepare(`
        UPDATE productos
        SET descripcion = ?, precio_usd = ?, costo_usd = ?, stock = ?, categoria = ?, marca = ?, deposito_id = ?, activo = 1
        WHERE id = ? AND empresa_id = ?
      `).run(descripcion, precioUsd, costoUsd, stock, categoria, marca, deposito.id, productoId, empresaId);
    } else {
      const info = db.prepare(`
        INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, categoria, marca, empresa_id, deposito_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(codigo, descripcion, precioUsd, costoUsd, stock, categoria, marca, empresaId, deposito.id);
      productoId = info.lastInsertRowid;
    }

    db.prepare('DELETE FROM stock_por_deposito WHERE producto_id = ?').run(productoId);
    db.prepare(`
      INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
      VALUES (?, ?, ?, ?)
    `).run(empresaId, productoId, deposito.id, stock);

    db.prepare(`
      UPDATE sync_aplicaciones
      SET estado = 'aplicado', aplicado_en = datetime('now'), aplicado_por = ?, actualizado_en = datetime('now')
      WHERE empresa_id = ? AND evento_uid = ?
    `).run(usuarioId, empresaId, String(eventoUid));

    return { estado: 'aplicado', productoId, codigo };
  })();
}

function aplicarActualizacionProducto({ empresaId, eventoUid, payload, usuarioId = null }) {
  if (!empresaId || !eventoUid || !payload || typeof payload !== 'object') {
    return { estado: 'invalido' };
  }

  return db.transaction(() => {
    const existenteAplicacion = db.prepare(`
      SELECT empresa_id, estado, detalle
      FROM sync_aplicaciones
      WHERE evento_uid = ?
    `).get(String(eventoUid));

    if (existenteAplicacion) {
      if (Number(existenteAplicacion.empresa_id) !== Number(empresaId)) return { estado: 'conflicto_empresa' };
      return { estado: 'duplicado', aplicacion: existenteAplicacion.estado };
    }

    const codigoOriginal = String(payload.codigo_original || '').trim().toUpperCase();
    const codigo = String(payload.codigo || codigoOriginal).trim().toUpperCase();
    const descripcion = String(payload.descripcion || '').trim();
    const precioUsd = Number(payload.precio_usd);
    const costoUsd = Number(payload.costo_usd || 0);
    const categoria = payload.categoria ? String(payload.categoria).trim().slice(0, MAX_FIELD_LEN) : null;
    const marca = normalizarMarca(payload.marca);

    if (!codigoOriginal || codigo.length < 3 || !descripcion || !Number.isFinite(precioUsd) || precioUsd <= 0 || !Number.isFinite(costoUsd) || costoUsd < 0) {
      return { estado: 'invalido' };
    }

    const producto = db.prepare(`
      SELECT id, codigo, stock, deposito_id
      FROM productos
      WHERE codigo = ? AND empresa_id = ? AND activo = 1
    `).get(codigoOriginal, empresaId);
    if (!producto) return { estado: 'conflicto', detalle: 'El producto original ya no existe en esta empresa' };

    if (codigo !== codigoOriginal) {
      const codigoOcupado = db.prepare(`
        SELECT id FROM productos
        WHERE codigo = ? AND empresa_id = ? AND activo = 1 AND id <> ?
      `).get(codigo, empresaId, producto.id);
      if (codigoOcupado) return { estado: 'conflicto', detalle: `Ya existe otro producto con el código ${codigo}` };
    }

    const depositoSolicitado = Number.parseInt(payload.deposito_id, 10) || null;
    const deposito = depositoSolicitado
      ? db.prepare('SELECT id FROM depositos WHERE id = ? AND empresa_id = ? AND activo = 1').get(depositoSolicitado, empresaId)
      : (producto.deposito_id ? { id: producto.deposito_id } : null);
    if (depositoSolicitado && !deposito) return { estado: 'conflicto', detalle: 'No existe un depósito válido para la empresa' };

    // Nunca dejar el producto sin depósito: si no vino uno explícito y el producto
    // no tenía asignado, usar el principal de la empresa (o el de su stock).
    const depositoFinalId = deposito?.id
      || resolveDepositForProduct({ empresaId, productoId: producto.id })
      || null;

    db.prepare(`
      INSERT INTO sync_aplicaciones (empresa_id, evento_uid, tipo, entidad, estado)
      VALUES (?, ?, 'producto_actualizado', 'producto', 'pendiente')
    `).run(empresaId, String(eventoUid));

    db.prepare(`
      UPDATE productos
      SET codigo = ?, descripcion = ?, precio_usd = ?, costo_usd = ?, categoria = ?, marca = ?, deposito_id = ?
      WHERE id = ? AND empresa_id = ?
    `).run(codigo, descripcion, precioUsd, costoUsd, categoria, marca, depositoFinalId, producto.id, empresaId);

    if (depositoFinalId) {
      const stockRow = db.prepare(`
        SELECT id FROM stock_por_deposito WHERE producto_id = ? AND deposito_id = ?
      `).get(producto.id, deposito.id);
      if (!stockRow) {
        db.prepare(`
          INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
          VALUES (?, ?, ?, ?)
        `).run(empresaId, producto.id, deposito.id, producto.stock || 0);
      }
    }

    db.prepare(`
      UPDATE sync_aplicaciones
      SET estado = 'aplicado', aplicado_en = datetime('now'), aplicado_por = ?, actualizado_en = datetime('now')
      WHERE empresa_id = ? AND evento_uid = ?
    `).run(usuarioId, empresaId, String(eventoUid));

    return { estado: 'aplicado', productoId: producto.id, codigo };
  })();
}

module.exports = { aplicarCreacionProducto, aplicarActualizacionProducto };
