const path = require('path');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const db = require(path.join('..', 'db'));
const { aplicarCreacionProducto } = require(path.join('..', 'services', 'productSyncService'));
const { aplicarAjusteStock } = require(path.join('..', 'services', 'stockSyncService'));

describe('Aplicación idempotente de ajustes de stock offline', () => {
  const codigo = 'OFFLINE-STOCK-001';
  let depositoId;

  beforeEach(() => {
    db.prepare("DELETE FROM sync_aplicaciones WHERE evento_uid LIKE 'stock-test-%'").run();
    db.prepare('DELETE FROM productos WHERE codigo = ? AND empresa_id = 1').run(codigo);
    depositoId = db.prepare("INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (1, 'Depósito ajuste test', 'STOCK-SYNC', 1, 1)").run().lastInsertRowid;
  });

  afterEach(() => {
    db.prepare('DELETE FROM productos WHERE codigo = ? AND empresa_id = 1').run(codigo);
    db.prepare('DELETE FROM depositos WHERE id = ?').run(depositoId);
  });

  test('aplica una vez y el reintento no duplica el movimiento', () => {
    const creado = aplicarCreacionProducto({
      empresaId: 1,
      eventoUid: 'stock-test-create',
      payload: { codigo, descripcion: 'Producto stock offline', precio_usd: 10, costo_usd: 4, stock: 5, deposito_id: depositoId },
      usuarioId: 7,
    });
    const payload = { codigo, diferencia: 3, motivo: 'Conteo físico', stock_base: 5 };

    const first = aplicarAjusteStock({ empresaId: 1, eventoUid: 'stock-test-1', payload, usuarioId: 7 });
    const retry = aplicarAjusteStock({ empresaId: 1, eventoUid: 'stock-test-1', payload, usuarioId: 7 });
    const producto = db.prepare('SELECT stock FROM productos WHERE id = ?').get(creado.productoId);
    const ajuste = db.prepare('SELECT COUNT(*) AS total FROM ajustes_stock WHERE producto_id = ? AND motivo = ?').get(creado.productoId, 'Conteo físico');

    expect(first).toMatchObject({ estado: 'aplicado', stock: 8 });
    expect(retry).toMatchObject({ estado: 'duplicado', aplicacion: 'aplicado' });
    expect(producto.stock).toBe(8);
    expect(ajuste.total).toBe(1);
  });

  test('rechaza si el stock cambió desde que se creó el evento', () => {
    const creado = aplicarCreacionProducto({
      empresaId: 1,
      eventoUid: 'stock-test-create-conflict',
      payload: { codigo, descripcion: 'Producto stock conflicto', precio_usd: 10, costo_usd: 4, stock: 5, deposito_id: depositoId },
      usuarioId: 7,
    });
    db.prepare('UPDATE productos SET stock = 6 WHERE id = ?').run(creado.productoId);

    const result = aplicarAjusteStock({
      empresaId: 1,
      eventoUid: 'stock-test-conflict',
      payload: { codigo, diferencia: 3, motivo: 'Conteo físico', stock_base: 5 },
      usuarioId: 7,
    });

    expect(result).toMatchObject({ estado: 'conflicto' });
    expect(db.prepare('SELECT stock FROM productos WHERE id = ?').get(creado.productoId).stock).toBe(6);
  });
});
