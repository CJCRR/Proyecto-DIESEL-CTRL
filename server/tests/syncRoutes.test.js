const path = require('path');
const express = require('express');
const request = require('supertest');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const db = require(path.join('..', 'db'));
const syncRoutes = require(path.join('..', 'routes', 'sync'));
const { createTestUserAndToken } = require('./testAuthUtils');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/sync', syncRoutes);
  return app;
}

describe('Rutas HTTP /sync', () => {
  beforeEach(() => {
    db.prepare('DELETE FROM sync_inbox').run();
  });

  test('GET /sync/pull devuelve eventos por cursor y solo de la empresa del usuario', async () => {
    const empresaA = 1;
    const empresaB = db.prepare("INSERT INTO empresas (nombre, codigo, estado) VALUES ('Sync B', 'SYNCB', 'activa')").run().lastInsertRowid;
    const { token } = createTestUserAndToken({ rol: 'admin', empresaId: empresaA });

    db.prepare(`INSERT INTO sync_inbox (empresa_id, origen, evento_uid, tipo, entidad, payload_original)
      VALUES (?, 'local', 'sync-a-1', 'venta_registrada', 'venta', ?)`)
      .run(empresaA, JSON.stringify({ total_usd: 10 }));
    db.prepare(`INSERT INTO sync_inbox (empresa_id, origen, evento_uid, tipo, entidad, payload_original)
      VALUES (?, 'local', 'sync-b-1', 'venta_registrada', 'venta', ?)`)
      .run(empresaB, JSON.stringify({ total_usd: 99 }));

    const first = await request(buildApp())
      .get('/sync/pull?limit=1')
      .set('Authorization', `Bearer ${token}`);

    expect(first.status).toBe(200);
    expect(first.body.eventos).toHaveLength(1);
    expect(first.body.eventos[0].evento_uid).toBe('sync-a-1');
    expect(first.body.eventos[0].payload.total_usd).toBe(10);
    expect(first.body.has_more).toBe(false);
  });

  test('GET /sync/pull rechaza cursores inválidos', async () => {
    const { token } = createTestUserAndToken({ rol: 'admin', empresaId: 1 });
    const res = await request(buildApp())
      .get('/sync/pull?desde_id=-1&limit=101')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  });

  test('GET /sync/pull rechaza usuarios operativos', async () => {
    const { token } = createTestUserAndToken({ rol: 'vendedor', empresaId: 1 });
    const res = await request(buildApp())
      .get('/sync/pull')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
  });

  test('PATCH /sync/events/:eventoUid/revision actualiza solo eventos de la empresa', async () => {
    const empresaA = 1;
    const empresaB = db.prepare("INSERT INTO empresas (nombre, codigo, estado) VALUES ('Sync Revision B', 'SYNCREV', 'activa')").run().lastInsertRowid;
    const adminA = createTestUserAndToken({ rol: 'admin', empresaId: empresaA });
    const adminB = createTestUserAndToken({ rol: 'admin', empresaId: empresaB });

    db.prepare(`INSERT INTO sync_inbox (empresa_id, origen, evento_uid, tipo, entidad, payload_original)
      VALUES (?, 'local', 'revision-a-1', 'venta_registrada', 'venta', '{}')`).run(empresaA);

    const own = await request(buildApp())
      .patch('/sync/events/revision-a-1/revision')
      .set('Authorization', `Bearer ${adminA.token}`)
      .send({ estado: 'revisado' });
    expect(own.status).toBe(200);

    const crossTenant = await request(buildApp())
      .patch('/sync/events/revision-a-1/revision')
      .set('Authorization', `Bearer ${adminB.token}`)
      .send({ estado: 'pendiente' });
    expect(crossTenant.status).toBe(404);

    const row = db.prepare('SELECT revision_estado FROM sync_inbox WHERE evento_uid = ?').get('revision-a-1');
    expect(row.revision_estado).toBe('revisado');
  });

  test('PATCH /sync/events/revision-all revisa el lote de la empresa', async () => {
    const { token } = createTestUserAndToken({ rol: 'admin_empresa', empresaId: 1 });
    db.prepare(`INSERT INTO sync_inbox (empresa_id, origen, evento_uid, tipo, entidad, payload_original)
      VALUES (1, 'local', 'revision-all-1', 'venta_registrada', 'venta', '{}')`).run();
    db.prepare(`INSERT INTO sync_inbox (empresa_id, origen, evento_uid, tipo, entidad, payload_original)
      VALUES (1, 'local', 'revision-all-2', 'empresa_actualizada', 'empresa', '{}')`).run();

    const res = await request(buildApp())
      .patch('/sync/events/revision-all')
      .set('Authorization', `Bearer ${token}`)
      .send({ estado: 'revisado' });

    expect(res.status).toBe(200);
    expect(res.body.actualizados).toBe(2);
    expect(db.prepare("SELECT COUNT(*) AS total FROM sync_inbox WHERE empresa_id = 1 AND revision_estado = 'revisado'").get().total).toBe(2);
  });
});