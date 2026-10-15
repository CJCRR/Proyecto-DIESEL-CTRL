const express = require('express');
const router = express.Router();
const db = require('../db');
const logger = require('../services/logger');
const { requireAuth, requireRole } = require('./auth');
const { body, query, validate } = require('../middleware/validation');
const { aplicarCreacionProducto, aplicarActualizacionProducto } = require('../services/productSyncService');
const { aplicarAjusteStock } = require('../services/stockSyncService');

function agregarMetricaVenta(empresaId, payload) {
  if (!empresaId || !payload) return;

  const fechaIso = payload.fecha || new Date().toISOString();
  const fechaDia = String(fechaIso).split('T')[0];

  let totalBs = Number(payload.total_bs || 0) || 0;
  let totalUsd = Number(payload.total_usd || 0) || 0;

  const tasa = Number(payload.tasa_bcv || 0) || 0;

  if ((!totalBs || totalBs <= 0) && Array.isArray(payload.items)) {
    for (const it of payload.items) {
      const cantidad = Number(it.cantidad || 0) || 0;
      const precioUsd = Number(it.precio_usd || 0) || 0;
      const subBs = it.subtotal_bs != null
        ? Number(it.subtotal_bs || 0)
        : (tasa > 0 ? cantidad * precioUsd * tasa : 0);
      totalBs += subBs;
      totalUsd += (precioUsd * cantidad);
    }
  }

  if ((!totalUsd || totalUsd <= 0) && tasa > 0 && totalBs > 0) {
    totalUsd = totalBs / tasa;
  }

  const stmt = db.prepare(`
    INSERT INTO empresa_metricas_diarias (empresa_id, fecha, ventas_count, total_bs, total_usd)
    VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(empresa_id, fecha) DO UPDATE SET
      ventas_count = ventas_count + 1,
      total_bs = total_bs + excluded.total_bs,
      total_usd = total_usd + excluded.total_usd,
      actualizado_en = datetime('now')
  `);

  stmt.run(empresaId, fechaDia, totalBs, totalUsd);
}

// Validaciones para push de sincronización
const syncPushValidaciones = [
  body('origen')
    .optional()
    .isString()
    .isLength({ max: 50 })
    .withMessage('Origen inválido'),
  body('eventos')
    .isArray({ min: 1 })
    .withMessage('Se requiere un arreglo de eventos'),
  body('eventos.*.evento_uid')
    .notEmpty()
    .isString()
    .isLength({ max: 120 })
    .withMessage('evento_uid es requerido y debe ser un string'),
  body('eventos.*.tipo')
    .notEmpty()
    .isString()
    .isLength({ max: 50 })
    .withMessage('tipo es requerido y debe ser un string'),
  body('eventos.*.entidad')
    .notEmpty()
    .isString()
    .isLength({ max: 50 })
    .withMessage('entidad es requerida y debe ser un string'),
  body('eventos.*.payload')
    .optional()
    .isObject()
    .withMessage('payload debe ser un objeto'),
];

const syncPullValidaciones = [
  query('desde_id')
    .optional()
    .isInt({ min: 0 })
    .withMessage('desde_id inválido'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('limit debe estar entre 1 y 100'),
];

const syncRevisionValidaciones = [
  body('estado')
    .isIn(['pendiente', 'revisado'])
    .withMessage('Estado de revisión inválido'),
];

const syncProductoAplicarValidaciones = [
  body('evento_uid').notEmpty().isString().isLength({ max: 120 }).withMessage('evento_uid es requerido'),
  body('payload').isObject().withMessage('payload debe ser un objeto'),
];

// Validaciones para reportes
const reportesValidaciones = [
  query('desde')
    .optional()
    .isISO8601()
    .withMessage('Fecha desde inválida'),
  query('hasta')
    .optional()
    .isISO8601()
    .withMessage('Fecha hasta inválida'),
];

// POST /sync/push - recibir lote de eventos desde una instalación local
router.post('/push', requireAuth, validate(syncPushValidaciones), (req, res) => {
  const usuario = req.usuario;

  if (!usuario || !usuario.empresa_id) {
    return res.status(400).json({ error: 'Solo usuarios de empresa pueden sincronizar datos' });
  }

  const { origen, eventos } = req.body || {};

  if (!Array.isArray(eventos) || eventos.length === 0) {
    return res.status(400).json({ error: 'Se requiere un arreglo de eventos' });
  }

  const origenStr = String(origen || 'local');

  const tx = db.transaction((items) => {
    const insertInbox = db.prepare(`
      INSERT OR IGNORE INTO sync_inbox (empresa_id, origen, evento_uid, tipo, entidad, payload_original)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const results = [];

    for (const ev of items) {
      const { evento_uid, tipo, entidad, payload } = ev || {};
      if (!evento_uid || !tipo || !entidad) {
        results.push({ evento_uid: evento_uid || null, status: 'error', error: 'Evento inválido: faltan campos requeridos' });
        continue;
      }

      try {
        const info = insertInbox.run(
          usuario.empresa_id,
          origenStr,
          String(evento_uid),
          String(tipo),
          String(entidad),
          JSON.stringify(payload || {})
        );

        if (info.changes > 0) {
          // Evento nuevo: actualizar métricas si es una venta
          if (String(tipo) === 'venta_registrada' && String(entidad) === 'venta') {
            try {
              agregarMetricaVenta(usuario.empresa_id, payload || {});
            } catch (e) {
              // No se rompe la sync si falla la métrica
            }
          }
          results.push({ evento_uid, status: 'ok' });
        } else {
          // Evento duplicado (ya procesado)
          results.push({ evento_uid, status: 'duplicado' });
        }
      } catch (err) {
        results.push({ evento_uid, status: 'error', error: err.message });
      }
    }

    return results;
  });

  try {
    const results = tx(eventos);
    res.json({ success: true, results });
  } catch (err) {
    logger.error('Error en /sync/push:', { message: err.message, stack: err.stack });
    res.status(500).json({ error: 'Error al procesar sincronización' });
  }
});

router.post('/productos/apply', requireAuth, validate(syncProductoAplicarValidaciones), (req, res) => {
  const usuario = req.usuario;
  if (!usuario?.empresa_id) {
    return res.status(400).json({ error: 'Solo usuarios de empresa pueden sincronizar productos' });
  }

  try {
    const aplicar = req.body.payload?.operacion === 'actualizar'
      ? aplicarActualizacionProducto
      : aplicarCreacionProducto;
    const resultado = aplicar({
      empresaId: usuario.empresa_id,
      eventoUid: req.body.evento_uid,
      payload: req.body.payload,
      usuarioId: usuario.id || null,
    });

    if (resultado.estado === 'aplicado') return res.status(201).json({ success: true, ...resultado });
    if (resultado.estado === 'duplicado') return res.json({ success: true, ...resultado });
    if (resultado.estado === 'conflicto_empresa') return res.status(409).json({ error: 'El evento pertenece a otra empresa' });
    if (resultado.estado === 'conflicto') return res.status(409).json({ error: resultado.detalle || 'Conflicto aplicando producto' });
    return res.status(400).json({ error: resultado.detalle || 'Datos de producto inválidos' });
  } catch (err) {
    logger.error('Error aplicando producto offline:', { message: err.message, stack: err.stack });
    return res.status(500).json({ error: 'No se pudo aplicar el producto' });
  }
});

router.post('/ajustes/apply', requireAuth, validate(syncProductoAplicarValidaciones), (req, res) => {
  const usuario = req.usuario;
  if (!usuario?.empresa_id) {
    return res.status(400).json({ error: 'Solo usuarios de empresa pueden sincronizar ajustes' });
  }

  try {
    const resultado = aplicarAjusteStock({
      empresaId: usuario.empresa_id,
      eventoUid: req.body.evento_uid,
      payload: req.body.payload,
      usuarioId: usuario.id || null,
    });
    if (resultado.estado === 'aplicado') return res.status(201).json({ success: true, ...resultado });
    if (resultado.estado === 'duplicado') return res.json({ success: true, ...resultado });
    if (resultado.estado === 'conflicto_empresa') return res.status(409).json({ error: 'El evento pertenece a otra empresa' });
    if (resultado.estado === 'conflicto') return res.status(409).json({ error: resultado.detalle || 'Conflicto aplicando ajuste' });
    return res.status(400).json({ error: resultado.detalle || 'Datos de ajuste inválidos' });
  } catch (err) {
    logger.error('Error aplicando ajuste offline:', { message: err.message, stack: err.stack });
    return res.status(500).json({ error: 'No se pudo aplicar el ajuste' });
  }
});

// GET /sync/pull - devolver eventos pendientes desde la nube hacia una instalación local
router.get('/pull', requireAuth, requireRole('admin', 'admin_empresa'), validate(syncPullValidaciones), (req, res) => {
  const usuario = req.usuario;

  if (!usuario || !usuario.empresa_id) {
    return res.status(400).json({ error: 'Solo usuarios de empresa pueden sincronizar datos' });
  }

  const desdeId = Number.parseInt(req.query.desde_id || '0', 10) || 0;
  const limit = Math.min(Number.parseInt(req.query.limit || '50', 10) || 50, 100);

  try {
    const rows = db.prepare(`
      SELECT id, origen, evento_uid, tipo, entidad, payload_original, aplicado_en,
        revision_estado, revisado_en, revisado_por
      FROM sync_inbox
      WHERE empresa_id = ? AND id > ?
      ORDER BY id ASC
      LIMIT ?
    `).all(usuario.empresa_id, desdeId, limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const eventos = page.map((row) => {
      let payload = {};
      try {
        payload = row.payload_original ? JSON.parse(row.payload_original) : {};
      } catch (_) { }
      return {
        cursor: row.id,
        origen: row.origen,
        evento_uid: row.evento_uid,
        tipo: row.tipo,
        entidad: row.entidad,
        payload,
        aplicado_en: row.aplicado_en,
        revision_estado: row.revision_estado || 'pendiente',
        revisado_en: row.revisado_en,
        revisado_por: row.revisado_por,
      };
    });

    res.json({
      success: true,
      eventos,
      next_cursor: eventos.length ? eventos[eventos.length - 1].cursor : desdeId,
      has_more: hasMore,
    });
  } catch (err) {
    logger.error('Error en /sync/pull:', { message: err.message, stack: err.stack });
    res.status(500).json({ error: 'Error al obtener sincronización pendiente' });
  }
});

router.patch('/events/:eventoUid/revision', requireAuth, requireRole('admin', 'admin_empresa'), validate(syncRevisionValidaciones), (req, res) => {
  const usuario = req.usuario;
  const eventoUid = String(req.params.eventoUid || '').trim();
  const estado = String(req.body?.estado || '').trim();

  if (!usuario?.empresa_id || !eventoUid) {
    return res.status(400).json({ error: 'Evento inválido' });
  }

  try {
    const info = db.prepare(`
      UPDATE sync_inbox
      SET revision_estado = ?,
          revisado_en = CASE WHEN ? = 'revisado' THEN datetime('now') ELSE NULL END,
          revisado_por = CASE WHEN ? = 'revisado' THEN ? ELSE NULL END
      WHERE empresa_id = ? AND evento_uid = ?
    `).run(estado, estado, estado, usuario.id || null, usuario.empresa_id, eventoUid);

    if (!info.changes) return res.status(404).json({ error: 'Evento no encontrado' });
    return res.json({ success: true, evento_uid: eventoUid, revision_estado: estado });
  } catch (err) {
    logger.error('Error actualizando revisión de sync:', { message: err.message, stack: err.stack });
    return res.status(500).json({ error: 'No se pudo actualizar la revisión del evento' });
  }
});

router.patch('/events/revision-all', requireAuth, requireRole('admin', 'admin_empresa'), validate(syncRevisionValidaciones), (req, res) => {
  const usuario = req.usuario;
  const estado = String(req.body?.estado || '').trim();

  if (!usuario?.empresa_id) {
    return res.status(400).json({ error: 'Empresa inválida' });
  }

  try {
    const info = db.prepare(`
      UPDATE sync_inbox
      SET revision_estado = ?,
          revisado_en = CASE WHEN ? = 'revisado' THEN datetime('now') ELSE NULL END,
          revisado_por = CASE WHEN ? = 'revisado' THEN ? ELSE NULL END
      WHERE empresa_id = ?
        AND (? != 'revisado' OR revision_estado != 'revisado')
    `).run(estado, estado, estado, usuario.id || null, usuario.empresa_id, estado);

    return res.json({ success: true, actualizados: info.changes, revision_estado: estado });
  } catch (err) {
    logger.error('Error actualizando revisión masiva de sync:', { message: err.message, stack: err.stack });
    return res.status(500).json({ error: 'No se pudo actualizar la revisión de los eventos' });
  }
});

// GET /sync/reportes/empresas-diario - resumen tipo "Drive" por empresa (solo superadmin)
router.get('/reportes/empresas-diario', requireAuth, requireRole('superadmin'), validate(reportesValidaciones), (req, res) => {
  const { desde, hasta } = req.query;

  try {
    const where = [];
    const params = [];

    if (desde) {
      where.push('m.fecha >= ?');
      params.push(String(desde));
    }
    if (hasta) {
      where.push('m.fecha <= ?');
      params.push(String(hasta));
    }

    let sql = `
      SELECT
        e.id AS empresa_id,
        e.nombre,
        e.codigo,
        m.fecha,
        m.ventas_count,
        m.total_bs,
        m.total_usd
      FROM empresa_metricas_diarias m
      JOIN empresas e ON e.id = m.empresa_id
    `;

    if (where.length) {
      sql += ' WHERE ' + where.join(' AND ');
    }

    sql += ' ORDER BY e.nombre ASC, m.fecha DESC';

    const filas = db.prepare(sql).all(...params);
    res.json(filas);
  } catch (err) {
    logger.error('Error en /sync/reportes/empresas-diario:', { message: err.message, stack: err.stack });
    res.status(500).json({ error: 'Error al obtener reporte de empresas' });
  }
});

module.exports = router;