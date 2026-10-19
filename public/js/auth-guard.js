import { apiFetchJson } from './app-api.js';
import { getFirstAllowedRoute, getRouteModuleKey, userHasModulePermission } from './modules/access-control.js';

// Protección de autenticación para todas las páginas
(function () {
  document.documentElement.classList.add('auth-checking');

  // Señal global: las páginas esperan esta promesa antes de lanzar sus
  // primeras llamadas a la API, para evitar la carrera con la verificación
  // de sesión (y los 401 "No autorizado" fantasma al arrancar).
  let resolveAuthReady;
  window.__authReady = new Promise((resolve) => { resolveAuthReady = resolve; });

  // Forzar uso de cookies httpOnly (no tokens en localStorage)
  try { localStorage.removeItem('auth_token'); } catch { }

  // Wrapper global de fetch para enviar cookies y limpiar Authorization inválido
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const opts = { ...init, credentials: 'same-origin' };
    if (opts.headers) {
      const headers = new Headers(opts.headers);
      const auth = headers.get('Authorization') || '';
      if (/^Bearer\s*(null|undefined)?\s*$/i.test(auth)) {
        headers.delete('Authorization');
      }
      opts.headers = headers;
    }
    return originalFetch(input, opts);
  };

  // Verificar si estamos en la página de login: ahí no aplicamos guardas
  if (window.location.pathname.startsWith('/login')) {
    document.documentElement.classList.remove('auth-checking');
    resolveAuthReady(null);
    return;
  }

  if (['localhost', '127.0.0.1', '::1'].includes(window.location.hostname) && 'serviceWorker' in navigator) {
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
  }

  const storedUser = JSON.parse(localStorage.getItem('auth_user') || 'null');

  const isEmpresaAdminRole = (rol) => rol === 'admin' || rol === 'admin_empresa';
  const isSuperAdminRole = (rol) => rol === 'superadmin';

  function getRedirectRouteForUser(user) {
    if (isSuperAdminRole(user && user.rol)) {
      return '/admin-empresas';
    }
    return getFirstAllowedRoute(user);
  }

  function setElementVisible(element, visible) {
    if (!element) return;
    if (visible) {
      element.style.removeProperty('display');
    } else {
      element.style.display = 'none';
    }
  }

  function applyModuleVisibilityToNav(drawer, currentUser) {
    if (!drawer || !currentUser) return;
    const navLinks = drawer.querySelectorAll('nav a[href]');
    navLinks.forEach((link) => {
      const moduleKey = link.dataset.moduleKey || getRouteModuleKey(link.getAttribute('href') || '');
      if (!moduleKey) return;
      setElementVisible(link, userHasModulePermission(currentUser, moduleKey));
    });
  }

  function clearTrialSessionFlags() {
    try {
      const keys = [];
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith('trial_notice_shown_')) {
          keys.push(k);
        }
      }
      keys.forEach((k) => sessionStorage.removeItem(k));
    } catch (_) {
      // ignorar errores de sessionStorage
    }
  }

  function mostrarModalTrial(user) {
    if (!user || !user.empresa_trial || !user.empresa_trial.dias_restantes) return;

    const empresaId = user.empresa_id || user.empresa_codigo || 'unknown';
    const storageKey = `trial_notice_hidden_${empresaId}`;
    const sessionKey = `trial_notice_shown_${empresaId}`;
    try {
      if (localStorage.getItem(storageKey) === '1') return;
      if (sessionStorage.getItem(sessionKey) === '1') return;
    } catch (_) {
      // si localStorage falla, seguimos y mostramos una sola vez
    }

    if (document.getElementById('trial-modal-overlay')) return;

    const overlay = document.createElement('div');
    overlay.id = 'trial-modal-overlay';
    overlay.className = 'fixed inset-0 z-50 flex items-center justify-center bg-slate-900/70 backdrop-blur-sm px-4';

    const card = document.createElement('div');
    card.className = 'bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 relative';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'absolute top-3 right-3 text-slate-400 hover:text-slate-600';
    closeBtn.innerHTML = '<i class="fas fa-times"></i>';

    const header = document.createElement('div');
    header.className = 'flex items-start gap-3 mb-3';
    header.innerHTML = `
      <div class="h-10 w-10 rounded-full bg-blue-50 flex items-center justify-center text-blue-600">
        <i class="fas fa-gift"></i>
      </div>
      <div>
        <h2 class="text-base font-semibold text-slate-800">Prueba gratis activa</h2>
        <p class="text-xs text-slate-500 mt-0.5">Aprovecha estos días para configurar tu empresa y probar Nexa CTRL.</p>
      </div>
    `;

    const body = document.createElement('div');
    body.className = 'text-sm text-slate-700 space-y-2';

    const dias = Number(user.empresa_trial.dias_restantes || 0);
    const diasTexto = dias === 1 ? '1 día restante' : `${dias} días restantes`;
    const fechaFin = user.empresa_trial.termina_el
      ? new Date(user.empresa_trial.termina_el).toLocaleDateString('es-VE')
      : null;

    const p1 = document.createElement('p');
    p1.textContent = `Tu empresa está en período de prueba gratis. Tienes ${diasTexto}.`;

    const p2 = document.createElement('p');
    p2.className = 'text-xs text-slate-500';
    p2.textContent = fechaFin
      ? `Al finalizar la prueba podrás activar un plan de pago para seguir usando el sistema sin interrupciones. Fecha estimada de fin: ${fechaFin}.`
      : 'Al finalizar la prueba podrás activar un plan de pago para seguir usando el sistema sin interrupciones.';

    body.appendChild(p1);
    body.appendChild(p2);

    const footer = document.createElement('div');
    footer.className = 'mt-4 flex items-center justify-between gap-3';

    const checkboxLabel = document.createElement('label');
    checkboxLabel.className = 'flex items-center gap-2 text-xs text-slate-600 cursor-pointer select-none';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'rounded border-slate-300 text-blue-600 focus:ring-blue-500';
    const spanChk = document.createElement('span');
    spanChk.textContent = 'No mostrar más este mensaje para esta empresa';
    checkboxLabel.appendChild(checkbox);
    checkboxLabel.appendChild(spanChk);

    const btnOk = document.createElement('button');
    btnOk.type = 'button';
    btnOk.className = 'px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm';
    btnOk.textContent = 'Entendido';

    footer.appendChild(checkboxLabel);
    footer.appendChild(btnOk);

    function cerrar() {
      try {
        if (checkbox.checked) {
          localStorage.setItem(storageKey, '1');
        }
        // marcar que ya se mostró en esta sesión de navegador
        sessionStorage.setItem(sessionKey, '1');
      } catch (_) { }
      overlay.remove();
    }

    closeBtn.addEventListener('click', cerrar);
    btnOk.addEventListener('click', cerrar);

    card.appendChild(closeBtn);
    card.appendChild(header);
    card.appendChild(body);
    card.appendChild(footer);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  function actualizarPillSesion(user, intento = 0) {
    if (!user) return;
    const pill = document.getElementById('app-session-status');
    const textEl = document.getElementById('app-session-status-text');
    const dotEl = document.getElementById('app-session-status-dot');

    // Si el header aún no está montado (páginas con layout-shell), reintentar unas veces
    if ((!pill || !textEl || !dotEl) && intento < 5) {
      setTimeout(() => actualizarPillSesion(user, intento + 1), 120);
      return;
    }
    if (!pill || !textEl || !dotEl) return;

    let label = 'Sesión activa';
    let shortLabel = 'Activa';
    let color = '#22c55e'; // verde por defecto

    if (user.empresa_estado === 'suspendida') {
      label = 'Cuenta suspendida';
      shortLabel = 'Susp.';
      color = '#ef4444';
    } else if (user.empresa_trial && Number(user.empresa_trial.dias_restantes || 0) > 0) {
      label = 'Free trial';
      shortLabel = 'Trial';
      color = '#fbbf24';
    }

    textEl.textContent = label;
    pill.dataset.shortLabel = shortLabel;
    pill.setAttribute('title', label);
    pill.setAttribute('aria-label', label);
    dotEl.style.backgroundColor = color;
    dotEl.style.boxShadow = `0 0 0 2px ${color}33`;
    pill.classList.remove('hidden');
  }

  function parseDateStart(value) {
    if (!value) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function addDays(baseDate, days) {
    const d = new Date(baseDate.getTime());
    d.setDate(d.getDate() + days);
    return d;
  }

  function formatDateES(date) {
    try {
      return date.toLocaleDateString('es-VE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    } catch {
      return date.toISOString().slice(0, 10);
    }
  }

  function isoDateOnly(date) {
    return date.toISOString().slice(0, 10);
  }

  function buildLicenciaAlertContext(user) {
    if (!user) return null;

    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const proximoCobro = parseDateStart(user.empresa_proximo_cobro);
    const diasGracia = Number.isFinite(Number(user.empresa_dias_gracia)) ? Number(user.empresa_dias_gracia) : 0;

    if (user.empresa_estado === 'suspendida') {
      let limiteTxt = '';
      if (proximoCobro) {
        const limite = addDays(proximoCobro, Math.max(0, diasGracia));
        limiteTxt = ` La fecha límite era ${formatDateES(limite)}.`;
      }
      return {
        tipo: 'suspendida',
        tono: 'rose',
        titulo: 'Empresa suspendida por pago',
        mensaje: `No puedes registrar ventas hasta regularizar el plan.${limiteTxt}`,
        proximoCobro,
        limite: proximoCobro ? addDays(proximoCobro, Math.max(0, diasGracia)) : null,
      };
    }

    if (!proximoCobro) return null;

    const inicioGracia = proximoCobro;
    const avisoPrevio = addDays(inicioGracia, -3);
    const limiteGracia = addDays(inicioGracia, Math.max(0, diasGracia));

    if (hoy >= avisoPrevio && hoy <= inicioGracia) {
      const fechaInicioTxt = formatDateES(inicioGracia);
      const msg = hoy.getTime() === inicioGracia.getTime()
        ? `Tu empresa vence hoy (${fechaInicioTxt}). Paga hoy para evitar entrar en días de gracia.`
        : `Tu empresa entrará en días de gracia el ${fechaInicioTxt}. Te recomendamos pagar antes de esa fecha.`;
      return {
        tipo: 'pregracia',
        tono: 'amber',
        titulo: 'Aviso de vencimiento próximo',
        mensaje: msg,
        proximoCobro,
        limite: limiteGracia,
      };
    }

    if (hoy > inicioGracia && hoy <= limiteGracia) {
      const limiteTxt = formatDateES(limiteGracia);
      return {
        tipo: 'en_gracia',
        tono: 'rose',
        titulo: 'Empresa en días de gracia',
        mensaje: `La empresa ya pasó su fecha de cobro y está en días de gracia. Paga antes del ${limiteTxt}.`,
        proximoCobro,
        limite: limiteGracia,
      };
    }

    return null;
  }

  function buildLicenciaAlertDismissKey(user, ctx) {
    const empresaRef = user.empresa_id || user.empresa_codigo || 'unknown';
    const fechaCobro = ctx.proximoCobro ? isoDateOnly(ctx.proximoCobro) : 'sin-cobro';
    const fechaLimite = ctx.limite ? isoDateOnly(ctx.limite) : 'sin-limite';
    return `licencia_alerta_hidden_${empresaRef}_${ctx.tipo}_${fechaCobro}_${fechaLimite}`;
  }

  function isLicenciaAlertDismissed(key) {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  }

  function dismissLicenciaAlert(key) {
    try {
      localStorage.setItem(key, '1');
    } catch {
      // ignorar fallo de almacenamiento
    }
  }

  function mostrarAlertaSuspensionPago(user, intento = 0) {
    const existente = document.getElementById('app-licencia-alerta');
    const ctx = buildLicenciaAlertContext(user);
    if (!ctx) {
      if (existente) existente.remove();
      return;
    }

    const dismissKey = buildLicenciaAlertDismissKey(user, ctx);
    if (isLicenciaAlertDismissed(dismissKey)) {
      if (existente) existente.remove();
      return;
    }

    if (!document.body && intento < 8) {
      setTimeout(() => mostrarAlertaSuspensionPago(user, intento + 1), 120);
      return;
    }
    if (!document.body) return;

    const nav = document.querySelector('body > nav') || document.querySelector('nav.bg-gradient-to-r');
    if (!nav && intento < 8) {
      setTimeout(() => mostrarAlertaSuspensionPago(user, intento + 1), 120);
      return;
    }

    if (existente) {
      const existingKey = existente.dataset.dismissKey || '';
      if ((nav && existente.previousElementSibling !== nav) || existingKey !== dismissKey) {
        try { existente.remove(); } catch { }
      } else {
        return;
      }
    }

    const tone = ctx.tono === 'amber'
      ? {
        border: 'border-amber-300/80',
        bg: 'bg-amber-50',
        text: 'text-amber-800',
        close: 'text-amber-600 hover:bg-amber-100 hover:text-amber-800',
        btn: 'bg-amber-600 hover:bg-amber-700',
      }
      : {
        border: 'border-rose-300/80',
        bg: 'bg-rose-50',
        text: 'text-rose-800',
        close: 'text-rose-600 hover:bg-rose-100 hover:text-rose-800',
        btn: 'bg-rose-600 hover:bg-rose-700',
      };

    const alert = document.createElement('section');
    alert.id = 'app-licencia-alerta';
    alert.dataset.dismissKey = dismissKey;
    alert.className = 'w-full py-2';
    alert.innerHTML = `
    <div class="container mx-auto px-4">
      <div class="relative w-full rounded-2xl border ${tone.border} ${tone.bg} ${tone.text} px-10 py-3 text-center text-xs md:text-sm font-semibold shadow-sm">
        <button
          type="button"
          id="app-licencia-alerta-close"
          aria-label="Cerrar alerta"
          class="absolute right-2 top-2 h-7 w-7 rounded-full ${tone.close} transition flex items-center justify-center"
        >
          <i class="fas fa-xmark"></i>
        </button>
        <div class="flex flex-col md:flex-row items-center justify-center gap-2 md:gap-3">
          <div>
            <i class="fas fa-triangle-exclamation mr-2"></i>
            <span class="font-black mr-1">${ctx.titulo}:</span>${ctx.mensaje}
          </div>
          <button
            type="button"
            id="app-licencia-alerta-go-plan"
            class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg ${tone.btn} text-white text-[11px] md:text-xs font-bold transition"
          >
            <i class="fas fa-arrow-right"></i>
            Ir a planes y pagos
          </button>
        </div>
        </div>
      </div>
    `;

    if (nav && nav.parentNode) {
      nav.insertAdjacentElement('afterend', alert);
    } else {
      document.body.insertAdjacentElement('afterbegin', alert);
    }

    const closeBtn = document.getElementById('app-licencia-alerta-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        dismissLicenciaAlert(dismissKey);
        try { alert.remove(); } catch { }
      });
    }

    const goPlanBtn = document.getElementById('app-licencia-alerta-go-plan');
    if (goPlanBtn) {
      goPlanBtn.addEventListener('click', () => {
        window.location.href = '/ajustes#aj-sec-plan';
      });
    }
  }

  function applyRoleGuards(u) {
    if (!u) return false;

    const path = window.location.pathname;
    const esPanelEmpresasPretty = path.startsWith('/admin-empresas');
    const esPanelEmpresasLegacy = path.startsWith('/pages/admin-empresas.html');
    const esPanelSuscripcionesPretty = path.startsWith('/admin-suscripciones');
    const esPanelSuscripcionesLegacy = path.startsWith('/pages/admin-suscripciones.html');

    // Superadmin: solo panel master y ajustes (2FA)
    if (isSuperAdminRole(u.rol)) {
      const esAjustes = path.startsWith('/ajustes');
      if (!esPanelEmpresasPretty && !esPanelEmpresasLegacy && !esPanelSuscripcionesPretty && !esPanelSuscripcionesLegacy && !esAjustes) {
        window.location.href = getRedirectRouteForUser(u);
        return false;
      }
      return true;
    }

    const esPanelEmpresas = esPanelEmpresasPretty || esPanelEmpresasLegacy || esPanelSuscripcionesPretty || esPanelSuscripcionesLegacy;
    if (esPanelEmpresas) {
      // Panel master solo para superadmin
      window.location.href = getRedirectRouteForUser(u);
      return false;
    }

    if (path.startsWith('/usuarios') && !isEmpresaAdminRole(u.rol)) {
      window.location.href = getRedirectRouteForUser(u);
      return false;
    }

    const moduleKey = getRouteModuleKey(path);
    if (moduleKey && !userHasModulePermission(u, moduleKey)) {
      window.location.href = getRedirectRouteForUser(u);
      return false;
    }

    return true;
  }

  async function verificarSesion() {
    const data = await apiFetchJson('/auth/verificar');
    if (data && data.valido && data.usuario) {
      localStorage.setItem('auth_user', JSON.stringify(data.usuario));
      return data.usuario;
    }
    throw new Error('Sesión inválida');
  }

  function redirectLogin() {
    resolveAuthReady(null);
    localStorage.removeItem('auth_user');
    clearTrialSessionFlags();
    document.documentElement.classList.add('auth-checking');
    window.location.replace('/login');
  }

  function markAuthReady() {
    document.documentElement.classList.remove('auth-checking');
  }

  function handleVerifiedUser(u) {
    resolveAuthReady(u);
    if (!applyRoleGuards(u)) return;
    markAuthReady();
    mostrarModalTrial(u);
    actualizarPillSesion(u);
    mostrarAlertaSuspensionPago(u);
  }

  if (storedUser) {
    if (!applyRoleGuards(storedUser)) return;
    verificarSesion()
      .then(handleVerifiedUser)
      .catch(() => redirectLogin());
  } else {
    verificarSesion()
      .then(handleVerifiedUser)
      .catch(() => redirectLogin());
  }

  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    document.documentElement.classList.add('auth-checking');
    verificarSesion().then(handleVerifiedUser).catch(() => redirectLogin());
  });

  function applyNavGuards() {
    const drawer = document.getElementById('drawer');
    const currentUser = JSON.parse(localStorage.getItem('auth_user') || 'null');
    if (drawer && currentUser) {
      const isEmpresaAdmin = isEmpresaAdminRole(currentUser.rol);
      const isSuperAdmin = isSuperAdminRole(currentUser.rol);
      const canAccessAjustes = userHasModulePermission(currentUser, 'ajustes');
      const canAccessUsuarios = userHasModulePermission(currentUser, 'usuarios');
      const canAccessDashboard = userHasModulePermission(currentUser, 'dashboard');

      // Superadmin: menú especial para panel master y ajustes de cuenta
      if (isSuperAdmin) {
        const nav = drawer.querySelector('nav');
        if (nav) {
          const menuItems = [];
          if (userHasModulePermission(currentUser, 'admin_empresas')) {
            menuItems.push(`
            <a href="/admin-empresas" data-module-key="admin_empresas" class="flex items-center gap-3 p-3 rounded-xl hover:bg-slate-100 transition">
              <i class="fas fa-building text-blue-600"></i>
              Empresas (Master)
            </a>
            `);
            menuItems.push(`
            <a href="/admin-suscripciones" data-module-key="admin_empresas" class="flex items-center gap-3 p-3 rounded-xl hover:bg-slate-100 transition">
              <i class="fas fa-chart-pie text-cyan-600"></i>
              Suscripciones
            </a>
            `);
          }
          if (canAccessAjustes) {
            menuItems.push(`
            <a href="/pages/ajustes.html" data-module-key="ajustes" class="flex items-center gap-3 p-3 rounded-xl hover:bg-slate-100 transition">
              <i class="fas fa-shield-alt text-emerald-600"></i>
              Seguridad / 2FA
            </a>
            `);
          }
          nav.innerHTML = menuItems.join('');
        }
      }

      // Mostrar/ocultar accesos solo admin (engranes de ajustes)
      const gearButtons = document.querySelectorAll('.admin-only-gear');
      gearButtons.forEach((btn) => {
        setElementVisible(btn, canAccessAjustes);
      });

      // Ocultar enlaces marcados solo para admin
      const adminLinks = document.querySelectorAll('.admin-only-nav');
      adminLinks.forEach((link) => {
        if (isEmpresaAdmin) {
          link.style.removeProperty('display');
        } else {
          link.style.display = 'none';
        }
      });

      // Mostrar link de usuarios solo para admins de empresa
      if (isEmpresaAdmin && canAccessUsuarios) {
        const nav = drawer.querySelector('nav');
        if (nav) {
          const existingUsuariosLink = nav.querySelector('#nav-usuarios') || nav.querySelector('a[href="/usuarios"]');
          if (!existingUsuariosLink) {
            const usuariosLink = document.createElement('a');
            usuariosLink.href = '/usuarios';
            usuariosLink.className = 'flex items-center gap-3 p-3 rounded-xl hover:bg-slate-100 transition';
            usuariosLink.id = 'nav-usuarios';
            usuariosLink.dataset.moduleKey = 'usuarios';
            usuariosLink.innerHTML = '<i class="fas fa-user-shield text-purple-600"></i>Usuarios';
            nav.appendChild(usuariosLink);
          }
        }
      }

      // Ocultar dashboard para roles que no sean admin de empresa
      if (!canAccessDashboard) {
        const dashboardLinks = document.querySelectorAll('a[href="/pages/dashboard.html"]');
        dashboardLinks.forEach((link) => {
          link.style.display = 'none';
        });
      }

      applyModuleVisibilityToNav(drawer, currentUser);

      // Evitar duplicados del bloque de logout
      let logoutSection = document.getElementById('auth-logout-section');
      if (!logoutSection) {
        logoutSection = document.createElement('div');
        logoutSection.id = 'auth-logout-section';
        logoutSection.className = 'p-4 border-t border-slate-200 bg-slate-50';
        logoutSection.innerHTML = `
        <div class="flex items-center gap-3 mb-3">
          <div class="h-10 w-10 rounded-full bg-blue-100 flex items-center justify-center">
            <i class="fas fa-user text-blue-600"></i>
          </div>
          <div class="flex-1 min-w-0">
            <p class="text-sm font-bold text-slate-800 truncate">${currentUser.nombre || currentUser.username}</p>
            <p class="text-xs text-slate-500 uppercase">${currentUser.rol}</p>
          </div>
        </div>
        <button id="btn-logout" class="w-full p-2 bg-red-100 hover:bg-red-200 text-red-700 rounded-lg text-sm font-semibold transition">
          <i class="fas fa-sign-out-alt mr-2"></i>Cerrar Sesión
        </button>
        `;

        const atajosDiv = drawer.querySelector('.p-4.border-t.border-slate-100.text-xs.text-slate-500');
        if (atajosDiv && atajosDiv.parentNode) {
          atajosDiv.parentNode.insertBefore(logoutSection, atajosDiv);
        } else {
          drawer.appendChild(logoutSection);
        }

        document.getElementById('btn-logout').addEventListener('click', async () => {
          document.documentElement.classList.add('auth-checking');
          try {
            await apiFetchJson('/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
          } catch (err) {
            console.error('Error cerrando sesión:', err);
          }

          localStorage.removeItem('auth_token');
          localStorage.removeItem('auth_user');
          clearTrialSessionFlags();
          window.location.replace('/login');
        });
      }
    }
  }

  // Agregar botón de logout y enlaces del menú al drawer si existe
  setTimeout(() => {
    try {
      applyNavGuards();
    } catch (err) {
      console.error('Error aplicando guards de navegación:', err);
    }
  }, 100);

  // Exportar utilidades de auth
  window.Auth = {
    getUser: () => JSON.parse(localStorage.getItem('auth_user') || 'null'),
    getToken: () => null,
    canAccessModule: (moduleKey) => userHasModulePermission(JSON.parse(localStorage.getItem('auth_user') || 'null'), moduleKey),
    isAdmin: () => {
      const user = JSON.parse(localStorage.getItem('auth_user') || 'null');
      return user && (user.rol === 'admin' || user.rol === 'admin_empresa');
    },
    applyNavGuards,
    getRedirectRoute: () => getRedirectRouteForUser(JSON.parse(localStorage.getItem('auth_user') || 'null')),
    logout: () => {
      document.documentElement.classList.add('auth-checking');
      try {
        apiFetchJson('/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) })
          .catch(() => { })
          .finally(() => {
            localStorage.removeItem('auth_user');
            clearTrialSessionFlags();
            window.location.replace('/login');
          });
      } catch {
        localStorage.removeItem('auth_user');
        clearTrialSessionFlags();
        window.location.replace('/login');
      }
    }
  };
})();
