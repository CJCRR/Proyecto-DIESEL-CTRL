const path = require('path');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const db = require(path.join('..', 'db'));
const { aplicarCreacionProducto, aplicarActualizacionProducto } = require(path.join('..', 'services', 'productSyncService'));

describe('Aplicación idempotente de productos offline', () => {
  const codigo = 'OFFLINE-TEST-001';
  let depositoId;

  beforeEach(() => {
    db.prepare('DELETE FROM sync_aplicaciones WHERE evento_uid LIKE ?').run('product-test-%');
    db.prepare('DELETE FROM productos WHERE codigo = ? AND empresa_id = 1').run(codigo);
    depositoId = db.prepare("INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (1, 'Depósito sync test', 'SYNC-TEST', 1, 1)").run().lastInsertRowid;
  });

  afterEach(() => {
    db.prepare('DELETE FROM productos WHERE codigo = ? AND empresa_id = 1').run(codigo);
    db.prepare('DELETE FROM depositos WHERE id = ?').run(depositoId);
  });

  test('crea una vez y el reintento no duplica', () => {
    const payload = {
      codigo,
      descripcion: 'Producto offline de prueba',
      precio_usd: 12.5,
      costo_usd: 5,
      stock: 3,
      deposito_id: depositoId,
    };

    const first = aplicarCreacionProducto({ empresaId: 1, eventoUid: 'product-test-1', payload, usuarioId: 7 });
    const retry = aplicarCreacionProducto({ empresaId: 1, eventoUid: 'product-test-1', payload, usuarioId: 7 });

    expect(first.estado).toBe('aplicado');
    expect(retry).toMatchObject({ estado: 'duplicado', aplicacion: 'aplicado' });
    expect(db.prepare('SELECT COUNT(*) AS total FROM productos WHERE codigo = ? AND empresa_id = 1').get(codigo).total).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS total FROM stock_por_deposito WHERE producto_id = ?').get(first.productoId).total).toBe(1);
  });

  test('actualiza una vez y el reintento conserva el stock', () => {
    const payloadInicial = {
      codigo,
      descripcion: 'Producto antes de editar',
      precio_usd: 12.5,
      costo_usd: 5,
      stock: 7,
      deposito_id: depositoId,
    };
    const creado = aplicarCreacionProducto({ empresaId: 1, eventoUid: 'product-test-update-create', payload: payloadInicial, usuarioId: 7 });
    const payloadActualizacion = {
      operacion: 'actualizar',
      codigo_original: codigo,
      codigo,
      descripcion: 'Producto editado offline',
      precio_usd: 15,
      costo_usd: 6,
      categoria: 'FRENOS',
      marca: 'NEXA',
      deposito_id: depositoId,
    };

    const first = aplicarActualizacionProducto({ empresaId: 1, eventoUid: 'product-test-update-1', payload: payloadActualizacion, usuarioId: 7 });
    const retry = aplicarActualizacionProducto({ empresaId: 1, eventoUid: 'product-test-update-1', payload: payloadActualizacion, usuarioId: 7 });
    const producto = db.prepare('SELECT descripcion, precio_usd, stock FROM productos WHERE id = ?').get(creado.productoId);

    expect(first.estado).toBe('aplicado');
    expect(retry).toMatchObject({ estado: 'duplicado', aplicacion: 'aplicado' });
    expect(producto).toMatchObject({ descripcion: 'Producto editado offline', precio_usd: 15, stock: 7 });
  });
});
