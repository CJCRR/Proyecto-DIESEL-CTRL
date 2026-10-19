const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth, requireRole } = require('./auth');
const { registrarAuditoria } = require('../services/auditLogService');
const { getOrCreatePrincipalDepositoId, resolveDepositForProduct } = require('../services/depositosUtils');
const { body, query, validate } = require('../middleware/validation');

const MAX_IMPORT_ROWS = 5000;
const MAX_FIELD_LEN = 200;

function normalizeMarcaText(raw) {
    return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

function splitMarcaTokens(raw) {
    const text = normalizeMarcaText(raw);
    if (!text) return [];
    return text
        .split('/')
        .map((part) => normalizeMarcaText(part))
        .filter(Boolean);
}

function uniqueMarcaList(values = []) {
    const seen = new Set();
    const result = [];
    values.forEach((value) => {
        splitMarcaTokens(value).forEach((marca) => {
            const key = marca.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            result.push(marca.slice(0, MAX_FIELD_LEN));
        });
    });
    return result;
}

function normalizePrimaryMarca(raw) {
    const text = normalizeMarcaText(raw);
    if (!text) return null;
    const tokens = splitMarcaTokens(text);
    if (tokens.length === 1) {
        return tokens[0].slice(0, MAX_FIELD_LEN);
    }
    const looksLikeLegacyCompound = text.includes(' / ') || text.startsWith('/') || text.endsWith('/');
    if (looksLikeLegacyCompound) {
        return tokens[0].slice(0, MAX_FIELD_LEN);
    }
    return text.slice(0, MAX_FIELD_LEN);
}

function pickDominantMarca(totalsMap) {
    let bestMarca = null;
    let bestQty = -1;
    for (const [marca, cantidad] of totalsMap.entries()) {
        const qty = Number(cantidad || 0) || 0;
        if (qty > bestQty) {
            bestMarca = marca;
            bestQty = qty;
            continue;
        }
        if (qty === bestQty && bestMarca && String(marca).localeCompare(bestMarca, 'es', { sensitivity: 'base' }) < 0) {
            bestMarca = marca;
        }
    }
    return bestMarca;
}

function normalizeStockPorDeposito(items = []) {
    const result = new Map();
    for (const raw of items) {
        const depositoId = raw && raw.deposito_id != null ? parseInt(raw.deposito_id, 10) || 0 : 0;
        const cantidad = Number(raw && raw.cantidad != null ? raw.cantidad : 0);
        if (!depositoId || !Number.isFinite(cantidad) || cantidad < 0) continue;
        result.set(depositoId, cantidad);
    }
    return result;
}

function stockMapToRows(stockMap) {
    return Array.from(stockMap.entries())
        .map(([deposito_id, cantidad]) => ({ deposito_id: Number(deposito_id), cantidad: Number(cantidad || 0) || 0 }))
        .sort((a, b) => a.deposito_id - b.deposito_id);
}

function sumStockRows(rows = []) {
    return rows.reduce((acc, row) => acc + (Number(row && row.cantidad || 0) || 0), 0);
}

function safeJsonParse(raw, fallback = null) {
    if (!raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_err) {
        return fallback;
    }
}

function buildInClause(values = []) {
    return values.map(() => '?').join(', ');
}

function getProductoContextByCodigo(codigo, empresaId) {
    const rows = db.prepare(`
        SELECT id, codigo, descripcion, marca, activo
        FROM productos
        WHERE codigo = ? AND empresa_id = ?
        ORDER BY activo DESC, id ASC
    `).all(codigo, empresaId);

    if (!rows.length) return null;

    const producto = rows.find((row) => Number(row && row.activo || 0) === 1) || rows[0];
    return {
        producto,
        productoIds: rows.map((row) => Number(row.id)).filter((id) => Number.isFinite(id) && id > 0),
    };
}

// POST /admin/productos - Crear nuevo producto
router.post(
    '/',
    requireAuth,
    validate([
        body('codigo')
            .isString().withMessage('El código es obligatorio')
            .trim()
            .isLength({ min: 3, max: MAX_FIELD_LEN }).withMessage('El código debe tener entre 3 y 200 caracteres'),
        body('descripcion')
            .isString().withMessage('La descripción es obligatoria')
            .trim()
            .isLength({ min: 1, max: MAX_FIELD_LEN }).withMessage('La descripción es obligatoria'),
        body('precio_usd')
            .notEmpty().withMessage('El precio es obligatorio')
            .bail()
            .isFloat({ gt: 0 }).withMessage('El precio debe ser un número positivo'),
        body('costo_usd')
            .optional({ nullable: true })
            .isFloat({ min: 0 }).withMessage('El costo debe ser un número mayor o igual a 0'),
        body('stock')
            .optional({ nullable: true })
            .isInt({ min: 0 }).withMessage('El stock debe ser un entero mayor o igual a 0'),
        body('categoria')
            .optional({ nullable: true })
            .isString().withMessage('La categoría debe ser texto'),
        body('marca')
            .optional({ nullable: true })
            .isString().withMessage('La marca debe ser texto'),
        body('deposito_id')
            .optional({ nullable: true })
            .isInt({ min: 1 }).withMessage('El depósito debe ser un ID válido'),
    ]),
    (req, res) => {
    // 1. Saneamiento de entrada
    let { codigo, descripcion, precio_usd, costo_usd, stock, categoria, marca, deposito_id } = req.body;

    // Normalización (Mayúsculas para códigos)
    codigo = codigo ? codigo.trim().toUpperCase() : '';
    descripcion = descripcion ? descripcion.trim() : '';
    precio_usd = parseFloat(precio_usd);
    costo_usd = costo_usd !== undefined ? parseFloat(costo_usd) : 0;
    stock = parseInt(stock) || 0;
    categoria = categoria ? String(categoria).trim() : null;
    marca = normalizePrimaryMarca(marca);
    const depositoId = deposito_id ? parseInt(deposito_id, 10) || null : null;
    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;

        // 2. Validaciones
        if (!codigo || codigo.length < 3) {
            return res.status(400).json({ error: 'El código debe tener al menos 3 caracteres.' });
        }
        if (!descripcion) {
            return res.status(400).json({ error: 'La descripción es obligatoria.' });
        }
        if (isNaN(precio_usd) || precio_usd <= 0) {
            return res.status(400).json({ error: 'El precio debe ser un número positivo.' });
        }
        if (isNaN(costo_usd) || costo_usd < 0) {
            return res.status(400).json({ error: 'El costo debe ser un número mayor o igual a 0.' });
        }

        // Si no se envió depósito, asignar automáticamente el principal de la empresa
        // (creándolo si la empresa todavía no tiene depósitos).
        let finalDepositoId = depositoId;
        if (!finalDepositoId || Number.isNaN(finalDepositoId)) {
            finalDepositoId = getOrCreatePrincipalDepositoId(empresaId);
        }
        if (!finalDepositoId || Number.isNaN(finalDepositoId)) {
            return res.status(400).json({ error: 'Debe seleccionar un depósito para el producto.' });
        }
        // 3. Verificación de duplicados / reactivación
        //    Si existe un producto con ese código y está activo, devolvemos conflicto.
        //    Si existe pero está inactivo (borrado lógico), lo reactivamos y actualizamos datos.
        const existente = db.prepare('SELECT id, activo FROM productos WHERE codigo = ? AND empresa_id = ?').get(codigo, empresaId);
        if (existente && existente.activo === 1) {
            return res.status(409).json({ error: `El código ${codigo} ya existe en el inventario.` });
        }

        let productoId;
        let message;

        if (existente && existente.activo === 0) {
            // Reactivar producto previamente desactivado (manteniendo historial)
            db.prepare(`
                UPDATE productos
                SET descripcion = ?, precio_usd = ?, costo_usd = ?, stock = ?, categoria = ?, marca = ?, deposito_id = ?, activo = 1
                WHERE id = ?
            `).run(descripcion, precio_usd, costo_usd, stock, categoria, marca, finalDepositoId, existente.id);
            productoId = existente.id;
            message = 'Producto reactivado exitosamente';
        } else {
            // 4. Inserción normal
            const info = db.prepare(`
                INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, categoria, marca, empresa_id, deposito_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(codigo, descripcion, precio_usd, costo_usd, stock, categoria, marca, empresaId, finalDepositoId);
            productoId = info.lastInsertRowid;
            message = 'Producto creado exitosamente';
        }

        // Inicializar existencias en stock_por_deposito para este producto.
        // Si el producto existía antes (reactivado), limpiamos cualquier fila previa
        // para evitar duplicados y dejamos solo el stock indicado en el depósito elegido.
        // También limpiamos el desglose antiguo en stock_por_deposito_marca para que,
        // al re-crear un producto con movimientos históricos, no se arrastren marcas viejas.
        try {
            db.prepare('DELETE FROM stock_por_deposito WHERE producto_id = ?').run(productoId);
            db.prepare('DELETE FROM stock_por_deposito_marca WHERE producto_id = ?').run(productoId);
            db.prepare(`
                INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
                VALUES (?, ?, ?, ?)
            `).run(empresaId, productoId, finalDepositoId, stock);
        } catch (errStock) {
            console.warn('No se pudo inicializar stock_por_deposito para el nuevo/reativado producto:', errStock.message);
        }

        res.status(201).json({
            message,
            id: productoId,
            codigo
        });

    } catch (err) {
        console.error('Error creando producto:', err);
        res.status(500).json({ error: 'Error interno de base de datos.' });
    }
});

// GET /admin/productos/actividad?codigo=XXX - Última compra y venta de un producto
router.get('/actividad', requireAuth, (req, res) => {
    try {
        const codigoRaw = req.query.codigo ? String(req.query.codigo).trim() : '';
        if (!codigoRaw) {
            return res.status(400).json({ error: 'Debe indicar el código del producto.' });
        }
        const codigo = codigoRaw.toUpperCase();
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;

        const productContext = getProductoContextByCodigo(codigo, empresaId);
        if (!productContext) {
            return res.status(404).json({ error: 'Producto no encontrado en esta empresa.' });
        }

        const prod = productContext.producto;
        const productIds = productContext.productoIds;
        const productIdsSql = buildInClause(productIds);

        // Última venta del producto (por fecha de venta)
        const ultimaVenta = db.prepare(`
            SELECT v.id, v.fecha, vd.cantidad, v.cliente
            FROM venta_detalle vd
            JOIN ventas v ON v.id = vd.venta_id
            JOIN usuarios u ON u.id = v.usuario_id
            WHERE vd.producto_id IN (${productIdsSql}) AND u.empresa_id = ?
            ORDER BY datetime(v.fecha) DESC, v.id DESC
            LIMIT 1
        `).get(...productIds, empresaId) || null;

        // Última compra del producto (por fecha de compra)
        const ultimaCompra = db.prepare(`
            SELECT c.id, c.fecha, cd.cantidad, p.nombre AS proveedor_nombre
            FROM compra_detalle cd
            JOIN compras c ON c.id = cd.compra_id
            LEFT JOIN proveedores p ON p.id = c.proveedor_id
            LEFT JOIN usuarios u ON u.id = c.usuario_id
            WHERE cd.producto_id IN (${productIdsSql}) AND (u.empresa_id = ? OR u.empresa_id IS NULL)
            ORDER BY datetime(c.fecha) DESC, c.id DESC
            LIMIT 1
        `).get(...productIds, empresaId) || null;

        res.json({
            producto: prod,
            ultima_compra: ultimaCompra,
            ultima_venta: ultimaVenta,
        });
    } catch (err) {
        console.error('Error obteniendo actividad de producto:', err);
        res.status(500).json({ error: 'Error al obtener actividad del producto.' });
    }
});

// GET /admin/productos/trazabilidad?codigo=XXX - Historial completo de eventos del producto
router.get('/trazabilidad', requireAuth, (req, res) => {
    try {
        const codigoRaw = req.query.codigo ? String(req.query.codigo).trim() : '';
        const limitRaw = parseInt(req.query.limit, 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 10), 200) : 80;
        if (!codigoRaw) {
            return res.status(400).json({ error: 'Debe indicar el código del producto.' });
        }

        const codigo = codigoRaw.toUpperCase();
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const productContext = getProductoContextByCodigo(codigo, empresaId);
        if (!productContext) {
            return res.status(404).json({ error: 'Producto no encontrado en esta empresa.' });
        }

        const prod = productContext.producto;
        const productIds = productContext.productoIds;
        const productIdsSql = buildInClause(productIds);

        const compras = db.prepare(`
            SELECT c.id AS referencia_id,
                   c.fecha,
                   cd.cantidad,
                   cd.costo_usd,
                   cd.lote,
                   cd.observaciones,
                   COALESCE(p.nombre, '') AS proveedor_nombre
            FROM compra_detalle cd
            JOIN compras c ON c.id = cd.compra_id
            LEFT JOIN proveedores p ON p.id = c.proveedor_id
                        WHERE cd.producto_id IN (${productIdsSql})
              AND c.empresa_id = ?
            ORDER BY datetime(c.fecha) DESC, c.id DESC
            LIMIT ?
                `).all(...productIds, empresaId, limit).map((row) => ({
            tipo: 'compra',
            fecha: row.fecha,
            referencia_id: row.referencia_id,
            cantidad: Number(row.cantidad || 0) || 0,
            resumen: `Compra${row.proveedor_nombre ? ` a ${row.proveedor_nombre}` : ''}`,
            detalle: [
                row.costo_usd != null ? `Costo $${Number(row.costo_usd || 0).toFixed(2)}` : '',
                row.lote ? `Lote ${row.lote}` : '',
                row.observaciones ? String(row.observaciones).trim() : '',
            ].filter(Boolean).join(' · '),
            url: `/pages/compras.html?compra_id=${encodeURIComponent(row.referencia_id)}`,
        }));

        const ventas = db.prepare(`
            SELECT v.id AS referencia_id,
                   v.fecha,
                   v.cliente,
                   vd.cantidad,
                   vd.marca,
                   vd.deposito_id,
                   d.nombre AS deposito_nombre
            FROM venta_detalle vd
            JOIN ventas v ON v.id = vd.venta_id
            JOIN usuarios u ON u.id = v.usuario_id
            LEFT JOIN depositos d ON d.id = vd.deposito_id
            WHERE vd.producto_id IN (${productIdsSql})
              AND u.empresa_id = ?
            ORDER BY datetime(v.fecha) DESC, v.id DESC
            LIMIT ?
        `).all(...productIds, empresaId, limit).map((row) => {
            const fechaIso = row.fecha ? new Date(row.fecha).toISOString().slice(0, 10) : '';
            const query = fechaIso
                ? `?venta_id=${encodeURIComponent(row.referencia_id)}&venta_fecha=${encodeURIComponent(fechaIso)}`
                : `?venta_id=${encodeURIComponent(row.referencia_id)}`;
            return {
                tipo: 'venta',
                fecha: row.fecha,
                referencia_id: row.referencia_id,
                cantidad: Number(row.cantidad || 0) || 0,
                resumen: `Venta${row.cliente ? ` a ${row.cliente}` : ''}`,
                detalle: [
                    row.deposito_nombre ? `Depósito ${row.deposito_nombre}` : '',
                    row.marca ? `Marca ${row.marca}` : '',
                ].filter(Boolean).join(' · '),
                url: `/pages/reportes.html${query}`,
            };
        });

        const devoluciones = db.prepare(`
            SELECT d.id AS referencia_id,
                   d.fecha,
                   d.cliente,
                   d.motivo,
                   d.venta_original_id,
                   dd.cantidad
            FROM devolucion_detalle dd
            JOIN devoluciones d ON d.id = dd.devolucion_id
            LEFT JOIN usuarios u ON u.id = d.usuario_id
                        WHERE dd.producto_id IN (${productIdsSql})
              AND (u.empresa_id = ? OR u.empresa_id IS NULL)
            ORDER BY datetime(d.fecha) DESC, d.id DESC
            LIMIT ?
                `).all(...productIds, empresaId, limit).map((row) => ({
            tipo: 'devolucion',
            fecha: row.fecha,
            referencia_id: row.referencia_id,
            cantidad: Number(row.cantidad || 0) || 0,
            resumen: `Devolución${row.cliente ? ` de ${row.cliente}` : ''}`,
            detalle: [
                row.motivo ? String(row.motivo).trim() : '',
                row.venta_original_id ? `Venta origen #${row.venta_original_id}` : '',
            ].filter(Boolean).join(' · '),
            url: null,
        }));

        const ajustes = db.prepare(`
            SELECT id AS referencia_id, fecha, diferencia, motivo
            FROM ajustes_stock
            WHERE producto_id IN (${productIdsSql})
            ORDER BY datetime(fecha) DESC, id DESC
            LIMIT ?
        `).all(...productIds, limit).map((row) => ({
            tipo: 'ajuste',
            fecha: row.fecha,
            referencia_id: row.referencia_id,
            cantidad: Number(row.diferencia || 0) || 0,
            resumen: 'Ajuste manual de stock',
            detalle: row.motivo ? String(row.motivo).trim() : '',
            url: null,
        }));

        const movimientos = db.prepare(`
            SELECT m.id AS referencia_id,
                   m.creado_en AS fecha,
                   m.cantidad,
                   m.motivo,
                   do.nombre AS deposito_origen_nombre,
                   dd.nombre AS deposito_destino_nombre
            FROM movimientos_deposito m
            LEFT JOIN depositos do ON do.id = m.deposito_origen_id
            LEFT JOIN depositos dd ON dd.id = m.deposito_destino_id
            WHERE m.empresa_id = ?
                            AND m.producto_id IN (${productIdsSql})
            ORDER BY datetime(m.creado_en) DESC, m.id DESC
            LIMIT ?
                `).all(empresaId, ...productIds, limit).map((row) => ({
            tipo: 'movimiento',
            fecha: row.fecha,
            referencia_id: row.referencia_id,
            cantidad: Number(row.cantidad || 0) || 0,
            resumen: 'Movimiento entre depósitos',
            detalle: [
                `${row.deposito_origen_nombre || '—'} → ${row.deposito_destino_nombre || '—'}`,
                row.motivo ? String(row.motivo).trim() : '',
            ].filter(Boolean).join(' · '),
            url: null,
        }));

        const auditorias = db.prepare(`
            SELECT id AS referencia_id, fecha, accion, entidad, entidad_id, detalle
            FROM auditoria
            WHERE empresa_id = ?
              AND entidad = 'producto'
                            AND entidad_id IN (${productIdsSql})
              AND accion IN ('AJUSTE_STOCK_DEPOSITOS', 'REBUILD_STOCK_PRODUCTO')
            ORDER BY datetime(fecha) DESC, id DESC
            LIMIT ?
                `).all(empresaId, ...productIds, limit)
            .map((row) => ({ row, payload: safeJsonParse(row.detalle, {}) }))
            .map(({ row, payload }) => {
                const stockAnterior = Number(payload && payload.stock_anterior || 0) || 0;
                const stockNuevo = Number(payload && payload.stock_nuevo || 0) || 0;
                const diff = stockNuevo - stockAnterior;
                const antes = Array.isArray(payload && payload.antes) ? payload.antes : [];
                const despues = Array.isArray(payload && payload.despues) ? payload.despues : [];
                const resumenAntes = antes.map((item) => `D${item.deposito_id}:${item.cantidad}`).join(', ');
                const resumenDespues = despues.map((item) => `D${item.deposito_id}:${item.cantidad}`).join(', ');
                if (row.accion === 'REBUILD_STOCK_PRODUCTO') {
                    return {
                        tipo: 'rebuild_stock',
                        fecha: row.fecha,
                        referencia_id: row.referencia_id,
                        cantidad: diff,
                        resumen: 'Rebuild desde depósitos',
                        detalle: [
                            payload && payload.motivo ? String(payload.motivo).trim() : 'Recalculo manual desde depósitos',
                            `${stockAnterior} -> ${stockNuevo}`,
                        ].filter(Boolean).join(' · '),
                        url: null,
                    };
                }
                return {
                    tipo: 'correccion_stock_depositos',
                    fecha: row.fecha,
                    referencia_id: row.referencia_id,
                    cantidad: diff,
                    resumen: 'Corrección manual por depósitos',
                    detalle: [
                        payload && payload.motivo ? String(payload.motivo).trim() : '',
                        resumenAntes || resumenDespues ? `${resumenAntes || 'sin detalle'} -> ${resumenDespues || 'sin detalle'}` : '',
                    ].filter(Boolean).join(' · '),
                    url: null,
                };
            });

        const items = [...compras, ...ventas, ...devoluciones, ...ajustes, ...movimientos, ...auditorias]
            .sort((a, b) => {
                const ta = a && a.fecha ? new Date(a.fecha).getTime() : 0;
                const tb = b && b.fecha ? new Date(b.fecha).getTime() : 0;
                return tb - ta;
            })
            .slice(0, limit);

        res.json({
            producto: prod,
            items,
        });
    } catch (err) {
        console.error('Error obteniendo trazabilidad de producto:', err);
        res.status(500).json({ error: 'Error al obtener trazabilidad del producto.' });
    }
});

// GET /admin/productos/marcas-por-producto?codigo=XXX - Marcas históricas usadas en compras para un producto
router.get('/marcas-por-producto', requireAuth, (req, res) => {
    try {
        const codigoRaw = req.query.codigo ? String(req.query.codigo).trim() : '';
        if (!codigoRaw) {
            return res.status(400).json({ error: 'Debe indicar el código del producto.' });
        }
        const codigo = codigoRaw.toUpperCase();
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;

        const productContext = getProductoContextByCodigo(codigo, empresaId);
        if (!productContext) {
            return res.status(404).json({ error: 'Producto no encontrado en esta empresa.' });
        }

        const prod = productContext.producto;
        const productIds = productContext.productoIds;
        const productIdsSql = buildInClause(productIds);

        const rows = db.prepare(`
            SELECT DISTINCT TRIM(cd.marca) AS marca
            FROM compra_detalle cd
            JOIN compras c ON c.id = cd.compra_id
            LEFT JOIN usuarios u ON u.id = c.usuario_id
            WHERE cd.producto_id IN (${productIdsSql})
              AND cd.marca IS NOT NULL
              AND TRIM(cd.marca) != ''
              AND (u.empresa_id = ? OR u.empresa_id IS NULL)
            ORDER BY lower(marca) ASC
        `).all(...productIds, empresaId);

        const marcas = uniqueMarcaList([prod.marca, ...rows.map(r => r.marca)]);

        res.json({ items: marcas });
    } catch (err) {
        console.error('Error listando marcas de producto:', err);
        res.status(500).json({ error: 'Error al listar marcas de producto' });
    }
});

// POST /admin/productos/stock-marca - Ajustar desglose de stock por depósito y marca sin cambiar el stock total
// Ahora permitido para cualquier usuario autenticado (incluyendo vendedores).
router.post('/stock-marca', requireAuth, (req, res) => {
    try {
        const codigoRaw = req.body && req.body.codigo ? String(req.body.codigo).trim() : '';
        const distribucion = Array.isArray(req.body && req.body.distribucion) ? req.body.distribucion : [];
        if (!codigoRaw) {
            return res.status(400).json({ error: 'Debe indicar el código del producto.' });
        }
        if (!distribucion.length) {
            return res.status(400).json({ error: 'Debe indicar al menos una línea de distribución por marca.' });
        }
        const codigo = codigoRaw.toUpperCase();
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;

        const prod = db.prepare(`
            SELECT id, empresa_id
            FROM productos
            WHERE codigo = ? AND empresa_id = ? AND activo = 1
        `).get(codigo, empresaId);

        if (!prod) {
            return res.status(404).json({ error: 'Producto no encontrado en esta empresa.' });
        }

        // Normalizar distribución: agrupar por (deposito_id, marca_norm)
        const porDeposito = new Map();
        const sumaPorMarcaGlobal = new Map();
        for (const raw of distribucion) {
            const depositoId = raw && raw.deposito_id != null ? parseInt(raw.deposito_id, 10) || 0 : 0;
            const cantidad = Number(raw && raw.cantidad != null ? raw.cantidad : 0) || 0;
            const marcaNorm = raw && raw.marca != null ? String(raw.marca).trim().toUpperCase() : '';
            if (!depositoId || cantidad < 0) continue;
            if (!marcaNorm) continue; // ignorar filas sin marca explícita
            const key = `${depositoId}|${marcaNorm}`;
            if (!porDeposito.has(key)) {
                porDeposito.set(key, { deposito_id: depositoId, marca: marcaNorm, cantidad: 0 });
            }
            const ref = porDeposito.get(key);
            ref.cantidad += cantidad;

            const prevMarca = sumaPorMarcaGlobal.get(marcaNorm) || 0;
            sumaPorMarcaGlobal.set(marcaNorm, prevMarca + cantidad);
        }

        if (!porDeposito.size) {
            return res.status(400).json({ error: 'No hay líneas de marca válidas para guardar.' });
        }

        // Validar que la suma por depósito coincida con stock_por_deposito
        const porDepositoSuma = new Map();
        for (const v of porDeposito.values()) {
            const prev = porDepositoSuma.get(v.deposito_id) || 0;
            porDepositoSuma.set(v.deposito_id, prev + v.cantidad);
        }

        const errores = [];
        for (const [depId, suma] of porDepositoSuma.entries()) {
            const rowDep = db.prepare(`
                SELECT cantidad
                FROM stock_por_deposito
                WHERE producto_id = ? AND deposito_id = ?
            `).get(prod.id, depId);
            const actual = rowDep ? Number(rowDep.cantidad || 0) || 0 : 0;
            if (Math.abs(suma - actual) > 1e-6) {
                errores.push(`Depósito ID ${depId}: suma por marca ${suma} ≠ stock actual ${actual}`);
            }
        }

        if (errores.length) {
            return res.status(400).json({ error: errores.join(' | ') });
        }

        // Aplicar cambios dentro de una transacción: borrar y reinsertar por depósito
        const tx = db.transaction(() => {
            const deleteByDep = db.prepare(`
                DELETE FROM stock_por_deposito_marca
                WHERE producto_id = ? AND deposito_id = ?
            `);
            const insertMarca = db.prepare(`
                INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad)
                VALUES (?, ?, ?, ?, ?)
            `);

            // Para cada depósito afectado, eliminar filas existentes y reinsertar la distribución nueva
            const depsUnicos = Array.from(porDepositoSuma.keys());
            depsUnicos.forEach((depId) => {
                deleteByDep.run(prod.id, depId);
            });

            for (const v of porDeposito.values()) {
                insertMarca.run(prod.empresa_id || empresaId, prod.id, v.deposito_id, v.marca, v.cantidad);
            }

            // Actualizar marca principal del producto tomando la marca con mayor cantidad total
            if (sumaPorMarcaGlobal.size) {
                let marcaPrincipal = null;
                let maxCant = -1;
                for (const [marca, cant] of sumaPorMarcaGlobal.entries()) {
                    if (cant > maxCant) {
                        maxCant = cant;
                        marcaPrincipal = marca;
                    }
                }
                if (marcaPrincipal) {
                    db.prepare('UPDATE productos SET marca = ? WHERE id = ?').run(marcaPrincipal, prod.id);
                }
            }
        });

        tx();
        res.json({ ok: true, message: 'Desglose de stock por marca actualizado correctamente.' });
    } catch (err) {
        console.error('Error actualizando stock por marca de producto:', err);
        res.status(500).json({ error: 'Error al actualizar stock por marca del producto.' });
    }
});

// POST /admin/productos/stock-depositos - Ajustar stock exacto por depósito para un producto
router.post('/stock-depositos', requireAuth, requireRole('admin', 'admin_empresa', 'superadmin'), (req, res) => {
    try {
        const codigoRaw = req.body && req.body.codigo ? String(req.body.codigo).trim() : '';
        const motivoRaw = req.body && req.body.motivo ? String(req.body.motivo).trim() : '';
        const depositoPrincipalRaw = req.body && req.body.deposito_principal_id != null
            ? parseInt(req.body.deposito_principal_id, 10) || null
            : null;
        const stockPorDeposito = normalizeStockPorDeposito(
            Array.isArray(req.body && req.body.stock_por_deposito) ? req.body.stock_por_deposito : []
        );

        if (!codigoRaw) {
            return res.status(400).json({ error: 'Debe indicar el código del producto.' });
        }
        if (!stockPorDeposito.size) {
            return res.status(400).json({ error: 'Debe indicar al menos una línea válida de stock por depósito.' });
        }

        const codigo = codigoRaw.toUpperCase();
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const prod = db.prepare(`
            SELECT id, codigo, stock, deposito_id, marca, empresa_id
            FROM productos
            WHERE codigo = ? AND empresa_id = ? AND activo = 1
        `).get(codigo, empresaId);

        if (!prod) {
            return res.status(404).json({ error: 'Producto no encontrado en esta empresa.' });
        }

        const depositosIds = Array.from(stockPorDeposito.keys());
        const placeholders = depositosIds.map(() => '?').join(',');
        const depositosValidos = db.prepare(`
            SELECT id, nombre
            FROM depositos
            WHERE empresa_id = ?
              AND id IN (${placeholders})
        `).all(empresaId, ...depositosIds);
        if (depositosValidos.length !== depositosIds.length) {
            return res.status(400).json({ error: 'Uno o más depósitos no pertenecen a la empresa.' });
        }

        const currentRowsDb = db.prepare(`
            SELECT deposito_id, cantidad
            FROM stock_por_deposito
            WHERE producto_id = ?
        `).all(prod.id);
        const currentStockMap = new Map();
        currentRowsDb.forEach((row) => {
            currentStockMap.set(Number(row.deposito_id), Number(row.cantidad || 0) || 0);
        });
        if (!currentStockMap.size && prod.deposito_id) {
            currentStockMap.set(Number(prod.deposito_id), Number(prod.stock || 0) || 0);
        }

        const targetStockMap = new Map(currentStockMap);
        stockPorDeposito.forEach((cantidad, depositoId) => {
            targetStockMap.set(Number(depositoId), Number(cantidad || 0) || 0);
        });

        const beforeRows = stockMapToRows(currentStockMap);
        const afterRows = stockMapToRows(targetStockMap);
        const totalAnterior = beforeRows.length ? sumStockRows(beforeRows) : (Number(prod.stock || 0) || 0);
        const totalNuevo = sumStockRows(afterRows);
        const huboCambios = beforeRows.length !== afterRows.length || beforeRows.some((row, idx) => {
            const next = afterRows[idx];
            return !next || next.deposito_id !== row.deposito_id || next.cantidad !== row.cantidad;
        });

        if (huboCambios && !motivoRaw) {
            return res.status(400).json({ error: 'Debe indicar un motivo para ajustar el stock por depósito.' });
        }

        const selectMarcas = db.prepare(`
            SELECT marca, cantidad
            FROM stock_por_deposito_marca
            WHERE producto_id = ? AND deposito_id = ?
        `);
        const deleteMarcas = db.prepare(`
            DELETE FROM stock_por_deposito_marca
            WHERE producto_id = ? AND deposito_id = ?
        `);
        const updateUnaMarca = db.prepare(`
            UPDATE stock_por_deposito_marca
            SET cantidad = ?, actualizado_en = datetime('now')
            WHERE producto_id = ? AND deposito_id = ? AND marca = ?
        `);
        const deleteStockDep = db.prepare(`
            DELETE FROM stock_por_deposito
            WHERE producto_id = ? AND deposito_id = ?
        `);
        const updateStockDep = db.prepare(`
            UPDATE stock_por_deposito
            SET cantidad = ?, actualizado_en = datetime('now')
            WHERE producto_id = ? AND deposito_id = ?
        `);
        const insertStockDep = db.prepare(`
            INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
            VALUES (?, ?, ?, ?)
        `);
        const updateProducto = db.prepare(`
            UPDATE productos
            SET stock = ?, deposito_id = ?
            WHERE id = ?
        `);
        const insertAjuste = db.prepare(`
            INSERT INTO ajustes_stock (producto_id, diferencia, motivo, fecha)
            VALUES (?, ?, ?, ?)
        `);

        const positiveRows = afterRows.filter((row) => row.cantidad > 0);
        let depositoPrincipalNuevo = null;
        if (depositoPrincipalRaw && targetStockMap.has(depositoPrincipalRaw) && (targetStockMap.get(depositoPrincipalRaw) || 0) > 0) {
            depositoPrincipalNuevo = depositoPrincipalRaw;
        } else if ((targetStockMap.get(prod.deposito_id) || 0) > 0) {
            depositoPrincipalNuevo = Number(prod.deposito_id);
        } else if (positiveRows.length) {
            const mayor = [...positiveRows].sort((a, b) => {
                if (b.cantidad !== a.cantidad) return b.cantidad - a.cantidad;
                return a.deposito_id - b.deposito_id;
            })[0];
            depositoPrincipalNuevo = mayor ? mayor.deposito_id : null;
        }
        // Nunca dejar el producto sin depósito asignado: si no se pudo determinar
        // uno con stock, usar el principal de la empresa (o el que ya tenga el producto).
        if (!depositoPrincipalNuevo) {
            depositoPrincipalNuevo = resolveDepositForProduct({
                empresaId,
                productoId: prod.id,
                preferredId: prod.deposito_id,
            });
        }

        const depositosConMarcaReseteada = [];

        const tx = db.transaction(() => {
            targetStockMap.forEach((cantidad, depositoId) => {
                const actual = Number(currentStockMap.get(depositoId) || 0) || 0;
                const nuevo = Number(cantidad || 0) || 0;
                if (nuevo <= 0) {
                    deleteStockDep.run(prod.id, depositoId);
                    deleteMarcas.run(prod.id, depositoId);
                    return;
                }

                if (currentStockMap.has(depositoId)) {
                    updateStockDep.run(nuevo, prod.id, depositoId);
                } else {
                    insertStockDep.run(prod.empresa_id || empresaId, prod.id, depositoId, nuevo);
                }

                if (actual !== nuevo) {
                    const marcas = selectMarcas.all(prod.id, depositoId) || [];
                    if (marcas.length === 1 && marcas[0].marca) {
                        updateUnaMarca.run(nuevo, prod.id, depositoId, marcas[0].marca);
                    } else if (marcas.length > 0) {
                        deleteMarcas.run(prod.id, depositoId);
                        depositosConMarcaReseteada.push(depositoId);
                    }
                }
            });

            updateProducto.run(totalNuevo, depositoPrincipalNuevo, prod.id);

            const diferenciaTotal = totalNuevo - totalAnterior;
            if (diferenciaTotal !== 0 && motivoRaw) {
                insertAjuste.run(prod.id, diferenciaTotal, motivoRaw.slice(0, 400), new Date().toISOString());
            }
        });

        tx();

        if (huboCambios) {
            registrarAuditoria({
                usuario: req.usuario,
                accion: 'AJUSTE_STOCK_DEPOSITOS',
                entidad: 'producto',
                entidadId: prod.id,
                detalle: {
                    codigo,
                    motivo: motivoRaw,
                    stock_anterior: totalAnterior,
                    stock_nuevo: totalNuevo,
                    deposito_principal_anterior: prod.deposito_id || null,
                    deposito_principal_nuevo: depositoPrincipalNuevo,
                    antes: beforeRows,
                    despues: afterRows,
                    depositos_marca_reseteados: depositosConMarcaReseteada,
                },
                ip: req.ip,
                userAgent: req.headers['user-agent'],
            });
        }

        return res.json({
            message: huboCambios ? 'Stock por depósito actualizado.' : 'No hubo cambios en el stock por depósito.',
            codigo,
            stock_anterior: totalAnterior,
            stock_nuevo: totalNuevo,
            deposito_principal_id: depositoPrincipalNuevo,
            depositos_marca_reseteados: depositosConMarcaReseteada,
        });
    } catch (err) {
        console.error('Error actualizando stock por depósito:', err);
        return res.status(500).json({ error: 'Error actualizando stock por depósito.' });
    }
});

// GET /admin/productos - Listar productos (paginado opcional) con filtros
router.get('/', requireAuth, (req, res) => {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;
    const q = req.query.q ? String(req.query.q).trim().toLowerCase() : null;
    const categoria = req.query.categoria ? String(req.query.categoria).trim() : null;
    const stock_lt = req.query.stock_lt !== undefined ? parseInt(req.query.stock_lt) : null;
    const stock_gt = req.query.stock_gt !== undefined ? parseInt(req.query.stock_gt) : null;
    const incompletos = req.query.incompletos === '1' || req.query.incompletos === 'true';
    const depositoId = req.query.deposito_id !== undefined && req.query.deposito_id !== ''
        ? parseInt(req.query.deposito_id, 10)
        : null;

    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;

        // Modo normal: sin filtro de depósito → usar stock total de productos
        if (depositoId === null || Number.isNaN(depositoId)) {
            const where = [];
            const params = [];
            where.push('p.empresa_id = ?');
            params.push(empresaId);
            where.push('p.activo = 1');
            if (q) {
                const likeQ = '%' + q + '%';
                where.push(`(
                    lower(p.codigo) LIKE ?
                    OR lower(p.descripcion) LIKE ?
                    OR lower(COALESCE(p.marca, '')) LIKE ?
                    OR EXISTS (
                        SELECT 1
                        FROM stock_por_deposito_marca spdm_q
                        WHERE spdm_q.producto_id = p.id
                          AND lower(TRIM(COALESCE(spdm_q.marca, ''))) LIKE ?
                    )
                )`);
                params.push(likeQ, likeQ, likeQ, likeQ);
            }
            if (categoria) {
                // Coincidencia exacta de categoría normalizada solo por espacios (soporta Ñ y otros acentos)
                where.push('TRIM(p.categoria) = ?');
                params.push(String(categoria).trim());
            }
            if (!incompletos) {
                if (stock_lt !== null) { where.push('p.stock < ?'); params.push(stock_lt); }
                if (stock_gt !== null) { where.push('p.stock > ?'); params.push(stock_gt); }
            }
            if (incompletos) {
                where.push(`(
                    (p.costo_usd IS NULL OR p.costo_usd <= 0)
                    OR (p.categoria IS NULL OR TRIM(p.categoria) = '')
                    OR p.deposito_id IS NULL
                    OR p.stock IS NULL
                    OR (p.marca IS NULL OR TRIM(p.marca) = '')
                    OR (p.precio_usd IS NULL OR p.precio_usd <= 0)
                )`);
            }

            const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

            const productos = db.prepare(`
                                SELECT p.id,
                                             p.codigo,
                                             p.descripcion,
                                             p.precio_usd,
                                             p.costo_usd,
                                             COALESCE((
                                                 SELECT SUM(sd3.cantidad)
                                                 FROM stock_por_deposito sd3
                                                 WHERE sd3.producto_id = p.id
                                             ), p.stock) AS stock,
                                             p.categoria,
                                             p.marca,
                                             p.deposito_id,
                                             d.nombre AS deposito_nombre,
                                             (
                                                 SELECT GROUP_CONCAT(
                                                     d2.nombre || ' ' || (
                                                         CASE
                                                             WHEN sd2.cantidad = CAST(sd2.cantidad AS INTEGER)
                                                                 THEN CAST(CAST(sd2.cantidad AS INTEGER) AS TEXT)
                                                             ELSE printf('%.2f', sd2.cantidad)
                                                         END
                                                     ),
                                                     ' / '
                                                 )
                                                 FROM stock_por_deposito sd2
                                                 JOIN depositos d2 ON d2.id = sd2.deposito_id
                                                 WHERE sd2.producto_id = p.id AND sd2.cantidad > 0
                                             ) AS stock_detalle,
                                             (
                                                 SELECT GROUP_CONCAT(marca, ' / ')
                                                 FROM (
                                                     SELECT DISTINCT TRIM(spdm.marca) AS marca
                                                     FROM stock_por_deposito_marca spdm
                                                     WHERE spdm.producto_id = p.id AND spdm.cantidad > 0
                                                 ) t_marcas
                                             ) AS marcas_stock
                                FROM productos p
                                LEFT JOIN depositos d ON d.id = p.deposito_id
                                ${whereSQL}
                                ORDER BY lower(p.descripcion) ASC, p.codigo ASC
                                LIMIT ? OFFSET ?
                        `).all(...params, limit, offset);

            const countRow = db.prepare(`SELECT COUNT(*) as total FROM productos p ${whereSQL}`).get(...params);

            return res.json({ items: productos, total: countRow.total || 0 });
        }

        // Modo filtrado por depósito: mostrar stock de ESE depósito usando stock_por_deposito
        const where = [];
        const params = [];
        where.push('p.empresa_id = ?');
        params.push(empresaId);
        where.push('p.activo = 1');
        where.push('sd.deposito_id = ?');
        params.push(depositoId);
        if (q) {
            const likeQ = '%' + q + '%';
            where.push(`(
                lower(p.codigo) LIKE ?
                OR lower(p.descripcion) LIKE ?
                OR lower(COALESCE(p.marca, '')) LIKE ?
                OR EXISTS (
                    SELECT 1
                    FROM stock_por_deposito_marca spdm_q
                    WHERE spdm_q.producto_id = p.id
                      AND lower(TRIM(COALESCE(spdm_q.marca, ''))) LIKE ?
                )
            )`);
            params.push(likeQ, likeQ, likeQ, likeQ);
        }
        if (categoria) {
            // Coincidencia exacta de categoría normalizada también cuando se filtra por depósito específico
            where.push('TRIM(p.categoria) = ?');
            params.push(String(categoria).trim());
        }
        if (stock_lt !== null) { where.push('sd.cantidad < ?'); params.push(stock_lt); }
        if (stock_gt !== null) { where.push('sd.cantidad > ?'); params.push(stock_gt); }
        // Si no se pidió explícitamente un filtro de stock, solo mostrar productos con stock positivo en ese depósito
        if (stock_lt === null && stock_gt === null) {
            where.push('sd.cantidad > 0');
        }

        const whereSQL = where.length ? ('WHERE ' + where.join(' AND ')) : '';

        const productos = db.prepare(`
                        SELECT p.id,
                                     p.codigo,
                                     p.descripcion,
                                     p.precio_usd,
                                     p.costo_usd,
                                     sd.cantidad AS stock,
                                     p.categoria,
                                     p.marca,
                                     sd.deposito_id AS deposito_id,
                                     d.nombre AS deposito_nombre,
                                     (
                                         SELECT GROUP_CONCAT(
                                             d2.nombre || ' ' || (
                                                 CASE
                                                     WHEN sd2.cantidad = CAST(sd2.cantidad AS INTEGER)
                                                         THEN CAST(CAST(sd2.cantidad AS INTEGER) AS TEXT)
                                                     ELSE printf('%.2f', sd2.cantidad)
                                                 END
                                             ),
                                             ' / '
                                         )
                                         FROM stock_por_deposito sd2
                                         JOIN depositos d2 ON d2.id = sd2.deposito_id
                                         WHERE sd2.producto_id = p.id AND sd2.cantidad > 0
                                     ) AS stock_detalle,
                                     (
                                         SELECT GROUP_CONCAT(marca, ' / ')
                                         FROM (
                                             SELECT DISTINCT TRIM(spdm.marca) AS marca
                                             FROM stock_por_deposito_marca spdm
                                             WHERE spdm.producto_id = p.id AND spdm.cantidad > 0
                                         ) t_marcas
                                     ) AS marcas_stock
                        FROM productos p
                        JOIN stock_por_deposito sd ON sd.producto_id = p.id
                        LEFT JOIN depositos d ON d.id = sd.deposito_id
                        ${whereSQL}
                        ORDER BY lower(p.descripcion) ASC, p.codigo ASC
                        LIMIT ? OFFSET ?
                `).all(...params, limit, offset);

        const countRow = db.prepare(`
            SELECT COUNT(*) as total
            FROM productos p
            JOIN stock_por_deposito sd ON sd.producto_id = p.id
            ${whereSQL}
        `).get(...params);

        res.json({ items: productos, total: countRow.total || 0 });
    } catch (err) {
        console.error('Error listando productos:', err);
        res.status(500).json({ error: 'Error al listar productos' });
    }
});

// GET /admin/productos/categorias - Listar categorías distintas de productos por empresa
router.get('/categorias', requireAuth, (req, res) => {
    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const rows = db.prepare(`
            SELECT DISTINCT TRIM(categoria) AS categoria
            FROM productos
            WHERE empresa_id = ? AND activo = 1
              AND categoria IS NOT NULL
              AND TRIM(categoria) != ''
            ORDER BY lower(categoria) ASC
        `).all(empresaId);
        const categorias = rows
            .map(r => r.categoria)
            .filter(Boolean);
        res.json({ items: categorias });
    } catch (err) {
        console.error('Error listando categorías de productos:', err);
        res.status(500).json({ error: 'Error al listar categorías' });
    }
});

// GET /admin/productos/marcas - Listar marcas distintas de productos por empresa
router.get('/marcas', requireAuth, (req, res) => {
    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const rows = db.prepare(`
            SELECT DISTINCT TRIM(marca) AS marca
            FROM productos
            WHERE empresa_id = ? AND activo = 1
              AND marca IS NOT NULL
              AND TRIM(marca) != ''
            ORDER BY lower(marca) ASC
        `).all(empresaId);
        const marcas = uniqueMarcaList(rows.map(r => r.marca));
        res.json({ items: marcas });
    } catch (err) {
        console.error('Error listando marcas de productos:', err);
        res.status(500).json({ error: 'Error al listar marcas' });
    }
});

// POST /admin/productos/normalizar-marcas - Corrige casos seguros y reporta marcas ambiguas
router.post('/normalizar-marcas', requireAuth, requireRole('admin', 'admin_empresa', 'superadmin'), (req, res) => {
    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const productos = db.prepare(`
            SELECT id, codigo, marca
            FROM productos
            WHERE empresa_id = ? AND activo = 1
            ORDER BY lower(codigo) ASC
        `).all(empresaId);

        const selectStockMarcas = db.prepare(`
            SELECT id, deposito_id, marca, cantidad
            FROM stock_por_deposito_marca
            WHERE empresa_id = ? AND producto_id = ? AND cantidad > 0
            ORDER BY deposito_id ASC, id ASC
        `);
        const updateStockMarca = db.prepare('UPDATE stock_por_deposito_marca SET marca = ? WHERE id = ?');

        const selectCompraMarcas = db.prepare(`
            SELECT cd.id, cd.marca
            FROM compra_detalle cd
            JOIN compras c ON c.id = cd.compra_id
            LEFT JOIN usuarios u ON u.id = c.usuario_id
            WHERE cd.producto_id = ?
              AND cd.marca IS NOT NULL
              AND TRIM(cd.marca) != ''
              AND (u.empresa_id = ? OR u.empresa_id IS NULL)
            ORDER BY cd.id ASC
        `);
        const updateCompraMarca = db.prepare('UPDATE compra_detalle SET marca = ? WHERE id = ?');
        const updateProductoMarca = db.prepare('UPDATE productos SET marca = ? WHERE id = ?');

        const productosActualizados = [];
        const stockActualizadas = [];
        const comprasActualizadas = [];
        const revisionesManuales = [];

        const tx = db.transaction(() => {
            productos.forEach((prod) => {
                const stockRows = selectStockMarcas.all(empresaId, prod.id);
                const safeStockTotals = new Map();

                stockRows.forEach((row) => {
                    const actual = normalizeMarcaText(row.marca);
                    const tokens = splitMarcaTokens(row.marca);
                    if (!tokens.length) return;

                    if (tokens.length === 1) {
                        const normalizada = tokens[0];
                        if (normalizada !== actual) {
                            updateStockMarca.run(normalizada, row.id);
                            stockActualizadas.push({
                                codigo: prod.codigo,
                                deposito_id: row.deposito_id,
                                anterior: actual,
                                nuevo: normalizada,
                            });
                        }
                        safeStockTotals.set(normalizada, (safeStockTotals.get(normalizada) || 0) + (Number(row.cantidad || 0) || 0));
                        return;
                    }

                    revisionesManuales.push({
                        codigo: prod.codigo,
                        origen: 'stock',
                        deposito_id: row.deposito_id,
                        actual,
                        sugeridas: tokens,
                    });
                });

                const compraRows = selectCompraMarcas.all(prod.id, empresaId);
                compraRows.forEach((row) => {
                    const actual = normalizeMarcaText(row.marca);
                    const tokens = splitMarcaTokens(row.marca);
                    if (!tokens.length) return;

                    if (tokens.length === 1) {
                        const normalizada = tokens[0];
                        if (normalizada !== actual) {
                            updateCompraMarca.run(normalizada, row.id);
                            comprasActualizadas.push({
                                codigo: prod.codigo,
                                detalle_id: row.id,
                                anterior: actual,
                                nuevo: normalizada,
                            });
                        }
                        return;
                    }

                    revisionesManuales.push({
                        codigo: prod.codigo,
                        origen: 'compra',
                        actual,
                        sugeridas: tokens,
                    });
                });

                const actualPrincipal = normalizeMarcaText(prod.marca);
                let nuevaPrincipal = null;

                if (safeStockTotals.size) {
                    nuevaPrincipal = pickDominantMarca(safeStockTotals);
                } else if (actualPrincipal) {
                    const tokens = splitMarcaTokens(actualPrincipal);
                    if (tokens.length === 1) {
                        nuevaPrincipal = tokens[0];
                    } else {
                        revisionesManuales.push({
                            codigo: prod.codigo,
                            origen: 'producto',
                            actual: actualPrincipal,
                            sugeridas: tokens,
                        });
                    }
                }

                if (nuevaPrincipal && nuevaPrincipal !== actualPrincipal) {
                    updateProductoMarca.run(nuevaPrincipal, prod.id);
                    productosActualizados.push({
                        codigo: prod.codigo,
                        anterior: actualPrincipal || '—',
                        nuevo: nuevaPrincipal,
                    });
                }
            });
        });

        tx();

        if (productosActualizados.length || stockActualizadas.length || comprasActualizadas.length || revisionesManuales.length) {
            registrarAuditoria({
                usuario: req.usuario,
                accion: 'NORMALIZAR_MARCAS_PRODUCTOS',
                entidad: 'producto',
                entidadId: null,
                detalle: {
                    productos_actualizados: productosActualizados.length,
                    filas_stock_actualizadas: stockActualizadas.length,
                    compras_actualizadas: comprasActualizadas.length,
                    revisiones_manuales: revisionesManuales.length,
                    preview_productos: productosActualizados.slice(0, 10),
                    preview_stock: stockActualizadas.slice(0, 10),
                    preview_compras: comprasActualizadas.slice(0, 10),
                    preview_manual: revisionesManuales.slice(0, 10),
                },
                ip: req.ip,
                userAgent: req.headers['user-agent'],
            });
        }

        return res.json({
            message: 'Normalización de marcas ejecutada.',
            productosEscaneados: productos.length,
            productosActualizados: productosActualizados.length,
            filasStockActualizadas: stockActualizadas.length,
            comprasActualizadas: comprasActualizadas.length,
            revisionesManuales: revisionesManuales.length,
            productos: productosActualizados.slice(0, 20),
            stock: stockActualizadas.slice(0, 20),
            compras: comprasActualizadas.slice(0, 20),
            manual: revisionesManuales.slice(0, 25),
        });
    } catch (err) {
        console.error('Error normalizando marcas de productos:', err);
        return res.status(500).json({ error: 'Error normalizando marcas de productos.' });
    }
});

router.post('/normalizar-marcas/resolver', requireAuth, requireRole('admin', 'admin_empresa', 'superadmin'), (req, res) => {
    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const codigo = req.body && req.body.codigo ? String(req.body.codigo).trim().toUpperCase() : '';
        const origen = req.body && req.body.origen ? String(req.body.origen).trim().toLowerCase() : '';
        const actual = normalizeMarcaText(req.body && req.body.actual ? req.body.actual : '');
        const nuevaMarca = normalizePrimaryMarca(req.body && req.body.nueva_marca ? req.body.nueva_marca : '');
        const depositoId = req.body && req.body.deposito_id !== undefined && req.body.deposito_id !== null && req.body.deposito_id !== ''
            ? parseInt(req.body.deposito_id, 10)
            : null;

        if (!codigo) return res.status(400).json({ error: 'Debe indicar el código del producto.' });
        if (!['producto', 'stock', 'compra'].includes(origen)) return res.status(400).json({ error: 'Origen inválido para la resolución.' });
        if (!actual) return res.status(400).json({ error: 'Debe indicar la marca actual a resolver.' });
        if (!nuevaMarca) return res.status(400).json({ error: 'Debe indicar la nueva marca.' });
        if (splitMarcaTokens(nuevaMarca).length !== 1) {
            return res.status(400).json({ error: 'La marca nueva debe ser una sola marca, sin combinaciones.' });
        }

        const prod = db.prepare(`
            SELECT id, codigo, marca
            FROM productos
            WHERE codigo = ? AND empresa_id = ? AND activo = 1
        `).get(codigo, empresaId);

        if (!prod) return res.status(404).json({ error: 'Producto no encontrado en esta empresa.' });

        const updateProductoMarca = db.prepare('UPDATE productos SET marca = ? WHERE id = ?');
        const updateStockMarca = db.prepare('UPDATE stock_por_deposito_marca SET marca = ? WHERE id = ?');
        const updateCompraMarca = db.prepare('UPDATE compra_detalle SET marca = ? WHERE id = ?');

        let filasAfectadas = 0;

        const tx = db.transaction(() => {
            if (origen === 'producto') {
                updateProductoMarca.run(nuevaMarca, prod.id);
                filasAfectadas = 1;
                return;
            }

            if (origen === 'stock') {
                const rows = db.prepare(`
                    SELECT id, marca
                    FROM stock_por_deposito_marca
                    WHERE empresa_id = ?
                      AND producto_id = ?
                      AND cantidad > 0
                      ${depositoId ? 'AND deposito_id = ?' : ''}
                `).all(...(depositoId ? [empresaId, prod.id, depositoId] : [empresaId, prod.id]));

                rows.forEach((row) => {
                    if (normalizeMarcaText(row.marca) !== actual) return;
                    updateStockMarca.run(nuevaMarca, row.id);
                    filasAfectadas += 1;
                });

                if (!filasAfectadas) return;

                const stockRowsAfter = db.prepare(`
                    SELECT marca, cantidad
                    FROM stock_por_deposito_marca
                    WHERE empresa_id = ? AND producto_id = ? AND cantidad > 0
                `).all(empresaId, prod.id);

                const totalsMap = new Map();
                let ambiguas = false;
                stockRowsAfter.forEach((row) => {
                    const tokens = splitMarcaTokens(row.marca);
                    if (tokens.length !== 1) {
                        ambiguas = true;
                        return;
                    }
                    const marca = tokens[0];
                    totalsMap.set(marca, (totalsMap.get(marca) || 0) + (Number(row.cantidad || 0) || 0));
                });

                if (!ambiguas && totalsMap.size) {
                    const dominante = pickDominantMarca(totalsMap);
                    if (dominante) updateProductoMarca.run(dominante, prod.id);
                } else if (normalizeMarcaText(prod.marca) === actual) {
                    updateProductoMarca.run(nuevaMarca, prod.id);
                }
                return;
            }

            const rows = db.prepare(`
                SELECT cd.id, cd.marca
                FROM compra_detalle cd
                JOIN compras c ON c.id = cd.compra_id
                LEFT JOIN usuarios u ON u.id = c.usuario_id
                WHERE cd.producto_id = ?
                  AND cd.marca IS NOT NULL
                  AND TRIM(cd.marca) != ''
                  AND (u.empresa_id = ? OR u.empresa_id IS NULL)
            `).all(prod.id, empresaId);

            rows.forEach((row) => {
                if (normalizeMarcaText(row.marca) !== actual) return;
                updateCompraMarca.run(nuevaMarca, row.id);
                filasAfectadas += 1;
            });
        });

        tx();

        if (!filasAfectadas) {
            return res.status(404).json({ error: 'No se encontraron filas pendientes que coincidan con esa revisión.' });
        }

        registrarAuditoria({
            usuario: req.usuario,
            accion: 'RESOLVER_NORMALIZACION_MARCA_MANUAL',
            entidad: 'producto',
            entidadId: prod.id,
            detalle: {
                codigo,
                origen,
                actual,
                nueva_marca: nuevaMarca,
                deposito_id: depositoId || null,
                filas_afectadas: filasAfectadas,
            },
            ip: req.ip,
            userAgent: req.headers['user-agent'],
        });

        return res.json({
            message: 'Revisión manual aplicada correctamente.',
            codigo,
            origen,
            actual,
            nueva_marca: nuevaMarca,
            filas_afectadas: filasAfectadas,
        });
    } catch (err) {
        console.error('Error resolviendo revisión manual de marcas:', err);
        return res.status(500).json({ error: 'Error resolviendo la revisión manual de marcas.' });
    }
});

// GET /admin/productos/export - Exportar todos los productos a CSV
router.get('/export', requireAuth, (req, res) => {
    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;

        const parseMultiValue = (value) => {
            if (value === undefined || value === null || value === '') return [];
            const rawValues = Array.isArray(value) ? value : [value];
            return rawValues
                .flatMap((entry) => String(entry).split(','))
                .map((entry) => entry.trim())
                .filter(Boolean);
        };

        const q = req.query.q ? String(req.query.q).trim().toLowerCase() : null;
        const categoria = req.query.categoria ? String(req.query.categoria).trim() : null;
        const stockState = req.query.stock ? String(req.query.stock).trim().toLowerCase() : '';
        const stockLt = req.query.stock_lt !== undefined ? parseFloat(req.query.stock_lt) : null;
        const stockGt = req.query.stock_gt !== undefined ? parseFloat(req.query.stock_gt) : null;
        const incompletos = req.query.incompletos === '1' || req.query.incompletos === 'true';
        const depositoIds = parseMultiValue(req.query.deposito_id !== undefined ? req.query.deposito_id : req.query.deposito_ids)
            .map((entry) => parseInt(entry, 10))
            .filter((entry) => !Number.isNaN(entry) && entry > 0);
        const alertasSeleccionadas = parseMultiValue(req.query.alerta !== undefined ? req.query.alerta : req.query.alertas)
            .map((entry) => entry.toLowerCase());
        const alertas = alertasSeleccionadas.length
            ? alertasSeleccionadas
            : (incompletos ? ['sin_costo', 'sin_precio', 'sin_categoria', 'sin_marca', 'sin_deposito', 'sin_stock_def'] : []);
        const totalStockExpr = `COALESCE((
            SELECT SUM(sd_total.cantidad)
            FROM stock_por_deposito sd_total
            WHERE sd_total.producto_id = p.id
        ), p.stock, 0)`;

        const where = ['p.empresa_id = ?', 'p.activo = 1'];
        const params = [empresaId];

        if (q) {
            where.push(`(
                lower(p.codigo) LIKE ?
                OR lower(p.descripcion) LIKE ?
                OR lower(COALESCE(p.categoria, '')) LIKE ?
                OR lower(COALESCE(p.marca, '')) LIKE ?
            )`);
            params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
        }

        if (categoria) {
            where.push("TRIM(COALESCE(p.categoria, '')) = ?");
            params.push(categoria);
        }

        if (depositoIds.length) {
            const placeholders = depositoIds.map(() => '?').join(', ');
            where.push(`EXISTS (
                SELECT 1
                FROM stock_por_deposito sd_filter
                WHERE sd_filter.producto_id = p.id
                  AND sd_filter.deposito_id IN (${placeholders})
                  AND sd_filter.cantidad > 0
            )`);
            params.push(...depositoIds);
        }

        if (stockState === 'out') {
            where.push(`${totalStockExpr} < 1`);
        } else if (stockState === 'low') {
            where.push(`${totalStockExpr} < 5`);
        } else if (stockState === 'medium') {
            where.push(`${totalStockExpr} < 20`);
        } else if (stockState === 'over') {
            where.push(`${totalStockExpr} > 100`);
        } else {
            if (stockLt !== null && !Number.isNaN(stockLt)) {
                where.push(`${totalStockExpr} < ?`);
                params.push(stockLt);
            }
            if (stockGt !== null && !Number.isNaN(stockGt)) {
                where.push(`${totalStockExpr} > ?`);
                params.push(stockGt);
            }
        }

        if (alertas.length) {
            const alertConditions = [];
            if (alertas.includes('sin_costo')) alertConditions.push('(p.costo_usd IS NULL OR p.costo_usd <= 0)');
            if (alertas.includes('sin_precio')) alertConditions.push('(p.precio_usd IS NULL OR p.precio_usd <= 0)');
            if (alertas.includes('sin_categoria')) alertConditions.push("(p.categoria IS NULL OR TRIM(p.categoria) = '')");
            if (alertas.includes('sin_marca')) {
                alertConditions.push(`(
                    (p.marca IS NULL OR TRIM(p.marca) = '')
                    AND NOT EXISTS (
                        SELECT 1
                        FROM stock_por_deposito_marca spdm_alerta
                        WHERE spdm_alerta.producto_id = p.id
                          AND spdm_alerta.cantidad > 0
                          AND spdm_alerta.marca IS NOT NULL
                          AND TRIM(spdm_alerta.marca) != ''
                    )
                )`);
            }
            if (alertas.includes('sin_deposito')) alertConditions.push('p.deposito_id IS NULL');
            if (alertas.includes('sin_stock_def')) alertConditions.push('p.stock IS NULL');

            if (alertConditions.length) {
                where.push(`(${alertConditions.join(' OR ')})`);
            }
        }

        const whereSQL = 'WHERE ' + where.join(' AND ');
        const rows = db.prepare(`
            SELECT
                p.codigo,
                p.descripcion,
                p.precio_usd,
                p.costo_usd,
                COALESCE((
                    SELECT SUM(sd.cantidad)
                    FROM stock_por_deposito sd
                    WHERE sd.producto_id = p.id
                ), p.stock) AS stock,
                p.categoria,
                p.marca,
                COALESCE((
                    SELECT GROUP_CONCAT(dep_codigo, ' / ')
                    FROM (
                        SELECT DISTINCT TRIM(COALESCE(d2.codigo, d2.nombre)) AS dep_codigo
                        FROM stock_por_deposito sd2
                        JOIN depositos d2 ON d2.id = sd2.deposito_id
                        WHERE sd2.producto_id = p.id AND sd2.cantidad > 0
                        ORDER BY lower(dep_codigo) ASC
                    ) dep_codigos
                ), COALESCE(d.codigo, d.nombre, '')) AS deposito_codigo,
                (
                    SELECT GROUP_CONCAT(
                        d2.codigo || ':' || COALESCE(TRIM(spdm.marca), '') || '=' || (
                            CASE
                                WHEN spdm.cantidad = CAST(spdm.cantidad AS INTEGER)
                                    THEN CAST(CAST(spdm.cantidad AS INTEGER) AS TEXT)
                                ELSE printf('%.2f', spdm.cantidad)
                            END
                        ),
                        ' / '
                    )
                    FROM stock_por_deposito_marca spdm
                    JOIN depositos d2 ON d2.id = spdm.deposito_id
                    WHERE spdm.producto_id = p.id AND spdm.cantidad > 0
                ) AS stock_marca_detalle
            FROM productos p
            LEFT JOIN depositos d ON d.id = p.deposito_id
            ${whereSQL}
            ORDER BY p.codigo
        `).all(...params);
        // Allow delimiter selection: comma (default), semicolon or tab
        // Default delimiter: semicolon (works better with Excel in many locales)
        const delimParam = (req.query.delim || 'semicolon').toString().toLowerCase();
        let delimiter = ';';
        let contentType = 'text/csv; charset=utf-8';
        let ext = 'csv';
        if (delimParam === 'tab' || delimParam === 'tsv') { delimiter = '\t'; contentType = 'text/tab-separated-values; charset=utf-8'; ext = 'tsv'; }
        else if (delimParam === 'comma' || delimParam === ',') { delimiter = ','; ext = 'csv'; }

        function quoteField(v) {
            if (v === null || v === undefined) return '';
            const s = String(v);
            // escape double quotes
            const hasSpecial = s.includes('"') || s.includes('\r') || s.includes('\n') || s.includes(delimiter);
            if (s.includes('"')) return '"' + s.replace(/"/g, '""') + '"';
            if (hasSpecial) return '"' + s + '"';
            return s;
        }

        const header = ['codigo', 'descripcion', 'precio_usd', 'costo_usd', 'stock', 'categoria', 'marca', 'deposito_codigo', 'stock_marca_detalle'].join(delimiter) + '\r\n';
        const lines = rows.map(r => {
            return [
                quoteField(r.codigo),
                quoteField(r.descripcion),
                quoteField(r.precio_usd || ''),
                quoteField(r.costo_usd || ''),
                quoteField(r.stock || ''),
                quoteField(r.categoria || ''),
                quoteField(r.marca || ''),
                quoteField(r.deposito_codigo || ''),
                quoteField(r.stock_marca_detalle || '')
            ].join(delimiter);
        }).join('\r\n');
        const csv = '\uFEFF' + header + lines + '\r\n';
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename="productos.${ext}"`);
        res.send(csv);
    } catch (err) {
        console.error('Error exportando CSV:', err);
        res.status(500).json({ error: 'Error al exportar CSV' });
    }
});

// POST /admin/productos/import - Importar CSV enviado en el body como text/plain
router.post('/import', requireAuth, (req, res) => {
    try {
        const text = (typeof req.body === 'string') ? req.body : '';
        if (!text) return res.status(400).json({ error: 'CSV vacío' });

        // Modo de importación: "reconteo" (reemplaza stock) o "adicional" (suma unidades).
        // Si no viene especificado, se mantiene el comportamiento actual para compatibilidad.
        const modeRaw = (req.query.mode || req.query.modo || '').toString().toLowerCase();
        let importMode = null; // null => modo legacy
        if (['reconteo', 'reconteo_total', 'total', 'recount'].includes(modeRaw)) {
            importMode = 'reconteo';
        } else if (['adicional', 'ingreso', 'ingreso_adicional', 'add', 'suma'].includes(modeRaw)) {
            importMode = 'adicional';
        }

        // detect delimiter: prefer tab if exists, else semicolon, else comma
        const raw = text.replace(/^\uFEFF/, '');
        // detect delimiter by counting occurrences in the first few lines
        const nl = raw.indexOf('\n') >= 0 ? raw.indexOf('\n') : raw.length;
        const sample = raw.slice(0, Math.min(raw.length, nl * 5 || 200));
        const counts = {
            '\t': (sample.match(/\t/g) || []).length,
            ';': (sample.match(/;/g) || []).length,
            ',': (sample.match(/,/g) || []).length
        };
        let detectedDelim = ';';
        // pick the delimiter with highest count; default to semicolon if none
        const max = Math.max(counts['\t'], counts[';'], counts[',']);
        if (max === counts['\t']) detectedDelim = '\t';
        else if (max === counts[',']) detectedDelim = ',';
        else if (max === counts[';']) detectedDelim = ';';

        // General CSV/TSV parser supporting quoted fields and a configurable delimiter
        function parseDelimited(txt, delim) {
            const rows = [];
            let i = 0, len = txt.length;
            let cur = [];
            let field = '';
            let inQuotes = false;
            while (i < len) {
                const ch = txt[i];
                if (inQuotes) {
                    if (ch === '"') {
                        if (i + 1 < len && txt[i + 1] === '"') { field += '"'; i += 2; continue; }
                        inQuotes = false; i++; continue;
                    } else {
                        field += ch; i++; continue;
                    }
                } else {
                    if (ch === '"') { inQuotes = true; i++; continue; }
                    if (ch === delim) { cur.push(field); field = ''; i++; continue; }
                    if (ch === '\r') { i++; continue; }
                    if (ch === '\n') { cur.push(field); rows.push(cur); cur = []; field = ''; i++; continue; }
                    field += ch; i++; continue;
                }
            }
            if (field !== '' || inQuotes || cur.length) { cur.push(field); rows.push(cur); }
            return rows;
        }

        const rows = parseDelimited(raw, detectedDelim).map(r => r.map(c => (c || '').toString()));
        console.log('Import CSV: detected delimiter=', JSON.stringify(detectedDelim), 'rows=', rows.length);
        if (!rows || rows.length === 0) return res.status(400).json({ error: 'CSV sin contenido' });

        // remove completely empty rows
        const nonEmpty = rows.filter(r => r.some(c => (c || '').toString().trim() !== ''));
        if (nonEmpty.length === 0) return res.status(400).json({ error: 'CSV sin filas válidas' });

        // detect header row more flexibly
        let start = 0;
        const first = nonEmpty[0].map(c => (c || '').toString().toLowerCase());
        if (first.some(h => h.includes('codigo')) && first.some(h => h.includes('descripcion'))) start = 1;

        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : 1;
        const insert = db.prepare('INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, categoria, marca, empresa_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        const insertWithDeposito = db.prepare('INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, categoria, marca, deposito_id, empresa_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const update = db.prepare('UPDATE productos SET descripcion = ?, precio_usd = ?, costo_usd = ?, stock = ?, categoria = ?, marca = ? WHERE codigo = ? AND empresa_id = ?');
        const updateWithDeposito = db.prepare('UPDATE productos SET descripcion = ?, precio_usd = ?, costo_usd = ?, stock = ?, categoria = ?, marca = ?, deposito_id = ? WHERE codigo = ? AND empresa_id = ?');
        const findStmt = db.prepare('SELECT id FROM productos WHERE codigo = ? AND empresa_id = ?');
        const findDepositoByCodigo = db.prepare('SELECT id FROM depositos WHERE empresa_id = ? AND (codigo = ? OR nombre = ?)');
        const findPrincipalDeposito = db.prepare('SELECT id FROM depositos WHERE empresa_id = ? AND es_principal = 1 ORDER BY id LIMIT 1');
        const principalDepRow = findPrincipalDeposito.get(empresaId);
        const principalDepositoId = principalDepRow && principalDepRow.id ? principalDepRow.id : null;
        const insertStockPorDeposito = db.prepare('INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad) VALUES (?, ?, ?, ?)');
        const findProductoById = db.prepare('SELECT id, empresa_id, deposito_id, stock FROM productos WHERE id = ?');
        const countStockRowsByProducto = db.prepare('SELECT COUNT(*) AS c FROM stock_por_deposito WHERE producto_id = ?');
        const selectStockPorDeposito = db.prepare('SELECT cantidad FROM stock_por_deposito WHERE producto_id = ? AND deposito_id = ?');
        const selectAllStockPorDeposito = db.prepare('SELECT deposito_id, cantidad FROM stock_por_deposito WHERE producto_id = ?');
        const updateStockPorDeposito = db.prepare("UPDATE stock_por_deposito SET cantidad = ?, actualizado_en = datetime('now') WHERE producto_id = ? AND deposito_id = ?");

        const toImport = nonEmpty.slice(start);
        if (toImport.length > MAX_IMPORT_ROWS) {
            return res.status(400).json({ error: `CSV demasiado grande. Máximo ${MAX_IMPORT_ROWS} filas.` });
        }
        if (toImport.length === 0) return res.status(400).json({ error: 'No se encontraron filas de datos para importar' });

        const inserted = [];
        const updated = [];
        const skipped = [];
        const rowErrors = [];

        const tx = db.transaction((rowsToImport) => {
            for (let idx = 0; idx < rowsToImport.length; idx++) {
                const cols = rowsToImport[idx];
                try {
                    let codigo = (cols[0] || '').toString().trim().slice(0, MAX_FIELD_LEN);
                    if (!codigo) {
                        // Registrar fila omitida con snapshot de columnas para poder identificarla en el frontend
                        skipped.push({ row: idx + start + 1, reason: 'codigo vacío', cols });
                        continue;
                    }
                    codigo = codigo.toUpperCase();
                    const descripcion = (cols[1] || '').toString().trim().slice(0, MAX_FIELD_LEN);
                    const precio = parseFloat((cols[2] || '').toString().trim()) || 0;
                    const costo = parseFloat((cols[3] || '').toString().trim());
                    const costoVal = isNaN(costo) ? 0 : costo;
                    const stock = parseInt((cols[4] || '').toString().trim()) || 0;
                    const categoria = (cols[5] || '').toString().trim().slice(0, MAX_FIELD_LEN) || null;
                    const marca = (cols[6] || '').toString().trim().slice(0, MAX_FIELD_LEN) || null;
                    const depositoCodigoRaw = (cols[7] || '').toString().trim();
                    let depositoId = null;
                    if (depositoCodigoRaw) {
                        const dep = findDepositoByCodigo.get(empresaId, depositoCodigoRaw, depositoCodigoRaw);
                        if (dep && dep.id) {
                            depositoId = dep.id;
                        }
                    }
                    const ex = findStmt.get(codigo, empresaId);
                    if (ex) {
                        // Producto existente
                        let prodRow = null;
                        let totalRows = 0;
                        try {
                            prodRow = findProductoById.get(ex.id);
                            if (prodRow) {
                                const cnt = countStockRowsByProducto.get(ex.id) || { c: 0 };
                                totalRows = Number(cnt.c || 0);
                            }
                        } catch (e) {
                            prodRow = null;
                            totalRows = 0;
                        }

                        const stockActualProducto = prodRow ? Number(prodRow.stock || 0) : 0;
                        const hayDepositoEnCsv = !!(depositoCodigoRaw && depositoId !== null);

                        // Determinar depósito objetivo para esta fila
                        let targetDepositoId = null;
                        if (hayDepositoEnCsv && depositoId !== null) {
                            targetDepositoId = depositoId;
                        } else if (prodRow && prodRow.deposito_id) {
                            targetDepositoId = prodRow.deposito_id;
                        } else if (principalDepositoId) {
                            targetDepositoId = principalDepositoId;
                        }

                        // === Modo legacy (sin modo especificado) ===
                        if (!importMode) {
                            let stockParaProducto = stock;

                            // Si el producto ya tiene stock distribuido en varios depósitos y el CSV indica un depósito,
                            // interpretamos el valor de stock del CSV como ingreso adicional para ese depósito.
                            if (hayDepositoEnCsv && prodRow && totalRows > 1) {
                                stockParaProducto = stockActualProducto + stock; // sumar al total
                            }

                            if (hayDepositoEnCsv && depositoId !== null) {
                                updateWithDeposito.run(descripcion, precio, costoVal, stockParaProducto, categoria, marca, depositoId, codigo, empresaId);
                            } else {
                                update.run(descripcion, precio, costoVal, stockParaProducto, categoria, marca, codigo, empresaId);
                            }

                            // Sincronizar stock_por_deposito
                            try {
                                if (prodRow && prodRow.deposito_id) {
                                    const depIdForStock = prodRow.deposito_id;
                                    if (totalRows <= 1) {
                                        // Caso simple: solo un depósito asociado → el stock del CSV es el nuevo total
                                        const currentDepRow = selectStockPorDeposito.get(ex.id, depIdForStock);
                                        if (currentDepRow) {
                                            updateStockPorDeposito.run(stockParaProducto, ex.id, depIdForStock);
                                        } else {
                                            insertStockPorDeposito.run(prodRow.empresa_id || empresaId, ex.id, depIdForStock, stockParaProducto);
                                        }
                                    } else if (hayDepositoEnCsv && depositoId) {
                                        // Varios depósitos: sumar unidades solo al depósito indicado en el CSV
                                        const currentDepRow = selectStockPorDeposito.get(ex.id, depositoId);
                                        const incremento = stock;
                                        if (currentDepRow) {
                                            const nuevaCant = Number(currentDepRow.cantidad || 0) + incremento;
                                            updateStockPorDeposito.run(nuevaCant, ex.id, depositoId);
                                        } else {
                                            insertStockPorDeposito.run(prodRow.empresa_id || empresaId, ex.id, depositoId, incremento);
                                        }
                                    }
                                }
                            } catch (syncErr) {
                                console.warn('No se pudo sincronizar stock_por_deposito al importar producto existente', codigo, syncErr.message);
                            }
                        } else if (importMode === 'adicional') {
                            // === Modo "Ingreso adicional": el stock del CSV es incremento, no total ===
                            const incremento = stock;
                            const nuevoTotal = stockActualProducto + incremento;

                            if (targetDepositoId) {
                                updateWithDeposito.run(descripcion, precio, costoVal, nuevoTotal, categoria, marca, targetDepositoId, codigo, empresaId);
                            } else {
                                update.run(descripcion, precio, costoVal, nuevoTotal, categoria, marca, codigo, empresaId);
                            }

                            // Actualizar stock_por_deposito solo para el depósito objetivo
                            try {
                                if (targetDepositoId) {
                                    const currentDepRow = selectStockPorDeposito.get(ex.id, targetDepositoId);
                                    const nuevaCant = (currentDepRow ? Number(currentDepRow.cantidad || 0) : 0) + incremento;
                                    if (currentDepRow) {
                                        updateStockPorDeposito.run(nuevaCant, ex.id, targetDepositoId);
                                    } else {
                                        insertStockPorDeposito.run(prodRow && prodRow.empresa_id ? prodRow.empresa_id : empresaId, ex.id, targetDepositoId, incremento);
                                    }
                                }
                            } catch (syncErr) {
                                console.warn('No se pudo sincronizar stock_por_deposito (modo adicional) al importar producto existente', codigo, syncErr.message);
                            }
                        } else if (importMode === 'reconteo') {
                            // === Modo "Reconteo total": el stock del CSV reemplaza el stock del depósito objetivo ===
                            let nuevoTotal = stock;

                            if (targetDepositoId && prodRow) {
                                // Recalcular el total del producto sumando otros depósitos + nuevo valor del depósito objetivo
                                let otherTotal = 0;
                                let currentDepRow = null;
                                try {
                                    const rowsDep = selectAllStockPorDeposito.all(ex.id) || [];
                                    for (const r of rowsDep) {
                                        const depId = Number(r.deposito_id);
                                        const cant = Number(r.cantidad || 0);
                                        if (depId === targetDepositoId) {
                                            currentDepRow = r;
                                        } else {
                                            otherTotal += cant;
                                        }
                                    }
                                } catch (e) {
                                    otherTotal = 0;
                                }
                                nuevoTotal = otherTotal + stock;

                                // Actualizar producto apuntando al depósito objetivo
                                updateWithDeposito.run(descripcion, precio, costoVal, nuevoTotal, categoria, marca, targetDepositoId, codigo, empresaId);

                                // Actualizar fila de stock_por_deposito para el depósito objetivo
                                try {
                                    if (currentDepRow) {
                                        updateStockPorDeposito.run(stock, ex.id, targetDepositoId);
                                    } else {
                                        insertStockPorDeposito.run(prodRow.empresa_id || empresaId, ex.id, targetDepositoId, stock);
                                    }
                                } catch (syncErr) {
                                    console.warn('No se pudo sincronizar stock_por_deposito (modo reconteo) al importar producto existente', codigo, syncErr.message);
                                }
                            } else {
                                // Sin depósito objetivo claro: interpretar el valor como nuevo stock total del producto
                                update.run(descripcion, precio, costoVal, stock, categoria, marca, codigo, empresaId);
                            }
                        }

                        updated.push(codigo);
                    } else {
                        // Producto nuevo: si no se indicó depósito pero existe un depósito principal, usarlo por defecto
                        let finalDepositoId = depositoId;
                        if (!finalDepositoId && principalDepositoId) {
                            finalDepositoId = principalDepositoId;
                        }

                        if (finalDepositoId) {
                            const info = insertWithDeposito.run(codigo, descripcion, precio, costoVal, stock, categoria, marca, finalDepositoId, empresaId);
                            // Inicializar stock_por_deposito igual que en la creación manual de productos
                            try {
                                insertStockPorDeposito.run(empresaId, info.lastInsertRowid, finalDepositoId, stock);
                            } catch (errStock) {
                                console.warn('No se pudo inicializar stock_por_deposito al importar producto', codigo, errStock.message);
                            }
                        } else {
                            insert.run(codigo, descripcion, precio, costoVal, stock, categoria, marca, empresaId);
                        }
                        inserted.push(codigo);
                    }
                } catch (rowErr) {
                    console.error('Error importando fila', idx + start + 1, cols, rowErr);
                    rowErrors.push({ row: idx + start + 1, cols, error: rowErr.message });
                    // continue with next row
                }
            }
        });

        try {
            tx(toImport);
        } catch (txErr) {
            console.error('Transaction error importing CSV:', txErr);
            return res.status(500).json({ error: 'Error al procesar importación', details: txErr.message });
        }

        res.json({
            message: 'CSV procesado',
            detectedDelimiter: detectedDelim,
            preview: nonEmpty.slice(0, 5),
            counts: { totalRows: nonEmpty.length, dataRows: toImport.length, inserted: inserted.length, updated: updated.length, skipped: skipped.length, errors: rowErrors.length },
            items: { inserted, updated, skipped, rowErrors }
        });
    } catch (err) {
        console.error('Error importando CSV:', err);
        res.status(500).json({ error: 'Error al importar CSV' });
    }
});

// PUT /admin/productos/:codigo - Actualizar producto por código (y opcionalmente renombrar código)
router.put('/:codigo', requireAuth, (req, res) => {
    let codigo = req.params.codigo ? req.params.codigo.trim().toUpperCase() : '';
    let { descripcion, precio_usd, costo_usd, stock, categoria, marca, deposito_id, nuevo_codigo } = req.body;

    descripcion = descripcion ? descripcion.trim() : '';
    precio_usd = precio_usd !== undefined ? parseFloat(precio_usd) : null;
    stock = stock !== undefined ? parseInt(stock) : null;
    marca = marca !== undefined ? normalizePrimaryMarca(marca) : undefined;
    const depositoId = deposito_id !== undefined && deposito_id !== null
        ? parseInt(deposito_id, 10)
        : null;

    if (!codigo) return res.status(400).json({ error: 'Código inválido' });

    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : null;
        if (!empresaId) {
            return res.status(400).json({ error: 'Usuario sin empresa asociada' });
        }

        const existing = db.prepare('SELECT id, empresa_id, deposito_id, stock, codigo FROM productos WHERE codigo = ? AND empresa_id = ?').get(codigo, empresaId);
        if (!existing) return res.status(404).json({ error: 'Producto no encontrado en esta empresa' });

        if (deposito_id !== undefined && deposito_id !== null && (Number.isNaN(depositoId) || depositoId <= 0)) {
            return res.status(400).json({ error: 'Depósito inválido' });
        }

        const updates = [];
        const params = [];

        // Renombrar código si se envía nuevo_codigo
        let finalCodigo = existing.codigo;
        if (nuevo_codigo !== undefined && nuevo_codigo !== null) {
            const nuevo = String(nuevo_codigo).trim().toUpperCase();
            if (!nuevo || nuevo.length < 3) {
                return res.status(400).json({ error: 'El nuevo código debe tener al menos 3 caracteres.' });
            }
            if (nuevo !== existing.codigo) {
                const dupe = db.prepare('SELECT id, activo FROM productos WHERE codigo = ? AND empresa_id = ?').get(nuevo, empresaId);
                if (dupe && dupe.id !== existing.id && dupe.activo === 1) {
                    return res.status(409).json({ error: `Ya existe otro producto con el código ${nuevo}.` });
                }
                updates.push('codigo = ?');
                params.push(nuevo);
                finalCodigo = nuevo;
            }
        }
        if (descripcion) { updates.push('descripcion = ?'); params.push(descripcion); }
        if (precio_usd !== null && !isNaN(precio_usd)) { updates.push('precio_usd = ?'); params.push(precio_usd); }
        if (costo_usd !== undefined && costo_usd !== null && !isNaN(parseFloat(costo_usd))) { updates.push('costo_usd = ?'); params.push(parseFloat(costo_usd)); }
        if (stock !== null && !isNaN(stock)) { updates.push('stock = ?'); params.push(stock); }
        if (categoria !== undefined) { updates.push('categoria = ?'); params.push(categoria); }
        if (marca !== undefined) { updates.push('marca = ?'); params.push(marca); }
        if (deposito_id !== undefined) { updates.push('deposito_id = ?'); params.push(depositoId); }

        if (updates.length === 0) return res.status(400).json({ error: 'Nada que actualizar' });

        params.push(codigo, empresaId);
        const sql = `UPDATE productos SET ${updates.join(', ')} WHERE codigo = ? AND empresa_id = ?`;
        db.prepare(sql).run(...params);

        // Sincronizar stock_por_deposito cuando el producto tiene depósito definido pero no hay fila asociada
        const updated = db.prepare('SELECT id, empresa_id, deposito_id, stock FROM productos WHERE codigo = ? AND empresa_id = ?').get(finalCodigo, empresaId);
        if (updated && updated.deposito_id) {
            const rowDep = db.prepare(`
                SELECT cantidad FROM stock_por_deposito
                WHERE producto_id = ? AND deposito_id = ?
            `).get(updated.id, updated.deposito_id);
            if (!rowDep) {
                try {
                    db.prepare(`
                        INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
                        VALUES (?, ?, ?, ?)
                    `).run(updated.empresa_id, updated.id, updated.deposito_id, updated.stock || 0);
                } catch (errDep) {
                    console.warn('No se pudo inicializar stock_por_deposito al actualizar producto:', errDep.message);
                }
            }
        }

        res.json({ message: 'Producto actualizado', codigo: finalCodigo });
    } catch (err) {
        console.error('Error actualizando producto:', err);
        res.status(500).json({ error: 'Error al actualizar producto' });
    }
});

// DELETE /admin/productos/:codigo - Eliminar producto por código
router.delete('/:codigo', requireAuth, requireRole('admin'), (req, res) => {
    const codigo = req.params.codigo ? req.params.codigo.trim().toUpperCase() : '';
    if (!codigo) return res.status(400).json({ error: 'Código inválido' });

    try {
        const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : null;
        if (!empresaId) {
            return res.status(400).json({ error: 'Usuario sin empresa asociada' });
        }

        const prod = db.prepare('SELECT id, activo FROM productos WHERE codigo = ? AND empresa_id = ?').get(codigo, empresaId);
        if (!prod) return res.status(404).json({ error: 'Producto no encontrado en esta empresa' });
        // Revisar historial asociado al producto (ventas, devoluciones, compras, ajustes, movimientos)
        const ventasAsociadas = db.prepare('SELECT COUNT(*) AS c FROM venta_detalle WHERE producto_id = ?').get(prod.id);
        const devAsociadas = db.prepare('SELECT COUNT(*) AS c FROM devolucion_detalle WHERE producto_id = ?').get(prod.id);
        const comprasAsociadas = db.prepare('SELECT COUNT(*) AS c FROM compra_detalle WHERE producto_id = ?').get(prod.id);
        const ajustesAsociados = db.prepare('SELECT COUNT(*) AS c FROM ajustes_stock WHERE producto_id = ?').get(prod.id);
        const movsAsociados = db.prepare('SELECT COUNT(*) AS c FROM movimientos_deposito WHERE producto_id = ?').get(prod.id);

        const tieneHistorial =
            (ventasAsociadas && ventasAsociadas.c > 0) ||
            (devAsociadas && devAsociadas.c > 0) ||
            (comprasAsociadas && comprasAsociadas.c > 0) ||
            (ajustesAsociados && ajustesAsociados.c > 0) ||
            (movsAsociados && movsAsociados.c > 0);

        if (tieneHistorial) {
            // Borrado lógico: mantener historial pero ocultar el producto del inventario y dejar stock en 0
            const txSoft = db.transaction((productoId) => {
                db.prepare('UPDATE productos SET activo = 0, stock = 0 WHERE id = ?').run(productoId);
                db.prepare('DELETE FROM stock_por_deposito WHERE producto_id = ?').run(productoId);
                return 1;
            });
            txSoft(prod.id);
            return res.json({ message: 'Producto desactivado (se mantiene el historial de movimientos y ventas).', codigo });
        }

        // Sin historial: permitir eliminación física completa
        const tx = db.transaction((productoId) => {
            db.prepare('DELETE FROM stock_por_deposito WHERE producto_id = ?').run(productoId);
            db.prepare('DELETE FROM ajustes_stock WHERE producto_id = ?').run(productoId);
            db.prepare('DELETE FROM movimientos_deposito WHERE producto_id = ?').run(productoId);
            const info = db.prepare('DELETE FROM productos WHERE id = ?').run(productoId);
            return info.changes;
        });

        const changes = tx(prod.id);
        if (changes === 0) return res.status(404).json({ error: 'Producto no encontrado' });
        res.json({ message: 'Producto eliminado', codigo });
    } catch (err) {
        console.error('Error eliminando producto:', err);
        res.status(500).json({ error: 'Error al eliminar producto' });
    }
});

module.exports = router;
