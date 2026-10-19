import { apiFetchJson } from './app-api.js';

(function () {
    const defaults = {
        color_primario: '#2563eb',
        color_secundario: '#0f172a',
        color_acento: '#f97316'
    };

    function applyVars(empresa = {}) {
        const root = document.documentElement;
        const p = empresa.color_primario || defaults.color_primario;
        const s = empresa.color_secundario || defaults.color_secundario;
        const a = empresa.color_acento || defaults.color_acento;
        root.style.setProperty('--brand-primary', p);
        root.style.setProperty('--brand-secondary', s);
        root.style.setProperty('--brand-accent', a);
    }

    function applyBrandingDom(branding = {}) {
        const titulo = (branding.titulo || 'Nexa CTRL').toString().trim() || 'Nexa CTRL';
        const drawerNombre = (branding.drawer_nombre || branding.titulo || 'Nexa CTRL').toString().trim() || titulo;

        const mainTitleEl = document.getElementById('brand-main-title');
        if (mainTitleEl) {
            mainTitleEl.textContent = titulo;
        }

        const drawerNameEl = document.getElementById('drawer-app-name');
        if (drawerNameEl) {
            drawerNameEl.textContent = drawerNombre;
        }

        const footerEl = document.getElementById('global-footer-branding');
        if (footerEl) {
            const year = new Date().getFullYear();
            footerEl.textContent = `© ${year} ${titulo}. Sistema de gestión de ventas.`;
        }

        if (typeof document !== 'undefined' && document.title) {
            let t = document.title;
            const patterns = [
                /Diesel[-\s]*CTRL/gi,
                /Diesel[-\s]*Ctrl/gi,
                /DIESEL[-\s]*CTRL/gi
            ];
            patterns.forEach((re) => {
                t = t.replace(re, titulo);
            });
            document.title = t;
        }
    }

    async function loadAndApplyEmpresaTheme() {
        if (window.location.pathname.startsWith('/login')) return;
        // Usa cache local si existe
        try {
            const cached = localStorage.getItem('empresa_config');
            if (cached) {
                const empresa = JSON.parse(cached);
                applyVars(empresa);
            }
        } catch {}

        try {
            const data = await apiFetchJson('/admin/ajustes/config');
            if (data?.empresa) {
                applyVars(data.empresa);
                try { localStorage.setItem('empresa_config', JSON.stringify(data.empresa)); } catch {}
            }
        } catch (err) {
            console.warn('No se pudo aplicar tema de empresa', err?.message || err);
        }
    }

    async function loadAndApplyBranding() {
        try {
            const data = await apiFetchJson('/admin/ajustes/branding');
            if (data && (data.titulo || data.drawer_nombre)) {
                applyBrandingDom(data);
            }
        } catch (err) {
            console.warn('No se pudo aplicar branding global', err?.message || err);
        }
    }

    // ===== Toggle de tema claro/oscuro =====
    // Las páginas ya aplican .dark desde <head> con la key 'nexa-theme';
    // aquí solo se inyecta el botón en el header y se persiste la elección.
    const THEME_KEY = 'nexa-theme';

    function isDark() {
        return document.documentElement.classList.contains('dark');
    }

    function applyThemeMode(dark) {
        document.documentElement.classList.toggle('dark', dark);
        try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch {}
        // Avisar a los módulos (dashboard/Chart.js) para re-pintar con los colores del tema.
        try {
            document.dispatchEvent(new CustomEvent('nexa-theme-change', { detail: { dark } }));
        } catch {}
        const icon = document.querySelector('#btn-theme-toggle i');
        if (icon) icon.className = `fas ${dark ? 'fa-sun' : 'fa-moon'} text-sm`;
        const btn = document.getElementById('btn-theme-toggle');
        if (btn) {
            btn.setAttribute('aria-pressed', String(dark));
            btn.title = dark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro';
        }
    }

    function mountThemeToggle(attempt = 0) {
        if (typeof document === 'undefined') return;
        if (document.getElementById('btn-theme-toggle')) return;
        // Anclaje: actions del header (layout-shell o nav estático de página).
        const anchor = document.querySelector('.app-shell-nav .app-shell-actions')
            || document.querySelector('.app-shell-nav .container > div:last-child')
            || document.getElementById('app-session-status')?.parentElement;
        if (!anchor) {
            // El header puede montarse después (layout-shell en DOMContentLoaded).
            if (attempt < 10) setTimeout(() => mountThemeToggle(attempt + 1), 250);
            return;
        }
        const dark = isDark();
        const btn = document.createElement('button');
        btn.id = 'btn-theme-toggle';
        btn.type = 'button';
        btn.title = dark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro';
        btn.setAttribute('aria-label', btn.title);
        btn.setAttribute('aria-pressed', String(dark));
        btn.className = 'h-9 w-9 rounded-full bg-white/5 hover:bg-white/10 transition flex items-center justify-center text-white shadow-md shadow-black/40 border border-white/10';
        btn.innerHTML = `<i class="fas ${dark ? 'fa-sun' : 'fa-moon'} text-sm"></i>`;
        btn.addEventListener('click', () => applyThemeMode(!isDark()));
        anchor.insertBefore(btn, anchor.firstChild);
    }

    // Esperar la verificación de sesión si auth-guard está presente (evita 401 al arrancar).
    const authReady = (typeof window !== 'undefined' && window.__authReady) || Promise.resolve(null);
    void authReady.then(() => {
        loadAndApplyEmpresaTheme();
        mountThemeToggle();
    });
})();
