const DB_NAME = 'DieselCtrlDB';
const DB_VERSION = 6;
const STORES = {
    VENTAS: 'ventas_pendientes',
    PRODUCTOS: 'productos',
    SINCRONIZADAS: 'ventas_sincronizadas',
    CLIENTES: 'clientes',
    SYNC_EVENTOS: 'sync_eventos_remotos',
    SYNC_META: 'sync_meta',
    SYNC_PRODUCTOS: 'sync_productos_pendientes',
    SYNC_CLIENTES: 'sync_clientes_pendientes',
    SYNC_AJUSTES: 'sync_ajustes_pendientes'
};

async function abrirIndexedDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);

        request.onupgradeneeded = (event) => {
            const db = event.target.result;

            // Store para ventas pendientes
            if (!db.objectStoreNames.contains(STORES.VENTAS)) {
                const ventasStore = db.createObjectStore(STORES.VENTAS, { keyPath: 'id_global' });
                ventasStore.createIndex('sync', 'sync', { unique: false });
            }

            // Store para productos locales
            if (!db.objectStoreNames.contains(STORES.PRODUCTOS)) {
                db.createObjectStore(STORES.PRODUCTOS, { keyPath: 'codigo' });
            }

            // Store para ventas sincronizadas
            if (!db.objectStoreNames.contains(STORES.SINCRONIZADAS)) {
                db.createObjectStore(STORES.SINCRONIZADAS, { keyPath: 'id_global' });
            }

            // Store para clientes frecuentes
            if (!db.objectStoreNames.contains(STORES.CLIENTES)) {
                const clientesStore = db.createObjectStore(STORES.CLIENTES, { keyPath: 'cedula' });
                clientesStore.createIndex('nombre', 'nombre', { unique: false });
            }

            if (!db.objectStoreNames.contains(STORES.SYNC_EVENTOS)) {
                db.createObjectStore(STORES.SYNC_EVENTOS, { keyPath: 'evento_uid' });
            }

            if (!db.objectStoreNames.contains(STORES.SYNC_META)) {
                db.createObjectStore(STORES.SYNC_META, { keyPath: 'clave' });
            }

            if (!db.objectStoreNames.contains(STORES.SYNC_PRODUCTOS)) {
                const productosSyncStore = db.createObjectStore(STORES.SYNC_PRODUCTOS, { keyPath: 'evento_uid' });
                productosSyncStore.createIndex('estado', 'estado', { unique: false });
            }

            if (!db.objectStoreNames.contains(STORES.SYNC_CLIENTES)) {
                const clientesSyncStore = db.createObjectStore(STORES.SYNC_CLIENTES, { keyPath: 'evento_uid' });
                clientesSyncStore.createIndex('estado', 'estado', { unique: false });
            }

            if (!db.objectStoreNames.contains(STORES.SYNC_AJUSTES)) {
                const ajustesSyncStore = db.createObjectStore(STORES.SYNC_AJUSTES, { keyPath: 'evento_uid' });
                ajustesSyncStore.createIndex('estado', 'estado', { unique: false });
            }
        };
    });
}

async function guardarVentaLocal(venta) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.VENTAS], 'readwrite');
        const store = transaction.objectStore(STORES.VENTAS);
        const request = store.add(venta);

        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            console.log('✅ Venta guardada en IndexedDB:', venta.id_global);
            resolve(request.result);
        };
    });
}

async function obtenerVentasPendientes(db) {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.VENTAS], 'readonly');
        const store = transaction.objectStore(STORES.VENTAS);
        // No usar booleanos como clave en IDBIndex (no son tipos de clave válidos en todos
        // los navegadores). Recuperamos todo y filtramos en JS.
        const request = store.getAll();

        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const all = request.result || [];
            const pendientes = all.filter(v => !v.sync || v.sync_confirmado_servidor !== true);
            resolve(pendientes);
        };
    });
}

async function marcarComoSincronizada(db, idGlobal) {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.VENTAS], 'readwrite');
        const store = transaction.objectStore(STORES.VENTAS);
        const getRequest = store.get(idGlobal);

        getRequest.onsuccess = () => {
            const venta = getRequest.result;
            if (venta) {
                venta.sync = true;
                venta.sync_confirmado_servidor = true;
                const updateRequest = store.put(venta);
                updateRequest.onsuccess = () => {
                    console.log('✅ Venta marcada como sincronizada:', idGlobal);
                    resolve();
                };
                updateRequest.onerror = () => reject(updateRequest.error);
            }
        };
    });
}

async function obtenerProductosLocales() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.PRODUCTOS], 'readonly');
        const store = transaction.objectStore(STORES.PRODUCTOS);
        const request = store.getAll();

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}

async function guardarProductoLocal(producto) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.PRODUCTOS], 'readwrite');
        const store = transaction.objectStore(STORES.PRODUCTOS);
        const request = store.put(producto);

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve();
    });
}

async function eliminarProductoLocal(codigo) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.PRODUCTOS], 'readwrite')
            .objectStore(STORES.PRODUCTOS)
            .delete(codigo);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve();
    });
}

async function guardarClienteLocal(cliente) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.CLIENTES], 'readwrite');
        const store = transaction.objectStore(STORES.CLIENTES);
        const request = store.put(cliente);

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve();
    });
}

async function obtenerClientesLocales() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.CLIENTES], 'readonly');
        const store = transaction.objectStore(STORES.CLIENTES);
        const request = store.getAll();

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result || []);
    });
}

async function eliminarClienteLocal(cedula) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.CLIENTES], 'readwrite');
        const store = transaction.objectStore(STORES.CLIENTES);
        const request = store.delete(cedula);

        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve();
    });
}

async function borrarDatosLocales() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(DB_NAME);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Cierre otras pestañas para borrar datos locales'));
    });
}

async function obtenerCursorSync() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.SYNC_META], 'readonly')
            .objectStore(STORES.SYNC_META)
            .get('pull_cursor');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(Number(request.result?.valor || 0) || 0);
    });
}

async function guardarEventosSync(eventos, cursor) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_EVENTOS, STORES.SYNC_META], 'readwrite');
        const eventosStore = transaction.objectStore(STORES.SYNC_EVENTOS);
        const metaStore = transaction.objectStore(STORES.SYNC_META);
        (Array.isArray(eventos) ? eventos : []).forEach((evento) => {
            if (evento && evento.evento_uid) eventosStore.put(evento);
        });
        metaStore.put({ clave: 'pull_cursor', valor: Number(cursor || 0) || 0, actualizado_en: new Date().toISOString() });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('No se pudo guardar la sincronización local'));
    });
}

async function obtenerEventosSyncLocales(limit = 50) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.SYNC_EVENTOS], 'readonly')
            .objectStore(STORES.SYNC_EVENTOS)
            .getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const eventos = (request.result || [])
                .sort((a, b) => Number(b.cursor || 0) - Number(a.cursor || 0));
            resolve(eventos.slice(0, Math.max(1, Number(limit) || 50)));
        };
    });
}

async function contarEventosSyncLocales() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.SYNC_EVENTOS], 'readonly')
            .objectStore(STORES.SYNC_EVENTOS)
            .getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve((request.result || []).filter((evento) => evento.revision_estado !== 'revisado').length);
    });
}

async function actualizarRevisionEventoSync(eventoUid, estado) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_EVENTOS], 'readwrite');
        const store = transaction.objectStore(STORES.SYNC_EVENTOS);
        const request = store.get(eventoUid);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const evento = request.result;
            if (!evento) return reject(new Error('Evento remoto no encontrado localmente'));
            evento.revision_estado = estado;
            evento.revisado_en = estado === 'revisado' ? new Date().toISOString() : null;
            const updateRequest = store.put(evento);
            updateRequest.onerror = () => reject(updateRequest.error);
            updateRequest.onsuccess = () => resolve(evento);
        };
    });
}

async function actualizarRevisionEventosSync(estado) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_EVENTOS], 'readwrite');
        const store = transaction.objectStore(STORES.SYNC_EVENTOS);
        const request = store.getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const eventos = request.result || [];
            eventos.forEach((evento) => {
                evento.revision_estado = estado;
                evento.revisado_en = estado === 'revisado' ? new Date().toISOString() : null;
                store.put(evento);
            });
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('No se pudo actualizar la revisión local'));
    });
}

async function encolarProductoSync(payload) {
    const eventoUid = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `producto-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_PRODUCTOS], 'readwrite');
        transaction.objectStore(STORES.SYNC_PRODUCTOS).put({
            evento_uid: eventoUid,
            payload,
            estado: 'pendiente',
            creado_en: new Date().toISOString(),
            actualizado_en: new Date().toISOString(),
        });
        transaction.oncomplete = () => resolve(eventoUid);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('No se pudo guardar el producto offline'));
    });
}

async function obtenerProductosSyncPendientes() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.SYNC_PRODUCTOS], 'readonly')
            .objectStore(STORES.SYNC_PRODUCTOS)
            .getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve((request.result || []).filter((item) => item.estado === 'pendiente'));
    });
}

async function actualizarProductoSync(eventoUid, estado, detalle = null) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_PRODUCTOS], 'readwrite');
        const store = transaction.objectStore(STORES.SYNC_PRODUCTOS);
        const request = store.get(eventoUid);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const item = request.result;
            if (!item) return reject(new Error('Operación de producto no encontrada'));
            item.estado = estado;
            item.detalle = detalle;
            item.actualizado_en = new Date().toISOString();
            store.put(item);
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
    });
}

async function encolarClienteSync(operacion, payload) {
    const eventoUid = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `cliente-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_CLIENTES], 'readwrite');
        transaction.objectStore(STORES.SYNC_CLIENTES).put({
            evento_uid: eventoUid,
            operacion,
            payload,
            estado: 'pendiente',
            creado_en: new Date().toISOString(),
            actualizado_en: new Date().toISOString(),
        });
        transaction.oncomplete = () => resolve(eventoUid);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('No se pudo guardar el cliente offline'));
    });
}

async function obtenerClientesSyncPendientes() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.SYNC_CLIENTES], 'readonly')
            .objectStore(STORES.SYNC_CLIENTES)
            .getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve((request.result || []).filter((item) => item.estado === 'pendiente'));
    });
}

async function actualizarClienteSync(eventoUid, estado, detalle = null) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_CLIENTES], 'readwrite');
        const store = transaction.objectStore(STORES.SYNC_CLIENTES);
        const request = store.get(eventoUid);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const item = request.result;
            if (!item) return reject(new Error('Operación de cliente no encontrada'));
            item.estado = estado;
            item.detalle = detalle;
            item.actualizado_en = new Date().toISOString();
            store.put(item);
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
    });
}

async function encolarAjusteSync(payload) {
    const eventoUid = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `ajuste-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_AJUSTES], 'readwrite');
        transaction.objectStore(STORES.SYNC_AJUSTES).put({
            evento_uid: eventoUid,
            payload,
            estado: 'pendiente',
            creado_en: new Date().toISOString(),
            actualizado_en: new Date().toISOString(),
        });
        transaction.oncomplete = () => resolve(eventoUid);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('No se pudo guardar el ajuste offline'));
    });
}

async function obtenerAjustesSyncPendientes() {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const request = db.transaction([STORES.SYNC_AJUSTES], 'readonly')
            .objectStore(STORES.SYNC_AJUSTES)
            .getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve((request.result || []).filter((item) => item.estado === 'pendiente'));
    });
}

async function actualizarAjusteSync(eventoUid, estado, detalle = null) {
    const db = await abrirIndexedDB();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORES.SYNC_AJUSTES], 'readwrite');
        const store = transaction.objectStore(STORES.SYNC_AJUSTES);
        const request = store.get(eventoUid);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const item = request.result;
            if (!item) return reject(new Error('Ajuste offline no encontrado'));
            item.estado = estado;
            item.detalle = detalle;
            item.actualizado_en = new Date().toISOString();
            store.put(item);
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
    });
}

// Exponer helpers de clientes
if (typeof window !== 'undefined') {
    window.obtenerClientesLocales = obtenerClientesLocales;
    window.guardarClienteLocal = guardarClienteLocal;
    window.eliminarClienteLocal = eliminarClienteLocal;
    window.borrarDatosLocales = borrarDatosLocales;
    window.obtenerCursorSync = obtenerCursorSync;
    window.guardarEventosSync = guardarEventosSync;
    window.obtenerEventosSyncLocales = obtenerEventosSyncLocales;
    window.contarEventosSyncLocales = contarEventosSyncLocales;
    window.actualizarRevisionEventoSync = actualizarRevisionEventoSync;
    window.actualizarRevisionEventosSync = actualizarRevisionEventosSync;
    window.encolarProductoSync = encolarProductoSync;
    window.obtenerProductosSyncPendientes = obtenerProductosSyncPendientes;
    window.actualizarProductoSync = actualizarProductoSync;
    window.encolarClienteSync = encolarClienteSync;
    window.obtenerClientesSyncPendientes = obtenerClientesSyncPendientes;
    window.actualizarClienteSync = actualizarClienteSync;
    window.encolarAjusteSync = encolarAjusteSync;
    window.obtenerAjustesSyncPendientes = obtenerAjustesSyncPendientes;
    window.actualizarAjusteSync = actualizarAjusteSync;
    // Exponer funciones de IndexedDB para sincronización global
    window.abrirIndexedDB = abrirIndexedDB;
    window.obtenerVentasPendientes = obtenerVentasPendientes;
    window.marcarComoSincronizada = marcarComoSincronizada;
    // Exponer guardado de ventas
    window.guardarVentaLocal = guardarVentaLocal;
}

// Exportar funciones para uso como módulo
export {
    abrirIndexedDB,
    guardarVentaLocal,
    obtenerVentasPendientes,
    marcarComoSincronizada,
    obtenerProductosLocales,
    guardarProductoLocal,
    eliminarProductoLocal,
    guardarClienteLocal,
    obtenerClientesLocales,
    eliminarClienteLocal,
    borrarDatosLocales,
    obtenerCursorSync,
    guardarEventosSync,
    obtenerEventosSyncLocales,
    contarEventosSyncLocales,
    actualizarRevisionEventoSync,
    actualizarRevisionEventosSync,
    encolarProductoSync,
    obtenerProductosSyncPendientes,
    actualizarProductoSync
    ,encolarClienteSync
    ,obtenerClientesSyncPendientes
    ,actualizarClienteSync,
    encolarAjusteSync,
    obtenerAjustesSyncPendientes,
    actualizarAjusteSync
};