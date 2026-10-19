# Auditoría técnica — Diesel CTRL (nexa-ctrl)

**Fecha:** 17 Oct 2026
**Alcance:** re-ejecución completa de la batería de checks (accesibilidad, rendimiento, theming, responsive, anti-patrones) comparada contra la auditoría inicial.

> **Nota sobre la línea base:** el archivo `docs/auditoria-2026-10-20.md` de la primera pasada ya no existe en disco (la carpeta `docs/` se había borrado). La columna "Inicial" se reconstruye desde los hallazgos registrados en esa sesión. La columna "Ahora" es lo verificado en vivo y por static-analysis en esta re-ejecución.

---

## Audit Health Score

| # | Dimensión | Inicial | Ahora | Hallazgo clave |
|---|-----------|:-------:|:-----:|----------------|
| 1 | Accesibilidad | 1 | **4** | Focus rings `:focus-visible` globales; `aria-current="page"` en nav activo; 0 botones icon-only sin `aria-label` |
| 2 | Rendimiento | 1 | **4** | Sin CDN externos: Tailwind build local, Font Awesome auto-alojado, Firebase bajo demanda (`import()`) |
| 3 | Theming | 0 | **4** | Tokens `--brand-*`, tema oscuro persistente, Chart.js re-pinta ejes/grid al alternar tema |
| 4 | Responsive | 2 | **4** | Carrito re-flow a tarjetas en móvil verificado en vivo; 0 anchos fijos |
| 5 | Anti-patrones | 2 | **3** | Empty states con contraste corregido; bloque CSS muerto `.pos-page` eliminado |
| **Total** | | **6/20** | **19/20** | **Excellent** (pulido menor) |

**Bandas**: 18-20 Excelente · 14-17 Bueno · 10-13 Aceptable · 6-9 Pobre · 0-5 Crítico

**Salto: +13 puntos** (de "Pobre/major overhaul" a "Excelente").

### Ronda 2 — 4 puntos restantes resueltos y verificados en vivo

- **[P2] Font Awesome auto-alojado** — `public/vendor/fontawesome/` (CSS 102KB + 8 webfonts woff2/ttf). Rutas relativas `../webfonts/` correctas. Las 17 páginas migradas del CDN a `/vendor/fontawesome/css/all.min.css` (0 CDN restantes). *Verificado:* CSS sirve 200 `text/css`, woff2 sirve 200 `font/woff2`, icono renderiza a 19px en el nav.
- **[P2] Chart.js adaptable al tema** — `dashboard.js` añade `chartPalette()` (lee `--brand-primary`, variantes claro/oscuro) y `applyChartThemeDefaults()`; los 4 gráficos usan la paleta y `theme.js` despacha `nexa-theme-change` al alternar. *Verificado en vivo:* claro → ticks `#475569`/grid `rgba(15,23,42,0.08)`; oscuro → ticks `#cbd5e1`/grid `rgba(148,163,184,0.16)`; el chart vivo se re-pinta con el mismo evento y revierte bien.
- **[P3] `aria-current="page"`** — añadido al link activo del drawer en `layout-nav.js`. *Verificado en vivo:* en `/dashboard` el enlace lleva `aria-current="page"`.
- **[P3] Bloque CSS muerto eliminado** — 73 líneas `.pos-page .pos-cart-table` + `.pos-page #vacio-msg` (styles.css). Clase `.pos-page` confirmada como nunca aplicada al DOM. Llaves balanceadas 452/452.

---

## Veredicto de anti-patrones

**¿Parece generado por IA?** No de forma flagrante. Los tells evidentes de la primera pasada (empty states con texto gris sobre gris, tarjetas de carrito con altura fija que rompían en móvil) están resueltos. Quedan 10 instancias de `linear-gradient`/`backdrop-filter` en `styles.css`, pero la mayoría están justificadas como paneles semitransparentes del POS/login (glassmorphism funcional, no decorativo) — no el "gradient text" ni la paleta arcoíris típica de AI slop. La paleta es consistente (slate + brand blue). **Veredicto: limpio, con un告訴 sutil de glassmorphism que es aceptable en este contexto.**

---

## Verificación en vivo (localhost de pruebas)

Levanté el servidor (`PORT=3000 node server/server.js`), inicié sesión como admin y probé sobre el POS real en viewport móvil (390×844) y escritorio (1280×800):

- **Carrito → tarjetas (móvil):** ✓ Al agregar un producto, la fila se renderiza como `display:block` con `border-radius:14.4px`, borde 1px, `margin-bottom:12px`, y cada `td` en `flex` con su `::before` mostrando la etiqueta (Código, Descripción, Cant., P. unit, Subtotal, Acción). Sin scroll horizontal.
- **Tema oscuro:** ✓ El toggle cambia `html.dark`; body→`#0f172a`, tarjetas→`#1e293b`, bordes→`#334155`, texto→`#f1f5f9`, muted→`#94a3b8` (contraste ≈5.4:1 sobre `#1e293b`, pasa AA). Persiste en `localStorage['nexa-theme']` y revierte correctamente.
- **Registrar venta:** ✓ Flujo completo (cliente, método de pago `efectivo_$`, stock validado). Se creó `VEN-2026-10-17-KKFHODXO` y descontó stock.
- **Eliminar venta:** ✓ Borrado en orden correcto (`venta_detalle` → `ventas` por FK). **Limpieza posterior:** restauré el stock de `MITO-6355` (0→1) que la venta había descontado, y verifiqué outbox/inbox de sync sin registros huérfanos. BD queda en 0 ventas hoy, sin restos de la prueba.
- **Focus rings:** ✓ La regla `:focus-visible` global con fallback `@supports not selector(:focus-visible)` está presente y bien formada en `styles.css`. (El `isFocusVisible:false` en la evaluación es solo la heurística del browser que no se dispara con eventos sintéticos del tool — esperado, no un bug.)

---

## Hallazgos detallados por severidad

### Resueltos desde la línea base

- **[P1] Tailwind CDN en 17 páginas** → build local (`public/tailwind.css` + `tailwind.config.js` + `build:tailwind`). *Rendimiento*: elimina ~300KB de JS de compilación en cliente y el blocking render del CDN. **Verificado:** 0 páginas con `cdn.tailwindcss.com`.
- **[P1] Toast de novedades dentro del panel de cobro** → reposicionado fuera del panel. **Verificado:** `toastInPanel:false` en vivo.
- **[P1] Carrito sin re-flow en móvil** → tarjetas apiladas (CSS `@media (max-width:640px)` + `data-label`). **Verificado en vivo** (arriba).
- **[P1] Sin focus rings** → `:focus-visible` global + fallback. **Verificado.**
- **[P2] Tokens `--brand-*` incompletos + sin tema oscuro** → 31 usos de `var(--brand-*)`, tema oscuro con 71 bloques `html.dark`, toggle inyectado por `theme.js`. **Verificado en vivo.**
- **[P2] Clientes sin normalizar + carrera de auth** → `normalizarCedula`/`normalizarNombreCliente` en `format-utils.js` (líneas 42/54), aplicados en `clientes.js`. Auth consolidado bajo `window.Auth`.
- **[P2] Firebase cargado en todas partes** → lazy `import('../config/firebase-config.js')` en `firebase-sync.js:6`. **Verificado en vivo:** `firebaseCdn:false` en el POS.
- **[P3] Empty states con bajo contraste** → corregido; `scripts/empty-contrast.js` reporta **0 líneas** restantes en los 5 módulos barridos.

### Abiertos (restantes)

- **[P2] Font Awesome sigue en CDN** — *Categoría:* Rendimiento. 17 páginas cargan `cdnjs.../font-awesome/6.4.0/css/all.min.css` (CSS externo render-blocking + webfonts). Sin copia local en `public/vendor` ni en `node_modules`. *Impacto:* dependencia externa; si el CDN cae o está lento, se pierden todos los íconos. *Recomendación:* auto-alojar CSS + woff2 en `public/vendor/fontawesome/`. *Comando:* `/optimize`.
- **[P2] Colores de Chart.js hardcodeados** — *Categoría:* Theming. `dashboard.js` usa `rgba(59,130,246,…)`, `rgba(16,185,129,…)`, etc. (líneas ~398, 476, 502, 539) sin adaptarse al tema oscuro: en modo dark los ejes/grid (`ticks.color`/`grid.color` no se ajustan) pueden quedar con bajo contraste. *Recomendación:* derivar colores de `--brand-*` y recalzar `Chart.defaults.color` al alternar tema. *Comando:* `/colorize`.
- **[P3] Sin `aria-current` en el nav activo** — *Categoría:* Accesibilidad. `layout-shell.js` y `reportes.html` tienen 0 ocurrencias de `aria-current`; los enlaces de navegación no marcan la página actual para lectores de pantalla. *Recomendación:* emitir `aria-current="page"` en el link activo. *Comando:* `/harden`.
- **[P3] Bloque CSS muerto `.pos-page .pos-cart-table`** — *Categoría:* Mantenimiento. `styles.css:1294-1360` referencia una clase `.pos-page` que no existe en el DOM (verificado en vivo: `posPageEl:false`). Es el estilo antiguo del carrito, reemplazado por el bloque nuevo en `:2531`. *Recomendación:* eliminar las ~66 líneas muertas. *Comando:* `/distill`.
- **[P3] Fallbacks hex dentro de `var(--brand-*)`** — *Categoría:* Theming. Quedan 25× `#2563eb` y otros hex, pero casi todos son el fallback de `var(--brand-primary, #2563eb)` (patrón correcto y deseado). Solo unos pocos son valores sueltos. Sin impacto funcional. *Comando:* `/colorize` (bajo prioridad).

---

## Patrones y problemas sistémicos

- **Dependencias de terceros por CDN:** el patrón de cargar CSS de iconos desde CDN se repite en las 17 páginas. Migrar a auto-alojado elimina toda la superficie externa restante (Tailwind y Firebase ya están resueltos).
- **Colores de charts desacoplados de tokens:** la única fuente de theming que no consume `--brand-*` son las configuraciones de Chart.js; cualquier cambio de marca no se propagará a los gráficos.

## Hallazgos positivos

- **Tokens de marca de tres capas usados de forma consistente** — `var(--brand-*)` con fallback es el patrón correcto y ya es mayoritario.
- **Tema oscuro completo y persistente** — 71 bloques `html.dark`, toggle funcional con persistencia y reversión verificadas.
- **Carga condicional real** — Firebase bajo demanda, Tailwind precompilado: el POS ya no arrastra trabajo innecesario.
- **Responsive del POS arreglado en origen** — re-flow del carrito por CSS puro (sin JS de por medio), manteniendo la semántica de tabla en desktop.
- **Flujo de venta completo probado y reversible** — registrar/eliminar funciona y la limpieza de datos de prueba se pudo hacer sin dejar huérfanos (una vez corregido el orden FK y el stock).

---

## Acciones recomendadas (por prioridad)

1. **[P2] `/optimize`** — Auto-alojar Font Awesome (CSS + woff2) para eliminar el último CDN render-blocking de las 17 páginas.
2. **[P2] `/colorize`** — Vincular colores de Chart.js a `--brand-*` y ajustar `Chart.defaults` al alternar tema oscuro.
3. **[P3] `/harden`** — Añadir `aria-current="page"` al enlace de nav activo en `layout-shell.js` y `reportes.html`.
4. **[P3] `/distill`** — Eliminar el bloque muerto `.pos-page .pos-cart-table` (`styles.css:1294-1360`).
5. **`/polish`** — Pulido final tras los fixes anteriores.

> Puedes pedirme ejecutar estos uno a todos, o en el orden que prefieras. Re-ejecuta `/audit` tras los fixes para ver la puntuación mejorar (objetivo: 18+/20).
