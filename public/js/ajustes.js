import { borrarClientesFirebaseTodos, borrarVentasFirebaseTodas, borrarProductosFirebaseTodos } from './firebase-sync.js';
import { showToast } from './app-utils.js';
import { formatNumber } from './format-utils.js';
import { apiFetchJson } from './app-api.js';
import { initCustomSelect } from './modules/ui.js';

let configCache = { empresa: {}, descuentos_volumen: [], devolucion: {}, nota: {} };

const PLAN_OPTIONS = [
    { key: 'mensual', title: 'Mensual', monthlyUsd: 25, totalUsd: 25, months: 1, subtitle: 'Pago mensual de $25 USD por mes.' },
    { key: 'trimestral', title: 'Trimestral', monthlyUsd: 20, totalUsd: 60, months: 3, subtitle: 'Pago trimestral de $20 USD por mes (total $60 USD).' },
];

let configBcvRate = 1;
let selectedPlanKey = null;
let currentPlanEmpresa = null;

// Estado para depósitos
let depositosCache = [];
let depositoEditId = null;

// Referencias para el modal de borrado total (zona de riesgo)
let modalPurge = null;
let purgeInput = null;
let purgeCancelar = null;
let purgeConfirmar = null;

function formatFechaCorta(iso) {
    if (!iso) return '—';
    // Si viene en formato fecha simple YYYY-MM-DD, construir fecha local para evitar desfase por zona horaria
    const simpleMatch = /^\d{4}-\d{2}-\d{2}$/.test(String(iso));
    const d = simpleMatch
        ? (() => {
            const [y, m, day] = String(iso).split('-').map(Number);
            return new Date(y, m - 1, day);
        })()
        : new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10) || '—';
    try {
        return d.toLocaleDateString('es-VE', { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
        return d.toISOString().slice(0, 10);
    }
}

function parseFechaLocal(iso) {
    if (!iso) return null;
    const simpleMatch = /^\d{4}-\d{2}-\d{2}$/.test(String(iso));
    const d = simpleMatch
        ? (() => {
            const [y, m, day] = String(iso).split('-').map(Number);
            return new Date(y, m - 1, day);
        })()
        : new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    d.setHours(0, 0, 0, 0);
    return d;
}

function diasHasta(iso) {
    if (!iso) return null;
    const d = parseFechaLocal(iso);
    if (!d) return null;
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);
    const diffMs = d.getTime() - hoy.getTime();
    return Math.round(diffMs / (1000 * 60 * 60 * 24));
}

function getPlanOptionByKey(key) {
    return PLAN_OPTIONS.find((option) => option.key === key) || null;
}

function getPlanKeyFromEmpresa(planName) {
    const name = String(planName || '').toLowerCase();
    if (name.includes('trimestral')) return 'trimestral';
    if (name.includes('mensual')) return 'mensual';
    return null;
}

function formatUsd(value) {
    return `$${formatNumber(Number(value) || 0, 2)}`;
}

function computeBsAmount(usd) {
    const amount = Number(usd);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    return amount * Number(configBcvRate || 1);
}

function formatBs(value) {
    if (value == null || Number.isNaN(Number(value))) return '—';
    return `Bs ${formatNumber(Number(value), 2)}`;
}

async function loadTasaBcv() {
    try {
        // Usar el endpoint admin para leer la misma tasa que configuran Dashboard/POS
        const data = await apiFetchJson('/admin/ajustes/tasa-bcv');
        configBcvRate = Number(data?.tasa_bcv) || 1;
    } catch (err) {
        configBcvRate = 1;
    }
}

function renderPlanSelection() {
    const cardsList = document.getElementById('plan_cards_list');
    const selectionHelp = document.getElementById('plan_selection_help');
    const errorEl = document.getElementById('plan_selection_error');
    if (!cardsList) return;

    cardsList.innerHTML = PLAN_OPTIONS.map((option) => {
        const active = selectedPlanKey === option.key;
        const isQuarterly = option.key === 'trimestral';
        const badgeText = isQuarterly ? 'Ahorra $15' : 'Pago flexible';
        const badgeClass = isQuarterly
            ? 'bg-emerald-100 text-emerald-700 border-emerald-200'
            : 'bg-sky-100 text-sky-700 border-sky-200';
        const iconClass = isQuarterly ? 'fa-layer-group' : 'fa-calendar-days';
        const coverageText = isQuarterly ? 'Cobertura por 3 meses' : 'Cobertura por 1 mes';
        const footerText = isQuarterly ? 'Un solo pago, menos gestión mensual.' : 'Ideal si prefieres pagos mes a mes.';
        return `
            <button type="button" data-plan-key="${option.key}"
                class="plan-option-card relative w-full overflow-hidden text-left rounded-[24px] border p-4 sm:p-5 transition ${active ? 'border-blue-500 bg-gradient-to-br from-blue-50 via-white to-sky-50 shadow-lg shadow-blue-100/70 ring-1 ring-blue-200/70' : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-md hover:shadow-slate-200/60'}">
                <div class="absolute right-4 top-4 ${active ? '' : 'opacity-0'} transition-opacity">
                    <span class="inline-flex h-8 w-8 items-center justify-center rounded-2xl bg-blue-600 text-white shadow-sm shadow-blue-600/25">
                        <i class="fa-solid fa-check text-xs"></i>
                    </span>
                </div>

                <div class="flex items-start justify-between gap-4 pr-10">
                    <div class="min-w-0">
                        <div class="flex items-center gap-2 flex-wrap">
                            <span class="inline-flex h-10 w-10 items-center justify-center rounded-2xl ${active ? 'bg-blue-600 text-white shadow-sm shadow-blue-600/25' : 'bg-slate-100 text-slate-600'}">
                                <i class="fa-solid ${iconClass} text-sm"></i>
                            </span>
                            <span class="inline-flex items-center rounded-full border px-2.5 py-1 text-[10px] font-black uppercase tracking-[0.22em] ${badgeClass}">${badgeText}</span>
                        </div>
                        <p class="mt-4 text-lg font-black tracking-tight text-slate-900">${option.title}</p>
                        <p class="mt-1 text-[12px] leading-5 text-slate-500">${option.subtitle}</p>
                    </div>
                    <div class="text-right shrink-0">
                        <p class="text-[10px] font-black uppercase tracking-[0.22em] text-slate-400">Por mes</p>
                        <p class="mt-1 text-lg font-black tracking-tight text-slate-900">${formatUsd(option.monthlyUsd)}</p>
                    </div>
                </div>

                <div class="mt-5 grid grid-cols-2 gap-3">
                    <div class="rounded-2xl border border-slate-200/80 bg-white/80 px-3 py-3">
                        <p class="text-[10px] font-black uppercase tracking-[0.22em] text-slate-400">Pago total</p>
                        <p class="mt-1 text-base font-black text-slate-900">${formatUsd(option.totalUsd)}</p>
                    </div>
                    <div class="rounded-2xl border border-slate-200/80 bg-white/80 px-3 py-3">
                        <p class="text-[10px] font-black uppercase tracking-[0.22em] text-slate-400">Cobertura</p>
                        <p class="mt-1 text-sm font-semibold text-slate-800">${coverageText}</p>
                    </div>
                </div>

                <div class="mt-4 rounded-2xl border ${active ? 'border-blue-100 bg-white/90' : 'border-slate-100 bg-slate-50/70'} px-3 py-3">
                    <div class="flex items-start gap-2 text-[11px] leading-5 text-slate-600">
                        <i class="fa-solid fa-circle-info mt-0.5 ${active ? 'text-blue-500' : 'text-slate-400'}"></i>
                        <span>${footerText}</span>
                    </div>
                </div>
            </button>
        `;
    }).join('');

    cardsList.querySelectorAll('[data-plan-key]').forEach((button) => {
        button.addEventListener('click', () => {
            selectedPlanKey = button.dataset.planKey;
            renderPlanSelection();
            if (selectionHelp) {
                const selectedPlan = getPlanOptionByKey(selectedPlanKey);
                selectionHelp.textContent = selectedPlan
                    ? `Plan ${selectedPlan.title} seleccionado. Al guardar se actualizará el ciclo de cobro y el monto a pagar.`
                    : 'Selecciona un plan y pulsa guardar para actualizar tu cuenta.';
            }
        });
    });

    if (errorEl) {
        errorEl.classList.add('hidden');
        errorEl.textContent = '';
    }
}

function openPlanSelection() {
    const panel = document.getElementById('plan_selection_block');
    const cambiarBtn = document.getElementById('plan_cambiar_btn');
    const backdrop = document.getElementById('plan_selection_backdrop');
    const modal = document.getElementById('plan_selection_modal');
    if (!panel) return;
    panel.classList.remove('hidden');
    panel.classList.add('flex');
    panel.style.display = 'flex';
    renderPlanSelection();
    // Animación de entrada
    if (modal) {
        modal.classList.remove('plan-modal-close');
        // forzar reflow para reiniciar la animación
        void modal.offsetWidth;
        modal.classList.add('plan-modal-open');
    }
    if (backdrop) backdrop.classList.add('show');
    if (cambiarBtn) cambiarBtn.textContent = 'Cerrar selector de plan';
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handlePlanSelectionEsc);
}

function closePlanSelection() {
    const panel = document.getElementById('plan_selection_block');
    const cambiarBtn = document.getElementById('plan_cambiar_btn');
    const backdrop = document.getElementById('plan_selection_backdrop');
    const modal = document.getElementById('plan_selection_modal');
    if (!panel) return;
    if (modal) {
        modal.classList.remove('plan-modal-open');
        modal.classList.add('plan-modal-close');
        const onEnd = function () {
            if (panel) {
                panel.classList.add('hidden');
                panel.classList.remove('flex');
                panel.style.display = '';
            }
            if (backdrop) backdrop.classList.remove('show');
            if (cambiarBtn) cambiarBtn.textContent = 'Ver / cambiar plan';
            document.body.style.overflow = '';
            window.removeEventListener('keydown', handlePlanSelectionEsc);
            modal.removeEventListener('transitionend', onEnd);
        };
        modal.addEventListener('transitionend', onEnd);
    } else {
        panel.classList.add('hidden');
        panel.classList.remove('flex');
        panel.style.display = '';
        if (backdrop) backdrop.classList.remove('show');
        if (cambiarBtn) cambiarBtn.textContent = 'Ver / cambiar plan';
        document.body.style.overflow = '';
        window.removeEventListener('keydown', handlePlanSelectionEsc);
    }
}

function handlePlanSelectionEsc(e) {
    if (e.key === 'Escape') closePlanSelection();
}

function getSuggestedPaymentAmount() {
    if (selectedPlanKey) {
        const plan = getPlanOptionByKey(selectedPlanKey);
        return plan ? plan.totalUsd : null;
    }
    if (currentPlanEmpresa && Number.isFinite(Number(currentPlanEmpresa.monto_mensual))) {
        const planKey = getPlanKeyFromEmpresa(currentPlanEmpresa.plan);
        const monthly = Number(currentPlanEmpresa.monto_mensual) || 0;
        return planKey === 'trimestral' ? monthly * 3 : monthly;
    }
    return null;
}

function updatePagoEquivalenteDisplay() {
    const montoEl = document.getElementById('plan_pago_monto');
    const equivalenteEl = document.getElementById('plan_pago_equivalente');
    if (!equivalenteEl) return;
    const monto = montoEl && montoEl.value ? parseFloat(montoEl.value) : 0;
    if (!monto || Number.isNaN(monto) || monto <= 0) {
        equivalenteEl.textContent = 'Equivalente en Bs aparecerá aquí.';
        return;
    }
    const bs = computeBsAmount(monto);
    equivalenteEl.textContent = `Equivalente en Bs: ${formatBs(bs)} (tasa BCV ${formatNumber(configBcvRate, 2)})`;
}

function prefillPlanPagoMonto() {
    const montoEl = document.getElementById('plan_pago_monto');
    let suggested = null;

    // Preferir el plan guardado en la empresa (plan real), y como fallback usar la selección activa
    if (currentPlanEmpresa) {
        const planKey = getPlanKeyFromEmpresa(currentPlanEmpresa.plan);
        if (planKey) {
            const plan = getPlanOptionByKey(planKey);
            if (plan) suggested = Number(plan.totalUsd);
        } else if (Number.isFinite(Number(currentPlanEmpresa.monto_mensual))) {
            const monthly = Number(currentPlanEmpresa.monto_mensual) || 0;
            suggested = monthly;
        }
    }

    // Si no se pudo obtener del registro de la empresa, usar la selección activa en el selector
    if (suggested == null && selectedPlanKey) {
        const plan = getPlanOptionByKey(selectedPlanKey);
        if (plan) suggested = Number(plan.totalUsd);
    }

    if (montoEl && suggested != null) {
        try {
            montoEl.readOnly = true;
            montoEl.valueAsNumber = Number(Number(suggested).toFixed(2));
        } catch (err) {
            // Fallback a asignación por string con punto decimal
            montoEl.value = Number(suggested).toFixed(2);
            montoEl.readOnly = true;
        }
        montoEl.classList.add('bg-slate-50', 'text-slate-700');
    }

    // Prefill fecha según el plan seleccionado: si es trimestral, sugerir fecha hasta dentro de 3 meses
    const fechaEl = document.getElementById('plan_pago_fecha');
    try {
        if (fechaEl) {
            const today = new Date();
            const planKey = selectedPlanKey || getPlanKeyFromEmpresa(currentPlanEmpresa?.plan);
            const months = planKey === 'trimestral' ? 3 : 0;
            const target = new Date(today.getFullYear(), today.getMonth() + months, today.getDate());
            fechaEl.value = target.toISOString().slice(0, 10);
            // Limitar la fecha máxima que se puede seleccionar al mismo rango
            const max = new Date(today.getFullYear(), today.getMonth() + months, today.getDate()).toISOString().slice(0, 10);
            fechaEl.setAttribute('max', max);
        }
    } catch (e) {
        // no bloquear si hay algún problema con fechas
    }

    updatePagoEquivalenteDisplay();
}

async function updatePlanMontoBsCard(empresa) {
    const montoBsEl = document.getElementById('plan_monto_bs');
    if (!montoBsEl) return;
    const monthly = empresa && Number.isFinite(Number(empresa.monto_mensual)) ? Number(empresa.monto_mensual) : null;
    if (!monthly || !configBcvRate) {
        montoBsEl.textContent = '';
        return;
    }
    montoBsEl.textContent = `Equivale a ${formatBs(monthly * configBcvRate)} / mes`; 
}

async function saveSelectedPlan() {
    const errorEl = document.getElementById('plan_selection_error');
    if (!selectedPlanKey) {
        if (errorEl) {
            errorEl.textContent = 'Selecciona un plan antes de guardar.';
            errorEl.classList.remove('hidden');
        }
        return;
    }
    const plan = getPlanOptionByKey(selectedPlanKey);
    if (!plan) return;

    try {
        await apiFetchJson('/admin/ajustes/plan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                plan: plan.title,
                monto_mensual: plan.monthlyUsd,
            }),
        });
        showToast(`Plan ${plan.title} guardado.`, 'success');
        await loadPlanResumen();
        const selectionHelp = document.getElementById('plan_selection_help');
        if (selectionHelp) selectionHelp.textContent = `El plan ${plan.title} está activo. Puedes cerrar esta sección.`;

        // Cerrar panel de selección y actualizar texto del botón
        if (typeof closePlanSelection === 'function') {
            closePlanSelection();
        } else {
            const panel = document.getElementById('plan_selection_block');
            const cambiarBtn = document.getElementById('plan_cambiar_btn');
            if (panel) panel.classList.add('hidden');
            if (cambiarBtn) cambiarBtn.textContent = 'Ver / cambiar plan';
        }
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = err.message || 'No se pudo guardar el plan.';
            errorEl.classList.remove('hidden');
        }
    }
}

// Renderizar niveles de descuento por volumen en el DOM
function renderTiers(list = []) {
    const cont = document.getElementById('tiers');
    if (!cont) return;
    cont.innerHTML = '';
    const tiers = Array.isArray(list) ? list : [];
    if (!tiers.length) {
        cont.innerHTML = '<div class="text-xs text-slate-500 italic">No hay tramos configurados. Usa "Añadir tramo" para crear uno.</div>';
        return;
    }
    tiers.forEach((t, idx) => {
        const row = document.createElement('div');
        row.className = 'grid grid-cols-5 gap-2 items-center text-sm border p-2 rounded-xl';
        row.innerHTML = `
            <div class="col-span-2 flex items-center gap-2">
                <span class="text-[11px] text-slate-500">Cantidad mínima</span>
                <input type="number" min="1" class="p-2 border rounded w-full" data-tier="min" value="${t.min_qty || ''}">
            </div>
            <div class="col-span-2 flex items-center gap-2">
                <span class="text-[11px] text-slate-500">Descuento %</span>
                <input type="number" min="0" max="100" step="0.5" class="p-2 border rounded w-full" data-tier="pct" value="${t.descuento_pct || ''}">
            </div>
            <div class="flex justify-end">
                <button class="px-2 py-1 text-xs border rounded" data-tier="remove" data-idx="${idx}">Eliminar</button>
            </div>
        `;
        cont.appendChild(row);
    });
    cont.querySelectorAll('button[data-tier="remove"]').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            const current = getTiersFromDOM();
            current.splice(idx, 1);
            renderTiers(current);
        });
    });
}

// Función para extraer los datos de los niveles de descuento desde el DOM
function getTiersFromDOM() {
    const cont = document.getElementById('tiers');
    if (!cont) return [];
    const rows = Array.from(cont.querySelectorAll('[data-tier="min"]'));
    return rows.map((inp, idx) => {
        const min = parseInt(inp.value, 10) || 0;
        const pctInp = cont.querySelectorAll('[data-tier="pct"]')[idx];
        const pct = parseFloat(pctInp?.value || '0') || 0;
        return { min_qty: min, descuento_pct: pct };
    }).filter(t => t.min_qty > 0 && t.descuento_pct > 0);
}

// Función para leer datos de los formularios y construir el objeto de configuración
function readForms() {
    const empresa = {
        nombre: document.getElementById('e_nombre')?.value.trim() || '',
        logo_url: document.getElementById('e_logo')?.value.trim() || '',
        rif: document.getElementById('e_rif')?.value.trim() || '',
        telefonos: document.getElementById('e_telefonos')?.value.trim() || '',
        ubicacion: document.getElementById('e_ubicacion')?.value.trim() || '',
        whatsapp_numero_bot: document.getElementById('e_whatsapp_numero_bot')?.value.trim() || '',
        whatsapp_numero_admin: document.getElementById('e_whatsapp_numero_admin')?.value.trim() || '',
        whatsapp_session: document.getElementById('e_whatsapp_session')?.value.trim() || 'default',
        whatsapp_ia_activa: !!document.getElementById('e_whatsapp_ia_activa')?.checked,
        whatsapp_ia_auto_presupuesto: !!document.getElementById('e_whatsapp_ia_auto_presupuesto')?.checked,
        color_primario: document.getElementById('e_color_primario')?.value || '#2563eb',
        color_secundario: document.getElementById('e_color_secundario')?.value || '#0f172a',
        color_acento: document.getElementById('e_color_acento')?.value || '#f97316',
        precio1_nombre: document.getElementById('e_precio1_nombre')?.value.trim() || '',
        precio1_pct: parseFloat(document.getElementById('e_precio1_pct')?.value || '0') || 0,
        precio2_nombre: document.getElementById('e_precio2_nombre')?.value.trim() || '',
        precio2_pct: parseFloat(document.getElementById('e_precio2_pct')?.value || '0') || 0,
        precio3_nombre: document.getElementById('e_precio3_nombre')?.value.trim() || '',
        precio3_pct: parseFloat(document.getElementById('e_precio3_pct')?.value || '0') || 0,
        precio_redondeo_0_5: !!document.getElementById('e_precio_redondeo_0_5')?.checked,
        precio_redondeo_umbral: parseFloat(document.getElementById('e_precio_redondeo_umbral')?.value || '0') || 0,
    };
    const descuentos_volumen = getTiersFromDOM();
    const devolucion = {
        habilitado: !!document.getElementById('d_habilitado')?.checked,
        dias_max: parseInt(document.getElementById('d_dias')?.value, 10) || 0,
        recargo_restock_pct: parseFloat(document.getElementById('d_restock')?.value || '0') || 0,
        requiere_referencia: true
    };
    const marcasRaw = (document.getElementById('n_marcas')?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const ivaInput = document.getElementById('n_iva');
    const ivaEnabled = !!document.getElementById('n_iva_enabled')?.checked;
    const rawIva = parseFloat(ivaInput?.value || '0') || 0;
    const iva_pct = ivaEnabled ? rawIva : 0;
    const igtfInput = document.getElementById('n_igtf_pct');
    const igtfEnabled = !!document.getElementById('n_igtf_enabled')?.checked;
    const rawIgtf = parseFloat(igtfInput?.value || '0') || 0;
    const igtf_pct = igtfEnabled ? rawIgtf : 0;
    const nota = {
        header_logo_url: document.getElementById('n_logo')?.value.trim() || '',
        layout: document.getElementById('n_layout')?.value || 'compact',
        // RIF, teléfonos y ubicación se toman ahora de la empresa
        rif: empresa.rif,
        telefonos: empresa.telefonos,
        ubicacion: empresa.ubicacion,
        direccion_general: document.getElementById('n_dir_general')?.value.trim() || '',
        encabezado_texto: document.getElementById('n_encabezado')?.value.trim() || '¡Tu Proveedor de Confianza!',
        resaltar_color: document.getElementById('n_resaltar')?.value || '#fff59d',
        brand_logos: marcasRaw,
        terminos: document.getElementById('n_terminos')?.value.trim() || '',
        pie: document.getElementById('n_pie')?.value.trim() || 'Total a Pagar:',
        pie_usd: document.getElementById('n_pie_usd')?.value.trim() || 'Total USD',
        pie_bs: document.getElementById('n_pie_bs')?.value.trim() || 'Total Bs',
        iva_pct,
        igtf_pct
    };
    return { empresa, descuentos_volumen, devolucion, nota };
}

// Función para cargar configuración desde el servidor y llenar los formularios
function setForms(cfg) {
    const { empresa = {}, descuentos_volumen = [], devolucion = {}, nota = {} } = cfg || {};
    const whatsappSection = document.getElementById('aj-whatsapp-ia-section');
    if (whatsappSection) whatsappSection.classList.toggle('hidden', empresa.whatsapp_ia_activa === false);
    if (document.getElementById('e_nombre')) document.getElementById('e_nombre').value = empresa.nombre || '';
    if (document.getElementById('e_logo')) document.getElementById('e_logo').value = empresa.logo_url || '';
    if (document.getElementById('e_rif')) document.getElementById('e_rif').value = empresa.rif || '';
    if (document.getElementById('e_telefonos')) document.getElementById('e_telefonos').value = empresa.telefonos || '';
    if (document.getElementById('e_ubicacion')) document.getElementById('e_ubicacion').value = empresa.ubicacion || '';
    if (document.getElementById('e_whatsapp_numero_bot')) document.getElementById('e_whatsapp_numero_bot').value = empresa.whatsapp_numero_bot || '';
    if (document.getElementById('e_whatsapp_numero_admin')) document.getElementById('e_whatsapp_numero_admin').value = empresa.whatsapp_numero_admin || '';
    if (document.getElementById('e_whatsapp_session')) document.getElementById('e_whatsapp_session').value = empresa.whatsapp_session || 'default';
    if (document.getElementById('e_whatsapp_ia_activa')) document.getElementById('e_whatsapp_ia_activa').checked = empresa.whatsapp_ia_activa !== false;
    if (document.getElementById('e_whatsapp_ia_auto_presupuesto')) document.getElementById('e_whatsapp_ia_auto_presupuesto').checked = empresa.whatsapp_ia_auto_presupuesto !== false;
    if (document.getElementById('e_color_primario')) document.getElementById('e_color_primario').value = empresa.color_primario || '#2563eb';
    if (document.getElementById('e_color_secundario')) document.getElementById('e_color_secundario').value = empresa.color_secundario || '#0f172a';
    if (document.getElementById('e_color_acento')) document.getElementById('e_color_acento').value = empresa.color_acento || '#f97316';
    if (document.getElementById('e_precio1_nombre')) document.getElementById('e_precio1_nombre').value = empresa.precio1_nombre || '';
    if (document.getElementById('e_precio1_pct')) document.getElementById('e_precio1_pct').value = empresa.precio1_pct ?? 0;
    if (document.getElementById('e_precio2_nombre')) document.getElementById('e_precio2_nombre').value = empresa.precio2_nombre || '';
    if (document.getElementById('e_precio2_pct')) document.getElementById('e_precio2_pct').value = empresa.precio2_pct ?? 0;
    if (document.getElementById('e_precio3_nombre')) document.getElementById('e_precio3_nombre').value = empresa.precio3_nombre || '';
    if (document.getElementById('e_precio3_pct')) document.getElementById('e_precio3_pct').value = empresa.precio3_pct ?? 0;
    if (document.getElementById('e_precio_redondeo_0_5')) document.getElementById('e_precio_redondeo_0_5').checked = !!empresa.precio_redondeo_0_5;
    if (document.getElementById('e_precio_redondeo_umbral')) document.getElementById('e_precio_redondeo_umbral').value = empresa.precio_redondeo_umbral ?? 0;
    renderTiers(descuentos_volumen);
    if (document.getElementById('d_habilitado')) document.getElementById('d_habilitado').checked = devolucion.habilitado !== false;
    if (document.getElementById('d_dias')) document.getElementById('d_dias').value = devolucion.dias_max ?? 30;
    if (document.getElementById('d_restock')) document.getElementById('d_restock').value = devolucion.recargo_restock_pct ?? 0;

    // Nota
    if (document.getElementById('n_logo')) document.getElementById('n_logo').value = nota.header_logo_url || '';
    if (document.getElementById('n_layout')) document.getElementById('n_layout').value = nota.layout || 'compact';
    // Los campos de RIF/Teléfonos/Ubicación ahora viven en Empresa, pero
    // mantenemos los valores en nota por compatibilidad con la impresión local.
    if (document.getElementById('n_dir_general')) document.getElementById('n_dir_general').value = nota.direccion_general || '';
    if (document.getElementById('n_encabezado')) document.getElementById('n_encabezado').value = nota.encabezado_texto || '';
    if (document.getElementById('n_resaltar')) document.getElementById('n_resaltar').value = nota.resaltar_color || '#fff59d';
    if (document.getElementById('n_marcas')) document.getElementById('n_marcas').value = Array.isArray(nota.brand_logos) ? nota.brand_logos.join('\n') : '';
    if (document.getElementById('n_terminos')) document.getElementById('n_terminos').value = nota.terminos || '';
    if (document.getElementById('n_pie')) document.getElementById('n_pie').value = nota.pie || 'Total a Pagar:';
    if (document.getElementById('n_pie_usd')) document.getElementById('n_pie_usd').value = nota.pie_usd || 'Total USD';
    if (document.getElementById('n_pie_bs')) document.getElementById('n_pie_bs').value = nota.pie_bs || 'Total Bs';
    const ivaInput = document.getElementById('n_iva');
    const ivaToggle = document.getElementById('n_iva_enabled');
    const ivaPct = nota.iva_pct ?? 0;
    if (ivaInput) ivaInput.value = ivaPct;
    if (ivaToggle && ivaInput) {
        const enabled = ivaPct > 0;
        ivaToggle.checked = enabled;
        ivaInput.disabled = !enabled;
    }

    const igtfInput = document.getElementById('n_igtf_pct');
    const igtfToggle = document.getElementById('n_igtf_enabled');
    const rawIgtf = nota.igtf_pct ?? 0;
    const hasIgtf = rawIgtf > 0;
    if (igtfInput) igtfInput.value = hasIgtf ? rawIgtf : 3;
    if (igtfToggle && igtfInput) {
        igtfToggle.checked = hasIgtf;
        igtfInput.disabled = !hasIgtf;
    }
}

async function loadConfig() {
    try {
        const data = await apiFetchJson('/admin/ajustes/config');
        configCache = data;
        setForms(data);
    } catch (err) {
        showToast(err.message || 'Error cargando ajustes', 'error');
    }
}

let whatsappStatusTimer = null;

function setWhatsappConnectionStatus(data = {}) {
    const statusEl = document.getElementById('whatsapp_connection_status');
    const button = document.getElementById('btn_whatsapp_vincular');
    const sessionInput = document.getElementById('e_whatsapp_session');
    if (!statusEl || !button) return;

    if (sessionInput && data.session) sessionInput.value = data.session;
    if (data.status === 'WORKING') {
        statusEl.textContent = `WhatsApp conectado${data.phone ? `: +${data.phone}` : ''}`;
        statusEl.className = 'text-[11px] text-emerald-600 mt-1 font-semibold';
        button.textContent = 'Desvincular WhatsApp';
        button.className = 'px-3 py-2 rounded-xl bg-rose-600 text-white text-sm font-semibold hover:bg-rose-700';
        document.getElementById('whatsapp_qr_panel')?.classList.add('hidden');
        return;
    }

    statusEl.textContent = data.status === 'SCAN_QR_CODE'
        ? 'Esperando que escanees el código QR...'
        : 'WhatsApp no está vinculado';
    statusEl.className = 'text-[11px] text-amber-600 mt-1 font-semibold';
    button.textContent = 'Vincular WhatsApp';
    button.className = 'px-3 py-2 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700';
}

async function refreshWhatsappConnection() {
    try {
        const data = await apiFetchJson('/whatsapp/connection/status', { skipGlobalLoader: true });
        setWhatsappConnectionStatus(data);
        return data;
    } catch (error) {
        const statusEl = document.getElementById('whatsapp_connection_status');
        if (statusEl) statusEl.textContent = 'No se pudo consultar la conexión';
        return null;
    }
}

async function loadWhatsappQr(restart = false) {
    const panel = document.getElementById('whatsapp_qr_panel');
    const image = document.getElementById('whatsapp_qr_image');
    const loading = document.getElementById('whatsapp_qr_loading');
    const reload = document.getElementById('btn_whatsapp_qr_reload');
    if (!panel || !image || !loading) return;

    panel.classList.remove('hidden');
    image.classList.add('hidden');
    reload?.classList.add('hidden');
    loading.textContent = 'Generando código QR...';
    try {
        const refreshParam = restart ? '&refresh=1' : '';
        const response = await fetch(`/whatsapp/connection/qr?t=${Date.now()}${refreshParam}`, { credentials: 'same-origin' });
        if (!response.ok) throw new Error('QR no disponible todavía');
        const blob = await response.blob();
        const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('No se pudo leer el QR'));
            reader.readAsDataURL(blob);
        });
        image.src = dataUrl;
        image.classList.remove('hidden');
        loading.classList.add('hidden');
        reload?.classList.remove('hidden');
        clearInterval(whatsappStatusTimer);
        whatsappStatusTimer = setInterval(async () => {
            const data = await refreshWhatsappConnection();
            if (data?.status === 'WORKING') {
                clearInterval(whatsappStatusTimer);
                panel.classList.add('hidden');
            }
        }, 3000);
    } catch (error) {
        loading.textContent = 'El QR aún no está disponible. Pulsa actualizar en unos segundos.';
        reload?.classList.remove('hidden');
    }
}

async function setupWhatsappConnection() {
    const section = document.getElementById('aj-whatsapp-ia-section');
    const button = document.getElementById('btn_whatsapp_vincular');
    const reload = document.getElementById('btn_whatsapp_qr_reload');
    if (!button || section?.classList.contains('hidden')) return;
    await refreshWhatsappConnection();
    button.addEventListener('click', async () => {
        const current = await refreshWhatsappConnection();
        if (current?.status === 'WORKING') {
            if (!window.confirm('¿Desvincular el WhatsApp de esta empresa?')) return;
            await apiFetchJson('/whatsapp/connection/logout', { method: 'POST' });
            await refreshWhatsappConnection();
            return;
        }
        await apiFetchJson('/whatsapp/connection/start', { method: 'POST' });
        await loadWhatsappQr();
    });
    reload?.addEventListener('click', () => loadWhatsappQr(true));
}

function renderPlanHistorial(pagos = []) {
    const cont = document.getElementById('plan_historial_list');
    if (!cont) return;
    cont.innerHTML = '';
    if (!pagos || !pagos.length) {
        cont.innerHTML = '<div class="px-3 py-2 text-slate-500">No hay pagos registrados todavía.</div>';
        return;
    }
    pagos.forEach((p) => {
        const row = document.createElement('div');
        row.className = 'px-3 py-2 flex items-center justify-between gap-2';
        const fecha = formatFechaCorta(p.fecha);
        const monto = typeof p.monto_mensual === 'number' && !Number.isNaN(p.monto_mensual)
            ? `$${formatNumber(p.monto_mensual, 2)}`
            : (p.monto || p.monto_usd || '—');
        const estado = (p.estado || '').toString().toLowerCase();
        const estadoLabel = estado === 'pendiente'
            ? '<span class="ml-1 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 text-[9px] font-semibold">Pendiente</span>'
            : '';
        row.innerHTML = `
            <div class="flex-1 min-w-0">
                <div class="text-[11px] font-semibold text-slate-800 truncate">${p.descripcion || 'Pago de plan'}${estadoLabel}</div>
                <div class="text-[10px] text-slate-500">${fecha}</div>
            </div>
            <div class="text-[11px] font-semibold text-slate-700 text-right">${monto}</div>
        `;
        cont.appendChild(row);
    });
}

async function loadPlanResumen() {
    const badge = document.getElementById('plan_estado_badge');
    const pendienteBadge = document.getElementById('plan_pendiente_badge');
    const nombreEl = document.getElementById('plan_nombre');
    const montoEl = document.getElementById('plan_monto_mensual');
    const proxEl = document.getElementById('plan_proximo_pago');
    const diasEl = document.getElementById('plan_dias_restantes');
    const estadoTextEl = document.getElementById('plan_estado_text');
    const ultPagoEl = document.getElementById('plan_ultimo_pago');
    const corteGraciaEl = document.getElementById('plan_corte_gracia');
    const alertBox = document.getElementById('plan_alert');
    const alertText = document.getElementById('plan_alert_text');
    const alertIcon = document.getElementById('plan_alert_icon');
    const errorEl = document.getElementById('plan_error');
    const portalBtn = document.getElementById('plan_portal_btn');

    if (!badge && !nombreEl && !portalBtn) return;

    try {
        await loadTasaBcv();
        const data = await apiFetchJson('/admin/ajustes/plan-resumen');
        const empresa = data && data.empresa ? data.empresa : data;
        currentPlanEmpresa = empresa;
        if (!selectedPlanKey) {
            selectedPlanKey = getPlanKeyFromEmpresa(empresa.plan) || 'mensual';
        }
        if (empresa) {
            await updatePlanMontoBsCard(empresa);
        }
        if (!empresa) {
            if (errorEl) {
                errorEl.textContent = 'No se encontró información de plan para esta empresa.';
                errorEl.classList.remove('hidden');
            }
            renderPlanHistorial([]);
            return;
        }

        const planName = empresa.plan || 'Sin plan asignado';
        const monto = typeof empresa.monto_mensual === 'number' && !Number.isNaN(empresa.monto_mensual)
            ? `$${formatNumber(empresa.monto_mensual, 2)} / mes`
            : 'Monto no configurado';
        const proximo = empresa.proximo_cobro || null;
        const ultimo = empresa.ultimo_pago_en || null;
        const estado = (empresa.estado || 'activa').toString().toLowerCase();
        const diaCorte = empresa.fecha_corte ? Number(empresa.fecha_corte) : null;
        const diasGracia = empresa.dias_gracia != null ? Number(empresa.dias_gracia) : null;

        if (nombreEl) nombreEl.textContent = planName;
        if (montoEl) montoEl.textContent = monto;
        if (proxEl) proxEl.textContent = proximo ? formatFechaCorta(proximo) : 'No definido';
        if (ultPagoEl) ultPagoEl.textContent = ultimo ? formatFechaCorta(ultimo) : 'Sin pagos registrados';

        if (corteGraciaEl) {
            if (diaCorte || diasGracia !== null) {
                const partes = [];
                if (diaCorte) partes.push(`Día de corte ${diaCorte}`);
                if (diasGracia !== null && !Number.isNaN(diasGracia)) partes.push(`${diasGracia} día(s) de gracia`);
                corteGraciaEl.textContent = partes.join(' · ');
            } else {
                corteGraciaEl.textContent = 'No configurado';
            }
        }

        if (estadoTextEl) {
            estadoTextEl.textContent = estado === 'activa' ? 'Plan activo' : `Estado: ${estado}`;
        }

        if (badge) {
            let badgeText = 'Plan activo';
            let badgeClass = 'px-2 py-1 rounded-full text-xs font-semibold';
            if (estado === 'activa') {
                badgeClass += ' bg-emerald-100 text-emerald-700';
            } else if (estado === 'suspendida' || estado === 'bloqueada') {
                badgeClass += ' bg-rose-100 text-rose-700';
                badgeText = 'Plan en revisión';
            } else {
                badgeClass += ' bg-slate-100 text-slate-600';
                badgeText = `Estado: ${estado}`;
            }
            badge.textContent = badgeText;
            badge.className = badgeClass;
        }

        if (diasEl) {
            const dias = diasHasta(proximo || empresa.fecha_corte);
            if (dias === null) {
                diasEl.textContent = 'Sin fecha estimada.';
            } else if (dias > 0) {
                diasEl.textContent = `Faltan aproximadamente ${dias} día(s).`;
            } else if (dias === 0) {
                diasEl.textContent = 'Vence hoy.';
            } else {
                diasEl.textContent = `Vencido hace ${Math.abs(dias)} día(s).`;
            }
        }

        if (alertBox && alertText && alertIcon) {
            alertBox.classList.add('hidden');
            const dias = diasHasta(proximo || empresa.fecha_corte);
            if (dias !== null) {
                if (dias < 0) {
                    alertBox.className = 'mt-3 text-xs rounded-xl border p-2 flex items-center gap-2 bg-rose-50 text-rose-700 border-rose-200';
                    alertIcon.className = 'fa-solid fa-circle-exclamation text-[11px]';
                    alertText.textContent = `Tu plan aparece vencido hace ${Math.abs(dias)} día(s). Contacta soporte para evitar suspensión.`;
                    alertBox.classList.remove('hidden');
                } else if (dias <= 7) {
                    alertBox.className = 'mt-3 text-xs rounded-xl border p-2 flex items-center gap-2 bg-amber-50 text-amber-700 border-amber-200';
                    alertIcon.className = 'fa-solid fa-triangle-exclamation text-[11px]';
                    alertText.textContent = `Tu próximo cobro es en ${dias} día(s). Asegúrate de tener el pago al día.`;
                    alertBox.classList.remove('hidden');
                }
            }
        }

        const pagos = Array.isArray(data.pagos) ? data.pagos : [];
        // Historial de pagos de licencia
        renderPlanHistorial(pagos);

        // Mostrar badge si hay algún pago pendiente por confirmar
        if (pendienteBadge) {
            const hayPendientes = pagos.some(p => (p && p.estado === 'pendiente'));
            if (hayPendientes) {
                pendienteBadge.classList.remove('hidden');
            } else {
                pendienteBadge.classList.add('hidden');
            }
        }

        if (portalBtn) {
            portalBtn.addEventListener('click', () => {
                const baseUrl = (window && window.location && window.location.origin) || '';
                const empresaId = empresa.id || '';
                const url = `${baseUrl}/admin-empresas?focus=${encodeURIComponent(String(empresaId))}`;
                window.open(url, '_blank');
            });
        }

        // Se eliminó la visualización redundante del plan en la sección superior.
    } catch (err) {
        if (errorEl) {
            errorEl.textContent = 'No se pudo cargar la información de plan por ahora. Intenta nuevamente más tarde.';
            errorEl.classList.remove('hidden');
        }
        renderPlanHistorial([]);
    }
}

async function saveConfig(section) {
    try {
        const payload = readForms();
        // Mantener datos previos por si alguna sección no se usa
        payload.empresa = { ...configCache.empresa, ...payload.empresa };
        payload.descuentos_volumen = Array.isArray(payload.descuentos_volumen) ? payload.descuentos_volumen : [];
        payload.devolucion = { ...configCache.devolucion, ...payload.devolucion };
        payload.nota = { ...configCache.nota, ...payload.nota };

        const data = await apiFetchJson('/admin/ajustes/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        configCache = data;
        try { localStorage.setItem('nota_config', JSON.stringify(data.nota || {})); } catch {}
        showToast('Ajustes guardados', 'success');
    } catch (err) {
        showToast(err.message || 'Error guardando', 'error');
    }
}

// Función para inicializar la UI y cargar datos al DOM
function setupUI() {
    // Tabs de navegación entre secciones de ajustes
    const tabs = document.querySelectorAll('[data-aj-tab]');
    const sections = document.querySelectorAll('[data-aj-section]');
    if (tabs.length && sections.length) {
        const activate = (key) => {
            sections.forEach((sec) => {
                const match = sec.dataset.ajSection === key;
                if (match) sec.classList.remove('hidden');
                else sec.classList.add('hidden');
            });
            tabs.forEach((tab) => {
                const isActive = tab.dataset.ajTab === key;
                tab.classList.toggle('text-slate-900', isActive);
                tab.classList.toggle('border-blue-500', isActive);
                tab.classList.toggle('text-slate-500', !isActive);
                tab.classList.toggle('border-transparent', !isActive);
            });
        };

        const activateFromHash = () => {
            const rawHash = (window.location.hash || '').trim();
            if (!rawHash || rawHash === '#') return false;
            const targetId = rawHash.replace(/^#/, '');
            const target = document.getElementById(targetId);
            if (!target) return false;

            const sectionKey = target.dataset && target.dataset.ajSection ? target.dataset.ajSection : null;
            if (sectionKey) {
                activate(sectionKey);
                setTimeout(() => {
                    try {
                        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    } catch {
                        target.scrollIntoView();
                    }
                }, 20);
                return true;
            }
            return false;
        };

        tabs.forEach((tab) => {
            tab.addEventListener('click', () => activate(tab.dataset.ajTab));
        });

        const initial = document.querySelector('[data-aj-tab].aj-tab-default');
        activate(initial ? initial.dataset.ajTab : tabs[0].dataset.ajTab);
        activateFromHash();
        window.addEventListener('hashchange', activateFromHash);
    }

    document.getElementById('btnAddTier')?.addEventListener('click', () => {
        const current = getTiersFromDOM();
        current.push({ min_qty: 10, descuento_pct: 5 });
        renderTiers(current);
    });
    document.getElementById('btnSaveEmpresa')?.addEventListener('click', () => saveConfig('empresa'));
    document.getElementById('btnSavePolitica')?.addEventListener('click', () => saveConfig('Politica'));
    document.getElementById('btnSaveDescuentos')?.addEventListener('click', () => saveConfig('Politica'));
    document.getElementById('btnSaveDevolucion')?.addEventListener('click', () => saveConfig('Politica'));
    document.getElementById('btnSaveNota')?.addEventListener('click', () => saveConfig('nota'));
    document.getElementById('btnPreviewNota')?.addEventListener('click', renderPreview);
    document.getElementById('btnDemoNota')?.addEventListener('click', printDemoNota);
    document.getElementById('btnUploadLogo')?.addEventListener('click', () => uploadHelper('n_logo'));
    document.getElementById('btnUploadMarca')?.addEventListener('click', () => uploadMarcaHelper());
    // Pagos de plan: abrir modal y manejar subida de captura
    const planPagarBtn = document.getElementById('plan_pagar_btn');
    const modalPlanPago = document.getElementById('modal-plan-pago');
    const formPlanPago = document.getElementById('form-plan-pago');
    const planPagoCancelar = document.getElementById('plan_pago_cancelar');
    const planPagoSubir = document.getElementById('plan_pago_subir');
    const planCambiarBtn = document.getElementById('plan_cambiar_btn');
    const planSelectionBlock = document.getElementById('plan_selection_block');
    const planSelectionSave = document.getElementById('plan_selection_save');
    if (planPagarBtn && modalPlanPago) {
        planPagarBtn.addEventListener('click', () => {
            modalPlanPago.classList.remove('hidden');
            modalPlanPago.classList.add('flex');
            prefillPlanPagoMonto();
        });
    }
    if (planPagoCancelar && modalPlanPago) {
        planPagoCancelar.addEventListener('click', () => {
            modalPlanPago.classList.add('hidden');
            modalPlanPago.classList.remove('flex');
        });
    }
    if (planPagoSubir) {
        planPagoSubir.addEventListener('click', () => uploadHelper('plan_pago_comprobante'));
    }
    const planPagoMontoInput = document.getElementById('plan_pago_monto');
    if (planPagoMontoInput) {
        planPagoMontoInput.addEventListener('input', updatePagoEquivalenteDisplay);
    }
    if (planCambiarBtn && planSelectionBlock) {
        planCambiarBtn.addEventListener('click', () => {
            const isHidden = planSelectionBlock.classList.contains('hidden');
            if (isHidden) openPlanSelection();
            else closePlanSelection();
        });
    }
    if (planSelectionSave) {
        planSelectionSave.addEventListener('click', async () => {
            await saveSelectedPlan();
        });
    }
    // Cerrar modal con X o clic en backdrop
    const planSelectionClose = document.getElementById('plan_selection_close');
    const planSelectionBackdrop = document.getElementById('plan_selection_backdrop');
    if (planSelectionClose) planSelectionClose.addEventListener('click', closePlanSelection);
    if (planSelectionBackdrop) planSelectionBackdrop.addEventListener('click', closePlanSelection);
    if (formPlanPago) {
        formPlanPago.addEventListener('submit', async (e) => {
            e.preventDefault();
            const fechaEl = document.getElementById('plan_pago_fecha');
            const montoEl = document.getElementById('plan_pago_monto');
            const refEl = document.getElementById('plan_pago_referencia');
            const tipoEl = document.getElementById('plan_pago_tipo');
            const compEl = document.getElementById('plan_pago_comprobante');
            const notasEl = document.getElementById('plan_pago_notas');
            const fecha = fechaEl && fechaEl.value ? fechaEl.value : '';
            const monto = montoEl && montoEl.value ? parseFloat(montoEl.value) : 0;
            if (!fecha) {
                showToast('La fecha del pago es requerida', 'error');
                if (fechaEl) fechaEl.focus();
                return;
            }
            if (!monto || Number.isNaN(monto) || monto <= 0) {
                showToast('El monto del pago debe ser mayor a 0', 'error');
                if (montoEl) montoEl.focus();
                return;
            }
            try {
                await apiFetchJson('/admin/ajustes/pagos-licencia/solicitud', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        fecha_pago: fecha,
                        monto_usd: monto,
                        referencia: refEl && refEl.value ? refEl.value.trim() : '',
                        tipo: tipoEl && tipoEl.value ? tipoEl.value : 'otro',
                        comprobante_url: compEl && compEl.value ? compEl.value.trim() : '',
                        notas: notasEl && notasEl.value ? notasEl.value.trim() : '',
                    }),
                });
                showToast('Pago enviado para revisión. Quedará como pendiente hasta ser confirmado.', 'success');
                if (modalPlanPago) {
                    modalPlanPago.classList.add('hidden');
                    modalPlanPago.classList.remove('flex');
                }
                loadPlanResumen();
            } catch (err) {
                showToast(err.message || 'No se pudo registrar el pago', 'error');
            }
        });
    }

    try {
        initCustomSelect('n_layout');
    } catch {}

    // Toggle de IVA e IGTF en sección de Política
    const ivaToggle = document.getElementById('n_iva_enabled');
    const ivaInput = document.getElementById('n_iva');
    if (ivaToggle && ivaInput) {
        ivaToggle.addEventListener('change', () => {
            if (ivaToggle.checked) {
                ivaInput.disabled = false;
                if (!ivaInput.value || Number(ivaInput.value) === 0) {
                    ivaInput.value = String(configCache?.nota?.iva_pct || 0);
                }
            } else {
                ivaInput.disabled = true;
                ivaInput.value = '0';
            }
        });
    }

    const igtfToggle = document.getElementById('n_igtf_enabled');
    const igtfInput = document.getElementById('n_igtf_pct');
    if (igtfToggle && igtfInput) {
        igtfToggle.addEventListener('change', () => {
            if (igtfToggle.checked) {
                igtfInput.disabled = false;
                if (!igtfInput.value || Number(igtfInput.value) === 0) {
                    igtfInput.value = '3';
                }
            } else {
                igtfInput.disabled = true;
                igtfInput.value = '0';
            }
        });
    }

    // Inicializar modal de borrado total
    modalPurge = document.getElementById('modal-purge-all');
    purgeInput = document.getElementById('purge-confirm-text');
    purgeCancelar = document.getElementById('purge-cancelar');
    purgeConfirmar = document.getElementById('purge-confirmar');

    const btnPurge = document.getElementById('btnPurgeAll');
    if (btnPurge) {
        btnPurge.addEventListener('click', () => {
            if (modalPurge) {
                if (purgeInput) purgeInput.value = '';
                modalPurge.classList.remove('hidden');
                modalPurge.classList.add('flex');
                setTimeout(() => { if (purgeInput) purgeInput.focus(); }, 50);
            } else {
                // Fallback a confirmación por prompt si el modal no existe
                purgeAllData();
            }
        });
    }

    if (modalPurge && purgeCancelar) {
        purgeCancelar.addEventListener('click', () => {
            modalPurge.classList.add('hidden');
            modalPurge.classList.remove('flex');
        });
    }

    if (modalPurge && purgeConfirmar) {
        purgeConfirmar.addEventListener('click', async () => {
            if (!purgeInput || purgeInput.value !== 'BORRAR') {
                showToast('Debes escribir BORRAR para continuar', 'error');
                if (purgeInput) purgeInput.focus();
                return;
            }
            modalPurge.classList.add('hidden');
            modalPurge.classList.remove('flex');
            await purgeAllData(true);
        });

        // Permitir Enter dentro del input para confirmar
        if (purgeInput) {
            purgeInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    purgeConfirmar.click();
                }
            });
        }
    }

    setup2FASection();

    // Gestión de depósitos de inventario
    setupDepositosUI();

    // Exportación de datos (seguridad y riesgo)
    setupExportDatosUI();
}

window.addEventListener('DOMContentLoaded', () => {
    setupUI();
    loadConfig().then(() => setupWhatsappConnection());
    loadPlanResumen();
});

// Función para renderizar la lista de depósitos de inventario
function renderDepositosList() {
    const cont = document.getElementById('depositos-lista');
    if (!cont) return;
    if (!depositosCache.length) {
        cont.innerHTML = '<div class="text-[12px] text-slate-500">No hay depósitos configurados. Crea al menos uno.</div>';
        return;
    }
    cont.innerHTML = '';
    depositosCache.forEach((dep, idx) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'w-full text-left p-3 border rounded-xl flex justify-between items-center gap-3 hover:bg-slate-50 transition';
        const badges = [];
        if (dep.es_principal) badges.push('<span class="px-2 py-0.5 text-[10px] rounded-full bg-emerald-100 text-emerald-700 font-semibold">Principal</span>');
        if (!dep.activo) badges.push('<span class="px-2 py-0.5 text-[10px] rounded-full bg-slate-200 text-slate-600 font-semibold">Inactivo</span>');
        el.innerHTML = `
            <div>
                <div class="text-sm font-semibold text-slate-800">${dep.nombre}</div>
                <div class="text-[11px] text-slate-500 flex items-center gap-2">
                    <span>Código: ${dep.codigo || '—'}</span>
                    ${badges.join('')}
                </div>
            </div>
            <div class="text-[11px] text-slate-400">
                ID ${idx + 1}
            </div>
        `;
        el.addEventListener('click', () => {
            fillDepositoForm(dep);
        });
        cont.appendChild(el);
    });
}

// Función para llenar el formulario de depósito al editar o limpiar para nuevo
function fillDepositoForm(dep) {
    depositoEditId = dep && dep.id ? dep.id : null;
    const title = document.getElementById('deposito-form-title');
    const idEl = document.getElementById('deposito_id');
    const nombreEl = document.getElementById('deposito_nombre');
    const codigoEl = document.getElementById('deposito_codigo');
    const principalEl = document.getElementById('deposito_principal');
    const activoEl = document.getElementById('deposito_activo');
    const btnEliminar = document.getElementById('deposito_eliminar');
    const msgEl = document.getElementById('deposito_msg');
    if (msgEl) msgEl.textContent = '';
    if (!nombreEl || !codigoEl || !principalEl || !activoEl || !idEl || !title) return;
    if (!dep) {
        title.textContent = 'Nuevo depósito';
        idEl.value = '';
        nombreEl.value = '';
        codigoEl.value = '';
        principalEl.checked = false;
        activoEl.checked = true;
        if (btnEliminar) {
            btnEliminar.classList.add('hidden');
            btnEliminar.disabled = true;
        }
    } else {
        title.textContent = 'Editar depósito';
        idEl.value = dep.id;
        nombreEl.value = dep.nombre || '';
        codigoEl.value = dep.codigo || '';
        principalEl.checked = !!dep.es_principal;
        activoEl.checked = dep.activo !== false;
        if (btnEliminar) {
            btnEliminar.classList.remove('hidden');
            btnEliminar.disabled = false;
        }
    }
}

// Función para cargar depósitos desde el servidor y renderizar la lista
async function loadDepositos() {
    try {
        const items = await apiFetchJson('/depositos');
        depositosCache = Array.isArray(items) ? items : [];
        renderDepositosList();
    } catch (err) {
        console.error(err);
        const cont = document.getElementById('depositos-lista');
        if (cont) cont.innerHTML = '<div class="text-[12px] text-rose-500">Error cargando depósitos</div>';
    }
}

// Función para eliminar un depósito, con manejo de casos donde tiene stock asociado
function setupDepositosUI() {
    const btnNuevo = document.getElementById('btnNuevoDeposito');
    const form = document.getElementById('deposito-form');
    const btnCancelar = document.getElementById('deposito_cancelar');
    const btnEliminar = document.getElementById('deposito_eliminar');
    if (btnNuevo) {
        btnNuevo.addEventListener('click', (e) => {
            e.preventDefault();
            fillDepositoForm(null);
        });
    }
    if (btnCancelar) {
        btnCancelar.addEventListener('click', (e) => {
            e.preventDefault();
            fillDepositoForm(null);
        });
    }
    if (btnEliminar) {
        btnEliminar.addEventListener('click', async (e) => {
            e.preventDefault();
            if (!depositoEditId) return;
            const dep = depositosCache.find(d => d.id === depositoEditId);
            const nombre = dep && dep.nombre ? dep.nombre : 'este depósito';
            try {
                // Primer intento: verificar si tiene stock/productos asociados
                await apiFetchJson(`/depositos/${encodeURIComponent(depositoEditId)}`, {
                    method: 'DELETE',
                });
                showToast('Depósito eliminado', 'success');
                await loadDepositos();
                fillDepositoForm(null);
            } catch (err) {
                if (err.code === 'DEPOSITO_TIENE_STOCK') {
                    const ok = window.confirm(
                        `El depósito "${nombre}" tiene productos en inventario.\n\n` +
                        `Si continúas, esos productos se borrarán permanentemente de la lista de existencias y del stock.\n\n` +
                        `¿Seguro que deseas eliminar este depósito y su stock asociado?`
                    );
                    if (!ok) return;
                    try {
                        await apiFetchJson(`/depositos/${encodeURIComponent(depositoEditId)}?force=1`, {
                            method: 'DELETE',
                        });
                        showToast('Depósito y stock asociados eliminados', 'success');
                        await loadDepositos();
                        fillDepositoForm(null);
                    } catch (err2) {
                        console.error(err2);
                        showToast(err2.message || 'Error eliminando depósito', 'error');
                    }
                } else {
                    console.error(err);
                    showToast(err.message || 'Error eliminando depósito', 'error');
                }
            }
        });
    }
    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const idStr = document.getElementById('deposito_id')?.value || '';
            const nombre = document.getElementById('deposito_nombre')?.value.trim() || '';
            const codigo = document.getElementById('deposito_codigo')?.value.trim() || '';
            const es_principal = !!document.getElementById('deposito_principal')?.checked;
            const activo = !!document.getElementById('deposito_activo')?.checked;
            const msgEl = document.getElementById('deposito_msg');
            if (!nombre) {
                if (msgEl) msgEl.textContent = 'El nombre es obligatorio.';
                return;
            }
            const payload = { nombre, codigo, es_principal, activo };
            try {
                if (!idStr) {
                    // Crear
                    await apiFetchJson('/depositos', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                    showToast('Depósito creado', 'success');
                } else {
                    // Actualizar
                    await apiFetchJson(`/depositos/${encodeURIComponent(idStr)}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                    showToast('Depósito actualizado', 'success');
                }
                await loadDepositos();
                fillDepositoForm(null);
            } catch (err) {
                console.error(err);
                if (msgEl) msgEl.textContent = err.message || 'Error guardando depósito';
            }
        });
    }

    // Cargar lista inicial
    loadDepositos();
}


// Función para renderizar la vista previa de la nota según los datos del formulario
function renderPreview() {
        const prev = document.getElementById('nota-preview');
        if (!prev) return;
        const { empresa = {}, nota = {} } = { empresa: configCache.empresa || {}, nota: readForms().nota };
        const brandImgs = (nota.brand_logos || []).map(u => `<img src="${u}" style="height:28px;margin:0 6px;object-fit:contain;"/>`).join('');
        prev.innerHTML = `
            <div style="padding:16px;border-bottom:1px solid #eee;display:flex;align-items:center;justify-content:space-between;gap:12px;">
                <div style="display:flex;align-items:center;gap:12px;">
                    ${nota.header_logo_url ? `<img src="${nota.header_logo_url}" style="height:42px;object-fit:contain;">` : ''}
                    <div style="font-weight:800;letter-spacing:.5px;">${empresa.nombre || 'Empresa'}</div>
                </div>
                <div style="display:flex;align-items:center;gap:8px;">${brandImgs}</div>
            </div>
            <div style="padding:12px;font-size:12px;color:#475569;display:flex;justify-content:space-between;gap:12px;">
                <div>
                    <div><strong>RIF:</strong> ${nota.rif || '—'}</div>
                    <div><strong>Teléfonos:</strong> ${nota.telefonos || '—'}</div>
                    <div><strong>Dirección:</strong> ${nota.ubicacion || '—'}</div>
                </div>
                <div style="text-align:right;max-width:50%">${nota.encabezado_texto || ''}</div>
            </div>
            <div style="padding:12px;border-top:1px dashed #e5e7eb;background:${nota.resaltar_color || '#fff59d'}20">Ejemplo de tabla y totales se verán al imprimir la nota real.</div>
            <div style="padding:12px;border-top:1px solid #eee;font-size:11px;color:#64748b;white-space:pre-line">${nota.terminos || ''}</div>
        `;
}

// Funciones para manejo de uploads de imágenes (logo y marcas) con selección de archivo, conversión a DataURL y subida al servidor
        async function uploadHelper(targetInputId){
            const file = await pickFile();
            if (!file) return;
            const dataUrl = await fileToDataURL(file);
            const url = await uploadDataUrl(dataUrl, file.name);
            if (!url) return;
            const el = document.getElementById(targetInputId);
            if (el) el.value = url;
            renderPreview();
        }

// Función específica para subir imágenes de marcas, que permite agregar múltiples URLs al textarea
        async function uploadMarcaHelper(){
            const file = await pickFile();
            if (!file) return;
            const dataUrl = await fileToDataURL(file);
            const url = await uploadDataUrl(dataUrl, file.name);
            if (!url) return;
            const ta = document.getElementById('n_marcas');
            if (ta){ ta.value = (ta.value ? ta.value + '\n' : '') + url; }
            renderPreview();
        }

// Función para abrir el selector de archivos y obtener el archivo seleccionado        
        function pickFile(){
            return new Promise(resolve => {
                const inp = document.createElement('input');
                inp.type = 'file';
                inp.accept = 'image/png,image/jpeg,image/jpg,image/webp';
                inp.onchange = () => resolve(inp.files && inp.files[0] ? inp.files[0] : null);
                inp.click();
            });
        }

// Función para convertir un archivo a DataURL usando FileReader        
        function fileToDataURL(file){
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = reject;
                reader.readAsDataURL(file);
            });
        }

// Función para subir un DataURL al servidor y obtener la URL de la imagen alojada, con manejo de errores y notificaciones        
    async function uploadDataUrl(dataUrl, name){
            try {
                try {
                    const j = await apiFetchJson('/admin/ajustes/upload-image', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ dataUrl, filename: name })
                    });
                    showToast('Imagen subida', 'success');
                    return j.url;
                } catch (err) {
                    showToast(err.message || 'Upload falló', 'error');
                    return null;
                }
            } catch (err) {
                showToast(err.message || 'Upload falló', 'error');
                return null;
            }
        }

// Inicializar UI de exportación de datos (xlsx)
function setupExportDatosUI() {
    const btn = document.getElementById('btnExportDatos');
    if (!btn) return;
    const msgEl = document.getElementById('exp_msg');

    btn.addEventListener('click', () => {
        const tipos = [];
        if (document.getElementById('exp_ventas')?.checked) tipos.push('ventas');
        if (document.getElementById('exp_compras')?.checked) tipos.push('compras');
        if (document.getElementById('exp_creditos')?.checked) tipos.push('creditos');
        if (document.getElementById('exp_clientes')?.checked) tipos.push('clientes');
        if (document.getElementById('exp_proveedores')?.checked) tipos.push('proveedores');
        if (document.getElementById('exp_inventario')?.checked) tipos.push('inventario');
        if (document.getElementById('exp_rentabilidad')?.checked) tipos.push('rentabilidad');

        if (!tipos.length) {
            showToast('Debes seleccionar al menos un módulo para exportar', 'error');
            return;
        }

        const desdeEl = document.getElementById('exp_desde');
        const hastaEl = document.getElementById('exp_hasta');
        const desde = desdeEl && desdeEl.value ? desdeEl.value : '';
        const hasta = hastaEl && hastaEl.value ? hastaEl.value : '';

        const params = new URLSearchParams();
        params.set('tipos', tipos.join(','));
        if (desde) params.set('desde', desde);
        if (hasta) params.set('hasta', hasta);

        const url = `/admin/ajustes/export-datos?${params.toString()}`;
        if (msgEl) {
            msgEl.textContent = 'Preparando archivo de exportación...';
        }
        try {
            window.location.href = url;
            setTimeout(() => {
                if (msgEl) msgEl.textContent = '';
            }, 3000);
        } catch (err) {
            if (msgEl) msgEl.textContent = '';
            showToast(err.message || 'No se pudo iniciar la exportación', 'error');
        }
    });
}

// Función para asegurarse de que el template de nota esté cargado antes de intentar imprimir, con manejo de carga dinámica y errores
async function ensureNotaTemplateLoaded(layout = 'compact'){
    const targetId = layout === 'standard' ? 'nota-template-lib-std' : 'nota-template-lib-compact';
    const targetSrc = layout === 'standard' ? '/shared/nota-template.js' : '/shared/nota-template-compact.js';
    if (window.NotaTemplate && window.NotaTemplate.layout === layout && typeof window.NotaTemplate.buildNotaHTML === 'function') return true;
    return new Promise(resolve => {
        const existing = document.getElementById(targetId);
        if (existing) { existing.onload = () => resolve(true); existing.onerror = () => resolve(false); return; }
        const s = document.createElement('script');
        s.id = targetId;
        s.src = targetSrc;
        s.onload = () => resolve(true);
        s.onerror = () => { showToast('No se pudo cargar el template', 'error'); resolve(false); };
        document.head.appendChild(s);
    });
}

// Función para imprimir una nota de demostración, útil para verificar que los cambios en el diseño se reflejan correctamente sin necesidad de hacer una venta real
async function printDemoNota(){
    const { empresa, nota } = readForms();
    const layout = nota.layout || 'compact';
    const ok = await ensureNotaTemplateLoaded(layout);
    if (!ok) return;
    try { localStorage.setItem('nota_config', JSON.stringify(nota)); } catch {}
    const ventaDemo = {
        id_global: 'DEMO-0001',
        tasa_bcv: 40,
        cliente: 'Cliente Demo',
        cedula: 'V-00000000',
        telefono: '0414-1234567',
        vendedor: 'Admin',
        fecha: new Date().toISOString(),
        descuento: 0,
        empresa_nombre: empresa.nombre || 'Demo',
        empresa_logo_url: empresa.logo_url || '',
        items: [
            { codigo: 'P-001', descripcion: 'Filtro de aceite', marca: 'BOSCH', cantidad: 2, precio_usd: 15 },
            { codigo: 'P-002', descripcion: 'Lubricante 15W40', marca: 'SHELL', cantidad: 1, precio_usd: 25 }
        ]
    };
    const html = await window.NotaTemplate.buildNotaHTML({ venta: ventaDemo, detalles: [] });
    const win = window.open('', '_blank');
    if (!win) { showToast('Permita ventanas emergentes para imprimir demo', 'error'); return; }
    win.document.write(html);
    win.document.close();
    setTimeout(() => { win.focus(); win.print(); }, 300);
}

async function purgeAllData(fromModal = false) {
    if (!fromModal) {
        const confirmText = prompt('Esta acción borrará TODOS los datos. Escribe BORRAR para continuar:');
        if (confirmText !== 'BORRAR') {
            showToast('Operación cancelada', 'info');
            return;
        }
    }

    try {
        const j = await apiFetchJson('/admin/ajustes/purge-data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'BORRAR' }) });

        let firebaseClientes = 0;
        let firebaseVentas = 0;
        let firebaseProductos = 0;
        try { firebaseClientes = await borrarClientesFirebaseTodos(); } catch (err) { console.warn(err); }
        try { firebaseVentas = await borrarVentasFirebaseTodas(); } catch (err) { console.warn(err); }
        try { firebaseProductos = await borrarProductosFirebaseTodos(); } catch (err) { console.warn(err); }

        try { localStorage.removeItem('clientes_frecuentes_v2'); } catch (err) { console.warn(err); }
        try { await window.borrarDatosLocales?.(); } catch (err) { console.warn(err); }

        showToast(`Datos borrados. Firebase clientes: ${firebaseClientes}, ventas: ${firebaseVentas}, productos: ${firebaseProductos}`, 'success');
        setTimeout(() => window.location.reload(), 1200);
    } catch (err) {
        showToast(err.message || 'Error borrando datos', 'error');
    }
}

function getCurrentUser() {
    try {
        return window.Auth && typeof window.Auth.getUser === 'function'
            ? window.Auth.getUser()
            : JSON.parse(localStorage.getItem('auth_user') || 'null');
    } catch {
        return null;
    }
}

function updateTwoFAStatusUI(user) {
    const badge = document.getElementById('twofa-status-badge');
    const setupBlock = document.getElementById('twofa-setup-block');
    const enabledBlock = document.getElementById('twofa-enabled-block');
    const qr = document.getElementById('twofa-qr');
    if (!badge || !setupBlock || !enabledBlock) return;

    const enabled = !!(user && user.twofa_enabled);

    if (enabled) {
        badge.textContent = '2FA activo';
        badge.className = 'px-2 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-700';
        setupBlock.classList.add('hidden');
        enabledBlock.classList.remove('hidden');
        if (qr) qr.innerHTML = '';
    } else {
        badge.textContent = '2FA desactivado';
        badge.className = 'px-2 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-600';
        setupBlock.classList.remove('hidden');
        enabledBlock.classList.add('hidden');
        if (qr) qr.innerHTML = '';
    }
}

function renderTwoFAQr(otpauthUrl) {
    const container = document.getElementById('twofa-qr');
    if (!container || !otpauthUrl) return;
    if (typeof window.QRCode !== 'function') return;
    // Limpiar QR anterior si existe
    container.innerHTML = '';
    try {
        // Librería qrcodejs: constructor QRCode(element, options)
        new window.QRCode(container, {
            text: otpauthUrl,
            width: 160,
            height: 160,
            correctLevel: window.QRCode.CorrectLevel ? window.QRCode.CorrectLevel.M : undefined,
        });
    } catch (err) {
        console.warn('No se pudo generar QR 2FA:', err);
    }
}

function setup2FASection() {
    const sec = document.getElementById('sec-2fa');
    if (!sec) return;

    const user = getCurrentUser();
    if (!user || (user.rol !== 'admin' && user.rol !== 'superadmin')) {
        sec.classList.add('hidden');
        return;
    }

    // Inicializar estado visual
    updateTwoFAStatusUI(user);

    const btnSetup = document.getElementById('btn-2fa-setup');
    const setupData = document.getElementById('twofa-setup-data');
    const secretEl = document.getElementById('twofa-secret');
    const otpauthEl = document.getElementById('twofa-otpauth');
    const codeEnable = document.getElementById('twofa-code-enable');
    const btnEnable = document.getElementById('btn-2fa-enable');
    const codeDisable = document.getElementById('twofa-code-disable');
    const btnDisable = document.getElementById('btn-2fa-disable');

    if (btnSetup && setupData && secretEl && otpauthEl) {
        btnSetup.addEventListener('click', async () => {
            try {
                const j = await apiFetchJson('/auth/2fa/setup', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({})
                });
                if (j && j.secret) {
                    secretEl.textContent = j.secret;
                    otpauthEl.textContent = j.otpauth_url || '';
                    if (j.otpauth_url) {
                        renderTwoFAQr(j.otpauth_url);
                    }
                    setupData.classList.remove('hidden');
                    if (codeEnable) codeEnable.focus();
                    showToast('Secreto 2FA generado. Configura tu app y luego confirma.', 'success');
                } else {
                    showToast('No se pudo generar secreto 2FA', 'error');
                }
            } catch (err) {
                showToast(err.message || 'Error preparando 2FA', 'error');
            }
        });
    }

    if (btnEnable && codeEnable) {
        btnEnable.addEventListener('click', async () => {
            const token = (codeEnable.value || '').trim();
            if (!token) {
                showToast('Escribe el código de tu app 2FA', 'error');
                codeEnable.focus();
                return;
            }
            try {
                const j = await apiFetchJson('/auth/2fa/enable', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token })
                });
                if (j && j.success) {
                    const u = getCurrentUser() || {};
                    u.twofa_enabled = true;
                    localStorage.setItem('auth_user', JSON.stringify(u));
                    updateTwoFAStatusUI(u);
                    showToast('2FA habilitado correctamente', 'success');
                } else {
                    showToast('No se pudo habilitar 2FA', 'error');
                }
            } catch (err) {
                showToast(err.message || 'Error al habilitar 2FA', 'error');
            }
        });
    }

    if (btnDisable && codeDisable) {
        btnDisable.addEventListener('click', async () => {
            const token = (codeDisable.value || '').trim();
            if (!token) {
                showToast('Escribe un código válido de tu app 2FA', 'error');
                codeDisable.focus();
                return;
            }
            try {
                const j = await apiFetchJson('/auth/2fa/disable', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token })
                });
                if (j && j.success) {
                    const u = getCurrentUser() || {};
                    u.twofa_enabled = false;
                    localStorage.setItem('auth_user', JSON.stringify(u));
                    updateTwoFAStatusUI(u);
                    showToast('2FA deshabilitado para esta cuenta', 'success');
                } else {
                    showToast('No se pudo deshabilitar 2FA', 'error');
                }
            } catch (err) {
                showToast(err.message || 'Error al deshabilitar 2FA', 'error');
            }
        });
    }
}

// Tour guiado de la pantalla de ajustes
if (window.GuidedTour) {
    const ajustesTourId = 'ajustes_v1';

    const ajustesSteps = [
    //    {
    //        selector: '#ajustes-header',
    //        title: 'Ajustes del sistema',
    //        text: 'Desde aquí configuras datos de tu empresa, políticas de precios, seguridad y copias de datos.',
    //        placement: 'bottom',
    //    },
        {
            selector: '#ajustes-tabs-nav',
            title: 'Secciones de ajustes',
            text: 'Usa estas pestañas para moverte entre Empresa, Inventario, Nota de entrega, Políticas y Seguridad.',
            placement: 'bottom',
        },
        {
            selector: '#aj-sec-empresa',
            title: 'Datos de la empresa',
            text: 'Aquí defines el nombre comercial, logo, RIF, teléfonos y ubicación que verán tus clientes.',
            placement: 'top',
            onEnter: () => {
                const tab = document.querySelector('[data-aj-tab="empresa"]');
                if (tab) tab.click();
            },
        },
        {
            selector: '#aj-sec-inventario',
            title: 'Depósitos de inventario',
            text: 'Gestiona los depósitos físicos donde guardas productos, marcando cuál es el principal y si están activos.',
            placement: 'top',
            onEnter: () => {
                const tab = document.querySelector('[data-aj-tab="inventario"]');
                if (tab) tab.click();
            },
        },
        {
            selector: '#aj-sec-nota',
            title: 'Nota de entrega',
            text: 'Personaliza el diseño de la nota: logos, textos, totales y vista previa antes de imprimir.',
            placement: 'top',
            onEnter: () => {
                const tab = document.querySelector('[data-aj-tab="nota"]');
                if (tab) tab.click();
            },
        },
        {
            selector: '#aj-sec-descuentos',
            title: 'Políticas de precios e impuestos',
            text: 'Configura niveles de precios, descuentos por volumen e impuestos (IVA / IGTF) que usa el POS.',
            placement: 'top',
            onEnter: () => {
                const tab = document.querySelector('[data-aj-tab="Politica"]');
                if (tab) tab.click();
            },
        },
        {
            selector: '#aj-sec-Politica',
            title: 'Devoluciones',
            text: 'Define si permites devoluciones, el límite de días y el porcentaje de restocking informativo.',
            placement: 'top',
            onEnter: () => {
                const tab = document.querySelector('[data-aj-tab="Politica"]');
                if (tab) tab.click();
            },
        },
        {
            selector: '#aj-sec-plan',
            title: 'Plan y pagos',
            text: 'Consulta el plan activo, próximos cobros, historial de pagos y registra nuevos pagos de licencia.',
            placement: 'top',
            onEnter: () => {
                const tab = document.querySelector('[data-aj-tab="seguridad"]');
                if (tab) tab.click();
            },
        },
        {
            selector: '#aj-sec-export',
            title: 'Exportación de datos',
            text: 'Genera un Excel con la información de ventas, compras, créditos, clientes, proveedores e inventario.',
            placement: 'top',
        },
        {
            selector: '#sec-2fa',
            title: 'Seguridad 2FA',
            text: 'Si eres administrador, aquí puedes activar o desactivar el doble factor de autenticación para tu cuenta.',
            placement: 'top',
        },
        {
            selector: '#aj-sec-riesgo',
            title: 'Zona de riesgo',
            text: 'Esta sección borra TODOS los datos del sistema. Solo úsala en casos extremos y entendiendo el impacto.',
            placement: 'top',
        },
    ];

    function startAjustesTour(force = false) {
        if (!window.GuidedTour) return;
        window.GuidedTour.start({
            id: ajustesTourId,
            steps: ajustesSteps,
            autoStart: !force,
        });
    }

    const btnAjustesTour = document.getElementById('btnAjustesTour');
    if (btnAjustesTour) {
        btnAjustesTour.addEventListener('click', () => {
            if (window.GuidedTour.hasSeen && window.GuidedTour.hasSeen(ajustesTourId)) {
                window.GuidedTour.reset(ajustesTourId);
            }
            startAjustesTour(true);
        });
    }

    window.addEventListener('DOMContentLoaded', () => {
        startAjustesTour(false);
    });
}
