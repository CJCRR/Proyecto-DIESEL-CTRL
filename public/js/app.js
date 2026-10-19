import { sincronizarVentasPendientes } from './firebase-sync.js?v=20261015-sales1';
import { authFetch, apiFetchJson } from './app-api.js';
import { escapeHtml, showToast } from './app-utils.js';
import { formatNumber, formatAntiguedad } from './format-utils.js';
import { guardarProductoLocal } from './db-local.js';

import {
    carrito, productoSeleccionado, modoDevolucion, actualizarTabla, setModoDevolucion,
    toggleDevolucion, prepararParaAgregar, agregarAlCarrito, eliminarDelCarrito,
    limpiarSeleccion, getVentaSeleccionada, setVentaSeleccionada, recalcularPreciosPorNivel
} from './modules/cart.js';

import {
    registrarVenta, registrarDevolucion, renderVentaSeleccionada,
    cargarHistorialDevoluciones, actualizarSyncPendientes, intentarSincronizar
} from './modules/sales.js';

import { setupSearchModule } from './modules/search.js';
import { initClientesUI, initOfflineUI, initSyncBackupUI, initCustomSelect } from './modules/ui.js';

let vendiendo = false;
let TASA_BCV_POS = 1;
let TASA_BCV_UPDATED_POS = null;
let ventasRecientesCache = [];
let configGeneral = { empresa: {}, descuentos_volumen: [], devolucion: {}, nota: {} };
let lastAutoDescuentoVolumen = null;
let historialModo = 'ventas';
let vendedoresPOS = [];

const CATALOGO_WARM_CACHE_KEY = 'pos_catalogo_warm_at';
const CATALOGO_WARM_INTERVAL_MS = 6 * 60 * 60 * 1000;

const tablaCuerpo = document.getElementById('venta-items-cuerpo');
const btnVender = document.getElementById('btnVender');
if (btnVender) {
    btnVender.dataset.listenerReady = '1';
    btnVender.addEventListener('click', (event) => {
        event.preventDefault();
        void registrarVenta();
    });
}
// Toast container

function setupKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
        // Evitar interferir con combinaciones del navegador o inputs cuando no aplica
        const tag = (e.target && e.target.tagName) || '';
        const isTyping = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || (e.target && e.target.isContentEditable);

        // F2: enfocar búsqueda de producto
        if (e.key === 'F2') {
            e.preventDefault();
            const buscar = document.getElementById('buscar');
            if (buscar) buscar.focus();
            return;
        }

        // F3: enfocar nombre de cliente
        if (e.key === 'F3') {
            e.preventDefault();
            const cli = document.getElementById('v_cliente');
            if (cli) cli.focus();
            return;
        }

        // F9: registrar venta rápida (solo si no hay otro modificador)
        if (e.key === 'F9' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            try {
                if (typeof registrarVenta === 'function') {
                    registrarVenta();
                } else if (window.registrarVenta) {
                    window.registrarVenta();
                }
            } catch (err) {
                console.warn('Error ejecutando atajo F9 registrarVenta', err);
            }
            return;
        }

        // Ctrl+Enter: registrar venta incluso escribiendo en inputs de pago/cliente
        if (e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            try {
                if (typeof registrarVenta === 'function') {
                    registrarVenta();
                } else if (window.registrarVenta) {
                    window.registrarVenta();
                }
            } catch (err) {
                console.warn('Error ejecutando atajo Ctrl+Enter registrarVenta', err);
            }
        }
    });
}

function setTasaUI(tasa, actualizadoEn) {
    TASA_BCV_POS = Number(tasa || 1) || 1;
    if (actualizadoEn) TASA_BCV_UPDATED_POS = actualizadoEn;
    try {
        localStorage.setItem('tasa_bcv', String(TASA_BCV_POS));
        if (TASA_BCV_UPDATED_POS) localStorage.setItem('tasa_bcv_updated', TASA_BCV_UPDATED_POS);
    } catch {}
    const input = document.getElementById('v_tasa');
    if (input) {
        input.value = TASA_BCV_POS.toFixed(2);
        actualizarTabla();
    }
    const kpi = document.getElementById('pv-kpi-tasa');
    if (kpi) kpi.textContent = formatNumber(TASA_BCV_POS, 2);
    const alertEl = document.getElementById('pv-tasa-alert');
    if (alertEl) {
        const diffHrs = TASA_BCV_UPDATED_POS ? (Date.now() - new Date(TASA_BCV_UPDATED_POS).getTime()) / 36e5 : null;
        const show = diffHrs !== null && diffHrs > 8;
        alertEl.classList.toggle('hidden', !show);
        if (show) alertEl.textContent = `Tasa sin actualizar hace ${formatAntiguedad(diffHrs)}`;
    }
}

async function cargarTasaPV() {
    try {
        const j = await apiFetchJson('/admin/ajustes/tasa-bcv');
        setTasaUI(j.tasa_bcv, j.actualizado_en);
    } catch (err) {
        console.warn('No se pudo cargar tasa BCV', err);
    }
}

function precargarTasaCache() {
    try {
        const cached = localStorage.getItem('tasa_bcv');
        const cachedUpdated = localStorage.getItem('tasa_bcv_updated');
        if (cached) setTasaUI(Number(cached), cachedUpdated || null);
    } catch {}
}

// Precarga de catálogo de productos en IndexedDB para búsqueda offline
function scheduleLowPriorityTask(task, delay = 0) {
    const runTask = () => {
        try {
            const result = task();
            if (result && typeof result.catch === 'function') {
                result.catch((err) => console.warn('Tarea diferida con error', err));
            }
        } catch (err) {
            console.warn('No se pudo ejecutar tarea diferida', err);
        }
    };

    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => {
            if (delay > 0) {
                setTimeout(runTask, delay);
            } else {
                runTask();
            }
        }, { timeout: Math.max(1000, delay || 1000) });
        return;
    }

    setTimeout(runTask, delay || 0);
}

function catalogoWarmReciente() {
    try {
        const lastWarm = Number(localStorage.getItem(CATALOGO_WARM_CACHE_KEY) || 0);
        return Number.isFinite(lastWarm) && lastWarm > 0 && (Date.now() - lastWarm) < CATALOGO_WARM_INTERVAL_MS;
    } catch {
        return false;
    }
}

function marcarCatalogoWarm() {
    try {
        localStorage.setItem(CATALOGO_WARM_CACHE_KEY, String(Date.now()));
    } catch {}
}

async function precargarCatalogoProductos({ force = false } = {}) {
    if (!force && catalogoWarmReciente()) {
        return;
    }
    try {
        // Traer hasta ~5000 productos; el backend aplica límite
        const productos = await apiFetchJson('/productos?limit=5000');
        if (Array.isArray(productos) && productos.length) {
            for (const p of productos) {
                if (!p || !p.codigo) continue;
                try {
                    await guardarProductoLocal({
                        codigo: p.codigo,
                        descripcion: p.descripcion,
                        precio_usd: p.precio_usd,
                        stock: p.stock
                    });
                } catch (e) {
                    console.warn('No se pudo cachear producto al precargar', p.codigo, e);
                }
            }
            marcarCatalogoWarm();
            console.log('✅ Catálogo de productos precargado en IndexedDB:', productos.length);
        }
    } catch (err) {
        console.warn('No se pudo precargar catálogo de productos', err);
    }
}

async function cargarConfigGeneral() {
    try {
        const data = await apiFetchJson('/admin/ajustes/config');
        configGeneral = {
            empresa: data.empresa || {},
            descuentos_volumen: data.descuentos_volumen || [],
            devolucion: data.devolucion || {},
            nota: data.nota || {}
        };
        try {
            window.configGeneral = configGeneral;
            window.lastAutoDescuentoVolumen = lastAutoDescuentoVolumen;
        } catch {}
        aplicarTemaEmpresa();
        aplicarEstrategiaPreciosUI();
        aplicarImpuestosPOSUI();
    } catch (err) {
        console.warn('Config general no cargada', err.message);
    }
}

async function cargarVendedoresPOS() {
    const sel = document.getElementById('v_vendedor');
    try {
        const data = await apiFetchJson('/admin/usuarios/vendedores-list');
        vendedoresPOS = Array.isArray(data) ? data : [];
        if (!sel) return;
        const opciones = [''];
        vendedoresPOS.forEach((u) => {
            const nombre = (u.nombre_completo || u.username || '').trim();
            const texto = nombre ? `${escapeHtml(nombre)}` : escapeHtml(u.username || '');
            opciones.push(`<option value="${u.id}">${texto}</option>`);
        });
        sel.innerHTML = opciones.join('');

        const authUser = window.Auth ? window.Auth.getUser() : null;
        if (authUser && authUser.id) {
            const existe = vendedoresPOS.find(u => u.id === authUser.id);
            if (existe) {
                sel.value = String(authUser.id);
            }
        }
    } catch (err) {
        console.warn('No se pudieron cargar vendedores para POS', err);
        if (sel) {
            sel.innerHTML = '<option value="">(Sin vendedores configurados)</option>';
        }
    } finally {
        if (sel) initCustomSelect('v_vendedor');
    }
}

function aplicarTemaEmpresa() {
    if (!configGeneral || !configGeneral.empresa) return;
    const root = document.documentElement;
    const { color_primario, color_secundario, color_acento } = configGeneral.empresa;
    if (color_primario) root.style.setProperty('--brand-primary', color_primario);
    if (color_secundario) root.style.setProperty('--brand-secondary', color_secundario);
    if (color_acento) root.style.setProperty('--brand-accent', color_acento);
}

function aplicarEstrategiaPreciosUI() {
    if (!configGeneral || !configGeneral.empresa) return;

    const empresa = configGeneral.empresa;
    const rawLevels = [
        { key: '1', nombre: empresa.precio1_nombre, pct: empresa.precio1_pct },
        { key: '2', nombre: empresa.precio2_nombre, pct: empresa.precio2_pct },
        { key: '3', nombre: empresa.precio3_nombre, pct: empresa.precio3_pct },
    ];

    const levels = rawLevels
        .map(l => ({
            key: l.key,
            nombre: (l.nombre || '').toString().slice(0, 60),
            pct: Number(l.pct) || 0,
        }))
        .filter(l => l.pct > 0);

    try {
        window.priceLevelsConfig = levels;
        // Flag global para redondeo de niveles de precio a 0/5
        window.priceLevelRoundTo0or5 = !!empresa.precio_redondeo_0_5;
        window.priceLevelRoundThreshold = Number(empresa.precio_redondeo_umbral || 0) || 0;
    } catch {}

    const wrapper = document.getElementById('pv-price-level-wrapper');
    const sel = document.getElementById('pv_nivel_precio');
    const info = document.getElementById('pv_nivel_precio_info');
    if (!wrapper || !sel) return;

    if (!levels.length) {
        wrapper.classList.add('hidden');
        if (info) info.textContent = '';
        try { window.currentPriceLevelKey = 'base'; } catch {}
        return;
    }

    wrapper.classList.remove('hidden');

    const options = ['<option value="base">Base (lista)</option>'];
    levels.forEach(l => {
        const label = l.nombre || `Precio ${l.key}`;
        options.push(`<option value="${l.key}">${escapeHtml(label)} (+${l.pct}% )</option>`);
    });
    sel.innerHTML = options.join('');
    sel.value = 'base';

    const updateInfo = () => {
        const val = sel.value || 'base';
        try { window.currentPriceLevelKey = val; } catch {}
        if (!info) return;
        if (val === 'base') {
            info.textContent = 'Usando precio de lista.';
        } else {
            const lvl = levels.find(l => l.key === val);
            if (lvl) {
                const redondeoActivo = !!empresa.precio_redondeo_0_5;
                info.textContent = `+${lvl.pct}% sobre precio base${redondeoActivo ? ' (redondeado a 0/5)' : ''}`;
            } else {
                info.textContent = '';
            }
        }

        // Recalcular precios de los items ya agregados al carrito
        try {
            recalcularPreciosPorNivel();
        } catch (e) {
            console.warn('No se pudo recalcular precios por nivel', e);
        }
    };

    sel.onchange = updateInfo;
    updateInfo();

    // Aplicar select personalizado tipo POS
    initCustomSelect('pv_nivel_precio');
}

function aplicarImpuestosPOSUI() {
    if (!configGeneral) return;
    const nota = configGeneral.nota || {};
    const ivaCfg = Math.max(0, Math.min(100, Number(nota.iva_pct || 0)));
    const igtfCfg = Math.max(0, Math.min(100, Number(nota.igtf_pct || 0)));

    const ivaToggle = document.getElementById('pv_iva_toggle');
    const igtfToggle = document.getElementById('pv_igtf_toggle');
    const ivaPctLabel = document.getElementById('pv_iva_toggle_pct');
    const igtfPctLabel = document.getElementById('pv_igtf_toggle_pct');

    if (ivaToggle) {
        ivaToggle.checked = ivaCfg > 0;
        if (ivaPctLabel) {
            const pctText = ivaCfg > 0 ? `(${ivaCfg.toFixed(0)}%)` : '';
            ivaPctLabel.textContent = pctText;
        }
        ivaToggle.addEventListener('change', async () => {
            try {
                await syncImpuestosDesdePOS({ ivaEnabled: ivaToggle.checked });
                actualizarTabla();
            } catch (e) {
                console.warn('No se pudo sincronizar/recalcular IVA desde POS', e);
            }
        });
    }

    if (igtfToggle) {
        igtfToggle.checked = igtfCfg > 0;
        if (igtfPctLabel) {
            const pctText = igtfCfg > 0 ? `(${igtfCfg.toFixed(0)}%)` : '';
            igtfPctLabel.textContent = pctText;
        }
        igtfToggle.addEventListener('change', async () => {
            try {
                await syncImpuestosDesdePOS({ igtfEnabled: igtfToggle.checked });
                actualizarTabla();
            } catch (e) {
                console.warn('No se pudo sincronizar/recalcular IGTF desde POS', e);
            }
        });
    }
}

async function syncImpuestosDesdePOS({ ivaEnabled, igtfEnabled } = {}) {
    // Cargar la configuración más reciente, modificar solo la sección de nota
    const data = await apiFetchJson('/admin/ajustes/config');
    const nota = { ...(data.nota || {}) };

    // IVA
    if (typeof ivaEnabled === 'boolean') {
        if (!ivaEnabled) {
            nota.iva_pct = 0;
        } else {
            const currentIva = Number(nota.iva_pct || 0);
            nota.iva_pct = currentIva > 0 ? currentIva : 16; // valor por defecto razonable
        }
    }

    // IGTF
    if (typeof igtfEnabled === 'boolean') {
        if (!igtfEnabled) {
            nota.igtf_pct = 0;
        } else {
            const currentIgtf = Number(nota.igtf_pct || 0);
            nota.igtf_pct = currentIgtf > 0 ? currentIgtf : 3; // típico 3%
        }
    }

    const payload = {
        empresa: data.empresa || {},
        descuentos_volumen: data.descuentos_volumen || [],
        devolucion: data.devolucion || {},
        nota,
    };

    const saved = await apiFetchJson('/admin/ajustes/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });

    // Refrescar configGeneral en esta pestaña con lo que devolvió el backend
    configGeneral = {
        empresa: saved.empresa || {},
        descuentos_volumen: saved.descuentos_volumen || [],
        devolucion: saved.devolucion || {},
        nota: saved.nota || {},
    };
    try { window.configGeneral = configGeneral; } catch {}

    // Actualizar etiqueta IGTF del toggle según el nuevo valor
    try {
        const ivaPctLabel = document.getElementById('pv_iva_toggle_pct');
        const igtfPctLabel = document.getElementById('pv_igtf_toggle_pct');
        if (ivaPctLabel) {
            const ivaPct = Number(configGeneral.nota?.iva_pct || 0);
            ivaPctLabel.textContent = ivaPct > 0 ? `(${ivaPct.toFixed(0)}%)` : '';
        }
        if (igtfPctLabel) {
            const igtfPct = Number(configGeneral.nota?.igtf_pct || 0);
            igtfPctLabel.textContent = igtfPct > 0 ? `(${igtfPct.toFixed(0)}%)` : '';
        }
    } catch (e) {
        console.warn('No se pudo refrescar labels de IVA/IGTF', e);
    }
}

function validarPoliticaDevolucionLocal(venta) {
    const policy = configGeneral?.devolucion || {};
    if (policy.habilitado === false) return 'Las devoluciones están deshabilitadas.';
    if (!venta || !venta.fecha) return null;
    const diasMax = parseInt(policy.dias_max, 10) || 0;
    if (diasMax > 0) {
        const diffDias = (Date.now() - new Date(venta.fecha).getTime()) / 86400000;
        if (diffDias > diasMax) return `La devolución supera el límite de ${diasMax} días.`;
    }
    return null;
}

async function cargarPresupuestoEnPOS(presupuestoId) {
    try {
        const data = await apiFetchJson(`/presupuestos/${encodeURIComponent(presupuestoId)}`);
        const { presupuesto, detalles } = data || {};
        if (!presupuesto) throw new Error('Presupuesto no encontrado');

        const cli = document.getElementById('v_cliente');
        const ced = document.getElementById('v_cedula');
        const tel = document.getElementById('v_telefono');
        const tasaInput = document.getElementById('v_tasa');
        const descInput = document.getElementById('v_desc');
        const refInput = document.getElementById('v_ref');
        const nivelSelect = document.getElementById('pv_nivel_precio');

        if (cli) cli.value = presupuesto.cliente || '';
        if (ced) ced.value = presupuesto.cliente_doc || '';
        if (tel) tel.value = presupuesto.telefono || '';
        if (tasaInput) tasaInput.value = Number(presupuesto.tasa_bcv || 1).toFixed(2);
        if (descInput) descInput.value = String(presupuesto.descuento || 0); // ahora se interpreta como monto en USD
        if (refInput) refInput.value = `PRES-${presupuesto.id}`;

        (carrito.length = 0);
        (detalles || []).forEach(d => {
            const base = (typeof d.precio_base_usd === 'number' && !Number.isNaN(d.precio_base_usd))
                ? Number(d.precio_base_usd)
                : Number(d.precio_usd || 0) || 0;
            const depId = d.deposito_id != null ? Number(d.deposito_id) : null;
            const depNombre = d.deposito_nombre ? String(d.deposito_nombre).trim() : '';
            const depCodigo = d.deposito_codigo ? String(d.deposito_codigo).trim() : depNombre;
            carrito.push({
                codigo: d.codigo,
                descripcion: d.descripcion,
                marca: d.marca || '',
                deposito_id: Number.isFinite(depId) ? depId : null,
                deposito_nombre: depNombre,
                deposito_codigo: depCodigo || null,
                precio_base_usd: base,
                precio_usd: Number(d.precio_usd || 0),
                cantidad: Number(d.cantidad || 0)
            });
        });

        // Ajustar el nivel de precio al usado cuando se emitió el presupuesto
        const nivelGuardado = (presupuesto.nivel_precio || 'base').toString();
        if (nivelSelect) {
            if (Array.from(nivelSelect.options).some(opt => opt.value === nivelGuardado)) {
                nivelSelect.value = nivelGuardado;
            } else {
                nivelSelect.value = 'base';
            }
            try {
                window.currentPriceLevelKey = nivelSelect.value;
            } catch {}
            // Disparar cambio para recalcular precios coherentes con el nivel cargado
            nivelSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }

        setModoDevolucion(false);
        setVentaSeleccionada(null);
        actualizarTabla();
        try {
            const url = new URL(window.location.href);
            url.searchParams.delete('presupuesto');
            window.history.replaceState({}, '', url.toString());
        } catch {}
        showToast('Presupuesto cargado en POS', 'success');
    } catch (err) {
        console.error(err);
        showToast(err.message || 'No se pudo cargar presupuesto', 'error');
    }
}

async function actualizarTasaPV() {
    const val = parseFloat(document.getElementById('v_tasa')?.value || '');

    // Si hay un valor válido en el input, guardar manualmente; si no, actualizar automático
    if (!Number.isNaN(val) && val > 0) {
        try {
            const j = await apiFetchJson('/admin/ajustes/tasa-bcv', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tasa_bcv: val }),
            });
            setTasaUI(j.tasa_bcv ?? val, j.actualizado_en || new Date().toISOString());
            showToast('Tasa guardada', 'success');
        } catch (err) {
            showToast('Error guardando tasa', 'error');
        }
        return;
    }

    // Modo auto-actualizar
    try {
        const j = await apiFetchJson('/admin/ajustes/tasa-bcv/actualizar', { method: 'POST' });
        const tasa = Number(j.tasa_bcv || 0);
        if (tasa > 0) {
            setTasaUI(tasa, j.actualizado_en || new Date().toISOString());
            showToast('Tasa actualizada', 'success');
        }
    } catch (err) {
        showToast('Error actualizando tasa', 'error');
    }
}

// Escuchar eventos de sincronización provenientes de firebase-sync.js
window.addEventListener('sync-status', (evt) => {
    const detail = evt.detail || {};
    const type = detail.type === 'error' ? 'error' : detail.type === 'warn' ? 'info' : 'success';
    if (detail.message) showToast(detail.message, type, 5000);
    const estadoEl = document.getElementById('sync-estado');
    if (estadoEl && detail.message) estadoEl.textContent = detail.message;
    actualizarSyncPendientes();
});

async function cargarVentasRecientes(filter = '') {
    try {
        const params = new URLSearchParams();
        params.set('limit', filter && String(filter).trim() ? '5000' : '200');
        ventasRecientesCache = await apiFetchJson(`/reportes/ventas?${params.toString()}`);
        renderVentasRecientes(filter);
    } catch (err) {
        console.error(err);
        showToast('No se pudieron cargar ventas recientes', 'error');
    }
}

function renderVentasRecientes(filter = '') {
    const cont = document.getElementById('dev-ventas-list');
    if (!cont) return;
    const val = (filter || '').toLowerCase();
    const list = (ventasRecientesCache || []).filter(v => {
        if (!val) return true;
        return (v.cliente || '').toLowerCase().includes(val)
            || (v.referencia || '').toLowerCase().includes(val)
            || (v.nro_nota || '').toLowerCase().includes(val)
            || String(v.id).includes(val);
    }).slice(0, 20);
    if (!list.length) {
        cont.innerHTML = '<div class="text-slate-400">Sin coincidencias</div>';
        return;
    }
    cont.innerHTML = list.map(v => {
        const baseUsd = v.tasa_bcv ? (v.total_bs / v.tasa_bcv) : 0;
        const totalUsd = (v.total_usd_iva != null) ? v.total_usd_iva : baseUsd;
        const ventaNumero = escapeHtml(v.nro_nota || `VENTA-${v.id}`);
        return `<div class="p-3 border rounded-xl bg-white flex items-center justify-between">
            <div>
                <div class="font-semibold text-slate-700">${escapeHtml(v.cliente || 'Sin nombre')}</div>
                <div class="text-[11px] text-slate-500">${ventaNumero} • ${escapeHtml(new Date(v.fecha).toLocaleString())}</div>
                <div class="text-[11px] text-slate-500">Ref: ${escapeHtml(v.referencia || '—')} • ${escapeHtml(v.metodo_pago || '')}</div>
            </div>
            <div class="text-right">
                <div class="font-black text-blue-600">$${formatNumber(totalUsd || 0, 2)}</div>
                <button class="mt-1 px-2 py-1 text-xs bg-rose-500 text-white rounded" data-dev-sel="${v.id}">Seleccionar</button>
            </div>
        </div>`;
    }).join('');
    cont.querySelectorAll('[data-dev-sel]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = parseInt(btn.dataset.devSel, 10);
            if (!Number.isInteger(id)) return;
            cargarVentaParaDevolucion(id);
        });
    });
}

async function cargarVentaParaDevolucion(id) {
    try {
        const { venta, detalles } = await apiFetchJson(`/reportes/ventas/${id}`);
        setVentaSeleccionada(venta);
        carrito.length = 0;
        (detalles || []).forEach(d => {
            carrito.push({
                codigo: d.codigo,
                descripcion: d.descripcion,
                precio_usd: d.precio_usd || 0,
                cantidad: d.cantidad,
                maxCantidad: d.cantidad,
                subtotal_bs: d.subtotal_bs || 0
            });
        });
        // Prellenar datos de cabecera con la venta original
        const cli = document.getElementById('v_cliente');
        const ced = document.getElementById('v_cedula');
        const tel = document.getElementById('v_telefono');
        const vend = document.getElementById('v_vendedor');
        if (cli) cli.value = venta?.cliente || '';
        if (ced) ced.value = venta?.cedula || '';
        if (tel) tel.value = venta?.telefono || '';
        if (vend) vend.value = venta?.vendedor || '';
        cargarHistorialDevoluciones(venta?.cliente || '', venta?.cedula || '');
        renderVentaSeleccionada();
        actualizarTabla();
    } catch (err) {
        console.error(err);
        showToast(err.message || 'Error cargando venta', 'error');
    }
}

async function registrarPresupuesto() {
    if (vendiendo || carrito.length === 0) return;
    const cliente = document.getElementById('v_cliente').value.trim();
    const cedula = document.getElementById('v_cedula') ? document.getElementById('v_cedula').value.trim() : '';
    const telefono = document.getElementById('v_telefono') ? document.getElementById('v_telefono').value.trim() : '';
    const tasa = parseFloat(document.getElementById('v_tasa').value);
    const descuento = parseFloat(document.getElementById('v_desc') ? document.getElementById('v_desc').value : 0) || 0;
    const notas = document.getElementById('v_ref') ? document.getElementById('v_ref').value.trim() : '';
    const metodoPago = document.getElementById('v_metodo')?.value || '';
    let nivelPrecio = 'base';
    try {
        if (window.currentPriceLevelKey) nivelPrecio = String(window.currentPriceLevelKey);
    } catch {}

    if (!cliente) { showToast('Ingrese el nombre del cliente', 'error'); return; }
    if (!tasa || isNaN(tasa) || tasa <= 0) { showToast('Ingrese una tasa válida', 'error'); return; }

    // Enviar también el precio_usd actual de cada ítem para que el presupuesto
    // respete el nivel de precio seleccionado en el POS
    const items = carrito.map(item => {
        const payload = {
            codigo: item.codigo,
            cantidad: item.cantidad,
            precio_usd: typeof item.precio_usd === 'number' ? item.precio_usd : Number(item.precio_usd || 0) || 0,
        };
        if (item.deposito_id != null) {
            payload.deposito_id = item.deposito_id;
        }
        return payload;
    });

    // Abrir ventana de nota inmediatamente para mantener el gesto del usuario
    try {
        const notaVentana = window.open('', '_blank');
        if (notaVentana) {
            imprimirNotaLocal._ventana = notaVentana;
            try { notaVentana.document.write('<p style="font-family: sans-serif; padding: 1rem;">Generando nota...</p>'); notaVentana.document.close(); } catch(e){}
        }
    } catch (e) {
        // ignore
    }

    vendiendo = true;
    try {
        const res = await apiFetchJson('/presupuestos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items, cliente, cedula, telefono, tasa_bcv: tasa, descuento, notas, metodo_pago: metodoPago, nivel_precio: nivelPrecio })
        });
        showToast('Presupuesto guardado', 'success');
        finalizarVentaUI();
        if (window.limpiarBackup) window.limpiarBackup();
        if (res && res.presupuestoId) {
            const notaUrl = `/presupuestos/nota/${encodeURIComponent(res.presupuestoId)}`;
            // Si abrimos una ventana al inicio para evitar popup blockers, reutilizarla
            const win = (imprimirNotaLocal._ventana && !imprimirNotaLocal._ventana.closed) ? imprimirNotaLocal._ventana : null;
            if (win) {
                try { win.location.href = notaUrl; } catch (e) { window.open(notaUrl, '_blank'); }
            } else {
                window.open(notaUrl, '_blank');
            }
        }
    } catch (err) {
        showToast(err.message || 'Error guardando presupuesto', 'error');
    } finally {
        vendiendo = false;
    }
}

// --- FUNCIÓN DE IMPRESIÓN OFFLINE (GENERACIÓN LOCAL) ---
async function ensureNotaTemplateLoaded() {
    // Detectar layout desde config local
    let layout = 'compact';
    try {
        const cached = localStorage.getItem('nota_config');
        if (cached) {
            const parsed = JSON.parse(cached);
            if (parsed && parsed.layout) layout = parsed.layout;
        }
    } catch {}
    const targetId = layout === 'standard' ? 'nota-template-lib-std' : 'nota-template-lib-compact';
    const targetSrc = layout === 'standard' ? '/shared/nota-template.js' : '/shared/nota-template-compact.js';
    if (window.NotaTemplate && window.NotaTemplate.layout === layout && typeof window.NotaTemplate.buildNotaHTML === 'function') return;
    await new Promise((resolve, reject) => {
        const existing = document.getElementById(targetId);
        if (existing) {
            existing.remove();
        }
        const s = document.createElement('script');
        s.id = targetId;
        s.src = targetSrc;
        const timeout = setTimeout(() => reject(new Error('Tiempo agotado cargando la plantilla de nota')), 5000);
        s.onload = () => {
            clearTimeout(timeout);
            if (window.NotaTemplate && window.NotaTemplate.layout === layout && typeof window.NotaTemplate.buildNotaHTML === 'function') {
                resolve();
            } else {
                reject(new Error('La plantilla de nota no pudo inicializarse'));
            }
        };
        s.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('No se pudo cargar la plantilla de nota'));
        };
        document.head.appendChild(s);
    });
}

async function imprimirNotaLocal(venta) {
    // Si se pasa una ventana ya abierta, escribir en ella; si no, abrir nueva.
    await ensureNotaTemplateLoaded();
    const html = await window.NotaTemplate.buildNotaHTML({ venta });
    const ventana = (imprimirNotaLocal._ventana && !imprimirNotaLocal._ventana.closed) ? imprimirNotaLocal._ventana : window.open('', '_blank');
    if (!ventana) throw new Error('No se pudo abrir ventana para la nota (popup bloqueado)');
    ventana.document.open();
    ventana.document.write(html);
    ventana.document.close();
}

// Exponer impresión y validación de política para que sales.js las reutilice
window.imprimirNotaLocal = imprimirNotaLocal;
window.validarPoliticaDevolucionLocal = validarPoliticaDevolucionLocal;

// --- INTENTAR SINCRONIZACIÓN CADA 30 SEGUNDOS ---
document.addEventListener('DOMContentLoaded', () => {
        // --- Restaurar estado de carrito y formulario si existe backup local ---
        try {
            const backup = JSON.parse(localStorage.getItem('carrito_backup_v2') || '{}');
            if (backup && Array.isArray(backup.carrito) && backup.carrito.length > 0) {
                carrito.length = 0;
                backup.carrito.forEach(item => carrito.push(item));
                actualizarTabla();
            }
            if (backup.form) {
                if (backup.form.v_cliente) document.getElementById('v_cliente').value = backup.form.v_cliente;
                if (backup.form.v_cedula && document.getElementById('v_cedula')) document.getElementById('v_cedula').value = backup.form.v_cedula;
                if (backup.form.v_telefono && document.getElementById('v_telefono')) document.getElementById('v_telefono').value = backup.form.v_telefono;
                if (backup.form.v_desc && document.getElementById('v_desc')) document.getElementById('v_desc').value = backup.form.v_desc;
                if (backup.form.v_ref && document.getElementById('v_ref')) document.getElementById('v_ref').value = backup.form.v_ref;
            }
        } catch {}

        // Guardar automáticamente el estado antes de recargar/cerrar
        window.addEventListener('beforeunload', () => {
            try {
                const form = {
                    v_cliente: document.getElementById('v_cliente')?.value || '',
                    v_cedula: document.getElementById('v_cedula')?.value || '',
                    v_telefono: document.getElementById('v_telefono')?.value || '',
                    v_desc: document.getElementById('v_desc')?.value || '',
                    v_ref: document.getElementById('v_ref')?.value || ''
                };
                localStorage.setItem('carrito_backup_v2', JSON.stringify({ carrito, form }));
            } catch {}
        });

        // Limpiar backup al finalizar venta o presupuesto
        const limpiarBackup = () => { try { localStorage.removeItem('carrito_backup_v2'); } catch {} };
        window.limpiarBackup = limpiarBackup;

        // Limpiar cola legacy de ventas en localStorage (migrado a IndexedDB)
        try { localStorage.removeItem('ventas_pendientes'); } catch {}
    
    // Esperar a que auth-guard confirme la sesión antes de las primeras llamadas
    // a la API (evita 401 "No autorizado" por carrera al arrancar).
    const authReady = window.__authReady || Promise.resolve(null);
    void authReady.then(() => {
    initOfflineUI();
    void cargarConfigGeneral();
    void cargarVendedoresPOS();
    actualizarSyncPendientes();
    precargarTasaCache();
    void cargarTasaPV();

    // Diferir cargas no críticas para que el POS quede usable antes en móvil.
    scheduleLowPriorityTask(() => actualizarHistorial(), 250);
    scheduleLowPriorityTask(() => {
        if (navigator.onLine) {
            return precargarCatalogoProductos();
        }
        return null;
    }, 1200);
    });

    const presId = new URLSearchParams(window.location.search).get('presupuesto');
    if (presId) cargarPresupuestoEnPOS(presId);
    
    // Fallback de sincronización periódica SOLO si no hay Background Sync
    if (navigator.onLine && !('SyncManager' in window)) {
        sincronizarVentasPendientes();
        setInterval(() => {
            if (navigator.onLine) sincronizarVentasPendientes();
        }, 30000);
    }
    const vendFiltrar = document.getElementById('vend-filtrar');
    if (vendFiltrar) vendFiltrar.addEventListener('click', cargarVendedores);

    const btnPvActualizar = document.getElementById('btn-pv-actualizar-tasa');
    if (btnPvActualizar) {
        btnPvActualizar.addEventListener('click', actualizarTasaPV);
    }

    const btnTabVenta = document.getElementById('btn-tab-venta');
    const btnTabDev = document.getElementById('btn-tab-devolucion');
    if (btnTabVenta) btnTabVenta.addEventListener('click', () => setModoDevolucion(false));
    if (btnTabDev) btnTabDev.addEventListener('click', () => setModoDevolucion(true));
    const btnDevBuscar = document.getElementById('btn-dev-buscar');
    const inpDevBuscar = document.getElementById('dev-buscar-id');
    if (btnDevBuscar && inpDevBuscar) {
        btnDevBuscar.addEventListener('click', () => cargarVentasRecientes(inpDevBuscar.value));
        inpDevBuscar.addEventListener('keyup', (e) => { if (e.key === 'Enter') cargarVentasRecientes(inpDevBuscar.value); });
    }
    const btnDevRecientes = document.getElementById('btn-dev-recientes');
    if (btnDevRecientes) btnDevRecientes.addEventListener('click', () => cargarVentasRecientes());

    const btnToggleDev = document.getElementById('btn-toggle-devolucion');
    if (btnToggleDev) btnToggleDev.addEventListener('click', () => toggleDevolucion());

    // En localhost desactivamos el SW para evitar cache stale y ruido de consola.
    if ('serviceWorker' in navigator) {
        const isLocalhost = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

        if (isLocalhost) {
            navigator.serviceWorker.getRegistrations()
                .then((registrations) => Promise.all(registrations.map((registration) => registration.unregister())))
                .catch(() => {});

            if ('caches' in window) {
                caches.keys()
                    .then((keys) => Promise.all(keys
                        .filter((key) => key.startsWith('diesel-ctrl-'))
                        .map((key) => caches.delete(key))))
                    .catch(() => {});
            }
        } else {
            navigator.serviceWorker.register('/service-worker.js')
                .then(() => console.log('✅ Service Worker activo'))
                .catch(err => console.error('❌ Error SW:', err));
        }
    }

    // Toggle UI para ventas a crédito (acordeón por método o checkbox)
    const selMetodo = document.getElementById('v_metodo');
    const metodoWrapper = document.getElementById('v-metodo-wrapper');
    const inputRef = document.getElementById('v_ref');
    const panelCredito = document.getElementById('panel-credito');
    const syncCreditoUI = () => {
        const active = (selMetodo?.value === 'credito');
        if (inputRef) {
            inputRef.disabled = !!active;
            if (active) inputRef.value = '';
        }
        if (panelCredito) {
            panelCredito.classList.toggle('hidden', !active);
        }
    };
    if (selMetodo) {
        const syncMetodoAlertState = () => {
            if (metodoWrapper) {
                metodoWrapper.dataset.alert = selMetodo.value ? 'off' : 'on';
            }
        };
        selMetodo.addEventListener('change', () => {
            syncCreditoUI();
            syncMetodoAlertState();
        });
        // Select personalizado para método de pago
        initCustomSelect('v_metodo');
        syncMetodoAlertState();
    }
    syncCreditoUI();
    window.syncCreditoUI = syncCreditoUI;

    initClientesUI();

    initSyncBackupUI();

    // Prefill tasa desde backend/config o localStorage
    (async () => {
        try {
            const j = await apiFetchJson('/admin/ajustes/tasa-bcv');
            const input = document.getElementById('v_tasa');
            if (input && j && j.tasa_bcv) input.value = Number(j.tasa_bcv).toFixed(2);
        } catch {}
        try {
            const ls = localStorage.getItem('tasa_bcv');
            if (ls) {
                const input = document.getElementById('v_tasa');
                if (input) input.value = Number(ls).toFixed(2);
            }
        } catch {}
    })();

    // Escuchar cambios desde el dashboard (otra pestaña)
    window.addEventListener('storage', (e) => {
        if (e.key === 'tasa_bcv_updated') {
            const val = parseFloat(e.newValue);
            if (!isNaN(val) && val > 0) {
                const input = document.getElementById('v_tasa');
                if (input) { input.value = val.toFixed(2); actualizarTabla(); }
            }
        }
    });

    // Inicializar módulo de búsqueda de productos (modules/search.js)
    const buscarInput = document.getElementById('buscar');
    const resultadosUL = document.getElementById('resultados');
    if (buscarInput && resultadosUL) {
        setupSearchModule({
            buscarInput,
            resultadosUL,
            prepararParaAgregar,
            apiFetchJson,
            showToast,
            escapeHtml
        });
    }

    const cantidadInput = document.getElementById('v_cantidad');
    if (cantidadInput) {
        cantidadInput.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            agregarAlCarrito();
        });
    }

    setModoDevolucion(false);
    cargarVentasRecientes();

    const histTabGroup = document.querySelector('.hist-tab-group');
    document.querySelectorAll('.hist-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            historialModo = btn.dataset.hist || 'ventas';
            document.querySelectorAll('.hist-btn').forEach(b => {
                b.classList.remove('active-tab');
                b.classList.add('text-slate-500');
            });
            btn.classList.add('active-tab');
            btn.classList.remove('text-slate-500');

            if (histTabGroup) {
                histTabGroup.classList.toggle('hist-tab-group--pres', historialModo === 'presupuestos');
            }

            actualizarHistorial();
        });
    });
    const btnDefault = document.querySelector('.hist-btn[data-hist="ventas"]');
    if (btnDefault) btnDefault.click();

    // Atajos de teclado del POS (F2 búsqueda, F3 cliente, F9 / Ctrl+Enter vender)
    setupKeyboardShortcuts();

    // Tour guiado del POS
    if (window.GuidedTour) {
        const steps = [
            {
                selector: '#buscar',
                title: 'Buscar producto',
                text: 'Escribe el código o parte de la descripción y usa Enter o clic para agregar al carrito. También puedes presionar F2 para venir directo aquí.',
                placement: 'bottom',
            },
            {
                selector: '#v_cantidad',
                title: 'Cantidad a vender',
                text: 'Define cuántas unidades quieres agregar antes de presionar el botón Agregar.',
                placement: 'bottom',
            },
            {
                selector: '#venta-items-cuerpo',
                title: 'Carrito de productos',
                text: 'Aquí ves el detalle de la venta actual: código, descripción, cantidad y subtotal por ítem. Desde aquí también puedes eliminar líneas.',
                placement: 'top',
            },
            {
                selector: '#v_cliente',
                title: 'Datos del cliente',
                text: 'Busca un cliente existente o escribe uno nuevo. F3 te lleva directo a este campo. También puedes guardar rápidamente un nuevo cliente con el botón de la derecha.',
                placement: 'right',
            },
            {
                selector: '#v_tasa',
                title: 'Tasa BS/USD',
                text: 'Aquí ves y actualizas la tasa del día. Afecta todos los totales en bolívares. Si la tasa tiene muchas horas sin actualizar, el sistema te avisa en amarillo.',
                placement: 'right',
            },
            {
                selector: '#pos-pago-detalle',
                title: 'Descuento, método de pago y referencia',
                text: 'En esta fila defines el descuento en dólares, eliges el método de pago (efectivo, transferencia, crédito, etc.) y colocas la referencia cuando aplica.',
                placement: 'top',
                onEnter: () => {
                    try { setModoDevolucion(false); } catch {}
                },
            },
            {
                selector: '#panel-credito',
                title: 'Ventas a crédito',
                text: 'Si eliges el método "Crédito" se abre este bloque donde defines los días de plazo o una fecha de vencimiento específica para la deuda.',
                placement: 'top',
                onEnter: () => {
                    try { setModoDevolucion(false); } catch {}
                    const sel = document.getElementById('v_metodo');
                    if (sel) {
                        sel.value = 'credito';
                        if (window.syncCreditoUI) window.syncCreditoUI();
                    }
                },
            },
            {
                selector: '#panel-devolucion',
                title: 'Devoluciones de ventas',
                text: 'Desde aquí puedes buscar una venta ya registrada para hacer una devolución parcial o total, indicando un motivo opcional.',
                placement: 'top',
                onEnter: () => {
                    try { setModoDevolucion(true); } catch {}
                },
            },
            {
                selector: '#pos-totales-cta',
                title: 'Totales y registro de venta',
                text: 'Revisa el resumen de subtotal, impuestos y total a pagar. Cuando todo esté listo, presiona "Registrar venta" (o usa F9 / Ctrl+Enter) para generar la nota.',
                placement: 'top',
                onEnter: () => {
                    try { setModoDevolucion(false); } catch {}
                },
            },
        ];

        const tourId = 'pos_v1';
        const startTour = (force = false) => {
            window.GuidedTour.start({
                id: tourId,
                steps,
                autoStart: !force,
            });
        };

        const btnPosTour = document.getElementById('btnPosTour');
        if (btnPosTour) {
            btnPosTour.addEventListener('click', () => {
                // Permitir reabrir aunque ya lo haya visto
                if (window.GuidedTour.reset && window.GuidedTour.hasSeen && window.GuidedTour.hasSeen(tourId)) {
                    window.GuidedTour.reset(tourId);
                }
                startTour(true);
            });
        }

        // Lanzar automáticamente solo la primera vez que entra al POS
        startTour(false);
    }
});

function finalizarVentaUI() {
    carrito.length = 0;
    actualizarTabla();
    document.getElementById('v_cliente').value = '';
    const vendedorEl = document.getElementById('v_vendedor');
    if (vendedorEl) {
        const authUser = window.Auth ? window.Auth.getUser() : null;
        const authUserId = authUser && authUser.id != null ? String(authUser.id) : '';
        const tieneAuthUser = authUserId && Array.from(vendedorEl.options).some((opt) => opt.value === authUserId);
        if (tieneAuthUser) {
            vendedorEl.value = authUserId;
        } else if (vendedorEl.options.length) {
            vendedorEl.selectedIndex = 0;
        } else {
            vendedorEl.value = '';
        }
        vendedorEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (document.getElementById('v_cedula')) document.getElementById('v_cedula').value = '';
    if (document.getElementById('v_telefono')) document.getElementById('v_telefono').value = '';
    if (document.getElementById('v_desc')) document.getElementById('v_desc').value = '';
    if (document.getElementById('v_ref')) document.getElementById('v_ref').value = '';
    const metodoEl = document.getElementById('v_metodo');
    if (metodoEl) {
        metodoEl.value = '';
        metodoEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (document.getElementById('v_dias')) document.getElementById('v_dias').value = '21';
    if (document.getElementById('v_fecha_venc')) document.getElementById('v_fecha_venc').value = '';
    const devRef = document.getElementById('dev-venta-ref');
    const devMot = document.getElementById('dev-motivo');
    if (devRef) devRef.value = '';
    if (devMot) devMot.value = '';
    setVentaSeleccionada(null);
    renderVentaSeleccionada();
    setModoDevolucion(false);
    if (window.syncCreditoUI) window.syncCreditoUI();
    if (typeof window !== 'undefined') {
        window.lastAutoDescuentoVolumen = 0;
    }
    vendiendo = false;
    btnVender.disabled = false;
    actualizarHistorial();
    if (window.limpiarBackup) window.limpiarBackup();
}

// --- ADMINISTRACIÓN DE PRODUCTOS ---
function crearProducto() {
    const body = {
        codigo: document.getElementById('i_codigo').value.trim(),
		descripcion: document.getElementById('i_desc').value.trim().toUpperCase(),
        precio_usd: parseFloat(document.getElementById('i_precio').value),
        costo_usd: parseFloat(document.getElementById('i_costo').value) || 0,
        stock: parseInt(document.getElementById('i_stock').value) || 0
    };

    if (!body.codigo || !body.descripcion || isNaN(body.precio_usd)) {
            showToast('Complete todos los campos del producto.', 'error');
            return;
    }

    apiFetchJson('/admin/productos', {
        method: 'POST',
        headers: { 
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    })
    .then(d => {
        if(d.error) throw new Error(d.error);
        showToast('✅ Producto registrado', 'success');
        document.getElementById('i_codigo').value = '';
        document.getElementById('i_desc').value = '';
        document.getElementById('i_precio').value = '';
        if (document.getElementById('i_costo')) document.getElementById('i_costo').value = '';
        document.getElementById('i_stock').value = '';
    })
    .catch(err => showToast('Error: ' + err.message, 'error'));
}

function ajustarStock() {
    const body = {
        codigo: document.getElementById('a_codigo').value.trim(),
        diferencia: parseInt(document.getElementById('a_diff').value),
        motivo: document.getElementById('a_motivo').value
    };

    if (!body.codigo || isNaN(body.diferencia)) {
            showToast('Ingrese el código y la cantidad a ajustar.', 'error');
            return;
    }

    apiFetchJson('/admin/ajustes', {
        method: 'POST',
        headers: { 
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    })
    .then(d => {
        if(d.error) throw new Error(d.error);
        showToast('✅ Stock actualizado', 'success');
        document.getElementById('a_codigo').value = '';
        document.getElementById('a_diff').value = '';
    })
    .catch(err => showToast('Error: ' + err.message, 'error'));
}

function switchAdminTab(tab) {
    const pCrear = document.getElementById('panel-crear');
    const pAjuste = document.getElementById('panel-ajuste');
    const bCrear = document.getElementById('btn-tab-crear');
    const bAjuste = document.getElementById('btn-tab-ajuste');

    if(tab === 'crear') {
        pCrear.classList.remove('hidden'); pAjuste.classList.add('hidden');
        bCrear.classList.add('active-tab'); bAjuste.classList.remove('active-tab'); bAjuste.classList.add('text-slate-400');
    } else {
        pCrear.classList.add('hidden'); pAjuste.classList.remove('hidden');
        bAjuste.classList.add('active-tab'); bCrear.classList.remove('active-tab'); bCrear.classList.add('text-slate-400');
    }
}

// --- REPORTES ---
async function actualizarHistorial() {
    const cont = document.getElementById('historial');
    if (!cont) return;
    cont.innerHTML = '<div class="text-slate-400 text-xs">Cargando movimientos...</div>';
    try {
        const [ventasRes, devRes, presRes] = await Promise.allSettled([
            apiFetchJson('/reportes/ventas'),
            apiFetchJson('/devoluciones/historial?limit=20'),
            apiFetchJson('/presupuestos?limit=20')
        ]);
        const ventas = ventasRes.status === 'fulfilled' ? ventasRes.value : [];
        const devoluciones = devRes.status === 'fulfilled' ? devRes.value : [];
        const presupuestos = presRes.status === 'fulfilled' ? presRes.value : [];

        let movimientos = [];
        if (historialModo === 'ventas') {
            movimientos = [
                ...(ventas || []).map(v => ({ tipo: 'VENTA', ...v })),
                ...(devoluciones || []).map(d => ({ tipo: 'DEV', ...d }))
            ];
            movimientos = movimientos.sort((a, b) => new Date(b.fecha) - new Date(a.fecha)).slice(0, 5);
        }
        if (historialModo === 'presupuestos') {
            movimientos = (presupuestos || []).map(p => ({ tipo: 'PRES', ...p }));
            movimientos = movimientos.sort((a, b) => new Date(b.fecha) - new Date(a.fecha)).slice(0, 5);
        }

        cont.innerHTML = '';
        if (!movimientos.length) {
            cont.innerHTML = '<div class="text-slate-400 text-xs">Sin movimientos.</div>';
            return;
        }

        movimientos.forEach(mov => {
            const isDev = mov.tipo === 'DEV';
            const isPres = mov.tipo === 'PRES';
            const fechaTxt = new Date(mov.fecha).toLocaleString();
            const tasa = Number(mov.tasa_bcv || mov.tasa || 0) || null;
            const baseBs = Number(mov.total_bs || 0);
            const baseUsd = mov.total_usd != null
                ? Number(mov.total_usd)
                : (tasa ? baseBs / tasa : 0);
            const rawBs = (!isDev && !isPres && mov.total_bs_iva != null)
                ? Number(mov.total_bs_iva)
                : baseBs;
            const rawUsd = (!isDev && !isPres && mov.total_usd_iva != null)
                ? Number(mov.total_usd_iva)
                : baseUsd && tasa ? (baseBs / tasa) : baseUsd;
            const totalBs = isDev ? -Math.abs(rawBs) : rawBs;
            const totalUsd = isDev ? -Math.abs(rawUsd) : rawUsd;
            const cliente = escapeHtml(mov.cliente || mov.cliente_nombre || 'Sin nombre');
            const cedula = escapeHtml(mov.cedula || mov.cliente_doc || '');
            const telefono = escapeHtml(mov.telefono || '');
            const referencia = escapeHtml(mov.referencia || '');
            const vendedor = escapeHtml(mov.vendedor || '');
            const metodo = escapeHtml(mov.metodo_pago || (isDev ? 'DEVOLUCIÓN' : isPres ? 'PRESUPUESTO' : ''));
            const badge = isPres
                ? '<span class="px-2 py-1 rounded-full text-[10px] font-bold bg-sky-100 text-sky-700">Presupuesto</span>'
                : `<span class="px-2 py-1 rounded-full text-[10px] font-bold ${isDev ? 'bg-rose-100 text-rose-600' : 'bg-emerald-100 text-emerald-700'}">${isDev ? 'Devolución' : 'Venta'}</span>`;
            const div = document.createElement('div');
            const clickable = (isPres || (!isDev && mov.id));
            div.className = `group p-3 border rounded-xl flex justify-between items-center text-xs ${clickable ? 'hover:border-blue-200 hover:bg-blue-50 cursor-pointer' : 'cursor-default bg-white'}`;
            if (clickable && isPres) div.onclick = () => window.location.href = `/pos?presupuesto=${mov.id}`;
            if (clickable && !isPres && !isDev) div.onclick = () => window.open(`/nota/${mov.id}`, '_blank');
            div.innerHTML = `
                <div class="flex flex-col">
                    <div class="flex items-center gap-2">
                        ${badge}
                        <span class="font-black text-slate-700 uppercase">${cliente}</span>
                    </div>
                    ${(cedula || telefono) ? `<span class="text-[9px] text-slate-400 font-mono">${cedula ? `ID: ${cedula}` : ''}${cedula && telefono ? ' | ' : ''}${telefono ? `Tel: ${telefono}` : ''}</span>` : ''}
                    <span class="text-[9px] text-slate-400 font-mono">${fechaTxt}</span>
                    ${vendedor ? `<span class="text-[9px] text-slate-400 font-mono">Vend: ${vendedor}</span>` : ''}
                    <span class="text-[9px] text-slate-400 font-mono mt-1">${isDev ? '' : isPres ? '' : `Tasa: ${formatNumber(tasa || 0, 2)} | `}Método: ${metodo}${referencia ? ` | Ref: ${referencia}` : ''}</span>
                </div>
                <div class="text-right">
                    <span class="font-black ${isDev ? 'text-rose-600' : 'text-blue-600'} block">${totalUsd < 0 ? '-' : ''}$${formatNumber(Math.abs(totalUsd), 2)}</span>
                    <span class="text-[10px] text-slate-500 block">${totalBs < 0 ? '-' : ''}${formatNumber(Math.abs(totalBs), 2)} Bs</span>
                    <span class="text-[8px] text-slate-400 font-bold uppercase">${isPres ? 'Usar en POS' : isDev ? 'Devolución registrada' : 'Ver Nota'}${!isDev && !isPres ? ' <i class="fas fa-external-link-alt ml-1"></i>' : ''}</span>
                </div>
            `;
            cont.appendChild(div);
        });
    } catch (err) {
        console.error(err);
        cont.innerHTML = '<div class="text-rose-600 text-xs">No se pudo cargar historial.</div>';
    }
}

// (Inicialización manejada más arriba en el archivo.)

// Exponer funciones al scope global para que los atributos inline onclick funcionen
// (cuando se carga `app.js` como módulo, las funciones no quedan en `window` automáticamente).
window.registrarVenta = registrarVenta;
window.registrarPresupuesto = registrarPresupuesto;
window.switchAdminTab = switchAdminTab;
window.crearProducto = crearProducto;
window.ajustarStock = ajustarStock;
window.finalizarVentaUI = finalizarVentaUI;
window.actualizarHistorial = actualizarHistorial;
window.cargarVentasRecientes = cargarVentasRecientes;
// Funciones de carrito ya se exponen desde modules/cart.js