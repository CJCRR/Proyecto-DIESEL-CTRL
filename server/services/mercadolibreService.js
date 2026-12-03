const crypto = require('crypto');
const db = require('../db');
const logger = require('./logger');
const { sendMessage } = require('./whatsappService');

const MAX_ATTEMPTS = 8;
const TOKEN_REFRESH_MARGIN_MS = 2 * 60 * 1000;
const refreshesInProgress = new Map();
let queueWorkerRunning = false;

function getEncryptionKey() {
    const raw = String(process.env.ML_TOKEN_ENCRYPTION_KEY || '').trim();
    if (!/^[a-f0-9]{64}$/i.test(raw)) {
        throw new Error('ML_TOKEN_ENCRYPTION_KEY debe ser una clave hexadecimal de 32 bytes');
    }
    return Buffer.from(raw, 'hex');
}

function encryptToken(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':');
}

function decryptToken(value) {
    const [ivHex, tagHex, encryptedHex] = String(value || '').split(':');
    if (!ivHex || !tagHex || !encryptedHex) throw new Error('Token Mercado Libre cifrado inválido');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([
        decipher.update(Buffer.from(encryptedHex, 'hex')),
        decipher.final(),
    ]).toString('utf8');
}

function getOAuthConfig() {
    const clientId = String(process.env.ML_CLIENT_ID || '').trim();
    const clientSecret = String(process.env.ML_CLIENT_SECRET || '').trim();
    const redirectUri = String(process.env.ML_REDIRECT_URI || '').trim();
    if (!clientId || !clientSecret || !redirectUri) {
        throw new Error('Falta configurar ML_CLIENT_ID, ML_CLIENT_SECRET o ML_REDIRECT_URI');
    }
    return { clientId, clientSecret, redirectUri };
}

async function postOAuthToken(fields) {
    const { clientId, clientSecret } = getOAuthConfig();
    const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        ...fields,
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
        const response = await fetch('https://api.mercadolibre.com/oauth/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: controller.signal,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(`OAuth Mercado Libre respondió HTTP ${response.status}`);
            error.statusCode = response.status;
            throw error;
        }
        return data;
    } finally {
        clearTimeout(timeout);
    }
}

function storeAccountTokens(empresaId, tokenData) {
    const sellerId = String(tokenData.user_id || '').trim();
    const accessToken = String(tokenData.access_token || '').trim();
    const refreshToken = String(tokenData.refresh_token || '').trim();
    const expiresIn = Number(tokenData.expires_in);
    if (!sellerId || !accessToken || !refreshToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw new Error('Mercado Libre devolvió datos OAuth incompletos');
    }

    const expiresAt = new Date(Date.now() + (expiresIn * 1000)).toISOString();
    db.prepare(`
        INSERT INTO mercadolibre_accounts (
            empresa_id, seller_id, access_token_enc, refresh_token_enc, token_expires_at, actualizado_en
        ) VALUES (?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(empresa_id) DO UPDATE SET
            seller_id = excluded.seller_id,
            access_token_enc = excluded.access_token_enc,
            refresh_token_enc = excluded.refresh_token_enc,
            token_expires_at = excluded.token_expires_at,
            actualizado_en = datetime('now')
    `).run(empresaId, sellerId, encryptToken(accessToken), encryptToken(refreshToken), expiresAt);
    return { sellerId, expiresAt };
}

async function refreshAccessToken(empresaId) {
    if (refreshesInProgress.has(empresaId)) return refreshesInProgress.get(empresaId);

    const refreshPromise = (async () => {
        const account = db.prepare(`
            SELECT refresh_token_enc FROM mercadolibre_accounts WHERE empresa_id = ?
        `).get(empresaId);
        if (!account) throw new Error('La empresa no tiene Mercado Libre vinculado');

        const tokenData = await postOAuthToken({
            grant_type: 'refresh_token',
            refresh_token: decryptToken(account.refresh_token_enc),
        });
        return storeAccountTokens(empresaId, tokenData);
    })();

    refreshesInProgress.set(empresaId, refreshPromise);
    try {
        return await refreshPromise;
    } finally {
        refreshesInProgress.delete(empresaId);
    }
}

async function getAccessToken(empresaId) {
    const account = db.prepare(`
        SELECT access_token_enc, token_expires_at FROM mercadolibre_accounts WHERE empresa_id = ?
    `).get(empresaId);
    if (!account) throw new Error('La empresa no tiene Mercado Libre vinculado');

    const expiresAt = Date.parse(account.token_expires_at);
    if (Number.isFinite(expiresAt) && expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
        return decryptToken(account.access_token_enc);
    }

    await refreshAccessToken(empresaId);
    const refreshed = db.prepare(`
        SELECT access_token_enc FROM mercadolibre_accounts WHERE empresa_id = ?
    `).get(empresaId);
    if (!refreshed) throw new Error('No se pudo guardar el token renovado de Mercado Libre');
    return decryptToken(refreshed.access_token_enc);
}

async function getMercadoLibreResource(resource, accessToken) {
    if (!/^\/(questions|items)\/[A-Za-z0-9_-]+$/.test(resource)) {
        throw new Error('Recurso Mercado Libre no permitido');
    }
    const url = new URL(resource, 'https://api.mercadolibre.com');
    if (resource.startsWith('/questions/')) url.searchParams.set('api_version', '4');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
        const response = await fetch(url, {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: controller.signal,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(`API Mercado Libre respondió HTTP ${response.status}`);
            error.statusCode = response.status;
            throw error;
        }
        return data;
    } finally {
        clearTimeout(timeout);
    }
}

function markEventCompleted(eventId, status = 'procesado') {
    db.prepare(`
        UPDATE mercadolibre_webhook_events
        SET estado = ?, procesado_en = datetime('now'), actualizado_en = datetime('now'), ultimo_error = NULL
        WHERE id = ?
    `).run(status, eventId);
}

function markEventFailed(event, error) {
    const attempts = Number(event.intentos || 0);
    const status = attempts >= MAX_ATTEMPTS ? 'fallido' : 'pendiente';
    const delaySeconds = Math.min(3600, 15 * (2 ** Math.min(attempts - 1, 8)));
    db.prepare(`
        UPDATE mercadolibre_webhook_events
        SET estado = ?, intentos = ?, proximo_intento_en = datetime('now', ?),
            ultimo_error = ?, actualizado_en = datetime('now')
        WHERE id = ?
    `).run(status, attempts, `+${delaySeconds} seconds`, String(error.message || error).slice(0, 500), event.id);
}

async function processEvent(event) {
    const empresa = db.prepare(`
        SELECT e.id, e.nombre, e.whatsapp_numero_admin, e.whatsapp_session, a.seller_id
        FROM empresas e
        JOIN mercadolibre_accounts a ON a.empresa_id = e.id
        WHERE e.id = ? AND a.seller_id = ? AND COALESCE(e.estado, 'activa') = 'activa'
    `).get(event.empresa_id, event.seller_id);
    if (!empresa) throw new Error('No se encontró la cuenta de Mercado Libre enlazada a la empresa');

    const questionId = event.resource.match(/^\/questions\/(\d+)$/)?.[1];
    if (!questionId) throw new Error('Resource de pregunta inválido');

    const accessToken = await getAccessToken(empresa.id);
    const question = await getMercadoLibreResource(`/questions/${questionId}`, accessToken);
    if (String(question.seller_id) !== String(empresa.seller_id)) {
        throw new Error('La pregunta pertenece a otro vendedor de Mercado Libre');
    }
    if (question.status !== 'UNANSWERED' || question.answer) {
        markEventCompleted(event.id, 'ignorado');
        return;
    }

    let item = null;
    if (question.item_id) {
        try {
            item = await getMercadoLibreResource(`/items/${question.item_id}`, accessToken);
        } catch (error) {
            logger.warn('mercadolibre: no se pudo consultar la publicación', {
                empresaId: empresa.id,
                itemId: question.item_id,
                message: error.message,
            });
        }
    }

    const adminPhone = String(empresa.whatsapp_numero_admin || '').trim();
    if (!adminPhone) throw new Error('Falta configurar el número de alertas WhatsApp de la empresa');

    const message = [
        'Nueva pregunta en Mercado Libre',
        `Empresa: ${empresa.nombre}`,
        `Pregunta: ${String(question.text || '(sin texto)').slice(0, 1000)}`,
        `Artículo: ${item && item.title ? item.title : question.item_id || 'N/D'}`,
        item && item.permalink ? `Enlace: ${item.permalink}` : null,
        'NexaCTRL no responderá automáticamente. Verifica el inventario antes de contestar.',
    ].filter(Boolean).join('\n');

    await sendMessage(adminPhone, message, empresa);
    markEventCompleted(event.id);
}

async function processNextEvent() {
    if (queueWorkerRunning) return;
    queueWorkerRunning = true;
    try {
        const event = db.prepare(`
            SELECT * FROM mercadolibre_webhook_events
            WHERE (estado = 'pendiente' AND datetime(proximo_intento_en) <= datetime('now'))
               OR (estado = 'procesando' AND datetime(actualizado_en) < datetime('now', '-5 minutes'))
            ORDER BY id ASC
            LIMIT 1
        `).get();
        if (!event) return;

        db.prepare(`
            UPDATE mercadolibre_webhook_events
            SET estado = 'procesando', intentos = intentos + 1, actualizado_en = datetime('now')
            WHERE id = ?
        `).run(event.id);

        try {
            await processEvent({ ...event, intentos: Number(event.intentos || 0) + 1 });
        } catch (error) {
            logger.error('mercadolibre: error procesando notificación', {
                eventId: event.id,
                empresaId: event.empresa_id,
                message: error.message,
            });
            markEventFailed({ ...event, intentos: Number(event.intentos || 0) + 1 }, error);
        }
    } finally {
        queueWorkerRunning = false;
    }
}

function startQueueWorker() {
    if (process.env.NODE_ENV === 'test' || global.__mercadolibreWorkerStarted) return;
    global.__mercadolibreWorkerStarted = true;
    const timer = setInterval(() => {
        processNextEvent().catch((error) => {
            logger.error('mercadolibre: error en worker', { message: error.message });
        });
    }, 1000);
    timer.unref();
}

module.exports = {
    encryptToken,
    decryptToken,
    getOAuthConfig,
    postOAuthToken,
    storeAccountTokens,
    refreshAccessToken,
    getAccessToken,
    processNextEvent,
    startQueueWorker,
};