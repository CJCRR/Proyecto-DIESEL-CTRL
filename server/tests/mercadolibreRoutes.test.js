const path = require('path');
const express = require('express');
const request = require('supertest');

process.env.NODE_ENV = 'test';

const db = require(path.join('..', 'db'));
const mercadoLibreRoutes = require(path.join('..', 'routes', 'mercadolibre'));

function buildApp() {
  const app = express();
  app.use(express.json({
    verify: (req, _res, buffer) => {
      req.rawBody = buffer.toString('utf8');
    },
  }));
  app.use('/api/mercadolibre', mercadoLibreRoutes);
  return app;
}

describe('Webhook de Mercado Libre', () => {
  beforeEach(() => {
    process.env.ML_WEBHOOK_SECRET = 'callback-secret-test';
    process.env.ML_APPLICATION_ID = 'app-test-123';
    db.prepare('DELETE FROM mercadolibre_webhook_events').run();
    db.prepare('DELETE FROM mercadolibre_accounts').run();
    db.prepare(`
      INSERT INTO mercadolibre_accounts (
        empresa_id, seller_id, access_token_enc, refresh_token_enc, token_expires_at
      ) VALUES (1, 'seller-test-123', 'encrypted-access', 'encrypted-refresh', '2099-01-01T00:00:00.000Z')
    `).run();
  });

  afterEach(() => {
    delete process.env.ML_WEBHOOK_SECRET;
    delete process.env.ML_APPLICATION_ID;
  });

  test('guarda preguntas en la cola y responde 200', async () => {
    const response = await request(buildApp())
      .post('/api/mercadolibre/webhook/callback-secret-test')
      .send({
        topic: 'questions',
        resource: '/questions/9912345',
        user_id: 'seller-test-123',
        application_id: 'app-test-123',
        attempts: 1,
      });

    expect(response.status).toBe(200);
    const event = db.prepare('SELECT * FROM mercadolibre_webhook_events').get();
    expect(event).toMatchObject({
      empresa_id: 1,
      seller_id: 'seller-test-123',
      topic: 'questions',
      resource: '/questions/9912345',
      estado: 'pendiente',
      intentos: 0,
    });
  });

  test('deduplica reintentos de la misma pregunta', async () => {
    const app = buildApp();
    const payload = {
      topic: 'questions',
      resource: '/questions/9912346',
      user_id: 'seller-test-123',
      application_id: 'app-test-123',
      attempts: 1,
    };

    const first = await request(app).post('/api/mercadolibre/webhook/callback-secret-test').send(payload);
    const retry = await request(app)
      .post('/api/mercadolibre/webhook/callback-secret-test')
      .send({ ...payload, attempts: 3 });

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS count FROM mercadolibre_webhook_events').get().count).toBe(1);
  });

  test('rechaza una URL callback secreta incorrecta', async () => {
    const response = await request(buildApp())
      .post('/api/mercadolibre/webhook/wrong-secret')
      .send({ topic: 'questions' });

    expect(response.status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS count FROM mercadolibre_webhook_events').get().count).toBe(0);
  });

  test('ignora notificaciones de tópicos que no son preguntas', async () => {
    const response = await request(buildApp())
      .post('/api/mercadolibre/webhook/callback-secret-test')
      .send({
        topic: 'items',
        resource: '/items/MLV123456',
        user_id: 'seller-test-123',
        application_id: 'app-test-123',
      });

    expect(response.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS count FROM mercadolibre_webhook_events').get().count).toBe(0);
  });
});