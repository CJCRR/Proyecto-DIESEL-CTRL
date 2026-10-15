const path = require('path');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const db = require(path.join('..', 'db'));
const {
  reservarAplicacionEvento,
  marcarAplicacionEvento,
} = require(path.join('..', 'services', 'syncApplicationService'));

describe('Servicio de aplicaciones idempotentes', () => {
  beforeEach(() => {
    db.prepare('DELETE FROM sync_aplicaciones').run();
  });

  test('solo reserva una vez el mismo evento', () => {
    const first = reservarAplicacionEvento({
      empresaId: 1,
      eventoUid: 'apply-once-1',
      tipo: 'venta_registrada',
      entidad: 'venta',
    });
    const retry = reservarAplicacionEvento({
      empresaId: 1,
      eventoUid: 'apply-once-1',
      tipo: 'venta_registrada',
      entidad: 'venta',
    });

    expect(first).toEqual({ reservado: true, estado: 'pendiente' });
    expect(retry.reservado).toBe(false);
    expect(retry.estado).toBe('pendiente');
    expect(db.prepare('SELECT COUNT(*) AS total FROM sync_aplicaciones').get().total).toBe(1);
  });

  test('impide reutilizar el evento desde otra empresa', () => {
    reservarAplicacionEvento({ empresaId: 1, eventoUid: 'apply-tenant-1', tipo: 'empresa_actualizada', entidad: 'empresa' });
    const result = reservarAplicacionEvento({ empresaId: 2, eventoUid: 'apply-tenant-1', tipo: 'empresa_actualizada', entidad: 'empresa' });

    expect(result).toEqual({ reservado: false, estado: 'conflicto_empresa' });
  });

  test('permite marcar el evento reservado como aplicado', () => {
    reservarAplicacionEvento({ empresaId: 1, eventoUid: 'apply-state-1', tipo: 'usuario_creado', entidad: 'usuario' });
    expect(marcarAplicacionEvento({ empresaId: 1, eventoUid: 'apply-state-1', estado: 'aplicado', aplicadoPor: 7 })).toBe(true);
    expect(db.prepare('SELECT estado, aplicado_por FROM sync_aplicaciones WHERE evento_uid = ?').get('apply-state-1')).toEqual({ estado: 'aplicado', aplicado_por: 7 });
  });
});