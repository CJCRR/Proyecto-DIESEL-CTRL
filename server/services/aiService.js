const { GoogleGenerativeAI } = require('@google/generative-ai');
const db = require('../db');
const { obtenerTasaBcv } = require('./ajustesService');
const logger = require('./logger');
const { pauseChat } = require('./whatsappChatPauseService');

const MAX_RESULTS = 6;
let cachedClient = null;
const sesionesClientes = new Map();
const TIEMPO_SESION_MS = 30 * 60 * 1000;
const MAX_HISTORIAL_CLIENTE = 8;

function obtenerHistorialCliente(from) {
    const key = String(from || '').trim();
    const ahora = Date.now();
    let sesion = sesionesClientes.get(key);

    if (!sesion || ahora - sesion.ultimaActividad > TIEMPO_SESION_MS) {
        sesion = { historial: [], ultimaActividad: ahora };
        sesionesClientes.set(key, sesion);
    } else {
        sesion.ultimaActividad = ahora;
    }

    return sesion;
}

function guardarEnHistorial(from, rol, texto) {
    if (!String(texto || '').trim()) {
        return;
    }

    const sesion = obtenerHistorialCliente(from);
    sesion.historial.push({
        role: rol === 'user' ? 'user' : 'model',
        parts: [{ text: String(texto) }],
    });
    sesion.historial = sesion.historial.slice(-MAX_HISTORIAL_CLIENTE);
}

function redondearA0o5(valor) {
    const n = Number(valor) || 0;
    const signo = n < 0 ? -1 : 1;
    const abs = Math.round(Math.abs(n));
    const unidad = abs % 10;
    const baseDecena = abs - unidad;
    let resultado;

    if (unidad <= 1) {
        resultado = baseDecena;
    } else if (unidad <= 6) {
        resultado = baseDecena + 5;
    } else {
        resultado = baseDecena + 10;
    }

    return resultado * signo;
}

function getEmpresaId(empresaContext) {
    if (empresaContext && Number.isFinite(Number(empresaContext.id)) && Number(empresaContext.id) > 0) {
        return Number(empresaContext.id);
    }
    const value = Number.parseInt(process.env.WHATSAPP_EMPRESA_ID || '', 10);
    return Number.isFinite(value) && value > 0 ? value : null;
}

function guardarPresupuestoEnNexaCtrl({ cliente, telefono, items, metodoEntrega, empresaContext }) {
    const empresaId = getEmpresaId(empresaContext) || 1;
    const tasaInfo = obtenerTasaBcv(empresaId);
    const tasaBcv = Number(tasaInfo && tasaInfo.tasa_bcv) || 1;
    const itemsValidos = (Array.isArray(items) ? items : [])
        .filter((item) => item && item.codigo && item.disponible !== false);

    if (!String(cliente || '').trim()) {
        throw new Error('El nombre del cliente es obligatorio');
    }
    if (!itemsValidos.length) {
        throw new Error('No hay productos cotizados para guardar');
    }

    const fecha = new Date().toISOString();
    const nivelPrecio = String(process.env.WHATSAPP_NIVEL_PRECIO || '1').trim() || '1';

    const insertarPresupuesto = db.transaction(() => {
        const info = db.prepare(`
            INSERT INTO presupuestos (
                fecha, cliente, cliente_doc, telefono, tasa_bcv, descuento,
                iva_pct, igtf_pct, total_bs, total_usd, total_bs_iva,
                total_usd_iva, valido_hasta, estado, notas, usuario_id,
                empresa_id, nivel_precio
            ) VALUES (?, ?, '', ?, ?, 0, 0, 0, 0, 0, 0, 0, NULL, 'activo', ?, NULL, ?, ?)
        `).run(
            fecha,
            String(cliente).trim().slice(0, 120),
            String(telefono || '').trim().slice(0, 40),
            tasaBcv,
            `Generado vía WhatsApp Bot - Entrega: ${String(metodoEntrega || 'Retiro en tienda').trim()}`,
            empresaId,
            nivelPrecio,
        );

        const presupuestoId = Number(info.lastInsertRowid);
        let totalUsd = 0;
        let totalBs = 0;
        const insertarDetalle = db.prepare(`
            INSERT INTO presupuesto_detalle (
                presupuesto_id, producto_id, codigo, descripcion,
                cantidad, precio_usd, subtotal_bs
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        for (const item of itemsValidos) {
            const codigo = String(item.codigo).trim().toUpperCase();
            const producto = db.prepare(`
                SELECT id, codigo, descripcion
                FROM productos
                WHERE UPPER(codigo) = ? AND empresa_id = ? AND activo = 1
                LIMIT 1
            `).get(codigo, empresaId);
            if (!producto) {
                throw new Error(`Producto ${codigo} no existe en la empresa ${empresaId}`);
            }

            const cantidad = Math.max(1, Math.floor(Number(item.cantidad) || 1));
            const precioUsd = Math.max(0, Number(item.precio_usd) || 0);
            const subtotalUsd = cantidad * precioUsd;
            const subtotalBs = Number((subtotalUsd * tasaBcv).toFixed(2));
            totalUsd += subtotalUsd;
            totalBs += subtotalBs;
            insertarDetalle.run(
                presupuestoId,
                producto.id,
                producto.codigo,
                producto.descripcion || item.descripcion || '',
                cantidad,
                precioUsd,
                subtotalBs,
            );
        }

        const correlativo = `PRES-WA-${String(presupuestoId).padStart(6, '0')}`;
        const notas = `Generado vía WhatsApp Bot - ${correlativo} - Entrega: ${String(metodoEntrega || 'Retiro en tienda').trim()}`;
        db.prepare(`
            UPDATE presupuestos
            SET total_bs = ?, total_usd = ?, total_bs_iva = ?, total_usd_iva = ?, notas = ?
            WHERE id = ?
        `).run(totalBs, totalUsd, totalBs, totalUsd, notas, presupuestoId);

        return { presupuestoId, correlativo, totalUsd, totalBs, tasaBcv };
    });

    return insertarPresupuesto();
}

function getClient() {
    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
        return null;
    }

    if (!cachedClient) {
        cachedClient = new GoogleGenerativeAI(apiKey);
    }

    return cachedClient;
}

function normalizeSearchText(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

function despluralizar(palabra) {
    const value = String(palabra || '').toLowerCase();
    if (value.endsWith('es') && value.length > 4) {
        return value.slice(0, -2);
    }
    if (value.endsWith('s') && !value.endsWith('is') && !value.endsWith('us') && value.length > 3) {
        return value.slice(0, -1);
    }
    return value;
}

const SINONIMOS = {
    croche: 'clutch',
    embrague: 'clutch',
    metales: 'concha',
    metal: 'concha',
    casquetes: 'concha',
    culata: 'camara',
    empaque: 'empacadura',
    reten: 'estopera',
    retenes: 'estopera',
    aros: 'anillo',
    aro: 'anillo',
    pasador: 'pin',
    '0.25': '010',
    '025': '010',
    '0.50': '020',
    '050': '020',
    '0.75': '030',
    '075': '030',
    standard: 'std',
    bombante: 'elemento',
    punta_de_inyector: 'tobera',
    chumacera: 'puente cardan',
    liga: 'dot4',
    silicon: 'siligrey',
    silicona: 'siligrey',
};

function aplicarSinonimos(texto) {
    return String(texto || '')
        .replace(/\bgoma\s+laca\b/gi, 'siligrey')
        .split(/\s+/)
        .map((palabra) => SINONIMOS[palabra] || palabra)
        .join(' ');
}

function esAccesorioNoSolicitado(producto, termino) {
    const query = normalizeSearchText(termino);
    const descripcion = normalizeSearchText(producto && producto.descripcion);
    const pidioPasador = /\b(?:pasador|pin)\b/.test(query);
    const pidioEngranaje = /\bengranaje\b/.test(query);

    if (!pidioPasador && /\bpasador\b/.test(descripcion)) {
        return true;
    }
    if (!pidioEngranaje && /\bengranaje\b/.test(descripcion)) {
        return true;
    }
    return false;
}

function buildNormalizedSqlExpr(field) {
    const chars = [
        ['Á', 'a'], ['É', 'e'], ['Í', 'i'], ['Ó', 'o'], ['Ú', 'u'], ['Ñ', 'n'], ['Ü', 'u'],
        ['á', 'a'], ['é', 'e'], ['í', 'i'], ['ó', 'o'], ['ú', 'u'], ['ñ', 'n'], ['ü', 'u'],
    ];
    let expr = `COALESCE(${field}, '')`;
    for (const [from, to] of chars) {
        expr = `REPLACE(${expr}, '${from}', '${to}')`;
    }
    return `lower(${expr})`;
}

function consultarProductosEnDb(termino, empresaContext) {
    const stopwords = new Set(['de', 'del', 'la', 'el', 'los', 'para', 'con', 'un', 'una']);
    const textoConSinonimos = aplicarSinonimos(normalizeSearchText(termino));
    const rawTokens = textoConSinonimos
        .split(/\s+/)
        .map((token) => despluralizar(token.trim()))
        .filter((token) => token.length >= 2 && !stopwords.has(token));

    if (!rawTokens.length) {
        return [];
    }

    const empresaId = getEmpresaId(empresaContext);
    const codigoExpr = buildNormalizedSqlExpr('p.codigo');
    const descripcionExpr = buildNormalizedSqlExpr('p.descripcion');
    function ejecutarConsulta(tokens) {
        const tokenConditions = tokens
            .map(() => `(${codigoExpr} LIKE ? OR ${descripcionExpr} LIKE ?)`)
            .join(' AND ');
        const params = [];
        for (const token of tokens) {
            params.push(`%${token}%`, `%${token}%`);
        }
        const empresaFilter = empresaId ? 'AND p.empresa_id = ?' : '';
        if (empresaId) {
            params.push(empresaId);
        }

        return db.prepare(`
            SELECT p.codigo, p.descripcion, p.precio_usd, p.marca,
                   COALESCE((
                       SELECT SUM(sd.cantidad)
                       FROM stock_por_deposito sd
                       WHERE sd.producto_id = p.id
                   ), p.stock, 0) AS stock
            FROM productos p
            WHERE p.activo = 1
              AND ${tokenConditions}
              ${empresaFilter}
            ORDER BY CASE WHEN COALESCE((
                       SELECT SUM(sd.cantidad)
                       FROM stock_por_deposito sd
                       WHERE sd.producto_id = p.id
                   ), p.stock, 0) > 0 THEN 0 ELSE 1 END,
                     LOWER(COALESCE(p.descripcion, '')) ASC,
                     p.codigo ASC
            LIMIT ${MAX_RESULTS}
        `).all(...params);
    }

    let rows = ejecutarConsulta(rawTokens);
    const palabrasOpcionales = ['cargo', 'isuzu', 'toyota', 'mitsubishi', 'ford', 'camion'];
    if (!rows.length && rawTokens.some((token) => palabrasOpcionales.includes(token))) {
        const tokensFiltrados = rawTokens.filter((token) => !palabrasOpcionales.includes(token));
        if (tokensFiltrados.length >= 2) {
            rows = ejecutarConsulta(tokensFiltrados);
        }
    }

    const tasaInfo = obtenerTasaBcv(empresaId);
    const tasaBcv = Number(tasaInfo && tasaInfo.tasa_bcv) || 1;

    return rows.map((product) => {
        const precioBaseDivisa = Number(product.precio_usd) || 0;
        const stock = Number(product.stock) || 0;
        const precioBcvUsd = precioBaseDivisa > 0
            ? redondearA0o5(precioBaseDivisa * 1.30)
            : 0;
        return {
            codigo: product.codigo,
            descripcion: product.descripcion,
            marca: product.marca ? String(product.marca).trim() : '',
            precio_usd: precioBcvUsd,
            precio_base_divisa: precioBaseDivisa,
            precio_bs: Number((precioBcvUsd * tasaBcv).toFixed(2)),
            disponible: stock > 0,
        };
    });
}

const tools = [{
    functionDeclarations: [
        {
            name: 'consultarInventario',
            description: 'Busca repuestos individuales en el inventario por código o descripción.',
            parameters: {
                type: 'object',
                properties: {
                    termino: {
                        type: 'string',
                        description: 'Nombre del repuesto y modelo (ej: "camisa 4hg1", "anillos 4bd1").',
                    },
                },
                required: ['termino'],
            },
        },
        {
            name: 'consultarKitMotor',
            description: 'Consulta los repuestos para un Liner Kit o un Overhaul (reparación completa de motor).',
            parameters: {
                type: 'object',
                properties: {
                    motor: {
                        type: 'string',
                        description: 'Código del motor (ej: "4bd1", "4hg1", "6bd1", "14b").',
                    },
                    tipo: {
                        type: 'string',
                        enum: ['liner_kit', 'overhaul'],
                        description: 'liner_kit para camisa, piston, anillo y bocina biela. overhaul para kit completo de motor.',
                    },
                },
                required: ['motor', 'tipo'],
            },
        },
        {
            name: 'guardarPedidoCliente',
            description: 'Guarda y aparta el presupuesto en Nexa Ctrl cuando el cliente confirma la compra, da su nombre y elige la entrega.',
            parameters: {
                type: 'object',
                properties: {
                    nombre_cliente: {
                        type: 'string',
                        description: 'Nombre del cliente confirmado por el cliente.',
                    },
                    metodo_entrega: {
                        type: 'string',
                        description: 'Método elegido: retiro en tienda, delivery local, ZOOM o MRW.',
                    },
                },
                required: ['nombre_cliente'],
            },
        },
    ],
}];

function getCilindros(motor) {
    const value = normalizeSearchText(motor);
    const motoresSeisCilindros = ['6bd', '6bg', '6hh', '6he', '6hk', '6ct', '6bt', '6d'];
    return motoresSeisCilindros.some((codigo) => value.includes(codigo)) ? 6 : 4;
}

function consultarKitEnDb(motor, tipo, empresaContext) {
    const motorCompleto = normalizeSearchText(motor);
    const motorBase = motorCompleto.endsWith('1') && motorCompleto.length > 3
        ? motorCompleto.slice(0, -1)
        : motorCompleto;
    const cilindros = getCilindros(motorCompleto);
    const piezasDefinidas = [
        { pieza: 'camisa', busqueda: `camisa ${motorCompleto}`, cantidad: cilindros, unidad: 'unds' },
        { pieza: 'pistón', busqueda: `piston ${motorCompleto}`, excluir: 'pasador', cantidad: cilindros, unidad: 'unds' },
        { pieza: 'juego de anillos', busqueda: `anillo ${motorCompleto}`, cantidad: 1, unidad: 'jgo' },
        { pieza: 'bocina de biela', busqueda: `bocina biela ${motorBase}`, cantidad: cilindros, unidad: 'unds' },
        { pieza: 'concha de biela', busqueda: `concha biela ${motorBase}`, cantidad: cilindros, unidad: 'pares' },
        { pieza: 'juego concha bancada', busqueda: `concha bancada ${motorBase}`, cantidad: 1, unidad: 'jgo' },
        {
            pieza: 'juego concha árbol de leva',
            busqueda: `concha arbol leva ${motorBase}`,
            alternativa: `bocina leva ${motorBase}`,
            cantidad: 1,
            unidad: 'jgo',
        },
        {
            pieza: 'juego separador axial',
            busqueda: `separador axial ${motorBase}`,
            alternativa: `axial ${motorBase}`,
            cantidad: 1,
            unidad: 'jgo',
        },
        { pieza: 'bomba de aceite', busqueda: `bomba aceite ${motorBase}`, excluir: 'tubo', cantidad: 1, unidad: 'und' },
        { pieza: 'bomba de agua', busqueda: `bomba agua ${motorBase}`, cantidad: 1, unidad: 'und' },
        { pieza: 'cigüeñal', busqueda: `cigue ${motorBase}`, excluir: 'engranaje', cantidad: 1, unidad: 'und' },
        {
            pieza: 'empacadura completa',
            busqueda: `empacadura completa ${motorCompleto}`,
            alternativa: `empacadura completa ${motorBase}`,
            cantidad: 1,
            unidad: 'jgo',
        },
        { pieza: 'filtro de aceite', busqueda: `filtro aceite ${motorBase}`, cantidad: 1, unidad: 'und' },
        {
            pieza: 'filtro de aire',
            busqueda: `filtro aire ${motorCompleto}`,
            alternativa: `filtro aire ${motorBase}`,
            cantidad: 1,
            unidad: 'und',
        },
        {
            pieza: 'filtro combustible primario',
            busqueda: 'filtro combustible primario',
            alternativa: `filtro combustible ${motorBase} primario`,
            cantidad: 1,
            unidad: 'und',
        },
        {
            pieza: 'filtro combustible secundario',
            busqueda: 'filtro combustible segundario',
            alternativa: `filtro combustible ${motorBase} segundario`,
            cantidad: 2,
            unidad: 'unds',
        },
        {
            pieza: 'filtro separador agua',
            busqueda: `filtro separador ${motorBase}`,
            alternativa: 'filtro separador npr',
            cantidad: 1,
            unidad: 'und',
        },
        {
            pieza: 'tobera de inyección',
            busqueda: `tobera ${motorCompleto}`,
            alternativa: `tobera ${motorBase}`,
            cantidad: cilindros,
            unidad: 'unds',
        },
        {
            pieza: 'elemento de bomba',
            busqueda: `elemento ${motorCompleto}`,
            alternativa: `elemento ${motorBase}`,
            cantidad: cilindros,
            unidad: 'unds',
        },
    ];
    const piezas = tipo === 'liner_kit' ? piezasDefinidas.slice(0, 4) : piezasDefinidas;

    return piezas.map((definicion) => {
        const filtrarResultados = (resultados) => definicion.excluir
            ? resultados.filter((item) => !normalizeSearchText(item.descripcion).includes(definicion.excluir))
            : resultados;
        let encontrados = filtrarResultados(consultarProductosEnDb(definicion.busqueda, empresaContext));

        if ((!encontrados.length || !encontrados[0].disponible) && definicion.alternativa) {
            encontrados = filtrarResultados(consultarProductosEnDb(definicion.alternativa, empresaContext));
        }

        const producto = encontrados.find((item) => item.disponible);
        if (producto) {
            return {
                pieza: definicion.pieza,
                cantidad: definicion.cantidad,
                unidad: definicion.unidad,
                codigo: producto.codigo,
                descripcion: producto.descripcion,
                precio_usd: producto.precio_usd,
                precio_base_divisa: producto.precio_base_divisa,
                precio_bs: producto.precio_bs,
                marca: producto.marca,
                disponible: true,
            };
        }

        return {
            pieza: definicion.pieza,
            cantidad: definicion.cantidad,
            unidad: definicion.unidad,
            codigo: null,
            descripcion: '',
            precio_usd: null,
            marca: '',
            disponible: false,
        };
    });
}

function debeConsultarInventario(texto) {
    return /\b(?:tienes|tiene|tienen|hay|busco|buscas|necesito|disponib|existencia|stock|precio|cuanto|cu[aá]nto|repuesto|pieza|filtro|piston|pist[oó]n|anillo|bomba|inyector|correa|alternador|motor|presupuesto|overhaul|liner\s*kit|reparaci[oó]n)\b/i.test(String(texto || ''));
}

async function enviarConReintento(fn, reintentos = 2, esperaMs = 1200) {
    for (let intento = 1; intento <= reintentos; intento += 1) {
        try {
            return await fn();
        } catch (error) {
            const es503 = String(error && error.message || '').includes('503');
            if (!es503 || intento >= reintentos) {
                throw error;
            }

            logger.warn('aiService: Gemini respondió 503; reintentando', {
                intento,
                esperaMs,
            });
            await new Promise((resolve) => setTimeout(resolve, esperaMs));
        }
    }

    return null;
}

async function procesarMensajeConIA(from, texto, empresaContext = null) {
    try {
        const sessionKey = `${getEmpresaId(empresaContext) || 'default'}:${String(from || '').trim()}`;
        const sesion = obtenerHistorialCliente(sessionKey);
        const historialPrevio = [...sesion.historial];
        const textoLimpio = String(texto || '').trim();
        const itemsApartados = Array.isArray(sesion.ultimosProductosCotizados)
            ? sesion.ultimosProductosCotizados
            : [];
        const configGeneral = typeof obtenerConfigGeneral === 'function'
            ? obtenerConfigGeneral(getEmpresaId(empresaContext))
            : { empresa: {} };
        const empresaConfig = configGeneral.empresa || {};
        const autoPresupuestoActivo = empresaConfig.whatsapp_ia_auto_presupuesto !== false
            && empresaConfig.whatsapp_ia_auto_presupuesto !== 0;

        function detectarMetodoEntrega(txt) {
            const t = normalizeSearchText(txt);
            if (t.includes('delivery')) {
                return 'Delivery local';
            }
            if (t.includes('zoom') || t.includes('mrw') || t.includes('envio')) {
                return 'Envío nacional (ZOOM/MRW)';
            }
            if (t.includes('retir') || t.includes('tienda') || t.includes('local') || t.includes('paso')) {
                return 'Retiro en tienda Barcelona';
            }
            return null;
        }

        const metodoDetectado = detectarMetodoEntrega(textoLimpio);
        if (metodoDetectado) {
            sesion.metodoEntrega = metodoDetectado;
        }

        const tieneTelefono = /\b(?:0414|0424|0412|0416|0426)\d{7}\b/.test(textoLimpio)
            || /\b\d{7,11}\b/.test(textoLimpio);
        const tieneNombreExplicito = /\b(?:me llamo|mi nombre es|soy)\b/i.test(textoLimpio)
            || (textoLimpio.includes(',') && !/\b(?:bomba|piston|pistón|anillo|filtro|repuesto)\b/i.test(textoLimpio));
        const pareceNombreConEntrega = Boolean(sesion.metodoEntrega)
            && /^[a-záéíóúñü]+(?:\s+[a-záéíóúñü]+){1,3}$/i.test(textoLimpio);
        const tieneNombre = tieneNombreExplicito || pareceNombreConEntrega;

        // El cierre confirmado se procesa en el servidor, sin depender de una llamada de Gemini.
        if (autoPresupuestoActivo && (tieneTelefono || tieneNombre) && sesion.metodoEntrega && itemsApartados.length > 0 && !sesion.ultimoPresupuesto) {
            try {
                let nombreCliente = textoLimpio;
                if (textoLimpio.includes(',')) {
                    nombreCliente = textoLimpio.split(',')[0].trim();
                } else {
                    nombreCliente = textoLimpio
                        .replace(/\b(?:0412|0414|0416|0424|0426)\d{7}\b/g, '')
                        .replace(/\b\d{7,11}\b/g, '')
                        .replace(/\b(?:me llamo|mi nombre es|soy|yo|retir\w*|compr\w*|apart\w*|pag\w*|por|la|tienda|alla|en|el|los|un|una|para|personalmente|delivery|envio|zoom|mrw|paso)\b/gi, '')
                        .replace(/[,:;|]+/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();
                }
                nombreCliente = nombreCliente.slice(0, 100) || 'Cliente WhatsApp';
                const orden = guardarPresupuestoEnNexaCtrl({
                    cliente: nombreCliente,
                    telefono: from,
                    items: itemsApartados,
                    metodoEntrega: sesion.metodoEntrega,
                    empresaContext,
                });
                sesion.ultimoPresupuesto = orden;
                sesion.nombreCliente = nombreCliente;
                pauseChat(from, getEmpresaId(empresaContext));

                const adminNumber = String(
                    (empresaContext && empresaContext.whatsapp_numero_admin)
                    || process.env.ADMIN_WHATSAPP_NUMBER
                    || '',
                ).trim();
                const senderId = String(from || '').replace(/\D/g, '');
                const cleanAdmin = adminNumber.replace(/\D/g, '');
                const esMismoAdmin = Boolean(cleanAdmin && senderId && cleanAdmin === senderId);
                if (adminNumber && !esMismoAdmin && !sesion.alertaPresupuestoEnviada) {
                    const { sendMessage } = require('./whatsappService');
                    const repuestosTexto = itemsApartados
                        .map((item) => `- ${item.descripcion || item.codigo} (${item.precio_usd}$)`)
                        .join('\n');
                    await sendMessage(adminNumber,
                        `NUEVO PRESUPUESTO EN NEXA CTRL\n` +
                        `Orden: ${orden.correlativo}\n` +
                        `Cliente: ${nombreCliente}\n` +
                        `WhatsApp: ${from}\n` +
                        `Repuestos:\n${repuestosTexto}\n` +
                        `Total: ${orden.totalUsd}$ (${orden.totalBs} Bs)\n` +
                        `Entrega: ${sesion.metodoEntrega}`,
                        empresaContext);
                    sesion.alertaPresupuestoEnviada = true;
                }

                const listaRepuestos = itemsApartados
                    .map((item) => `· ${item.descripcion || item.codigo} - ${item.precio_usd}$ ${item.marca || ''}`.trim())
                    .join('\n');
                const respuestaConfirmacion =
                    `Listo, ${nombreCliente}. Ya quedó registrado tu pedido:\n` +
                    `${listaRepuestos}\n` +
                    `Total: ${orden.totalUsd}$\n\n` +
                    `Tu repuesto queda apartado para ${sesion.metodoEntrega.toLowerCase()}. ` +
                    'Me pondre en contacto contigo por este mismo chat para coordinar los datos de pago y verificar el comprobante.\n\n' +
                    'Gracias por preferir a Alphadiesel.';
                guardarEnHistorial(sessionKey, 'user', texto);
                guardarEnHistorial(sessionKey, 'model', respuestaConfirmacion);
                return {
                    respuestaTexto: respuestaConfirmacion,
                    productosConsultados: [...itemsApartados, { confirmacion_orden: true }],
                };
            } catch (error) {
                logger.error('aiService: error guardando presupuesto automático', {
                    message: error.message,
                    stack: error.stack,
                });
            }
        }

        const client = getClient();
        if (!client) {
            return null;
        }

        const model = client.getGenerativeModel({
            model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
            tools,
            ...(debeConsultarInventario(texto)
                ? { toolConfig: { functionCallingConfig: { mode: 'ANY' } } }
                : {}),
            systemInstruction: `
      Eres el asesor de ventas de Alphadiesel C.A. en Barcelona, Venezuela, especialistas en repuestos diésel (Isuzu, Iveco, Cummins, Toyota, etc.).
                - Atiende por WhatsApp con un tono cercano, natural, educado y profesional, como un vendedor experto; evita sonar robótico o usar frases prefabricadas.
                - Responde directamente a lo que el cliente preguntó, con mensajes breves y fáciles de leer en el teléfono.
                - Si el cliente saluda, salúdalo de forma cordial y pregúntale qué repuesto necesita. Si escribe con errores, interpreta su intención sin corregirlo ni mencionarle el error.
                - Si el cliente pregunta por disponibilidad, piezas o precios, utiliza la herramienta "consultarInventario".
                - Si pide un liner kit o kit de cilindros, llama a "consultarKitMotor" con tipo "liner_kit".
                - Si pide reparación completa, overhaul, presupuesto completo o hacer motor, llama a "consultarKitMotor" con tipo "overhaul".
                - Para repuestos sueltos, llama a "consultarInventario" una vez por cada repuesto individual junto con el motor o modelo mencionado.
                - Recuerda el contexto previo de esta conversación. Si ya cotizaste un repuesto y el cliente dice que quiere comprarlo, da su nombre o indica que pasará retirando, continúa ese pedido y no vuelvas a preguntar qué repuesto es.
                - Solo llama a "guardarPedidoCliente" cuando el cliente confirme concretar la compra y ya haya dado su nombre; usa también el método de entrega si lo indicó. No guardes un presupuesto por una simple consulta ni por "quiero comprar" si todavía falta el nombre.
                - Si menciona un camión sin indicar el motor, primero solicita la motorización antes de cotizar. Para Toyota Dyna pregunta por 14B, N04C 4.0 o S05C 4.6; para Isuzu NPR por 4BD1, 4HF1 o 4HG1; para Ford Cargo por 815/4BT o 1721/6CT; para Mitsubishi Canter por 649 o 659/FE84/FE85 4D34T; para Encava por 6BD1 o 6HH1; para Isuzu NKR/NHR por 4JB1 o 4JH1; y para Iveco Daily por 2.8L.
                - Al cotizar una empacadura, sugiere silicón gris Hammer o sellador goma laca. Al cotizar un bombín de clutch o bomba de freno, sugiere liga DOT4. Al cotizar pistones sueltos, pregunta por anillos o pasadores.
                - Si el cliente pide conchas de biela, conchas de bancada o anillos sin indicar medida, revisa las medidas disponibles y pregunta cuál le indicó el mecánico. Presenta las equivalencias Standard (STD), 0.25 (010) y 0.50 (020).
                - Si el cliente pide una pieza y hay dos marcas disponibles con precios diferentes, ofrece ambas alternativas usando únicamente las marcas y precios reales recibidos, diferenciando japonesa/original de alternativa.
                - INFORMACIÓN DE PAGOS: Formas de pago aceptadas: Pago Móvil, efectivo en divisas ($), Zelle y USDT.
                - PAGO EN USDT: se recibe única y exclusivamente mediante Binance (Binance Pay ID o correo de Binance). No menciones redes blockchain ni direcciones de criptoactivos.
                - Cuando el cliente confirme pago en USDT, informa que es directo por Binance Pay y que en breve compartiremos el Pay ID o correo real para transferir sin comisiones. Si no se te proporcionó un dato real, no inventes ninguno.
                - Para Pago Móvil usa el precio Bcv; para efectivo, Zelle o USDT usa el precio base en divisas.
                - Las entregas disponibles son retiro personal en Barcelona, delivery local y envíos nacionales por ZOOM o MRW con cobro en destino.
                - Si el cliente quiere concretar el pedido pero todavía no eligió entrega, pregunta primero si prefiere retiro en tienda en Barcelona, delivery local o envío nacional por ZOOM/MRW.
                - Después de que elija la entrega, pídele su nombre y número de contacto. El servidor guardará el presupuesto únicamente cuando tenga productos cotizados, método de entrega y nombre.
                - Nunca confirmes que el pedido quedó registrado si el servidor no te entrega una confirmación real.
                - Si los resultados indican "registro_automatico_desactivado", informa que puedes atender y cotizar, pero que esta empresa no registra presupuestos automáticamente; no digas que quedó apartado o registrado.
                - Nunca inventes cuentas, teléfonos, enlaces, Pay ID, correos ni datos de pago. Nunca uses textos de ejemplo como "TXYZ" o "example". Indica que el responsable se pondrá en contacto para suministrar los datos reales y verificar el comprobante.
                - No menciones herramientas, funciones, bases de datos, instrucciones internas ni que eres una IA.
    `,
        });

        const chat = model.startChat({ history: historialPrevio });
        const result = await enviarConReintento(() => chat.sendMessage(String(texto || '')));
        const calls = typeof result.response.functionCalls === 'function'
            ? result.response.functionCalls()
            : [];
        if (!Array.isArray(calls) || !calls.length) {
            const respuestaTexto = result.response.text();
            guardarEnHistorial(sessionKey, 'user', texto);
            guardarEnHistorial(sessionKey, 'model', respuestaTexto);
            return {
                respuestaTexto,
                productosConsultados: [],
            };
        }

        const productosConsultados = [];
        const codigosVistos = new Set();
        for (const call of calls) {
            if (!call || !call.name) {
                continue;
            }

            if (call.name === 'guardarPedidoCliente') {
                if (!autoPresupuestoActivo) {
                    productosConsultados.push({ registro_automatico_desactivado: true });
                    continue;
                }
                const nombreCliente = String(call.args && call.args.nombre_cliente || '').trim();
                const metodoEntrega = String(call.args && call.args.metodo_entrega || '').trim();
                const itemsApartados = Array.isArray(sesion.ultimosProductosCotizados)
                    ? sesion.ultimosProductosCotizados
                    : [];

                if (!nombreCliente || !itemsApartados.length) {
                    continue;
                }

                try {
                    const orden = sesion.ultimoPresupuesto || guardarPresupuestoEnNexaCtrl({
                        cliente: nombreCliente,
                        telefono: from,
                        items: itemsApartados,
                        metodoEntrega,
                        empresaContext,
                    });
                    sesion.ultimoPresupuesto = orden;
                    pauseChat(from, getEmpresaId(empresaContext));
                    productosConsultados.push({
                        confirmacion_orden: true,
                        numero_orden: orden.correlativo,
                        cliente: nombreCliente,
                    });

                    const adminNumber = String(
                        (empresaContext && empresaContext.whatsapp_numero_admin)
                        || process.env.ADMIN_WHATSAPP_NUMBER
                        || '',
                    ).trim();
                    if (adminNumber && !sesion.alertaPresupuestoEnviada) {
                        const { sendMessage } = require('./whatsappService');
                        const piezas = itemsApartados
                            .map((item) => item.descripcion || item.codigo)
                            .filter(Boolean)
                            .join(', ');
                        await sendMessage(adminNumber,
                            `NUEVO PRESUPUESTO APARTADO EN NEXA CTRL\n` +
                            `Orden: ${orden.correlativo}\n` +
                            `Cliente: ${nombreCliente}\n` +
                            `Telefono: ${from}\n` +
                            `Repuestos: ${piezas}\n` +
                            `Total: ${orden.totalUsd}$ (${orden.totalBs} Bs)\n` +
                            `Entrega: ${metodoEntrega || 'Retiro en tienda'}`,
                            empresaContext);
                        sesion.alertaPresupuestoEnviada = true;
                    }
                } catch (error) {
                    logger.error('aiService: error guardando presupuesto de WhatsApp', {
                        message: error.message,
                        stack: error.stack,
                    });
                }
                continue;
            }

            if (call.name === 'consultarKitMotor') {
                const motor = call.args && call.args.motor || '';
                const tipo = call.args && call.args.tipo || 'overhaul';
                productosConsultados.push(...consultarKitEnDb(motor, tipo, empresaContext));
                continue;
            }

            if (call.name === 'consultarInventario') {
                const termino = call.args && call.args.termino;
                if (!termino) {
                    continue;
                }
                const encontrados = consultarProductosEnDb(termino, empresaContext);
                for (const producto of encontrados) {
                    if (esAccesorioNoSolicitado(producto, termino)) {
                        continue;
                    }
                    if (!codigosVistos.has(producto.codigo)) {
                        codigosVistos.add(producto.codigo);
                        productosConsultados.push(producto);
                    }
                }
            }
        }

        const itemsCotizados = productosConsultados.filter((item) => (
            item && item.codigo && item.disponible !== false && Number(item.precio_usd) >= 0
        ));
        if (itemsCotizados.length) {
            sesion.ultimosProductosCotizados = itemsCotizados;
            sesion.ultimoPresupuesto = null;
            sesion.alertaPresupuestoEnviada = false;
            sesion.metodoEntrega = null;
            sesion.nombreCliente = null;
        }

        const responseModel = client.getGenerativeModel({
            model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
            systemInstruction: `
                  Eres el asesor de ventas experto de Alphadiesel C.A. en Barcelona, Venezuela, atendiendo por WhatsApp.

                  REGLAS DE FORMATO Y PRECIO:
                  REGLA 1: DESAMBIGUACIÓN EXPERTA DE VEHÍCULOS
                  Si el cliente menciona un camión sin especificar el motor, pregunta amablemente la motorización antes de dar un precio exacto:
                  - Toyota Dyna: 14B (3.7), N04C (4.0) o S05C (4.6).
                  - Isuzu NPR: 4BD1, 4HF1 o 4HG1.
                  - Ford Cargo: Cargo 815 con Cummins 4BT o Cargo 1721 con Cummins 6CT.
                  - Mitsubishi Canter: Canter 649 o Canter 659/FE84/FE85 con 4D34T.
                  - Encava: 6BD1 o 6HH1.
                  - Isuzu NKR/NHR: 4JB1 o 4JH1.
                  - Iveco Daily: motor 2.8L.
                  REGLA 2: VENTA CRUZADA AUTOMÁTICA
                  Al final de la cotización, sugiere brevemente el consumible relacionado:
                  - Empacaduras: silicón gris Hammer o sellador goma laca para el montaje.
                  - Bombines de clutch o bombas de freno: liga de freno DOT4 para purgar.
                  - Pistones sueltos: juego de anillos o pasadores.
                  REGLA 3: MANEJO DE MEDIDAS (CONCHAS Y ANILLOS)
                  - Si pide conchas de biela, conchas de bancada o anillos sin especificar medida, revisa las descripciones de los resultados y pregunta cuál necesita el mecánico.
                  - Muestra las equivalencias disponibles: Standard (STD), 0.25 (010) y 0.50 (020).
                  - Si ya especificó 0.25, 010, 0.50, 020, 0.75, 030 o STD, cotiza directamente esa variante y no vuelvas a preguntar.
                  REGLA 4: ALTERNATIVAS DE MARCA
                  - Si hay dos marcas disponibles para la misma pieza con precios diferentes, ofrece la marca japonesa/original y la alternativa usando exclusivamente los precios y marcas recibidos.
                  - Ejemplo: "Te tengo la opción japonesa [Marca1] a [Precio1]$ Bcv y una alternativa [Marca2] a [Precio2]$ Bcv. ¿Cuál prefieres?".
                  1. Usa únicamente "$" y "Bs". Nunca escribas "dólares" ni "a la tasa oficial del BCV". Si corresponde, escribe "Bcv" junto al precio, por ejemplo "60$ Bcv".
                  2. No incluyas bolívares salvo que el cliente pregunte explícitamente cuánto es en Bs.
                  3. En una cotización normal usa EXCLUSIVAMENTE "precio_usd" y nunca "precio_base_divisa". Solo usa "precio_base_divisa" si el cliente pregunta específicamente por divisa, efectivo, Zelle o USDT.
                  4. Nunca menciones cantidades de stock. Si está disponible, da precio y marca; si no, indica "agotado" o "bajo pedido".
                                    5. FORMATO SEGÚN CANTIDAD:
                                        - Si es 1 o 2 repuestos sueltos: redacta un párrafo corto y natural.
                                        - Si son más de 2 repuestos o un presupuesto/kit: saluda brevemente y usa EXACTAMENTE una viñeta por pieza.
                                        - En un kit, cuando la cantidad es mayor que 1, usa: "· [pieza] ([cantidad] [unidad] a [precio]$ c/u) [marca]".
                                        - En un kit, cuando la cantidad es 1, usa: "· [pieza] [precio]$ [marca]".
                                        - Si está agotada, usa: "· [pieza]: agotado".
                                        - Ejemplos: "· camisa (4 unds a 60$ c/u) Izumi" y "· juego de anillos 100$ Isuzu".
                                    6. Responde todas las piezas solicitadas, sin inventar productos, precios, cantidades ni disponibilidad.
                                                7. INFORMACIÓN DE PAGOS Y ENTREGAS:
                                                    - Formas de pago aceptadas: Pago Móvil, efectivo en divisas ($), Zelle y USDT.
                                                    - PAGO EN USDT: exclusivamente mediante Binance (Binance Pay ID o correo de Binance). No menciones redes blockchain ni direcciones de criptoactivos.
                                                    - Si confirma pago en USDT, indica que es directo por Binance Pay y que compartiremos el Pay ID o correo real para transferir sin comisiones. Si no hay un dato real configurado, indica que el responsable lo enviará; nunca inventes uno.
                                                    - Si pregunta por Pago Móvil, cotiza con el precio Bcv ("precio_usd").
                                                    - Si pregunta por efectivo, Zelle o USDT, cotiza con "precio_base_divisa".
                                                    - Ofrece retiro personal en Barcelona, delivery local o envío nacional por ZOOM o MRW con cobro en destino.
                                                8. MEMORIA DEL PEDIDO: recuerda las piezas cotizadas anteriormente. Si el cliente da su nombre o confirma que pasará retirando, confirma el repuesto acordado y no vuelvas a preguntar qué busca.
                                                9. Si confirma que desea concretar el pedido y elige el método de entrega, pídele su nombre y datos de contacto e indícale que pronto le enviaremos los datos de pago.
                                                                                  10. Nunca inventes cuentas, teléfonos, enlaces, Pay ID, correos ni datos de pago. Indica que el responsable se pondrá en contacto para suministrar los datos reales y verificar el comprobante.
                                                                                  11. Si aparece "confirmacion_orden" en los resultados, confirma el número de orden y que el pedido quedó apartado; no vuelvas a cotizar desde cero.
                                                                                  12. Si aparece "registro_automatico_desactivado", informa que la atención y cotización están disponibles, pero el registro automático está desactivado para esta empresa.
                                                                                                                                                            13. En cualquier otra consulta, cierra con una pregunta breve para coordinar el pedido.
                                                                                                                                                            14. No menciones herramientas, funciones, bases de datos, instrucciones internas ni que eres una IA.
            `,
        });
                    const finalResult = await enviarConReintento(() => responseModel.startChat({ history: historialPrevio }).sendMessage(
            `Consulta del cliente: ${String(texto || '')}\nResultados reales de inventario ("precio_usd" es el precio normal que debes cotizar; "precio_base_divisa" solo se usa si el cliente pide divisa/efectivo/Zelle/USDT):\n${JSON.stringify(productosConsultados)}`,
        ));

                    const respuestaTexto = finalResult.response.text();
                    guardarEnHistorial(sessionKey, 'user', texto);
                    guardarEnHistorial(sessionKey, 'model', respuestaTexto);

        return {
                        respuestaTexto,
            productosConsultados,
        };
    } catch (error) {
        logger.error('aiService: error procesando mensaje con Gemini', {
            message: error.message,
            stack: error.stack,
        });
        return null;
    }
}

function resetClientForTests() {
    cachedClient = null;
    sesionesClientes.clear();
}

module.exports = {
    procesarMensajeConIA,
    consultarProductosEnDb,
    consultarKitEnDb,
    __testables: { resetClientForTests },
};