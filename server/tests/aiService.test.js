jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn(),
}));

jest.mock('../db', () => ({
  prepare: jest.fn(),
}));

jest.mock('../services/ajustesService', () => ({
  obtenerTasaBcv: jest.fn(() => ({ tasa_bcv: 500 })),
}));

jest.mock('../services/logger', () => ({
  error: jest.fn(),
}));

describe('aiService', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env.WHATSAPP_EMPRESA_ID = '1';
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    delete process.env.WHATSAPP_EMPRESA_ID;
    delete process.env.GEMINI_API_KEY;
  });

  test('devuelve null sin API key', async () => {
    const service = require('../services/aiService');

    await expect(service.procesarMensajeConIA('cliente', 'precio filtro')).resolves.toBeNull();
  });

  test('ejecuta la herramienta contra productos y devuelve la respuesta final', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const db = require('../db');
    const sendMessage = jest.fn()
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'consultarInventario', args: { termino: 'filtro' } }],
        },
      })
      .mockResolvedValueOnce({
        response: {
          text: () => 'Tenemos el filtro FF5421 disponible por $15.',
        },
      });
    const startChat = jest.fn(() => ({ sendMessage }));
    const getGenerativeModel = jest.fn(() => ({ startChat }));
    GoogleGenerativeAI.mockImplementation(() => ({ getGenerativeModel }));
    db.prepare.mockReturnValue({
      all: jest.fn(() => [{
        codigo: 'FF5421',
        descripcion: 'Filtro Fleetguard',
        precio_usd: 15,
        stock: 3,
      }]),
    });

    const service = require('../services/aiService');
    const result = await service.procesarMensajeConIA('cliente', 'tienes filtro');

    expect(result.respuestaTexto).toContain('FF5421');
    expect(result.productosConsultados[0]).toMatchObject({
      codigo: 'FF5421',
      precio_usd: 20,
      precio_base_divisa: 15,
      precio_bs: 10000,
      disponible: true,
    });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1][0]).toContain('FF5421');
    expect(getGenerativeModel).toHaveBeenCalledWith(expect.objectContaining({ tools: expect.any(Array) }));
  });

  test('conserva el contexto del cliente entre mensajes', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const db = require('../db');
    const sendMessage = jest.fn()
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'consultarInventario', args: { termino: 'barra corta canter' } }],
        },
      })
      .mockResolvedValueOnce({
        response: {
          text: () => 'La barra corta Canter está disponible por 140$ Bcv.',
        },
      })
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [],
          text: () => 'Perfecto, Carla. Te la dejo apartada para retirar en Barcelona.',
        },
      });
    const startChat = jest.fn(() => ({ sendMessage }));
    const getGenerativeModel = jest.fn(() => ({ startChat }));
    GoogleGenerativeAI.mockImplementation(() => ({ getGenerativeModel }));
    db.prepare.mockReturnValue({
      all: jest.fn(() => [{
        codigo: 'BARRA-1',
        descripcion: 'Barra corta Mitsubishi Canter',
        precio_usd: 105,
        marca: 'BAPU',
        stock: 1,
      }]),
    });

    const service = require('../services/aiService');
    await service.procesarMensajeConIA('cliente-memoria', 'barra corta del Mitsubishi Canter');
    const result = await service.procesarMensajeConIA('cliente-memoria', 'Carla Rodriguez, yo paso retirando');

    expect(result.respuestaTexto).toContain('Carla');
    expect(startChat).toHaveBeenCalledTimes(3);
    expect(startChat.mock.calls[2][0].history).toEqual([
      { role: 'user', parts: [{ text: 'barra corta del Mitsubishi Canter' }] },
      { role: 'model', parts: [{ text: 'La barra corta Canter está disponible por 140$ Bcv.' }] },
    ]);
  });

  test('guarda automáticamente el pedido cuando recibe nombre y teléfono', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const db = require('../db');
    const sendMessage = jest.fn()
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'consultarInventario', args: { termino: 'piston' } }],
        },
      })
      .mockResolvedValueOnce({
        response: { text: () => 'Piston disponible por 20$.' },
      });
    const startChat = jest.fn(() => ({ sendMessage }));
    GoogleGenerativeAI.mockImplementation(() => ({
      getGenerativeModel: jest.fn(() => ({ startChat })),
    }));
    db.transaction = jest.fn((callback) => (...args) => callback(...args));
    db.prepare.mockImplementation((sql) => {
      if (sql.includes('SELECT id, codigo, descripcion')) {
        return { get: jest.fn(() => ({ id: 7, codigo: 'PISTON-1', descripcion: 'Piston Isuzu' })) };
      }
      if (sql.includes('INSERT INTO presupuestos')) {
        return { run: jest.fn(() => ({ lastInsertRowid: 33 })) };
      }
      return {
        all: jest.fn(() => [{
          codigo: 'PISTON-1',
          descripcion: 'Piston Isuzu',
          precio_usd: 15,
          stock: 2,
        }]),
        get: jest.fn(() => undefined),
        run: jest.fn(),
      };
    });

    const service = require('../services/aiService');
    await service.procesarMensajeConIA('cliente-pedido', 'piston Isuzu');
    const result = await service.procesarMensajeConIA('cliente-pedido', 'Juan Perez, yo retiro por la tienda');

    expect(result.respuestaTexto).not.toContain('PRES-WA-000033');
    expect(result.respuestaTexto).toContain('Juan Perez');
    expect(result.respuestaTexto).toContain('Total:');
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(startChat).toHaveBeenCalledTimes(2);
  });

  test('reintenta la búsqueda de una pieza sin el calificativo del camión', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const db = require('../db');
    const sendMessage = jest.fn()
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'consultarInventario', args: { termino: 'bomba agua cargo 815' } }],
        },
      })
      .mockResolvedValueOnce({
        response: { text: () => 'Bomba de agua 4/6BT (815) disponible.' },
      });
    const startChat = jest.fn(() => ({ sendMessage }));
    GoogleGenerativeAI.mockImplementation(() => ({
      getGenerativeModel: jest.fn(() => ({ startChat })),
    }));
    db.prepare.mockReturnValue({
      all: jest.fn((...params) => params.includes('%cargo%')
        ? []
        : [{ codigo: '4891252', descripcion: 'BOMBA AGUA CUMMINS 4/6BT (815)', precio_usd: 69.23, marca: 'BLK', stock: 1 }]),
      get: jest.fn(() => undefined),
    });

    const service = require('../services/aiService');
    const result = await service.procesarMensajeConIA('cliente-cargo', 'tendras bomba agua de cargo 815');

    expect(result.productosConsultados[0]).toMatchObject({
      codigo: '4891252',
      descripcion: 'BOMBA AGUA CUMMINS 4/6BT (815)',
      disponible: true,
    });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});