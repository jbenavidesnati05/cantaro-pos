import type Database from 'better-sqlite3';
import { createBackupUnlocked, getDatabase, now, withDatabaseMaintenanceLock } from '../db';

export interface ClearSalesOptions {
  includeCustomers: boolean;
  includeCatalog: boolean;
}

export interface ClearSalesResult {
  backupPath: string;
  deleted: {
    orders: number;
    bills: number;
    refunds: number;
    cashSessions: number;
    expenses: number;
    customers: number;
    products: number;
    categories: number;
  };
  restoredStockPools: number;
}

type Db = Database.Database;

const SALE_INVENTORY_TYPES = "('sale', 'cancel_restore')";
const SALE_SUPPLY_TYPES = "('recipe_depletion', 'recipe_restore')";

function tableExists(db: Db, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

function count(db: Db, table: string): number {
  if (!tableExists(db, table)) return 0;
  return Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);
}

function run(db: Db, sql: string, table: string): void {
  if (tableExists(db, table)) db.prepare(sql).run();
}

/**
 * Removes sale-driven ledger rows while keeping every pool's ledger chain valid:
 * later rows' stock_after and the pool's current stock are raised by what the
 * removed rows had taken out.
 */
function reverseSaleInventory(db: Db): number {
  const removed = db
    .prepare(
      `SELECT id, product_id, variant_id, addon_id, quantity_delta
       FROM inventory_movements WHERE movement_type IN ${SALE_INVENTORY_TYPES} ORDER BY id`,
    )
    .all() as {
    id: number;
    product_id: string | null;
    variant_id: string | null;
    addon_id: string | null;
    quantity_delta: number;
  }[];
  if (removed.length === 0) return 0;

  const pools = new Map<
    string,
    {
      productId: string | null;
      variantId: string | null;
      addonId: string | null;
      rows: typeof removed;
    }
  >();
  for (const row of removed) {
    const key = `${row.product_id ?? ''}|${row.variant_id ?? ''}|${row.addon_id ?? ''}`;
    const pool = pools.get(key) ?? {
      productId: row.product_id,
      variantId: row.variant_id,
      addonId: row.addon_id,
      rows: [],
    };
    pool.rows.push(row);
    pools.set(key, pool);
  }

  db.prepare(
    `DELETE FROM inventory_movements WHERE movement_type IN ${SALE_INVENTORY_TYPES}`,
  ).run();

  const updatedAt = now();
  for (const pool of pools.values()) {
    const poolFilter = pool.addonId
      ? { sql: 'product_id IS NULL AND addon_id = ?', args: [pool.addonId] }
      : pool.variantId
        ? {
            sql: 'product_id = ? AND variant_id = ? AND addon_id IS NULL',
            args: [pool.productId, pool.variantId],
          }
        : {
            sql: 'product_id = ? AND variant_id IS NULL AND addon_id IS NULL',
            args: [pool.productId],
          };
    const remaining = db
      .prepare(
        `SELECT id, stock_after FROM inventory_movements WHERE ${poolFilter.sql} ORDER BY id`,
      )
      .all(...poolFilter.args) as { id: number; stock_after: number }[];
    const updateRow = db.prepare('UPDATE inventory_movements SET stock_after = ? WHERE id = ?');
    let removedIndex = 0;
    let removedSoFar = 0;
    for (const row of remaining) {
      while (removedIndex < pool.rows.length && pool.rows[removedIndex].id < row.id) {
        removedSoFar += Number(pool.rows[removedIndex].quantity_delta);
        removedIndex += 1;
      }
      if (removedSoFar !== 0)
        updateRow.run(roundStock(Number(row.stock_after) - removedSoFar), row.id);
    }
    const totalRemoved = pool.rows.reduce((sum, row) => sum + Number(row.quantity_delta), 0);
    const target = pool.addonId
      ? { table: 'addons', where: 'id = ?', args: [pool.addonId] }
      : pool.variantId
        ? { table: 'product_variants', where: 'id = ?', args: [pool.variantId] }
        : { table: 'products', where: 'id = ?', args: [pool.productId] };
    const current = db
      .prepare(`SELECT stock_quantity FROM ${target.table} WHERE ${target.where}`)
      .get(...target.args) as { stock_quantity: number | null } | undefined;
    if (!current) continue;
    db.prepare(
      `UPDATE ${target.table} SET stock_quantity = ?, updated_at = ? WHERE ${target.where}`,
    ).run(
      roundStock(Number(current.stock_quantity ?? 0) - totalRemoved),
      updatedAt,
      ...target.args,
    );
  }
  return pools.size;
}

function reverseSaleSupplies(db: Db): void {
  if (!tableExists(db, 'supply_movements')) return;
  const removed = db
    .prepare(
      `SELECT id, supply_id, quantity_delta FROM supply_movements
       WHERE movement_type IN ${SALE_SUPPLY_TYPES} ORDER BY id`,
    )
    .all() as { id: number; supply_id: string; quantity_delta: number }[];
  if (removed.length === 0) return;
  const bySupply = new Map<string, typeof removed>();
  for (const row of removed)
    bySupply.set(row.supply_id, [...(bySupply.get(row.supply_id) ?? []), row]);
  db.prepare(`DELETE FROM supply_movements WHERE movement_type IN ${SALE_SUPPLY_TYPES}`).run();
  const updatedAt = now();
  for (const [supplyId, rows] of bySupply) {
    const remaining = db
      .prepare('SELECT id, stock_after FROM supply_movements WHERE supply_id = ? ORDER BY id')
      .all(supplyId) as { id: number; stock_after: number }[];
    let removedIndex = 0;
    let removedSoFar = 0;
    for (const row of remaining) {
      while (removedIndex < rows.length && rows[removedIndex].id < row.id) {
        removedSoFar += Number(rows[removedIndex].quantity_delta);
        removedIndex += 1;
      }
      if (removedSoFar !== 0) {
        db.prepare('UPDATE supply_movements SET stock_after = ? WHERE id = ?').run(
          roundStock(Number(row.stock_after) - removedSoFar),
          row.id,
        );
      }
    }
    const totalRemoved = rows.reduce((sum, row) => sum + Number(row.quantity_delta), 0);
    db.prepare(
      'UPDATE supplies SET stock_quantity = ROUND(COALESCE(stock_quantity, 0) - ?, 6), updated_at = ? WHERE id = ?',
    ).run(totalRemoved, updatedAt, supplyId);
  }
}

function roundStock(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function foreignKeyViolations(db: Db): Set<string> {
  const rows = db.prepare('PRAGMA foreign_key_check').all() as {
    table: string;
    rowid: number | null;
    parent: string;
  }[];
  return new Set(rows.map((row) => `${row.table}:${row.rowid}:${row.parent}`));
}

export function clearSalesData(
  db: Db,
  options: ClearSalesOptions,
): Omit<ClearSalesResult, 'backupPath'> {
  return db.transaction(() => {
    const baselineViolations = foreignKeyViolations(db);
    const deleted = {
      orders: count(db, 'orders'),
      bills: count(db, 'bills'),
      refunds: count(db, 'refunds'),
      cashSessions: count(db, 'cash_sessions'),
      expenses: count(db, 'expenses'),
      customers: options.includeCustomers ? count(db, 'customers') : 0,
      products: options.includeCatalog ? count(db, 'products') : 0,
      categories: options.includeCatalog ? count(db, 'categories') : 0,
    };

    const restoredStockPools = options.includeCatalog ? 0 : reverseSaleInventory(db);
    if (!options.includeCatalog) reverseSaleSupplies(db);

    run(
      db,
      `DELETE FROM whatsapp_messages WHERE bill_id IS NOT NULL OR cash_closure_id IS NOT NULL${
        options.includeCustomers ? ' OR customer_id IS NOT NULL' : ''
      }`,
      'whatsapp_messages',
    );
    for (const table of [
      'print_logs',
      'refunds',
      'loyalty_ledger',
      'bill_items',
      'bills',
      'order_audit_log',
      'order_item_addons',
      'order_items',
      'orders',
      'held_orders',
      'order_idempotency',
      'payment_idempotency',
      'refund_idempotency',
      'payment_transaction_ref_conflicts',
      'payment_transaction_refs',
      'expense_payments',
      'expense_mutations',
      'expenses',
      'cash_drawer_movements',
      'cash_sessions',
      'cash_closures',
      'sequences',
    ]) {
      run(db, `DELETE FROM ${table}`, table);
    }
    run(db, "DELETE FROM cloud_sync_outbox WHERE entity_type = 'order'", 'cloud_sync_outbox');
    run(
      db,
      `UPDATE tables SET status = 'available', updated_at = '${now()}' WHERE status = 'occupied'`,
      'tables',
    );

    if (options.includeCustomers) run(db, 'DELETE FROM customers', 'customers');

    if (options.includeCatalog) {
      for (const table of [
        'inventory_movements',
        'supply_movements',
        'recipe_items',
        'recipes',
        'supplies',
        'product_variants',
        'addon_group_product',
        'category_addon_groups',
        'addons',
        'addon_groups',
        'products',
        'categories',
      ]) {
        run(db, `DELETE FROM ${table}`, table);
      }
    }

    const newViolations = [...foreignKeyViolations(db)].filter(
      (key) => !baselineViolations.has(key),
    );
    if (newViolations.length > 0) {
      throw new Error(
        `Clearing sales would leave broken references: ${newViolations.slice(0, 5).join(', ')}`,
      );
    }
    return { deleted, restoredStockPools };
  })();
}

export function clearSalesWithBackup(
  options: ClearSalesOptions,
  signal?: AbortSignal,
): Promise<ClearSalesResult> {
  return withDatabaseMaintenanceLock(async (maintenanceSignal) => {
    const { path: backupPath } = await createBackupUnlocked(undefined, maintenanceSignal);
    const result = clearSalesData(getDatabase(), options);
    return { backupPath, ...result };
  }, signal);
}
