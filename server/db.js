const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');

// CRÍTICA TÉCNICA:
// Usar rutas relativas simples ('../database.sqlite') es peligroso porque depende
// de desde dónde ejecutes el comando 'node'.
// SOLUCIÓN: Usar path.join(__dirname) ancla la ruta al archivo actual, sin importar desde dónde se llame.

const isTest = process.env.NODE_ENV === 'test';
// Permitir configurar el nombre/ruta del archivo de base de datos vía variables de entorno.
// Para producción se recomienda establecer DB_PATH o DATABASE_FILE.
const dbFile = process.env.DB_PATH || process.env.DATABASE_FILE || 'database.sqlite';
const dbPath = isTest ? ':memory:' : path.join(__dirname, '..', dbFile);

// Verbose SQL solo si se habilita explícitamente (evita ruido en producción)
const sqlVerboseEnv = process.env.SQL_VERBOSE || process.env.SQL_DEBUG;
const sqlVerbose = sqlVerboseEnv && ['1', 'true', 'yes'].includes(String(sqlVerboseEnv).toLowerCase());

const db = new Database(dbPath, { verbose: sqlVerbose ? console.log : null });

// Inicialización de tablas (Idempotente: solo crea si no existen)
const schema = `
  CREATE TABLE IF NOT EXISTS productos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    codigo TEXT,
    descripcion TEXT,
    precio_usd REAL,
    costo_usd REAL DEFAULT 0,
    stock INTEGER DEFAULT 0,
    categoria TEXT,
    marca TEXT,
    activo INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS ventas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    id_global TEXT,
    fecha TEXT,
    cliente TEXT,
    vendedor TEXT,
    cedula TEXT,
    telefono TEXT,
    tasa_bcv REAL,
    descuento REAL DEFAULT 0,
    metodo_pago TEXT,
    referencia TEXT,
    total_bs REAL,
    iva_pct REAL DEFAULT 0,
    total_bs_iva REAL DEFAULT 0,
    total_usd_iva REAL DEFAULT 0,
    usuario_id INTEGER,
    FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
  );

  CREATE TABLE IF NOT EXISTS devoluciones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT,
    cliente TEXT,
    cliente_doc TEXT,
    telefono TEXT,
    tasa_bcv REAL,
    referencia TEXT,
    motivo TEXT,
    venta_original_id INTEGER,
    total_bs REAL DEFAULT 0,
    total_usd REAL DEFAULT 0,
    usuario_id INTEGER,
    notas TEXT,
    FOREIGN KEY(venta_original_id) REFERENCES ventas(id),
    FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
  );

  CREATE TABLE IF NOT EXISTS venta_detalle (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    venta_id INTEGER,
    producto_id INTEGER,
    cantidad INTEGER,
    precio_usd REAL,
    costo_usd REAL DEFAULT 0,
    subtotal_bs REAL,
    FOREIGN KEY(venta_id) REFERENCES ventas(id),
    FOREIGN KEY(producto_id) REFERENCES productos(id)
  );

  CREATE TABLE IF NOT EXISTS devolucion_detalle (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    devolucion_id INTEGER,
    producto_id INTEGER,
    cantidad INTEGER,
    precio_usd REAL,
    subtotal_bs REAL,
    FOREIGN KEY(devolucion_id) REFERENCES devoluciones(id),
    FOREIGN KEY(producto_id) REFERENCES productos(id)
  );
  
  CREATE TABLE IF NOT EXISTS ajustes_stock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    producto_id INTEGER,
    diferencia INTEGER,
    motivo TEXT,
    fecha TEXT
  );

  CREATE TABLE IF NOT EXISTS config (
    clave TEXT PRIMARY KEY,
    valor TEXT,
    actualizado_en TEXT
  );

  CREATE TABLE IF NOT EXISTS cuentas_cobrar (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cliente_nombre TEXT,
    cliente_doc TEXT,
    venta_id INTEGER,
    empresa_id INTEGER,
    total_usd REAL DEFAULT 0,
    tasa_bcv REAL DEFAULT 1,
    saldo_usd REAL DEFAULT 0,
    fecha_emision TEXT,
    fecha_vencimiento TEXT,
    estado TEXT DEFAULT 'pendiente',
    notas TEXT,
    creado_en TEXT DEFAULT (datetime('now')),
    actualizado_en TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS pagos_cc (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cuenta_id INTEGER NOT NULL,
    idempotency_key TEXT,
    fecha TEXT,
    monto_usd REAL DEFAULT 0,
    moneda TEXT DEFAULT 'USD',
    tasa_bcv REAL DEFAULT 1,
    monto_moneda REAL DEFAULT 0,
    metodo TEXT,
    referencia TEXT,
    notas TEXT,
    usuario TEXT,
    creado_en TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(cuenta_id) REFERENCES cuentas_cobrar(id)
  );

  CREATE TABLE IF NOT EXISTS cuentas_comision (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    empresa_id INTEGER,
    usuario_id INTEGER NOT NULL,
    vendedor_nombre TEXT,
    rol TEXT,
    comision_pct REAL DEFAULT 0,
    total_ventas_bs REAL DEFAULT 0,
    total_ventas_usd REAL DEFAULT 0,
    total_comision_bs REAL DEFAULT 0,
    total_comision_usd REAL DEFAULT 0,
    saldo_usd REAL DEFAULT 0,
    periodo_desde TEXT,
    periodo_hasta TEXT,
    filtro_cliente TEXT,
    filtro_metodo TEXT,
    notas TEXT,
    estado TEXT DEFAULT 'pendiente',
    creado_en TEXT DEFAULT (datetime('now')),
    actualizado_en TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
  );

  CREATE TABLE IF NOT EXISTS pagos_comision (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cuenta_comision_id INTEGER NOT NULL,
    idempotency_key TEXT,
    fecha TEXT,
    monto_usd REAL DEFAULT 0,
    moneda TEXT DEFAULT 'USD',
    tasa_bcv REAL DEFAULT 1,
    monto_moneda REAL DEFAULT 0,
    metodo TEXT,
    referencia TEXT,
    notas TEXT,
    usuario TEXT,
    creado_en TEXT DEFAULT (datetime('now')),
    FOREIGN KEY(cuenta_comision_id) REFERENCES cuentas_comision(id)
  );

  CREATE TABLE IF NOT EXISTS usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    nombre_completo TEXT,
    rol TEXT DEFAULT 'vendedor',
    permisos_modulos TEXT,
    activo INTEGER DEFAULT 1,
    creado_en TEXT DEFAULT (datetime('now')),
    ultimo_login TEXT,
    must_change_password INTEGER DEFAULT 0,
    failed_attempts INTEGER DEFAULT 0,
    locked_until TEXT
  );

  CREATE TABLE IF NOT EXISTS sesiones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id INTEGER NOT NULL,
    token TEXT UNIQUE NOT NULL,
    creado_en TEXT DEFAULT (datetime('now')),
    expira_en TEXT,
    FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
  );

  CREATE TABLE IF NOT EXISTS alertas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tipo TEXT,
    mensaje TEXT,
    data TEXT,
    leido INTEGER DEFAULT 0,
    creado_en TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS presupuestos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha TEXT,
    cliente TEXT,
    cliente_doc TEXT,
    telefono TEXT,
    tasa_bcv REAL,
    descuento REAL DEFAULT 0,
    iva_pct REAL,
    igtf_pct REAL,
    total_bs REAL DEFAULT 0,
    total_usd REAL DEFAULT 0,
    total_bs_iva REAL,
    total_usd_iva REAL,
    valido_hasta TEXT,
    estado TEXT DEFAULT 'activo',
    notas TEXT,
    usuario_id INTEGER,
    FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
  );

  CREATE TABLE IF NOT EXISTS presupuesto_detalle (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    presupuesto_id INTEGER,
    producto_id INTEGER,
    codigo TEXT,
    descripcion TEXT,
    cantidad INTEGER,
    precio_usd REAL,
    subtotal_bs REAL,
    FOREIGN KEY(presupuesto_id) REFERENCES presupuestos(id),
    FOREIGN KEY(producto_id) REFERENCES productos(id)
  );
`;

db.exec(schema);

// Migraciones controladas
db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now')))`);

const columnExists = (table, col) => {
  try {
    const info = db.prepare(`PRAGMA table_info('${table}')`).all();
    return info.some(c => c.name === col);
  } catch {
    return false;
  }
};

const indexExists = (name) => {
  try {
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name=?`).get(name);
    return !!row;
  } catch {
    return false;
  }
};

const migrations = [
  {
    id: '001_productos_categoria_costo',
    up: () => {
      if (!columnExists('productos', 'categoria')) {
        db.prepare("ALTER TABLE productos ADD COLUMN categoria TEXT").run();
      }
      if (!columnExists('productos', 'costo_usd')) {
        db.prepare("ALTER TABLE productos ADD COLUMN costo_usd REAL DEFAULT 0").run();
      }
    }
  },
  {
    id: '002_ventas_campos_extra',
    up: () => {
      const cols = [
        ['descuento', "ALTER TABLE ventas ADD COLUMN descuento REAL DEFAULT 0"],
        ['metodo_pago', "ALTER TABLE ventas ADD COLUMN metodo_pago TEXT"],
        ['referencia', "ALTER TABLE ventas ADD COLUMN referencia TEXT"],
        ['cedula', "ALTER TABLE ventas ADD COLUMN cedula TEXT"],
        ['telefono', "ALTER TABLE ventas ADD COLUMN telefono TEXT"],
        ['vendedor', "ALTER TABLE ventas ADD COLUMN vendedor TEXT"],
        ['usuario_id', "ALTER TABLE ventas ADD COLUMN usuario_id INTEGER"]
      ];
      cols.forEach(([name, sql]) => { if (!columnExists('ventas', name)) db.prepare(sql).run(); });
    }
  },
  {
    id: '012_ventas_igtf',
    up: () => {
      if (!columnExists('ventas', 'igtf_pct')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN igtf_pct REAL DEFAULT 0").run();
      }
    }
  },
  {
    id: '042_ventas_id_global_idempotencia',
    up: () => {
      if (!columnExists('ventas', 'id_global')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN id_global TEXT").run();
      }
      if (!indexExists('idx_ventas_id_global_unique')) {
        db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_ventas_id_global_unique ON ventas (id_global)').run();
      }
    }
  },
  {
    id: '003_venta_detalle_costo',
    up: () => {
      if (!columnExists('venta_detalle', 'costo_usd')) {
        db.prepare("ALTER TABLE venta_detalle ADD COLUMN costo_usd REAL DEFAULT 0").run();
      }
      db.prepare(`
        UPDATE venta_detalle
        SET costo_usd = (
          SELECT p.costo_usd FROM productos p WHERE p.id = venta_detalle.producto_id
        )
        WHERE costo_usd IS NULL
      `).run();
      db.prepare(`UPDATE venta_detalle SET costo_usd = 0 WHERE costo_usd IS NULL`).run();
      db.prepare(`
        UPDATE venta_detalle
        SET costo_usd = (
          SELECT p.costo_usd FROM productos p WHERE p.id = venta_detalle.producto_id AND p.costo_usd IS NOT NULL
        )
        WHERE (costo_usd = 0 OR costo_usd IS NULL)
      `).run();
    }
  },
  {
    id: '004_usuarios_seguridad',
    up: () => {
      if (!columnExists('usuarios', 'must_change_password')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN must_change_password INTEGER DEFAULT 0").run();
      }
      if (!columnExists('usuarios', 'failed_attempts')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN failed_attempts INTEGER DEFAULT 0").run();
      }
      if (!columnExists('usuarios', 'locked_until')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN locked_until TEXT").run();
      }
    }
  },
  {
    id: '005_indices_basicos',
    up: () => {
      if (!indexExists('idx_productos_codigo')) db.prepare('CREATE INDEX IF NOT EXISTS idx_productos_codigo ON productos (codigo)').run();
      if (!indexExists('idx_ventas_fecha')) db.prepare('CREATE INDEX IF NOT EXISTS idx_ventas_fecha ON ventas (fecha)').run();
      if (!indexExists('idx_venta_detalle_venta_id')) db.prepare('CREATE INDEX IF NOT EXISTS idx_venta_detalle_venta_id ON venta_detalle (venta_id)').run();
      if (!indexExists('idx_venta_detalle_producto_id')) db.prepare('CREATE INDEX IF NOT EXISTS idx_venta_detalle_producto_id ON venta_detalle (producto_id)').run();
      if (!indexExists('idx_devolucion_detalle_devolucion_id')) db.prepare('CREATE INDEX IF NOT EXISTS idx_devolucion_detalle_devolucion_id ON devolucion_detalle (devolucion_id)').run();
    }
  },
  {
    id: '006_presupuestos_tablas_indices',
    up: () => {
      db.prepare(`CREATE TABLE IF NOT EXISTS presupuestos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fecha TEXT,
        cliente TEXT,
        cliente_doc TEXT,
        telefono TEXT,
        tasa_bcv REAL,
        descuento REAL DEFAULT 0,
        iva_pct REAL,
        igtf_pct REAL,
        total_bs REAL DEFAULT 0,
        total_usd REAL DEFAULT 0,
        total_bs_iva REAL,
        total_usd_iva REAL,
        valido_hasta TEXT,
        estado TEXT DEFAULT 'activo',
        notas TEXT,
        usuario_id INTEGER,
        FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
      )`).run();
      db.prepare(`CREATE TABLE IF NOT EXISTS presupuesto_detalle (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        presupuesto_id INTEGER,
        producto_id INTEGER,
        codigo TEXT,
        descripcion TEXT,
        cantidad INTEGER,
        precio_usd REAL,
        subtotal_bs REAL,
        FOREIGN KEY(presupuesto_id) REFERENCES presupuestos(id),
        FOREIGN KEY(producto_id) REFERENCES productos(id)
      )`).run();
      if (!indexExists('idx_presupuestos_fecha')) db.prepare('CREATE INDEX IF NOT EXISTS idx_presupuestos_fecha ON presupuestos (fecha)').run();
      if (!indexExists('idx_presupuesto_detalle_presupuesto_id')) db.prepare('CREATE INDEX IF NOT EXISTS idx_presupuesto_detalle_presupuesto_id ON presupuesto_detalle (presupuesto_id)').run();
      if (!indexExists('idx_presupuesto_detalle_producto_id')) db.prepare('CREATE INDEX IF NOT EXISTS idx_presupuesto_detalle_producto_id ON presupuesto_detalle (producto_id)').run();
    }
  },
  {
    id: '016_presupuestos_iva_igtf_totales',
    up: () => {
      if (columnExists('presupuestos', 'iva_pct') === false) {
        db.prepare('ALTER TABLE presupuestos ADD COLUMN iva_pct REAL').run();
      }
      if (columnExists('presupuestos', 'igtf_pct') === false) {
        db.prepare('ALTER TABLE presupuestos ADD COLUMN igtf_pct REAL').run();
      }
      if (columnExists('presupuestos', 'total_bs_iva') === false) {
        db.prepare('ALTER TABLE presupuestos ADD COLUMN total_bs_iva REAL').run();
      }
      if (columnExists('presupuestos', 'total_usd_iva') === false) {
        db.prepare('ALTER TABLE presupuestos ADD COLUMN total_usd_iva REAL').run();
      }
    }
  },
  {
    id: '028_presupuesto_detalle_deposito',
    up: () => {
      // Guardar depósito asociado a cada línea de presupuesto (cuando exista)
      if (!columnExists('presupuesto_detalle', 'deposito_id')) {
        db.prepare('ALTER TABLE presupuesto_detalle ADD COLUMN deposito_id INTEGER').run();
      }
      if (!columnExists('presupuesto_detalle', 'deposito_nombre')) {
        db.prepare('ALTER TABLE presupuesto_detalle ADD COLUMN deposito_nombre TEXT').run();
      }
    }
  },
  {
    id: '029_venta_detalle_deposito',
    up: () => {
      // Guardar depósito asociado a cada línea de venta
      if (!columnExists('venta_detalle', 'deposito_id')) {
        db.prepare('ALTER TABLE venta_detalle ADD COLUMN deposito_id INTEGER').run();
      }
    }
  },
  {
    id: '030_stock_por_deposito_marca',
    up: () => {
      // Stock desglosado por depósito y marca
      const tx = db.transaction(() => {
        db.prepare(`CREATE TABLE IF NOT EXISTS stock_por_deposito_marca (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          empresa_id INTEGER NOT NULL,
          producto_id INTEGER NOT NULL,
          deposito_id INTEGER NOT NULL,
          marca TEXT NOT NULL,
          cantidad REAL NOT NULL,
          creado_en TEXT DEFAULT (datetime('now')),
          actualizado_en TEXT DEFAULT (datetime('now'))
        )`).run();

        if (!indexExists('idx_stock_dep_marca_prod_dep_marca')) {
          db.prepare('CREATE INDEX IF NOT EXISTS idx_stock_dep_marca_prod_dep_marca ON stock_por_deposito_marca (producto_id, deposito_id, marca)').run();
        }

        // Backfill inicial desde stock_por_deposito si la tabla está vacía
        const c = db.prepare('SELECT COUNT(*) AS c FROM stock_por_deposito_marca').get();
        const hasRows = c && Number(c.c || 0) > 0;
        // En entornos donde todavía no existe stock_por_deposito (por orden de migraciones),
        // PRAGMA table_info devuelve lista vacía sin lanzar error.
        const infoStockDep = db.prepare("PRAGMA table_info('stock_por_deposito')").all();
        const hasStockPorDepositoTable = Array.isArray(infoStockDep) && infoStockDep.length > 0;
        if (!hasRows && hasStockPorDepositoTable) {
          const rows = db.prepare(`
            SELECT sd.empresa_id, sd.producto_id, sd.deposito_id, sd.cantidad,
                   COALESCE(p.marca, '') AS marca
            FROM stock_por_deposito sd
            JOIN productos p ON p.id = sd.producto_id
          `).all();
          const insert = db.prepare(`
            INSERT INTO stock_por_deposito_marca (empresa_id, producto_id, deposito_id, marca, cantidad)
            VALUES (?, ?, ?, ?, ?)
          `);
          for (const row of rows) {
            const marcaNorm = (row.marca || '').toString().trim().toUpperCase();
            insert.run(row.empresa_id, row.producto_id, row.deposito_id, marcaNorm, Number(row.cantidad || 0) || 0);
          }
        }
      });
      tx();
    }
  },
  {
    id: '031_venta_detalle_marca',
    up: () => {
      // Guardar la marca usada en cada línea de venta
      if (!columnExists('venta_detalle', 'marca')) {
        db.prepare('ALTER TABLE venta_detalle ADD COLUMN marca TEXT').run();
      }
    }
  },
  {
    id: '007_proveedores_compras',
    up: () => {
      // Tabla de proveedores
      db.prepare(`CREATE TABLE IF NOT EXISTS proveedores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nombre TEXT NOT NULL,
        rif TEXT,
        telefono TEXT,
        email TEXT,
        direccion TEXT,
        notas TEXT,
        activo INTEGER DEFAULT 1,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now'))
      )`).run();

      // Vinculación opcional proveedor-producto
      if (!columnExists('productos', 'proveedor_id')) {
        db.prepare('ALTER TABLE productos ADD COLUMN proveedor_id INTEGER').run();
      }

      // Tablas de compras (ordenes de compra / ingresos de inventario)
      db.prepare(`CREATE TABLE IF NOT EXISTS compras (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        proveedor_id INTEGER,
        fecha TEXT,
        numero TEXT,
        tasa_bcv REAL DEFAULT 1,
        total_bs REAL DEFAULT 0,
        total_usd REAL DEFAULT 0,
        estado TEXT DEFAULT 'recibida',
        notas TEXT,
        usuario_id INTEGER,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now')),
        FOREIGN KEY(proveedor_id) REFERENCES proveedores(id),
        FOREIGN KEY(usuario_id) REFERENCES usuarios(id)
      )`).run();

      db.prepare(`CREATE TABLE IF NOT EXISTS compra_detalle (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        compra_id INTEGER NOT NULL,
        producto_id INTEGER NOT NULL,
        codigo TEXT,
        descripcion TEXT,
        marca TEXT,
        cantidad INTEGER NOT NULL,
        costo_usd REAL DEFAULT 0,
        subtotal_bs REAL DEFAULT 0,
        lote TEXT,
        observaciones TEXT,
        FOREIGN KEY(compra_id) REFERENCES compras(id),
        FOREIGN KEY(producto_id) REFERENCES productos(id)
      )`).run();

      // Índices básicos
      if (!indexExists('idx_proveedores_nombre')) db.prepare('CREATE INDEX IF NOT EXISTS idx_proveedores_nombre ON proveedores (nombre)').run();
      if (!indexExists('idx_compras_fecha')) db.prepare('CREATE INDEX IF NOT EXISTS idx_compras_fecha ON compras (fecha)').run();
      if (!indexExists('idx_compras_proveedor')) db.prepare('CREATE INDEX IF NOT EXISTS idx_compras_proveedor ON compras (proveedor_id)').run();
      if (!indexExists('idx_compra_detalle_compra')) db.prepare('CREATE INDEX IF NOT EXISTS idx_compra_detalle_compra ON compra_detalle (compra_id)').run();
      if (!indexExists('idx_compra_detalle_producto')) db.prepare('CREATE INDEX IF NOT EXISTS idx_compra_detalle_producto ON compra_detalle (producto_id)').run();
    }
  },
  {
    id: '008_productos_marca',
    up: () => {
      if (!columnExists('productos', 'marca')) {
        db.prepare("ALTER TABLE productos ADD COLUMN marca TEXT").run();
      }
    }
  },
  {
    id: '009_compra_detalle_marca',
    up: () => {
      if (!columnExists('compra_detalle', 'marca')) {
        db.prepare('ALTER TABLE compra_detalle ADD COLUMN marca TEXT').run();
      }
    }
  },
  {
    id: '010_ventas_iva',
    up: () => {
      if (!columnExists('ventas', 'iva_pct')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN iva_pct REAL DEFAULT 0").run();
      }
      if (!columnExists('ventas', 'total_bs_iva')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN total_bs_iva REAL DEFAULT 0").run();
      }
      if (!columnExists('ventas', 'total_usd_iva')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN total_usd_iva REAL DEFAULT 0").run();
      }

      db.prepare(`
        UPDATE ventas
        SET total_bs_iva = CASE WHEN total_bs_iva IS NULL OR total_bs_iva = 0 THEN COALESCE(total_bs,0) ELSE total_bs_iva END,
            total_usd_iva = CASE
              WHEN total_usd_iva IS NULL OR total_usd_iva = 0 THEN
                CASE WHEN COALESCE(tasa_bcv,0) != 0 THEN COALESCE(total_bs,0) / tasa_bcv ELSE COALESCE(total_bs,0) END
              ELSE total_usd_iva
            END
      `).run();
    }
  },
  {
    id: '011_empresas_y_usuario_empresa_id',
    up: () => {
      // Tabla de empresas (multiempresa básica)
      db.prepare(`CREATE TABLE IF NOT EXISTS empresas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nombre TEXT NOT NULL,
        codigo TEXT UNIQUE NOT NULL,
        estado TEXT DEFAULT 'activa',
        fecha_alta TEXT DEFAULT (datetime('now')),
        fecha_corte INTEGER DEFAULT 1,
        dias_gracia INTEGER DEFAULT 7,
        nota_interna TEXT,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now'))
      )`).run();

      // Empresa por defecto para instalaciones existentes / local
      const existeEmpresa = db.prepare('SELECT id FROM empresas WHERE id = 1').get();
      if (!existeEmpresa) {
        db.prepare(`
          INSERT INTO empresas (id, nombre, codigo, estado)
          VALUES (1, 'Empresa Local', 'LOCAL', 'activa')
        `).run();
      }

      // Asociar usuarios a empresas
      if (!columnExists('usuarios', 'empresa_id')) {
        db.prepare('ALTER TABLE usuarios ADD COLUMN empresa_id INTEGER DEFAULT 1').run();
      }

      // Normalizar empresa_id en usuarios existentes (solo usuarios normales, no superadmin futuros)
      db.prepare("UPDATE usuarios SET empresa_id = 1 WHERE empresa_id IS NULL AND (rol IS NULL OR rol != 'superadmin')").run();

      // Índice básico por empresa en usuarios
      if (!indexExists('idx_usuarios_empresa')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_usuarios_empresa ON usuarios (empresa_id)').run();
      }
    }
  },
  {
    id: '012_empresas_licencias_basicas',
    up: () => {
      // Campos adicionales para gestionar licencias/planes por empresa
      if (!columnExists('empresas', 'plan')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN plan TEXT").run();
      }
      if (!columnExists('empresas', 'monto_mensual')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN monto_mensual REAL DEFAULT 0").run();
      }
      if (!columnExists('empresas', 'ultimo_pago_en')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN ultimo_pago_en TEXT").run();
      }
      if (!columnExists('empresas', 'proximo_cobro')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN proximo_cobro TEXT").run();
      }
    }
  },
  {
    id: '013_sync_tablas_basicas',
    up: () => {
      // Cola de operaciones a sincronizar (principalmente usada en modo local)
      db.prepare(`CREATE TABLE IF NOT EXISTS sync_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id INTEGER,
        tipo TEXT NOT NULL,
        entidad TEXT NOT NULL,
        entidad_id_local INTEGER,
        evento_uid TEXT NOT NULL,
        payload TEXT NOT NULL,
        estado TEXT DEFAULT 'pendiente',
        intentos INTEGER DEFAULT 0,
        ultimo_error TEXT,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now')),
        enviado_en TEXT,
        confirmado_en TEXT
      )`).run();

      if (!indexExists('idx_sync_outbox_estado')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_outbox_estado ON sync_outbox (estado)').run();
      }
      if (!indexExists('idx_sync_outbox_evento_uid')) {
        db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_outbox_evento_uid ON sync_outbox (evento_uid)').run();
      }

      // Registro de eventos ya aplicados en el lado nube para evitar duplicados (idempotencia)
      db.prepare(`CREATE TABLE IF NOT EXISTS sync_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id INTEGER,
        origen TEXT,
        evento_uid TEXT NOT NULL,
        tipo TEXT NOT NULL,
        entidad TEXT NOT NULL,
        aplicado_en TEXT DEFAULT (datetime('now')),
        payload_original TEXT
      )`).run();

      if (!indexExists('idx_sync_inbox_evento_uid')) {
        db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_inbox_evento_uid ON sync_inbox (evento_uid)').run();
      }
    }
  },
  {
    id: '014_empresas_metricas_diarias',
    up: () => {
      db.prepare(`CREATE TABLE IF NOT EXISTS empresa_metricas_diarias (
        empresa_id INTEGER NOT NULL,
        fecha TEXT NOT NULL,
        ventas_count INTEGER DEFAULT 0,
        total_bs REAL DEFAULT 0,
        total_usd REAL DEFAULT 0,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (empresa_id, fecha)
      )`).run();

      if (!indexExists('idx_emp_metricas_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_emp_metricas_fecha ON empresa_metricas_diarias (fecha)').run();
      }
    }
  },
  {
    id: '015_productos_multiempresa',
    up: () => {
      // Asociar productos a empresas para separar inventario
      if (!columnExists('productos', 'empresa_id')) {
        db.prepare('ALTER TABLE productos ADD COLUMN empresa_id INTEGER').run();
      }

      // Normalizar: productos existentes → empresa LOCAL (id=1) si está vacío
      db.prepare('UPDATE productos SET empresa_id = 1 WHERE empresa_id IS NULL').run();

      // Índice UNIQUE por empresa + código para búsquedas rápidas y unicidad por empresa
      if (!indexExists('idx_productos_empresa_codigo')) {
        db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_productos_empresa_codigo ON productos (empresa_id, codigo)').run();
      }
    }
  },
  {
    id: '016_productos_activo_flag',
    up: () => {
      if (!columnExists('productos', 'activo')) {
        db.prepare('ALTER TABLE productos ADD COLUMN activo INTEGER DEFAULT 1').run();
      }
      db.prepare('UPDATE productos SET activo = 1 WHERE activo IS NULL').run();
    }
  },
  {
    id: '017_empresas_contacto',
    up: () => {
      // Datos básicos de contacto por empresa
      if (!columnExists('empresas', 'rif')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN rif TEXT").run();
      }
      if (!columnExists('empresas', 'telefono')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN telefono TEXT").run();
      }
      if (!columnExists('empresas', 'direccion')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN direccion TEXT").run();
      }
    }
  },
  {
    id: '017_proveedores_compras_multiempresa',
    up: () => {
      // Asociar proveedores a empresas
      if (!columnExists('proveedores', 'empresa_id')) {
        db.prepare('ALTER TABLE proveedores ADD COLUMN empresa_id INTEGER').run();
        // Proveedores existentes pertenecen a la empresa LOCAL (id=1)
        db.prepare('UPDATE proveedores SET empresa_id = 1 WHERE empresa_id IS NULL').run();
      }
      if (!indexExists('idx_proveedores_empresa')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_proveedores_empresa ON proveedores (empresa_id)').run();
      }

      // Asociar compras a empresas
      if (!columnExists('compras', 'empresa_id')) {
        db.prepare('ALTER TABLE compras ADD COLUMN empresa_id INTEGER').run();
      }

      // Rellenar empresa_id en compras a partir del usuario
      db.prepare(`
        UPDATE compras
        SET empresa_id = (
          SELECT u.empresa_id
          FROM usuarios u
          WHERE u.id = compras.usuario_id
        )
        WHERE empresa_id IS NULL
      `).run();

      // Cualquier compra huérfana va a LOCAL
      db.prepare('UPDATE compras SET empresa_id = 1 WHERE empresa_id IS NULL').run();

      if (!indexExists('idx_compras_empresa')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_compras_empresa ON compras (empresa_id)').run();
      }
    }
  },
  {
    id: '018_presupuestos_multiempresa',
    up: () => {
      // Asociar presupuestos a empresas
      if (!columnExists('presupuestos', 'empresa_id')) {
        db.prepare('ALTER TABLE presupuestos ADD COLUMN empresa_id INTEGER').run();
      }

      db.prepare(`
        UPDATE presupuestos
        SET empresa_id = (
          SELECT u.empresa_id
          FROM usuarios u
          WHERE u.id = presupuestos.usuario_id
        )
        WHERE empresa_id IS NULL
      `).run();

      // Presupuestos antiguos sin usuario asociado van a LOCAL
      db.prepare('UPDATE presupuestos SET empresa_id = 1 WHERE empresa_id IS NULL').run();

      if (!indexExists('idx_presupuestos_empresa')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_presupuestos_empresa ON presupuestos (empresa_id)').run();
      }
    }
  },
  {
    id: '028_presupuestos_nivel_precio',
    up: () => {
      // Guardar el nivel de precio usado al emitir el presupuesto ("base", "1", "2", etc.)
      if (!columnExists('presupuestos', 'nivel_precio')) {
        db.prepare("ALTER TABLE presupuestos ADD COLUMN nivel_precio TEXT").run();
      }
    }
  },
  {
    id: '029_pagos_licencia_empresa',
    up: () => {
      // Historial de pagos de licencia/plan por empresa
      db.prepare(`CREATE TABLE IF NOT EXISTS pagos_licencia (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id INTEGER NOT NULL,
        fecha TEXT NOT NULL,
        monto_usd REAL DEFAULT 0,
        moneda TEXT DEFAULT 'USD',
        referencia TEXT,
        descripcion TEXT,
        origen TEXT,
        creado_en TEXT DEFAULT (datetime('now'))
      )`).run();

      if (!indexExists('idx_pagos_licencia_empresa_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_pagos_licencia_empresa_fecha ON pagos_licencia (empresa_id, fecha DESC, id DESC)').run();
      }
    }
  },
  {
    id: '030_pagos_licencia_detalle_estado',
    up: () => {
      // Campos adicionales para gestionar solicitudes de pago desde el portal de empresa
      if (!columnExists('pagos_licencia', 'estado')) {
        db.prepare("ALTER TABLE pagos_licencia ADD COLUMN estado TEXT DEFAULT 'aplicado'").run();
      }
      if (!columnExists('pagos_licencia', 'usuario_id')) {
        db.prepare('ALTER TABLE pagos_licencia ADD COLUMN usuario_id INTEGER').run();
      }
      if (!columnExists('pagos_licencia', 'tipo')) {
        db.prepare('ALTER TABLE pagos_licencia ADD COLUMN tipo TEXT').run();
      }
      if (!columnExists('pagos_licencia', 'comprobante_url')) {
        db.prepare('ALTER TABLE pagos_licencia ADD COLUMN comprobante_url TEXT').run();
      }
      if (!columnExists('pagos_licencia', 'notas')) {
        db.prepare('ALTER TABLE pagos_licencia ADD COLUMN notas TEXT').run();
      }
    }
  },
  {
    id: '019_indices_rendimiento_base',
    up: () => {
      // Índice compuesto para acelerar búsquedas de usuarios por empresa y username
      if (!indexExists('idx_usuarios_empresa_username')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_usuarios_empresa_username ON usuarios (empresa_id, username)').run();
      }

      // Índice para acelerar consultas de ventas por usuario y fecha
      if (!indexExists('idx_ventas_usuario_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_ventas_usuario_fecha ON ventas (usuario_id, fecha)').run();
      }
    }
  },
  {
    id: '020_auditoria_y_2fa_basico',
    up: () => {
      // Tabla de auditoría para acciones críticas
      db.prepare(`CREATE TABLE IF NOT EXISTS auditoria (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fecha TEXT NOT NULL DEFAULT (datetime('now')),
        usuario_id INTEGER,
        empresa_id INTEGER,
        accion TEXT NOT NULL,
        entidad TEXT,
        entidad_id INTEGER,
        detalle TEXT,
        ip TEXT,
        user_agent TEXT
      )`).run();

      if (!indexExists('idx_auditoria_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_auditoria_fecha ON auditoria (fecha)').run();
      }
      if (!indexExists('idx_auditoria_usuario')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_auditoria_usuario ON auditoria (usuario_id)').run();
      }
      if (!indexExists('idx_auditoria_entidad')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_auditoria_entidad ON auditoria (entidad, entidad_id)').run();
      }

      // Campos básicos para 2FA opcional en usuarios (solo backend por ahora)
      if (!columnExists('usuarios', 'twofa_enabled')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN twofa_enabled INTEGER DEFAULT 0").run();
      }
      if (!columnExists('usuarios', 'twofa_secret')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN twofa_secret TEXT").run();
      }
    }
  },
  {
    id: '021_depositos_inventario_basico',
    up: () => {
      // Tabla de depósitos por empresa
      db.prepare(`CREATE TABLE IF NOT EXISTS depositos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id INTEGER NOT NULL,
        nombre TEXT NOT NULL,
        codigo TEXT,
        es_principal INTEGER DEFAULT 0,
        activo INTEGER DEFAULT 1,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now'))
      )`).run();

      if (!indexExists('idx_depositos_empresa')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_depositos_empresa ON depositos (empresa_id)').run();
      }

      // Columna depósito principal por producto (cada producto pertenece a un depósito)
      if (!columnExists('productos', 'deposito_id')) {
        db.prepare('ALTER TABLE productos ADD COLUMN deposito_id INTEGER').run();
      }

      // Crear un depósito "Principal" para la empresa LOCAL (id=1) si no existe ninguno
      const existePrincipal = db.prepare('SELECT id FROM depositos WHERE empresa_id = 1 AND es_principal = 1 LIMIT 1').get();
      let principalId = existePrincipal && existePrincipal.id;
      if (!principalId) {
        const info = db.prepare(`
          INSERT INTO depositos (empresa_id, nombre, codigo, es_principal, activo)
          VALUES (1, 'Depósito Principal', 'PRINCIPAL', 1, 1)
        `).run();
        principalId = info.lastInsertRowid;
      }

      // Asegurar que productos existentes apunten al depósito principal por defecto
      if (principalId) {
        db.prepare('UPDATE productos SET deposito_id = ? WHERE deposito_id IS NULL').run(principalId);
      }
    }
  },
  {
    id: '022_movimientos_depositos_basico',
    up: () => {
      const tx = db.transaction(() => {
        // Tabla de movimientos entre depósitos (registra cambios de depósito por producto)
        db.prepare(`CREATE TABLE IF NOT EXISTS movimientos_deposito (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          empresa_id INTEGER NOT NULL,
          producto_id INTEGER NOT NULL,
          deposito_origen_id INTEGER,
          deposito_destino_id INTEGER NOT NULL,
          cantidad REAL NOT NULL,
          motivo TEXT,
          creado_en TEXT DEFAULT (datetime('now'))
        )`).run();

        // Tabla de stock por depósito (estado actual del stock distribuido)
        db.prepare(`CREATE TABLE IF NOT EXISTS stock_por_deposito (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          empresa_id INTEGER NOT NULL,
          producto_id INTEGER NOT NULL,
          deposito_id INTEGER NOT NULL,
          cantidad REAL NOT NULL DEFAULT 0,
          actualizado_en TEXT DEFAULT (datetime('now'))
        )`).run();

        if (!indexExists('idx_stock_por_deposito_producto_deposito')) {
          db.prepare(
            'CREATE INDEX IF NOT EXISTS idx_stock_por_deposito_producto_deposito ON stock_por_deposito (producto_id, deposito_id)'
          ).run();
        }

        // Inicializar stock_por_deposito a partir de productos existentes (solo si está vacío)
        const existing = db.prepare('SELECT COUNT(*) as c FROM stock_por_deposito').get();
        if (existing.c === 0) {
          db.prepare(`
            INSERT OR IGNORE INTO stock_por_deposito (empresa_id, producto_id, deposito_id, cantidad)
            SELECT
              COALESCE(p.empresa_id, 1) AS empresa_id,
              p.id AS producto_id,
              p.deposito_id AS deposito_id,
              COALESCE(p.stock, 0) AS cantidad
            FROM productos p
            WHERE p.deposito_id IS NOT NULL
          `).run();
        }
      });

      tx();
    }
  }
  ,
  {
    id: '024_usuarios_comision_pct',
    up: () => {
      if (!columnExists('usuarios', 'comision_pct')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN comision_pct REAL DEFAULT 0").run();
      }
    }
  },
  {
    id: '025_ventas_comision',
    up: () => {
      if (!columnExists('ventas', 'comision_pct')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN comision_pct REAL DEFAULT 0").run();
      }
      if (!columnExists('ventas', 'comision_bs')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN comision_bs REAL DEFAULT 0").run();
      }
      if (!columnExists('ventas', 'comision_usd')) {
        db.prepare("ALTER TABLE ventas ADD COLUMN comision_usd REAL DEFAULT 0").run();
      }
    }
  },
  {
    id: '026_fix_movimientos_y_stock_columns',
    up: () => {
      const tx = db.transaction(() => {
        // Asegurar columna motivo en movimientos_deposito
        if (!columnExists('movimientos_deposito', 'motivo')) {
          db.prepare('ALTER TABLE movimientos_deposito ADD COLUMN motivo TEXT').run();
        }

        // Asegurar columna actualizado_en en stock_por_deposito
        if (!columnExists('stock_por_deposito', 'actualizado_en')) {
          db.prepare("ALTER TABLE stock_por_deposito ADD COLUMN actualizado_en TEXT DEFAULT (datetime('now'))").run();
        }
      });

      tx();
    }
  }
  ,
  {
    id: '027_cobranzas_empresa_id',
    up: () => {
      const tx = db.transaction(() => {
        // Asegurar columna empresa_id en cuentas_cobrar
        if (!columnExists('cuentas_cobrar', 'empresa_id')) {
          db.prepare('ALTER TABLE cuentas_cobrar ADD COLUMN empresa_id INTEGER').run();
        }

        // Asegurar columna empresa_id en pagos_cc
        if (!columnExists('pagos_cc', 'empresa_id')) {
          db.prepare('ALTER TABLE pagos_cc ADD COLUMN empresa_id INTEGER').run();
        }

        // Backfill: derivar empresa_id a partir de la venta asociada cuando exista
        const cuentas = db.prepare('SELECT id, venta_id FROM cuentas_cobrar WHERE empresa_id IS NULL').all();
        const getVentaEmpresa = db.prepare(`
          SELECT u.empresa_id
          FROM ventas v
          JOIN usuarios u ON u.id = v.usuario_id
          WHERE v.id = ?
        `);
        const updateCuenta = db.prepare('UPDATE cuentas_cobrar SET empresa_id = ? WHERE id = ?');
        const updatePagos = db.prepare('UPDATE pagos_cc SET empresa_id = ? WHERE cuenta_id = ?');

        cuentas.forEach((c) => {
          if (!c.venta_id) return; // dejamos NULL para cuentas antiguas sin venta
          const row = getVentaEmpresa.get(c.venta_id);
          if (!row || row.empresa_id == null) return;
          updateCuenta.run(row.empresa_id, c.id);
          updatePagos.run(row.empresa_id, c.id);
        });
      });

      tx();
    }
  },
  {
    id: '032_productos_unique_activos',
    up: () => {
      // Reemplazar el índice único antiguo por empresa+codigo para que solo
      // aplique a productos activos. Esto permite reutilizar códigos en
      // productos desactivados (activo = 0) sin romper la unicidad lógica.
      try {
        if (indexExists('idx_productos_empresa_codigo')) {
          db.prepare('DROP INDEX IF EXISTS idx_productos_empresa_codigo').run();
        }
      } catch (e) {
        // ignore
      }

      if (!indexExists('idx_productos_empresa_codigo_activos')) {
        db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_productos_empresa_codigo_activos ON productos (empresa_id, codigo) WHERE activo = 1").run();
      }

      // Normalizar códigos temporales que se generaron para productos
      // inactivos con sufijo '-INACT-<algo>'. Si existe otro producto de la
      // misma empresa con el código base, devolvemos al producto inactivo su
      // código original sin el sufijo, aprovechando que el índice ahora solo
      // aplica a activos.
      try {
        const candidatos = db.prepare(`
          SELECT id, empresa_id, codigo
          FROM productos
          WHERE activo = 0 AND codigo LIKE '%-INACT-%'
        `).all();

        const getByEmpresaCodigo = db.prepare('SELECT id FROM productos WHERE empresa_id = ? AND codigo = ? LIMIT 1');
        const updateCodigo = db.prepare('UPDATE productos SET codigo = ? WHERE id = ?');

        for (const row of candidatos) {
          const partes = String(row.codigo || '').split('-INACT-');
          if (partes.length < 2) continue;
          const baseCodigo = partes[0];
          if (!baseCodigo) continue;
          const otro = getByEmpresaCodigo.get(row.empresa_id, baseCodigo);
          if (otro && otro.id && otro.id !== row.id) {
            updateCodigo.run(baseCodigo, row.id);
          }
        }
      } catch (e) {
        // Si algo falla, no es crítico para el funcionamiento.
      }
    }
  },
  {
    id: '033_indices_reportes_cobranzas_y_devoluciones',
    up: () => {
      // Índice por fecha de devolución para acelerar reportes que agrupan por día/mes
      if (!indexExists('idx_devoluciones_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_devoluciones_fecha ON devoluciones (fecha)').run();
      }

      // Índices para cuentas por cobrar: consultas frecuentes por empresa, estado y vencimiento/emisión
      if (!indexExists('idx_cc_empresa_estado_venc')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_cc_empresa_estado_venc ON cuentas_cobrar (empresa_id, estado, fecha_vencimiento)').run();
      }

      if (!indexExists('idx_cc_empresa_fecha_emision')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_cc_empresa_fecha_emision ON cuentas_cobrar (empresa_id, fecha_emision)').run();
      }

      // Índice para pagos de cuentas por cobrar: filtros por empresa y fecha en reportes de cobranzas
      if (!indexExists('idx_pagos_cc_empresa_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_pagos_cc_empresa_fecha ON pagos_cc (empresa_id, fecha)').run();
      }
    }
  },
  {
    id: '043_pagos_cc_idempotencia',
    up: () => {
      if (!columnExists('pagos_cc', 'idempotency_key')) {
        db.prepare('ALTER TABLE pagos_cc ADD COLUMN idempotency_key TEXT').run();
      }

      if (!indexExists('idx_pagos_cc_cuenta_idempotency_unique')) {
        db.prepare(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_cc_cuenta_idempotency_unique
          ON pagos_cc (cuenta_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL
        `).run();
      }
    }
  },
  {
    id: '044_usuarios_preferencias_tour',
    up: () => {
      if (!columnExists('usuarios', 'tour_preferences')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN tour_preferences TEXT DEFAULT '{}'").run();
      }
    }
  },
  {
    id: '045_alertas_multiempresa',
    up: () => {
      if (!columnExists('alertas', 'empresa_id')) {
        db.prepare('ALTER TABLE alertas ADD COLUMN empresa_id INTEGER').run();
      }
      if (!indexExists('idx_alertas_empresa_fecha')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_alertas_empresa_fecha ON alertas (empresa_id, creado_en)').run();
      }
    }
  },
  {
    id: '046_sync_revision_estado',
    up: () => {
      if (!columnExists('sync_inbox', 'revision_estado')) {
        db.prepare("ALTER TABLE sync_inbox ADD COLUMN revision_estado TEXT NOT NULL DEFAULT 'pendiente'").run();
      }
      if (!columnExists('sync_inbox', 'revisado_en')) {
        db.prepare('ALTER TABLE sync_inbox ADD COLUMN revisado_en TEXT').run();
      }
      if (!columnExists('sync_inbox', 'revisado_por')) {
        db.prepare('ALTER TABLE sync_inbox ADD COLUMN revisado_por INTEGER').run();
      }
      if (!indexExists('idx_sync_inbox_revision_empresa')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_inbox_revision_empresa ON sync_inbox (empresa_id, revision_estado)').run();
      }
    }
  },
  {
    id: '047_sync_aplicaciones_idempotencia',
    up: () => {
      db.prepare(`CREATE TABLE IF NOT EXISTS sync_aplicaciones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id INTEGER NOT NULL,
        evento_uid TEXT NOT NULL,
        tipo TEXT NOT NULL,
        entidad TEXT NOT NULL,
        estado TEXT NOT NULL DEFAULT 'pendiente',
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now')),
        aplicado_en TEXT,
        aplicado_por INTEGER,
        detalle TEXT
      )`).run();
      if (!indexExists('idx_sync_aplicaciones_evento_uid')) {
        db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_aplicaciones_evento_uid ON sync_aplicaciones (evento_uid)').run();
      }
      if (!indexExists('idx_sync_aplicaciones_empresa_estado')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_aplicaciones_empresa_estado ON sync_aplicaciones (empresa_id, estado)').run();
      }
    }
  },
  {
    id: '031_usuarios_email_y_reset',
    up: () => {
      // Email y campos básicos de recuperación de contraseña
      if (!columnExists('usuarios', 'email')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN email TEXT").run();
      }
      if (!columnExists('usuarios', 'password_reset_token')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN password_reset_token TEXT").run();
      }
      if (!columnExists('usuarios', 'password_reset_expires')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN password_reset_expires TEXT").run();
      }

      // Email de contacto de la empresa
      if (!columnExists('empresas', 'email')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN email TEXT").run();
      }
    }
  },
  {
    id: '032_usuarios_permisos_modulos',
    up: () => {
      if (!columnExists('usuarios', 'permisos_modulos')) {
        db.prepare("ALTER TABLE usuarios ADD COLUMN permisos_modulos TEXT").run();
      }
    }
  },
  {
    id: '033_whatsapp_empresa_config',
    up: () => {
      if (!columnExists('empresas', 'whatsapp_ia_activa')) {
        db.prepare('ALTER TABLE empresas ADD COLUMN whatsapp_ia_activa INTEGER DEFAULT 1').run();
      }
      if (!columnExists('empresas', 'whatsapp_ia_auto_presupuesto')) {
        db.prepare('ALTER TABLE empresas ADD COLUMN whatsapp_ia_auto_presupuesto INTEGER DEFAULT 1').run();
      }
      if (!columnExists('empresas', 'whatsapp_numero_bot')) {
        db.prepare('ALTER TABLE empresas ADD COLUMN whatsapp_numero_bot TEXT').run();
      }
      if (!columnExists('empresas', 'whatsapp_numero_admin')) {
        db.prepare('ALTER TABLE empresas ADD COLUMN whatsapp_numero_admin TEXT').run();
      }
      if (!columnExists('empresas', 'whatsapp_session')) {
        db.prepare("ALTER TABLE empresas ADD COLUMN whatsapp_session TEXT DEFAULT 'default'").run();
      }
      if (!indexExists('idx_empresas_whatsapp_bot')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_empresas_whatsapp_bot ON empresas (whatsapp_numero_bot)').run();
      }
      if (!indexExists('idx_empresas_whatsapp_session')) {
        db.prepare('CREATE INDEX IF NOT EXISTS idx_empresas_whatsapp_session ON empresas (whatsapp_session)').run();
      }
    }
  },
  {
    id: '048_presupuestos_metodo_pago',
    up: () => {
      if (!columnExists('presupuestos', 'metodo_pago')) {
        db.prepare('ALTER TABLE presupuestos ADD COLUMN metodo_pago TEXT').run();
      }
    }
  },
  {
    id: '049_mercadolibre_alertas',
    up: () => {
      db.prepare(`CREATE TABLE IF NOT EXISTS mercadolibre_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id INTEGER NOT NULL UNIQUE,
        seller_id TEXT NOT NULL UNIQUE,
        access_token_enc TEXT NOT NULL,
        refresh_token_enc TEXT NOT NULL,
        token_expires_at TEXT NOT NULL,
        creado_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now')),
        FOREIGN KEY(empresa_id) REFERENCES empresas(id)
      )`).run();

      db.prepare(`CREATE TABLE IF NOT EXISTS mercadolibre_webhook_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedupe_key TEXT NOT NULL UNIQUE,
        empresa_id INTEGER NOT NULL,
        seller_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        resource TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        estado TEXT NOT NULL DEFAULT 'pendiente',
        intentos INTEGER NOT NULL DEFAULT 0,
        proximo_intento_en TEXT DEFAULT (datetime('now')),
        ultimo_error TEXT,
        recibido_en TEXT DEFAULT (datetime('now')),
        actualizado_en TEXT DEFAULT (datetime('now')),
        procesado_en TEXT,
        FOREIGN KEY(empresa_id) REFERENCES empresas(id)
      )`).run();

      db.prepare(`CREATE TABLE IF NOT EXISTS mercadolibre_oauth_states (
        state TEXT PRIMARY KEY,
        empresa_id INTEGER NOT NULL,
        expira_en TEXT NOT NULL,
        usado_en TEXT,
        creado_en TEXT DEFAULT (datetime('now')),
        FOREIGN KEY(empresa_id) REFERENCES empresas(id)
      )`).run();

      db.prepare(`CREATE INDEX IF NOT EXISTS idx_ml_events_queue
        ON mercadolibre_webhook_events (estado, proximo_intento_en, id)`).run();
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_ml_oauth_expiry
        ON mercadolibre_oauth_states (expira_en, usado_en)`).run();
    }
  }
];

const applyMigrations = () => {
  const has = db.prepare('SELECT id FROM schema_migrations WHERE id = ?');
  const insert = db.prepare('INSERT INTO schema_migrations (id) VALUES (?)');
  migrations.forEach(m => {
    if (has.get(m.id)) return;
    const tx = db.transaction(() => {
      m.up();
      insert.run(m.id);
    });
    try {
      tx();
      console.log(`✅ Migración aplicada: ${m.id}`);
    } catch (err) {
      console.warn(`❌ Error migración ${m.id}:`, err.message);
    }
  });
};

applyMigrations();

// Crear usuario admin por defecto para la empresa local (id=1) si no existe
try {
  const adminUser = process.env.ADMIN_USERNAME;
  const adminPass = process.env.ADMIN_PASSWORD;
  if (adminUser && adminPass) {
    const adminEmpresa1 = db.prepare("SELECT id FROM usuarios WHERE empresa_id = 1 AND rol = 'admin' LIMIT 1").get();
    if (!adminEmpresa1) {
      const hash = bcrypt.hashSync(adminPass, 10);
      db.prepare(`
        INSERT INTO usuarios (username, password, nombre_completo, rol, must_change_password, empresa_id)
        VALUES (?, ?, ?, 'admin', 1, 1)
      `).run(adminUser, hash, 'Administrador');
      console.log('✅ Usuario admin inicial creado para empresa local (debe cambiar contraseña)');
    }
  } else {
    console.warn('⚠️ No se creó usuario admin: configure ADMIN_USERNAME y ADMIN_PASSWORD');
  }

  // Crear usuario superadmin global por defecto si no existe ninguno
  const superAdmins = db.prepare("SELECT count(*) as c FROM usuarios WHERE rol = 'superadmin'").get();
  if (superAdmins.c === 0) {
    const superUser = process.env.SUPERADMIN_USERNAME;
    const superPass = process.env.SUPERADMIN_PASSWORD;
    if (superUser && superPass) {
      const hash = bcrypt.hashSync(superPass, 10);
      // empresa_id NULL para marcarlo como global (no ligado a una empresa concreta)
      db.prepare(`
        INSERT INTO usuarios (username, password, nombre_completo, rol, must_change_password, empresa_id)
        VALUES (?, ?, ?, 'superadmin', 1, NULL)
      `).run(superUser, hash, 'Super Administrador');
      console.log('✅ Usuario superadmin inicial creado (panel master)');
    } else {
      console.warn('⚠️ No se creó usuario superadmin: configure SUPERADMIN_USERNAME y SUPERADMIN_PASSWORD');
    }
  }
} catch (err) {
  console.warn('No se pudo crear usuario admin:', err.message);
}

// Seed inicial (solo si está vacío para evitar duplicados en reinicios)
const count = db.prepare('SELECT count(*) as c FROM productos').get();
if (count.c === 0) {
  const insert = db.prepare('INSERT INTO productos (codigo, descripcion, precio_usd, stock) VALUES (?, ?, ?, ?)');
  insert.run('INJ-001', 'Inyector Cummins', 45.00, 10);
  insert.run('FLT-020', 'Filtro de Aceite', 12.50, 50);
}

// Valores por defecto en config
try {
  const ensureConfig = db.prepare(`INSERT OR IGNORE INTO config (clave, valor, actualizado_en) VALUES (?, ?, ?)`);
  const now = new Date().toISOString();
  ensureConfig.run('stock_minimo', '3', now);
  // tasa_bcv: si existe una venta reciente, usarla; si no, default 1
  const ultimaTasa = db.prepare(`SELECT tasa_bcv FROM ventas WHERE tasa_bcv IS NOT NULL AND tasa_bcv > 0 ORDER BY fecha DESC LIMIT 1`).get();
  const tasa = (ultimaTasa && ultimaTasa.tasa_bcv) ? String(ultimaTasa.tasa_bcv) : '1';
  ensureConfig.run('tasa_bcv', tasa, now);
} catch (err) {
  console.warn('No se pudo inicializar config (ignorado):', err.message);
}

module.exports = db;