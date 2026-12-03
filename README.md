# NEXA CTRL

Sistema POS para venta de repuestos.

Permite vender, hacer presupuestos, controlar inventario, manejar clientes, ver reportes y seguir trabajando con funciones offline.

## Qué incluye

- POS de ventas
- Inventario
- Clientes y proveedores
- Compras
- Cobranzas
- Devoluciones
- Reportes
- Ajustes del negocio
- Panel de empresas y licencias

## Tecnologías usadas

- Node.js
- Express
- SQLite
- JavaScript en frontend
- Firebase para sincronización y respaldo en ciertas funciones

## Cómo iniciar el proyecto

1. Instala dependencias:

```bash
npm install
```

2. Inicia el servidor:

```bash
npm start
```

3. Abre en el navegador:

```text
http://localhost:3000
```

## Variables básicas

Estas son las más importantes:

- `PORT`: puerto del servidor
- `DB_PATH`: ruta o nombre de la base de datos SQLite
- `JWT_SECRET`: secreto para firmar/verificar tokens JWT (obligatorio fuera de tests)
- `ENFORCE_HTTPS`: usar `true` solo si el despliegue ya está detrás de HTTPS real o proxy TLS
- `ADMIN_USERNAME`: usuario admin inicial
- `ADMIN_PASSWORD`: clave admin inicial
- `SUPERADMIN_USERNAME`: usuario superadmin inicial
- `SUPERADMIN_PASSWORD`: clave superadmin inicial

Ejemplo en PowerShell:

```powershell
setx PORT 3000
setx DB_PATH database.sqlite
```

Después de cambiar variables, reinicia la terminal.

## Firebase

El proyecto usa un archivo de configuración en frontend.

- `public/config/firebase-config.js`

Ese archivo no debe subirse al repositorio si contiene datos reales.

En despliegues donde ese archivo no exista, el servidor puede generarlo en runtime con estas variables:

- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_STORAGE_BUCKET`
- `FIREBASE_MESSAGING_SENDER_ID`
- `FIREBASE_APP_ID`

Si no se define el archivo privado ni esas variables, la app sigue cargando pero Firebase queda deshabilitado en esa instancia.

## Alertas de preguntas de Mercado Libre

La integración OAuth vincula una cuenta de vendedor por empresa. Las preguntas nuevas se guardan en una cola SQLite y se notifican por WhatsApp mediante WAHA. NexaCTRL no responde preguntas automáticamente. El aviso incluye el texto y enlace de la publicación cuando Mercado Libre los devuelve.

Configura estas variables en el `.env` del servidor; no las guardes en Git:

- `ML_CLIENT_ID`: ID de la aplicación de Mercado Libre.
- `ML_CLIENT_SECRET`: secreto de la aplicación.
- `ML_REDIRECT_URI`: URI exacta registrada en Developers, normalmente `https://nexactrl.com/api/mercadolibre/oauth/callback`.
- `ML_APPLICATION_ID`: ID de aplicación recibido en notificaciones; si se omite, se usa `ML_CLIENT_ID`.
- `ML_WEBHOOK_SECRET`: valor aleatorio privado que forma parte de la URL callback.
- `ML_TOKEN_ENCRYPTION_KEY`: 32 bytes aleatorios en hexadecimal para cifrar access y refresh tokens con AES-256-GCM.
- `ML_SITE`: sitio de la cuenta; por ejemplo, `MLV` para Venezuela.

Genera los dos secretos de servidor en la VM y guarda sus salidas directamente en `.env`; no las publiques ni las envíes por chat:

```bash
openssl rand -hex 32
openssl rand -hex 32
```

Usa una salida para `ML_WEBHOOK_SECRET` y la otra para `ML_TOKEN_ENCRYPTION_KEY`. El callback de notificaciones a registrar en la aplicación tiene este formato:

```text
https://nexactrl.com/api/mercadolibre/webhook/VALOR_DE_ML_WEBHOOK_SECRET
```

Con una sesión iniciada en NexaCTRL, un admin de empresa puede abrir `/api/mercadolibre/oauth/start` para vincular su vendedor. El callback debe coincidir exactamente con `ML_REDIRECT_URI`. Los tokens se guardan cifrados en SQLite; el refresh token se reemplaza en cada renovación, usando el `expires_in` informado por Mercado Libre.

El webhook guarda el evento antes de contestar `200`, deduplica reintentos y procesa la pregunta fuera de la petición HTTP. La alerta se envía al número configurado en Ajustes de WhatsApp de la empresa. El stock NexaCTRL aún no se incluye: falta relacionar cada `item_id` de Mercado Libre con un producto local.

## Pruebas

Para correr las pruebas:

```bash
npm test
```

## Estructura general

- `public/`: interfaz, páginas y scripts del frontend
- `server/`: servidor, rutas y lógica principal
- `server/tests/`: pruebas automáticas
- `uploads/`: archivos subidos

## Funciones principales del sistema

### POS

- Buscar productos
- Agregar al carrito
- Registrar ventas
- Guardar presupuestos
- Soporte con teclado y atajos

### Administración

- Configurar empresa
- Ajustar tasas
- Manejar políticas de descuento
- Configurar nota o comprobantes

### Licencias

- Control por empresa
- Estados como activa, morosa o suspendida
- Alertas de cobro y días de gracia

## Notas útiles

- El sistema puede trabajar con datos locales.
- Algunas funciones siguen operando aun si la conexión falla.
- Hay un panel superadmin para administrar empresas y licencias.

## Recomendación

Si vas a usar este proyecto en producción, revisa antes:

- credenciales iniciales
- configuración de Firebase
- ruta de la base de datos
- backups

Si expones la app directamente por IP y puerto, no actives `ENFORCE_HTTPS`. Úsalo solo cuando tengas un dominio o proxy con TLS real delante de Node.
