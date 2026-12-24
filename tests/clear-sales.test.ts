// Clearing test sales: orders, billing, cash and expenses go away; stock returns to what was
// loaded (with a valid ledger), and configuration, users and payment methods survive.

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

import { test } from 'node:test';
import assert from 'node:assert/strict';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-sales-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return {
      app: {
        isPackaged: true,
        getPath: () => testDir,
        getVersion: () => 'test',
      },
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
  seedCustomer,
  closeDatabase,
} = require('./helpers/test-setup');
const { orderRoutes } = require('../main/routes/orders');
const { databaseToolsRoutes } = require('../main/routes/database-tools');
const {
  now,
  validateInventoryLedgerDatabase,
  generateOrderNumber,
  databaseMaintenanceMiddleware,
} = require('../main/db');
const { adjustProductStock } = require('../main/services/inventory');
const { clearSalesData } = require('../main/services/clear-sales');
const { resetMasterPin } = require('../main/services/master-pin');

const count = (db: any, table: string) =>
  Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
const stockOf = (db: any, id: string) =>
  Number(db.prepare('SELECT stock_quantity FROM products WHERE id = ?').get(id).stock_quantity);

function seedStockedProduct(db: any, ownerId: string) {
  seedCategory(db, 'cat-velas', 'Velas');
  seedProduct(db, 'p-vela', 'cat-velas', 'Vela de soya', 12000, {
    track_inventory: true,
    stock_quantity: 0,
  });
  db.transaction(() =>
    adjustProductStock(db, {
      productId: 'p-vela',
      quantityDelta: 10,
      movementType: 'adjustment',
      actorUserId: ownerId,
      referenceType: 'opening_balance',
      reason: 'Stock importado desde Excel',
    }),
  )();
}

async function sellAndBill(db: any, baseUrl: string, owner: any, quantity: number) {
  const created = await api(baseUrl, '/api/orders', {
    method: 'POST',
    headers: owner.authHeader,
    body: { type: 'takeaway', items: [{ product_id: 'p-vela', quantity }] },
  });
  assert.equal(created.status, 201, 'the test sale is accepted');
  const orderId = created.data.order.id;
  const billId = Number(
    db
      .prepare(
        `INSERT INTO bills (bill_number, order_id, subtotal, total, paid_amount, balance, payment_status, payment_details, paid_at, created_at, updated_at)
         VALUES (?, ?, 100, 100, 100, 0, 'paid', '[]', ?, ?, ?)`,
      )
      .run(`INV-TEST-${orderId}`, orderId, now(), now(), now()).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO refunds (bill_id, amount_cents, method, reason, approved_by, created_by, created_at)
     VALUES (?, 1000, 'cash', 'prueba', ?, ?, ?)`,
  ).run(billId, owner.userId, owner.userId, now());
  return orderId;
}

test('clear sales keeps catalog, configuration and loaded stock with a valid ledger', async () => {
  const db = initTestDb();
  const owner = seedOwnerUser(db);
  seedStockedProduct(db, owner.userId);
  seedCustomer(db, 'c-1', 'Cliente de prueba');
  db.prepare("INSERT INTO payment_methods (name) VALUES ('Transferencia')").run();
  const { baseUrl, server } = await startServer(createApp({ '/api/orders': orderRoutes }));
  try {
    await sellAndBill(db, baseUrl, owner, 3);
    assert.equal(stockOf(db, 'p-vela'), 7, 'the sale took stock out');
    db.transaction(() =>
      adjustProductStock(db, {
        productId: 'p-vela',
        quantityDelta: -1,
        movementType: 'adjustment',
        actorUserId: owner.userId,
        referenceType: 'manual_adjustment',
        reason: 'Pieza rota',
      }),
    )();
    const settingsBefore = count(db, 'settings');

    const result = clearSalesData(db, {
      includeCustomers: false,
      includeCatalog: false,
    });

    assert.equal(result.deleted.orders, 1);
    assert.equal(result.deleted.bills, 1);
    assert.equal(result.deleted.refunds, 1);
    for (const table of ['orders', 'order_items', 'bills', 'refunds', 'sequences']) {
      assert.equal(count(db, table), 0, `${table} is empty`);
    }
    assert.equal(stockOf(db, 'p-vela'), 9, 'sold units return; the manual adjustment stays');
    assert.equal(validateInventoryLedgerDatabase(db), null, 'the inventory ledger is still valid');
    assert.equal(
      count(db, "inventory_movements WHERE movement_type IN ('sale', 'cancel_restore')"),
      0,
      'sale movements are gone',
    );
    assert.equal(count(db, 'products'), 1, 'the catalog is kept');
    assert.equal(count(db, 'categories'), 1);
    assert.equal(count(db, 'customers'), 1, 'customers are kept unless asked');
    assert.equal(count(db, "payment_methods WHERE name = 'Transferencia'"), 1);
    assert.equal(count(db, 'settings'), settingsBefore, 'configuration is untouched');
    assert.ok(count(db, 'users') >= 1, 'staff accounts are kept');
    assert.match(generateOrderNumber(), /-0*1$/, 'order numbering starts over');

    await sellAndBill(db, baseUrl, owner, 2);
    assert.equal(stockOf(db, 'p-vela'), 7, 'selling works again after the reset');
  } finally {
    server.close();
    closeDatabase();
  }
});

test('clear sales route requires the phrase and master PIN, and can also wipe catalog and customers', async () => {
  const db = initTestDb();
  const owner = seedOwnerUser(db);
  seedStockedProduct(db, owner.userId);
  seedCustomer(db, 'c-1', 'Cliente de prueba');
  resetMasterPin('2468');
  const { baseUrl, server } = await startServer(
    createApp({
      '/api': databaseMaintenanceMiddleware,
      '/api/orders': orderRoutes,
      '/api/db-tools': databaseToolsRoutes,
    }),
  );
  try {
    await sellAndBill(db, baseUrl, owner, 1);
    const ordersBefore = count(db, 'orders');

    const wrongPhrase = await api(baseUrl, '/api/db-tools/clear-sales', {
      method: 'POST',
      headers: owner.authHeader,
      body: { master_pin: '2468', confirmation_phrase: 'BORRAR' },
    });
    assert.equal(wrongPhrase.status, 400, 'a wrong phrase is refused');
    const wrongPin = await api(baseUrl, '/api/db-tools/clear-sales', {
      method: 'POST',
      headers: owner.authHeader,
      body: { master_pin: '1111', confirmation_phrase: 'CLEAR SALES' },
    });
    assert.notEqual(wrongPin.status, 200, 'a wrong master PIN is refused');
    assert.equal(count(db, 'orders'), ordersBefore, 'nothing is deleted on refusal');

    const cleared = await api(baseUrl, '/api/db-tools/clear-sales', {
      method: 'POST',
      headers: owner.authHeader,
      body: {
        master_pin: '2468',
        confirmation_phrase: 'CLEAR SALES',
        include_customers: true,
        include_catalog: true,
      },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
    assert.ok(fs.existsSync(cleared.data.backupPath), 'a backup is written before deleting');
    for (const table of [
      'orders',
      'bills',
      'customers',
      'products',
      'categories',
      'inventory_movements',
    ]) {
      assert.equal(count(db, table), 0, `${table} is empty`);
    }
    assert.ok(count(db, 'users') >= 1, 'staff accounts are kept');
    assert.equal(validateInventoryLedgerDatabase(db), null);
  } finally {
    server.close();
    closeDatabase();
  }
});
