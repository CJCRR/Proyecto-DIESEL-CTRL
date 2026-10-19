const db = require('../db');
const logger = require('./logger');
const { reconcileComisionMensualParaFecha } = require('./pagosService');
const { resolveDepositForProduct } = require('./depositosUtils');

const MAX_ITEMS = 200;
const MAX_TEXT = 120;
const MAX_DOC = 40;
const MAX_REF = 120;
const MAX_MOTIVO = 240;

// Umbral usado para considerar una cuenta por cobrar
// como saldada aun cuando quede un pequeño residuo
// por redondeos al trabajar con tasas.
const SALDO_EPSILON = 0.01;

function safeStr(v, max) {
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, max);
}

function normalizeMarca(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim().toUpperCase();
}

function computeEstadoCuenta(row) {
  let saldo = Number(row.saldo_usd || 0);
  if (Math.abs(saldo) < SALDO_EPSILON) saldo = 0;
  const total = Number(row.total_usd || 0);
  const vencimiento = row.fecha_vencimiento ? new Date(row.fecha_vencimiento) : null;
  const hoy = new Date();
  let estado = 'pendiente';
  if (saldo <= 0.00001) estado = 'cancelado';
  else if (saldo < total) estado = 'parcial';
  if (estado !== 'cancelado' && vencimiento && vencimiento < hoy) estado = 'vencido';
  return estado;
}

function getDevolucionPolicy() {
  const row = db.prepare(`SELECT valor FROM config WHERE clave='devolucion_politica'`).get();
  const def = { habilitado: true, dias_max: 30, requiere_referencia: true, recargo_restock_pct: 0 };
  if (!row || !row.valor) return def;
  try {
    const parsed = JSON.parse(row.valor);
    return { ...def, ...(parsed || {}) };
  } catch (err) {
    return def;
  }
}

function obtenerDevueltosPrevios(ventaId) {
  const rows = db.prepare(`
    SELECT dd.producto_id, SUM(dd.cantidad) as devuelto
    FROM devolucion_detalle dd
    JOIN devoluciones d ON d.id = dd.devolucion_id
    WHERE d.venta_original_id = ?
    GROUP BY dd.producto_id
  `).all(ventaId);
  const map = new Map();
  rows.forEach(r => map.set(r.producto_id, Number(r.devuelto || 0)));
  return map;
}

function registrarDevolucion(payload = {}) {
  const {
    items,
    cliente,
    cedula = '',
    telefono = '',
    tasa_bcv,
    referencia = '',
    motivo = '',
    venta_original_id = null,
    usuario_id = null,
    empresa_id = null,
  } = payload;

  const empresaId = Number(empresa_id || 1);

  const policy = getDevolucionPolicy();
  if (!policy.habilitado) {
    const error = new Error('Las devoluciones están deshabilitadas por configuración.');
    error.tipo = 'VALIDACION';
    throw error;
  }

  if (!items || !Array.isArray(items) || !items.length) {
    const error = new Error('La devolución no contiene productos.');
    error.tipo = 'VALIDACION';
    throw error;
  }
  if (items.length > MAX_ITEMS) {
    const error = new Error('Demasiados items en la devolución.');
    error.tipo = 'VALIDACION';
    throw error;
  }
  const clienteSafe = safeStr(cliente, MAX_TEXT);
  if (!clienteSafe) {
    const error = new Error('El nombre del cliente es obligatorio.');
    error.tipo = 'VALIDACION';
    throw error;
  }
  const cedulaSafe = safeStr(cedula, MAX_DOC);
  const telefonoSafe = safeStr(telefono, MAX_DOC);
  const referenciaSafe = safeStr(referencia, MAX_REF);
  const motivoSafe = safeStr(motivo, MAX_MOTIVO);
  if (venta_original_id !== null && venta_original_id !== undefined) {
    const idNum = parseInt(venta_original_id, 10);
    if (Number.isNaN(idNum) || idNum <= 0) {
      const error = new Error('Venta original inválida.');
      error.tipo = 'VALIDACION';
      throw error;
    }
  }
  const tasa = parseFloat(tasa_bcv);
  if (!tasa || Number.isNaN(tasa) || tasa <= 0) {
    const error = new Error('Tasa BCV inválida.');
    error.tipo = 'VALIDACION';
    throw error;
  }

  const fecha = new Date().toISOString();
  let totalBs = 0;
  let totalUsd = 0;

  const tx = db.transaction(() => {
    const info = db.prepare(`
          INSERT INTO devoluciones (fecha, cliente, cliente_doc, telefono, tasa_bcv, referencia, motivo, venta_original_id, total_bs, total_usd, usuario_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
        `).run(fecha, clienteSafe, cedulaSafe, telefonoSafe, tasa, referenciaSafe, motivoSafe, venta_original_id, usuario_id);

    const devId = info.lastInsertRowid;

    let originalDetalles = [];
    let devueltosPrevios = new Map();
    let ventaOriginal = null;
    let devueltosPosteriores = null;
    let esDevolucionTotal = false;
    if (venta_original_id) {
      ventaOriginal = db.prepare('SELECT id, fecha FROM ventas WHERE id = ?').get(venta_original_id);
      if (!ventaOriginal) {
        const error = new Error('VENTA_ORIGINAL_NO_ENCONTRADA');
        error.tipo = 'VALIDACION';
        throw error;
      }
      if (policy && policy.dias_max && policy.dias_max > 0) {
        const diffDias = (new Date(fecha).getTime() - new Date(ventaOriginal.fecha).getTime()) / 86400000;
        if (diffDias > policy.dias_max) {
          const error = new Error(`La devolución supera el límite de ${policy.dias_max} días`);
          error.tipo = 'LIMITE_DIAS';
          throw error;
        }
      }
      originalDetalles = db.prepare('SELECT producto_id, cantidad, precio_usd, subtotal_bs, deposito_id, marca FROM venta_detalle WHERE venta_id = ?').all(venta_original_id);
      devueltosPrevios = obtenerDevueltosPrevios(venta_original_id);
      devueltosPosteriores = new Map(devueltosPrevios);
    }

    const selectProducto = db.prepare('SELECT id, precio_usd, stock, deposito_id, empresa_id, marca FROM productos WHERE codigo = ? AND empresa_id = ?');
    const selectStockDep = db.prepare(`
      SELECT cantidad FROM stock_por_deposito
      WHERE producto_id = ? AND deposito_id = ?
    `);
    const upsertStockDep = {
      suma: db.prepare(`
        UPDATE stock_por_deposito
        SET cantidad = cantidad + ?, actualizado_en = datetime('now')
        WHERE producto_id = ? AND deposito_id = ?
      `),
      insert: db.prepare(`
        INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
        VALUES (?, ?, ?, ?)
      `),
    };
    const selectStockDepMarca = db.prepare(`
      SELECT cantidad FROM stock_por_deposito_marca
      WHERE producto_id = ? AND deposito_id = ? AND marca = ?
    `);
    const updateStockDepMarcaAdd = db.prepare(`
      UPDATE stock_por_deposito_marca
      SET cantidad = cantidad + ?, actualizado_en = datetime('now')
      WHERE producto_id = ? AND deposito_id = ? AND marca = ?
    `);
    const insertStockDepMarca = db.prepare(`
      INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad)
      VALUES (?, ?, ?, ?, ?)
    `);
    const updateProdStock = db.prepare('UPDATE productos SET stock = ? WHERE id = ?');

    for (const item of items) {
      const codigo = safeStr(item.codigo, 64);
      const cantidad = Math.abs(parseInt(item.cantidad, 10));
      if (!codigo || !cantidad || Number.isNaN(cantidad) || cantidad <= 0 || cantidad > 100000) {
        const error = new Error('Producto o cantidad inválida en la devolución');
        error.tipo = 'VALIDACION';
        throw error;
      }
      const producto = selectProducto.get(codigo, empresaId);
      if (!producto) {
        const error = new Error(`El producto ${codigo} no existe`);
        error.tipo = 'VALIDACION';
        throw error;
      }

      if (venta_original_id) {
        const orig = originalDetalles.find(o => o.producto_id === producto.id);
        if (!orig) {
          const error = new Error(`El producto ${codigo} no pertenece a la venta original`);
          error.tipo = 'VALIDACION';
          throw error;
        }
        const yaDev = devueltosPrevios.get(producto.id) || 0;
        if (cantidad + yaDev > orig.cantidad) {
          const error = new Error(`Cantidad a devolver de ${codigo} excede lo vendido (vendido ${orig.cantidad}, devuelto ${yaDev})`);
          error.tipo = 'VALIDACION';
          throw error;
        }
        if (devueltosPosteriores) {
          devueltosPosteriores.set(producto.id, yaDev + cantidad);
        }
      }

      const detalleOriginal = venta_original_id
        ? originalDetalles.find(o => o.producto_id === producto.id)
        : null;

      const basePrecioUsd = (detalleOriginal && detalleOriginal.precio_usd != null)
        ? detalleOriginal.precio_usd
        : (producto.precio_usd || 0);

      const subtotalUsd = basePrecioUsd * cantidad;
      const subtotalBs = (detalleOriginal && detalleOriginal.subtotal_bs)
        ? (detalleOriginal.subtotal_bs / (detalleOriginal.cantidad || 1)) * cantidad
        : subtotalUsd * tasa;

      totalUsd += subtotalUsd;
      totalBs += subtotalBs;

      db.prepare(`
          INSERT INTO devolucion_detalle (devolucion_id, producto_id, cantidad, precio_usd, subtotal_bs)
          VALUES (?, ?, ?, ?, ?)
        `).run(devId, producto.id, cantidad, producto.precio_usd || 0, subtotalBs);

      // Aumentar stock total y en el depósito correspondiente
      const nuevoStockTotal = (producto.stock || 0) + cantidad;
      updateProdStock.run(nuevoStockTotal, producto.id);

      let depositoId = producto.deposito_id;
      // Si la devolución está asociada a una venta original y tenemos el depósito
      // de esa venta para este producto, devolver al mismo depósito.
      if (detalleOriginal && detalleOriginal.deposito_id) {
        depositoId = detalleOriginal.deposito_id;
      }
      if (!depositoId) {
        // Producto sin depósito asignado: usar el principal (o el de su stock)
        // para no perder la mercancía devuelta y dejar el producto consistente.
        depositoId = resolveDepositForProduct({ empresaId, productoId: producto.id });
        if (depositoId) {
          db.prepare('UPDATE productos SET deposito_id = ? WHERE id = ? AND deposito_id IS NULL')
            .run(depositoId, producto.id);
        }
      }
      if (depositoId) {
        const rowDep = selectStockDep.get(producto.id, depositoId);
        if (rowDep) {
          upsertStockDep.suma.run(cantidad, producto.id, depositoId);
        } else {
          upsertStockDep.insert.run(producto.empresa_id || empresaId || null, producto.id, depositoId, cantidad);
        }

        // Actualizar también el desglose por marca dentro del depósito.
        // Usar la marca con la que se vendió originalmente esta línea si está disponible.
        const marcaOrigen = detalleOriginal && detalleOriginal.marca
          ? detalleOriginal.marca
          : (producto.marca || '');
        const marcaNorm = normalizeMarca(marcaOrigen);
        if (marcaNorm) {
          const rowDepMarca = selectStockDepMarca.get(producto.id, depositoId, marcaNorm);
          if (rowDepMarca) {
            updateStockDepMarcaAdd.run(cantidad, producto.id, depositoId, marcaNorm);
          } else {
            insertStockDepMarca.run(producto.empresa_id || empresaId || null, producto.id, depositoId, marcaNorm, cantidad);
          }
        }
      }
    }

    // Determinar si, luego de esta devolución, todos los productos
    // de la venta quedaron completamente devueltos.
    if (venta_original_id && devueltosPosteriores) {
      if (originalDetalles.length > 0) {
        esDevolucionTotal = originalDetalles.every((orig) => {
          const devAcum = devueltosPosteriores.get(orig.producto_id) || 0;
          return devAcum >= orig.cantidad;
        });
      }
    }

    db.prepare('UPDATE devoluciones SET total_bs = ?, total_usd = ? WHERE id = ?').run(totalBs, totalUsd, devId);

    // Si la devolución está asociada a una venta original que fue a crédito,
    // ajustar la(s) cuenta(s) por cobrar correspondiente(s).
    if (venta_original_id) {
      const cuentas = db.prepare('SELECT * FROM cuentas_cobrar WHERE venta_id = ?').all(venta_original_id);
      if (cuentas && cuentas.length) {
        if (esDevolucionTotal) {
          // Si la devolución cubre el 100% de los productos de la venta,
          // eliminar completamente las cuentas por cobrar asociadas para
          // que no aparezcan en el módulo de cobranzas.
          const deletePagosByCuenta = db.prepare('DELETE FROM pagos_cc WHERE cuenta_id = ?');
          const deleteCuenta = db.prepare('DELETE FROM cuentas_cobrar WHERE id = ?');
          for (const c of cuentas) {
            deletePagosByCuenta.run(c.id);
            deleteCuenta.run(c.id);
          }
        } else {
          // Devolución parcial: solo ajustar montos y estado.
          for (const c of cuentas) {
            const saldoActual = Number(c.saldo_usd || 0);
            const totalActual = Number(c.total_usd || 0);

            let nuevoSaldo = saldoActual - totalUsd;
            let nuevoTotal = totalActual - totalUsd;

            if (Math.abs(nuevoSaldo) < SALDO_EPSILON) nuevoSaldo = 0;
            if (nuevoSaldo < 0) nuevoSaldo = 0;
            if (nuevoTotal < 0) nuevoTotal = 0;

            const estado = computeEstadoCuenta({
              ...c,
              saldo_usd: nuevoSaldo,
              total_usd: nuevoTotal,
            });

            db.prepare('UPDATE cuentas_cobrar SET total_usd = ?, saldo_usd = ?, estado = ?, actualizado_en = ? WHERE id = ?')
              .run(nuevoTotal, nuevoSaldo, estado, fecha, c.id);
          }
        }
      }
    }
    return devId;
  });

  const devolucionId = tx();
  if (venta_original_id) {
    try {
      const ventaAfectada = db.prepare('SELECT usuario_id, fecha FROM ventas WHERE id = ?').get(venta_original_id);
      if (ventaAfectada && ventaAfectada.usuario_id && ventaAfectada.fecha) {
        reconcileComisionMensualParaFecha({
          empresaId,
          usuarioId: ventaAfectada.usuario_id,
          fecha: ventaAfectada.fecha,
        });
      }
    } catch (syncErr) {
      logger.warn('No se pudo reconciliar comisión mensual tras registrar devolución', {
        message: syncErr.message,
        stack: syncErr.stack,
        empresa_id: empresaId,
        venta_original_id,
      });
    }
  }
  return { devolucionId, total_bs: totalBs, total_usd: totalUsd };
}

function getHistorialDevoluciones(query = {}) {
  const { cliente = '', cedula = '', limit = 10, desde = '', hasta = '', empresaId = null } = query;
  const lim = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 100);
  const where = [];
  const params = [];
  if (cliente) { where.push('d.cliente LIKE ?'); params.push(`%${cliente}%`); }
  if (cedula) { where.push('d.cliente_doc LIKE ?'); params.push(`%${cedula}%`); }
  if (desde) { where.push("date(d.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(d.fecha) <= date(?)"); params.push(hasta); }
  if (empresaId != null) {
    where.push('u.empresa_id = ?');
    params.push(empresaId);
  }
  const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = db.prepare(`
      SELECT d.id, d.fecha, d.cliente, d.cliente_doc, d.referencia, d.motivo,
             d.total_bs, d.total_usd, d.venta_original_id,
             CASE
               WHEN v.id IS NOT NULL THEN (
                 SELECT COUNT(*)
                 FROM ventas v2
                 JOIN usuarios u2 ON u2.id = v2.usuario_id
                 WHERE u2.empresa_id = u.empresa_id AND v2.id <= v.id
               )
               ELSE NULL
             END AS venta_nro_emp
      FROM devoluciones d
      LEFT JOIN ventas v ON v.id = d.venta_original_id
      LEFT JOIN usuarios u ON u.id = v.usuario_id
      ${whereSQL}
      ORDER BY d.fecha DESC
      LIMIT ?
    `).all(...params, lim);

  return rows;
}

function getDevolucionConDetalles(id, empresaId = null) {
  const params = [id];
  const whereExtra = [];

  if (empresaId != null) {
    whereExtra.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    params.push(empresaId);
  }

  const whereSQL = whereExtra.length ? ' AND ' + whereExtra.join(' AND ') : '';

  const devolucion = db.prepare(`
    SELECT d.*, v.fecha AS venta_fecha
    FROM devoluciones d
    LEFT JOIN ventas v ON v.id = d.venta_original_id
    WHERE d.id = ?${whereSQL}
  `).get(...params);

  if (!devolucion) return null;

  const detalles = db.prepare(`
    SELECT p.codigo, p.descripcion, dd.cantidad, dd.precio_usd, dd.subtotal_bs
    FROM devolucion_detalle dd
    JOIN productos p ON p.id = dd.producto_id
    WHERE dd.devolucion_id = ?
  `).all(id);

  let venta = null;
  if (devolucion.venta_original_id) {
    venta = db.prepare(`
      SELECT v.id, v.fecha, v.cliente, v.vendedor, v.metodo_pago, v.referencia,
             v.total_bs, v.total_bs_iva, v.total_usd_iva, v.tasa_bcv
      FROM ventas v
      WHERE v.id = ?
    `).get(devolucion.venta_original_id);
  }

  return { devolucion, detalles, venta };
}

module.exports = {
  registrarDevolucion,
  getHistorialDevoluciones,
  getDevolucionConDetalles,
};
