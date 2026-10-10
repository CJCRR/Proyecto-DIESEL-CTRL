const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/whatsappService', () => ({
  handleMessage: jest.fn().mockResolvedValue(undefined),
}));

const whatsappRoutes = require(path.join('..', 'routes', 'whatsapp'));
const { handleMessage } = require(path.join('..', 'services', 'whatsappService'));
const {
  markBotOutgoingMessage,
  clearForTests: clearChatPauseState,
} = require(path.join('..', 'services', 'whatsappChatPauseService'));

function buildApp() {
  const app = express();
  app.use(express.json({
    verify: (req, res, buf) => {
      if (buf && buf.length) {
        req.rawBody = buf.toString('utf8');
      }
    },
  }));
  app.use('/whatsapp', whatsappRoutes);
  return app;
}

describe('Rutas HTTP /whatsapp', () => {
  beforeEach(() => {
    process.env.WHATSAPP_VERIFY_TOKEN = 'token-prueba';
    if (typeof whatsappRoutes._clearRecentWahaMessageIdsForTests === 'function') {
      whatsappRoutes._clearRecentWahaMessageIdsForTests();
    }
    clearChatPauseState();
    jest.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    delete process.env.WAHA_WEBHOOK_HMAC_KEY;
    delete process.env.EXCLUDED_NUMBERS;
  });

  test('GET /whatsapp/webhook devuelve challenge sanitizado', async () => {
    const res = await request(buildApp())
      .get('/whatsapp/webhook')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'token-prueba',
        'hub.challenge': '123<script>alert(1)</script>456',
      });

    expect(res.status).toBe(200);
    expect(res.text).toBe('1231456');
  });

  test('GET /whatsapp/webhook con token invalido responde 403', async () => {
    const res = await request(buildApp())
      .get('/whatsapp/webhook')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'otro-token',
        'hub.challenge': '123456',
      });

    expect(res.status).toBe(403);
  });

  test('POST /whatsapp/webhook responde 200 y procesa solo mensajes de texto', async () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    type: 'text',
                    from: '584121234567',
                    text: { body: 'precio filtro de aceite' },
                  },
                  {
                    type: 'image',
                    from: '584121234567',
                    image: { id: 'media-1' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const res = await request(buildApp())
      .post('/whatsapp/webhook')
      .send(payload);

    expect(res.status).toBe(200);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(handleMessage.mock.calls[0].slice(0, 2)).toEqual(['584121234567', 'precio filtro de aceite']);
  });

  test('POST /whatsapp/waha procesa mensajes entrantes de WAHA', async () => {
    const payload = {
      event: 'message',
      session: 'default',
      payload: {
        id: 'false_584121234567@c.us_AAA_waha_1',
        from: '584121234567@c.us',
        fromMe: false,
        body: 'hay filtro fleetguard',
      },
    };

    const res = await request(buildApp())
      .post('/whatsapp/waha')
      .send(payload);

    expect(res.status).toBe(200);
    expect(handleMessage).toHaveBeenCalledTimes(1);
    expect(handleMessage.mock.calls[0].slice(0, 2)).toEqual(['584121234567@c.us', 'hay filtro fleetguard']);
  });

  test('POST /whatsapp/waha valida HMAC cuando se configura clave', async () => {
    process.env.WAHA_WEBHOOK_HMAC_KEY = 'clave-secreta';
    const payload = {
      event: 'message',
      session: 'default',
      payload: {
        id: 'false_584121234567@c.us_AAA_waha_2',
        from: '584121234567@c.us',
        fromMe: false,
        body: 'hola',
      },
    };
    const raw = JSON.stringify(payload);
    const signature = crypto.createHmac('sha512', 'clave-secreta').update(raw).digest('hex');

    const res = await request(buildApp())
      .post('/whatsapp/waha')
      .set('X-Webhook-Hmac', signature)
      .set('X-Webhook-Hmac-Algorithm', 'sha512')
      .send(payload);

    expect(res.status).toBe(200);
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  test('POST /whatsapp/waha ignora eventos duplicados del mismo mensaje', async () => {
    const payload = {
      event: 'message',
      session: 'default',
      payload: {
        id: 'false_584121234567@c.us_DUPLICADO',
        from: '584121234567@c.us',
        fromMe: false,
        body: 'precio empacadura camara 4hg1',
      },
    };

    const app = buildApp();
    const first = await request(app)
      .post('/whatsapp/waha')
      .send(payload);
    const second = await request(app)
      .post('/whatsapp/waha')
      .send(payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  test('POST /whatsapp/waha ignora mensajes antiguos sincronizados', async () => {
    const payload = {
      event: 'message',
      session: 'default',
      payload: {
        id: 'false_584121234567@c.us_ANTIGUO',
        from: '584121234567@c.us',
        fromMe: false,
        timestamp: Math.floor(Date.now() / 1000) - 3600,
        body: 'Habla',
      },
    };

    const res = await request(buildApp())
      .post('/whatsapp/waha')
      .send(payload);

    expect(res.status).toBe(200);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  test('POST /whatsapp/waha ignora contactos excluidos por configuracion', async () => {
    process.env.EXCLUDED_NUMBERS = '04121234567';
    const payload = {
      event: 'message',
      session: 'default',
      payload: {
        id: 'false_584121234567@c.us_PERSONAL',
        from: '584121234567@c.us',
        fromMe: false,
        body: 'Hola amigo',
      },
    };

    const res = await request(buildApp())
      .post('/whatsapp/waha')
      .send(payload);

    expect(res.status).toBe(200);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  test('POST /whatsapp/waha pausa el chat cuando interviene un vendedor y permite reactivarlo', async () => {
    const app = buildApp();
    const customer = '584121234567@c.us';

    await request(app).post('/whatsapp/waha').send({
      event: 'message',
      session: 'default',
      payload: { id: 'human-1', from: '584249334655@c.us', to: customer, fromMe: true, body: 'Hola, te atiendo yo' },
    });
    await request(app).post('/whatsapp/waha').send({
      event: 'message',
      session: 'default',
      payload: { id: 'customer-paused', from: customer, fromMe: false, body: '¿Cuánto sería en Bs?' },
    });

    expect(handleMessage).not.toHaveBeenCalled();

    await request(app).post('/whatsapp/waha').send({
      event: 'message',
      session: 'default',
      payload: { id: 'human-on', from: '584249334655@c.us', to: customer, fromMe: true, body: '#bot on' },
    });
    await request(app).post('/whatsapp/waha').send({
      event: 'message',
      session: 'default',
      payload: { id: 'customer-resumed', from: customer, fromMe: false, body: '¿Tienen filtro?' },
    });

    expect(handleMessage).toHaveBeenCalledTimes(1);
  });

  test('POST /whatsapp/waha no pausa el chat por un mensaje enviado por el bot', async () => {
    const app = buildApp();
    const customer = '584121234567@c.us';
    const automaticReply = 'Respuesta automática de prueba';
    markBotOutgoingMessage(customer, 1, automaticReply);

    await request(app).post('/whatsapp/waha').send({
      event: 'message',
      session: 'default',
      payload: { id: 'bot-outgoing', from: '584249334655@c.us', to: customer, fromMe: true, body: automaticReply },
    });
    await request(app).post('/whatsapp/waha').send({
      event: 'message',
      session: 'default',
      payload: { id: 'customer-after-bot', from: customer, fromMe: false, body: 'Gracias' },
    });

    expect(handleMessage).toHaveBeenCalledTimes(1);
  });
});