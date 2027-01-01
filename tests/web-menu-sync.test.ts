// Web menu sync: the published carta.json feeds new products and presentation fields into the
// POS, while price, cost, stock, taxes and codes stay owned by the POS.

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

import { test } from 'node:test';
import assert from 'node:assert/strict';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-menu-sync-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return {
      app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s: string) => Buffer.from(s, 'utf8'),
        decryptString: (b: Buffer) => b.toString('utf8'),
      },
    };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  api,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  closeDatabase,
} = require('./helpers/test-setup');
const { now, databaseMaintenanceMiddleware, getSettingValue } = require('../main/db');
const {
  parseWebMenu,
  fetchWebMenu,
  planWebMenuSync,
  applyWebMenuSync,
  WebMenuError,
} = require('../main/services/web-menu-sync');
const { webMenuRoutes } = require('../main/routes/web-menu');

const fixtureText = fs.readFileSync(path.join(__dirname, 'fixtures', 'carta-web-v1.json'), 'utf8');
const menu = () => JSON.parse(fixtureText);

const product = (db: any, id: string) => db.prepare('SELECT * FROM products WHERE id = ?').get(id);
const productByWebId = (db: any, webId: string) =>
  db.prepare('SELECT * FROM products WHERE web_id = ?').get(webId);
const productCount = (db: any) => Number(db.prepare('SELECT COUNT(*) c FROM products').get().c);

function freshDb() {
  const db = initTestDb();
  db.prepare('DELETE FROM products').run();
  db.prepare('DELETE FROM categories').run();
  return db;
}

function seedCafe(db: any) {
  seedCategory(db, 'cat-cafe', 'Café');
  seedProduct(db, 'p-negro', 'cat-cafe', 'Cafe  Negro', 3500, {
    track_inventory: true,
    stock_quantity: 40,
  });
  db.prepare(
    `UPDATE products SET cost = 900, barcode = '7701234567890', sku = 'CAF-1',
       tax_type = 'inclusive', tax_rate = 8, description = 'vieja' WHERE id = 'p-negro'`,
  ).run();
}

test('invalid JSON shapes are rejected with a clear error', () => {
  const bad = [
    'not json',
    JSON.stringify({ ...menu(), version: 2 }),
    JSON.stringify({ ...menu(), productos: 'x' }),
    JSON.stringify({ ...menu(), productos: [{ ...menu().productos[0], precio: 12.5 }] }),
    JSON.stringify({ ...menu(), productos: [{ ...menu().productos[0], precio: -1 }] }),
    JSON.stringify({ ...menu(), productos: [{ ...menu().productos[0], categoria: 'nope' }] }),
    JSON.stringify({ ...menu(), productos: [menu().productos[0], menu().productos[0]] }),
    JSON.stringify({ ...menu(), productos: [{ ...menu().productos[0], activo: 'si' }] }),
    'x'.repeat(1_000_001),
  ];
  for (const raw of bad) {
    assert.throws(
      () => parseWebMenu(raw),
      (e: any) => e instanceof WebMenuError && e.code === 'invalid',
    );
  }
  assert.equal(parseWebMenu(fixtureText).productos.length, 5);
});

test('fetch failures surface as WebMenuError without touching anything', async () => {
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(fetchWebMenu(offline), (e: any) => e.code === 'offline');
  const notFound = async () => new Response('nope', { status: 404 });
  await assert.rejects(fetchWebMenu(notFound), (e: any) => e.code === 'http');
  const huge = async () => new Response('x'.repeat(1_000_001), { status: 200 });
  await assert.rejects(fetchWebMenu(huge), (e: any) => e.code === 'invalid');
  const ok = async () => new Response(fixtureText, { status: 200 });
  assert.equal((await fetchWebMenu(ok)).version, 1);
});

test('offline mode blocks the download before any request', async () => {
  initTestDb();
  let called = false;
  const spy = async () => {
    called = true;
    return new Response(fixtureText, { status: 200 });
  };
  process.env.FLO_MATRIX_OFFLINE = '1';
  try {
    await assert.rejects(fetchWebMenu(spy), (e: any) => e.code === 'offline_mode');
    assert.equal(called, false);
  } finally {
    delete process.env.FLO_MATRIX_OFFLINE;
    closeDatabase();
  }
});

test('first sync links by normalized name, creates new products and keeps POS-owned fields', () => {
  const db = freshDb();
  seedCafe(db);

  const plan = planWebMenuSync(db, menu());
  assert.deepEqual(
    plan.link.map((l: any) => [l.webId, l.productId]),
    [['cafe-negro', 'p-negro']],
  );
  assert.deepEqual(plan.create.map((c: any) => c.webId).sort(), [
    'agua-de-panela',
    'carajillo',
    'sanduche-cantaro',
  ]);
  assert.deepEqual(plan.newCategories.map((c: any) => c.webId).sort(), ['bebidas', 'lonchera']);
  assert.equal(plan.skippedOtherCollections, 1, 'artesanías stay out of the POS sync');
  assert.equal(plan.decisions.length, 0);

  applyWebMenuSync(db, menu(), {});

  const negro = product(db, 'p-negro');
  assert.equal(negro.web_id, 'cafe-negro');
  assert.equal(negro.description, 'Sabor tradicional de la casa.', 'description follows the web');
  assert.equal(negro.name, 'Cafe  Negro', 'linking does not rename the POS product');
  assert.equal(negro.price, 3500, 'price of a linked product stays with the POS');
  assert.equal(negro.cost, 900);
  assert.equal(negro.stock_quantity, 40);
  assert.equal(negro.track_inventory, 1);
  assert.equal(negro.barcode, '7701234567890');
  assert.equal(negro.sku, 'CAF-1');
  assert.equal(negro.tax_type, 'inclusive');
  assert.equal(negro.tax_rate, 8);

  const carajillo = productByWebId(db, 'carajillo');
  assert.equal(carajillo.category_id, 'cat-cafe', 'existing category matched by name');
  assert.equal(carajillo.price, 8000);
  assert.equal(carajillo.cost, 0);
  assert.equal(carajillo.track_inventory, 0);
  assert.equal(carajillo.is_active, 1);

  const panela = productByWebId(db, 'agua-de-panela');
  assert.equal(panela.price, 0, 'precio null becomes 0');
  assert.equal(panela.description, null);
  const bebidas = db.prepare('SELECT * FROM categories WHERE web_id = ?').get('bebidas');
  assert.equal(bebidas.name, 'Bebidas');
  assert.equal(panela.category_id, bebidas.id);

  assert.equal(productByWebId(db, 'sanduche-cantaro').is_active, 0, 'hidden on web → inactive');
  assert.equal(productByWebId(db, 'matera-luna'), undefined);
  assert.equal(
    db.prepare('SELECT web_id FROM categories WHERE id = ?').get('cat-cafe').web_id,
    'cafe',
  );
  closeDatabase();
});

test('applying the same carta twice changes nothing the second time', () => {
  const db = freshDb();
  seedCafe(db);
  applyWebMenuSync(db, menu(), {});
  const snapshot = db.prepare('SELECT * FROM products ORDER BY id').all();

  const plan = planWebMenuSync(db, menu());
  assert.equal(plan.totalChanges, 0);
  const result = applyWebMenuSync(db, menu(), {});
  assert.equal(result.totalChanges, 0);
  assert.deepEqual(db.prepare('SELECT * FROM products ORDER BY id').all(), snapshot);
  closeDatabase();
});

test('web renames apply once, POS renames survive, prices only fill empty POS prices', () => {
  const db = freshDb();
  seedCafe(db);
  applyWebMenuSync(db, menu(), {});

  const renamed = menu();
  renamed.productos[0].nombre = 'Café negro de la casa';
  renamed.productos[1].precio = 9000;
  applyWebMenuSync(db, renamed, {});
  assert.equal(product(db, 'p-negro').name, 'Café negro de la casa');
  assert.equal(productByWebId(db, 'carajillo').price, 8000, 'web price change ignored');

  db.prepare("UPDATE products SET name = 'Tinto' WHERE id = 'p-negro'").run();
  applyWebMenuSync(db, renamed, {});
  assert.equal(product(db, 'p-negro').name, 'Tinto', 'POS rename kept while web is unchanged');

  const priced = JSON.parse(JSON.stringify(renamed));
  priced.productos[2].precio = 3000;
  const plan = planWebMenuSync(db, priced);
  assert.deepEqual(
    plan.priceFills.map((p: any) => [p.webId, p.from, p.to]),
    [['agua-de-panela', 0, 3000]],
  );
  applyWebMenuSync(db, priced, {});
  assert.equal(productByWebId(db, 'agua-de-panela').price, 3000);
  closeDatabase();
});

test('linked products that leave the web or get hidden are reported, not changed', () => {
  const db = freshDb();
  seedCafe(db);
  applyWebMenuSync(db, menu(), {});

  const reduced = menu();
  reduced.productos = reduced.productos.filter((p: any) => p.id !== 'carajillo');
  reduced.productos[0].activo = false;
  const plan = planWebMenuSync(db, reduced);
  assert.deepEqual(
    plan.notInWeb.map((p: any) => p.name),
    ['Carajillo'],
  );
  applyWebMenuSync(db, reduced, {});
  assert.equal(productByWebId(db, 'carajillo').is_active, 1);
  assert.equal(product(db, 'p-negro').is_active, 1, 'POS decides what is sold at the counter');
  closeDatabase();
});

test('ambiguous name matches require a decision', () => {
  const db = freshDb();
  seedCafe(db);
  seedProduct(db, 'p-negro-2', 'cat-cafe', 'Café negro', 4000);

  const plan = planWebMenuSync(db, menu());
  const decision = plan.decisions.find((d: any) => d.webId === 'cafe-negro');
  assert.equal(decision.reason, 'ambiguous');
  assert.deepEqual(decision.candidates.map((c: any) => c.id).sort(), ['p-negro', 'p-negro-2']);

  const before = productCount(db);
  assert.throws(
    () => applyWebMenuSync(db, menu(), {}),
    (e: any) => e instanceof WebMenuError && e.code === 'decision_required',
  );
  assert.equal(productCount(db), before, 'nothing applied without the decision');

  applyWebMenuSync(db, menu(), { 'cafe-negro': { action: 'link', productId: 'p-negro-2' } });
  assert.equal(product(db, 'p-negro-2').web_id, 'cafe-negro');
  assert.equal(product(db, 'p-negro').web_id, null);

  const db2Plan = planWebMenuSync(db, menu());
  assert.equal(db2Plan.decisions.length, 0);
  closeDatabase();
});

test('unmatched products can be linked to an existing product instead of created', () => {
  const db = freshDb();
  seedCafe(db);
  seedProduct(db, 'p-carajo', 'cat-cafe', 'Carajillo especial', 9500);

  const plan = planWebMenuSync(db, menu());
  const decision = plan.decisions.find((d: any) => d.webId === 'carajillo');
  assert.equal(decision.reason, 'no_match');
  assert.deepEqual(
    decision.candidates.map((c: any) => c.id),
    ['p-carajo'],
  );

  applyWebMenuSync(db, menu(), { carajillo: { action: 'link', productId: 'p-carajo' } });
  assert.equal(product(db, 'p-carajo').web_id, 'carajillo');
  assert.equal(product(db, 'p-carajo').price, 9500);
  closeDatabase();
});

test('a failure halfway leaves nothing applied', () => {
  const db = freshDb();
  seedCafe(db);
  const before = db.prepare('SELECT * FROM products ORDER BY id').all();
  db.exec(`CREATE TRIGGER web_menu_boom BEFORE INSERT ON products
           WHEN NEW.name = 'Sanduche Cántaro'
           BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  assert.throws(() => applyWebMenuSync(db, menu(), {}), /boom/);
  db.exec('DROP TRIGGER web_menu_boom');
  assert.deepEqual(db.prepare('SELECT * FROM products ORDER BY id').all(), before);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM categories').get().c, 1);
  closeDatabase();
});

test('routes: preview then apply with backup, offline and permission handling', async () => {
  const db = freshDb();
  seedCafe(db);
  const owner = seedOwnerUser(db);
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
     VALUES ('cashier-1', 'Caja', 'caja@test.local', 'x', 'cashier', 1, ?, ?)`,
  ).run(now(), now());
  const jwt = require('jsonwebtoken');
  const { getJWTSecret } = require('../main/routes/auth');
  const cashierHeader = {
    Authorization: `Bearer ${jwt.sign({ userId: 'cashier-1', email: 'caja@test.local', role: 'cashier' }, getJWTSecret())}`,
  };

  const app = createApp({
    '/api': databaseMaintenanceMiddleware,
    '/api/web-menu': webMenuRoutes,
  });
  const { baseUrl, server } = await startServer(app);
  const realFetch = globalThis.fetch;
  try {
    const denied = await api(baseUrl, '/api/web-menu/preview', {
      method: 'POST',
      headers: cashierHeader,
    });
    assert.equal(denied.status, 403);

    globalThis.fetch = (async (url: any, init?: any) => {
      if (String(url).startsWith('https://cantaroarte.com/')) throw new TypeError('fetch failed');
      return realFetch(url, init);
    }) as any;
    const before = productCount(db);
    const offline = await api(baseUrl, '/api/web-menu/preview', {
      method: 'POST',
      headers: owner.authHeader,
    });
    assert.equal(offline.status, 502);
    assert.equal(offline.data.code, 'offline');
    assert.equal(productCount(db), before);

    globalThis.fetch = (async (url: any, init?: any) => {
      if (String(url) === 'https://cantaroarte.com/carta.json')
        return new Response(fixtureText, { status: 200 });
      return realFetch(url, init);
    }) as any;
    const preview = await api(baseUrl, '/api/web-menu/preview', {
      method: 'POST',
      headers: owner.authHeader,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.plan.create.length, 3);
    assert.equal(productCount(db), before, 'preview changes nothing');

    const stale = await api(baseUrl, '/api/web-menu/apply', {
      method: 'POST',
      headers: owner.authHeader,
      body: { token: 'nope', decisions: {} },
    });
    assert.equal(stale.status, 409);

    const applied = await api(baseUrl, '/api/web-menu/apply', {
      method: 'POST',
      headers: owner.authHeader,
      body: { token: preview.data.token, decisions: {} },
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.data));
    assert.equal(applied.data.result.created, 3);
    assert.ok(fs.existsSync(applied.data.backupPath), 'backup written before applying');
    assert.equal(productCount(db), before + 3);
    assert.ok(getSettingValue('web_menu_last_sync_at'));

    const status = await api(baseUrl, '/api/web-menu/status', { headers: owner.authHeader });
    assert.equal(status.status, 200);
    assert.equal(status.data.lastResult.created, 3);

    const reused = await api(baseUrl, '/api/web-menu/apply', {
      method: 'POST',
      headers: owner.authHeader,
      body: { token: preview.data.token, decisions: {} },
    });
    assert.equal(reused.status, 409, 'a preview token applies once');
  } finally {
    globalThis.fetch = realFetch;
    server.close();
    closeDatabase();
  }
});
