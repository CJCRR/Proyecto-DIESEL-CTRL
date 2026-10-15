// sales.js - Módulo de ventas, devoluciones e historial

import { apiFetchJson } from '../app-api.js';
import { formatNumber } from '../format-utils.js';
import { escapeHtml, showToast } from '../app-utils.js';
import { sincronizarVentasPendientes, upsertProductoFirebase } from '../firebase-sync.js';
import {
	carrito,
	modoDevolucion,
	actualizarTabla,
	setModoDevolucion,
	getVentaSeleccionada,
	setVentaSeleccionada
} from './cart.js';
import { guardarVentaLocal as guardarVentaLocalIDB, abrirIndexedDB, obtenerVentasPendientes, marcarComoSincronizada, obtenerProductosLocales, guardarProductoLocal } from '../db-local.js';
import { enviarVentaASync } from '../sync-client.js';

let vendiendo = false;

function empresaSuspendidaPorPago() {
	try {
		const user = window.Auth ? window.Auth.getUser() : JSON.parse(localStorage.getItem('auth_user') || 'null');
		return !!(user && user.empresa_estado === 'suspendida');
	} catch {
		return false;
	}
}

// --- GENERADOR DE ID GLOBAL (VEN-YYYY-MM-DD-UUID) ---
function generarIDVenta() {
	const fecha = new Date().toISOString().split('T')[0];
	const randomPart = Math.random().toString(36).substring(2, 10).toUpperCase();
	return `VEN-${fecha}-${randomPart}`;
}

// Validación online previa: si hay conexión, consultar stock real en el servidor
// para evitar emitir ventas con productos sin stock físico.
async function validarStockOnlineAntesDeVenta() {
	if (!navigator.onLine) return; // en modo offline se permite registrar localmente
	const items = Array.isArray(carrito) ? carrito : [];
	if (!items.length) return;
	// Agrupar cantidades por código y, si aplica, por depósito y marca
	const porClave = new Map();
	for (const it of items) {
		if (!it || !it.codigo) continue;
		const codigo = String(it.codigo).trim();
		const qty = Number(it.cantidad || 0) || 0;
		if (!codigo || qty <= 0) continue;
		const depId = it.deposito_id != null ? Number(it.deposito_id) : null;
		const marca = (it.marca || '').toString().trim();
		const key = `${codigo}::${depId != null ? depId : 'null'}::${marca.toLowerCase() || 'null'}`;
		const current = porClave.get(key) || { codigo, deposito_id: depId, marca, cantidad: 0 };
		current.cantidad += qty;
		porClave.set(key, current);
	}
	for (const entry of porClave.values()) {
		const { codigo, deposito_id, marca, cantidad: qtyNecesaria } = entry;
		const prod = await apiFetchJson(`/productos/${encodeURIComponent(codigo)}`);
		if (!prod || prod.error) {
			throw new Error(`No se pudo verificar el stock del producto ${codigo}. Intente de nuevo.`);
		}
		let stockDisponibleTotal;
		let stockDisponibleMarca = null;
		if (deposito_id != null && Array.isArray(prod.existencias_por_deposito)) {
			const row = prod.existencias_por_deposito.find((e) => Number(e.deposito_id) === Number(deposito_id));
			stockDisponibleTotal = row ? (Number(row.cantidad || 0) || 0) : 0;
			// Si hay una marca seleccionada, validar primero contra el stock por marca
			if (row && marca && Array.isArray(row.marcas)) {
				const marcaRow = row.marcas.find((m) => {
					const nombre = (m.marca || '').toString().trim();
					return nombre.toLowerCase() === marca.toLowerCase();
				});
				if (marcaRow) {
					stockDisponibleMarca = Number(marcaRow.cantidad || 0) || 0;
				}
			}
		} else {
			stockDisponibleTotal = Number(prod.stock || 0) || 0;
		}
		if (stockDisponibleMarca != null) {
			if (stockDisponibleMarca < qtyNecesaria) {
				throw new Error(`No se puede registrar la venta: el producto ${codigo} en el depósito seleccionado tiene stock ${stockDisponibleMarca} para la marca ${(marca || '(sin marca)').toString().toUpperCase()} y se intenta vender ${qtyNecesaria}.`);
			}
		} else if (stockDisponibleTotal < qtyNecesaria) {
			if (deposito_id != null) {
				throw new Error(`No se puede registrar la venta: el producto ${codigo} tiene stock ${stockDisponibleTotal} en el depósito seleccionado y se intenta vender ${qtyNecesaria}.`);
			}
			throw new Error(`No se puede registrar la venta: el producto ${codigo} tiene stock ${stockDisponibleTotal} y se intenta vender ${qtyNecesaria}.`);
		}
	}
}

async function validarStockLocalAntesDeVenta() {
	const productosLocales = await obtenerProductosLocales();
	const cantidades = new Map();
	for (const item of (Array.isArray(carrito) ? carrito : [])) {
		const codigo = String(item?.codigo || '').trim().toUpperCase();
		const cantidad = Number(item?.cantidad || 0) || 0;
		if (codigo && cantidad > 0) {
			const actual = cantidades.get(codigo) || { cantidad: 0, stockCarrito: null };
			actual.cantidad += cantidad;
			if (item?.stock_disponible_local != null) actual.stockCarrito = Number(item.stock_disponible_local) || 0;
			cantidades.set(codigo, actual);
		}
	}

	for (const [codigo, datos] of cantidades) {
		const producto = (productosLocales || []).find((item) => String(item?.codigo || '').trim().toUpperCase() === codigo);
		const stock = producto ? (Number(producto.stock || 0) || 0) : datos.stockCarrito;
		if (stock == null) throw new Error(`El producto ${codigo} no tiene stock verificable offline.`);
		if (stock < datos.cantidad) throw new Error(`Stock local insuficiente para ${codigo}: disponible ${stock}, solicitado ${datos.cantidad}.`);
	}
}

async function descontarStockLocalVenta(items = []) {
	const productosLocales = await obtenerProductosLocales();
	const cantidades = new Map();
	for (const item of items) {
		const codigo = String(item?.codigo || '').trim().toUpperCase();
		const cantidad = Number(item?.cantidad || 0) || 0;
		if (codigo && cantidad > 0) cantidades.set(codigo, (cantidades.get(codigo) || 0) + cantidad);
	}
	await Promise.all(Array.from(cantidades.entries()).map(async ([codigo, cantidad]) => {
		const producto = (productosLocales || []).find((item) => String(item?.codigo || '').trim().toUpperCase() === codigo);
		if (producto) await guardarProductoLocal({ ...producto, stock: Math.max(0, (Number(producto.stock || 0) || 0) - cantidad) });
	}));
}

// --- HISTORIAL DE DEVOLUCIONES / VENTA SELECCIONADA ---
export function renderVentaSeleccionada() {
	const ventaSeleccionada = getVentaSeleccionada();
	const info = document.getElementById('dev-venta-info');
	const detalle = document.getElementById('dev-venta-detalle');
	if (!info || !detalle) return;
	if (!ventaSeleccionada) {
		info.classList.add('hidden');
		detalle.classList.add('hidden');
		return;
	}
	info.classList.remove('hidden');
	const totalUsd = ventaSeleccionada.tasa_bcv ? (ventaSeleccionada.total_bs / ventaSeleccionada.tasa_bcv) : 0;
	info.innerHTML = `<div class="flex justify-between">
		<div>
			<div class="font-semibold text-slate-700">${escapeHtml(ventaSeleccionada.cliente || '')}</div>
			<div class="text-[11px] text-slate-500">#${escapeHtml(ventaSeleccionada.id)} • ${escapeHtml(new Date(ventaSeleccionada.fecha).toLocaleString())}</div>
			<div class="text-[11px] text-slate-500">Ref: ${escapeHtml(ventaSeleccionada.referencia || '—')}</div>
		</div>
		<div class="text-right text-sm font-black text-rose-600">$${formatNumber(totalUsd)}</div>
	</div>`;

	detalle.classList.remove('hidden');
	detalle.innerHTML = carrito.map(d => `<div class="flex items-center justify-between border-b pb-1">
		<div class="text-slate-700">${escapeHtml(d.codigo)} — ${escapeHtml((d.descripcion || '').toString().toUpperCase())}</div>
		<div class="text-xs text-slate-500">Vendidos: ${escapeHtml(d.maxCantidad)}</div>
	</div>`).join('');
}

export function renderHistorialDevoluciones(list = []) {
	const cont = document.getElementById('dev-historial');
	if (!cont) return;
	if (!list.length) {
		cont.classList.remove('hidden');
		cont.innerHTML = '<div class="text-slate-400 text-xs">Sin devoluciones previas para este cliente.</div>';
		return;
	}
	cont.classList.remove('hidden');
	cont.innerHTML = list.slice(0, 5).map(d => {
		const fecha = new Date(d.fecha).toLocaleString();
		return `<div class="p-3 border rounded-xl bg-slate-50 flex items-center justify-between">
			<div>
				<div class="font-semibold text-slate-700">${escapeHtml(d.cliente || '')}</div>
				<div class="text-[11px] text-slate-500">${escapeHtml(fecha)}${d.motivo ? ' • ' + escapeHtml(d.motivo) : ''}</div>
				${d.referencia ? `<div class="text-[11px] text-slate-500">Ref: ${escapeHtml(d.referencia)}</div>` : ''}
			</div>
			<div class="text-right text-[11px]">
				<div class="font-black text-rose-600">$${formatNumber(d.total_usd)}</div>
				<div class="text-slate-500">${formatNumber(d.total_bs)} Bs</div>
			</div>
		</div>`;
	}).join('');
}

export function aplicarDescuentoDevolucion(list = []) {
	// Ya no aplicamos automáticamente descuentos porcentuales por devoluciones;
	// el descuento ahora es un monto fijo en USD que el usuario controla manualmente.
	if (!list.length) return;
}

export async function cargarHistorialDevoluciones(cliente, cedula) {
	const cont = document.getElementById('dev-historial');
	if (!cont) return;
	if (!cliente && !cedula) {
		cont.innerHTML = '<div class="text-slate-400 text-xs">Sin cliente seleccionado.</div>';
		return;
	}
	cont.innerHTML = '<div class="text-slate-400 text-xs">Cargando devoluciones...</div>';
	try {
		const params = new URLSearchParams();
		if (cliente) params.set('cliente', cliente);
		if (cedula) params.set('cedula', cedula);
		const data = await apiFetchJson(`/devoluciones/historial?${params.toString()}`);
		renderHistorialDevoluciones(data || []);
		aplicarDescuentoDevolucion(data || []);
	} catch (err) {
		console.error(err);
		cont.innerHTML = '<div class="text-rose-600 text-xs">Error cargando historial de devoluciones.</div>';
	}
}

// --- PANEL DE SINCRONIZACIÓN ---
export async function actualizarSyncPendientes() {
	try {
		const cont = document.getElementById('sync-pendientes');
		if (!cont) return;
		let pendientes = 0;
		if (typeof abrirIndexedDB === 'function' && typeof obtenerVentasPendientes === 'function') {
			const db = await abrirIndexedDB();
			const arr = await obtenerVentasPendientes(db);
			pendientes = (arr || []).length;
		} else {
			const historico = JSON.parse(localStorage.getItem('ventas_pendientes') || '[]');
			pendientes = historico.filter(v => !v.sync).length;
		}
		cont.textContent = String(pendientes);
		if (pendientes > 0) {
			cont.classList.add('text-rose-600', 'font-bold');
			showToast(`Tienes ${pendientes} venta(s) pendiente(s) de sincronizar.`, 'info', 5000);
		} else {
			cont.classList.remove('text-rose-600', 'font-bold');
		}
	} catch (err) {
		console.warn('No se pudo calcular pendientes', err);
	}
}

// --- IMPRESIÓN DE NOTA ---
async function imprimirNotaLocal(venta) {
	// reutilizamos la implementación global definida en app.js vía window
	if (typeof window.imprimirNotaLocal === 'function') {
		return window.imprimirNotaLocal(venta);
	}
	throw new Error('Función imprimirNotaLocal no disponible');
}

// --- PROCESAR VENTA FINAL ---
export async function registrarVenta() {
	if (modoDevolucion) {
		await registrarDevolucion();
		return;
	}
	if (empresaSuspendidaPorPago()) {
		showToast('Tu empresa está suspendida por pago. Puedes ingresar al sistema, pero no registrar ventas hasta regularizar el plan.', 'error', 6000);
		return;
	}
	if (vendiendo || carrito.length === 0) return;

	const cliente = document.getElementById('v_cliente').value.trim();
	const selVendedor = document.getElementById('v_vendedor');
	const authUser = window.Auth ? window.Auth.getUser() : null;
	let vendedorId = null;
	let vendedorNombre = '';
	if (selVendedor) {
		const val = selVendedor.value;
		if (val && val !== '') {
			const parsed = parseInt(val, 10);
			if (!Number.isNaN(parsed)) vendedorId = parsed;
			const opt = selVendedor.options[selVendedor.selectedIndex];
			if (opt && opt.textContent) vendedorNombre = opt.textContent.trim();
		}
	}
	if (!vendedorId && authUser && authUser.id) {
		vendedorId = authUser.id;
	}
	if (!vendedorNombre && authUser) {
		vendedorNombre = (authUser.nombre_completo || authUser.username || '').trim();
	}
	const vendedor = vendedorNombre;
	const cedula = document.getElementById('v_cedula') ? document.getElementById('v_cedula').value.trim() : '';
	const telefono = document.getElementById('v_telefono') ? document.getElementById('v_telefono').value.trim() : '';
	const tasa = parseFloat(document.getElementById('v_tasa').value);

	const selMetodo = document.getElementById('v_metodo');
	const isCredito = (selMetodo?.value === 'credito');
	const diasVenc = parseInt(document.getElementById('v_dias')?.value, 10) || 21;
	const fechaVenc = document.getElementById('v_fecha_venc')?.value || null;

	const metodo = selMetodo ? selMetodo.value : '';
	if (!isCredito && !metodo) { showToast('Seleccione un método de pago', 'error'); return; }
	if (!cliente) { showToast('Ingrese el nombre del cliente', 'error'); return; }
	if (!tasa || isNaN(tasa) || tasa <= 0) { showToast('Ingrese una tasa de cambio válida (> 0)', 'error'); return; }

	// Reservar el flujo antes de cualquier await para que dos clics rápidos
	// no creen dos id_global distintos para el mismo carrito.
	vendiendo = true;

	// Abrir la ventana durante el gesto del usuario. La nota se completará
	// después de guardar localmente, evitando que el navegador bloquee el popup offline.
	if (!navigator.onLine) {
		try {
			const notaVentana = window.open('', '_blank');
			if (notaVentana) {
				imprimirNotaLocal._ventana = notaVentana;
				notaVentana.document.write('<p style="font-family: sans-serif; padding: 1rem;">Generando nota de entrega...</p>');
				notaVentana.document.close();
			}
		} catch (err) {
			console.warn('No se pudo preparar la ventana de la nota offline', err);
		}
	}

	const descuento = parseFloat(document.getElementById('v_desc') ? document.getElementById('v_desc').value : 0) || 0; // monto fijo USD
	const referencia = (document.getElementById('v_ref') && document.getElementById('v_ref').value)
		? document.getElementById('v_ref').value.trim()
		: '';

	const metodoFinal = isCredito ? 'CREDITO' : metodo;

	// Validar stock real en servidor antes de continuar (solo si hay conexión)
	try {
		await validarStockOnlineAntesDeVenta();
		if (!navigator.onLine) await validarStockLocalAntesDeVenta();
	} catch (err) {
		vendiendo = false;
		showToast(err.message || 'No se pudo validar el stock en el servidor.', 'error');
		return;
	}

	// Intentar auto-guardar/actualizar el cliente antes de registrar la venta,
	// usando la misma lógica del botón "Guardar cliente".
	try {
		if (typeof window.upsertClienteDesdeFormularioPOS === 'function') {
			await window.upsertClienteDesdeFormularioPOS();
		}
	} catch (err) {
		console.warn('No se pudo auto-guardar el cliente antes de la venta', err);
	}

	let ivaPct = 0;
	let igtfPct = 0;
	try {
		if (window.configGeneral && window.configGeneral.nota) {
			if (window.configGeneral.nota.iva_pct != null) {
				ivaPct = Math.max(0, Math.min(100, parseFloat(window.configGeneral.nota.iva_pct) || 0));
			}
			if (window.configGeneral.nota.igtf_pct != null) {
				igtfPct = Math.max(0, Math.min(100, parseFloat(window.configGeneral.nota.igtf_pct) || 0));
			}
		}
	} catch {}

	const ventaData = {
		id_global: generarIDVenta(),
		items: [...carrito],
		cliente,
		vendedor,
		cedula,
		telefono,
		tasa_bcv: tasa,
		descuento,
		metodo_pago: metodoFinal,
		referencia,
		cliente_doc: cedula,
		credito: isCredito,
		dias_vencimiento: diasVenc,
		fecha_vencimiento: fechaVenc,
		iva_pct: ivaPct,
		igtf_pct: igtfPct,
		fecha: new Date().toISOString(),
		sync: false,
		usuario_id: vendedorId || null
	};

	const btnVender = document.getElementById('btnVender');
	vendiendo = true;
	if (btnVender) {
		btnVender.disabled = true;
		const label = btnVender.querySelector('.cssbtn-label');
		if (label) {
			label.textContent = 'Procesando...';
		} else {
			btnVender.innerText = 'Procesando...';
		}
	}

	try {
		let esperaNroNotaPromise = null;
		if (navigator.onLine && typeof window !== 'undefined' && window.addEventListener) {
			// Preparar listener para capturar el NRO correlativo que envía el backend
			// cuando firebase-sync sincroniza la venta recién creada.
			esperaNroNotaPromise = new Promise((resolve) => {
				const timeout = setTimeout(() => {
					window.removeEventListener('venta-registrada-backend', handler);
					resolve(null);
				}, 5000);
				function handler(ev) {
					const d = ev && ev.detail ? ev.detail : {};
					if (!d || d.id_global_local !== ventaData.id_global) return;
					try {
						window.removeEventListener('venta-registrada-backend', handler);
					} catch {}
					clearTimeout(timeout);
					resolve(d.nro_nota || null);
				}
				window.addEventListener('venta-registrada-backend', handler);
			});
		}

		await guardarVentaLocal(ventaData);
		await actualizarSyncPendientes();

		const online = navigator.onLine;
		if (!online) {
			await descontarStockLocalVenta(ventaData.items);
			try {
				if ('serviceWorker' in navigator && 'SyncManager' in window) {
					const reg = await navigator.serviceWorker.getRegistration();
					if (reg?.sync) {
						await reg.sync.register('sync-ventas');
					}
				}
			} catch (err) {
				console.warn('No se pudo registrar background sync', err);
			}
		}

		if (online) {
			try {
				await sincronizarVentasPendientes();
			} catch (err) {
				console.warn('Error al sincronizar ventas pendientes', err);
			}

			// Enviar evento de venta al backend nube vía /sync/push (multiempresa)
			try {
				await enviarVentaASync(ventaData);
			} catch (err) {
				console.warn('Error enviando venta a sync nube', err);
			}
		}

		// Si el backend local devolvió un NRO correlativo (VENTA-xx),
		// guardarlo en la venta para que la nota muestre ese número.
		if (esperaNroNotaPromise) {
			try {
				const nroNota = await esperaNroNotaPromise;
				if (nroNota) {
					ventaData.nro_nota = nroNota;
				}
			} catch (errNro) {
				console.warn('No se pudo obtener NRO de nota desde backend', errNro);
			}
		}

		if (typeof window.finalizarVentaUI === 'function') {
			window.finalizarVentaUI();
		}
		await imprimirNotaLocal(ventaData);
		setTimeout(() => showToast('✅ Venta registrada exitosamente', 'success'), 300);
	} catch (err) {
		console.error(err);
		showToast('❌ Error: ' + err.message, 'error');
	} finally {
		vendiendo = false;
		if (btnVender) {
			btnVender.disabled = false;
			const label = btnVender.querySelector('.cssbtn-label');
			if (label) {
				label.textContent = 'Registrar venta';
			} else {
				btnVender.textContent = 'Registrar venta';
			}
		}
	}
	if (typeof window.actualizarHistorial === 'function') {
		window.actualizarHistorial();
	}
}

export async function registrarDevolucion() {
	if (vendiendo || carrito.length === 0) return;

	const cliente = document.getElementById('v_cliente').value.trim();
	const cedula = document.getElementById('v_cedula') ? document.getElementById('v_cedula').value.trim() : '';
	const telefono = document.getElementById('v_telefono') ? document.getElementById('v_telefono').value.trim() : '';
	const tasa = parseFloat(document.getElementById('v_tasa').value);
	const motivo = document.getElementById('dev-motivo') ? document.getElementById('dev-motivo').value.trim() : '';
	const ventaSel = getVentaSeleccionada();
	const ventaOriginalId = ventaSel ? ventaSel.id : null;

	if (!cliente) { showToast('Ingrese el nombre del cliente', 'error'); return; }
	if (!tasa || isNaN(tasa) || tasa <= 0) { showToast('Ingrese una tasa de cambio válida (> 0)', 'error'); return; }
	if (!ventaOriginalId) { showToast('Selecciona una venta a devolver', 'error'); return; }

	const policyError = (typeof window.validarPoliticaDevolucionLocal === 'function')
		? window.validarPoliticaDevolucionLocal(ventaSel)
		: null;
	if (policyError) { showToast(policyError, 'error'); return; }

	const items = carrito
		.filter(item => Number(item.cantidad) > 0)
		.map(item => ({ codigo: item.codigo, cantidad: Number(item.cantidad) }));
	if (!items.length) { showToast('Coloca cantidades a devolver', 'error'); return; }

	const btnVender = document.getElementById('btnVender');
	vendiendo = true;
	if (btnVender) {
		btnVender.disabled = true;
		btnVender.textContent = 'Procesando...';
	}

	try {
		const usuario = window.Auth ? window.Auth.getUser() : null;
		const refDev = ventaSel?.referencia || `DEV-${ventaOriginalId}`;
		const payload = {
			items,
			cliente,
			cedula,
			telefono,
			tasa_bcv: tasa,
			referencia: refDev,
			motivo,
			venta_original_id: ventaOriginalId,
			usuario_id: usuario ? usuario.id : null
		};
		await apiFetchJson('/devoluciones', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		});

		// Luego de registrar la devolución, sincronizar en Firebase
		// los productos devueltos con su stock actualizado (best-effort).
		try {
			const codigos = [...new Set(items.map(it => (it && it.codigo ? String(it.codigo).trim() : '')).filter(Boolean))];
			for (const codigo of codigos) {
				try {
					const prod = await apiFetchJson(`/productos/${encodeURIComponent(codigo)}`);
					if (!prod || prod.error) continue;
					await upsertProductoFirebase({
						codigo: prod.codigo,
						descripcion: prod.descripcion,
						precio_usd: prod.precio_usd,
						costo_usd: prod.costo_usd,
						stock: prod.stock,
						categoria: prod.categoria,
						marca: prod.marca,
						deposito_id: prod.deposito_id || null,
					});
				} catch (errProd) {
					console.warn('No se pudo sincronizar producto a Firebase tras devolución', codigo, errProd);
				}
			}
		} catch (errSyncProdList) {
			console.warn('No se pudo sincronizar productos a Firebase tras devolución', errSyncProdList);
		}
		if (typeof window.finalizarVentaUI === 'function') {
			window.finalizarVentaUI();
		}
		setModoDevolucion(false);
		showToast('Devolución registrada', 'success');
		await cargarHistorialDevoluciones(cliente, cedula);
		if (typeof window.actualizarHistorial === 'function') {
			await window.actualizarHistorial();
		}
		if (typeof window.cargarVentasRecientes === 'function') {
			await window.cargarVentasRecientes();
		}
	} catch (err) {
		showToast('❌ Error: ' + err.message, 'error');
	} finally {
		vendiendo = false;
		if (btnVender) {
			btnVender.disabled = false;
			btnVender.textContent = 'Registrar venta';
		}
	}
}

// --- SINCRONIZACIÓN MANUAL DESDE LOCALSTORAGE (LEGADO) ---
export async function enviarVentaAlServidor(venta) {
	const user = window.Auth ? window.Auth.getUser() : null;
	const baseUsuarioId = (venta && venta.usuario_id != null)
		? venta.usuario_id
		: (user ? user.id : null);
	const ventaConUsuario = {
		...venta,
		usuario_id: baseUsuarioId
	};

	const data = await apiFetchJson('/ventas', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(ventaConUsuario)
	});

	// Marcar como sincronizada en IndexedDB usando el helper de compatibilidad
	await marcarVentaComoSincronizadaCompat(venta.id_global);
	return data;
}

export function guardarVentaLocal(venta) {
	// Preferir implementación de IndexedDB de db-local.js
	if (typeof window.guardarVentaLocal === 'function' && window.guardarVentaLocal !== guardarVentaLocal) {
		return window.guardarVentaLocal(venta);
	}
	return guardarVentaLocalIDB(venta);
}

export function marcarVentaComoSincronizadaCompat(idGlobal) {
	// Preferir IndexedDB implementation si existe
	if (typeof window.abrirIndexedDB === 'function' && typeof window.marcarComoSincronizada === 'function') {
		return window.abrirIndexedDB().then(db => window.marcarComoSincronizada(db, idGlobal));
	}
	return marcarComoSincronizada(abrirIndexedDB(), idGlobal);
}

function carritosCoinciden(items = []) {
	if (!Array.isArray(items) || carrito.length !== items.length) return false;
	return items.every((item, index) => {
		const actual = carrito[index];
		return actual
			&& String(actual.codigo || '') === String(item.codigo || '')
			&& Number(actual.cantidad || 0) === Number(item.cantidad || 0);
	});
}

async function manejarVentaConfirmadaEnServidor(evento) {
	const detalle = evento?.detail || {};
	const venta = detalle.venta;
	if (!venta || vendiendo) return;

	// No borrar una venta nueva que el operador haya comenzado mientras esperaba reconexión.
	if (carrito.length && !carritosCoinciden(venta.items)) return;

	try {
		if (typeof window.finalizarVentaUI === 'function') window.finalizarVentaUI();
		await imprimirNotaLocal(venta);
		showToast(`✅ Venta ${venta.nro_nota || venta.id_global} registrada y sincronizada`, 'success', 6000);
	} catch (err) {
		console.warn('Venta sincronizada, pero no se pudo abrir la nota', err);
		showToast('Venta sincronizada. No se pudo abrir la nota automáticamente.', 'info', 6000);
	}
}

if (typeof window !== 'undefined') {
	window.addEventListener('venta-registrada-backend', (evento) => {
		void manejarVentaConfirmadaEnServidor(evento);
	});
}

export function intentarSincronizar() {
	const historico = JSON.parse(localStorage.getItem('ventas_pendientes') || '[]');
	const pendientes = historico.filter(v => !v.sync);
	if (pendientes.length === 0) return;

	pendientes.reduce(async (promise, venta) => {
		await promise;
		return enviarVentaAlServidor(venta).catch(e => console.error(e));
	}, Promise.resolve()).then(() => {
		if (typeof window.actualizarHistorial === 'function') {
			window.actualizarHistorial();
		}
	});
}

// Exponer algunas funciones también en window para código legado
if (typeof window !== 'undefined') {
	window.renderVentaSeleccionada = renderVentaSeleccionada;
	window.cargarHistorialDevoluciones = cargarHistorialDevoluciones;
	window.actualizarSyncPendientes = actualizarSyncPendientes;
	window.intentarSincronizar = intentarSincronizar;
}

