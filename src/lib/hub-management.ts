import 'server-only';

import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { platformPrisma } from '@/lib/prisma-core';
import { hashPassword } from '@/lib/auth';
import { SAAS_FEATURE_KEYS, isSaasFeatureKey } from '@/lib/feature-catalog';
import { clearTenantResolutionCache, normalizeHostname } from '@/lib/tenant-context';
import { HUB_OPERATIONS, HubError, permittedOperations, type HubOperation } from './hub-http';

const LIMITS = ['maxProperties', 'maxGarages', 'maxUsers', 'maxPublications'] as const;
const STATES = ['ACTIVE', 'TRIAL', 'PAST_DUE', 'SUSPENDED', 'CANCELED'] as const;
const PAYMENT_STATES = ['PENDING', 'PAID', 'OVERDUE', 'REFUNDED', 'VOID'] as const;
const RESERVED_SLUGS = new Set([
  'admin', 'superadmin', 'api', 'app', 'dashboard', 'portal', 'status', 'health',
  'mail', 'cdn', 'www', 'hub', 'proxy', 'portainer', 'nanoapps', 'nanolabs',
  'onlyfood', 'onlypadel', 'onlycars', 'onlyerp', 'onlyshop', 'onlymarket', 'onlymob',
]);

let hubSchemaReady = false;
async function ensureHubSchema() {
  if (hubSchemaReady) return;
  await platformPrisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS HubPlanMeta (
      planId VARCHAR(191) PRIMARY KEY,
      modules TEXT NOT NULL,
      updatedAt DATETIME(3) NOT NULL
    )
  `);
  await platformPrisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS HubPaymentMeta (
      paymentId VARCHAR(191) PRIMARY KEY,
      method VARCHAR(80) NOT NULL DEFAULT 'Transferencia',
      periodStart DATETIME(3) NULL,
      periodEnd DATETIME(3) NULL,
      dueAt DATETIME(3) NULL,
      paidAt DATETIME(3) NULL,
      hubStatus VARCHAR(32) NOT NULL DEFAULT 'PAID'
    )
  `);
  await platformPrisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS HubCommand (
      id VARCHAR(191) PRIMARY KEY,
      fingerprint VARCHAR(64) NOT NULL,
      actor VARCHAR(120) NOT NULL,
      operation VARCHAR(64) NOT NULL,
      tenantId VARCHAR(191) NULL,
      entityId VARCHAR(191) NULL,
      result LONGTEXT NOT NULL,
      createdAt DATETIME(3) NOT NULL
    )
  `);
  hubSchemaReady = true;
}

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const text = (v: unknown, min = 1, max = 180) => {
  if (typeof v !== 'string') throw new HubError(400, 'INVALID_INPUT', 'Texto requerido.');
  const s = v.trim();
  if (s.length < min || s.length > max) throw new HubError(400, 'INVALID_INPUT', 'Longitud inválida.');
  return s;
};
const isoDate = (v: unknown, label: string) => {
  const ts = Date.parse(String(v || ''));
  if (!Number.isFinite(ts)) throw new HubError(422, 'INVALID_PERIOD', `Fecha inválida en ${label}.`);
  return new Date(ts);
};

function toDbPaymentStatus(status: string): 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED' | 'VOID' {
  if (status === 'OVERDUE') return 'FAILED';
  if (status === 'PENDING' || status === 'PAID' || status === 'REFUNDED' || status === 'VOID') return status;
  throw new HubError(400, 'INVALID_INPUT', 'Estado de pago inválido.');
}

function toDbTenantStatus(status: string): 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED' {
  if (status === 'ACTIVE' || status === 'TRIAL') return 'ACTIVE';
  if (status === 'CANCELED') return 'ARCHIVED';
  return 'SUSPENDED';
}

async function getPlanModulesMap(tx: Prisma.TransactionClient | typeof platformPrisma, planIds: string[]) {
  const defaultMods = Object.fromEntries(SAAS_FEATURE_KEYS.map((k) => [k, true])) as Record<string, boolean>;
  const map = new Map<string, Record<string, boolean>>();
  for (const id of planIds) map.set(id, { ...defaultMods });
  if (planIds.length === 0) return map;
  const rows = await tx.$queryRaw<Array<{ planId: string; modules: string }>>`SELECT planId, modules FROM HubPlanMeta`;
  for (const r of rows) {
    if (map.has(r.planId)) {
      try {
        map.set(r.planId, { ...defaultMods, ...(JSON.parse(r.modules) as Record<string, boolean>) });
      } catch {
        // Keep defaults
      }
    }
  }
  return map;
}

function shapePlan(
  p: {
    id: string; code: string; name: string; description: string | null; priceMonthly: unknown;
    maxProperties: number; maxGarages: number; maxUsers: number; maxPublications: number; isActive: boolean;
  },
  mods: Record<string, boolean>
) {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    description: p.description || '',
    priceCents: Math.round(Number(p.priceMonthly) * 100),
    currency: 'ARS',
    active: p.isActive,
    modules: Object.fromEntries(SAAS_FEATURE_KEYS.map((k) => [k, mods[k] ?? true])),
    limits: {
      maxProperties: p.maxProperties,
      maxGarages: p.maxGarages,
      maxUsers: p.maxUsers,
      maxPublications: p.maxPublications,
    },
    version: digest({ p: { ...p, priceMonthly: String(p.priceMonthly) }, mods }),
  };
}

async function readDetail(tx: Prisma.TransactionClient, tenantId: string) {
  const t = await tx.tenant.findUnique({
    where: { id: tenantId },
    include: {
      domains: { orderBy: { hostname: 'asc' } },
      subscriptions: { orderBy: { createdAt: 'desc' }, take: 1, include: { plan: true } },
      featureOverrides: { orderBy: { featureKey: 'asc' } },
      users: { where: { role: 'ADMIN' }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, email: true, role: true, isActive: true, updatedAt: true } },
      saasPayments: { orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }], take: 100 },
      _count: { select: { properties: true, propertyLeases: true, users: true } },
    },
  });
  if (!t) throw new HubError(404, 'NOT_FOUND', 'Inmobiliaria inexistente.');
  const sub = t.subscriptions[0] || null;
  const plan = sub?.plan || null;
  const modsMap = plan ? await getPlanModulesMap(tx, [plan.id]) : new Map<string, Record<string, boolean>>();
  const planMods = plan ? modsMap.get(plan.id) || {} : {};
  const ovMap = new Map(t.featureOverrides.map((f) => [f.featureKey, f.enabled]));

  const modules: Record<string, { enabled: boolean | number; override: boolean | number | null }> = {};
  for (const k of SAAS_FEATURE_KEYS) {
    const ov = ovMap.get(k);
    modules[k] = { enabled: ov ?? planMods[k] ?? true, override: ov ?? null };
  }
  modules.maxProperties = { enabled: plan?.maxProperties ?? 50, override: null };
  modules.maxGarages = { enabled: plan?.maxGarages ?? 10, override: null };
  modules.maxUsers = { enabled: plan?.maxUsers ?? 5, override: null };
  modules.maxPublications = { enabled: plan?.maxPublications ?? 50, override: null };

  const payMetaRows = await tx.$queryRaw<Array<{
    paymentId: string; method: string; periodStart: Date | null; periodEnd: Date | null; dueAt: Date | null; paidAt: Date | null; hubStatus: string;
  }>>`SELECT * FROM HubPaymentMeta`;
  const payMetaMap = new Map(payMetaRows.map((m) => [m.paymentId, m]));

  const status = (
    t.status === 'ARCHIVED' ? 'CANCELED' : t.status === 'SUSPENDED' ? (sub?.status === 'PAST_DUE' ? 'PAST_DUE' : 'SUSPENDED') : sub?.status || 'ACTIVE'
  ) as 'ACTIVE' | 'TRIAL' | 'SUSPENDED' | 'CANCELED' | 'PAST_DUE';

  const now = new Date();
  const operational =
    t.status === 'ACTIVE' &&
    (!sub || (sub.status === 'ACTIVE' && sub.currentPeriodEnd > now) || (sub.status === 'TRIAL' && !!sub.trialEndsAt && sub.trialEndsAt > now));

  const version = digest({
    id: t.id, name: t.name, status: t.status, updatedAt: t.updatedAt,
    cuit: t.cuit, phone: t.phone, address: t.address,
    sub: sub ? { id: sub.id, status: sub.status, planId: sub.planId, start: sub.currentPeriodStart, end: sub.currentPeriodEnd, trialEndsAt: sub.trialEndsAt } : null,
    ov: t.featureOverrides.map((f) => [f.featureKey, f.enabled]),
    domains: t.domains.map((d) => [d.id, d.hostname, d.isPrimary]),
    payments: t.saasPayments.map((p) => [p.id, p.status, payMetaMap.get(p.id)?.hubStatus]),
    users: t.users.map((u) => [u.id, u.email, u.isActive, u.updatedAt]),
  });

  return {
    id: t.id,
    name: t.name,
    slug: t.slug,
    status,
    version,
    contact: { phone: t.phone, address: t.address, cuit: t.cuit },
    access: { enabled: operational, reason: operational ? null : 'Inmobiliaria suspendida o vencida' },
    domains: t.domains.map((d) => ({ hostname: d.hostname, primary: d.isPrimary, custom: !d.hostname.endsWith('.nanoapps.ar'), verified: !!d.verifiedAt })),
    plan: plan ? shapePlan(plan, planMods) : null,
    subscription: sub
      ? {
          id: sub.id,
          planId: sub.planId,
          status: sub.status,
          start: sub.currentPeriodStart.toISOString(),
          end: sub.currentPeriodEnd.toISOString(),
          trialEndsAt: sub.trialEndsAt?.toISOString() || null,
          provider: 'MANUAL',
        }
      : null,
    modules,
    admins: t.users.map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, active: u.isActive })),
    usage: { properties: t._count.properties, leases: t._count.propertyLeases, users: t._count.users },
    payments: t.saasPayments.map((p) => {
      const m = payMetaMap.get(p.id);
      const hubStatus = m?.hubStatus || (p.status === 'FAILED' ? 'OVERDUE' : p.status);
      return {
        id: p.id,
        amountCents: Math.round(Number(p.amount) * 100),
        currency: p.currency,
        method: m?.method || 'Transferencia',
        reference: p.reference,
        status: hubStatus,
        notes: p.notes || '',
        dueAt: m?.dueAt ? new Date(m.dueAt).toISOString() : null,
        paidAt: m?.paidAt ? new Date(m.paidAt).toISOString() : p.status === 'PAID' ? p.paymentDate.toISOString() : null,
        start: (m?.periodStart ? new Date(m.periodStart) : p.paymentDate).toISOString(),
        end: (m?.periodEnd ? new Date(m.periodEnd) : p.paymentDate).toISOString(),
        createdAt: p.createdAt.toISOString(),
      };
    }),
  };
}

export async function readTenantsSummary(offset: number) {
  await ensureHubSchema();
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new HubError(400, 'INVALID_INPUT', 'Offset inválido.');
  const baseDomain = process.env.TENANT_BASE_DOMAIN || 'nanoapps.ar';
  const rows = await platformPrisma.tenant.findMany({
    skip: offset,
    take: 101,
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    include: {
      domains: { where: { isPrimary: true }, take: 1 },
      subscriptions: { orderBy: { createdAt: 'desc' }, take: 1, include: { plan: true } },
      featureOverrides: true,
      _count: { select: { properties: true } },
    },
  });
  const planIds = Array.from(new Set(rows.map((r) => r.subscriptions[0]?.planId).filter((x): x is string => Boolean(x))));
  const modsMap = await getPlanModulesMap(platformPrisma, planIds);
  const now = new Date();
  return {
    tenants: rows.slice(0, 100).map((t) => {
      const sub = t.subscriptions[0] || null;
      const baseMods = sub?.planId ? modsMap.get(sub.planId) || {} : {};
      const modules: Record<string, boolean> = Object.fromEntries(SAAS_FEATURE_KEYS.map((k) => [k, baseMods[k] ?? true]));
      for (const f of t.featureOverrides) modules[f.featureKey] = f.enabled;
      const expired = !!sub && ((sub.status === 'ACTIVE' && sub.currentPeriodEnd <= now) || (sub.status === 'TRIAL' && !!sub.trialEndsAt && sub.trialEndsAt <= now));
      const status = t.status === 'ARCHIVED' ? 'CANCELED' : t.status !== 'ACTIVE' || expired ? 'SUSPENDED' : sub?.status === 'TRIAL' ? 'TRIAL' : 'ACTIVE';
      return {
        id: t.id,
        slug: t.slug,
        name: t.name,
        domain: t.domains[0]?.hostname || `${t.slug}.${baseDomain}`,
        status,
        rawStatus: t.status,
        createdAt: t.createdAt.toISOString(),
        plan: sub?.plan.name || 'Sin plan',
        planExpiresAt: (sub?.status === 'TRIAL' ? sub.trialEndsAt : sub?.currentPeriodEnd)?.toISOString() ?? null,
        modules,
        metrics: { totalRecords: t._count.properties, recordLabel: 'propiedades', available: true },
      };
    }),
    nextOffset: rows.length > 100 ? offset + 100 : null,
  };
}

export async function readManagementResource(resource: string, url: URL) {
  await ensureHubSchema();
  const offset = Number(url.searchParams.get('offset') || '0');
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new HubError(400, 'OFFSET', 'Offset inválido.');
  if (resource === 'catalog') {
    return {
      operations: permittedOperations(),
      modules: [...SAAS_FEATURE_KEYS],
      limits: [...LIMITS],
      optionalLimits: [...LIMITS],
      currency: 'ARS',
      destructiveDelete: false,
      immutableSlug: true,
      statuses: [...STATES],
      tenantFields: ['phone', 'address', 'cuit'],
      trialDates: true,
      paymentLifecycle: true,
      domainManagement: true,
    };
  }
  if (resource === 'plans') {
    const rows = await platformPrisma.plan.findMany({ orderBy: { priceMonthly: 'asc' }, skip: offset, take: 101 });
    const modsMap = await getPlanModulesMap(platformPrisma, rows.map((r) => r.id));
    return { items: rows.slice(0, 100).map((p) => shapePlan(p, modsMap.get(p.id) || {})), nextOffset: rows.length > 100 ? offset + 100 : null };
  }
  const tenantId = url.searchParams.get('tenantId') || undefined;
  if (resource === 'audit') {
    const rows = await platformPrisma.auditLog.findMany({
      where: tenantId ? { tenantId } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: 101,
    });
    return {
      items: rows.slice(0, 100).map((r) => {
        const meta = r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? (r.metadata as Record<string, unknown>) : {};
        return {
          id: r.id,
          tenantId: r.tenantId,
          actor: typeof meta.actor === 'string' ? meta.actor : 'Plataforma',
          action: r.action,
          entity: r.entityType,
          entityId: r.entityId,
          result: 'success',
          createdAt: r.createdAt.toISOString(),
        };
      }),
      nextOffset: rows.length > 100 ? offset + 100 : null,
    };
  }
  if (resource === 'tenant' && tenantId) {
    return platformPrisma.$transaction((tx) => readDetail(tx, tenantId));
  }
  throw new HubError(400, 'RESOURCE', 'Recurso inválido.');
}

export async function executeManagementCommand(
  cmd: { requestId: string; actor: string; operation: HubOperation; input: Record<string, unknown> },
  body: string,
  key: string
) {
  await ensureHubSchema();
  if (!/^[a-f0-9-]{36}$/i.test(cmd.requestId) || !HUB_OPERATIONS.includes(cmd.operation)) {
    throw new HubError(400, 'COMMAND', 'Comando inválido.');
  }
  const fp = createHmac('sha256', key).update(body).digest('hex');
  const prior = await platformPrisma.$queryRaw<Array<{ fingerprint: string; result: string }>>`
    SELECT fingerprint, result FROM HubCommand WHERE id=${cmd.requestId} LIMIT 1
  `;
  if (prior[0]) {
    if (prior[0].fingerprint !== fp) throw new HubError(409, 'IDEMPOTENCY_CONFLICT', 'Identificador reutilizado.');
    return JSON.parse(prior[0].result);
  }

  const out = await platformPrisma.$transaction(async (tx) => {
    const i = cmd.input;
    const op = cmd.operation;
    let tenantId: string | null = typeof i.tenantId === 'string' ? i.tenantId : null;
    let entityId: string | null = tenantId;
    let result: Record<string, unknown> = {};

    const before = tenantId ? await readDetail(tx, tenantId) : null;
    if (before && typeof i.version === 'string' && i.version !== before.version) {
      throw new HubError(409, 'STALE_VERSION', 'Los datos cambiaron. Actualizá la ficha antes de guardar.');
    }

    switch (op) {
      case 'plan.create':
      case 'plan.update': {
        const isUpdate = op === 'plan.update';
        const name = text(i.name, 2, 120);
        const description = typeof i.description === 'string' ? i.description.trim().slice(0, 1000) || null : null;
        const priceMonthly = Number(i.priceCents ?? 0) / 100;
        const isActive = Boolean(i.active);
        const mods = (typeof i.modules === 'object' && i.modules ? i.modules : {}) as Record<string, boolean>;
        const lims = (typeof i.limits === 'object' && i.limits ? i.limits : {}) as Record<string, number>;
        const dataLimits = {
          maxProperties: Number(lims.maxProperties || 50),
          maxGarages: Number(lims.maxGarages || 10),
          maxUsers: Number(lims.maxUsers || 5),
          maxPublications: Number(lims.maxPublications || 50),
        };
        let plan;
        if (isUpdate) {
          const planId = text(i.planId);
          const existing = await tx.plan.findUnique({ where: { id: planId } });
          if (!existing) throw new HubError(404, 'NOT_FOUND', 'Plan inexistente.');
          const curMods = (await getPlanModulesMap(tx, [planId])).get(planId) || {};
          if (i.version !== shapePlan(existing, curMods).version) throw new HubError(409, 'STALE_VERSION', 'El plan cambió.');
          plan = await tx.plan.update({ where: { id: planId }, data: { name, description, priceMonthly, isActive, ...dataLimits } });
        } else {
          const code = text(i.code, 2, 60).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
          plan = await tx.plan.create({ data: { code, name, description, priceMonthly, isActive, ...dataLimits } });
        }
        const cleanMods = JSON.stringify(Object.fromEntries(SAAS_FEATURE_KEYS.map((k) => [k, Boolean(mods[k])])));
        await tx.$executeRaw`
          INSERT INTO HubPlanMeta(planId, modules, updatedAt) VALUES(${plan.id}, ${cleanMods}, NOW(3))
          ON DUPLICATE KEY UPDATE modules=VALUES(modules), updatedAt=VALUES(updatedAt)
        `;
        entityId = plan.id;
        result = { planId: plan.id };
        break;
      }

      case 'tenant.create': {
        const name = text(i.name, 2, 160);
        const slug = text(i.slug, 2, 80).toLowerCase();
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || RESERVED_SLUGS.has(slug)) {
          throw new HubError(422, 'RESERVED_SLUG', 'Subdominio inválido o reservado.');
        }
        const planId = text(i.planId);
        const ownerName = text(i.ownerName, 2, 120);
        const ownerEmail = text(i.ownerEmail, 5, 120).toLowerCase();
        const password = text(i.password, 12, 128);
        const status = i.status === 'TRIAL' ? 'TRIAL' : 'ACTIVE';
        const start = isoDate(i.start, 'inicio');
        const end = isoDate(i.end, 'vencimiento');
        if (end <= start || end <= new Date()) throw new HubError(422, 'INVALID_PERIOD', 'Período inválido.');

        const plan = await tx.plan.findUnique({ where: { id: planId } });
        if (!plan || !plan.isActive) throw new HubError(422, 'PLAN', 'Plan inexistente o inactivo.');
        const hostname = normalizeHostname(`${slug}.${process.env.TENANT_BASE_DOMAIN || 'nanoapps.ar'}`);
        const created = await tx.tenant.create({ data: { name, slug, status: 'ACTIVE' } });
        await tx.tenantDomain.create({ data: { tenantId: created.id, hostname, isPrimary: true, verifiedAt: new Date() } });
        await tx.tenantSubscription.create({
          data: { tenantId: created.id, planId: plan.id, status, currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt: status === 'TRIAL' ? end : null },
        });
        await tx.user.create({
          data: { tenantId: created.id, name: ownerName, email: ownerEmail, passwordHash: await hashPassword(password), role: 'ADMIN', isActive: true },
        });
        tenantId = created.id;
        entityId = created.id;
        result = { tenantId: created.id };
        break;
      }

      case 'tenant.update': {
        const name = text(i.name, 2, 160);
        await tx.tenant.update({
          where: { id: tenantId! },
          data: {
            name,
            ...(Object.hasOwn(i, 'phone') ? { phone: i.phone ? String(i.phone).slice(0, 50) : null } : {}),
            ...(Object.hasOwn(i, 'address') ? { address: i.address ? String(i.address).slice(0, 255) : null } : {}),
            ...(Object.hasOwn(i, 'cuit') ? { cuit: i.cuit ? String(i.cuit).slice(0, 30) : null } : {}),
          },
        });
        result = { tenantId, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'tenant.status': {
        const status = text(i.status) as (typeof STATES)[number];
        if (!STATES.includes(status)) throw new HubError(400, 'INVALID_INPUT', 'Estado inválido.');
        const sub = before!.subscription;
        if (!sub) throw new HubError(422, 'SUBSCRIPTION', 'Suscripción requerida.');
        if (['ACTIVE', 'TRIAL'].includes(status) && new Date(sub.end) <= new Date()) {
          throw new HubError(422, 'INVALID_PERIOD', 'Renová el período antes de activar.');
        }
        const dbStatus = toDbTenantStatus(status);
        await tx.tenant.update({ where: { id: tenantId! }, data: { status: dbStatus, archivedAt: dbStatus === 'ARCHIVED' ? new Date() : null } });
        await tx.tenantSubscription.update({ where: { id: sub.id }, data: { status } });
        result = { tenantId, status, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'subscription.update': {
        const planId = text(i.planId);
        const status = text(i.status) as (typeof STATES)[number];
        if (!STATES.includes(status)) throw new HubError(400, 'INVALID_INPUT', 'Estado inválido.');
        const start = isoDate(i.start, 'inicio');
        const end = isoDate(i.end, 'vencimiento');
        if (end <= start) throw new HubError(422, 'INVALID_PERIOD', 'Vencimiento inválido.');
        const trialEndsAt = i.trialEndsAt ? isoDate(i.trialEndsAt, 'fin de prueba') : null;
        const plan = await tx.plan.findUnique({ where: { id: planId } });
        if (!plan) throw new HubError(422, 'PLAN', 'Plan inexistente.');
        const cur = await tx.tenantSubscription.findFirst({ where: { tenantId: tenantId! }, orderBy: { createdAt: 'desc' } });
        if (cur) {
          await tx.tenantSubscription.update({
            where: { id: cur.id },
            data: { planId, status, currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt },
          });
        } else {
          await tx.tenantSubscription.create({
            data: { tenantId: tenantId!, planId, status, currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt },
          });
        }
        await tx.tenant.update({ where: { id: tenantId! }, data: { status: toDbTenantStatus(status), archivedAt: status === 'CANCELED' ? new Date() : null } });
        result = { tenantId, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'subscription.renew': {
        const days = Number(i.days);
        if (!Number.isInteger(days) || days < 1 || days > 3650) throw new HubError(400, 'INVALID_INPUT', 'Días inválidos.');
        const sub = before!.subscription;
        if (!sub) throw new HubError(422, 'SUBSCRIPTION', 'Suscripción inexistente.');
        const now = Date.now();
        const nextEnd = new Date(Math.max(now, Date.parse(sub.end)) + days * 86400000);
        const nextStart = Date.parse(sub.start) > now ? new Date(now) : new Date(sub.start);
        await tx.tenantSubscription.update({
          where: { id: sub.id },
          data: { status: 'ACTIVE', currentPeriodStart: nextStart, currentPeriodEnd: nextEnd, trialEndsAt: null },
        });
        await tx.tenant.update({ where: { id: tenantId! }, data: { status: 'ACTIVE', archivedAt: null } });
        result = { tenantId, end: nextEnd.toISOString(), version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'module.set': {
        const keyName = text(i.key);
        if (!isSaasFeatureKey(keyName)) throw new HubError(422, 'MODULE', 'Los límites numéricos se editan desde Planes.');
        if (i.enabled === null) {
          await tx.tenantFeatureOverride.deleteMany({ where: { tenantId: tenantId!, featureKey: keyName } });
        } else {
          await tx.tenantFeatureOverride.upsert({
            where: { tenantId_featureKey: { tenantId: tenantId!, featureKey: keyName } },
            create: { tenantId: tenantId!, featureKey: keyName, enabled: Boolean(i.enabled) },
            update: { enabled: Boolean(i.enabled) },
          });
        }
        result = { tenantId, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'admin.update': {
        const userId = text(i.userId);
        const name = text(i.name, 2, 120);
        const email = text(i.email, 5, 120).toLowerCase();
        const user = await tx.user.findFirst({ where: { id: userId, tenantId: tenantId!, role: 'ADMIN' } });
        if (!user) throw new HubError(404, 'NOT_FOUND', 'Administrador inexistente.');
        const data: { name: string; email: string; passwordHash?: string } = { name, email };
        if (typeof i.password === 'string' && i.password.length > 0) {
          if (i.password.length < 12) throw new HubError(400, 'INVALID_INPUT', 'Contraseña mínima 12 caracteres.');
          data.passwordHash = await hashPassword(i.password);
        }
        await tx.user.update({ where: { id: userId }, data });
        result = { tenantId, userId, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'admin.revoke': {
        const userId = text(i.userId);
        result = { tenantId, userId };
        break;
      }

      case 'payment.record': {
        const amountCents = Number(i.amountCents);
        const currency = String(i.currency || 'ARS').trim().toUpperCase();
        const status = text(i.status) as (typeof PAYMENT_STATES)[number];
        const method = text(i.method, 2, 60);
        const reference = text(i.reference, 2, 120);
        const notes = typeof i.notes === 'string' ? i.notes.trim().slice(0, 1000) : '';
        const start = isoDate(i.start, 'inicio');
        const end = isoDate(i.end, 'fin');
        const dueAt = i.dueAt ? isoDate(i.dueAt, 'vencimiento') : null;
        const paidAt = i.paidAt ? isoDate(i.paidAt, 'cobro') : status === 'PAID' ? new Date() : null;
        if (!Number.isInteger(amountCents) || amountCents <= 0 || !/^[A-Z]{3}$/.test(currency) || !PAYMENT_STATES.includes(status) || end <= start) {
          throw new HubError(400, 'INVALID_INPUT', 'Datos de pago inválidos.');
        }
        const pay = await tx.saasPayment.create({
          data: {
            id: randomUUID(),
            tenantId: tenantId!,
            amount: amountCents / 100,
            currency,
            status: toDbPaymentStatus(status),
            paymentDate: paidAt || new Date(),
            reference,
            notes,
          },
        });
        await tx.$executeRaw`
          INSERT INTO HubPaymentMeta(paymentId, method, periodStart, periodEnd, dueAt, paidAt, hubStatus)
          VALUES(${pay.id}, ${method}, ${start}, ${end}, ${dueAt}, ${paidAt}, ${status})
        `;
        const sub = before!.subscription;
        if (status === 'PAID' && end > new Date() && sub) {
          const planId = typeof i.planId === 'string' && i.planId ? i.planId : sub.planId;
          await tx.tenantSubscription.update({
            where: { id: sub.id },
            data: { planId, status: 'ACTIVE', currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt: null },
          });
          await tx.tenant.update({ where: { id: tenantId! }, data: { status: 'ACTIVE', archivedAt: null } });
        } else if (status === 'OVERDUE' && sub) {
          await tx.tenantSubscription.update({ where: { id: sub.id }, data: { status: 'PAST_DUE' } });
          await tx.tenant.update({ where: { id: tenantId! }, data: { status: 'SUSPENDED' } });
        }
        entityId = pay.id;
        result = { tenantId, paymentId: pay.id, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'payment.status': {
        const paymentId = text(i.paymentId);
        const status = text(i.status) as (typeof PAYMENT_STATES)[number];
        if (!PAYMENT_STATES.includes(status)) throw new HubError(400, 'INVALID_INPUT', 'Estado inválido.');
        const pay = await tx.saasPayment.findFirst({ where: { id: paymentId, tenantId: tenantId! } });
        if (!pay) throw new HubError(404, 'NOT_FOUND', 'Pago inexistente.');
        const metaRows = await tx.$queryRaw<Array<{ periodStart: Date | null; periodEnd: Date | null; paidAt: Date | null }>>`
          SELECT periodStart, periodEnd, paidAt FROM HubPaymentMeta WHERE paymentId=${pay.id} LIMIT 1
        `;
        const meta = metaRows[0];
        const paidAt = status === 'PAID' ? (i.paidAt ? isoDate(i.paidAt, 'cobro') : meta?.paidAt || new Date()) : null;
        await tx.saasPayment.update({ where: { id: pay.id }, data: { status: toDbPaymentStatus(status), ...(paidAt ? { paymentDate: paidAt } : {}) } });
        await tx.$executeRaw`
          INSERT INTO HubPaymentMeta(paymentId, method, periodStart, periodEnd, paidAt, hubStatus)
          VALUES(${pay.id}, 'Transferencia', ${meta?.periodStart || pay.paymentDate}, ${meta?.periodEnd || pay.paymentDate}, ${paidAt}, ${status})
          ON DUPLICATE KEY UPDATE paidAt=VALUES(paidAt), hubStatus=VALUES(hubStatus)
        `;
        const sub = before!.subscription;
        if (status === 'PAID' && meta?.periodEnd && new Date(meta.periodEnd) > new Date() && sub) {
          await tx.tenantSubscription.update({
            where: { id: sub.id },
            data: { status: 'ACTIVE', currentPeriodStart: meta.periodStart || (sub.start ? new Date(sub.start) : new Date()), currentPeriodEnd: meta.periodEnd, trialEndsAt: null },
          });
          await tx.tenant.update({ where: { id: tenantId! }, data: { status: 'ACTIVE', archivedAt: null } });
        } else if (status === 'OVERDUE' && sub) {
          await tx.tenantSubscription.update({ where: { id: sub.id }, data: { status: 'PAST_DUE' } });
          await tx.tenant.update({ where: { id: tenantId! }, data: { status: 'SUSPENDED' } });
        }
        entityId = pay.id;
        result = { tenantId, paymentId: pay.id, status, version: (await readDetail(tx, tenantId!)).version };
        break;
      }

      case 'domain.add': {
        const hostname = normalizeHostname(text(i.hostname, 3, 180));
        if (Boolean(i.primary)) {
          await tx.tenantDomain.updateMany({ where: { tenantId: tenantId! }, data: { isPrimary: false } });
        }
        const dom = await tx.tenantDomain.create({
          data: { tenantId: tenantId!, hostname, isPrimary: Boolean(i.primary), verifiedAt: new Date() },
        });
        entityId = dom.id;
        result = { tenantId, domainId: dom.id, version: (await readDetail(tx, tenantId!)).version };
        break;
      }
    }

    await tx.$executeRaw`
      INSERT INTO HubCommand(id, fingerprint, actor, operation, tenantId, entityId, result, createdAt)
      VALUES(${cmd.requestId}, ${fp}, ${cmd.actor}, ${op}, ${tenantId}, ${entityId}, ${JSON.stringify(result)}, NOW(3))
    `;
    if (tenantId) {
      await tx.auditLog.create({
        data: { id: randomUUID(), tenantId, actorType: 'SYSTEM', action: `hub.${op}`, entityType: op.split('.')[0], entityId, metadata: { actor: cmd.actor, result } as Prisma.InputJsonValue },
      });
    }
    return result;
  });

  clearTenantResolutionCache();
  return out;
}
