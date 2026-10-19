const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('./auth');
const { autoPersistMarcaBreakdown } = require('../services/depositosService');

// GET /productos - lista (paginada) de productos
router.get('/', requireAuth, (req, res) => {
    const limit = parseInt(req.query.limit) || 100;
    const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : null;
    try {
        let productos;
        if (empresaId) {
            productos = db.prepare(`
                SELECT
                    p.codigo,
                    p.descripcion,
                    p.precio_usd,
                    COALESCE((
                        SELECT SUM(sd.cantidad)
                        FROM stock_por_deposito sd
                        WHERE sd.producto_id = p.id
                    ), p.stock) AS stock
                FROM productos p
                WHERE p.empresa_id = ? AND p.activo = 1
                ORDER BY stock ASC, codigo ASC
                LIMIT ?
            `).all(empresaId, limit);
        } else {
            productos = db.prepare(`
                SELECT
                    p.codigo,
                    p.descripcion,
                    p.precio_usd,
                    COALESCE((
                        SELECT SUM(sd.cantidad)
                        FROM stock_por_deposito sd
                        WHERE sd.producto_id = p.id
                    ), p.stock) AS stock
                FROM productos p
                WHERE p.activo = 1
                ORDER BY stock ASC, codigo ASC
                LIMIT ?
            `).all(limit);
        }

        res.json(productos);
    } catch (err) {
        console.error('Error obteniendo productos:', err);
        res.status(500).json({ error: 'Error al obtener productos' });
    }
});

// GET /productos/:codigo - detalle de producto + existencias por depósito
router.get('/:codigo', requireAuth, (req, res) => {
    const { codigo } = req.params;
    const empresaId = req.usuario && req.usuario.empresa_id ? req.usuario.empresa_id : null;

    let producto;
    if (empresaId) {
        producto = db
            .prepare(`
                SELECT p.*, d.nombre AS deposito_nombre, d.codigo AS deposito_codigo
                FROM productos p
                LEFT JOIN depositos d ON d.id = p.deposito_id
                WHERE p.codigo = ? AND p.empresa_id = ? AND p.activo = 1
            `)
            .get(codigo, empresaId);
    } else {
        producto = db
            .prepare(`
                SELECT p.*, d.nombre AS deposito_nombre, d.codigo AS deposito_codigo
                FROM productos p
                LEFT JOIN depositos d ON d.id = p.deposito_id
                WHERE p.codigo = ? AND p.activo = 1
            `)
            .get(codigo);
    }

    if (!producto) {
        return res.status(404).json({ error: 'Producto no encontrado' });
    }

    try {
        const existencias = db.prepare(`
            SELECT sd.deposito_id,
                   d.nombre AS deposito_nombre,
                   d.codigo AS deposito_codigo,
                   SUM(sd.cantidad) AS cantidad
            FROM stock_por_deposito sd
            JOIN depositos d ON d.id = sd.deposito_id
            WHERE sd.producto_id = ?
            GROUP BY sd.deposito_id
            ORDER BY d.nombre ASC
        `).all(producto.id);

        // Adjuntar desglose de stock por marca dentro de cada depósito
        try {
            const stmtMarcas = db.prepare(`
                SELECT marca, cantidad
                FROM stock_por_deposito_marca
                WHERE producto_id = ? AND deposito_id = ?
                ORDER BY marca ASC
            `);
            for (const row of existencias) {
                const marcas = stmtMarcas.all(producto.id, row.deposito_id) || [];
                // Si hay stock en el depósito pero nunca se guardó el reparto por marca,
                // persistirlo automáticamente (prefiriendo la marca descriptiva del producto)
                // para que el POS encuentre stock por marca sin tener que guardar a mano.
                if (!marcas.length && Number(row.cantidad || 0) > 0) {
                    autoPersistMarcaBreakdown({
                        productoId: producto.id,
                        empresaId: producto.empresa_id,
                        depositoId: row.deposito_id,
                        total: row.cantidad,
                        productoMarca: producto.marca,
                    });
                    marcas.push({ marca: (producto.marca || '').toString().trim(), cantidad: Number(row.cantidad || 0) || 0 });
                }
                row.marcas = marcas.map(m => ({
                    marca: m.marca,
                    cantidad: Number(m.cantidad || 0) || 0
                }));
            }
        } catch (errMarcas) {
            console.warn('No se pudo obtener desglose por marca en stock_por_deposito_marca:', errMarcas.message);
        }

        producto.existencias_por_deposito = existencias;

        // Recalcular stock total como suma de existencias por depósito cuando haya datos,
        // para mantener coherencia con la búsqueda y otros listados.
        if (Array.isArray(existencias) && existencias.length > 0) {
            const total = existencias.reduce((acc, row) => acc + (Number(row.cantidad || 0) || 0), 0);
            producto.stock = total;
        }
    } catch (err) {
        // Si la tabla aún no existe por alguna razón, simplemente ignorar
        console.warn('No se pudieron obtener existencias por depósito:', err.message);
    }

    res.json(producto);
});

module.exports = router;