describe('Servicio Mercado Libre', () => {
  beforeEach(() => {
    jest.resetModules();
    delete process.env.ML_TOKEN_ENCRYPTION_KEY;
  });

  afterEach(() => {
    delete process.env.ML_TOKEN_ENCRYPTION_KEY;
  });

  test('cifra tokens y los recupera sin guardarlos en texto plano', () => {
    process.env.ML_TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
    const service = require('../services/mercadolibreService');
    const token = 'TG-refresh-token-test';

    const encrypted = service.encryptToken(token);

    expect(encrypted).not.toContain(token);
    expect(service.decryptToken(encrypted)).toBe(token);
  });

  test('exige una clave de cifrado de 32 bytes', () => {
    const service = require('../services/mercadolibreService');
    expect(() => service.encryptToken('token')).toThrow('ML_TOKEN_ENCRYPTION_KEY');
  });
});