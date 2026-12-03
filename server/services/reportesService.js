const db = require('../db');
// @ts-check

// Helpers internos

function classifyABC(rows, valueKey, aThresh = 0.8, bThresh = 0.95) {
  const total = rows.reduce((s, r) => s + Number(r[valueKey] || 0), 0);
  let acc = 0;
  return rows.map((r) => {
    const val = Number(r[valueKey] || 0);
    acc += val;
    const share = total ? val / total : 0;
    const cumulative = total ? acc / total : 0;
    const clase = cumulative <= aThresh ? 'A' : cumulative <= bThresh ? 'B' : 'C';
    return { ...r, share, cumulative, clase };
  });
}

function parseAB({ a_pct, b_pct }) {
  const toFrac = (v, def) => {
    let n = parseFloat(v);
    if (Number.isNaN(n)) return def;
    if (n > 1) n = n / 100; // permitir 80/95
    return Math.min(Math.max(n, 0.5), 0.99);
  };
  let a = toFrac(a_pct, 0.8);
  let b = toFrac(b_pct, 0.95);
  if (b <= a) b = Math.min(0.99, a + 0.05);
  return { a, b };
}

/**
 * Añade filtros de fecha comunes sobre un alias de tabla de ventas.
 * Modifica in-place los arrays `where` y `params`.
 *
 * @param {string[]} where
 * @param {Array<string|number>} params
 * @param {{desde?:string,hasta?:string,alias?:string,campo?:string}} opts
 */
function appendFechaFilters(where, params, { desde, hasta, alias = 'v', campo = 'fecha' } = {}) {
  if (desde) { where.push(`date(${alias}.${campo}) >= date(?)`); params.push(desde); }
  if (hasta) { where.push(`date(${alias}.${campo}) <= date(?)`); params.push(hasta); }
}

/**
 * Añade filtro por empresa sobre una tabla de ventas aliased como `alias`.
 * Espera que ventas.usuario_id apunte a usuarios.id.
 *
 * @param {string[]} where
 * @param {Array<string|number>} params
 * @param {{alias?:string,empresaId?:number|null}} opts
 */
function appendEmpresaFilter(where, params, { alias = 'v', empresaId } = {}) {
  if (empresaId !== undefined && empresaId !== null) {
    where.push(`EXISTS (SELECT 1 FROM usuarios u WHERE u.id = ${alias}.usuario_id AND u.empresa_id = ?)`);
    params.push(empresaId);
  }
}

/**
 * Añade el filtro por método de pago sobre la columna `alias.metodo_pago`.
 *
 * El POS guarda el efectivo diferenciado por moneda (`efectivo_$` y
 * `efectivo_Bs`), por eso el valor "efectivo" del filtro de reportes agrupa
 * todas las variantes (`efectivo`, `efectivo_$`, `efectivo_Bs`, `EFECTIVO`)
 * en vez de comparar exacto.
 * El resto de métodos se comparan sin distinguir mayúsculas.
 *
 * @param {string[]} where
 * @param {Array<string|number>} params
 * @param {string} metodo
 * @param {{alias?:string}} opts
 */
function appendMetodoFilter(where, params, metodo, { alias = 'v' } = {}) {
  const valor = String(metodo || '').trim();
  if (!valor) return;
  if (/^efectivo$/i.test(valor)) {
    where.push(`LOWER(${alias}.metodo_pago) LIKE 'efectivo%'`);
    return;
  }
  where.push(`LOWER(${alias}.metodo_pago) = LOWER(?)`);
  params.push(valor);
}

function queryVentasRango({ desde, hasta, cliente, vendedor, metodo, limit = 500, offset = 0, empresaId }) {
  const where = [];
  const params = [];
  appendFechaFilters(where, params, { desde, hasta, alias: 'v', campo: 'fecha' });
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  if (cliente) { where.push("(v.cliente LIKE ? OR v.cedula LIKE ? OR v.telefono LIKE ?)"); params.push('%' + cliente + '%', '%' + cliente + '%', '%' + cliente + '%'); }
  if (vendedor) { where.push("v.vendedor LIKE ?"); params.push('%' + vendedor + '%'); }
  appendMetodoFilter(where, params, metodo, { alias: 'v' });
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
    SELECT v.id, v.fecha, v.cliente,
      COALESCE(u.nombre_completo, u.username, v.vendedor) AS vendedor,
      v.metodo_pago, v.referencia,
      v.tasa_bcv, v.descuento, v.iva_pct, v.total_bs_iva, v.total_usd_iva,
      COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))), v.total_bs, 0) AS total_bs,
      COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) / NULLIF(v.tasa_bcv,0),
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))),
        v.total_bs) AS total_usd,
      COALESCE(SUM(vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)), 0) AS bruto_bs,
      COALESCE(SUM(vd.precio_usd * vd.cantidad), 0) AS bruto_usd,
      COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad * COALESCE(v.tasa_bcv,1)), 0) AS costo_bs,
      COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad), 0) AS costo_usd,
      COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))), v.total_bs, 0)
        - COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad * COALESCE(v.tasa_bcv,1)), 0) AS margen_bs,
      COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) / NULLIF(v.tasa_bcv,0),
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))),
        v.total_bs) - COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad),0) AS margen_usd
    FROM ventas v
    JOIN venta_detalle vd ON vd.venta_id = v.id
    JOIN productos p ON p.id = vd.producto_id
    LEFT JOIN usuarios u ON u.id = v.usuario_id
    ${whereSQL}
    GROUP BY v.id
    ORDER BY v.fecha DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
  // Devoluciones asociadas a las ventas del rango (por venta)
  const devRows = db.prepare(`
    SELECT d.venta_original_id AS venta_id,
           SUM(dd.subtotal_bs) AS dev_bs,
           SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS dev_usd,
           SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * dd.cantidad * COALESCE(d.tasa_bcv,1)) AS dev_costo_bs,
           SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * dd.cantidad) AS dev_costo_usd
    FROM devolucion_detalle dd
    JOIN devoluciones d ON d.id = dd.devolucion_id
    JOIN ventas v ON v.id = d.venta_original_id
    JOIN venta_detalle vd ON vd.venta_id = v.id AND vd.producto_id = dd.producto_id
    JOIN productos p ON p.id = dd.producto_id
    ${whereSQL}
    GROUP BY d.venta_original_id
  `).all(...params);

  const devMap = new Map();
  devRows.forEach(r => {
    devMap.set(r.venta_id, {
      dev_bs: Number(r.dev_bs || 0),
      dev_usd: Number(r.dev_usd || 0),
      dev_costo_bs: Number(r.dev_costo_bs || 0),
      dev_costo_usd: Number(r.dev_costo_usd || 0),
    });
  });

  return rows.map((r) => {
    const tasa = Number(r.tasa_bcv || 0) || 0;
    const brutoBs = Number(r.bruto_bs || 0);
    const brutoUsd = Number(r.bruto_usd || 0);
    const descUsd = Math.max(0, Number(r.descuento || 0) || 0);
    const descBs = tasa ? descUsd * tasa : 0;

    // Totales NETOS después de descuento (pero antes de devoluciones)
    const baseTotalBs = Math.max(0, brutoBs - descBs);
    const baseTotalUsd = Math.max(0, brutoUsd - descUsd);
    const baseCostoBs = Number(r.costo_bs || 0);
    const baseCostoUsd = Number(r.costo_usd || 0);
    const dev = devMap.get(r.id) || { dev_bs: 0, dev_usd: 0, dev_costo_bs: 0, dev_costo_usd: 0 };
    const total_bs = baseTotalBs - dev.dev_bs;
    const total_usd = baseTotalUsd - dev.dev_usd;
    const costo_bs = baseCostoBs - dev.dev_costo_bs;
    const costo_usd = baseCostoUsd - dev.dev_costo_usd;
    const margen_bs = total_bs - costo_bs;
    const margen_usd = total_usd - costo_usd;

    const ivaPct = Number(r.iva_pct || 0) || 0;
    const hasStoredIva = r.total_bs_iva != null && r.total_usd_iva != null && (Number(r.total_bs_iva) !== 0 || Number(r.total_usd_iva) !== 0);
    const baseBsIva = hasStoredIva ? Number(r.total_bs_iva) : baseTotalBs;
    const baseUsdIva = hasStoredIva ? Number(r.total_usd_iva) : baseTotalUsd;
    const total_bs_iva = baseBsIva - dev.dev_bs;
    const total_usd_iva = baseUsdIva - dev.dev_usd;

    // Calcular NRO correlativo por empresa igual que en /nota
    let nroNota = null;
    if (empresaId != null) {
      const filaSeq = db.prepare(`
        SELECT COUNT(*) AS n
        FROM ventas v2
        JOIN usuarios u2 ON u2.id = v2.usuario_id
        WHERE u2.empresa_id = ? AND v2.id <= ?
      `).get(empresaId, r.id);
      const correlativo = filaSeq && filaSeq.n ? Number(filaSeq.n) : Number(r.id);
      nroNota = `VENTA-${correlativo}`;
    } else if (r.id != null) {
      nroNota = `VENTA-${r.id}`;
    }

    return {
      ...r,
      nro_nota: nroNota,
      total_bs,
      total_usd,
      costo_bs,
      costo_usd,
      margen_bs,
      margen_usd,
      total_bs_iva,
      total_usd_iva,
      iva_pct: ivaPct,
      tiene_devolucion: dev.dev_bs > 0 || dev.dev_usd > 0,
      dev_bs: dev.dev_bs,
      dev_usd: dev.dev_usd,
    };
  });
}

/**
 * Devuelve las últimas ventas que no tienen devoluciones asociadas, con
 * totales normalizados (incluyendo IVA cuando está disponible).
 * @returns {Array<import('../types').Venta>}
 */
function getVentasSinDevolucion(empresaId, opts = {}) {
  const { limit = 100, offset = 0 } = opts || {};
  const where = [];
  const params = [];
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = 'WHERE ' + where.join(' AND ');

  const rows = db.prepare(`
    SELECT v.id, v.id_global, v.fecha, v.cliente,
      COALESCE(u.nombre_completo, u.username, v.vendedor) AS vendedor,
      u.empresa_id AS empresa_id,
      v.cedula, v.telefono,
      v.total_bs, v.tasa_bcv, v.descuento, v.metodo_pago, v.referencia,
      v.iva_pct, v.total_bs_iva, v.total_usd_iva
    FROM ventas v
    LEFT JOIN usuarios u ON u.id = v.usuario_id
    ${whereSQL}
    ORDER BY v.fecha DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  const correlativoStmt = db.prepare(`
      SELECT COUNT(*) AS n
      FROM ventas v2
      JOIN usuarios u2 ON u2.id = v2.usuario_id
      WHERE u2.empresa_id = ? AND v2.id <= ?
  `);

  return rows.map((v) => {
    const tasa = Number(v.tasa_bcv || 0) || 0;
    const baseBs = Number(v.total_bs || 0);
    const baseUsd = tasa ? baseBs / tasa : baseBs;
    const ivaPct = Number(v.iva_pct || 0) || 0;
    const hasStoredIva = v.total_bs_iva != null && v.total_usd_iva != null && (Number(v.total_bs_iva) !== 0 || Number(v.total_usd_iva) !== 0);
    const totalBsIva = hasStoredIva ? Number(v.total_bs_iva) : baseBs;
    const totalUsdIva = hasStoredIva ? Number(v.total_usd_iva) : baseUsd;
    const idGlobalSanitized = v.id_global && String(v.id_global).trim();
    const useIdGlobal = idGlobalSanitized && /^VENTA\-/i.test(idGlobalSanitized);
    const nroNota = useIdGlobal
      ? idGlobalSanitized
      : (v.empresa_id != null ? `VENTA-${(correlativoStmt.get(v.empresa_id, v.id) || {}).n || v.id}` : `VENTA-${v.id}`);
    return {
      ...v,
      nro_nota: nroNota,
      iva_pct: ivaPct,
      total_bs_iva: totalBsIva,
      total_usd_iva: totalUsdIva,
    };
  });
}

/**
 * Obtiene ventas agregadas por cabecera en un rango de fechas, con filtros
 * opcionales por cliente, vendedor y método de pago.
 *
 * @param {{desde?:string,hasta?:string,cliente?:string,vendedor?:string,metodo?:string,limit?:number}} params
 * @returns {Array<import('../types').Venta>}
 */
function getVentasRango(params, empresaId) {
  return queryVentasRango({ ...params, empresaId });
}

/**
 * Construye un CSV (separado por `;`) a partir del resultado de ventas rango.
 * La primera línea incluye encabezados y el archivo agrega BOM UTF-8.
 *
 * @param {{desde?:string,hasta?:string,cliente?:string,vendedor?:string,metodo?:string,limit?:number}} params
 * @returns {string}
 */
function buildVentasRangoCsv(params, empresaId) {
  const rows = queryVentasRango({ ...params, empresaId });
  const header = ['fecha', 'cliente', 'vendedor', 'metodo_pago', 'referencia', 'tasa_bcv', 'descuento', 'total_bs', 'total_bs_iva', 'total_usd', 'total_usd_iva', 'bruto_bs', 'bruto_usd', 'costo_bs', 'costo_usd', 'margen_bs', 'margen_usd'];
  const toCsv = (val) => {
    if (val === null || val === undefined) return '';
    const s = String(val);
    if (/[",\n\r;]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = rows.map(r => header.map(h => toCsv(r[h])).join(';'));
  const csv = '\uFEFF' + header.join(';') + '\r\n' + lines.join('\r\n');
  return csv;
}

/**
 * KPIs simples de ventas para el dashboard: cantidad de ventas de hoy,
 * de la última semana y montos totales aproximados en Bs y USD.
 *
 * Si se pasan `desde`/`hasta`, los totales (totalBs/totalUsd) se calculan
 * para ese rango. Si no, se usa el mes calendario actual.
 *
 * @param {number|null} empresaId
 * @param {{desde?:string,hasta?:string}} [opts]
 * @returns {{ventasHoy:number,ventasSemana:number,totalBs:number,totalUsd:number}}
 */
function getKpis(empresaId, opts = {}) {
  const { desde, hasta } = opts || {};
  // Filtro por empresa para VENTAS
  const whereVentas = [];
  const paramsVentas = [];
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  const andEmpresaVentas = whereVentas.length ? (' AND ' + whereVentas.join(' AND ')) : '';

  // Conteos de ventas (tickets) sin tocar por devoluciones
  const ventasHoyRow = db.prepare(`
      SELECT COUNT(*) as count FROM ventas v
      WHERE date(v.fecha) = date('now','localtime')${andEmpresaVentas}
    `).get(...paramsVentas);

  const ventasSemanaRow = db.prepare(`
      SELECT COUNT(*) as count FROM ventas v
      WHERE date(v.fecha) >= date('now','localtime','-6 days')${andEmpresaVentas}
    `).get(...paramsVentas);

  // Totales netos del MES ACTUAL (ventas - devoluciones) para TOTAL USD del dashboard
  const whereTotales = [];
  const paramsTotales = [];
  appendEmpresaFilter(whereTotales, paramsTotales, { alias: 'v', empresaId });
  if (desde || hasta) {
    appendFechaFilters(whereTotales, paramsTotales, { desde, hasta, alias: 'v', campo: 'fecha' });
  } else {
    // Mes calendario actual cuando no se especifica rango
    whereTotales.push("strftime('%Y-%m', v.fecha) = strftime('%Y-%m', 'now','localtime')");
  }
  const totalWhereVentas = whereTotales.length ? ('WHERE ' + whereTotales.join(' AND ')) : '';

  const totalBsVentasRow = db.prepare(`
      SELECT COALESCE(SUM(v.total_bs), 0) as total_bs
      FROM ventas v
      ${totalWhereVentas}
    `).get(...paramsTotales);

  const totalUsdVentasRow = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN COALESCE(v.tasa_bcv,0) != 0 THEN v.total_bs / v.tasa_bcv ELSE v.total_bs END), 0) as total_usd
      FROM ventas v
      ${totalWhereVentas}
    `).get(...paramsTotales);

  // Totales de DEVOLUCIONES del mismo rango (por fecha de la devolución)
  const whereDevParts = [];
  const paramsDev = [];
  if (desde) { whereDevParts.push('date(d.fecha) >= date(?)'); paramsDev.push(desde); }
  if (hasta) { whereDevParts.push('date(d.fecha) <= date(?)'); paramsDev.push(hasta); }
  if (!whereDevParts.length) {
    // Si no se especifica rango, usar mes calendario actual
    whereDevParts.push("strftime('%Y-%m', d.fecha) = strftime('%Y-%m', 'now','localtime')");
  }
  if (empresaId !== undefined && empresaId !== null) {
    whereDevParts.push(`EXISTS (
      SELECT 1
      FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDev.push(empresaId);
  }
  const whereDevSQL = 'WHERE ' + whereDevParts.join(' AND ');

  const totalBsDevRow = db.prepare(`
      SELECT COALESCE(SUM(d.total_bs), 0) AS total_bs
      FROM devoluciones d
      ${whereDevSQL}
    `).get(...paramsDev);

  const totalUsdDevRow = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN COALESCE(d.tasa_bcv,0) != 0 THEN d.total_bs / d.tasa_bcv ELSE d.total_bs END), 0) AS total_usd
      FROM devoluciones d
      ${whereDevSQL}
    `).get(...paramsDev);

  const totalBsNeto = (totalBsVentasRow.total_bs || 0) - (totalBsDevRow.total_bs || 0);
  const totalUsdNeto = (totalUsdVentasRow.total_usd || 0) - (totalUsdDevRow.total_usd || 0);

  return {
    ventasHoy: ventasHoyRow.count || 0,
    ventasSemana: ventasSemanaRow.count || 0,
    totalBs: totalBsNeto,
    totalUsd: totalUsdNeto,
  };
}

/**
 * Top de productos por cantidad vendida.
 * @param {number} limit
 * @param {number|null} empresaId
 * @param {{desde?:string,hasta?:string}} [opts]
 * @returns {Array<{codigo:string,descripcion:string,total_qty:number,total_bs:number,total_usd:number,costo_bs:number,costo_usd:number,margen_bs:number,margen_usd:number}>}
 */
function getTopProductos(limit, empresaId, opts = {}) {
  const { desde, hasta } = opts || {};
  // Ventas brutas por producto
  const whereVentas = [];
  const paramsVentas = [];
  if (desde) { whereVentas.push("date(v.fecha) >= date(?)"); paramsVentas.push(desde); }
  if (hasta) { whereVentas.push("date(v.fecha) <= date(?)"); paramsVentas.push(hasta); }
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  const whereVentasSQL = whereVentas.length ? ('WHERE ' + whereVentas.join(' AND ')) : '';

  const ventasRows = db.prepare(`
      SELECT p.id as producto_id, p.codigo, p.descripcion,
        SUM(vd.cantidad) as total_qty,
        COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))),0) as total_bs,
        COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)))/NULLIF(v.tasa_bcv,0),
                 SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))),0) as total_usd,
        COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad * COALESCE(v.tasa_bcv,1)),0) as costo_bs,
        COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad),0) as costo_usd
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id
      JOIN productos p ON p.id = vd.producto_id
      ${whereVentasSQL}
      GROUP BY p.id
    `).all(...paramsVentas);

  // Devoluciones agregadas por producto (mismos productos y empresa)
  const paramsDev = [];
  let whereDev = '';
  if (empresaId !== undefined && empresaId !== null) {
    whereDev = `WHERE EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`;
    paramsDev.push(empresaId);
  }

  const devRows = db.prepare(`
      SELECT p.id as producto_id,
             SUM(dd.cantidad) AS dev_qty,
             SUM(dd.subtotal_bs) AS dev_bs,
             SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS dev_usd,
             SUM(COALESCE(vd_orig.costo_usd, p.costo_usd, 0) * dd.cantidad * COALESCE(d.tasa_bcv,1)) AS dev_costo_bs,
             SUM(COALESCE(vd_orig.costo_usd, p.costo_usd, 0) * dd.cantidad) AS dev_costo_usd
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v_orig ON v_orig.id = d.venta_original_id
      JOIN productos p ON p.id = dd.producto_id
      LEFT JOIN venta_detalle vd_orig ON vd_orig.venta_id = v_orig.id AND vd_orig.producto_id = dd.producto_id
      ${whereDev}
      GROUP BY p.id
    `).all(...paramsDev);

  const devMap = new Map();
  for (const r of devRows) {
    devMap.set(r.producto_id, r);
  }

  const netRows = ventasRows.map(r => {
    const dev = devMap.get(r.producto_id) || {};
    const devQty = Number(dev.dev_qty || 0);
    const devBs = Number(dev.dev_bs || 0);
    const devUsd = Number(dev.dev_usd || 0);
    const devCostoBs = Number(dev.dev_costo_bs || 0);
    const devCostoUsd = Number(dev.dev_costo_usd || 0);

    const total_qty = Number(r.total_qty || 0) - devQty;
    const total_bs = Number(r.total_bs || 0) - devBs;
    const total_usd = Number(r.total_usd || 0) - devUsd;
    const costo_bs = Number(r.costo_bs || 0) - devCostoBs;
    const costo_usd = Number(r.costo_usd || 0) - devCostoUsd;
    const margen_bs = total_bs - costo_bs;
    const margen_usd = total_usd - costo_usd;

    return {
      codigo: r.codigo,
      descripcion: r.descripcion,
      total_qty,
      total_bs,
      total_usd,
      costo_bs,
      costo_usd,
      margen_bs,
      margen_usd,
    };
  }).filter(r => r.total_qty > 0 && r.total_bs > 0);

  netRows.sort((a, b) => (b.total_qty || 0) - (a.total_qty || 0));
  return netRows.slice(0, limit);
}

/**
 * Ranking de productos ordenados por margen bruto en USD en un rango opcional.
 * @param {{desde?:string,hasta?:string,limit:number}} params
 * @returns {Array<{codigo:string,descripcion:string,total_qty:number,total_bs:number,total_usd:number,costo_bs:number,costo_usd:number,margen_bs:number,margen_usd:number}>}
 */
function getMargenProductos({ desde, hasta, limit, empresaId }) {
  const where = [];
  const params = [];
  appendFechaFilters(where, params, { desde, hasta, alias: 'v', campo: 'fecha' });
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  return db.prepare(`
      SELECT p.codigo, p.descripcion,
        SUM(vd.cantidad) AS total_qty,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costo_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad) AS costo_usd,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS margen_bs,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad) AS margen_usd
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id
      JOIN productos p ON p.id = vd.producto_id
      ${whereSQL}
      GROUP BY p.id
      ORDER BY margen_usd DESC
      LIMIT ?
    `).all(...params, limit);
}

/**
 * Clasificación ABC de productos según su facturación en USD.
 * @param {{desde?:string,hasta?:string,a_pct?:number|string,b_pct?:number|string}} params
 * @returns {Array<{codigo:string,descripcion:string,total_qty:number,total_bs:number,total_usd:number,share:number,cumulative:number,clase:"A"|"B"|"C">>}
 */
function getAbcProductos({ desde, hasta, a_pct, b_pct, empresaId }) {
  const { a, b } = parseAB({ a_pct, b_pct });
  const where = [];
  const params = [];
  appendFechaFilters(where, params, { desde, hasta, alias: 'v', campo: 'fecha' });
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
      SELECT p.codigo, p.descripcion,
        SUM(vd.cantidad) AS total_qty,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id
      JOIN productos p ON p.id = vd.producto_id
      ${whereSQL}
      GROUP BY p.id
      ORDER BY total_usd DESC
    `).all(...params);

  return classifyABC(rows, 'total_usd', a, b);
}

/**
 * Lee un valor de config y lo devuelve como string, o def si no existe.
 * Helper local para evitar depender de ajustesService.
 *
 * @param {string} clave
 * @param {string|null} def
 */
function getConfigValor(clave, def = null) {
  const row = db.prepare(`SELECT valor FROM config WHERE clave = ?`).get(clave);
  if (!row || row.valor === undefined || row.valor === null) return def;
  return row.valor;
}

function buildTasaKey(empresaId) {
  const eid = empresaId != null ? Number(empresaId) : null;
  if (Number.isFinite(eid) && eid > 0) {
    return `tasa_bcv:empresa:${eid}`;
  }
  return 'tasa_bcv';
}

/**
 * Reporte resumido de inventario con totales en USD y Bs usando una tasa
 * de cambio derivada de la configuración o de la última venta.
 *
 * @returns {{items:Array<{codigo:string,descripcion:string,precio_usd:number,stock:number,total_usd:number}>,totals:{totalUsd:number,totalBs:number,tasa:number}}}
 */
function getInventario(empresaId) {
  const key = buildTasaKey(empresaId);
  let cfgRaw = getConfigValor(key, null);
  if (cfgRaw == null && key !== 'tasa_bcv') {
    cfgRaw = getConfigValor('tasa_bcv', null);
  }
  const cfgTasa = cfgRaw ? parseFloat(cfgRaw) : null;

  // Tomar la última tasa_bcv de ventas de ESTA empresa (siempre que sea posible)
  let ventaTasaRow;
  if (empresaId) {
    ventaTasaRow = db.prepare(`
      SELECT v.tasa_bcv
      FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.tasa_bcv IS NOT NULL AND u.empresa_id = ?
      ORDER BY v.fecha DESC
      LIMIT 1
    `).get(empresaId);
  } else {
    ventaTasaRow = db.prepare(`SELECT tasa_bcv FROM ventas WHERE tasa_bcv IS NOT NULL ORDER BY fecha DESC LIMIT 1`).get();
  }
  const ventaTasa = ventaTasaRow && ventaTasaRow.tasa_bcv ? ventaTasaRow.tasa_bcv : null;
  const tasa = (!Number.isNaN(cfgTasa) && cfgTasa > 0)
    ? cfgTasa
    : (!Number.isNaN(ventaTasa) && ventaTasa > 0 ? ventaTasa : 1);

  const params = [];
  let where = '';
  if (empresaId) {
    where = 'WHERE empresa_id = ?';
    params.push(empresaId);
  }

  const productos = db.prepare(`
      SELECT codigo, descripcion, precio_usd, costo_usd, stock,
             (stock * COALESCE(precio_usd,0)) as total_usd,
             (stock * COALESCE(costo_usd,0)) as total_costo_usd
      FROM productos
      ${where}
      ORDER BY codigo
    `).all(...params);

  const totalUsd = productos.reduce((s, p) => s + (p.total_usd || 0), 0);
  const totalUsdCosto = productos.reduce((s, p) => {
    if (p.total_costo_usd != null) return s + (p.total_costo_usd || 0);
    const stock = Number(p.stock || 0) || 0;
    const costo = Number(p.costo_usd || 0) || 0;
    return s + stock * costo;
  }, 0);

  const totalBs = totalUsd * tasa;
  const totalBsCosto = totalUsdCosto * tasa;

  return {
    items: productos,
    totals: {
      totalUsd,
      totalBs,
      tasa,
      costoUsd: totalUsdCosto,
      costoBs: totalBsCosto,
    }
  };
}

/**
 * Calcula el valor del inventario a una fecha de corte histórica.
 *
 * Se parte del stock actual de productos y se "rebobinan" los
 * movimientos de stock (ventas, compras, devoluciones, ajustes)
 * ocurridos DESPUÉS de la fecha de corte. Esto permite aproximar
 * el stock y valor que tenía el inventario al cierre de ese día.
 *
 * Nota: movimientos poco frecuentes como ajustes al eliminar
 * depósitos no se consideran explícitamente, pero su impacto
 * suele ser marginal.
 *
 * @param {number|null} empresaId
 * @param {string} corte Fecha de corte YYYY-MM-DD
 */
function getInventarioHistorico(empresaId, corte) {
  if (!corte) return getInventario(empresaId);

  const key = buildTasaKey(empresaId);
  let cfgRaw = getConfigValor(key, null);
  if (cfgRaw == null && key !== 'tasa_bcv') {
    cfgRaw = getConfigValor('tasa_bcv', null);
  }
  const cfgTasa = cfgRaw ? parseFloat(cfgRaw) : null;

  let ventaTasaRow;
  if (empresaId) {
    ventaTasaRow = db.prepare(`
      SELECT v.tasa_bcv
      FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.tasa_bcv IS NOT NULL AND u.empresa_id = ?
      ORDER BY v.fecha DESC
      LIMIT 1
    `).get(empresaId);
  } else {
    ventaTasaRow = db.prepare('SELECT tasa_bcv FROM ventas WHERE tasa_bcv IS NOT NULL ORDER BY fecha DESC LIMIT 1').get();
  }
  const ventaTasa = ventaTasaRow && ventaTasaRow.tasa_bcv ? ventaTasaRow.tasa_bcv : null;
  const tasa = (!Number.isNaN(cfgTasa) && cfgTasa > 0)
    ? cfgTasa
    : (!Number.isNaN(ventaTasa) && ventaTasa > 0 ? ventaTasa : 1);

  const paramsProd = [];
  let whereProd = '';
  if (empresaId) {
    whereProd = 'WHERE empresa_id = ?';
    paramsProd.push(empresaId);
  }

  const productos = db.prepare(`
      SELECT id, codigo, descripcion, precio_usd, costo_usd, stock
      FROM productos
      ${whereProd}
      ORDER BY codigo
    `).all(...paramsProd);

  const eid = empresaId != null ? Number(empresaId) : null;
  const corteStr = String(corte);

  const deltaMap = new Map(); // producto_id -> delta neta de stock DESPUÉS de corte
  const addDelta = (productoId, delta) => {
    if (!productoId) return;
    const prev = deltaMap.get(productoId) || 0;
    deltaMap.set(productoId, prev + delta);
  };

  // Ventas: reducen stock, así que delta = -cantidad
  if (eid) {
    const ventasRows = db.prepare(`
      SELECT vd.producto_id, SUM(vd.cantidad) AS cant
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE date(v.fecha) > date(?) AND u.empresa_id = ?
      GROUP BY vd.producto_id
    `).all(corteStr, eid);
    ventasRows.forEach((r) => {
      addDelta(r.producto_id, -Number(r.cant || 0));
    });

    // Compras: aumentan stock, delta = +cantidad
    const comprasRows = db.prepare(`
      SELECT cd.producto_id, SUM(cd.cantidad) AS cant
      FROM compra_detalle cd
      JOIN compras c ON c.id = cd.compra_id
      WHERE date(c.fecha) > date(?) AND c.empresa_id = ?
      GROUP BY cd.producto_id
    `).all(corteStr, eid);
    comprasRows.forEach((r) => {
      addDelta(r.producto_id, Number(r.cant || 0));
    });

    // Devoluciones: regresan stock, delta = +cantidad
    const devRows = db.prepare(`
      SELECT dd.producto_id, SUM(dd.cantidad) AS cant
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v ON v.id = d.venta_original_id
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE date(d.fecha) > date(?) AND u.empresa_id = ?
      GROUP BY dd.producto_id
    `).all(corteStr, eid);
    devRows.forEach((r) => {
      addDelta(r.producto_id, Number(r.cant || 0));
    });

    // Ajustes de stock manuales: diferencia puede ser +/-
    const ajRows = db.prepare(`
      SELECT a.producto_id, SUM(a.diferencia) AS diff
      FROM ajustes_stock a
      JOIN productos p ON p.id = a.producto_id
      WHERE date(a.fecha) > date(?) AND p.empresa_id = ?
      GROUP BY a.producto_id
    `).all(corteStr, eid);
    ajRows.forEach((r) => {
      addDelta(r.producto_id, Number(r.diff || 0));
    });
  }

  let totalUsd = 0;
  let totalUsdCosto = 0;

  const items = productos.map((p) => {
    const stockActual = Number(p.stock || 0) || 0;
    const delta = Number(deltaMap.get(p.id) || 0) || 0;
    const stockCorte = Math.max(0, stockActual - delta);
    const precio = Number(p.precio_usd || 0) || 0;
    const costo = Number(p.costo_usd || 0) || 0;
    const totalItemUsd = stockCorte * precio;
    const totalItemCostoUsd = stockCorte * costo;
    totalUsd += totalItemUsd;
    totalUsdCosto += totalItemCostoUsd;
    return {
      ...p,
      stock: stockCorte,
      total_usd: totalItemUsd,
      total_costo_usd: totalItemCostoUsd,
    };
  });

  const totalBs = totalUsd * tasa;
  const totalBsCosto = totalUsdCosto * tasa;

  return {
    items,
    totals: {
      totalUsd,
      totalBs,
      tasa,
      costoUsd: totalUsdCosto,
      costoBs: totalBsCosto,
    },
  };
}

/**
 * Devuelve una venta específica junto con su lista de detalles.
 * @param {number|string} id
 * @returns {{venta: import('../types').Venta, detalles: import('../types').VentaDetalle[]}|null}
 */
function getVentaConDetalles(id, empresaId) {
  const where = [];
  const params = [id];
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  const whereSQL = where.length ? ('AND ' + where.join(' AND ')) : '';

  const venta = db.prepare(`
    SELECT v.* FROM ventas v WHERE v.id = ? ${whereSQL}
  `).get(...params);

  if (!venta) return null;

  const devRows = db.prepare(`
    SELECT dd.producto_id, SUM(dd.cantidad) AS devuelto
    FROM devolucion_detalle dd
    JOIN devoluciones d ON d.id = dd.devolucion_id
    WHERE d.venta_original_id = ?
    GROUP BY dd.producto_id
  `).all(id);

  const devMap = new Map();
  devRows.forEach(r => {
    devMap.set(r.producto_id, Number(r.devuelto || 0));
  });

  const detalles = db.prepare(`
    SELECT vd.producto_id, p.codigo, p.descripcion, vd.cantidad, vd.precio_usd, vd.subtotal_bs,
           COALESCE(dep.codigo, dep.nombre, '') AS deposito_codigo
    FROM venta_detalle vd
    JOIN productos p ON p.id = vd.producto_id
    LEFT JOIN depositos dep ON dep.id = vd.deposito_id
    WHERE vd.venta_id = ?
  `).all(id).map(d => {
    const devCant = devMap.get(d.producto_id) || 0;
    const cant = Number(d.cantidad || 0);
    const devTotal = devCant >= cant && cant > 0;
    const devParcial = devCant > 0 && devCant < cant;
    return {
      ...d,
      devuelto_cant: devCant,
      devuelto_total: devTotal,
      devuelto_parcial: devParcial,
    };
  });

  return { venta, detalles };
}

function getBajoStock(umbral, empresaId) {
  const override = parseInt(umbral);
  const row = db.prepare(`SELECT valor FROM config WHERE clave='stock_minimo'`).get();
  const conf = row && row.valor ? parseInt(row.valor) : 3;
  const min = Number.isFinite(override) ? Math.max(0, override) : conf;
  const params = [min];
  let whereExtra = '';
  if (empresaId) {
    whereExtra = ' AND empresa_id = ?';
    params.push(empresaId);
  }
  const items = db.prepare(`
      SELECT codigo, descripcion, stock, precio_usd,
             (COALESCE(precio_usd,0) * stock) AS total_usd
      FROM productos
      WHERE CAST(stock AS INTEGER) <= ?${whereExtra}
      ORDER BY CAST(stock AS INTEGER) ASC, codigo
      LIMIT 100
    `).all(...params);
  return { min, items };
}

function getSeriesVentasDiarias(dias, empresaId) {
  // Ventas brutas por día (fecha de la venta)
  const whereVentas = [];
  const paramsVentas = [];
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  whereVentas.push("date(v.fecha) >= date('now','localtime', ?)");
  const whereVentasSQL = 'WHERE ' + whereVentas.join(' AND ');

  const ventasRows = db.prepare(`
      SELECT date(v.fecha) AS dia,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS margen_bs,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad) AS margen_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      ${whereVentasSQL}
      GROUP BY dia
      ORDER BY dia ASC
    `).all(...paramsVentas, `-${dias - 1} days`);

  // Descuentos por día (en Bs y USD) para ajustar ventas y margen
  const descRows = db.prepare(`
      SELECT date(v.fecha) AS dia,
             SUM(COALESCE(v.descuento,0) * COALESCE(v.tasa_bcv,1)) AS desc_bs,
             SUM(COALESCE(v.descuento,0)) AS desc_usd
      FROM ventas v
      ${whereVentasSQL}
      GROUP BY dia
      ORDER BY dia ASC
    `).all(...paramsVentas, `-${dias - 1} days`);

  // Devoluciones por día (fecha de la devolución)
  const paramsDev = [];
  const whereDevParts = ["date(d.fecha) >= date('now','localtime', ?)"];
  paramsDev.push(`-${dias - 1} days`);
  if (empresaId !== undefined && empresaId !== null) {
    whereDevParts.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDev.push(empresaId);
  }
  const whereDevSQL = 'WHERE ' + whereDevParts.join(' AND ');

  const devRows = db.prepare(`
      SELECT date(d.fecha) AS dia,
             SUM(dd.subtotal_bs) AS dev_bs,
             SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS dev_usd,
             SUM((COALESCE(vd_orig.precio_usd, p.precio_usd, 0) - COALESCE(vd_orig.costo_usd, p.costo_usd, 0)) * dd.cantidad * COALESCE(d.tasa_bcv,1)) AS dev_margen_bs,
             SUM((COALESCE(vd_orig.precio_usd, p.precio_usd, 0) - COALESCE(vd_orig.costo_usd, p.costo_usd, 0)) * dd.cantidad) AS dev_margen_usd
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v_orig ON v_orig.id = d.venta_original_id
      JOIN productos p ON p.id = dd.producto_id
      LEFT JOIN venta_detalle vd_orig ON vd_orig.venta_id = v_orig.id AND vd_orig.producto_id = dd.producto_id
      ${whereDevSQL}
      GROUP BY dia
      ORDER BY dia ASC
    `).all(...paramsDev);

  const devMap = new Map();
  for (const r of devRows) {
    devMap.set(r.dia, r);
  }

  const descMap = new Map();
  for (const r of descRows) {
    descMap.set(r.dia, r);
  }

  return ventasRows.map(r => {
    const desc = descMap.get(r.dia) || {};
    const descBs = Number(desc.desc_bs || 0);
    const descUsd = Number(desc.desc_usd || 0);

    const brutoBs = Number(r.total_bs || 0);
    const brutoUsd = Number(r.total_usd || 0);
    const brutoMargenBs = Number(r.margen_bs || 0);
    const brutoMargenUsd = Number(r.margen_usd || 0);

    const dev = devMap.get(r.dia) || {};
    const devBs = Number(dev.dev_bs || 0);
    const devUsd = Number(dev.dev_usd || 0);
    const devMargenBs = Number(dev.dev_margen_bs || 0);
    const devMargenUsd = Number(dev.dev_margen_usd || 0);

    // Aplicar descuento primero y luego devoluciones
    const baseTotalBs = brutoBs - descBs;
    const baseTotalUsd = brutoUsd - descUsd;
    const baseMargenBs = brutoMargenBs - descBs;
    const baseMargenUsd = brutoMargenUsd - descUsd;

    const total_bs = baseTotalBs - devBs;
    const total_usd = baseTotalUsd - devUsd;
    const margen_bs = baseMargenBs - devMargenBs;
    const margen_usd = baseMargenUsd - devMargenUsd;
    return {
      dia: r.dia,
      total_bs,
      total_usd,
      margen_bs,
      margen_usd,
    };
  });
}

function getSeriesVentasMensuales(meses, empresaId) {
  // Ventas brutas por mes (fecha de la venta)
  const whereVentas = [];
  const paramsVentas = [];
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  whereVentas.push("date(v.fecha) >= date('now','localtime', ?)");
  const whereVentasSQL = 'WHERE ' + whereVentas.join(' AND ');

  const ventasRows = db.prepare(`
      SELECT strftime('%Y-%m', v.fecha) AS mes,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS margen_bs,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad) AS margen_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      ${whereVentasSQL}
      GROUP BY mes
      ORDER BY mes ASC
    `).all(...paramsVentas, `-${meses * 30} days`);

  // Descuentos por mes (en Bs y USD) para ajustar ventas y margen
  const descRows = db.prepare(`
      SELECT strftime('%Y-%m', v.fecha) AS mes,
             SUM(COALESCE(v.descuento,0) * COALESCE(v.tasa_bcv,1)) AS desc_bs,
             SUM(COALESCE(v.descuento,0)) AS desc_usd
      FROM ventas v
      ${whereVentasSQL}
      GROUP BY mes
      ORDER BY mes ASC
    `).all(...paramsVentas, `-${meses * 30} days`);

  // Devoluciones por mes (fecha de la devolución)
  const paramsDev = [];
  const whereDevParts = ["date(d.fecha) >= date('now','localtime', ?)"];
  paramsDev.push(`-${meses * 30} days`);
  if (empresaId !== undefined && empresaId !== null) {
    whereDevParts.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDev.push(empresaId);
  }
  const whereDevSQL = 'WHERE ' + whereDevParts.join(' AND ');

  const devRows = db.prepare(`
      SELECT strftime('%Y-%m', d.fecha) AS mes,
             SUM(dd.subtotal_bs) AS dev_bs,
             SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS dev_usd,
             SUM((COALESCE(vd_orig.precio_usd, p.precio_usd, 0) - COALESCE(vd_orig.costo_usd, p.costo_usd, 0)) * dd.cantidad * COALESCE(d.tasa_bcv,1)) AS dev_margen_bs,
             SUM((COALESCE(vd_orig.precio_usd, p.precio_usd, 0) - COALESCE(vd_orig.costo_usd, p.costo_usd, 0)) * dd.cantidad) AS dev_margen_usd
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v_orig ON v_orig.id = d.venta_original_id
      JOIN productos p ON p.id = dd.producto_id
      LEFT JOIN venta_detalle vd_orig ON vd_orig.venta_id = v_orig.id AND vd_orig.producto_id = dd.producto_id
      ${whereDevSQL}
      GROUP BY mes
      ORDER BY mes ASC
    `).all(...paramsDev);

  const devMap = new Map();
  for (const r of devRows) {
    devMap.set(r.mes, r);
  }

  const descMap = new Map();
  for (const r of descRows) {
    descMap.set(r.mes, r);
  }

  return ventasRows.map(r => {
    const desc = descMap.get(r.mes) || {};
    const descBs = Number(desc.desc_bs || 0);
    const descUsd = Number(desc.desc_usd || 0);

    const brutoBs = Number(r.total_bs || 0);
    const brutoUsd = Number(r.total_usd || 0);
    const brutoMargenBs = Number(r.margen_bs || 0);
    const brutoMargenUsd = Number(r.margen_usd || 0);

    const dev = devMap.get(r.mes) || {};
    const devBs = Number(dev.dev_bs || 0);
    const devUsd = Number(dev.dev_usd || 0);
    const devMargenBs = Number(dev.dev_margen_bs || 0);
    const devMargenUsd = Number(dev.dev_margen_usd || 0);

    const baseTotalBs = brutoBs - descBs;
    const baseTotalUsd = brutoUsd - descUsd;
    const baseMargenBs = brutoMargenBs - descBs;
    const baseMargenUsd = brutoMargenUsd - descUsd;

    const total_bs = baseTotalBs - devBs;
    const total_usd = baseTotalUsd - devUsd;
    const margen_bs = baseMargenBs - devMargenBs;
    const margen_usd = baseMargenUsd - devMargenUsd;
    return {
      mes: r.mes,
      total_bs,
      total_usd,
      margen_bs,
      margen_usd,
    };
  });
}

function getTendenciasMensuales(meses, empresaId) {
  const rows = getSeriesVentasMensuales(meses, empresaId);
  const enhanced = rows.map((row, idx) => {
    const prev = idx > 0 ? rows[idx - 1] : null;
    const delta = (curr, prevVal) => {
      const c = Number(curr || 0);
      const p = Number(prevVal || 0);
      const abs = c - p;
      const pct = p !== 0 ? abs / p : null;
      return { abs, pct };
    };
    return {
      ...row,
      delta_total_usd: delta(row.total_usd, prev?.total_usd),
      delta_margen_usd: delta(row.margen_usd, prev?.margen_usd),
    };
  });
  return enhanced;
}

function getTopClientes({ desde, hasta, limit, empresaId }) {
  // Ventas brutas por cliente
  const whereVentas = [];
  const paramsVentas = [];
  if (desde) { whereVentas.push("date(v.fecha) >= date(?)"); paramsVentas.push(desde); }
  if (hasta) { whereVentas.push("date(v.fecha) <= date(?)"); paramsVentas.push(hasta); }
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  const whereVentasSQL = whereVentas.length ? ('WHERE ' + whereVentas.join(' AND ')) : '';

  const ventasRows = db.prepare(`
      SELECT COALESCE(v.cliente, 'Sin nombre') AS cliente,
        COUNT(DISTINCT v.id) AS ventas,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      ${whereVentasSQL}
      GROUP BY cliente
    `).all(...paramsVentas);

  // Devoluciones agregadas por cliente
  const paramsDev = [];
  const whereDevParts = [];
  if (desde) { whereDevParts.push("date(d.fecha) >= date(?)"); paramsDev.push(desde); }
  if (hasta) { whereDevParts.push("date(d.fecha) <= date(?)"); paramsDev.push(hasta); }
  if (empresaId !== undefined && empresaId !== null) {
    whereDevParts.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDev.push(empresaId);
  }
  const whereDevSQL = whereDevParts.length ? ('WHERE ' + whereDevParts.join(' AND ')) : '';

  const devRows = db.prepare(`
      SELECT COALESCE(d.cliente, 'Sin nombre') AS cliente,
             SUM(d.total_bs) AS dev_bs,
             SUM(CASE WHEN COALESCE(d.tasa_bcv,0) != 0 THEN d.total_bs / d.tasa_bcv ELSE d.total_bs END) AS dev_usd
      FROM devoluciones d
      ${whereDevSQL}
      GROUP BY cliente
    `).all(...paramsDev);

  const devMap = new Map();
  for (const r of devRows) {
    devMap.set(r.cliente, r);
  }

  const netRows = ventasRows.map(r => {
    const dev = devMap.get(r.cliente) || {};
    const devBs = Number(dev.dev_bs || 0);
    const devUsd = Number(dev.dev_usd || 0);
    const total_bs = Number(r.total_bs || 0) - devBs;
    const total_usd = Number(r.total_usd || 0) - devUsd;
    return {
      cliente: r.cliente,
      ventas: r.ventas,
      total_bs,
      total_usd,
    };
  }).filter(r => r.total_usd > 0 || r.total_bs > 0);

  netRows.sort((a, b) => (b.total_usd || 0) - (a.total_usd || 0));
  return netRows.slice(0, limit);
}

function getAbcClientes({ desde, hasta, a_pct, b_pct, empresaId }) {
  const { a, b } = parseAB({ a_pct, b_pct });
  const where = [];
  const params = [];
  if (desde) { where.push("date(v.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(v.fecha) <= date(?)"); params.push(hasta); }
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones del ABC de clientes
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
      SELECT COALESCE(v.cliente, 'Sin nombre') AS cliente,
        COUNT(DISTINCT v.id) AS ventas,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      ${whereSQL}
      GROUP BY cliente
      ORDER BY total_usd DESC
    `).all(...params);

  return classifyABC(rows, 'total_usd', a, b);
}

function getVendedoresComparativa({ desde, hasta, empresaId }) {
  const whereVentas = [];
  const paramsVentas = [];
  if (desde) { whereVentas.push("date(v.fecha) >= date(?)"); paramsVentas.push(desde); }
  if (hasta) { whereVentas.push("date(v.fecha) <= date(?)"); paramsVentas.push(hasta); }
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  const whereVentasSQL = whereVentas.length ? ('WHERE ' + whereVentas.join(' AND ')) : '';

  const ventasRows = db.prepare(`
      SELECT COALESCE(u.nombre_completo, u.username, v.vendedor, '—') AS vendedor,
        COUNT(DISTINCT v.id) AS ventas,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS total_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS total_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      LEFT JOIN usuarios u ON u.id = v.usuario_id
      ${whereVentasSQL}
      GROUP BY vendedor
    `).all(...paramsVentas);

  const whereDevParts = [];
  const paramsDev = [];
  if (desde) { whereDevParts.push("date(d.fecha) >= date(?)"); paramsDev.push(desde); }
  if (hasta) { whereDevParts.push("date(d.fecha) <= date(?)"); paramsDev.push(hasta); }
  if (empresaId !== undefined && empresaId !== null) {
    whereDevParts.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDev.push(empresaId);
  }
  const whereDevSQL = whereDevParts.length ? ('WHERE ' + whereDevParts.join(' AND ')) : '';

  const devRows = db.prepare(`
      SELECT COALESCE(u.nombre_completo, u.username, v_orig.vendedor, '—') AS vendedor,
             SUM(d.total_bs) AS dev_bs,
             SUM(CASE WHEN COALESCE(d.tasa_bcv,0) != 0 THEN d.total_bs / d.tasa_bcv ELSE d.total_bs END) AS dev_usd
      FROM devoluciones d
      JOIN ventas v_orig ON v_orig.id = d.venta_original_id
      LEFT JOIN usuarios u ON u.id = v_orig.usuario_id
      ${whereDevSQL}
      GROUP BY vendedor
    `).all(...paramsDev);

  const devMap = new Map();
  for (const r of devRows) {
    devMap.set(r.vendedor, r);
  }

  const netRows = ventasRows.map(r => {
    const dev = devMap.get(r.vendedor) || {};
    const devBs = Number(dev.dev_bs || 0);
    const devUsd = Number(dev.dev_usd || 0);
    const total_bs = Number(r.total_bs || 0) - devBs;
    const total_usd = Number(r.total_usd || 0) - devUsd;
    return {
      vendedor: r.vendedor,
      ventas: r.ventas,
      total_bs,
      total_usd,
      margen_bs: total_bs, // margen se calcula en comparativas más avanzadas
      margen_usd: total_usd,
    };
  }).filter(r => r.total_usd > 0 || r.total_bs > 0);

  // Unificar posibles duplicados por el mismo nombre de vendedor
  // (por ejemplo, diferencias de espacios o ventas antiguas sin usuario asignado)
  const mergedMap = new Map();
  for (const row of netRows) {
    const key = (row.vendedor || '—').toString().trim().toLowerCase();
    const existing = mergedMap.get(key);
    if (!existing) {
      mergedMap.set(key, { ...row });
    } else {
      existing.ventas += row.ventas || 0;
      existing.total_bs += row.total_bs || 0;
      existing.total_usd += row.total_usd || 0;
      existing.margen_bs += row.margen_bs || 0;
      existing.margen_usd += row.margen_usd || 0;
    }
  }

  const mergedRows = Array.from(mergedMap.values())
    .filter(r => r.total_usd > 0 || r.total_bs > 0);

  mergedRows.sort((a, b) => (b.total_usd || 0) - (a.total_usd || 0));
  return mergedRows.slice(0, 50);
}

function getVendedoresRoi({ desde, hasta, empresaId }) {
  const where = [];
  const params = [];
  if (desde) { where.push("date(v.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(v.fecha) <= date(?)"); params.push(hasta); }
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones del ROI por vendedor
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
      SELECT COALESCE(u.nombre_completo, u.username, v.vendedor, '—') AS vendedor,
        COUNT(DISTINCT v.id) AS ventas,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS ingresos_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad) AS costos_usd,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS margen_bs,
        SUM((vd.precio_usd - COALESCE(vd.costo_usd, p.costo_usd, 0)) * vd.cantidad) AS margen_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      LEFT JOIN usuarios u ON u.id = v.usuario_id
      ${whereSQL}
      GROUP BY vendedor
      ORDER BY ingresos_usd DESC
      LIMIT 100
    `).all(...params);

  // Fusionar filas con el mismo nombre de vendedor (ignorando espacios/caso)
  const mergedMap = new Map();
  for (const r of rows) {
    const key = (r.vendedor || '—').toString().trim().toLowerCase();
    const existing = mergedMap.get(key);
    if (!existing) {
      mergedMap.set(key, { ...r });
    } else {
      existing.ventas += Number(r.ventas || 0);
      existing.ingresos_bs += Number(r.ingresos_bs || 0);
      existing.ingresos_usd += Number(r.ingresos_usd || 0);
      existing.costos_bs += Number(r.costos_bs || 0);
      existing.costos_usd += Number(r.costos_usd || 0);
      existing.margen_bs += Number(r.margen_bs || 0);
      existing.margen_usd += Number(r.margen_usd || 0);
    }
  }

  return Array.from(mergedMap.values()).map((r) => {
    const ingresos = Number(r.ingresos_usd || 0);
    const margen = Number(r.margen_usd || 0);
    const costos = Number(r.costos_usd || 0);
    return {
      ...r,
      margen_pct: ingresos !== 0 ? margen / ingresos : null,
      roi: costos !== 0 ? margen / costos : null,
    };
  });
}

function getMargenActual(empresaId) {
  // Ventas de HOY (ingresos y costos)
  const whereHoy = ["date(v.fecha) = date('now','localtime')"];
  const paramsHoy = [];
  appendEmpresaFilter(whereHoy, paramsHoy, { alias: 'v', empresaId });
  const whereSQLHoy = 'WHERE ' + whereHoy.join(' AND ');

  const ventasHoy = db.prepare(`
      SELECT 
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS ingresos_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad) AS costos_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      ${whereSQLHoy}
    `).get(...paramsHoy) || {};

  // Devoluciones de HOY (ingresos devueltos y costos asociados)
  const paramsDevHoy = [];
  const whereDevHoy = ["date(d.fecha) = date('now','localtime')"];
  if (empresaId !== undefined && empresaId !== null) {
    whereDevHoy.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDevHoy.push(empresaId);
  }
  const whereDevHoySQL = 'WHERE ' + whereDevHoy.join(' AND ');

  const devHoy = db.prepare(`
      SELECT 
        SUM(dd.subtotal_bs) AS ingresos_bs,
        SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd_orig.costo_usd, p.costo_usd,0) * dd.cantidad * COALESCE(d.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd_orig.costo_usd, p.costo_usd,0) * dd.cantidad) AS costos_usd
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v_orig ON v_orig.id = d.venta_original_id
      JOIN productos p ON p.id = dd.producto_id
      LEFT JOIN venta_detalle vd_orig ON vd_orig.venta_id = v_orig.id AND vd_orig.producto_id = dd.producto_id
      ${whereDevHoySQL}
    `).get(...paramsDevHoy) || {};

  // Descuentos de HOY
  const whereDescHoy = ["date(v.fecha) = date('now','localtime')"];
  const paramsDescHoy = [];
  appendEmpresaFilter(whereDescHoy, paramsDescHoy, { alias: 'v', empresaId });
  const whereDescHoySQL = 'WHERE ' + whereDescHoy.join(' AND ');

  const descHoy = db.prepare(`
      SELECT 
        SUM(COALESCE(v.descuento,0) * COALESCE(v.tasa_bcv,1)) AS desc_bs,
        SUM(COALESCE(v.descuento,0)) AS desc_usd
      FROM ventas v
      ${whereDescHoySQL}
    `).get(...paramsDescHoy) || {};

  // Ventas del MES
  const whereMes = ["strftime('%Y-%m', v.fecha) = strftime('%Y-%m', 'now','localtime')"];
  const paramsMes = [];
  appendEmpresaFilter(whereMes, paramsMes, { alias: 'v', empresaId });
  const whereSQLMes = 'WHERE ' + whereMes.join(' AND ');

  const ventasMes = db.prepare(`
      SELECT 
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS ingresos_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad) AS costos_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      ${whereSQLMes}
    `).get(...paramsMes) || {};

  const paramsDevMes = [];
  const whereDevMes = ["strftime('%Y-%m', d.fecha) = strftime('%Y-%m', 'now','localtime')"];
  if (empresaId !== undefined && empresaId !== null) {
    whereDevMes.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDevMes.push(empresaId);
  }
  const whereDevMesSQL = 'WHERE ' + whereDevMes.join(' AND ');

  const devMes = db.prepare(`
      SELECT 
        SUM(dd.subtotal_bs) AS ingresos_bs,
        SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd_orig.costo_usd, p.costo_usd,0) * dd.cantidad * COALESCE(d.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd_orig.costo_usd, p.costo_usd,0) * dd.cantidad) AS costos_usd
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v_orig ON v_orig.id = d.venta_original_id
      JOIN productos p ON p.id = dd.producto_id
      LEFT JOIN venta_detalle vd_orig ON vd_orig.venta_id = v_orig.id AND vd_orig.producto_id = dd.producto_id
      ${whereDevMesSQL}
    `).get(...paramsDevMes) || {};

  // Descuentos del MES
  const whereDescMes = ["strftime('%Y-%m', v.fecha) = strftime('%Y-%m', 'now','localtime')"];
  const paramsDescMes = [];
  appendEmpresaFilter(whereDescMes, paramsDescMes, { alias: 'v', empresaId });
  const whereDescMesSQL = 'WHERE ' + whereDescMes.join(' AND ');

  const descMes = db.prepare(`
      SELECT 
        SUM(COALESCE(v.descuento,0) * COALESCE(v.tasa_bcv,1)) AS desc_bs,
        SUM(COALESCE(v.descuento,0)) AS desc_usd
      FROM ventas v
      ${whereDescMesSQL}
    `).get(...paramsDescMes) || {};

  const calcNeto = (ventas, dev, desc) => {
    const desc_bs = Number(desc.desc_bs || 0);
    const desc_usd = Number(desc.desc_usd || 0);
    const ingresos_brutos_bs = Number(ventas.ingresos_bs || 0) - Number(dev.ingresos_bs || 0);
    const ingresos_brutos_usd = Number(ventas.ingresos_usd || 0) - Number(dev.ingresos_usd || 0);
    const ingresos_bs = ingresos_brutos_bs - desc_bs;
    const ingresos_usd = ingresos_brutos_usd - desc_usd;
    const costos_bs = Number(ventas.costos_bs || 0) - Number(dev.costos_bs || 0);
    const costos_usd = Number(ventas.costos_usd || 0) - Number(dev.costos_usd || 0);
    return {
      ingresos_bs,
      ingresos_usd,
      costos_bs,
      costos_usd,
      margen_bs: ingresos_bs - costos_bs,
      margen_usd: ingresos_usd - costos_usd,
    };
  };

  return { hoy: calcNeto(ventasHoy, devHoy, descHoy), mes: calcNeto(ventasMes, devMes, descMes) };
}

function getVendedoresRanking({ desde, hasta, empresaId }) {
  const whereVentas = [];
  const paramsVentas = [];
  if (desde) { whereVentas.push("date(v.fecha) >= date(?)"); paramsVentas.push(desde); }
  if (hasta) { whereVentas.push("date(v.fecha) <= date(?)"); paramsVentas.push(hasta); }
  appendEmpresaFilter(whereVentas, paramsVentas, { alias: 'v', empresaId });
  const whereVentasSQL = whereVentas.length ? ('WHERE ' + whereVentas.join(' AND ')) : '';

  const ventasRows = db.prepare(`
  SELECT COALESCE(u.nombre_completo, u.username, v.vendedor, '—') as vendedor,
             COUNT(DISTINCT v.id) as ventas,
             COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))), 0) as total_bs,
             COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)))/NULLIF(v.tasa_bcv,0),
                      SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))),0) as total_usd,
             COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad * COALESCE(v.tasa_bcv,1)),0) as costo_bs,
             COALESCE(SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad),0) as costo_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
  LEFT JOIN usuarios u ON u.id = v.usuario_id
      ${whereVentasSQL}
      GROUP BY vendedor
    `).all(...paramsVentas);

  // Descuentos por vendedor
  const descRows = db.prepare(`
      SELECT COALESCE(u.nombre_completo, u.username, v.vendedor, '—') as vendedor,
             SUM(COALESCE(v.descuento,0) * COALESCE(v.tasa_bcv,1)) as desc_bs,
             SUM(COALESCE(v.descuento,0)) as desc_usd
      FROM ventas v
      LEFT JOIN usuarios u ON u.id = v.usuario_id
      ${whereVentasSQL}
      GROUP BY vendedor
    `).all(...paramsVentas);

  const whereDevParts = [];
  const paramsDev = [];
  if (desde) { whereDevParts.push("date(d.fecha) >= date(?)"); paramsDev.push(desde); }
  if (hasta) { whereDevParts.push("date(d.fecha) <= date(?)"); paramsDev.push(hasta); }
  if (empresaId !== undefined && empresaId !== null) {
    whereDevParts.push(`EXISTS (
      SELECT 1 FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      WHERE v.id = d.venta_original_id AND u.empresa_id = ?
    )`);
    paramsDev.push(empresaId);
  }
  const whereDevSQL = whereDevParts.length ? ('WHERE ' + whereDevParts.join(' AND ')) : '';

  const devRows = db.prepare(`
        SELECT COALESCE(u.nombre_completo, u.username, v_orig.vendedor, '—') as vendedor,
          SUM(dd.subtotal_bs) as dev_bs,
          SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) as dev_usd,
          SUM(COALESCE(vd_orig.costo_usd, p.costo_usd,0) * dd.cantidad * COALESCE(d.tasa_bcv,1)) as dev_costo_bs,
          SUM(COALESCE(vd_orig.costo_usd, p.costo_usd,0) * dd.cantidad) as dev_costo_usd
        FROM devolucion_detalle dd
        JOIN devoluciones d ON d.id = dd.devolucion_id
        JOIN ventas v_orig ON v_orig.id = d.venta_original_id
        JOIN productos p ON p.id = dd.producto_id
        LEFT JOIN venta_detalle vd_orig ON vd_orig.venta_id = v_orig.id AND vd_orig.producto_id = dd.producto_id
        LEFT JOIN usuarios u ON u.id = v_orig.usuario_id
      ${whereDevSQL}
      GROUP BY vendedor
    `).all(...paramsDev);

  const devMap = new Map();
  for (const r of devRows) {
    devMap.set(r.vendedor, r);
  }

  const descMap = new Map();
  for (const r of descRows) {
    descMap.set(r.vendedor, r);
  }

  const netRows = ventasRows.map(r => {
    const desc = descMap.get(r.vendedor) || {};
    const descBs = Number(desc.desc_bs || 0);
    const descUsd = Number(desc.desc_usd || 0);

    const dev = devMap.get(r.vendedor) || {};
    const devBs = Number(dev.dev_bs || 0);
    const devUsd = Number(dev.dev_usd || 0);
    const devCostoBs = Number(dev.dev_costo_bs || 0);
    const devCostoUsd = Number(dev.dev_costo_usd || 0);
    const brutoBs = Number(r.total_bs || 0);
    const brutoUsd = Number(r.total_usd || 0);
    const total_bs = brutoBs - descBs - devBs;
    const total_usd = brutoUsd - descUsd - devUsd;
    const costo_bs = Number(r.costo_bs || 0) - devCostoBs;
    const costo_usd = Number(r.costo_usd || 0) - devCostoUsd;
    return {
      vendedor: r.vendedor,
      ventas: r.ventas,
      total_bs,
      total_usd,
      costo_bs,
      costo_usd,
      margen_bs: total_bs - costo_bs,
      margen_usd: total_usd - costo_usd,
    };
  }).filter(r => r.total_usd > 0 || r.total_bs > 0);

  // Fusionar posibles duplicados del mismo vendedor (espacios, ventas sin usuario, etc.)
  const mergedMap = new Map();
  for (const row of netRows) {
    const key = (row.vendedor || '—').toString().trim().toLowerCase();
    const existing = mergedMap.get(key);
    if (!existing) {
      mergedMap.set(key, { ...row });
    } else {
      existing.ventas += row.ventas || 0;
      existing.total_bs += row.total_bs || 0;
      existing.total_usd += row.total_usd || 0;
      existing.costo_bs += row.costo_bs || 0;
      existing.costo_usd += row.costo_usd || 0;
      existing.margen_bs += row.margen_bs || 0;
      existing.margen_usd += row.margen_usd || 0;
    }
  }

  const mergedRows = Array.from(mergedMap.values())
    .filter(r => r.total_usd > 0 || r.total_bs > 0);

  mergedRows.sort((a, b) => (b.total_usd || 0) - (a.total_usd || 0));
  return mergedRows.slice(0, 100);
}

function getComisionesVendedores({ desde, hasta, cliente, vendedor, metodo, empresaId }) {
  const where = [];
  const params = [];
  if (desde) { where.push("date(v.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(v.fecha) <= date(?)"); params.push(hasta); }
  if (cliente) { where.push("(v.cliente LIKE ? OR v.cedula LIKE ? OR v.telefono LIKE ?)"); params.push('%' + cliente + '%', '%' + cliente + '%', '%' + cliente + '%'); }
  if (vendedor) { where.push("COALESCE(u.nombre_completo, u.username, v.vendedor) LIKE ?"); params.push('%' + vendedor + '%'); }
  appendMetodoFilter(where, params, metodo, { alias: 'v' });
  if (empresaId !== undefined && empresaId !== null) {
    where.push('u.empresa_id = ?');
    params.push(empresaId);
  }
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
      SELECT 
        u.id AS usuario_id,
        u.username,
        u.nombre_completo,
        u.rol,
        COALESCE(u.comision_pct, 0) AS comision_pct,
        COUNT(DISTINCT v.id) AS ventas,
        COALESCE(SUM(v.total_bs), 0) AS total_bs,
        COALESCE(
          SUM(CASE 
                WHEN COALESCE(v.total_bs, 0) != 0 AND COALESCE(v.tasa_bcv, 0) != 0 THEN v.total_bs / v.tasa_bcv
                ELSE v.total_bs
              END),
          0
        ) AS total_usd
      FROM ventas v
      JOIN usuarios u ON u.id = v.usuario_id
      ${whereSQL}
      GROUP BY u.id, u.username, u.nombre_completo, u.rol, u.comision_pct
    `).all(...params);

  // Devoluciones asociadas a las ventas de cada vendedor
  const devRows = db.prepare(`
      SELECT 
        u.id AS usuario_id,
        SUM(dd.subtotal_bs) AS dev_bs,
        SUM(dd.subtotal_bs / COALESCE(NULLIF(d.tasa_bcv,0),1)) AS dev_usd
      FROM devolucion_detalle dd
      JOIN devoluciones d ON d.id = dd.devolucion_id
      JOIN ventas v ON v.id = d.venta_original_id
      JOIN usuarios u ON u.id = v.usuario_id
      ${whereSQL}
      GROUP BY u.id
    `).all(...params);

  const devMap = new Map();
  devRows.forEach(r => {
    devMap.set(r.usuario_id, {
      dev_bs: Number(r.dev_bs || 0),
      dev_usd: Number(r.dev_usd || 0),
    });
  });

  return rows.map(r => {
    const dev = devMap.get(r.usuario_id) || { dev_bs: 0, dev_usd: 0 };
    const total_bs = Number(r.total_bs || 0) - dev.dev_bs;
    const total_usd = Number(r.total_usd || 0) - dev.dev_usd;
    const pct = Math.max(0, Math.min(100, Number(r.comision_pct || 0))) / 100;
    const comision_bs = total_bs * pct;
    const comision_usd = total_usd * pct;
    return {
      ...r,
      total_bs,
      total_usd,
      comision_bs,
      comision_usd,
    };
  }).filter(r => r.total_usd > 0 || r.total_bs > 0)
    .sort((a, b) => (b.total_usd || 0) - (a.total_usd || 0));
}

function getHistorialCliente({ q, limit = 100, offset = 0, empresaId }) {
  if (!q || !q.trim()) return [];
  const lim = Math.min(Math.max(parseInt(limit) || 100, 1), 500);
  const off = Math.max(parseInt(offset) || 0, 0);
  const like = `%${q}%`;
  const where = ["(v.cliente LIKE ? OR v.cedula LIKE ? OR v.telefono LIKE ?)"];
  const params = [like, like, like];
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  const whereSQL = 'WHERE ' + where.join(' AND ');
  return db.prepare(`
    SELECT v.id, v.fecha, v.cliente, v.vendedor, v.metodo_pago, v.tasa_bcv,
      COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))), v.total_bs, 0) as total_bs,
      COALESCE(SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)))/NULLIF(v.tasa_bcv,0),
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))), v.total_bs) as total_usd
    FROM ventas v
    JOIN venta_detalle vd ON vd.venta_id = v.id
    ${whereSQL}
    GROUP BY v.id
    ORDER BY v.fecha DESC
    LIMIT ? OFFSET ?
  `).all(...params, lim, off);
}

function getRentabilidadCategorias({ desde, hasta, empresaId }) {
  const where = [];
  const params = [];
  if (desde) { where.push("date(v.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(v.fecha) <= date(?)"); params.push(hasta); }
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones de la rentabilidad por categoría
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
      SELECT COALESCE(NULLIF(TRIM(p.categoria), ''), 'Sin categoría') AS categoria,
        SUM(vd.cantidad) AS total_qty,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS ingresos_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad) AS costos_usd
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id
      JOIN productos p ON p.id = vd.producto_id
      ${whereSQL}
      GROUP BY categoria
      ORDER BY ingresos_usd DESC
    `).all(...params);

  return rows.map((r) => {
    const ingresosUsd = Number(r.ingresos_usd || 0);
    const costosUsd = Number(r.costos_usd || 0);
    const margenUsd = ingresosUsd - costosUsd;
    const ingresosBs = Number(r.ingresos_bs || 0);
    const costosBs = Number(r.costos_bs || 0);
    const margenBs = ingresosBs - costosBs;
    return {
      ...r,
      ingresos_bs: ingresosBs,
      ingresos_usd: ingresosUsd,
      costos_bs: costosBs,
      costos_usd: costosUsd,
      margen_bs: margenBs,
      margen_usd: margenUsd,
      margen_pct: ingresosUsd !== 0 ? margenUsd / ingresosUsd : null,
    };
  });
}

function getRentabilidadProveedores({ desde, hasta, empresaId }) {
  const where = [];
  const params = [];
  if (desde) { where.push("date(v.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(v.fecha) <= date(?)"); params.push(hasta); }
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones de la rentabilidad por proveedor
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const rows = db.prepare(`
      SELECT COALESCE(pr.nombre, 'Sin proveedor') AS proveedor,
        pr.id AS proveedor_id,
        SUM(vd.cantidad) AS total_qty,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS ingresos_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd, 0) * vd.cantidad) AS costos_usd
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id
      JOIN productos p ON p.id = vd.producto_id
      LEFT JOIN proveedores pr ON pr.id = p.proveedor_id
      ${whereSQL}
      GROUP BY proveedor_id, proveedor
      ORDER BY ingresos_usd DESC
    `).all(...params);

  return rows.map((r) => {
    const ingresosUsd = Number(r.ingresos_usd || 0);
    const costosUsd = Number(r.costos_usd || 0);
    const margenUsd = ingresosUsd - costosUsd;
    const ingresosBs = Number(r.ingresos_bs || 0);
    const costosBs = Number(r.costos_bs || 0);
    const margenBs = ingresosBs - costosBs;
    return {
      ...r,
      ingresos_bs: ingresosBs,
      ingresos_usd: ingresosUsd,
      costos_bs: costosBs,
      costos_usd: costosUsd,
      margen_bs: margenBs,
      margen_usd: margenUsd,
      margen_pct: ingresosUsd !== 0 ? margenUsd / ingresosUsd : null,
    };
  });
}

function getResumenFinanciero({ desde, hasta, empresaId }) {
  const where = [];
  const params = [];
  if (desde) { where.push("date(v.fecha) >= date(?)"); params.push(desde); }
  if (hasta) { where.push("date(v.fecha) <= date(?)"); params.push(hasta); }
  appendEmpresaFilter(where, params, { alias: 'v', empresaId });
  // Excluir ventas con devoluciones del resumen financiero
  where.push('NOT EXISTS (SELECT 1 FROM devoluciones d WHERE d.venta_original_id = v.id)');
  const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const row = db.prepare(`
      SELECT 
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1))) AS ingresos_bs,
        SUM(COALESCE(vd.subtotal_bs, vd.precio_usd * vd.cantidad * COALESCE(v.tasa_bcv,1)) / COALESCE(NULLIF(v.tasa_bcv,0),1)) AS ingresos_usd,
        SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad * COALESCE(v.tasa_bcv,1)) AS costos_bs,
        SUM(COALESCE(vd.costo_usd, p.costo_usd,0) * vd.cantidad) AS costos_usd
      FROM ventas v
      JOIN venta_detalle vd ON vd.venta_id = v.id
      JOIN productos p ON p.id = vd.producto_id
      ${whereSQL}
    `).get(...params) || {};

  const ingresosBs = Number(row.ingresos_bs || 0);
  const ingresosUsd = Number(row.ingresos_usd || 0);
  const costosBs = Number(row.costos_bs || 0);
  const costosUsd = Number(row.costos_usd || 0);
  const margenBs = ingresosBs - costosBs;
  const margenUsd = ingresosUsd - costosUsd;

  return {
    ingresos_bs: ingresosBs,
    ingresos_usd: ingresosUsd,
    costos_bs: costosBs,
    costos_usd: costosUsd,
    margen_bs: margenBs,
    margen_usd: margenUsd,
    margen_pct: ingresosUsd !== 0 ? margenUsd / ingresosUsd : null,
  };
}

function buildRentabilidadCategoriasCsv(params, empresaId) {
  const rows = getRentabilidadCategorias({ ...params, empresaId });
  const header = ['categoria', 'total_qty', 'ingresos_bs', 'ingresos_usd', 'costos_bs', 'costos_usd', 'margen_bs', 'margen_usd', 'margen_pct'];
  const toCsv = (val) => {
    if (val === null || val === undefined) return '';
    const s = String(val);
    if (/[",\n\r;]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = rows.map(r => header.map(h => toCsv(r[h])).join(';'));
  const csv = '\uFEFF' + header.join(';') + '\r\n' + lines.join('\r\n');
  return csv;
}

function buildRentabilidadProveedoresCsv(params, empresaId) {
  const rows = getRentabilidadProveedores({ ...params, empresaId });
  const header = ['proveedor_id', 'proveedor', 'total_qty', 'ingresos_bs', 'ingresos_usd', 'costos_bs', 'costos_usd', 'margen_bs', 'margen_usd', 'margen_pct'];
  const toCsv = (val) => {
    if (val === null || val === undefined) return '';
    const s = String(val);
    if (/[",\n\r;]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = rows.map(r => header.map(h => toCsv(r[h])).join(';'));
  const csv = '\uFEFF' + header.join(';') + '\r\n' + lines.join('\r\n');
  return csv;
}

function buildComisionesVendedoresCsv(params, empresaId) {
  const rows = getComisionesVendedores({ ...params, empresaId });
  const header = ['usuario_id', 'username', 'nombre_completo', 'rol', 'comision_pct', 'ventas', 'total_bs', 'total_usd', 'comision_bs', 'comision_usd'];
  const toCsv = (val) => {
    if (val === null || val === undefined) return '';
    const s = String(val);
    if (/[",\n\r;]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = rows.map(r => header.map(h => toCsv(r[h])).join(';'));
  const csv = '\uFEFF' + header.join(';') + '\r\n' + lines.join('\r\n');
  return csv;
}

module.exports = {
  getVentasSinDevolucion,
  getVentasRango,
  buildVentasRangoCsv,
  getKpis,
  getTopProductos,
  getMargenProductos,
  getAbcProductos,
  getInventario,
  getInventarioHistorico,
  getVentaConDetalles,
  getBajoStock,
  getSeriesVentasDiarias,
  getSeriesVentasMensuales,
  getTendenciasMensuales,
  getTopClientes,
  getAbcClientes,
  getVendedoresComparativa,
  getVendedoresRoi,
  getMargenActual,
  getComisionesVendedores,
  getVendedoresRanking,
  getHistorialCliente,
  getRentabilidadCategorias,
  getRentabilidadProveedores,
  getResumenFinanciero,
  buildRentabilidadCategoriasCsv,
  buildRentabilidadProveedoresCsv,
  buildComisionesVendedoresCsv,
};
