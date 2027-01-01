import type Database from 'better-sqlite3';
import { generateShortId, now } from '../db';
import { getOfflineModeAbortSignal, isOfflineMode } from './offline-mode';

export const WEB_MENU_URL = 'https://cantaroarte.com/carta.json';
export const WEB_MENU_MAX_BYTES = 1_000_000;
const WEB_MENU_TIMEOUT_MS = 10_000;
const SYNCED_COLLECTION = 'carta';
const MAX_PRICE = 100_000_000;
const MAX_ITEMS = 5_000;

export type WebMenuErrorCode =
  | 'offline'
  | 'offline_mode'
  | 'http'
  | 'invalid'
  | 'decision_required';

export class WebMenuError extends Error {
  constructor(
    public readonly code: WebMenuErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WebMenuError';
  }
}

export interface WebCategory {
  id: string;
  nombre: string;
  coleccion: string;
  orden: number;
}

export interface WebProduct {
  id: string;
  nombre: string;
  descripcion: string | null;
  precio: number | null;
  categoria: string;
  coleccion: string;
  orden: number;
  activo: boolean;
}

export interface WebMenu {
  version: 1;
  generado: string;
  categorias: WebCategory[];
  productos: WebProduct[];
}

export type WebMenuDecision = { action: 'create' } | { action: 'link'; productId: string };
export type WebMenuDecisions = Record<string, WebMenuDecision>;

type Candidate = { id: string; name: string };
type FieldChange = {
  field: 'name' | 'description' | 'category';
  from: string | null;
  to: string | null;
};

export interface WebMenuPlan {
  generatedAt: string;
  newCategories: { webId: string; name: string }[];
  create: { webId: string; name: string; category: string; price: number; active: boolean }[];
  link: { webId: string; productId: string; name: string; posName: string }[];
  priceFills: { webId: string; productId: string; name: string; from: number; to: number }[];
  updates: { webId: string; productId: string; name: string; changes: FieldChange[] }[];
  decisions: {
    webId: string;
    name: string;
    category: string;
    reason: 'ambiguous' | 'no_match';
    candidates: Candidate[];
  }[];
  notInWeb: { productId: string; name: string }[];
  skippedOtherCollections: number;
  totalChanges: number;
}

export interface WebMenuApplyResult {
  created: number;
  linked: number;
  updated: number;
  pricesFilled: number;
  categoriesCreated: number;
  totalChanges: number;
}

type WebSnapshot = { name: string; description: string | null; category: string };

type PosProduct = {
  id: string;
  name: string;
  description: string | null;
  price: number;
  category_id: string | null;
  web_id: string | null;
  web_synced: string | null;
};

type PosCategory = { id: string; name: string; slug: string | null; web_id: string | null };

export function normalizeMenuName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function invalid(message: string): never {
  throw new WebMenuError('invalid', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    invalid(`${label} must be a non-empty text of at most ${max} characters`);
  }
  return value.trim();
}

function requireOrder(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${label} must be a number`);
  return value;
}

export function parseWebMenu(raw: string): WebMenu {
  if (Buffer.byteLength(raw, 'utf8') > WEB_MENU_MAX_BYTES)
    invalid('carta.json is larger than 1 MB');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    invalid('carta.json is not valid JSON');
  }
  if (!isRecord(data) || data.version !== 1) invalid('carta.json version must be 1');
  if (typeof data.generado !== 'string') invalid('generado must be text');
  if (!Array.isArray(data.categorias) || !Array.isArray(data.productos)) {
    invalid('categorias and productos must be lists');
  }
  if (data.categorias.length > MAX_ITEMS || data.productos.length > MAX_ITEMS) {
    invalid('carta.json has too many entries');
  }

  const categoryIds = new Set<string>();
  const categorias = data.categorias.map((entry, index): WebCategory => {
    if (!isRecord(entry)) invalid(`categorias[${index}] must be an object`);
    const id = requireText(entry.id, `categorias[${index}].id`, 100);
    if (categoryIds.has(id)) invalid(`categoria ${id} is repeated`);
    categoryIds.add(id);
    return {
      id,
      nombre: requireText(entry.nombre, `categorias[${index}].nombre`, 200),
      coleccion: requireText(entry.coleccion, `categorias[${index}].coleccion`, 50),
      orden: requireOrder(entry.orden, `categorias[${index}].orden`),
    };
  });

  const productIds = new Set<string>();
  const productos = data.productos.map((entry, index): WebProduct => {
    if (!isRecord(entry)) invalid(`productos[${index}] must be an object`);
    const id = requireText(entry.id, `productos[${index}].id`, 100);
    if (productIds.has(id)) invalid(`producto ${id} is repeated`);
    productIds.add(id);
    const categoria = requireText(entry.categoria, `productos[${index}].categoria`, 100);
    if (!categoryIds.has(categoria))
      invalid(`producto ${id} points to unknown categoria ${categoria}`);
    const { descripcion, precio, activo } = entry;
    if (descripcion !== null && (typeof descripcion !== 'string' || descripcion.length > 2000)) {
      invalid(`producto ${id} descripcion must be text or null`);
    }
    if (
      precio !== null &&
      (typeof precio !== 'number' || !Number.isInteger(precio) || precio < 0 || precio > MAX_PRICE)
    ) {
      invalid(`producto ${id} precio must be a whole number of pesos or null`);
    }
    if (typeof activo !== 'boolean') invalid(`producto ${id} activo must be true or false`);
    return {
      id,
      nombre: requireText(entry.nombre, `productos[${index}].nombre`, 200),
      descripcion:
        typeof descripcion === 'string' && descripcion.trim() ? descripcion.trim() : null,
      precio: precio as number | null,
      categoria,
      coleccion: requireText(entry.coleccion, `productos[${index}].coleccion`, 50),
      orden: requireOrder(entry.orden, `productos[${index}].orden`),
      activo,
    };
  });

  return { version: 1, generado: data.generado, categorias, productos };
}

async function readLimited(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > WEB_MENU_MAX_BYTES) {
    invalid('carta.json is larger than 1 MB');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > WEB_MENU_MAX_BYTES) {
      await reader.cancel();
      invalid('carta.json is larger than 1 MB');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchWebMenu(fetchImpl: typeof fetch = fetch): Promise<WebMenu> {
  if (isOfflineMode()) throw new WebMenuError('offline_mode', 'Offline mode is on');
  let response: Response;
  try {
    response = await fetchImpl(WEB_MENU_URL, {
      signal: AbortSignal.any([
        AbortSignal.timeout(WEB_MENU_TIMEOUT_MS),
        getOfflineModeAbortSignal(),
      ]),
      headers: { Accept: 'application/json' },
    });
  } catch {
    throw new WebMenuError('offline', 'Could not reach the website');
  }
  if (!response.ok) throw new WebMenuError('http', `The website answered ${response.status}`);
  let raw: string;
  try {
    raw = await readLimited(response);
  } catch (error) {
    if (error instanceof WebMenuError) throw error;
    throw new WebMenuError('offline', 'The download was interrupted');
  }
  return parseWebMenu(raw);
}

function readSnapshot(value: string | null): WebSnapshot | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? (parsed as WebSnapshot) : null;
  } catch {
    return null;
  }
}

function snapshotOf(product: WebProduct): WebSnapshot {
  return { name: product.nombre, description: product.descripcion, category: product.categoria };
}

interface ResolvedPlan extends WebMenuPlan {
  categoryTargets: Map<string, { posId: string | null; webCategory: WebCategory }>;
  linkTargets: Map<string, string>;
}

function buildPlan(
  db: Database.Database,
  menu: WebMenu,
  decisions: WebMenuDecisions,
): ResolvedPlan {
  const categories = db
    .prepare('SELECT id, name, slug, web_id FROM categories WHERE deleted_at IS NULL')
    .all() as PosCategory[];
  const products = db
    .prepare(
      `SELECT id, name, description, price, category_id, web_id, web_synced
       FROM products WHERE deleted_at IS NULL`,
    )
    .all() as PosProduct[];

  const webCategories = new Map(menu.categorias.map((c) => [c.id, c]));
  const webProducts = menu.productos.filter((p) => p.coleccion === SYNCED_COLLECTION);

  const categoryTargets = new Map<string, { posId: string | null; webCategory: WebCategory }>();
  const claimedCategories = new Set(categories.filter((c) => c.web_id).map((c) => c.id));
  for (const webId of new Set(webProducts.map((p) => p.categoria))) {
    const webCategory = webCategories.get(webId)!;
    const match =
      categories.find((c) => c.web_id === webId) ??
      categories.find(
        (c) =>
          !claimedCategories.has(c.id) &&
          normalizeMenuName(c.name) === normalizeMenuName(webCategory.nombre),
      ) ??
      categories.find((c) => !claimedCategories.has(c.id) && c.slug === webId);
    if (match) claimedCategories.add(match.id);
    categoryTargets.set(webId, { posId: match?.id ?? null, webCategory });
  }

  const plan: ResolvedPlan = {
    generatedAt: menu.generado,
    newCategories: [...categoryTargets.entries()]
      .filter(([, target]) => !target.posId)
      .map(([webId, target]) => ({ webId, name: target.webCategory.nombre })),
    create: [],
    link: [],
    priceFills: [],
    updates: [],
    decisions: [],
    notInWeb: [],
    skippedOtherCollections: menu.productos.length - webProducts.length,
    totalChanges: 0,
    categoryTargets,
    linkTargets: new Map(),
  };

  const byWebId = new Map(products.filter((p) => p.web_id).map((p) => [p.web_id!, p]));
  const claimedProducts = new Set<string>();
  const categoryName = (webId: string) => webCategories.get(webId)!.nombre;

  const describeLinked = (webProduct: WebProduct, pos: PosProduct, freshLink: boolean) => {
    const previous = freshLink ? snapshotOf(webProduct) : readSnapshot(pos.web_synced);
    const changes: FieldChange[] = [];
    if ((pos.description ?? null) !== webProduct.descripcion) {
      changes.push({ field: 'description', from: pos.description, to: webProduct.descripcion });
    }
    if (previous && previous.name !== webProduct.nombre && pos.name !== webProduct.nombre) {
      changes.push({ field: 'name', from: pos.name, to: webProduct.nombre });
    }
    const targetCategory = categoryTargets.get(webProduct.categoria)!.posId;
    if (
      previous &&
      previous.category !== webProduct.categoria &&
      pos.category_id !== targetCategory
    ) {
      changes.push({
        field: 'category',
        from: pos.category_id,
        to: categoryName(webProduct.categoria),
      });
    }
    if (changes.length) {
      plan.updates.push({ webId: webProduct.id, productId: pos.id, name: pos.name, changes });
    }
    if (pos.price === 0 && webProduct.precio) {
      plan.priceFills.push({
        webId: webProduct.id,
        productId: pos.id,
        name: pos.name,
        from: 0,
        to: webProduct.precio,
      });
    }
    plan.linkTargets.set(webProduct.id, pos.id);
    claimedProducts.add(pos.id);
  };

  const pending: WebProduct[] = [];
  for (const webProduct of webProducts) {
    const linked = byWebId.get(webProduct.id);
    if (linked) describeLinked(webProduct, linked, false);
    else pending.push(webProduct);
  }

  const unclaimedInCategory = (webProduct: WebProduct) => {
    const posCategory = categoryTargets.get(webProduct.categoria)!.posId;
    return products.filter(
      (p) =>
        !p.web_id && !claimedProducts.has(p.id) && posCategory && p.category_id === posCategory,
    );
  };
  const hasExactMatch = (webProduct: WebProduct) =>
    Boolean(decisions[webProduct.id]) ||
    unclaimedInCategory(webProduct).some(
      (p) => normalizeMenuName(p.name) === normalizeMenuName(webProduct.nombre),
    );
  // Decided and same-name products claim their POS match before leftovers are offered as candidates.
  const ordered = [...pending.filter(hasExactMatch), ...pending.filter((p) => !hasExactMatch(p))];

  for (const webProduct of ordered) {
    const inCategory = unclaimedInCategory(webProduct);
    const sameName = inCategory.filter(
      (p) => normalizeMenuName(p.name) === normalizeMenuName(webProduct.nombre),
    );
    const decision = decisions[webProduct.id];
    const createEntry = () =>
      plan.create.push({
        webId: webProduct.id,
        name: webProduct.nombre,
        category: categoryName(webProduct.categoria),
        price: webProduct.precio ?? 0,
        active: webProduct.activo,
      });
    const linkTo = (pos: PosProduct) => {
      plan.link.push({
        webId: webProduct.id,
        productId: pos.id,
        name: webProduct.nombre,
        posName: pos.name,
      });
      describeLinked(webProduct, pos, true);
    };

    if (decision?.action === 'create') {
      createEntry();
      continue;
    }
    if (decision?.action === 'link') {
      const chosen = inCategory.find((p) => p.id === decision.productId);
      if (!chosen) {
        throw new WebMenuError(
          'decision_required',
          `Product ${decision.productId} cannot be linked`,
        );
      }
      linkTo(chosen);
      continue;
    }
    if (sameName.length === 1) {
      linkTo(sameName[0]);
      continue;
    }
    const reason = sameName.length > 1 ? 'ambiguous' : 'no_match';
    const candidates = (sameName.length > 1 ? sameName : inCategory).map((p) => ({
      id: p.id,
      name: p.name,
    }));
    if (reason === 'no_match' && candidates.length === 0) {
      createEntry();
      continue;
    }
    plan.decisions.push({
      webId: webProduct.id,
      name: webProduct.nombre,
      category: categoryName(webProduct.categoria),
      reason,
      candidates,
    });
    if (reason === 'no_match') createEntry();
  }

  const webIds = new Set(webProducts.map((p) => p.id));
  plan.notInWeb = products
    .filter((p) => p.web_id && !webIds.has(p.web_id))
    .map((p) => ({ productId: p.id, name: p.name }));

  plan.totalChanges =
    plan.newCategories.length +
    plan.create.length +
    plan.link.length +
    plan.priceFills.length +
    plan.updates.length;
  return plan;
}

function publicPlan(plan: ResolvedPlan): WebMenuPlan {
  const result: Partial<ResolvedPlan> = { ...plan };
  delete result.categoryTargets;
  delete result.linkTargets;
  return result as WebMenuPlan;
}

export function planWebMenuSync(db: Database.Database, menu: WebMenu): WebMenuPlan {
  return publicPlan(buildPlan(db, menu, {}));
}

export function applyWebMenuSync(
  db: Database.Database,
  menu: WebMenu,
  decisions: WebMenuDecisions,
): WebMenuApplyResult {
  return db.transaction(() => {
    const plan = buildPlan(db, menu, decisions);
    const unresolved = plan.decisions.filter(
      (d) => d.reason === 'ambiguous' && !decisions[d.webId],
    );
    if (unresolved.length) {
      throw new WebMenuError(
        'decision_required',
        `Choose what to do with: ${unresolved.map((d) => d.name).join(', ')}`,
      );
    }

    const timestamp = now();
    const categoryIds = new Map<string, string>();
    for (const [webId, target] of plan.categoryTargets) {
      if (target.posId) {
        db.prepare(
          'UPDATE categories SET web_id = ?, updated_at = ? WHERE id = ? AND web_id IS NOT ?',
        ).run(webId, timestamp, target.posId, webId);
        categoryIds.set(webId, target.posId);
        continue;
      }
      const id = generateShortId('categories');
      db.prepare(
        `INSERT INTO categories (id, name, slug, web_id, sort_order, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        id,
        target.webCategory.nombre,
        webId,
        webId,
        target.webCategory.orden,
        timestamp,
        timestamp,
      );
      categoryIds.set(webId, id);
    }

    const webProducts = new Map(menu.productos.map((p) => [p.id, p]));
    const updatesByProduct = new Map(plan.updates.map((u) => [u.productId, u]));
    let updated = 0;
    for (const [webId, productId] of plan.linkTargets) {
      const webProduct = webProducts.get(webId)!;
      const update = updatesByProduct.get(productId);
      const fields = new Set(update?.changes.map((c) => c.field));
      const snapshot = JSON.stringify(snapshotOf(webProduct));
      const current = db
        .prepare('SELECT web_id, web_synced FROM products WHERE id = ?')
        .get(productId) as { web_id: string | null; web_synced: string | null };
      if (!fields.size && current.web_id === webId && current.web_synced === snapshot) continue;
      db.prepare(
        `UPDATE products SET
           web_id = ?,
           web_synced = ?,
           name = CASE WHEN ? THEN ? ELSE name END,
           description = CASE WHEN ? THEN ? ELSE description END,
           category_id = CASE WHEN ? THEN ? ELSE category_id END,
           updated_at = ?
         WHERE id = ?`,
      ).run(
        webId,
        snapshot,
        fields.has('name') ? 1 : 0,
        webProduct.nombre,
        fields.has('description') ? 1 : 0,
        webProduct.descripcion,
        fields.has('category') ? 1 : 0,
        categoryIds.get(webProduct.categoria),
        timestamp,
        productId,
      );
      if (fields.size) updated++;
    }

    for (const fill of plan.priceFills) {
      db.prepare('UPDATE products SET price = ?, updated_at = ? WHERE id = ? AND price = 0').run(
        fill.to,
        timestamp,
        fill.productId,
      );
    }

    for (const entry of plan.create) {
      const webProduct = webProducts.get(entry.webId)!;
      db.prepare(
        `INSERT INTO products (id, category_id, name, description, price, cost, track_inventory,
           is_active, sort_order, web_id, web_synced, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
      ).run(
        generateShortId('products'),
        categoryIds.get(webProduct.categoria),
        webProduct.nombre,
        webProduct.descripcion,
        webProduct.precio ?? 0,
        webProduct.activo ? 1 : 0,
        webProduct.orden,
        webProduct.id,
        JSON.stringify(snapshotOf(webProduct)),
        timestamp,
        timestamp,
      );
    }

    const result: WebMenuApplyResult = {
      created: plan.create.length,
      linked: plan.link.length,
      updated,
      pricesFilled: plan.priceFills.length,
      categoriesCreated: plan.newCategories.length,
      totalChanges: 0,
    };
    result.totalChanges =
      result.created +
      result.linked +
      result.updated +
      result.pricesFilled +
      result.categoriesCreated;
    return result;
  })();
}
