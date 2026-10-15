import { apiFetchJson } from './app-api.js';
import { obtenerCursorSync, guardarEventosSync, actualizarRevisionEventoSync, actualizarRevisionEventosSync, encolarProductoSync, obtenerProductosSyncPendientes, actualizarProductoSync, encolarAjusteSync, obtenerAjustesSyncPendientes, actualizarAjusteSync } from './db-local.js';

function calcularTotalesVenta(venta) {
  const items = Array.isArray(venta.items) ? venta.items : [];
  const tasa = Number(venta.tasa_bcv || 0) || 0;

  let totalBs = 0;
  let totalUsd = 0;

  for (const it of items) {
    const cantidad = Number(it.cantidad || 0) || 0;
    const precioUsd = Number(it.precio_usd || 0) || 0;
    const subBs = it.subtotal_bs != null
      ? Number(it.subtotal_bs || 0)
      : (tasa > 0 ? cantidad * precioUsd * tasa : 0);

    totalBs += subBs;
    totalUsd += (precioUsd * cantidad);
  }

  if ((!totalUsd || totalUsd <= 0) && tasa > 0 && totalBs > 0) {
    totalUsd = totalBs / tasa;
  }

  return { total_bs: totalBs, total_usd: totalUsd };
}

function buildVentaEvent(venta) {
  const eventoUid = venta.id_global || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const totales = calcularTotalesVenta(venta);
  return {
    evento_uid: eventoUid,
    tipo: 'venta_registrada',
    entidad: 'venta',
    entidad_id_local: venta.id_global || null,
    payload: {
      id_global: venta.id_global,
      fecha: venta.fecha,
      cliente: venta.cliente,
      cedula: venta.cedula,
      telefono: venta.telefono,
      tasa_bcv: venta.tasa_bcv,
      descuento: venta.descuento,
      metodo_pago: venta.metodo_pago,
      referencia: venta.referencia,
      credito: venta.credito,
      dias_vencimiento: venta.dias_vencimiento,
      fecha_vencimiento: venta.fecha_vencimiento,
      iva_pct: venta.iva_pct,
      igtf_pct: venta.igtf_pct,
      total_bs: totales.total_bs,
      total_usd: totales.total_usd,
      items: venta.items || []
    }
  };
}

export async function enviarVentaASync(venta) {
  if (!venta) return;
  if (!navigator.onLine) return; // por ahora solo sincronizamos cuando hay internet

  const evento = buildVentaEvent(venta);

  try {
    await apiFetchJson('/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origen: 'pos-local', eventos: [evento] })
    });
  } catch (err) {
    // No rompemos el flujo de la venta si falla la sync; se podrá reintentar en fases posteriores
    console.warn('Error enviando venta a /sync/push:', err.message || err);
  }
}

export async function enviarEventosSync(eventos, origen = 'pos-local') {
  if (!Array.isArray(eventos) || eventos.length === 0) return;
  if (!navigator.onLine) return;

  try {
    await apiFetchJson('/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origen, eventos })
    });
  } catch (err) {
    console.warn('Error enviando eventos de sync:', err.message || err);
  }
}

export async function obtenerEventosSync(desdeId = 0, limit = 50) {
  if (!navigator.onLine) return { success: false, eventos: [], next_cursor: desdeId, has_more: false };
  const params = new URLSearchParams({
    desde_id: String(Math.max(0, Number(desdeId) || 0)),
    limit: String(Math.min(100, Math.max(1, Number(limit) || 50))),
  });
  return apiFetchJson(`/sync/pull?${params.toString()}`);
}

export async function sincronizarEventosRemotos() {
  if (!navigator.onLine) return { success: false, eventos: [], next_cursor: 0, has_more: false };
  const cursor = await obtenerCursorSync();
  const respuesta = await obtenerEventosSync(cursor, 50);
  if (!respuesta || respuesta.success !== true) return respuesta;
  await guardarEventosSync(respuesta.eventos || [], respuesta.next_cursor ?? cursor);
  let puedeVerBandeja = false;
  try {
    const usuario = JSON.parse(localStorage.getItem('auth_user') || 'null');
    puedeVerBandeja = ['admin', 'admin_empresa'].includes(usuario?.rol);
  } catch (_) { }
  window.dispatchEvent(new CustomEvent('sync-status', {
    detail: {
      type: 'pull-complete',
      count: Array.isArray(respuesta.eventos) ? respuesta.eventos.length : 0,
      hasMore: respuesta.has_more === true,
      message: puedeVerBandeja && respuesta.eventos?.length
        ? `Se descargaron ${respuesta.eventos.length} eventos remotos${respuesta.has_more ? '. Continuando en la próxima conexión' : ''}`
        : undefined,
    },
  }));
  return respuesta;
}

export async function marcarEventoRemotoRevisado(eventoUid, estado = 'revisado') {
  const respuesta = await apiFetchJson(`/sync/events/${encodeURIComponent(eventoUid)}/revision`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ estado }),
  });
  if (!respuesta || respuesta.success !== true) return respuesta;
  await actualizarRevisionEventoSync(eventoUid, respuesta.revision_estado || estado);
  window.dispatchEvent(new CustomEvent('sync-status', {
    detail: { type: 'review-updated', eventoUid, estado: respuesta.revision_estado || estado },
  }));
  return respuesta;
}

export async function marcarTodosLosEventosRemotosRevisados() {
  const respuesta = await apiFetchJson('/sync/events/revision-all', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ estado: 'revisado' }),
  });
  if (!respuesta || respuesta.success !== true) return respuesta;
  await actualizarRevisionEventosSync('revisado');
  window.dispatchEvent(new CustomEvent('sync-status', {
    detail: { type: 'review-updated', count: respuesta.actualizados || 0 },
  }));
  return respuesta;
}

export async function guardarProductoParaSync(payload) {
  const eventoUid = await encolarProductoSync(payload);
  if (navigator.onLine) await sincronizarProductosPendientes();
  return eventoUid;
}

export async function sincronizarProductosPendientes() {
  if (!navigator.onLine) return { enviados: 0, errores: 0 };
  const pendientes = await obtenerProductosSyncPendientes();
  let enviados = 0;
  let errores = 0;

  for (const item of pendientes) {
    try {
      const respuesta = await apiFetchJson('/sync/productos/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ evento_uid: item.evento_uid, payload: item.payload }),
      });
      await actualizarProductoSync(item.evento_uid, respuesta?.success ? 'aplicado' : 'error', respuesta?.error || null);
      if (respuesta?.success) enviados += 1;
      else errores += 1;
    } catch (err) {
      const esFalloDeRed = !navigator.onLine || err instanceof TypeError || /fetch|network|internet|conex/i.test(err.message || '');
      if (!esFalloDeRed) {
        await actualizarProductoSync(item.evento_uid, 'error', err.message || 'Error aplicando producto');
      }
      errores += 1;
    }
  }

  if (enviados || errores) {
    window.dispatchEvent(new CustomEvent('sync-status', {
      detail: { type: errores ? 'warn' : 'success', message: `Productos sync: ${enviados} aplicados${errores ? `, ${errores} con error` : ''}` },
    }));
  }
  return { enviados, errores };
}

export async function guardarAjusteStockParaSync(payload) {
  const eventoUid = await encolarAjusteSync(payload);
  if (navigator.onLine) await sincronizarAjustesStockPendientes();
  return eventoUid;
}

export async function sincronizarAjustesStockPendientes() {
  if (!navigator.onLine) return { enviados: 0, errores: 0 };
  const pendientes = await obtenerAjustesSyncPendientes();
  let enviados = 0;
  let errores = 0;

  for (const item of pendientes) {
    try {
      const respuesta = await apiFetchJson('/sync/ajustes/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ evento_uid: item.evento_uid, payload: item.payload }),
      });
      await actualizarAjusteSync(item.evento_uid, respuesta?.success ? 'aplicado' : 'error', respuesta?.error || null);
      if (respuesta?.success) enviados += 1;
      else errores += 1;
    } catch (err) {
      const esFalloDeRed = !navigator.onLine || err instanceof TypeError || /fetch|network|internet|conex/i.test(err.message || '');
      if (!esFalloDeRed) await actualizarAjusteSync(item.evento_uid, 'error', err.message || 'Error aplicando ajuste');
      errores += 1;
    }
  }

  if (enviados || errores) {
    window.dispatchEvent(new CustomEvent('sync-status', {
      detail: { type: errores ? 'warn' : 'success', message: `Ajustes sync: ${enviados} aplicados${errores ? `, ${errores} con error` : ''}` },
    }));
  }
  return { enviados, errores };
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    window.setTimeout(() => {
      sincronizarProductosPendientes().catch((err) => {
        console.warn('No se pudieron sincronizar productos al reconectar', err);
      });
      sincronizarAjustesStockPendientes().catch((err) => {
        console.warn('No se pudieron sincronizar ajustes al reconectar', err);
      });
    }, 500);
  });

  if (navigator.onLine) {
    sincronizarProductosPendientes().catch((err) => {
      console.warn('No se pudieron sincronizar productos pendientes', err);
    });
    sincronizarAjustesStockPendientes().catch((err) => {
      console.warn('No se pudieron sincronizar ajustes pendientes', err);
    });
  }
}
