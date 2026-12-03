const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const logger = require('../services/logger');
const { requireAuth, requireRole } = require('./auth');
const {
    getOAuthConfig,
    postOAuthToken,
    storeAccountTokens,
    startQueueWorker,
} = require('../services/mercadolibreService');

const router = express.Router();
const MERCADO_LIBRE_AUTH_HOSTS = {
    MLA: 'https://auth.mercadolibre.com.ar',
    MLB: 'https://auth.mercadolivre.com.br',
    MLC: 'https://auth.mercadolibre.cl',
    MLM: 'https://auth.mercadolibre.com.mx',
    MLV: 'https://auth.mercadolibre.com.ve',
};

function constantTimeEqual(left, right) {
    const leftBuffer = Buffer.from(String(left || ''));
    const rightBuffer = Buffer.from(String(right || ''));
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function resolveEmpresaId(req) {
    if (req.usuario.rol === 'superadmin') {
        const requestedId = Number(req.query.empresa_id || req.body?.empresa_id);
        if (!Number.isInteger(requestedId) || requestedId <= 0) return null;
        return requestedId;
    }
    const empresaId = Number(req.usuario.empresa_id);
    return Number.isInteger(empresaId) && empresaId > 0 ? empresaId : null;
}

function authUrlForSite() {
    const explicit = String(process.env.ML_AUTH_URL || '').trim();
    if (explicit) return explicit.replace(/\/$/, '');
    const site = String(process.env.ML_SITE || 'MLV').trim().toUpperCase();
    return MERCADO_LIBRE_AUTH_HOSTS[site] || MERCADO_LIBRE_AUTH_HOSTS.MLV;
}

router.get('/oauth/start', requireAuth, requireRole('admin', 'admin_empresa', 'superadmin'), (req, res) => {
    try {
        const { clientId, redirectUri } = getOAuthConfig();
        const empresaId = resolveEmpresaId(req);
        if (!empresaId || !db.prepare("SELECT id FROM empresas WHERE id = ? AND COALESCE(estado, 'activa') = 'activa'").get(empresaId)) {
            return res.status(400).json({ error: 'Selecciona una empresa activa para vincular Mercado Libre' });
        }

        const state = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + (10 * 60 * 1000)).toISOString();
        db.prepare(`
            INSERT INTO mercadolibre_oauth_states (state, empresa_id, expira_en)
            VALUES (?, ?, ?)
        `).run(state, empresaId, expiresAt);

        const authorizationUrl = new URL('/authorization', authUrlForSite());
        authorizationUrl.searchParams.set('response_type', 'code');
        authorizationUrl.searchParams.set('client_id', clientId);
        authorizationUrl.searchParams.set('redirect_uri', redirectUri);
        authorizationUrl.searchParams.set('state', state);
        return res.redirect(authorizationUrl.toString());
    } catch (error) {
        logger.error('mercadolibre/oauth/start: error', { message: error.message });
        return res.status(503).json({ error: 'Mercado Libre no está configurado todavía' });
    }
});

router.get('/oauth/callback', async (req, res) => {
    const code = String(req.query.code || '').trim();
    const state = String(req.query.state || '').trim();
    if (!code || !state || req.query.error) {
        return res.redirect('/ajustes?mercadolibre=error');
    }

    try {
        const stateRow = db.prepare(`
            SELECT state, empresa_id, expira_en, usado_en
            FROM mercadolibre_oauth_states WHERE state = ?
        `).get(state);
        if (!stateRow || stateRow.usado_en || Date.parse(stateRow.expira_en) <= Date.now()) {
            return res.status(400).send('La autorización de Mercado Libre expiró. Inicia el vínculo nuevamente.');
        }

        const used = db.prepare(`
            UPDATE mercadolibre_oauth_states SET usado_en = datetime('now')
            WHERE state = ? AND usado_en IS NULL
        `).run(state);
        if (!used.changes) return res.status(400).send('Esta autorización ya fue utilizada.');

        const { redirectUri } = getOAuthConfig();
        const tokenData = await postOAuthToken({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
        });
        const account = storeAccountTokens(stateRow.empresa_id, tokenData);
        logger.info('mercadolibre: cuenta vinculada', {
            empresaId: stateRow.empresa_id,
            sellerId: account.sellerId,
        });
        return res.redirect('/ajustes?mercadolibre=connected');
    } catch (error) {
        logger.error('mercadolibre/oauth/callback: error', { message: error.message });
        return res.redirect('/ajustes?mercadolibre=error');
    }
});

router.get('/status', requireAuth, (req, res) => {
    const empresaId = resolveEmpresaId(req);
    if (!empresaId) return res.status(400).json({ error: 'Empresa inválida' });
    const account = db.prepare(`
        SELECT seller_id, actualizado_en FROM mercadolibre_accounts WHERE empresa_id = ?
    `).get(empresaId);
    return res.json({
        conectado: Boolean(account),
        seller_id: account ? account.seller_id : null,
        actualizado_en: account ? account.actualizado_en : null,
    });
});

router.post('/webhook/:callbackSecret', (req, res) => {
    const configuredSecret = String(process.env.ML_WEBHOOK_SECRET || '').trim();
    if (!configuredSecret) {
        logger.error('mercadolibre/webhook: ML_WEBHOOK_SECRET no está configurado');
        return res.sendStatus(503);
    }
    if (!constantTimeEqual(req.params.callbackSecret, configuredSecret)) {
        return res.sendStatus(404);
    }

    const notification = req.body;
    if (!notification || typeof notification !== 'object' || Array.isArray(notification)) {
        return res.status(400).json({ error: 'Notificación inválida' });
    }
    if (String(notification.topic || '') !== 'questions') return res.sendStatus(200);

    const expectedApplicationId = String(process.env.ML_APPLICATION_ID || process.env.ML_CLIENT_ID || '').trim();
    const applicationId = String(notification.application_id || '').trim();
    const sellerId = String(notification.user_id || '').trim();
    const resource = String(notification.resource || '').trim();
    const questionId = resource.match(/^\/questions\/(\d+)$/)?.[1];
    if (!expectedApplicationId || applicationId !== expectedApplicationId || !sellerId || !questionId) {
        logger.warn('mercadolibre/webhook: notificación descartada por datos inválidos', {
            applicationId,
            sellerId,
            topic: notification.topic,
        });
        return res.sendStatus(400);
    }

    const account = db.prepare(`
        SELECT empresa_id FROM mercadolibre_accounts WHERE seller_id = ?
    `).get(sellerId);
    if (!account) {
        logger.warn('mercadolibre/webhook: seller no vinculado', { sellerId });
        return res.sendStatus(200);
    }

    try {
        const dedupeKey = `questions:${sellerId}:${questionId}`;
        db.prepare(`
            INSERT INTO mercadolibre_webhook_events (
                dedupe_key, empresa_id, seller_id, topic, resource, payload_json
            ) VALUES (?, ?, ?, 'questions', ?, ?)
            ON CONFLICT(dedupe_key) DO NOTHING
        `).run(dedupeKey, account.empresa_id, sellerId, resource, JSON.stringify(notification));
        startQueueWorker();
        return res.sendStatus(200);
    } catch (error) {
        logger.error('mercadolibre/webhook: no se pudo guardar notificación', {
            sellerId,
            questionId,
            message: error.message,
        });
        return res.sendStatus(503);
    }
});

startQueueWorker();

module.exports = router;