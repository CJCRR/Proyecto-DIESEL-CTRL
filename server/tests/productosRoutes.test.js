const path = require('path');
const express = require('express');
const request = require('supertest');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const db = require(path.join('..', 'db'));
const productosRoutes = require(path.join('..', 'routes', 'productos'));
const { createTestUserAndToken } = require('./testAuthUtils');

function resetProductosData() {
  db.prepare('DELETE FROM auditoria').run();
  db.prepare('DELETE FROM stock_por_deposito_marca').run();
  db.prepare('DELETE FROM stock_por_deposito').run();
  db.prepare('DELETE FROM depositos').run();
  db.prepare('DELETE FROM productos').run();
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/productos', productosRoutes);
  return app;
}

describe('GET /productos/:codigo (auto-persist del desglose por marca)', () => {
  beforeEach(() => {
    resetProductosData();
  });

  test('un producto legacy con stock pero sin filas de marca obtiene su desglose persistido automáticamente', async () => {
    const empresaId = 1;
    const { token } = createTestUserAndToken({ empresaId });
    const app = buildApp();

    const depInfo = db
      .prepare('INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (?,?,?,?,1)')
      .run(empresaId, 'Depósito Principal', 'DP1', 1);
    const depositoId = depInfo.lastInsertRowid;

    // Producto legacy: tiene marca descriptiva (RTC) y stock en stock_por_deposito,
    // pero NUNCA se guardó el desglose en stock_por_deposito_marca.
    const prodInfo = db
      .prepare('INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, empresa_id, deposito_id, marca) VALUES (?,?,?,?,?,?,?,?)')
      .run('RTC-001', 'Amortiguador RTC', 45, 20, 2, empresaId, depositoId, 'RTC');
    const productoId = prodInfo.lastInsertRowid;

    db.prepare('INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad) VALUES (?,?,?,?)')
      .run(empresaId, productoId, depositoId, 2);

    // Confirmar que no hay filas de marca antes de la petición
    const antes = db.prepare('SELECT COUNT(*) AS c FROM stock_por_deposito_marca WHERE producto_id = ?').get(productoId);
    expect(antes.c).toBe(0);

    const res = await request(app)
      .get('/productos/RTC-001')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.existencias_por_deposito).toHaveLength(1);
    expect(res.body.existencias_por_deposito[0].marcas).toEqual([{ marca: 'RTC', cantidad: 2 }]);

    // Ahora la fila de marca debe haberse persistido automáticamente
    const despues = db
      .prepare('SELECT marca, cantidad FROM stock_por_deposito_marca WHERE producto_id = ? AND deposito_id = ?')
      .get(productoId, depositoId);
    expect(despues).toBeDefined();
    expect(despues.marca).toBe('RTC');
    expect(Number(despues.cantidad)).toBe(2);
  });

  test('no duplica filas de marca si ya existe desglose persistido', async () => {
    const empresaId = 1;
    const { token } = createTestUserAndToken({ empresaId });
    const app = buildApp();

    const depInfo = db
      .prepare('INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (?,?,?,?,1)')
      .run(empresaId, 'Depósito Principal', 'DP1', 1);
    const depositoId = depInfo.lastInsertRowid;

    const prodInfo = db
      .prepare('INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, empresa_id, deposito_id, marca) VALUES (?,?,?,?,?,?,?,?)')
      .run('RTC-002', 'Amortiguador RTC 2', 45, 20, 3, empresaId, depositoId, 'RTC');
    const productoId = prodInfo.lastInsertRowid;

    db.prepare('INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad) VALUES (?,?,?,?)')
      .run(empresaId, productoId, depositoId, 3);

    // Desglose existente: 2 RTC + 1 OUT (no debe ser tocado)
    db.prepare('INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad) VALUES (?,?,?,?,?)')
      .run(empresaId, productoId, depositoId, 'RTC', 2);
    db.prepare('INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad) VALUES (?,?,?,?,?)')
      .run(empresaId, productoId, depositoId, 'OUT', 1);

    const res = await request(app)
      .get('/productos/RTC-002')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const marcas = res.body.existencias_por_deposito[0].marcas;
    expect(marcas).toHaveLength(2);

    const count = db.prepare('SELECT COUNT(*) AS c FROM stock_por_deposito_marca WHERE producto_id = ?').get(productoId);
    expect(count.c).toBe(2);
  });
});
