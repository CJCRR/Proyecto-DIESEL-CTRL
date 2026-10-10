/**
 * Rutas del webhook de Meta WhatsApp Cloud API.
 *
 * GET  /whatsapp/webhook  - verificacion del webhook
 * POST /whatsapp/webhook  - recepcion de mensajes entrantes
 */

const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { handleMessage } = require('../services/whatsappService');
const logger = require('../services/logger');
const { requireAuth } = require('./auth');
const {
    pauseChat,
    resumeChat,
    isPaused,
    consumeBotOutgoingMessage,
} = require('../services/whatsappChatPauseService');

const router = express.Router();
const SERVER_BOOT_TIME = Math.floor(Date.now() / 1000);
const recentWahaMessageIds = new Map();
const WAHA_DEDUP_TTL_MS = 2 * 60 * 1000;

function pruneRecentWahaMessages(now = Date.now()) {
    for (const [key, expiresAt] of recentWahaMessageIds.entries()) {
        if (expiresAt <= now) {
            recentWahaMessageIds.delete(key);
        }
    }
}

function getWahaDedupKey(body, message) {
    const session = String(body.session || 'default').trim() || 'default';
    const messageId = String(message.id || '').trim();
    if (messageId) {
        return `${session}:${messageId}`;
    }

    const from = String(message.from || '').trim();
    const text = String(message.body || '').trim();
    const timestamp = String(message.timestamp || '').trim();
    if (!from || !text) {
        return '';
    }

    return `${session}:${from}:${timestamp}:${text}`;
}

function shouldProcessWahaMessage(body, message) {
    pruneRecentWahaMessages();
    const key = getWahaDedupKey(body, message);
    if (!key) {
        return true;
    }

    if (recentWahaMessageIds.has(key)) {
        return false;
    }

    recentWahaMessageIds.set(key, Date.now() + WAHA_DEDUP_TTL_MS);
    return true;
}

function isStaleWahaMessage(message, now = Math.floor(Date.now() / 1000)) {
    const rawTimestamp = Number(message.timestamp);
    if (!Number.isFinite(rawTimestamp) || rawTimestamp <= 0) {
        return false;
    }

    const timestamp = rawTimestamp > 1e12
        ? Math.floor(rawTimestamp / 1000)
        : Math.floor(rawTimestamp);
    return timestamp < SERVER_BOOT_TIME || now - timestamp > 60;
}

function isExcludedWahaNumber(from) {
    const excludedNumbers = String(process.env.EXCLUDED_NUMBERS || '')
        .split(',')
        .map((number) => number.trim().replace(/\D/g, ''))
        .filter(Boolean);
    if (!excludedNumbers.length) {
        return false;
    }

    const cleanFrom = String(from || '').replace(/\D/g, '');
    const fromSuffix = cleanFrom.slice(-10);
    return excludedNumbers.some((number) => {
        const excludedSuffix = number.slice(-10);
        return cleanFrom === number
            || cleanFrom.includes(number)
            || (fromSuffix.length === 10 && excludedSuffix === fromSuffix);
    });
}

function normalizeWhatsappNumber(value) {
    return String(value || '').replace(/\D/g, '');
}

function getWahaBaseUrl() {
    return String(process.env.WAHA_BASE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
}

function getWahaHeaders() {
    const apiKey = String(process.env.WAHA_API_KEY || '').trim();
    return apiKey ? { 'X-Api-Key': apiKey } : {};
}

function getManagedWhatsappSession(req) {
    const empresaId = Number(req.usuario && req.usuario.empresa_id);
    if (!Number.isInteger(empresaId) || empresaId <= 0) {
        const error = new Error('La sesión no tiene una empresa válida');
        error.statusCode = 400;
        throw error;
    }

    const empresa = db.prepare(`
        SELECT id, whatsapp_session, whatsapp_numero_bot
        FROM empresas
        WHERE id = ? AND COALESCE(estado, 'activa') = 'activa'
    `).get(empresaId);
    if (!empresa) {
        const error = new Error('Empresa no encontrada');
        error.statusCode = 404;
        throw error;
    }

    let session = String(empresa.whatsapp_session || '').trim();
    if (!session || session === 'default') {
        session = `empresa_${empresaId}`;
        db.prepare('UPDATE empresas SET whatsapp_session = ? WHERE id = ?').run(session, empresaId);
    }

    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(session)) {
        const error = new Error('La sesión de WhatsApp tiene un nombre inválido');
        error.statusCode = 400;
        throw error;
    }

    return { empresaId, session, numeroBot: empresa.whatsapp_numero_bot || '' };
}

async function wahaRequest(path, options = {}) {
    const response = await fetch(`${getWahaBaseUrl()}${path}`, {
        ...options,
        headers: {
            ...getWahaHeaders(),
            ...(options.headers || {}),
        },
    });
    return response;
}

async function ensureWahaSession(session, { restart = false } = {}) {
    const createResponse = await wahaRequest('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: session }),
    });
    if (!createResponse.ok && createResponse.status !== 422) {
        const details = await createResponse.text().catch(() => '');
        throw new Error(`No se pudo crear la sesión WAHA (${createResponse.status}) ${details}`.trim());
    }

    const statusResponse = await wahaRequest(`/api/sessions/${encodeURIComponent(session)}`);
    if (statusResponse.ok) {
        const current = await statusResponse.json();
        if (restart || current.status === 'FAILED') {
            const stopResponse = await wahaRequest(`/api/sessions/${encodeURIComponent(session)}/stop`, {
                method: 'POST',
            });
            if (!stopResponse.ok && stopResponse.status !== 404) {
                const details = await stopResponse.text().catch(() => '');
                throw new Error(`No se pudo reiniciar la sesión WAHA (${stopResponse.status}) ${details}`.trim());
            }
        }
    }

    const startResponse = await wahaRequest(`/api/sessions/${encodeURIComponent(session)}/start`, {
        method: 'POST',
    });
    if (!startResponse.ok && ![409, 422].includes(startResponse.status)) {
        const details = await startResponse.text().catch(() => '');
        throw new Error(`No se pudo iniciar la sesión WAHA (${startResponse.status}) ${details}`.trim());
    }
}

router.get('/connection/status', requireAuth, async (req, res) => {
    try {
        const connection = getManagedWhatsappSession(req);
        const response = await wahaRequest(`/api/sessions/${encodeURIComponent(connection.session)}`);
        if (response.status === 404) {
            return res.json({ status: 'STOPPED', phone: null, session: connection.session });
        }
        if (!response.ok) {
            return res.status(502).json({ error: 'No se pudo consultar el estado de WhatsApp' });
        }

        const data = await response.json();
        const me = data.me && (data.me.id || data.me.user || data.me.number);
        return res.json({
            status: data.status || 'STOPPED',
            phone: me ? String(me).split('@')[0] : null,
            session: connection.session,
            numeroBot: connection.numeroBot,
        });
    } catch (error) {
        logger.error('whatsapp/connection/status: error', { message: error.message });
        return res.status(error.statusCode || 502).json({ error: error.message || 'No se pudo consultar WhatsApp' });
    }
});

router.post('/connection/start', requireAuth, async (req, res) => {
    try {
        const connection = getManagedWhatsappSession(req);
        await ensureWahaSession(connection.session);
        return res.json({ ok: true, session: connection.session });
    } catch (error) {
        logger.error('whatsapp/connection/start: error', { message: error.message });
        return res.status(error.statusCode || 502).json({ error: error.message || 'No se pudo iniciar WhatsApp' });
    }
});

router.get('/connection/qr', requireAuth, async (req, res) => {
    try {
        const connection = getManagedWhatsappSession(req);
        await ensureWahaSession(connection.session, {
            restart: req.query.refresh === '1',
        });
        const response = await wahaRequest(`/api/${encodeURIComponent(connection.session)}/auth/qr`);
        if (!response.ok) {
            return res.status(409).json({ error: 'El QR todavía no está disponible. Intenta de nuevo en unos segundos.' });
        }
        res.setHeader('Content-Type', response.headers.get('content-type') || 'image/png');
        return res.send(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
        logger.error('whatsapp/connection/qr: error', { message: error.message });
        return res.status(error.statusCode || 502).json({ error: error.message || 'No se pudo generar el QR' });
    }
});

router.post('/connection/logout', requireAuth, async (req, res) => {
    try {
        const connection = getManagedWhatsappSession(req);
        const response = await wahaRequest(`/api/sessions/${encodeURIComponent(connection.session)}/logout`, { method: 'POST' });
        if (!response.ok && response.status !== 404) {
            return res.status(502).json({ error: 'No se pudo desvincular WhatsApp' });
        }
        return res.json({ ok: true, session: connection.session });
    } catch (error) {
        logger.error('whatsapp/connection/logout: error', { message: error.message });
        return res.status(error.statusCode || 502).json({ error: error.message || 'No se pudo desvincular WhatsApp' });
    }
});

function resolveWahaEmpresa(body, message) {
    const toPhone = normalizeWhatsappNumber(message && message.to);
    const sessionName = String(body && body.session || 'default').trim() || 'default';
    let empresa = null;

    if (toPhone) {
        empresa = db.prepare(`
            SELECT * FROM empresas
            WHERE REPLACE(REPLACE(REPLACE(COALESCE(whatsapp_numero_bot, ''), '+', ''), '-', ''), ' ', '') = ?
              AND COALESCE(estado, 'activa') = 'activa'
            LIMIT 1
        `).get(toPhone);
    }

    if (!empresa && sessionName) {
        empresa = db.prepare(`
            SELECT * FROM empresas
            WHERE COALESCE(whatsapp_session, 'default') = ?
              AND COALESCE(estado, 'activa') = 'activa'
            ORDER BY id ASC
            LIMIT 1
        `).get(sessionName);
    }

    if (!empresa) {
        const defaultId = Number(process.env.WHATSAPP_EMPRESA_ID) || 1;
        empresa = db.prepare('SELECT * FROM empresas WHERE id = ?').get(defaultId);
    }

    return empresa;
}

function queueReply(from, text, origin, empresa) {
    handleMessage(from, text, empresa).catch((error) => {
        logger.error(`whatsapp/${origin}: error en handleMessage`, {
            from,
            empresaId: empresa && empresa.id,
            message: error.message,
            stack: error.stack,
        });
    });
}

function hasValidWahaSignature(req) {
    const secret = process.env.WAHA_WEBHOOK_HMAC_KEY;
    if (!secret) {
        return true;
    }

    const signature = req.header('X-Webhook-Hmac');
    const algorithm = String(req.header('X-Webhook-Hmac-Algorithm') || '').toLowerCase();
    if (!signature || algorithm !== 'sha512' || !req.rawBody) {
        return false;
    }

    try {
        const expected = crypto.createHmac('sha512', secret).update(req.rawBody).digest('hex');
        return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
    } catch (error) {
        logger.warn('whatsapp/waha: firma HMAC invalida', { message: error.message });
        return false;
    }
}

router.get('/webhook', (req, res) => {
    const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (!verifyToken) {
        logger.error('whatsapp/webhook: WHATSAPP_VERIFY_TOKEN no configurado');
        return res.status(500).send('Server misconfiguration');
    }

    if (mode === 'subscribe' && token === verifyToken) {
        logger.info('whatsapp/webhook: verificacion exitosa');
        const safeChallenge = String(challenge || '').replace(/[^0-9]/g, '');
        return res.status(200).send(safeChallenge);
    }

    logger.warn('whatsapp/webhook: token de verificacion invalido', { received: token });
    return res.sendStatus(403);
});

router.post('/webhook', (req, res) => {
    res.sendStatus(200);

    try {
        const body = req.body;
        if (!body || body.object !== 'whatsapp_business_account') {
            return;
        }

        const entries = body.entry || [];
        for (const entry of entries) {
            const changes = entry.changes || [];
            for (const change of changes) {
                const value = change.value || {};
                const messages = value.messages || [];

                for (const message of messages) {
                    if (message.type !== 'text') {
                        continue;
                    }

                    const from = message.from;
                    const text = message.text && message.text.body ? message.text.body : '';
                    if (!text) {
                        continue;
                    }

                    queueReply(from, text, 'webhook');
                }
            }
        }
    } catch (error) {
        logger.error('whatsapp/webhook: error procesando payload', {
            message: error.message,
            stack: error.stack,
        });
    }
});

router.post('/waha', (req, res) => {
    if (!hasValidWahaSignature(req)) {
        logger.warn('whatsapp/waha: webhook rechazado por firma invalida');
        return res.sendStatus(401);
    }

    res.sendStatus(200);

    try {
        const body = req.body || {};
        if (body.event !== 'message' || !body.payload) {
            return;
        }

        const message = body.payload;
        const empresa = resolveWahaEmpresa(body, message);
        if (!empresa) {
            logger.warn('whatsapp/waha: no se encontró empresa para el mensaje');
            return;
        }

        if (message.fromMe) {
            const clienteChat = String(message.to || message.chatId || '').trim();
            const textoVendedor = String(message.body || '').trim();
            if (!clienteChat) return;

            if (consumeBotOutgoingMessage(clienteChat, empresa.id, textoVendedor)) {
                return;
            }

            if (/^#(?:bot\s+on|activar)$/i.test(textoVendedor)) {
                resumeChat(clienteChat, empresa.id);
                logger.info('whatsapp/waha: bot reactivado manualmente', {
                    empresaId: empresa.id,
                    chatId: clienteChat,
                });
            } else {
                pauseChat(clienteChat, empresa.id);
                logger.info('whatsapp/waha: intervención humana; bot pausado', {
                    empresaId: empresa.id,
                    chatId: clienteChat,
                });
            }
            return;
        }

        const from = String(message.from || '').trim();
        const text = String(message.body || '').trim();
        if (!from || !text) {
            return;
        }

        if (/@g\.us$|@newsletter$/i.test(from) || from === 'status@broadcast') {
            return;
        }

        if (isStaleWahaMessage(message)) {
            const rawTimestamp = Number(message.timestamp);
            const timestamp = rawTimestamp > 1e12
                ? Math.floor(rawTimestamp / 1000)
                : Math.floor(rawTimestamp);
            logger.info('whatsapp/waha: mensaje antiguo o sincronizado ignorado', {
                from,
                ageSeconds: Math.floor(Date.now() / 1000) - timestamp,
            });
            return;
        }

        if (isExcludedWahaNumber(from)) {
            logger.info('whatsapp/waha: contacto personal excluido', { from });
            return;
        }

        if (!shouldProcessWahaMessage(body, message)) {
            logger.info('whatsapp/waha: evento duplicado ignorado', {
                messageId: message.id,
                from,
            });
            return;
        }

        if (isPaused(from, empresa.id)) {
            logger.info('whatsapp/waha: chat pausado por atención humana', {
                empresaId: empresa.id,
                from,
            });
            return;
        }

        queueReply(from, text, 'waha', empresa);
    } catch (error) {
        logger.error('whatsapp/waha: error procesando payload', {
            message: error.message,
            stack: error.stack,
        });
    }
});

router._clearRecentWahaMessageIdsForTests = () => {
    recentWahaMessageIds.clear();
};

module.exports = router;