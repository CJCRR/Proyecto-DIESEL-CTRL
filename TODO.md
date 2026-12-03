# TODO: Mejoras de Seguridad y Arquitectura

## Fase 1: Dependencias y Logging ✅
- [x] Instalar dependencias nuevas: winston, winston-daily-rotate-file, csurf, express-validator, jsonwebtoken, express-sslify
- [x] Crear server/services/logger.js con Winston configurado
- [x] Integrar logger en server.js y rutas principales
- [x] Crear directorio server/logs/

## Fase 2: Seguridad Básica ✅
- [x] Configurar HTTPS enforcement en producción
- [x] Actualizar Helmet con headers completos (remover CSP false)
- [x] Crear server/middleware/security.js
- [x] Integrar middleware en server.js

## Fase 3: Autenticación Avanzada
- [x] Implementar JWT tokens opcionales
- [x] Refinar bloqueo de cuentas por intentos fallidos
- [descartado] Crear sistema de permisos granulares (leer/escribir/admin por módulo)
- [x] Integrar CSRF protection
- [x] Separar middleware de auth en server/middleware/auth.js

## Fase 4: Manejo de Errores Robusto
- [x] Crear server/middleware/errorHandler.js centralizado
- [x] Implementar respuestas estructuradas (dev vs prod)
- [x] Agregar graceful shutdown (SIGTERM/SIGINT)
- [x] Logging de todos los errores con contexto

## Fase 5: Arquitectura Modular ✅
- [x] Refactorizar backend: separar servicios y middleware (ventas, reportes, cobranzas, devoluciones, ajustes)
- [x] Dividir app.js en módulos: cart.js, search.js, sales.js, ui.js
- [x] Convertir a ES6 modules consistentes en frontend principal
- [x] Mejorar separación de responsabilidades entre rutas HTTP y servicios

## Fase 6: Testing y Validación ✅
- [x] Verificar flujos críticos end-to-end:
	-  POS ventas online (con factura, nota y cuentas por cobrar)
	- POS ventas offline + reconexión (sin duplicados ni stock erróneo)
	- Devoluciones sobre ventas recientes y antiguas (respeta política de días)
	- Cobranzas (creación de cuenta, registro de pagos, estados correcto)
	- Ajustes de stock (no permite stock negativo, registra en historial)
	- Reportes (ventas rango, KPIs, top productos/clientes, inventario)
- [x] Ajustes finales y optimizaciones menores (queries, UI, tiempos de carga)
- [x] Documentar cambios de arquitectura (servicios backend y módulos frontend)

## Fase 7: Inventario y Proveedores ✅
- [x] Soporte básico de lotes/batches en productos (campos de lote y observaciones por movimiento de inventario).
- [x] Trazabilidad simple de inventario por lote en ventas, devoluciones y ajustes.
- [x] Catálogo de proveedores y vinculación opcional con productos.
- [x] Caargar productos, provenientes de un proveedor (como orden de compra).
- [x] Pantalla sencilla de proveedores (alta/baja/edición, contacto básico).

## Fase 8: Finanzas y Facturación
- [x] Mejoras en cobranzas: filtros por estado y por días de mora, alertas para cuentas vencidas.
- [x] Cálculo opcional de impuestos (IVA) en ventas/notas según configuración.
- [x] Personalización avanzada de nota de entrega (campos fiscales adicionales y plantillas).
- [descartado] Preparar puntos de integración para pasarelas de pago (no es prioridad para este software de ventas e inventario).

## Fase 9: Reportes de Rentabilidad
- [x] Reporte de pérdidas y ganancias por categoría de producto.
- [x] Análisis de margen por categoría y por proveedor.
- [x] Resumen financiero por período (ingresos, costo estimado, margen bruto).
- [x] Exportación de estos reportes a CSV/Excel para contabilidad.

## Fase 10: Pruebas Automáticas y Regresión ✅
- [x] Definir stack de testing para backend (Jest + supertest).
- [x] Crear pruebas automatizadas para servicios críticos backend: ventas, devoluciones, cobranzas, reportes, ajustes, compras y proveedores.
- [x] Agregar script `npm test` y preparación para correr tests antes de publicar cambios.
- [x] Añadir pruebas HTTP para rutas protegidas clave: /ventas, /reportes, /cobranzas y /devoluciones.

## Fase 11: Manejo de Errores y Feedback al Usuario
- [x] Normalizar el formato de errores en el backend (JSON estructurado con `error`, `detail`, `code`).
- [x] Reemplazar `alert()` en el frontend por `showToast` u otra UI consistente para errores importantes (manteniendo `alert` solo como fallback de emergencia).
- [x] Revisar y reforzar logs en rutas sensibles (ventas, cobranzas, reportes) para facilitar diagnóstico.

## Fase 12: Documentación y Tipado
- [x] Añadir JSDoc a servicios clave (ventasService, reportesService, cobranzasService, ajustesService).
- [x] Documentar la forma de los objetos principales: `venta`, `detalle`, `configGeneral` y configuraciones de nota (via server/types.js y JSDoc en servicios).
- [x] Preparar base para posible migración parcial a TypeScript en backend/frontend (tipos compartidos en server/types.js y @ts-check en servicios críticos).

## Fase 13: Refactors y Utilidades Compartidas
- [x] Extraer helpers reutilizables para construcción de filtros por fecha y otros patrones repetidos en reportesService (helper appendFechaFilters).
- [x] Centralizar utilidades de formato de moneda e IVA en un módulo de frontend compartido (public/js/format-utils.js) y usarlas en módulos clave (reportes, dashboard, ventas).
- [x] Revisar y reducir duplicaciones entre plantillas de nota y componentes de reportes donde tenga sentido (plantillas de nota ahora usan totales con IVA del backend cuando están disponibles, alineando sus cálculos con los de reportes).

## Fase 14: Infraestructura y Despliegue
- [x] Centralizar configuración sensible en variables de entorno (puerto, ruta de base de datos, credenciales admin, flags de debug).
- [x] Crear un `docker-compose` opcional para levantar la app y la base de datos con volúmenes persistentes.
- [x] Añadir pequeños detalles de UX avanzada (atajos de teclado, indicadores de carga globales) una vez estabilizado todo lo anterior.

## Fase 15: Modelo Multiempresa (Backend)
- [x] Definir tabla de empresas (empresas) con campos básicos: id, nombre, codigo, estado, fecha_alta, fecha_corte, dias_gracia, nota_interna.
- [x] Asociar usuarios a empresas añadiendo empresa_id a la tabla usuarios y ajustando consultas para filtrar por empresa (por ahora todos apuntan a la empresa 1 por defecto).
- [x] Definir rol superadmin separado de los usuarios normales de empresa (sin empresa_id o con marca especial) y documentar que es global para el panel en la nube.
- [x] Documentar el modelo multiempresa y los nuevos campos en README.

## Fase 16: Login Multiempresa y Roles
- [x] Diseñar el flujo de login empresa + usuario + contraseña para la parte nube (incluyendo codigo_empresa) y soportarlo opcionalmente en /auth/login.
- [x] Actualizar el modelo de auth para incluir empresa_id y rol (superadmin, admin_empresa, vendedor, lectura) en el token/sesión (JWT y token clásico ahora llevan empresa_id/empresa_codigo).
- [x] Ajustar middlewares de autorización para que propaguen empresa_id y empresa_codigo en req.usuario, de forma que las rutas puedan validar empresa además de rol.

## Fase 17: Sincronización Local ↔ Nube
- [x] Diseñar el formato base de la cola de operaciones offline (tabla `sync_outbox` con eventos por empresa, `evento_uid`, payload y estado).
- [x] Crear tablas de soporte para idempotencia en el backend nube (`sync_inbox` con `evento_uid` único por evento).
- [x] Crear endpoints iniciales en el backend nube para recibir lotes de operaciones por empresa (`POST /sync/push`) y preparar el endpoint de descarga (`GET /sync/pull`).
- [descartado] Cliente de sync completo + pull nube (no necesario por ahora).

## Fase 18: Panel Master y Licencias
- [x] Crear panel web para superadmin con listado de empresas, filtros y búsqueda (public/pages/admin-empresas.html + /admin/empresas).
- [x] Gestionar estados de licencia por empresa (activa, morosa, suspendida) con fechas de corte y días de gracia (acciones en admin-empresas.js + PATCH /admin/empresas/:id).
- [x] Mostrar alertas de empresas morosas o suspendidas tanto en el panel master como en el login de la empresa (resaltado visual en panel y aviso en login cuando empresa_estado = 'morosa'; bloqueo total si 'suspendida').
- [x] Integrar el chequeo de licencia en el flujo de login y en operaciones críticas (el login bloquea empresas con estado 'suspendida').

## Fase 19: Experiencia Web para Dueño (Empresa)
- [descartado] Crear portal separado y login distinto para admin_empresa (se reutilizan las vistas actuales con el mismo flujo de login).
- [x] Asegurar que las vistas clave actuales sean totalmente usables en móvil (POS, dashboard, reportes principales).
- [x] Revisar estilos responsive (Tailwind) de tablas y tarjetas para que se adapten bien en pantallas pequeñas.

## Fase 20: Refuerzo Multiempresa y Tests
- [x] Añadir pruebas automatizadas específicas para rutas multiempresa críticas (ventas, reportes, compras, cobranzas, devoluciones, usuarios) verificando que siempre filtren por empresa_id.
- [x] Agregar pruebas para el panel master de empresas (empresas_admin) con restricciones de acceso solo para superadmin.
- [x] Incluir pruebas que verifiquen que un usuario de empresa nunca ve datos de otra empresa (ventas, cobranzas, devoluciones, usuarios, reportes clave).
- [ ] Documentar en README los casos de prueba multiempresa principales y cómo ejecutarlos.

## Fase 21: UX Panel Master y Formularios Críticos
- [x] Reemplazar diálogos nativos (prompt/confirm) en el panel master de empresas por modales con Tailwind para editar plan/monto, registrar pagos y editar ciclo de facturación.
- [x] Normalizar mensajes de error y éxito en la UI usando showToast, diferenciando claramente errores de negocio (validación) de errores de red/servidor.
- [x] Revisar textos y ayudas contextuales en formularios sensibles (usuarios, empresas, ajustes generales) para que sean más claros para usuarios no técnicos.

## Fase 22: Rendimiento e Índices
- [x] Revisar y documentar índices existentes en SQLite para tablas grandes (ventas, productos, usuarios, cuentas_cobrar).
- [x] Crear índices adicionales donde sea necesario, por ejemplo: ventas(empresa_id, fecha, usuario_id), productos(empresa_id, codigo), usuarios(empresa_id, username) para mejorar búsquedas y reportes.
- [ ] Revisar consultas pesadas en reportesService, cobranzasService y comprasService usando EXPLAIN y optimizar filtros/joins cuando sea necesario.
- [ ] Documentar recomendaciones de mantenimiento de la base SQLite (backups, rotación de archivos, tamaño esperado por empresa/año).
 - [ ] Testear rendimiento con histórico grande de ventas/inventario (a validar a largo plazo cuando existan más datos reales).

## Fase 23: Eventos y Métricas (Nube)
- [x] Definir y documentar un esquema ligero de eventos de negocio (ej: venta_registrada, usuario_creado, empresa_actualizada) con sus campos mínimos.
- [x] Documentar en README el endpoint /sync/push y el formato esperado de eventos por empresa (incluyendo ejemplos de payload).
- [x] Añadir emisión opcional de eventos usuario_creado y empresa_actualizada en las rutas correspondientes, reutilizando la infraestructura de sync existente.
- [idea] Evaluar y documentar una posible colección en Firestore para almacenar ciertos eventos o métricas agregadas por empresa (solo si aporta valor futuro).

## Fase 24: Seguridad Avanzada (Futuro)
// Primera iteración implementada: auditoría básica + campos de 2FA en backend.
- [x] Completar endpoints y flujo backend para 2FA opcional (por ejemplo TOTP) para cuentas superadmin y, si se requiere, para admin_empresa.
- [x] Agregar una tabla o mecanismo de logs de auditoría para registrar acciones críticas (cambios de plan, eliminación de empresa, creación y eliminación de usuarios, ajustes masivos de inventario).

## Fase 25: Branding por Empresa
- [x] Adaptar theme.js para leer los valores de branding (empresa_config por empresa) y aplicar un esquema de colores personalizado por empresa en el frontend (navbar, botones principales, acentos).
- [x] Permitir que el admin de empresa configure aspectos visuales simples (nombre comercial, logo y colores) desde Ajustes, respetando límites razonables para no romper la UI.

## Fase 26: Escalabilidad de Base de Datos (Idea)
- [idea] Evaluar, a medio/largo plazo, una posible migración de SQLite a un motor como PostgreSQL/MySQL si el volumen de datos o el número de empresas/usuarios concurrentes crece significativamente.
- [idea] Abstraer aún más el acceso a datos en los servicios (ventasService, reportesService, etc.) para facilitar un cambio de motor de base de datos en el futuro.
- [idea] Documentar una estrategia de migración (export/import) y compatibilidad con instalaciones existentes, en caso de decidir un cambio de motor.

## Fase 27: Despliegue en Nube y Actualizaciones (Idea)
- [idea] Documentar un flujo estándar de despliegue en VPS (Node.js + PM2 + Nginx + HTTPS) para Diesel-CTRL en modo multiempresa.
- [idea] Definir estrategia de entornos `staging` y `producción` (bases separadas) para probar cambios antes de publicarlos a todas las empresas.
- [idea] Especificar procedimiento de actualización sin pérdida de datos (backup previo del .sqlite, `git pull`, `npm install`, `pm2 restart`, verificación rápida).
- [idea] Evaluar automatizar backups remotos del archivo SQLite (S3 u otro servidor) y plan básico de recuperación ante fallos.

## Fase 28: Estrategia de Precios
- [x] Implementar en ajustes hasta 3 precios adicionales configurables por empresa, calculados en % en base al precio USD base (ejemplo: 50 + 45%).
- [x] Permitir que en el POS se pueda seleccionar fácilmente el precio base o cualquiera de los otros precios configurados por producto/nivel.

## Fase 29: Comisiones por Vendedor
- [x] Definir en ajustes un porcentaje de comisión por venta (global o por rol/usuario) para cada empresa.
- [x] Hacer que el campo vendedor en ventas sea un selector de usuarios de la empresa y calcular automáticamente la comisión de cada venta.
- [x] Añadir reportes para ver el total de comisiones generadas por vendedor en un rango de fechas.

## Fase 30: Flujo de Compras e Inventario ✅
- [x] Implementar un botón de "crear producto" en la página de compras para no tener que ir al inventario al registrar una compra, usando un formulario flotante/modal.
- [x] Ajustar la página de inventario para que el orden por defecto de los productos sea alfabético y agregar más filtros (por categoría, proveedor, stock, etc.) para facilitar la búsqueda.

## Fase 31: Múltiples Depósitos de Inventario
- [x] Implementar soporte básico de depósitos por empresa en base de datos (tabla depositos y campo deposito_id en productos, con depósito principal por defecto).
- [x] Añadir servicio y API REST para listar/crear/editar depósitos por empresa.
- [x] Permitir seleccionar/editar el depósito asociado al producto al crearlo o modificarlo en Inventario y en el flujo de Compras.
- [x] Conectar filtros/vistas por depósito en Inventario para poder listar productos por depósito.
- [x] Añadir movimientos entre depósitos y ajustar reportes para ver existencias por depósito y métricas avanzadas.

## Fase 32: Consistencia de Inventario
- [x] Crear endpoint/admin tool para recalcular `productos.stock` como suma de `stock_por_deposito` para todos los productos por empresa.
- [x] Generar un pequeño reporte de anomalías: productos con stock negativo, productos con filas inconsistentes o sin registros en `stock_por_deposito`.
- [x] Añadir botón protegido (solo admin/superadmin) en Ajustes o Inventario para lanzar el recálculo manualmente, con confirmación clara.

## Fase 33: Panel de Salud y Alertas
- [x] Diseñar un panel/resumen para dueños (empresa) con: estado de licencia, ventas del día, errores recientes y alertas de inventario.
- [x] Mostrar alertas de datos incompletos: productos sin costo, sin categoría, sin depósito asociado o sin stock definido.
- [x] Integrar este panel como sección rápida en dashboard o en Ajustes, aprovechando logs y métricas ya existentes.

## Fase 34: Modos de Importación CSV de Inventario
- [x] Definir claramente dos modos de importación de stock: "Reconteo total" (reemplaza stock del depósito principal) e "Ingreso adicional" (suma unidades al depósito indicado).
- [x] Exponer el modo seleccionado en el modal de importación de Inventario y guardarlo por usuario (localStorage) para próximas sesiones.
- [x] Ajustar la lógica de importación en backend para respetar el modo elegido, manteniendo compatibilidad con el comportamiento actual.

## Fase 35: UX Avanzada de Inventario
- [x] Añadir indicadores visuales para stock bajo, sin stock y sobrestock (colores o badges en la lista de productos).
- [x] Incluir accesos rápidos en cada producto para ver historial de ajustes y movimientos entre depósitos.
- [x] Optimizar la búsqueda/filtros (por proveedor, marca, rango de stock) manteniendo buen rendimiento en listas grandes.

## Fase 36: Pruebas Específicas de Inventario Multi‑depósito
- [x] Crear pruebas automatizadas para los casos clave de multi‑depósito: creación de productos, movimientos entre depósitos y borrado seguro.
- [x] Añadir tests para la importación CSV con productos en uno y varios depósitos (modos reconteo vs ingreso adicional y legacy) verificando `stock_por_deposito` y `productos.stock`.
- [x] Incluir pruebas que aseguren que los endpoints de inventario siempre respetan `empresa_id` y roles (admin, admin_empresa, vendedor) al menos en /depositos/mover, /depositos/movimientos y /admin/productos/import.

## Fase 37: Auto‑registro de Empresas y Prueba Gratis ✅
- [x] Añadir en la pantalla de login un botón/enlace "Crear empresa" que abra un flujo guiado de registro.
- [x] Diseñar formulario único que capture datos básicos de la empresa (nombre comercial, RIF/CI, teléfono, correo, ubicación) y del usuario administrador (username, contraseña, nombre completo, correo).
- [x] Implementar endpoint público (rate‑limited) para crear empresa + usuario admin en una sola transacción, inicializando `empresa.estado` y campos de licencia.
- [x] Configurar automáticamente un período de prueba de 5 días: calcular `fecha_alta`, `fecha_corte` inicial y `dias_gracia` de forma que las operaciones sean libres de cobro durante ese lapso.
- [x] Ajustar el flujo de login/licencias para que empresas en período de prueba vean un aviso claro (días restantes) sin bloquear funcionalidades.
- [x] Mostrar en el panel master de empresas un indicador de empresas en trial y una forma sencilla de convertirlas a plan de pago (actualizar plan/monto/estado).
- [ ] Documentar el flujo completo de alta de empresa (desde login) y las reglas de la prueba gratis en README y/o en una sección de ayuda.
- [x] Todo esto sin alterar las empresas ya creadas.

## Fase 38: Reportes y Exportaciones Avanzadas
- [ ] Extender filtros de reportes para soportar rangos rápidos por período: mes actual, mes anterior, año actual, año anterior y período personalizado.
- [ ] Permitir navegar fácilmente al período anterior/siguiente desde un reporte (por ejemplo, botones "◀ Período anterior" / "▶ Período siguiente").
- [ ] Mejorar la exportación a CSV/Excel para que respete siempre el rango seleccionado y añada metadatos básicos (empresa, rango de fechas, moneda, fecha de generación).
- [ ] Incluir opciones de exportar datos detallados y/o agregados por día, mes o año según el tipo de reporte (ventas, cobranzas, compras, rentabilidad, comisiones).
- [ ] Estandarizar nombres de archivos de exporte (ej: `rpt-ventas-EMPRESA-YYYYMM-YYYYMMDD_HHMM.csv`) para facilitar archivado y búsqueda.
- [ ] Revisar rendimiento de consultas de reportes al usar filtros por mes/año en bases con muchos registros, ajustando índices o paginación si es necesario.
- [ ] Añadir tests básicos para asegurar que los filtros por período y las exportaciones generan conteos y totales coherentes con los datos mostrados en pantalla.

## Fase 39: Rendimiento de Reportes Backend ✅
- [x] Optimizar consultas de reportes/cobranzas moviendo filtros pesados (cliente, rangos de vencimiento) a SQL para reducir carga en Node.
- [x] Crear índices adicionales en tablas de reportes (devoluciones, cuentas_cobrar, pagos_cc) priorizando filtros por empresa_id, estado y fecha.

## Fase 40: Multiempresa DRY y Seguridad de Datos ✅
- [x] Extraer helpers reutilizables para inyectar empresa_id en consultas (appendEmpresaIdFilter / appendEmpresaFilter) reduciendo riesgo de fugas entre empresas.
- [x] Añadir tests específicos que verifican que usuarios de una empresa no pueden ver/modificar datos de otra en servicios clave (proveedores, ventas/cobranzas).

## Fase 41: Validaciones Backend Unificadas ✅
- [X] Unificar validaciones de entrada (tipos, longitudes, rangos) usando un esquema central por entidad (venta, producto, cliente) para evitar duplicación entre rutas y servicios.
- [X] Normalizar mensajes de error de validación (códigos y textos) para que el frontend pueda mostrarlos de forma consistente.

## Fase 42: Componentes Reutilizables en Frontend
- [ ] Extraer componentes reutilizables para tablas con filtros y paginación (inventario, clientes, cobranzas) reduciendo duplicación de código DOM.
- [ ] Unificar modales de confirmación y selectores de período (mes/año) en utilidades compartidas.

## Fase 43: Estado y Sincronización Offline
- [ ] Centralizar el manejo de estado local (ventas pendientes, cache de inventario) en un pequeño store JS en lugar de lógica dispersa por módulo.
- [ ] Revisar y documentar el flujo de sincronización local ↔ nube aprovechando db-local.js y firebase-sync.js.

## Fase 44: Manejo de Errores de Negocio vs Técnicos
- [ ] Definir una jerarquía simple de errores (BusinessError, AuthError, ValidationError, etc.) en backend.
- [ ] Actualizar el middleware errorHandler para mapear estos errores a códigos HTTP y respuestas JSON estructuradas.

## Fase 45: Hardening de Seguridad e Infra
- [ ] Asegurar que en producción no existan valores por defecto inseguros para secretos (JWT, claves de correo, rutas de base de datos) y que la app falle claramente si faltan.
- [ ] Revisar límites de tamaño de payload por ruta y ajustar donde no se requieran cuerpos grandes para mitigar posibles ataques de DoS.

## Notas de Progreso

- [idea] Espacio para anotar ideas rápidas antes de asignarlas a una fase.

## Guía paso a paso: despliegue y actualizaciones

1. **Preparar backup de la base de datos (si es producción)**  
	- Ubicar el archivo SQLite configurado (por ejemplo `database.sqlite`).  
	- **Nunca borrar este archivo en un entorno con datos reales**, solo hacer copia.  
	- Los backups se guardarán en la carpeta `backups` dentro del proyecto en la VM.  
	- Comandos recomendados en la VM (Linux):  
		- `cd ~/Proyecto-DIESEL-CTRL`  
		- `mkdir -p backups`  
		- `cp database.sqlite backups/database-$(date +%Y%m%d_%H%M).sqlite`

2. **Conectarse por SSH al servidor**  
	- Desde tu PC: `ssh usuario@IP_DEL_SERVIDOR`.  
	- Verificar que estás en el home correcto con `pwd`.

3. **Ir a la carpeta del proyecto**  
	- Ejecutar: `cd ~/Proyecto-DIESEL-CTRL` (o la ruta donde esté clonado el repo).  
	- Confirmar que estás en la rama correcta: `git status`.

4. **Actualizar el código desde GitHub**  
	- Traer cambios: `git pull origin main`.  
	- Si hay nuevos paquetes, luego se correrá `npm install`.

### Nota importante: conflicto de `git pull` con `database.sqlite` en la VM

Si al hacer `git pull origin main` en la VM aparece un error tipo:

- `Your local changes to the following files would be overwritten by merge: database.sqlite`

usa siempre este flujo para actualizar el código **sin tocar la base de datos real**:

1. Estar en la carpeta del proyecto en la VM:  
	- `cd ~/Proyecto-DIESEL-CTRL`
2. Hacer un backup extra rápido de la base (por seguridad):  
	- `mkdir -p backups`  
	- `cp database.sqlite backups/database-$(date +%Y%m%d_%H%M).sqlite`
3. Mover temporalmente la base de datos fuera del repo antes del pull:  
	- `mv database.sqlite ~/database.sqlite.staging`
4. Si el error también menciona un archivo de log (por ejemplo `server/logs/app-2026-02-23.log`), borrarlo o moverlo:  
	- `rm -f server/logs/app-AAAA-MM-DD.log`  
	  (reemplazar `AAAA-MM-DD` por la fecha que diga el error de git).
5. Ejecutar ahora el pull de código sin la base dentro del repo:  
	- `git pull origin main`
6. Volver a colocar tu base de datos real dentro del proyecto:  
	- `mv ~/database.sqlite.staging database.sqlite`
7. Continuar con los pasos normales (`npm install` si hace falta y `pm2 restart diesel-ctrl`).

Notas:
- **Nunca hacer `git add` ni `git commit` de `database.sqlite` en la VM.** Esa base es solo de producción.
- Si vuelve a salir el conflicto en el futuro, repetir exactamente este mismo flujo.

### Script de mantenimiento: sincronizar campo vendedor en ventas

- Para alinear el texto del vendedor (`ventas.vendedor`) con el usuario real (`ventas.usuario_id`) en la base de datos del servidor (corrigiendo casos como "adminalpha"):
	- Conectarse por SSH y entrar al proyecto: `cd ~/Proyecto-DIESEL-CTRL`
	- (Opcional) parar la app en PM2: `pm2 stop diesel-ctrl`
	- Ejecutar una vez el script:
		- `node server/fix-ventas-vendedor.js`
	- Volver a levantar la app:
		- `pm2 start diesel-ctrl`

5. **Instalar dependencias (solo si cambió package.json)**  
	- Ejecutar: `npm install`.  
	- Esperar a que termine sin errores.

6. **Reiniciar la app con PM2**  
	- Ver procesos actuales: `pm2 list`.  
	- Reiniciar la app: `pm2 restart diesel-ctrl`.  
	- Opcional: si es un despliegue grande, primero `pm2 stop diesel-ctrl` y luego `pm2 start server/server.js --name diesel-ctrl`.

7. **Verificar logs y estado**  
	- Revisar logs recientes: `pm2 logs diesel-ctrl --lines 100`.  
	- Confirmar que el proceso aparece como `online` en `pm2 list`.

8. **Probar la aplicación**  
	- Abrir en el navegador la URL del servidor (staging o producción).  
	- Probar rápidamente: login, una venta de prueba, un reporte y una operación de inventario.

9. **(Opcional) Documentar el despliegue**  
	- Anotar fecha, cambios principales y si hubo migraciones de base de datos.  
	- Guardar estas notas junto con el backup de la base de datos si es un cambio grande.

### Restaurar un backup de `database.sqlite`

Si algo sale mal en una actualización y quieres volver a un backup anterior:

1. Conectarse por SSH a la VM y entrar al proyecto:  
	- `cd ~/Proyecto-DIESEL-CTRL`
2. Ver la lista de backups disponibles:  
	- `ls backups`  
	  (elegir el archivo `database-YYYYMMDD_HHMM.sqlite` que quieras restaurar).
3. Detener temporalmente la app:  
	- `pm2 stop diesel-ctrl`
4. Restaurar el archivo de base de datos desde el backup elegido:  
	- `cp backups/NOMBRE_DEL_BACKUP.sqlite database.sqlite`
5. Volver a iniciar la app:  
	- `pm2 start server/server.js --name diesel-ctrl`  
	  (o `pm2 restart diesel-ctrl` si el proceso ya existe)
6. Probar rápidamente la aplicación (login, ventas, reportes) para confirmar que los datos volvieron al estado del backup.

### Nota de troubleshooting: error `better-sqlite3` en la VM

Si al iniciar con PM2 ves en los logs un error parecido a:

- `Error: .../node_modules/better-sqlite3/build/Release/better_sqlite3.node: invalid ELF header`

Entonces hay módulos nativos compilados para Windows que se copiaron a Linux. Para corregirlo en la VM:

1. `cd ~/Proyecto-DIESEL-CTRL`
2. `rm -rf node_modules`
3. `npm install`
4. `pm2 restart diesel-ctrl`

Con esto `better-sqlite3` se recompila para Linux y el servidor vuelve a arrancar normal.

cd ~/Proyecto-DIESEL-CTRL

# 1. Backup
cp database.sqlite backups/database-$(date +%Y%m%d_%H%M).sqlite

# 2. Mover base fuera
mv database.sqlite ~/database.sqlite.backup

# 3. Descartar cambios locales
git checkout -- node_modules/

# 4. Pull
git pull origin main

# 5. Eliminar node_modules viejo
rm -rf node_modules

# 6. Instalar limpio
npm install

# 7. Restaurar base
mv ~/database.sqlite.backup database.sqlite

# 8. Reiniciar
pm2 restart diesel-ctrl

## Fase 46: Asistente Gemini para WhatsApp y WAHA

- [x] Instalar `@google/generative-ai` y mantener el backend en CommonJS.
- [x] Crear `server/services/aiService.js` con function calling controlado para consultar inventario real.
- [x] Filtrar la consulta por empresa, productos activos y stock agregado por depósitos; limitar a cinco resultados.
- [x] Calcular el precio en bolívares usando la tasa BCV de la empresa y no exponer SQL a Gemini.
- [x] Usar Gemini como agente único: si falta la clave, falla el servicio o no hay texto, no enviar una respuesta de respaldo.
- [x] Enviar alerta al administrador cuando hubo una consulta de productos, evitando autoalertas al mismo número.
- [x] Añadir pruebas mockeadas para API key ausente y function calling, sin depender de una API real.
- [x] Pasar la configuración IA al servicio de aplicación en `docker-compose.waha.yml` sin guardar la API key en el repositorio.

### Configuración local

1. Copiar `.env.example` a `.env` y completar `GEMINI_API_KEY` y `ADMIN_WHATSAPP_NUMBER`.
2. Confirmar `WHATSAPP_EMPRESA_ID` y `WHATSAPP_NIVEL_PRECIO` según la empresa atendida.
3. Ejecutar `npm install` y validar con `npm test`.

### Puesta en marcha con WAHA

1. Desde la raíz del proyecto, ejecutar `docker compose -f docker-compose.yml -f docker-compose.waha.yml up -d` para iniciar la aplicación y WAHA en la misma red del proyecto.
2. Abrir `http://localhost:3001/dashboard` o el puerto publicado de la VM.
3. Iniciar sesión con las credenciales definidas en Compose y escanear el QR desde WhatsApp > Dispositivos vinculados.
4. Verificar que la sesión esté conectada y que WAHA entregue eventos a `/whatsapp/waha`.
5. Enviar desde otro número una consulta como `precio filtro para Iveco Daily` y comprobar la respuesta y la alerta administrativa.

### Despliegue en VM con PM2

1. Hacer backup de `database.sqlite` siguiendo la guía anterior.
2. Actualizar código, ejecutar `npm install` y definir las variables en el `.env` de la VM.
3. Levantar o actualizar WAHA con `docker compose -f docker-compose.waha.yml up -d`.
4. Reiniciar la aplicación con `pm2 restart diesel-ctrl` y revisar `pm2 logs diesel-ctrl --lines 100`.
5. Probar una consulta real y confirmar que el proceso permanezca `online`.

### Rollback y contingencias

- Si Gemini falla o se retira `GEMINI_API_KEY`, el asistente no responde; no existe fallback al bot anterior.
- Si el cambio de código causa problemas, detener PM2, restaurar el backup de SQLite solo si hubo una migración de datos, volver a la versión anterior e iniciar `pm2 start diesel-ctrl`.
- Para una incidencia exclusiva de IA, quitar `GEMINI_API_KEY` del `.env`, reiniciar PM2 y revisar los logs; no es necesario tocar la base de datos.
- No publicar la API key en Git, Compose ni logs. En producción se debe rotar la clave si fue expuesta.

## Fase 47: Alertas de preguntas de Mercado Libre

- [x] Crear OAuth Authorization Code con `state` de un solo uso y vinculación por empresa.
- [x] Guardar access/refresh tokens cifrados con AES-256-GCM y serializar su renovación.
- [x] Recibir notificaciones `questions` mediante una ruta callback secreta y validar app y seller.
- [x] Guardar eventos en cola SQLite, deduplicar reintentos y responder HTTP 200 tras persistirlos.
- [x] Procesar preguntas pendientes y enviar por WAHA alertas de preguntas aún no respondidas.
- [ ] Configurar credenciales, URL OAuth y URL callback cuando el portal Developers permita crear la app.
- [ ] Añadir controles visibles en Ajustes para vincular Mercado Libre y consultar su estado.
- [ ] Vincular publicaciones (`item_id`) con productos NexaCTRL para incluir stock real en las alertas.