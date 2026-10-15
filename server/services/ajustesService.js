const db = require('../db');
const { validationError } = require('./validationUtils');
const XLSX = require('xlsx');
const logger = require('./logger');
const { getVentasRango, getTopClientes, getRentabilidadCategorias } = require('./reportesService');
const { listCompras } = require('./comprasService');
const { listCuentas } = require('./cobranzasService');
const { listProveedores } = require('./proveedoresService');
const { appendEmpresaIdFilter } = require('./empresaUtils');
// @ts-check

// ===== AJUSTES DE STOCK =====

const MAX_MOTIVO = 400;

function insertAlerta(tipo, mensaje, dataObj = {}) {
  try {
    const empresaId = dataObj && dataObj.empresa_id ? Number(dataObj.empresa_id) : null;
    db.prepare('INSERT INTO alertas (empresa_id, tipo, mensaje, data, leido, creado_en) VALUES (?, ?, ?, ?, 0, datetime(\'now\'))')
      .run(Number.isFinite(empresaId) ? empresaId : null, tipo, mensaje, JSON.stringify(dataObj || {}));
  } catch (err) {
    logger.warn('No se pudo insertar alerta', err.message);
  }
}

function safeStr(v, max) {
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, max);
}

function parseFechaLocal(iso) {
  if (!iso) return null;
  const raw = String(iso).trim();
  const simpleMatch = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const d = simpleMatch
    ? (() => {
        const [y, m, day] = raw.split('-').map(Number);
        return new Date(y, m - 1, day);
      })()
    : new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  d.setHours(0, 0, 0, 0);
  return d;
}

function buildInClause(values = []) {
  return values.map(() => '?').join(', ');
}

function selectRowsByProductIds(table, columns, productIds, extraWhere = '', extraParams = []) {
  if (!Array.isArray(productIds) || !productIds.length) return [];
  const sql = `SELECT ${columns} FROM ${table} WHERE producto_id IN (${buildInClause(productIds)})${extraWhere ? ` AND ${extraWhere}` : ''}`;
  return db.prepare(sql).all(...productIds, ...extraParams);
}

function countRowsByProductIds(table, productIds, extraWhere = '', extraParams = []) {
  if (!Array.isArray(productIds) || !productIds.length) return 0;
  const sql = `SELECT COUNT(*) AS c FROM ${table} WHERE producto_id IN (${buildInClause(productIds)})${extraWhere ? ` AND ${extraWhere}` : ''}`;
  const row = db.prepare(sql).get(...productIds, ...extraParams);
  return Number(row && row.c || 0) || 0;
}

function countAuditoriaByEntidadIds(entidadIds, empresaId) {
  if (!Array.isArray(entidadIds) || !entidadIds.length) return 0;
  const sql = `
    SELECT COUNT(*) AS c
    FROM auditoria
    WHERE empresa_id = ?
      AND entidad = 'producto'
      AND entidad_id IN (${buildInClause(entidadIds)})
  `;
  const row = db.prepare(sql).get(empresaId, ...entidadIds);
  return Number(row && row.c || 0) || 0;
}

function hasSplitProductHistory(productIds, empresaId) {
  return countRowsByProductIds('compra_detalle', productIds) > 0
    || countRowsByProductIds('venta_detalle', productIds) > 0
    || countRowsByProductIds('devolucion_detalle', productIds) > 0
    || countRowsByProductIds('ajustes_stock', productIds) > 0
    || countRowsByProductIds('presupuesto_detalle', productIds) > 0
    || countRowsByProductIds('movimientos_deposito', productIds, 'empresa_id = ?', [empresaId]) > 0
    || countAuditoriaByEntidadIds(productIds, empresaId) > 0;
}

function consolidateDuplicateProductGroup(activeProduct, siblingProducts, empresaId) {
  const siblingIds = siblingProducts.map((product) => Number(product.id)).filter((id) => Number.isFinite(id) && id > 0);
  if (!activeProduct || !siblingIds.length) {
    return { stockTotal: Number(activeProduct && activeProduct.stock || 0) || 0 };
  }

  const allIds = [Number(activeProduct.id), ...siblingIds];
  const stockRows = selectRowsByProductIds('stock_por_deposito', 'producto_id, deposito_id, cantidad', allIds);
  const stockMarcaRows = selectRowsByProductIds('stock_por_deposito_marca', 'producto_id, deposito_id, marca, cantidad', allIds);

  const stockByDeposito = new Map();
  stockRows.forEach((row) => {
    const depositoId = Number(row && row.deposito_id || 0) || 0;
    if (!depositoId) return;
    stockByDeposito.set(depositoId, (stockByDeposito.get(depositoId) || 0) + (Number(row && row.cantidad || 0) || 0));
  });

  const stockMarcaByKey = new Map();
  stockMarcaRows.forEach((row) => {
    const depositoId = Number(row && row.deposito_id || 0) || 0;
    const marca = safeStr(row && row.marca, 120).toUpperCase();
    if (!depositoId || !marca) return;
    const key = `${depositoId}::${marca}`;
    stockMarcaByKey.set(key, (stockMarcaByKey.get(key) || 0) + (Number(row && row.cantidad || 0) || 0));
  });

  const siblingStockRows = stockRows.filter((row) => Number(row && row.producto_id || 0) !== Number(activeProduct.id));
  const siblingStockMarcaRows = stockMarcaRows.filter((row) => Number(row && row.producto_id || 0) !== Number(activeProduct.id));
  const siblingStoredStock = siblingProducts.reduce((acc, product) => acc + (Number(product && product.stock || 0) || 0), 0);
  const hasSplitHistory = hasSplitProductHistory(siblingIds, empresaId);
  const needsConsolidation = siblingStockRows.length > 0 || siblingStockMarcaRows.length > 0 || siblingStoredStock !== 0 || hasSplitHistory;
  const stockTotal = Array.from(stockByDeposito.values()).reduce((acc, qty) => acc + (Number(qty || 0) || 0), 0);

  if (!needsConsolidation) {
    return {
      stockTotal,
      stockRows,
      needsConsolidation: false,
      hasAnyStockRows: stockRows.length > 0,
    };
  }

  db.prepare(`DELETE FROM stock_por_deposito WHERE producto_id IN (${buildInClause(allIds)})`).run(...allIds);
  Array.from(stockByDeposito.entries()).forEach(([depositoId, cantidad]) => {
    db.prepare(`
      INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
      VALUES (?, ?, ?, ?)
    `).run(empresaId, activeProduct.id, depositoId, cantidad);
  });

  db.prepare(`DELETE FROM stock_por_deposito_marca WHERE producto_id IN (${buildInClause(allIds)})`).run(...allIds);
  Array.from(stockMarcaByKey.entries()).forEach(([key, cantidad]) => {
    const [depositoId, marca] = key.split('::');
    db.prepare(`
      INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad)
      VALUES (?, ?, ?, ?, ?)
    `).run(empresaId, activeProduct.id, Number(depositoId), marca, cantidad);
  });

  ['compra_detalle', 'venta_detalle', 'devolucion_detalle', 'ajustes_stock', 'presupuesto_detalle'].forEach((table) => {
    db.prepare(`UPDATE ${table} SET producto_id = ? WHERE producto_id IN (${buildInClause(siblingIds)})`).run(activeProduct.id, ...siblingIds);
  });
  db.prepare(`UPDATE movimientos_deposito SET producto_id = ? WHERE empresa_id = ? AND producto_id IN (${buildInClause(siblingIds)})`).run(activeProduct.id, empresaId, ...siblingIds);
  db.prepare(`UPDATE auditoria SET entidad_id = ? WHERE empresa_id = ? AND entidad = 'producto' AND entidad_id IN (${buildInClause(siblingIds)})`).run(activeProduct.id, empresaId, ...siblingIds);
  db.prepare(`UPDATE productos SET stock = 0 WHERE id IN (${buildInClause(siblingIds)})`).run(...siblingIds);

  return {
    stockTotal,
    stockRows,
    needsConsolidation: true,
    hasAnyStockRows: stockRows.length > 0,
  };
}

/**
 * Aplica un ajuste de stock puntual sobre un producto identificado por código.
 * Registra el movimiento en `ajustes_stock` y genera una alerta cuando el
 * stock resultante queda en cero o negativo.
 *
 * @param {{codigo:string,diferencia:number|string,motivo:string}} payload
 * @throws {Error} Cuando faltan datos o el resultado dejaría el stock en negativo.
 */
function ajustarStock(payload = {}) {
  const { codigo, diferencia, motivo, empresa_id } = payload;
  const diff = parseInt(diferencia);

  if (!codigo || Number.isNaN(diff) || diff === 0 || !motivo) {
    throw validationError('Datos inválidos. Se requiere código, diferencia distinta de 0 y motivo.', 'AJUSTE_DATOS_INVALIDOS');
  }

  db.transaction(() => {
    const producto = db.prepare('SELECT id, stock, codigo, deposito_id, empresa_id FROM productos WHERE codigo = ? AND empresa_id = ?').get(codigo, empresa_id);

    if (!producto) throw new Error('PRODUCTO_NO_ENCONTRADO');

    const nuevoStock = producto.stock + diff;
    if (nuevoStock < 0) throw new Error('STOCK_NEGATIVO');
    const depositoId = producto.deposito_id;

    db.prepare('UPDATE productos SET stock = ? WHERE id = ?').run(nuevoStock, producto.id);
    if (nuevoStock <= 0) {
      insertAlerta('stock', `Stock agotado: ${producto.codigo || codigo}`, {
        codigo: producto.codigo || codigo,
        nuevoStock,
        empresa_id: producto.empresa_id,
      });
    }

    // Ajustar también existencias en el depósito asignado (si aplica)
    if (depositoId) {
      const rowDep = db.prepare(`
        SELECT cantidad FROM stock_por_deposito
        WHERE producto_id = ? AND deposito_id = ?
      `).get(producto.id, depositoId);
      const cantidadActual = rowDep ? Number(rowDep.cantidad || 0) : 0;
      const nuevaCantDep = cantidadActual + diff;
      if (nuevaCantDep < 0) throw new Error('STOCK_NEGATIVO');

      if (rowDep) {
        db.prepare(`
          UPDATE stock_por_deposito
          SET cantidad = ?, actualizado_en = datetime('now')
          WHERE producto_id = ? AND deposito_id = ?
        `).run(nuevaCantDep, producto.id, depositoId);
      } else {
        db.prepare(`
          INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
          VALUES (?, ?, ?, ?)
        `).run(producto.empresa_id || 1, producto.id, depositoId, nuevaCantDep);
      }
    }

    const motivoSafe = safeStr(motivo, MAX_MOTIVO);
    db.prepare(`
                INSERT INTO ajustes_stock (producto_id, diferencia, motivo, fecha)
                VALUES (?, ?, ?, ?)
            `).run(producto.id, diff, motivoSafe, new Date().toISOString());
  })();
}

/**
 * Lista los últimos ajustes de stock aplicados.
 *
 * Siempre que sea posible, filtra por empresa usando la relación con
 * productos. Esto evita que una empresa vea ajustes de otra.
 *
 * @param {number} [limit]
 * @param {string} [codigo]
 * @param {number|null} [empresaId]
 * @returns {Array<{id:number,producto_id:number|null,codigo:string|null,descripcion:string|null,diferencia:number,motivo:string,fecha:string}>}
 */
function listarAjustes(limit = 100, codigo, empresaId) {
  const params = [];
  const whereParts = [];

  appendEmpresaIdFilter(whereParts, params, { alias: 'p', empresaId });

  if (codigo) {
    whereParts.push('p.codigo = ?');
    params.push(codigo);
  }

  const where = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

  params.push(limit);

  return db.prepare(`
      SELECT a.id, a.producto_id, p.codigo, p.descripcion, a.diferencia, a.motivo, a.fecha
      FROM ajustes_stock a
      LEFT JOIN productos p ON p.id = a.producto_id
      ${where}
      ORDER BY a.fecha DESC
      LIMIT ?
    `).all(...params);
}

// ===== RECONCILIACIÓN DE INVENTARIO =====

/**
 * Analiza o aplica una reconciliación de `productos.stock` a partir de
 * `stock_por_deposito` para una empresa.
 *
 * @param {number|null|undefined} empresaId
 * @param {{applyUpdates?: boolean}} [options]
 * @returns {{empresa_id:number,totalProductos:number,actualizados:number,candidatosActualizacion:number,negativos:Array, sinStockPorDeposito:Array, mismatches:Array}}
 */
function analizarReconciliacionStockEmpresa(empresaId, options = {}) {
  const eid = Number(empresaId || 1);
  const applyUpdates = options && options.applyUpdates === true;
  if (!Number.isFinite(eid) || eid <= 0) {
    throw new Error('empresaId inválido para reconciliar stock');
  }

  const resultado = {
    empresa_id: eid,
    totalProductos: 0,
    actualizados: 0,
    candidatosActualizacion: 0,
    duplicadosConsolidados: 0,
    negativos: [],
    sinStockPorDeposito: [],
    mismatches: [],
  };

  db.transaction(() => {
    const productos = db.prepare(`
      SELECT id, codigo, stock, activo
      FROM productos
      WHERE empresa_id = ?
      ORDER BY upper(codigo) ASC, activo DESC, id ASC
    `).all(eid);

    resultado.totalProductos = productos.length;
    const stmtUpdate = db.prepare('UPDATE productos SET stock = ? WHERE id = ?');

    const productosPorCodigo = new Map();
    productos.forEach((prod) => {
      const codigo = safeStr(prod && prod.codigo, 120).toUpperCase();
      if (!codigo) return;
      const current = productosPorCodigo.get(codigo) || [];
      current.push(prod);
      productosPorCodigo.set(codigo, current);
    });

    productosPorCodigo.forEach((group, codigo) => {
      if (!Array.isArray(group) || !group.length) return;

      const productoActivo = group.find((prod) => Number(prod && prod.activo || 0) === 1) || group[0];
      const siblings = group.filter((prod) => Number(prod && prod.id || 0) !== Number(productoActivo.id));
      const stockActual = Number(productoActivo && productoActivo.stock || 0) || 0;

      let consolidation = null;
      if (applyUpdates && siblings.length) {
        consolidation = consolidateDuplicateProductGroup(productoActivo, siblings, eid);
        if (consolidation && consolidation.needsConsolidation) {
          resultado.duplicadosConsolidados += 1;
        }
      }

      const productIdsForRead = [Number(productoActivo.id), ...siblings.map((prod) => Number(prod.id)).filter((id) => Number.isFinite(id) && id > 0)];
      const stockRows = applyUpdates && consolidation
        ? (Array.isArray(consolidation.stockRows) ? consolidation.stockRows : [])
        : selectRowsByProductIds('stock_por_deposito', 'producto_id, deposito_id, cantidad', productIdsForRead);
      const hasAnyStockRows = applyUpdates && consolidation
        ? !!consolidation.hasAnyStockRows
        : stockRows.length > 0;
      const totalDep = applyUpdates && consolidation
        ? Number(consolidation.stockTotal || 0) || 0
        : stockRows.reduce((acc, row) => acc + (Number(row && row.cantidad || 0) || 0), 0);
      const hasSiblingStockRows = siblings.length > 0 && stockRows.some((row) => Number(row && row.producto_id || 0) !== Number(productoActivo.id));
      const hasSplitHistory = siblings.length > 0 && hasSplitProductHistory(siblings.map((prod) => Number(prod.id)), eid);
      const siblingStoredStock = siblings.reduce((acc, prod) => acc + (Number(prod && prod.stock || 0) || 0), 0);
      const needsConsolidation = hasSiblingStockRows || siblingStoredStock !== 0 || hasSplitHistory;

      if (!hasAnyStockRows) {
        if (stockActual !== 0 || siblingStoredStock !== 0) {
          resultado.sinStockPorDeposito.push({ codigo, stock_actual: stockActual, stock_duplicados: siblingStoredStock || 0 });
        }
        return;
      }

      if (totalDep < 0) {
        resultado.negativos.push({ codigo, stock_por_deposito: totalDep });
      }

      if (totalDep !== stockActual || needsConsolidation) {
        resultado.mismatches.push({
          producto_id: productoActivo.id,
          codigo,
          stock_anterior: stockActual,
          stock_nuevo: totalDep,
        });
        resultado.candidatosActualizacion += 1;
        if (applyUpdates) {
          stmtUpdate.run(totalDep, productoActivo.id);
          resultado.actualizados += 1;
        }
      }
    });
  })();

  return resultado;
}

/**
 * Recalcula `productos.stock` a partir de `stock_por_deposito` para una empresa.
 * Solo actualiza productos que tienen al menos un registro en stock_por_deposito,
 * tratando esa tabla como fuente de la verdad. Para productos sin filas en
 * stock_por_deposito no modifica el stock y los reporta como anomalía.
 *
 * @param {number|null|undefined} empresaId
 * @returns {{empresa_id:number,totalProductos:number,actualizados:number,candidatosActualizacion:number,negativos:Array, sinStockPorDeposito:Array, mismatches:Array}}
 */
function reconciliarStockEmpresa(empresaId) {
  return analizarReconciliacionStockEmpresa(empresaId, { applyUpdates: true });
}

// ===== UTILIDADES DE CONFIG =====

function getConfig(clave, def = null) {
  const row = db.prepare(`SELECT valor FROM config WHERE clave = ?`).get(clave);
  if (!row || row.valor === undefined || row.valor === null) return def;
  return row.valor;
}

function setConfig(clave, valor, fecha = new Date().toISOString()) {
  db.prepare(`INSERT INTO config (clave, valor, actualizado_en) VALUES (?, ?, ?)
              ON CONFLICT(clave) DO UPDATE SET valor=excluded.valor, actualizado_en=excluded.actualizado_en`)
    .run(clave, String(valor), fecha);
}

function buildTasaKey(empresaId) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (Number.isFinite(eid) && eid > 0) {
    return `tasa_bcv:empresa:${eid}`;
  }
  return 'tasa_bcv';
}

function getConfigJSON(clave, defObj = {}) {
  const raw = getConfig(clave, null);
  if (!raw) return defObj;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : defObj;
  } catch (err) {
    return defObj;
  }
}

function formatUsdMonto(value) {
  const amount = Number(value || 0) || 0;
  try {
    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch (_err) {
    return amount.toFixed(2);
  }
}

function formatFechaPagoNotificacion(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'Sin fecha';

  const simpleMatch = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = simpleMatch
    ? (() => {
        const [year, month, day] = raw.split('-').map(Number);
        return new Date(year, month - 1, day, 12, 0, 0, 0);
      })()
    : new Date(raw);

  if (Number.isNaN(date.getTime())) {
    return raw;
  }

  try {
    return date.toLocaleString('es-VE', {
      dateStyle: 'short',
      timeStyle: simpleMatch ? undefined : 'short',
    });
  } catch (_err) {
    return raw;
  }
}

function getWhatsappAdminTargets() {
  const raw = getConfig('whatsapp_admin_notificaciones', '')
    || process.env.WHATSAPP_ADMIN_NOTIFY_TO
    || process.env.WHATSAPP_ADMIN_PHONE
    || '';

  return String(raw)
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function buildPagoLicenciaAdminMessage(context = {}) {
  const empresa = context.empresa || {};
  const pago = context.pago || {};
  const usuario = context.usuario || {};
  const empresaNombre = safeStr(empresa.nombre, 120) || `Empresa #${empresa.id || pago.empresa_id || 'N/D'}`;
  const empresaCodigo = safeStr(empresa.codigo, 60);
  const tipo = safeStr(pago.tipo, 40) || 'No especificado';
  const referencia = safeStr(pago.referencia, 120) || 'Sin referencia';
  const plan = safeStr(empresa.plan, 80) || 'Sin plan';
  const usuarioLabel = safeStr(usuario.nombre, 120) || safeStr(usuario.username, 120) || 'Portal empresa';
  const monto = `$${formatUsdMonto(pago.monto_usd)}`;
  const fecha = formatFechaPagoNotificacion(pago.fecha);
  const notas = safeStr(pago.notas, 220);
  const codigoLine = empresaCodigo ? ` (${empresaCodigo})` : '';

  return [
    'Nuevo pago de licencia pendiente.',
    `Empresa: ${empresaNombre}${codigoLine}`,
    `Monto: ${monto}`,
    `Fecha: ${fecha}`,
    `Tipo: ${tipo}`,
    `Referencia: ${referencia}`,
    `Plan: ${plan}`,
    `Usuario: ${usuarioLabel}`,
    notas ? `Notas: ${notas}` : null,
    'Revisa el panel Empresas (Master) para validarlo.',
  ].filter(Boolean).join('\n');
}

function registrarAlertaYWhatsappPagoLicencia(context = {}) {
  const empresa = context.empresa || {};
  const pago = context.pago || {};
  const usuario = context.usuario || {};
  const empresaNombre = safeStr(empresa.nombre, 120) || `Empresa #${empresa.id || pago.empresa_id || 'N/D'}`;
  const monto = `$${formatUsdMonto(pago.monto_usd)}`;
  const mensaje = `${empresaNombre} reportó un pago de licencia por ${monto}.`;

  insertAlerta('licencia_pago_pendiente', mensaje, {
    pago_id: pago.id || null,
    empresa_id: empresa.id || pago.empresa_id || null,
    empresa_nombre: empresaNombre,
    empresa_codigo: safeStr(empresa.codigo, 60) || null,
    plan: safeStr(empresa.plan, 80) || null,
    monto_usd: Number(pago.monto_usd || 0) || 0,
    fecha_pago: pago.fecha || null,
    referencia: safeStr(pago.referencia, 120) || null,
    tipo: safeStr(pago.tipo, 40) || null,
    estado: safeStr(pago.estado, 20) || 'pendiente',
    usuario_id: usuario && usuario.id ? Number(usuario.id) : null,
    usuario_nombre: safeStr(usuario.nombre, 120) || safeStr(usuario.username, 120) || null,
    origen: safeStr(pago.origen, 40) || 'portal-empresa',
    panel_path: `/pages/admin-empresas.html?focus=${encodeURIComponent(String(empresa.id || pago.empresa_id || ''))}`,
  });

  const targets = getWhatsappAdminTargets();
  if (!targets.length) {
    return;
  }

  let sendMessage;
  try {
    ({ sendMessage } = require('./whatsappService'));
  } catch (err) {
    logger.warn('No se pudo cargar whatsappService para notificar pago de licencia', { message: err.message });
    return;
  }

  if (typeof sendMessage !== 'function') {
    logger.warn('whatsappService no expone sendMessage para notificar pago de licencia');
    return;
  }

  const text = buildPagoLicenciaAdminMessage(context);
  targets.forEach((target) => {
    Promise.resolve(sendMessage(target, text)).catch((err) => {
      logger.warn('No se pudo enviar WhatsApp de pago de licencia', {
        to: target,
        message: err.message,
      });
    });
  });
}

// ===== PAGOS DE LICENCIA DESDE PORTAL DE EMPRESA =====

function registrarSolicitudPagoLicencia(empresaId, usuario, payload = {}) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (!Number.isFinite(eid) || eid <= 0) {
    throw validationError('Empresa inválida para registrar pago', 'PAGO_LIC_EMPRESA_INVALIDA');
  }

  let { fecha_pago, monto_usd, referencia, tipo, comprobante_url, notas } = payload;

  const fecha = safeStr(fecha_pago || new Date().toISOString(), 40) || new Date().toISOString();
  const montoNum = Number(monto_usd);
  if (!Number.isFinite(montoNum) || montoNum <= 0) {
    throw validationError('El monto del pago debe ser un número mayor a 0', 'PAGO_LIC_MONTO_INVALIDO');
  }

  referencia = safeStr(referencia, 120) || null;
  tipo = safeStr(tipo, 40) || null;
  comprobante_url = safeStr(comprobante_url, 400) || null;
  notas = safeStr(notas, 400) || null;

  const info = db.prepare(`
      INSERT INTO pagos_licencia (empresa_id, fecha, monto_usd, moneda, referencia, descripcion, origen, estado, usuario_id, tipo, comprobante_url, notas)
      VALUES (?, ?, ?, 'USD', ?, ?, ?, 'pendiente', ?, ?, ?, ?)
    `).run(
    eid,
    fecha,
    montoNum,
    referencia,
    'Pago enviado desde el portal de la empresa',
    'portal-empresa',
    usuario && usuario.id ? usuario.id : null,
    tipo,
    comprobante_url,
    notas,
  );

  const pago = db.prepare(`
      SELECT id, empresa_id, fecha, monto_usd, moneda, referencia, descripcion, origen, estado, tipo, comprobante_url, notas, usuario_id
      FROM pagos_licencia
      WHERE id = ?
    `).get(info.lastInsertRowid);

  const empresa = db.prepare(`
      SELECT id, nombre, codigo, plan, monto_mensual
      FROM empresas
      WHERE id = ?
    `).get(eid) || { id: eid };

  registrarAlertaYWhatsappPagoLicencia({
    empresa,
    pago,
    usuario,
  });

  return pago;
}

function listarPagosLicenciaEmpresa(empresaId, filtros = {}) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (!Number.isFinite(eid) || eid <= 0) {
    return [];
  }

  const { estado } = filtros || {};
  const params = [eid];
  let where = 'WHERE empresa_id = ?';
  if (estado && typeof estado === 'string') {
    where += ' AND estado = ?';
    params.push(estado);
  }

  return db.prepare(`
      SELECT id, empresa_id, fecha, monto_usd, moneda, referencia, descripcion, origen, estado, tipo, comprobante_url, notas, usuario_id
      FROM pagos_licencia
      ${where}
      ORDER BY date(fecha) DESC, id DESC
    `).all(...params);
}

function actualizarEstadoPagoLicencia(empresaId, pagoId, nuevoEstado, opciones = {}) {
  const eid = empresaId != null ? Number(empresaId) : null;
  const pid = pagoId != null ? Number(pagoId) : null;
  if (!Number.isFinite(eid) || eid <= 0 || !Number.isFinite(pid) || pid <= 0) {
    throw validationError('Identificadores inválidos para actualizar pago', 'PAGO_LIC_IDS_INVALIDOS');
  }

  const estado = String(nuevoEstado || '').trim().toLowerCase();
  if (!estado || !['pendiente', 'aplicado', 'rechazado'].includes(estado)) {
    throw validationError('Estado de pago inválido', 'PAGO_LIC_ESTADO_INVALIDO');
  }

  const { meses_pagados } = opciones || {};

  return db.transaction(() => {
    const pago = db.prepare(`
        SELECT * FROM pagos_licencia
        WHERE id = ? AND empresa_id = ?
      `).get(pid, eid);
    if (!pago) {
      throw validationError('Pago de licencia no encontrado para esta empresa', 'PAGO_LIC_NO_ENCONTRADO');
    }

    db.prepare('UPDATE pagos_licencia SET estado = ? WHERE id = ?').run(estado, pid);

    // Si se marca como aplicado, opcionalmente actualizar ciclo de cobro de la empresa
    if (estado === 'aplicado') {
      const empresa = db.prepare('SELECT * FROM empresas WHERE id = ?').get(eid);
      if (empresa) {
        const meses = Number.isFinite(Number(meses_pagados)) && Number(meses_pagados) > 0
          ? Number(meses_pagados)
          : 1;
        const fechaPago = pago.fecha || new Date().toISOString();
        const baseDate = parseFechaLocal(fechaPago);
        if (baseDate) {
          const proximo = new Date(baseDate.getTime());
          proximo.setMonth(proximo.getMonth() + meses);
          const y = proximo.getFullYear();
          const m = String(proximo.getMonth() + 1).padStart(2, '0');
          const d = String(proximo.getDate()).padStart(2, '0');
          const proximoStr = `${y}-${m}-${d}`;

          db.prepare(`
              UPDATE empresas
              SET ultimo_pago_en = ?, proximo_cobro = ?, estado = 'activa', actualizado_en = datetime('now')
              WHERE id = ?
            `).run(fechaPago, proximoStr, eid);
        }
      }
    }

    return db.prepare(`
        SELECT id, empresa_id, fecha, monto_usd, moneda, referencia, descripcion, origen, estado, tipo, comprobante_url, notas, usuario_id
        FROM pagos_licencia
        WHERE id = ?
      `).get(pid);
  })();
}

// ===== RESUMEN DE PLAN POR EMPRESA =====

function obtenerResumenPlanEmpresa(empresaId) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (!Number.isFinite(eid) || eid <= 0) {
    return { empresa: null, pagos: [] };
  }

  const empresa = db.prepare(`
      SELECT id, nombre, codigo, estado, plan, monto_mensual, fecha_alta, fecha_corte, dias_gracia,
             ultimo_pago_en, proximo_cobro
      FROM empresas
      WHERE id = ?
    `).get(eid) || null;

  const pagosRaw = db.prepare(`
      SELECT id, empresa_id, fecha, monto_usd, moneda, referencia, descripcion, origen, estado, tipo, comprobante_url, notas, usuario_id
      FROM pagos_licencia
      WHERE empresa_id = ?
      ORDER BY date(fecha) DESC, id DESC
      LIMIT 5
    `).all(eid);

  let pagos = pagosRaw;

  // Fallback suave: si todavía no hay historial en pagos_licencia, sintetizar
  // un registro básico usando ultimo_pago_en y monto_mensual para que el
  // panel "Plan y pagos" nunca se vea vacío cuando ya existe al menos un pago.
  if ((!pagos || pagos.length === 0) && empresa && empresa.ultimo_pago_en) {
    const monto = Number(empresa.monto_mensual || 0) || 0;
    pagos = [
      {
        id: null,
        empresa_id: empresa.id,
        fecha: empresa.ultimo_pago_en,
        monto_usd: monto,
        moneda: 'USD',
        referencia: null,
        descripcion: empresa.plan ? `Pago plan ${empresa.plan}` : 'Último pago registrado',
        origen: 'empresa_meta',
        estado: 'aplicado',
        tipo: null,
        comprobante_url: null,
        notas: null,
        usuario_id: null,
      },
    ];
  }

  return {
    empresa,
    pagos,
  };
}

function actualizarPlanEmpresa(empresaId, payload = {}) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (!Number.isFinite(eid) || eid <= 0) {
    throw validationError('Empresa inválida para actualizar plan', 'PLAN_EMPRESA_INVALIDA');
  }

  const plan = String(payload.plan || '').trim();
  const monto = Number(payload.monto_mensual);
  if (!plan) {
    throw validationError('El nombre del plan es requerido', 'PLAN_NOMBRE_REQUERIDO');
  }
  if (!Number.isFinite(monto) || monto <= 0) {
    throw validationError('El monto mensual debe ser mayor a 0', 'PLAN_MONTO_INVALIDO');
  }

  const update = db.prepare(`
    UPDATE empresas
    SET plan = ?, monto_mensual = ?, actualizado_en = datetime('now')
    WHERE id = ?
  `);
  update.run(plan, monto, eid);

  return db.prepare(`
    SELECT id, nombre, codigo, estado, plan, monto_mensual, fecha_alta, fecha_corte, dias_gracia,
           ultimo_pago_en, proximo_cobro
    FROM empresas
    WHERE id = ?
  `).get(eid);
}

// ===== BRANDING GLOBAL DEL PANEL (SUPERADMIN) =====

const DEFAULT_APP_BRANDING = {
  titulo: 'DIESEL CTRL',
  drawer_nombre: 'Diesel Ctrl',
};

function obtenerBrandingGlobal() {
  const branding = getConfigJSON('app_branding', DEFAULT_APP_BRANDING) || {};
  const titulo = (branding.titulo || DEFAULT_APP_BRANDING.titulo).toString().trim().slice(0, 80) || DEFAULT_APP_BRANDING.titulo;
  const drawerNombreBase = (branding.drawer_nombre || branding.titulo || DEFAULT_APP_BRANDING.drawer_nombre);
  const drawer_nombre = drawerNombreBase.toString().trim().slice(0, 80) || titulo || DEFAULT_APP_BRANDING.drawer_nombre;
  return { titulo, drawer_nombre };
}

function guardarBrandingGlobal(payload = {}) {
  const rawTitulo = (payload.titulo || DEFAULT_APP_BRANDING.titulo);
  const titulo = rawTitulo.toString().trim().slice(0, 80) || DEFAULT_APP_BRANDING.titulo;
  const rawDrawer = payload.drawer_nombre || titulo || DEFAULT_APP_BRANDING.drawer_nombre;
  const drawer_nombre = rawDrawer.toString().trim().slice(0, 80) || titulo || DEFAULT_APP_BRANDING.drawer_nombre;

  const obj = { titulo, drawer_nombre };
  const now = new Date().toISOString();
  setConfig('app_branding', JSON.stringify(obj), now);

  return { ok: true, branding: obj };
}

// ===== TASA BCV =====

/**
 * Obtiene la última tasa BCV guardada en la configuración.
 *
 * Si se pasa `empresaId`, intenta primero leer una clave específica
 * por empresa (`tasa_bcv:empresa:<id>`). Si no existe, usa la clave
 * global `tasa_bcv` como fallback para mantener compatibilidad.
 *
 * @param {number|null|undefined} [empresaId]
 * @returns {import('../types').TasaBcvInfo}
 */
function obtenerTasaBcv(empresaId) {
  const key = buildTasaKey(empresaId);

  let row = db.prepare(`SELECT valor, actualizado_en FROM config WHERE clave = ?`).get(key);

  // Fallback a clave global histórica si no hay valor por empresa
  if (!row && key !== 'tasa_bcv') {
    row = db.prepare(`SELECT valor, actualizado_en FROM config WHERE clave = 'tasa_bcv'`).get();
  }

  const valor = parseFloat(row?.valor ?? '1') || 1;
  return { tasa_bcv: valor, actualizado_en: row?.actualizado_en || null };
}

/**
 * Guarda una nueva tasa BCV manualmente.
 *
 * Cuando hay `empresaId`, persiste la tasa en una clave específica por
 * empresa para que cada empresa tenga su propia tasa independiente.
 * Sin `empresaId`, usa la clave global `tasa_bcv` (modo legado/tests).
 *
 * @param {number} tasa
 * @param {number|null|undefined} [empresaId]
 * @returns {import('../types').TasaBcvInfo}
 */
function guardarTasaBcv(tasa, empresaId) {
  const now = new Date().toISOString();
  const key = buildTasaKey(empresaId);
  setConfig(key, tasa, now);
  return { ok: true, tasa_bcv: tasa, actualizado_en: now };
}

/**
 * Guarda la tasa BCV global y la replica en todas las empresas existentes.
 *
 * Esto permite que Superadmin empuje una tasa general del día para todo el
 * sistema. Luego, cada empresa puede volver a sobrescribir su propia tasa
 * usando el flujo normal por empresa cuando lo necesite.
 *
 * @param {number} tasa
 * @returns {{ok:true,tasa_bcv:number,actualizado_en:string,empresas_actualizadas:number}}
 */
function guardarTasaBcvGeneral(tasa) {
  const rate = Number(tasa);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw validationError('Tasa inválida', 'TASA_BCV_INVALIDA');
  }

  const now = new Date().toISOString();

  db.transaction(() => {
    setConfig('tasa_bcv', rate, now);

    const empresasRows = db.prepare('SELECT id FROM empresas').all();
    for (const row of empresasRows) {
      const eid = Number(row && row.id);
      if (!Number.isFinite(eid) || eid <= 0) continue;
      setConfig(buildTasaKey(eid), rate, now);
    }
  })();

  const totalEmpresas = db.prepare('SELECT COUNT(*) AS total FROM empresas').get();
  return {
    ok: true,
    tasa_bcv: rate,
    actualizado_en: now,
    empresas_actualizadas: Number(totalEmpresas && totalEmpresas.total) || 0,
  };
}

/**
 * Busca automáticamente la tasa BCV del día y la replica a todas las empresas.
 *
 * @returns {Promise<{ok:boolean,tasa_bcv:number,actualizado_en?:string,empresas_actualizadas?:number,error?:string}>}
 */
async function actualizarTasaBcvGeneralAutomatica() {
  const result = await actualizarTasaBcvAutomatica();
  const tasa = Number(result && result.tasa_bcv);

  if (!result || result.ok !== true || !Number.isFinite(tasa) || tasa <= 0) {
    return {
      ok: false,
      tasa_bcv: Number.isFinite(tasa) && tasa > 0 ? tasa : 1,
      error: (result && result.error) || 'No fue posible obtener la tasa automática',
    };
  }

  const synced = guardarTasaBcvGeneral(tasa);
  return {
    ...synced,
    ok: true,
  };
}

/**
 * Intenta actualizar la tasa BCV consultando varias fuentes externas.
 * Nunca lanza error: devuelve un objeto con `ok=false` y la tasa previa
 * si no se pudo actualizar.
 *
 * @param {number|null|undefined} [empresaId]
 * @returns {Promise<import('../types').TasaBcvInfo>}
 */
async function actualizarTasaBcvAutomatica(empresaId) {
  const https = require('https');
  const bcvAgent = new https.Agent({ rejectUnauthorized: false });

  function parseRateCandidate(raw) {
    if (raw === null || raw === undefined) return NaN;
    const text = String(raw).trim();
    if (!text) return NaN;
    if (text.includes(',')) {
      return parseFloat(text.replace(/\./g, '').replace(',', '.'));
    }
    return parseFloat(text.replace(/[^0-9.]/g, ''));
  }

  async function fetchJSON(url) {
    return new Promise((resolve, reject) => {
      https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (resp) => {
        let data = '';
        resp.on('data', chunk => { data += chunk; });
        resp.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });
  }

  async function fetchHTML(url, options = {}) {
    return new Promise((resolve, reject) => {
      https.get(url, {
        agent: options.allowInsecureTls ? bcvAgent : undefined,
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'es-VE,es;q=0.9,en;q=0.8' },
      }, (resp) => {
        let data = '';
        resp.on('data', chunk => { data += chunk; });
        resp.on('end', () => resolve(data));
      }).on('error', reject);
    });
  }

  try {
    let tasa = null;

    // 1) Scrape BCV oficial
    try {
      // El sitio oficial del BCV está respondiendo con una cadena TLS que Node
      // no valida correctamente en algunos entornos. Limitamos esta tolerancia
      // solo a esta consulta pública de lectura.
      const html = await fetchHTML('https://www.bcv.org.ve/', { allowInsecureTls: true });
      const patterns = [
        /dollar-04_2\.png[\s\S]{0,250}?strong[^>]*>\s*([0-9.,]{4,24})\s*<\/strong>/i,
        /<span>\s*USD\s*<\/span>[\s\S]{0,180}?strong[^>]*>\s*([0-9.,]{4,24})\s*<\/strong>/i,
        /USD\s*<\/span>[\s\S]{0,180}?([0-9.,]{4,24})[\s\S]{0,120}?Fecha Valor/i,
        /USD\s+([0-9.,]{4,24})\s*Fecha Valor/i,
      ];
      for (const re of patterns) {
        const m = html.match(re);
        if (m && m[1]) {
          tasa = parseRateCandidate(m[1]);
          if (!Number.isNaN(tasa) && tasa > 0) break;
        }
      }
    } catch (e) {
      // ignorar errores de scrape
    }

    // 2) API comunitaria
    if (!tasa || Number.isNaN(tasa)) {
      try {
        const j = await fetchJSON('https://pydolarve.org/api/v1/dollar?page=bcv');
        tasa = parseRateCandidate(j?.monitors?.bcv?.price || j?.bcv?.price || j?.price || j?.promedio || j?.[0]?.price);
      } catch (e) {}
    }

    // 3) Otra API comunitaria
    if (!tasa || Number.isNaN(tasa)) {
      try {
        const j2 = await fetchJSON('https://pydolarvenezuela-api.vercel.app/api/v1/dollar');
        tasa = parseRateCandidate(j2?.bcv?.price || j2?.BCV?.promedio || j2?.BCV?.price);
      } catch (e) {}
    }

    // 4) Fallback USD->VES promedio
    if (!tasa || Number.isNaN(tasa)) {
      try {
        const j3 = await fetchJSON('https://api.exchangerate.host/latest?base=USD&symbols=VES');
        tasa = parseRateCandidate(j3?.rates?.VES);
      } catch (e) {}
    }

    const key = buildTasaKey(empresaId);
    const previa = parseFloat(getConfig(key, '1')) || 1;
    if (!tasa || Number.isNaN(tasa) || tasa <= 0) {
      return { ok: false, tasa_bcv: previa, error: 'No fue posible obtener la tasa automáticamente' };
    }

    const now = new Date().toISOString();
    setConfig(key, tasa, now);
    return { ok: true, tasa_bcv: tasa, previa, actualizado_en: now };
  } catch (err) {
    console.error('Error actualizando tasa:', err.message);
    const key = buildTasaKey(empresaId);
    const previa = parseFloat(getConfig(key, '1')) || 1;
    return { ok: false, tasa_bcv: previa, error: 'Error actualizando tasa' };
  }
}

// ===== BORRADO DE DATOS TRANSACCIONALES =====

/**
 * Borra datos transaccionales (ventas, devoluciones, cuentas por cobrar,
 * pagos, inventario, métricas, etc.).
 *
 * - Si `empresaId` es null/undefined: purge GLOBAL (todas las empresas),
 *   pensado para entornos de prueba/demo controlados.
 * - Si `empresaId` es un número válido: solo borra datos asociados a esa
 *   empresa, respetando la integridad referencial y sin tocar secuencias
 *   globales ni tablas puramente globales.
 *
 * @param {number|null|undefined} empresaId
 */
function purgeTransactionalData(empresaId) {
  const hasEmpresaScope = empresaId !== null && empresaId !== undefined;

  // Purge GLOBAL (compatibilidad y uso muy controlado)
  if (!hasEmpresaScope) {
    db.transaction(() => {
      // Primero tablas de detalle que dependen de cabeceras y productos
      db.prepare('DELETE FROM devolucion_detalle').run();
      db.prepare('DELETE FROM devoluciones').run();
      db.prepare('DELETE FROM venta_detalle').run();
      db.prepare('DELETE FROM pagos_cc').run();
      db.prepare('DELETE FROM cuentas_cobrar').run();
      db.prepare('DELETE FROM presupuesto_detalle').run();
      db.prepare('DELETE FROM compra_detalle').run();

      // Luego cabeceras de movimientos comerciales
      db.prepare('DELETE FROM ventas').run();
      db.prepare('DELETE FROM presupuestos').run();
      db.prepare('DELETE FROM compras').run();

      // Ajustes, métricas y colas de sync
      db.prepare('DELETE FROM ajustes_stock').run();
      db.prepare('DELETE FROM empresa_metricas_diarias').run();
      db.prepare('DELETE FROM sync_outbox').run();
      db.prepare('DELETE FROM sync_inbox').run();

      // Finalmente inventario y alertas relacionadas
      db.prepare('DELETE FROM productos').run();
      db.prepare('DELETE FROM alertas').run();

      const hasSeq = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'")
        .get();
      if (hasSeq) {
        db.prepare(`DELETE FROM sqlite_sequence WHERE name IN (
            'devolucion_detalle','devoluciones','venta_detalle','pagos_cc','cuentas_cobrar',
            'presupuesto_detalle','presupuestos','compra_detalle','compras',
            'ajustes_stock','empresa_metricas_diarias','sync_outbox','sync_inbox',
            'productos','alertas'
          )`).run();
      }
    })();
    return;
  }

  const empresaIdNum = Number(empresaId);
  if (!Number.isFinite(empresaIdNum) || empresaIdNum <= 0) {
    throw new Error('empresaId inválido para purgeTransactionalData');
  }

  // Purge SOLO de la empresa indicada
  db.transaction(() => {
    const eid = empresaIdNum;

    // === DETALLES LIGADOS A VENTAS/DEVOLUCIONES ===

    // Detalle de ventas de usuarios de la empresa
    db.prepare(`
      DELETE FROM venta_detalle
      WHERE venta_id IN (
        SELECT v.id
        FROM ventas v
        JOIN usuarios u ON u.id = v.usuario_id
        WHERE u.empresa_id = ?
      )
    `).run(eid);

    // Detalle de devoluciones cuya venta original pertenece a la empresa
    db.prepare(`
      DELETE FROM devolucion_detalle
      WHERE devolucion_id IN (
        SELECT d.id
        FROM devoluciones d
        WHERE EXISTS (
          SELECT 1
          FROM ventas v
          JOIN usuarios u ON u.id = v.usuario_id
          WHERE v.id = d.venta_original_id AND u.empresa_id = ?
        )
      )
    `).run(eid);

    // Devoluciones ligadas a ventas de la empresa
    db.prepare(`
      DELETE FROM devoluciones
      WHERE EXISTS (
        SELECT 1
        FROM ventas v
        JOIN usuarios u ON u.id = v.usuario_id
        WHERE v.id = devoluciones.venta_original_id AND u.empresa_id = ?
      )
    `).run(eid);

    // === CUENTAS POR COBRAR Y PAGOS LIGADOS A VENTAS DE LA EMPRESA ===

    db.prepare(`
      DELETE FROM pagos_cc
      WHERE cuenta_id IN (
        SELECT cc.id
        FROM cuentas_cobrar cc
        JOIN ventas v ON v.id = cc.venta_id
        JOIN usuarios u ON u.id = v.usuario_id
        WHERE u.empresa_id = ?
      )
    `).run(eid);

    db.prepare(`
      DELETE FROM cuentas_cobrar
      WHERE venta_id IN (
        SELECT v.id
        FROM ventas v
        JOIN usuarios u ON u.id = v.usuario_id
        WHERE u.empresa_id = ?
      )
    `).run(eid);

    // Cabeceras de ventas de usuarios de la empresa
    db.prepare(`
      DELETE FROM ventas
      WHERE EXISTS (
        SELECT 1 FROM usuarios u
        WHERE u.id = ventas.usuario_id AND u.empresa_id = ?
      )
    `).run(eid);

    // === PRESUPUESTOS Y COMPRAS (tienen empresa_id directo) ===

    db.prepare(`
      DELETE FROM presupuesto_detalle
      WHERE presupuesto_id IN (
        SELECT id FROM presupuestos WHERE empresa_id = ?
      )
    `).run(eid);

    db.prepare('DELETE FROM presupuestos WHERE empresa_id = ?').run(eid);

    db.prepare(`
      DELETE FROM compra_detalle
      WHERE compra_id IN (
        SELECT id FROM compras WHERE empresa_id = ?
      )
    `).run(eid);

    db.prepare('DELETE FROM compras WHERE empresa_id = ?').run(eid);

    // === AJUSTES DE STOCK LIGADOS A PRODUCTOS DE LA EMPRESA ===

    db.prepare(`
      DELETE FROM ajustes_stock
      WHERE producto_id IN (
        SELECT id FROM productos WHERE empresa_id = ?
      )
    `).run(eid);

    // === MÉTRICAS Y SYNC POR EMPRESA ===

    db.prepare('DELETE FROM empresa_metricas_diarias WHERE empresa_id = ?').run(eid);
    db.prepare('DELETE FROM sync_outbox WHERE empresa_id = ?').run(eid);
    db.prepare('DELETE FROM sync_inbox WHERE empresa_id = ?').run(eid);

    // === INVENTARIO (PRODUCTOS) DE LA EMPRESA ===

    db.prepare('DELETE FROM productos WHERE empresa_id = ?').run(eid);

    // Nota: NO tocamos alertas ni sqlite_sequence aquí para no afectar
    // a otras empresas ni a IDs ya existentes.
  })();
}

// ===== STOCK MÍNIMO =====

/**
 * Lee la configuración de stock mínimo global para alertas de inventario.
 * @returns {{stock_minimo:number}}
 */
function obtenerStockMinimo() {
  const v = parseInt(getConfig('stock_minimo', '3')) || 3;
  return { stock_minimo: v };
}

/**
 * Actualiza el valor de stock mínimo global.
 * @param {number} n
 * @returns {{ok:true,stock_minimo:number}}
 */
function guardarStockMinimo(n) {
  setConfig('stock_minimo', n);
  return { ok: true, stock_minimo: n };
}

// ===== CONFIG GENERAL =====

/** @type {import('../types').EmpresaConfig} */
const DEFAULT_EMPRESA = {
  nombre: 'Diesel CTRL',
  logo_url: '',
  color_primario: '#2563eb',
  color_secundario: '#0f172a',
  color_acento: '#f97316',
  permitir_anular_venta: false,
  whatsapp_ia_activa: true,
  whatsapp_ia_auto_presupuesto: true,
  whatsapp_numero_bot: '',
  whatsapp_numero_admin: '',
  whatsapp_session: 'default',
  // Redondeo opcional de niveles de precio a múltiplos de 5
  precio_redondeo_0_5: false,
  // Umbral mínimo de precio base (USD) para aplicar el redondeo
  precio_redondeo_umbral: 0,
};

/** @type {import('../types').DescuentoVolumen[]} */
const DEFAULT_DESCUENTOS_VOLUMEN = [];

/** @type {import('../types').DevolucionConfig} */
const DEFAULT_DEVOLUCION = {
  habilitado: true,
  dias_max: 30,
  requiere_referencia: true,
  recargo_restock_pct: 0,
};

/** @type {import('../types').NotaConfig} */
const DEFAULT_NOTA = {
  header_logo_url: '',
  brand_logos: [],
  rif: '',
  telefonos: '',
  ubicacion: '',
  direccion_general: '',
  encabezado_texto: '¡Tu Proveedor de Confianza!',
  terminos:
    'LOS BIENES AQUÍ FACTURADOS ESTÁN EXENTOS DEL PAGO DEL I.V.A. SEGÚN ART. 18#10 DE LA LEY DEL IMPUESTO AL VALOR AGREGADO Y ART. 19 DEL REGLAMENTO DE LEY.',
  pie: 'Total a Pagar:',
  pie_usd: 'Total USD',
  pie_bs: 'Total Bs',
  iva_pct: 0,
   igtf_pct: 0,
  resaltar_color: '#fff59d',
  layout: 'compact',
};

/**
 * Devuelve la configuración general combinada para empresa, descuentos,
 * política de devolución y nota de entrega.
 *
 * Si se pasa `empresaId`, primero intenta leer claves con scope de empresa
 * (por ejemplo `empresa_config:empresa:5`). Si no existen, usa las claves
 * globales como base y aplica los valores por defecto.
 *
 * @param {number|null|undefined} [empresaId]
 * @returns {import('../types').ConfigGeneral}
 */
function obtenerConfigGeneral(empresaId) {
  const empresaBase = getConfigJSON('empresa_config', DEFAULT_EMPRESA);
  const descuentosBase = getConfigJSON('descuentos_volumen', DEFAULT_DESCUENTOS_VOLUMEN);
  const devolucionBase = getConfigJSON('devolucion_politica', DEFAULT_DEVOLUCION);
  const notaBase = getConfigJSON('nota_config', DEFAULT_NOTA);

  const suffix = empresaId ? `:empresa:${empresaId}` : '';

  const empresa = suffix
    ? getConfigJSON(`empresa_config${suffix}`, empresaBase)
    : empresaBase;
  if (empresaId) {
    const whatsappRow = db.prepare(`
      SELECT whatsapp_ia_activa, whatsapp_ia_auto_presupuesto,
             whatsapp_numero_bot, whatsapp_numero_admin, whatsapp_session
      FROM empresas
      WHERE id = ?
    `).get(empresaId);
    if (whatsappRow) {
      Object.assign(empresa, {
        whatsapp_ia_activa: whatsappRow.whatsapp_ia_activa !== 0,
        whatsapp_ia_auto_presupuesto: whatsappRow.whatsapp_ia_auto_presupuesto !== 0,
        whatsapp_numero_bot: whatsappRow.whatsapp_numero_bot || '',
        whatsapp_numero_admin: whatsappRow.whatsapp_numero_admin || '',
        whatsapp_session: whatsappRow.whatsapp_session || 'default',
      });
    }
  }
  const descuentos = suffix
    ? getConfigJSON(`descuentos_volumen${suffix}`, descuentosBase)
    : descuentosBase;
  const devolucion = suffix
    ? getConfigJSON(`devolucion_politica${suffix}`, devolucionBase)
    : devolucionBase;
  const nota = suffix
    ? getConfigJSON(`nota_config${suffix}`, notaBase)
    : notaBase;

  return { empresa, descuentos_volumen: descuentos, devolucion, nota };
}

/**
 * Normaliza y guarda la configuración general (empresa, descuentos por volumen,
 * política de devoluciones y diseño de nota) en la tabla `config`.
 *
 * Si se pasa `empresaId`, los valores se guardan con scope de empresa
 * (por ejemplo `empresa_config:empresa:5`), sin tocar las claves globales.
 *
 * @param {Partial<import('../types').ConfigGeneral>} payload
 * @param {number|null|undefined} [empresaId]
 * @returns {{ok:true} & import('../types').ConfigGeneral}
 */
function guardarConfigGeneral(payload = {}, empresaId) {
  const { empresa = {}, descuentos_volumen = [], devolucion = {}, nota = {} } = payload;

  let nombreEmpresa = (empresa.nombre || '').toString().slice(0, 120);
  if ((!nombreEmpresa || nombreEmpresa === 'EMPRESA') && typeof nota === 'object' && nota && nota.empresa_nombre) {
    nombreEmpresa = nota.empresa_nombre.toString().slice(0, 120);
  }
  if ((!nombreEmpresa || nombreEmpresa === 'EMPRESA') && typeof nota === 'object' && nota && nota.nombre) {
    nombreEmpresa = nota.nombre.toString().slice(0, 120);
  }
  if (!nombreEmpresa) nombreEmpresa = 'EMPRESA';

  const safeEmpresa = {
    nombre: nombreEmpresa,
    logo_url: (empresa.logo_url || '').toString().slice(0, 500),
    color_primario: empresa.color_primario || DEFAULT_EMPRESA.color_primario,
    color_secundario: empresa.color_secundario || DEFAULT_EMPRESA.color_secundario,
    color_acento: empresa.color_acento || DEFAULT_EMPRESA.color_acento,
    permitir_anular_venta: empresa.permitir_anular_venta === true
      || empresa.permitir_anular_venta === 1
      || empresa.permitir_anular_venta === '1'
      || empresa.permitir_anular_venta === 'true',
    whatsapp_ia_activa: empresa.whatsapp_ia_activa !== false
      && empresa.whatsapp_ia_activa !== 0
      && empresa.whatsapp_ia_activa !== '0',
    whatsapp_ia_auto_presupuesto: empresa.whatsapp_ia_auto_presupuesto !== false
      && empresa.whatsapp_ia_auto_presupuesto !== 0
      && empresa.whatsapp_ia_auto_presupuesto !== '0',
    whatsapp_numero_bot: (empresa.whatsapp_numero_bot || '').toString().replace(/\D/g, '').slice(0, 20),
    whatsapp_numero_admin: (empresa.whatsapp_numero_admin || '').toString().replace(/\D/g, '').slice(0, 20),
    whatsapp_session: (empresa.whatsapp_session || 'default').toString().trim().slice(0, 80) || 'default',
    rif: (empresa.rif || '').toString().slice(0, 120),
    telefonos: (empresa.telefonos || '').toString().slice(0, 200),
    ubicacion: (empresa.ubicacion || '').toString().slice(0, 240),
    precio1_nombre: (empresa.precio1_nombre || '').toString().slice(0, 60),
    precio1_pct: Math.max(0, Math.min(1000, parseFloat(empresa.precio1_pct) || 0)),
    precio2_nombre: (empresa.precio2_nombre || '').toString().slice(0, 60),
    precio2_pct: Math.max(0, Math.min(1000, parseFloat(empresa.precio2_pct) || 0)),
    precio3_nombre: (empresa.precio3_nombre || '').toString().slice(0, 60),
    precio3_pct: Math.max(0, Math.min(1000, parseFloat(empresa.precio3_pct) || 0)),
    precio_redondeo_0_5: !!empresa.precio_redondeo_0_5,
    precio_redondeo_umbral: Math.max(0, parseFloat(empresa.precio_redondeo_umbral) || 0),
  };

  const safeDescuentos = Array.isArray(descuentos_volumen)
    ? descuentos_volumen
        .map((t) => ({
          min_qty: Math.max(1, parseInt(t.min_qty, 10) || 0),
          descuento_pct: Math.max(0, Math.min(100, parseFloat(t.descuento_pct) || 0)),
        }))
        .filter((t) => t.min_qty > 0 && t.descuento_pct > 0)
        .sort((a, b) => a.min_qty - b.min_qty)
    : DEFAULT_DESCUENTOS_VOLUMEN;

  const safeDevolucion = {
    habilitado: !!devolucion.habilitado,
    dias_max: Math.max(0, parseInt(devolucion.dias_max, 10) || DEFAULT_DEVOLUCION.dias_max),
    requiere_referencia: devolucion.requiere_referencia !== false,
    recargo_restock_pct: Math.max(0, Math.min(100, parseFloat(devolucion.recargo_restock_pct) || 0)),
  };

  const safeNota = {
    header_logo_url: (nota.header_logo_url || '').toString().slice(0, 500),
    brand_logos: Array.isArray(nota.brand_logos)
      ? nota.brand_logos.slice(0, 8).map((u) => (u || '').toString().slice(0, 500))
      : [],
    rif: (nota.rif || '').toString().slice(0, 120),
    telefonos: (nota.telefonos || '').toString().slice(0, 200),
    ubicacion: (nota.ubicacion || '').toString().slice(0, 240),
    direccion_general: (nota.direccion_general || '').toString().slice(0, 240),
    encabezado_texto: (nota.encabezado_texto || DEFAULT_NOTA.encabezado_texto).toString().slice(0, 200),
    terminos: (nota.terminos || DEFAULT_NOTA.terminos).toString().slice(0, 800),
    pie: (nota.pie || DEFAULT_NOTA.pie).toString().slice(0, 120),
    pie_usd: (nota.pie_usd || DEFAULT_NOTA.pie_usd).toString().slice(0, 60),
    pie_bs: (nota.pie_bs || DEFAULT_NOTA.pie_bs).toString().slice(0, 60),
    iva_pct: Math.max(0, Math.min(100, parseFloat(nota.iva_pct) || 0)),
    igtf_pct: Math.max(0, Math.min(100, parseFloat(nota.igtf_pct) || 0)),
    resaltar_color: (nota.resaltar_color || DEFAULT_NOTA.resaltar_color).toString().slice(0, 20),
    layout: ['compact', 'standard'].includes(nota.layout) ? nota.layout : DEFAULT_NOTA.layout,
  };

  const now = new Date().toISOString();
  const suffix = empresaId ? `:empresa:${empresaId}` : '';

  setConfig(`empresa_config${suffix}`, JSON.stringify(safeEmpresa), now);
  setConfig(`descuentos_volumen${suffix}`, JSON.stringify(safeDescuentos), now);
  setConfig(`devolucion_politica${suffix}`, JSON.stringify(safeDevolucion), now);
  setConfig(`nota_config${suffix}`, JSON.stringify(safeNota), now);

  if (empresaId) {
    db.prepare(`
      UPDATE empresas
      SET whatsapp_ia_activa = ?,
          whatsapp_ia_auto_presupuesto = ?,
          whatsapp_numero_bot = ?,
          whatsapp_numero_admin = ?,
          whatsapp_session = ?,
          actualizado_en = ?
      WHERE id = ?
    `).run(
      safeEmpresa.whatsapp_ia_activa ? 1 : 0,
      safeEmpresa.whatsapp_ia_auto_presupuesto ? 1 : 0,
      safeEmpresa.whatsapp_numero_bot,
      safeEmpresa.whatsapp_numero_admin,
      safeEmpresa.whatsapp_session,
      now,
      empresaId,
    );
  }

  return {
    ok: true,
    empresa: safeEmpresa,
    descuentos_volumen: safeDescuentos,
    devolucion: safeDevolucion,
    nota: safeNota,
  };
}

// ===== EXPORTACIÓN DE DATOS A XLSX =====

function buildSheetFromRows(rows, headerMap) {
  const cols = Object.entries(headerMap);
  const data = (rows || []).map((row) => {
    const out = {};
    for (const [key, def] of cols) {
      const header = def && def.header ? def.header : key;
      const transform = def && typeof def.transform === 'function' ? def.transform : null;
      const val = row[key];
      out[header] = transform ? transform(val, row) : val;
    }
    return out;
  });
  return XLSX.utils.json_to_sheet(data);
}

/**
 * Genera un archivo XLSX con múltiples hojas según los tipos solicitados.
 *
 * Tipos soportados: ventas, compras, creditos, proveedores,
 * clientes, inventario, rentabilidad.
 *
 * @param {number|null} empresaId
 * @param {{desde?:string,hasta?:string,tipos?:string[]|string}} opts
 * @returns {{buffer:Buffer, filename:string}}
 */
function exportarDatosEmpresa(empresaId, opts = {}) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (!Number.isFinite(eid) || eid <= 0) {
    throw validationError('Empresa inválida para exportación de datos', 'EXPORT_EMPRESA_INVALIDA');
  }

  const { desde, hasta } = opts || {};
  let tiposRaw = opts.tipos;
  if (!tiposRaw) {
    tiposRaw = [];
  }
  if (typeof tiposRaw === 'string') {
    tiposRaw = tiposRaw.split(',');
  }
  const tiposSet = new Set(
    Array.isArray(tiposRaw)
      ? tiposRaw
          .map((t) => String(t || '').toLowerCase().trim())
          .filter(Boolean)
      : [],
  );

  if (!tiposSet.size) {
    throw validationError('Debe seleccionar al menos un tipo de dato para exportar', 'EXPORT_TIPOS_REQUERIDOS');
  }

  const wb = XLSX.utils.book_new();

  // Ventas por documento
  if (tiposSet.has('ventas')) {
    const ventas = getVentasRango({ desde, hasta, limit: 10000 }, eid) || [];
    const sheet = buildSheetFromRows(ventas, {
      fecha: { header: 'Fecha' },
      nro_nota: { header: 'Documento' },
      cliente: { header: 'Cliente' },
      vendedor: { header: 'Vendedor' },
      metodo_pago: { header: 'Método pago' },
      referencia: { header: 'Referencia' },
      tasa_bcv: { header: 'Tasa BCV' },
      bruto_bs: { header: 'Bruto Bs' },
      bruto_usd: { header: 'Bruto USD' },
      costo_bs: { header: 'Costo Bs' },
      costo_usd: { header: 'Costo USD' },
      margen_bs: { header: 'Margen Bs' },
      margen_usd: { header: 'Margen USD' },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'ventas');
  }

  // Compras por documento
  if (tiposSet.has('compras')) {
    const compras = listCompras({ limit: 10000, empresaId: eid }) || [];
    const filas = compras.filter((c) => {
      if (!desde && !hasta) return true;
      const f = c.fecha ? String(c.fecha).slice(0, 10) : '';
      if (desde && f < desde) return false;
      if (hasta && f > hasta) return false;
      return true;
    });
    const sheet = buildSheetFromRows(filas, {
      fecha: { header: 'Fecha' },
      numero: { header: 'Número' },
      proveedor_nombre: { header: 'Proveedor' },
      tasa_bcv: { header: 'Tasa BCV' },
      total_bs: { header: 'Total Bs' },
      total_usd: { header: 'Total USD' },
      estado: { header: 'Estado' },
      notas: { header: 'Notas' },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'compras');
  }

  // Créditos / Cuentas por cobrar
  if (tiposSet.has('creditos')) {
    const cuentas = listCuentas({ desde_venc: desde, hasta_venc: hasta, empresaId: eid }) || [];
    const sheet = buildSheetFromRows(cuentas, {
      fecha_emision: { header: 'Fecha emisión' },
      fecha_vencimiento: { header: 'Fecha vencimiento' },
      cliente_nombre: { header: 'Cliente' },
      cliente_doc: { header: 'Documento cliente' },
      nro_nota: { header: 'Documento venta' },
      total_usd: { header: 'Total USD' },
      saldo_usd: { header: 'Saldo USD' },
      estado_calc: { header: 'Estado' },
      dias_mora: { header: 'Días de mora' },
      notas: { header: 'Notas' },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'creditos');
  }

  // Proveedores
  if (tiposSet.has('proveedores')) {
    const proveedores = listProveedores({ empresaId: eid, soloActivos: false }) || [];
    const sheet = buildSheetFromRows(proveedores, {
      nombre: { header: 'Nombre' },
      rif: { header: 'RIF' },
      telefono: { header: 'Teléfono' },
      email: { header: 'Email' },
      direccion: { header: 'Dirección' },
      notas: { header: 'Notas' },
      activo: {
        header: 'Activo',
        transform: (val) => (val ? 'Sí' : 'No'),
      },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'proveedores');
  }

  // Clientes (top clientes en rango)
  if (tiposSet.has('clientes')) {
    const clientes = getTopClientes({ desde, hasta, limit: 10000, empresaId: eid }) || [];
    const sheet = buildSheetFromRows(clientes, {
      cliente: { header: 'Cliente' },
      ventas: { header: 'Cantidad ventas' },
      total_bs: { header: 'Total Bs' },
      total_usd: { header: 'Total USD' },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'clientes');
  }

  // Inventario actual
  if (tiposSet.has('inventario')) {
    const productos = db
      .prepare(
        `SELECT codigo, descripcion, categoria, marca, stock, costo_usd, precio_usd
         FROM productos
         WHERE empresa_id = ?
         ORDER BY descripcion ASC`,
      )
      .all(eid);
    const sheet = buildSheetFromRows(productos, {
      codigo: { header: 'Código' },
      descripcion: { header: 'Descripción' },
      categoria: { header: 'Categoría' },
      marca: { header: 'Marca' },
      stock: { header: 'Stock' },
      costo_usd: { header: 'Costo USD' },
      precio_usd: { header: 'Precio USD' },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'inventario');
  }

  // Rentabilidad por categoría
  if (tiposSet.has('rentabilidad')) {
    const rentab = getRentabilidadCategorias({ desde, hasta, empresaId: eid }) || [];
    const sheet = buildSheetFromRows(rentab, {
      categoria: { header: 'Categoría' },
      total_qty: { header: 'Unidades vendidas' },
      ingresos_bs: { header: 'Ingresos Bs' },
      ingresos_usd: { header: 'Ingresos USD' },
      costos_bs: { header: 'Costos Bs' },
      costos_usd: { header: 'Costos USD' },
      margen_bs: { header: 'Margen Bs' },
      margen_usd: { header: 'Margen USD' },
      margen_pct: {
        header: 'Margen %',
        transform: (val) => (val == null ? null : Number(val) * 100),
      },
    });
    XLSX.utils.book_append_sheet(wb, sheet, 'rentabilidad');
  }

  const ahora = new Date();
  const y = ahora.getFullYear();
  const m = String(ahora.getMonth() + 1).padStart(2, '0');
  const d = String(ahora.getDate()).padStart(2, '0');
  const fechaLabel = `${y}${m}${d}`;
  const filename = `export-datos-${eid}-${fechaLabel}.xlsx`;
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return { buffer, filename };
}

module.exports = {
  ajustarStock,
  listarAjustes,
  analizarReconciliacionStockEmpresa,
  reconciliarStockEmpresa,
  obtenerTasaBcv,
  guardarTasaBcv,
  guardarTasaBcvGeneral,
  actualizarTasaBcvGeneralAutomatica,
  actualizarTasaBcvAutomatica,
  obtenerStockMinimo,
  guardarStockMinimo,
  obtenerConfigGeneral,
  guardarConfigGeneral,
  exportarDatosEmpresa,
  obtenerBrandingGlobal,
  guardarBrandingGlobal,
  purgeTransactionalData,
  obtenerResumenPlanEmpresa,
  registrarSolicitudPagoLicencia,
  listarPagosLicenciaEmpresa,
  actualizarEstadoPagoLicencia,
  actualizarPlanEmpresa,
};
