const path = require('path');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const db = require(path.join('..', 'db'));
const comprasService = require(path.join('..', 'services', 'comprasService'));

function resetComprasData() {
  db.prepare('DELETE FROM stock_por_deposito_marca').run();
  db.prepare('DELETE FROM stock_por_deposito').run();
  db.prepare('DELETE FROM depositos').run();
  db.prepare('DELETE FROM compra_detalle').run();
  db.prepare('DELETE FROM compras').run();
  db.prepare('DELETE FROM productos').run();
  db.prepare('DELETE FROM proveedores').run();
}

describe('comprasService.crearCompra', () => {
  beforeEach(() => {
    resetComprasData();
  });

  test('crea compra, detalle y actualiza stock/costo', () => {
    const empresaId = 1;

    const depInfo = db
      .prepare(
        'INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (?,?,?,?,1)'
      )
      .run(empresaId, 'Dep Compras', 'DC1', 1);
    const depositoId = depInfo.lastInsertRowid;

    const user = db
      .prepare(
        'INSERT INTO usuarios (username, password, rol, activo, empresa_id) VALUES (?,?,?,?,?)'
      )
      .run('compras_tester', 'testpass', 'admin', 1, empresaId);

    const prov = db
      .prepare(
        'INSERT INTO proveedores (nombre, rif, telefono, email, direccion, notas, activo) VALUES (?,?,?,?,?,?,1)'
      )
      .run('Proveedor Test', 'J-123', '', '', '', '');

    const prod = db
      .prepare(
        'INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, proveedor_id, empresa_id, deposito_id) VALUES (?,?,?,?,?,?,?,?)'
      )
      .run('CP-1', 'Producto Compra', 0, 0, 0, prov.lastInsertRowid, empresaId, depositoId);

    // Inicializar stock_por_deposito en 0 (comprasService sumará sobre este depósito)
    db.prepare(
      'INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad) VALUES (?,?,?,?)'
    ).run(empresaId, prod.lastInsertRowid, depositoId, 0);

    const result = comprasService.crearCompra(
      {
        proveedor_id: prov.lastInsertRowid,
        fecha: '2024-01-01',
        numero: 'OC-001',
        tasa_bcv: 10,
        notas: 'Prueba compra',
        items: [
          {
            codigo: 'CP-1',
            cantidad: 3,
            costo_usd: 20,
            lote: 'L1',
            observaciones: 'Obs',
          },
        ],
      },
      { id: user.lastInsertRowid, empresa_id: empresaId }
    );

    expect(result).toBeDefined();
    expect(result.compra.total_usd).toBeCloseTo(60); // 3 * 20
    expect(result.compra.total_bs).toBeCloseTo(600); // * 10

    const detalles = result.detalles;
    expect(detalles.length).toBe(1);
    expect(detalles[0].cantidad).toBe(3);

    const prodDb = db.prepare('SELECT * FROM productos WHERE id = ?').get(prod.lastInsertRowid);
    expect(prodDb.stock).toBe(3);
    expect(prodDb.costo_usd).toBeCloseTo(20);
  });

  test('calcula correlativo de compra por empresa aunque los ids globales se intercalen', () => {
    const empresaA = 101;
    const empresaB = 202;

    const userA = db
      .prepare(
        'INSERT INTO usuarios (username, password, rol, activo, empresa_id) VALUES (?,?,?,?,?)'
      )
      .run('compras_seq_a', 'testpass', 'admin', 1, empresaA);

    const userB = db
      .prepare(
        'INSERT INTO usuarios (username, password, rol, activo, empresa_id) VALUES (?,?,?,?,?)'
      )
      .run('compras_seq_b', 'testpass', 'admin', 1, empresaB);

    const insertCompra = db.prepare(
      'INSERT INTO compras (proveedor_id, fecha, numero, tasa_bcv, total_bs, total_usd, estado, notas, usuario_id, empresa_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );

    const compraA1 = insertCompra.run(null, '2026-05-18T10:00:00.000Z', '', 1, 10, 10, 'recibida', '', userA.lastInsertRowid, empresaA).lastInsertRowid;
    const compraB1 = insertCompra.run(null, '2026-05-18T10:01:00.000Z', '', 1, 20, 20, 'recibida', '', userB.lastInsertRowid, empresaB).lastInsertRowid;
    const compraA2 = insertCompra.run(null, '2026-05-18T10:02:00.000Z', '', 1, 30, 30, 'recibida', '', userA.lastInsertRowid, empresaA).lastInsertRowid;

    const comprasEmpresaA = comprasService.listCompras({ limit: 10, empresaId: empresaA });
    expect(comprasEmpresaA).toHaveLength(2);
    expect(comprasEmpresaA.map((compra) => compra.id)).toEqual([compraA2, compraA1]);
    expect(comprasEmpresaA.map((compra) => compra.correlativo_empresa)).toEqual([2, 1]);

    const detalleCompraEmpresaB = comprasService.getCompra(compraB1, empresaB);
    expect(detalleCompraEmpresaB).toBeDefined();
    expect(detalleCompraEmpresaB.compra.correlativo_empresa).toBe(1);
  });

  test('actualiza el producto activo cuando existe otro inactivo con el mismo codigo', () => {
    const empresaId = 1;

    const depInfo = db
      .prepare(
        'INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (?,?,?,?,1)'
      )
      .run(empresaId, 'Dep Compras Dup', 'DCD1', 1);
    const depositoId = depInfo.lastInsertRowid;

    const user = db
      .prepare(
        'INSERT INTO usuarios (username, password, rol, activo, empresa_id) VALUES (?,?,?,?,?)'
      )
      .run(`compras_dup_${Date.now()}`, 'testpass', 'admin', 1, empresaId);

    const prov = db
      .prepare(
        'INSERT INTO proveedores (nombre, rif, telefono, email, direccion, notas, activo) VALUES (?,?,?,?,?,?,1)'
      )
      .run('Proveedor Dup', 'J-456', '', '', '', '');

    const insertProducto = db.prepare(
      'INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, proveedor_id, empresa_id, deposito_id, activo) VALUES (?,?,?,?,?,?,?,?,?)'
    );

    const prodInactivo = insertProducto.run('CP-DUP', 'Producto Viejo', 0, 0, 0, prov.lastInsertRowid, empresaId, depositoId, 0);
    const prodActivo = insertProducto.run('CP-DUP', 'Producto Nuevo', 0, 0, 0, prov.lastInsertRowid, empresaId, depositoId, 1);

    db.prepare(
      'INSERT INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad) VALUES (?,?,?,?)'
    ).run(empresaId, prodActivo.lastInsertRowid, depositoId, 0);

    const result = comprasService.crearCompra(
      {
        proveedor_id: prov.lastInsertRowid,
        fecha: '2024-01-02',
        numero: 'OC-002',
        tasa_bcv: 10,
        notas: 'Prueba compra con duplicado inactivo',
        items: [
          {
            codigo: 'CP-DUP',
            cantidad: 2,
            costo_usd: 15,
          },
        ],
      },
      { id: user.lastInsertRowid, empresa_id: empresaId }
    );

    expect(result).toBeDefined();
    expect(result.detalles).toHaveLength(1);
    expect(result.detalles[0].producto_id).toBe(prodActivo.lastInsertRowid);

    const activoDb = db.prepare('SELECT stock, costo_usd FROM productos WHERE id = ?').get(prodActivo.lastInsertRowid);
    const inactivoDb = db.prepare('SELECT stock FROM productos WHERE id = ?').get(prodInactivo.lastInsertRowid);
    const stockDepActivo = db.prepare('SELECT cantidad FROM stock_por_deposito WHERE producto_id = ? AND deposito_id = ?').get(prodActivo.lastInsertRowid, depositoId);

    expect(Number(activoDb.stock || 0)).toBe(2);
    expect(Number(activoDb.costo_usd || 0)).toBeCloseTo(15);
    expect(Number(inactivoDb.stock || 0)).toBe(0);
    expect(Number(stockDepActivo.cantidad || 0)).toBe(2);
  });

  test('compra de producto sin depósito asigna automáticamente el principal', () => {
    const empresaId = 1;

    const depInfo = db
      .prepare(
        'INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo) VALUES (?,?,?,?,1)'
      )
      .run(empresaId, 'Dep Compras Auto', 'DCA', 1);
    const depositoId = depInfo.lastInsertRowid;

    const user = db
      .prepare(
        'INSERT INTO usuarios (username, password, rol, activo, empresa_id) VALUES (?,?,?,?,?)'
      )
      .run(`compras_sindeposito_${Date.now()}`, 'testpass', 'admin', 1, empresaId);

    const prov = db
      .prepare(
        'INSERT INTO proveedores (nombre, rif, telefono, email, direccion, notas, activo) VALUES (?,?,?,?,?,?,1)'
      )
      .run('Proveedor Sin Dep', 'J-789', '', '', '', '');

    const prod = db
      .prepare(
        'INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, proveedor_id, empresa_id, deposito_id) VALUES (?,?,?,?,?,?,?,?)'
      )
      .run('CP-SIN-DEP', 'Producto Compra Sin Dep', 0, 0, 0, prov.lastInsertRowid, empresaId, null);

    const result = comprasService.crearCompra(
      {
        proveedor_id: prov.lastInsertRowid,
        fecha: '2024-01-03',
        numero: 'OC-003',
        tasa_bcv: 10,
        notas: 'Compra a producto sin depósito',
        items: [{ codigo: 'CP-SIN-DEP', cantidad: 5, costo_usd: 10 }],
      },
      { id: user.lastInsertRowid, empresa_id: empresaId }
    );

    expect(result).toBeDefined();
    expect(result.detalles).toHaveLength(1);

    const prodDb = db
      .prepare('SELECT stock, deposito_id FROM productos WHERE id = ?')
      .get(prod.lastInsertRowid);
    expect(Number(prodDb.stock)).toBe(5);
    // El producto queda asignado al depósito principal automáticamente
    expect(Number(prodDb.deposito_id)).toBe(Number(depositoId));

    // La mercancía entró al depósito principal (antes quedaba huérfana en stock total)
    const stockDep = db
      .prepare('SELECT cantidad FROM stock_por_deposito WHERE producto_id = ? AND deposito_id = ?')
      .get(prod.lastInsertRowid, depositoId);
    expect(Number(stockDep.cantidad)).toBe(5);
  });

  test('compra de producto sin depósito crea el principal si la empresa no tiene depósitos', () => {
    const empresaId = 1;

    const user = db
      .prepare(
        'INSERT INTO usuarios (username, password, rol, activo, empresa_id) VALUES (?,?,?,?,?)'
      )
      .run(`compras_nodep_${Date.now()}`, 'testpass', 'admin', 1, empresaId);

    const prov = db
      .prepare(
        'INSERT INTO proveedores (nombre, rif, telefono, email, direccion, notas, activo) VALUES (?,?,?,?,?,?,1)'
      )
      .run('Proveedor Sin Depósitos', 'J-000', '', '', '', '');

    const prod = db
      .prepare(
        'INSERT INTO productos (codigo, descripcion, precio_usd, costo_usd, stock, proveedor_id, empresa_id, deposito_id) VALUES (?,?,?,?,?,?,?,?)'
      )
      .run('CP-NODEP', 'Producto Empresa Sin Depósitos', 0, 0, 0, prov.lastInsertRowid, empresaId, null);

    const result = comprasService.crearCompra(
      {
        proveedor_id: prov.lastInsertRowid,
        fecha: '2024-01-04',
        numero: 'OC-004',
        tasa_bcv: 10,
        notas: '',
        items: [{ codigo: 'CP-NODEP', cantidad: 2, costo_usd: 8 }],
      },
      { id: user.lastInsertRowid, empresa_id: empresaId }
    );

    expect(result).toBeDefined();

    const creado = db
      .prepare('SELECT id, es_principal FROM depositos WHERE empresa_id = ?')
      .get(empresaId);
    expect(creado).toBeDefined();
    expect(Number(creado.es_principal)).toBe(1);

    const prodDb = db
      .prepare('SELECT stock, deposito_id FROM productos WHERE id = ?')
      .get(prod.lastInsertRowid);
    expect(Number(prodDb.stock)).toBe(2);
    expect(Number(prodDb.deposito_id)).toBe(Number(creado.id));

    const stockDep = db
      .prepare('SELECT cantidad FROM stock_por_deposito WHERE producto_id = ? AND deposito_id = ?')
      .get(prod.lastInsertRowid, creado.id);
    expect(Number(stockDep.cantidad)).toBe(2);
  });
});
