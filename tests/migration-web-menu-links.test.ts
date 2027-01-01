/**
 * Web menu link columns: upgrade from the previous schema version and fresh schema.
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-web-menu-links-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initDatabase,
  getDatabase,
  getCurrentSchemaVersion,
  MIGRATIONS,
  closeDatabase,
  now,
} = require('../main/db');
const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');

const columns = (table: string) =>
  (getDatabase().prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name);

function assertUniqueWebIds() {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO categories (id, name, created_at, updated_at) VALUES ('c-web', 'Web', ?, ?)`,
  ).run(now(), now());
  const insert = db.prepare(
    `INSERT INTO products (id, category_id, name, price, web_id, created_at, updated_at)
     VALUES (?, 'c-web', ?, 0, ?, ?, ?)`,
  );
  insert.run('w1', 'Uno', 'cafe-negro', now(), now());
  insert.run('w2', 'Dos', null, now(), now());
  insert.run('w3', 'Tres', null, now(), now());
  let rejected = false;
  try {
    insert.run('w4', 'Cuatro', 'cafe-negro', now(), now());
  } catch {
    rejected = true;
  }
  assertOrThrow(rejected, 'a web id links to one product only; many products may have none');
}

function main() {
  const originalMigrations = MIGRATIONS.slice();
  const target = originalMigrations.find((m: any) => m.name === 'add_web_menu_links');
  assertOrThrow(Boolean(target), 'migration add_web_menu_links is registered');

  MIGRATIONS.length = 0;
  MIGRATIONS.push(...originalMigrations.filter((m: any) => m.version < target.version));
  initDatabase();
  const db = getDatabase();
  assertEqualOrThrow(getCurrentSchemaVersion(), target.version - 1, 'setup: one version before');

  db.exec(`
    DROP INDEX IF EXISTS idx_products_web_id;
    DROP INDEX IF EXISTS idx_categories_web_id;
    ALTER TABLE products DROP COLUMN web_synced;
    ALTER TABLE products DROP COLUMN web_id;
    ALTER TABLE categories DROP COLUMN web_id;
  `);
  db.prepare(
    `INSERT INTO categories (id, name, created_at, updated_at) VALUES ('c-old', 'Café', ?, ?)`,
  ).run(now(), now());
  db.prepare(
    `INSERT INTO products (id, category_id, name, price, cost, stock_quantity, created_at, updated_at)
     VALUES ('p-old', 'c-old', 'Café negro', 3500, 900, 12, ?, ?)`,
  ).run(now(), now());
  assertOrThrow(!columns('products').includes('web_id'), 'setup: legacy products lack web_id');

  MIGRATIONS.length = 0;
  MIGRATIONS.push(...originalMigrations);
  for (const migration of originalMigrations) {
    if (migration.version <= getCurrentSchemaVersion()) continue;
    db.transaction(() => {
      migration.up();
      db.pragma(`user_version = ${migration.version}`);
    })();
  }

  assertOrThrow(columns('products').includes('web_id'), 'upgrade adds products.web_id');
  assertOrThrow(columns('products').includes('web_synced'), 'upgrade adds products.web_synced');
  assertOrThrow(columns('categories').includes('web_id'), 'upgrade adds categories.web_id');
  const legacy = db.prepare("SELECT * FROM products WHERE id = 'p-old'").get() as any;
  assertEqualOrThrow(legacy.web_id, null, 'existing products start unlinked');
  assertEqualOrThrow(legacy.price, 3500, 'existing price survives');
  assertEqualOrThrow(legacy.cost, 900, 'existing cost survives');
  assertEqualOrThrow(legacy.stock_quantity, 12, 'existing stock survives');
  target.up();
  assertUniqueWebIds();
  closeDatabase();

  fs.rmSync(testDir, { recursive: true, force: true });
  fs.mkdirSync(testDir, { recursive: true });
  initDatabase();
  assertOrThrow(columns('products').includes('web_id'), 'fresh database has products.web_id');
  assertOrThrow(columns('categories').includes('web_id'), 'fresh database has categories.web_id');
  assertUniqueWebIds();
  closeDatabase();
  fs.rmSync(testDir, { recursive: true, force: true });
  console.log('web menu link migration: all checks passed');
}

main();
