import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PrismaClient, Role, ApplicationStatus, Priority, WorkStatus, SyncStatus, ActivityType, Prisma } from '@prisma/client';
import { z, ZodError } from 'zod';

const prisma = new PrismaClient();
const app = express();
app.use(cors({ origin: process.env.FRONTEND_URL ?? 'http://localhost:3000' }));
app.use(express.json({ limit: '1mb' }));

type AuthUser = { id: string; role: Role; teamId: string | null; name: string; email: string };
type AuthRequest = Request & { user?: AuthUser };

class AppError extends Error { constructor(public status: number, message: string) { super(message); } }
const auth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new AppError(401, 'Authentication required');
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as { id: string };
    const user = await prisma.user.findUnique({ where: { id: payload.id } });
    if (!user) throw new AppError(401, 'Invalid user');
    req.user = { id: user.id, role: user.role, teamId: user.teamId, name: user.name, email: user.email };
    next();
  } catch (e) { next(e instanceof AppError ? e : new AppError(401, 'Invalid or expired token')); }
};
const roles = (...allowed: Role[]) => (req: AuthRequest, _res: Response, next: NextFunction) => {
  if (!req.user || !allowed.includes(req.user.role)) return next(new AppError(403, 'You do not have permission to perform this action'));
  next();
};
const transitions: Record<ApplicationStatus, ApplicationStatus[]> = {
  NEW: ['WAITING_FOR_INFORMATION', 'IN_PROGRESS'],
  WAITING_FOR_INFORMATION: ['IN_PROGRESS'],
  IN_PROGRESS: ['WAITING_FOR_INFORMATION', 'UNDER_REVIEW'],
  UNDER_REVIEW: ['IN_PROGRESS', 'COMPLETED'],
  COMPLETED: []
};
const applicationCreateSchema = z.object({ subject: z.string().trim().min(3).max(150), customerId: z.string().uuid(), priority: z.nativeEnum(Priority).default(Priority.MEDIUM), assignedUserId: z.string().uuid().optional() });
const applicationUpdateSchema = z.object({ subject: z.string().trim().min(3).max(150).optional(), priority: z.nativeEnum(Priority).optional(), version: z.number().int().positive() }).refine(v => v.subject !== undefined || v.priority !== undefined, 'At least one field must be updated');
const customerSchema = z.object({ firstName: z.string().trim().min(2).max(80), lastName: z.string().trim().min(2).max(80), email: z.string().email().max(150), phone: z.string().trim().max(30).optional().or(z.literal('')) });

function scopeFor(user: AuthUser) {
  if (user.role === Role.EXECUTIVE) return { assignedUserId: user.id };
  if (user.role === Role.MANAGER) return { teamId: user.teamId ?? '__none__' };
  return {};
}
async function accessibleApplication(id: string, user: AuthUser) {
  const a = await prisma.application.findUnique({ where: { id }, include: { customer: true, assignedUser: true, workItems: { include: { assignedUser: true }, orderBy: { createdAt: 'desc' } }, activities: { include: { performedBy: true }, orderBy: { createdAt: 'desc' } } } });
  if (!a) return null;
  if (user.role === Role.EXECUTIVE && a.assignedUserId !== user.id) throw new AppError(403, 'You can only access applications assigned to you');
  if (user.role === Role.MANAGER && a.teamId !== user.teamId) throw new AppError(403, 'You can only access applications in your team');
  return a;
}
async function validateAssignee(assignedUserId: string | undefined, actor: AuthUser) {
  if (!assignedUserId) return null;
  const user = await prisma.user.findUnique({ where: { id: assignedUserId } });
  if (!user) throw new AppError(404, 'Assigned user not found');
  if (user.role === Role.ADMIN) throw new AppError(400, 'Applications cannot be assigned to an administrator');
  if (actor.role === Role.MANAGER && user.teamId !== actor.teamId) throw new AppError(403, 'Managers can only assign users in their team');
  return user;
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'customer-workflow-api' }));

app.post('/api/auth/login', async (req, res, next) => {
  try {
    const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
    const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
    if (!user || !(await bcrypt.compare(body.password, user.passwordHash))) throw new AppError(401, 'Invalid email or password');
    const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET!, { expiresIn: '2h' });
    res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role, teamId: user.teamId } });
  } catch (e) { next(e); }
});
app.get('/api/me', auth, (req: AuthRequest, res) => res.json(req.user));
app.get('/api/users', auth, roles(Role.ADMIN, Role.MANAGER), async (req: AuthRequest, res, next) => {
  try { const where = req.user!.role === Role.MANAGER ? { teamId: req.user!.teamId ?? '__none__', role: Role.EXECUTIVE } : { role: { in: [Role.MANAGER, Role.EXECUTIVE] as Role[] } }; res.json(await prisma.user.findMany({ where, select: { id: true, name: true, email: true, role: true, teamId: true }, orderBy: { name: 'asc' } })); } catch (e) { next(e); }
});

app.get('/api/dashboard', auth, async (req: AuthRequest, res, next) => {
  try {
    const where = scopeFor(req.user!);
    const [total, completed, pending, high, workOpen, recent] = await Promise.all([
      prisma.application.count({ where }),
      prisma.application.count({ where: { ...where, status: ApplicationStatus.COMPLETED } }),
      prisma.application.count({ where: { ...where, status: { not: ApplicationStatus.COMPLETED } } }),
      prisma.application.count({ where: { ...where, priority: Priority.HIGH, status: { not: ApplicationStatus.COMPLETED } } }),
      prisma.workItem.count({ where: { status: { not: WorkStatus.COMPLETED }, application: where } }),
      prisma.application.findMany({ where, take: 6, orderBy: { updatedAt: 'desc' }, include: { customer: true, assignedUser: true } })
    ]);
    const statusRows = await prisma.application.groupBy({ by: ['status'], where, _count: { _all: true } });
    res.json({ metrics: { total, completed, pending, highPriority: high, openWorkItems: workOpen }, statusCounts: Object.fromEntries(statusRows.map((x: any) => [x.status, x._count._all])), recent });
  } catch (e) { next(e); }
});

app.get('/api/customers', auth, async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const page = Math.max(1, Number(req.query.page ?? 1)); const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20)));
    const where: Prisma.CustomerWhereInput = q ? { OR: [{ firstName: { contains: q, mode: 'insensitive' } }, { lastName: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }] } : {};
    const [items, total] = await Promise.all([prisma.customer.findMany({ where, skip: (page - 1) * limit, take: limit, include: { _count: { select: { applications: true } } }, orderBy: { createdAt: 'desc' } }), prisma.customer.count({ where })]);
    res.json({ items, total, page, limit });
  } catch (e) { next(e); }
});
app.post('/api/customers', auth, async (req, res, next) => {
  try { const body = customerSchema.parse(req.body); res.status(201).json(await prisma.customer.create({ data: { ...body, phone: body.phone || null } })); } catch (e) { next(e); }
});
app.get('/api/customers/:id', auth, async (req, res, next) => {
  try { const c = await prisma.customer.findUnique({ where: { id: req.params.id }, include: { applications: { include: { assignedUser: true }, orderBy: { updatedAt: 'desc' } } } }); if (!c) throw new AppError(404, 'Customer not found'); res.json(c); } catch (e) { next(e); }
});
app.patch('/api/customers/:id', auth, async (req, res, next) => {
  try { const body = customerSchema.parse(req.body); const existing = await prisma.customer.findUnique({ where: { id: req.params.id } }); if (!existing) throw new AppError(404, 'Customer not found'); res.json(await prisma.customer.update({ where: { id: req.params.id }, data: { ...body, phone: body.phone || null } })); } catch (e) { next(e); }
});

app.get('/api/applications', auth, async (req: AuthRequest, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page ?? 1)); const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20))); const q = String(req.query.q ?? '').trim();
    const status = req.query.status ? z.nativeEnum(ApplicationStatus).parse(req.query.status) : undefined; const priority = req.query.priority ? z.nativeEnum(Priority).parse(req.query.priority) : undefined;
    const base = scopeFor(req.user!); const where: Prisma.ApplicationWhereInput = { ...base, ...(status ? { status } : {}), ...(priority ? { priority } : {}), ...(q ? { OR: [{ reference: { contains: q, mode: 'insensitive' } }, { subject: { contains: q, mode: 'insensitive' } }, { customer: { firstName: { contains: q, mode: 'insensitive' } } }, { customer: { lastName: { contains: q, mode: 'insensitive' } } }] } : {}) };
    const [items, total] = await Promise.all([prisma.application.findMany({ where, include: { customer: true, assignedUser: true }, skip: (page - 1) * limit, take: limit, orderBy: { updatedAt: 'desc' } }), prisma.application.count({ where })]);
    res.json({ items, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (e) { next(e); }
});
app.post('/api/applications', auth, async (req: AuthRequest, res, next) => {
  try {
    const body = applicationCreateSchema.parse(req.body); const customer = await prisma.customer.findUnique({ where: { id: body.customerId } }); if (!customer) throw new AppError(404, 'Customer not found');
    const assignee = await validateAssignee(body.assignedUserId, req.user!);
    const created = await prisma.$transaction(async tx => { const a = await tx.application.create({ data: { reference: `APP-${Date.now()}-${Math.floor(Math.random() * 1000)}`, subject: body.subject, customerId: body.customerId, priority: body.priority, assignedUserId: assignee?.id, teamId: assignee?.teamId ?? req.user!.teamId, syncStatus: SyncStatus.NOT_REQUIRED } }); await tx.activity.create({ data: { type: ActivityType.APPLICATION_CREATED, message: `Application ${a.reference} created`, applicationId: a.id, performedById: req.user!.id } }); return a; });
    res.status(201).json(created);
  } catch (e) { next(e); }
});
app.get('/api/applications/:id', auth, async (req: AuthRequest, res, next) => { try { const a = await accessibleApplication(req.params.id, req.user!); if (!a) throw new AppError(404, 'Application not found'); res.json(a); } catch (e) { next(e); } });
app.patch('/api/applications/:id', auth, async (req: AuthRequest, res, next) => {
  try { const body = applicationUpdateSchema.parse(req.body); const current = await accessibleApplication(req.params.id, req.user!); if (!current) throw new AppError(404, 'Application not found'); const r = await prisma.application.updateMany({ where: { id: current.id, version: body.version }, data: { ...(body.subject !== undefined ? { subject: body.subject } : {}), ...(body.priority !== undefined ? { priority: body.priority } : {}), version: { increment: 1 } } }); if (!r.count) throw new AppError(409, 'Application was modified by another user. Refresh and retry.'); res.json(await prisma.application.findUnique({ where: { id: current.id } })); } catch (e) { next(e); }
});
app.patch('/api/applications/:id/status', auth, async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({ status: z.nativeEnum(ApplicationStatus), version: z.number().int().positive() }).parse(req.body); const current = await accessibleApplication(req.params.id, req.user!); if (!current) throw new AppError(404, 'Application not found');
    if (req.user!.role === Role.EXECUTIVE && body.status === ApplicationStatus.COMPLETED) throw new AppError(403, 'Only managers and administrators can complete an application');
    if (!transitions[current.status].includes(body.status)) throw new AppError(400, `Invalid workflow transition: ${current.status} → ${body.status}`);
    const updated = await prisma.$transaction(async tx => { const r = await tx.application.updateMany({ where: { id: current.id, version: body.version }, data: { status: body.status, version: { increment: 1 }, ...(body.status === ApplicationStatus.COMPLETED ? { syncStatus: SyncStatus.PENDING } : {}) } }); if (!r.count) throw new AppError(409, 'Application was modified by another user. Refresh and retry.'); await tx.activity.create({ data: { type: ActivityType.STATUS_CHANGED, message: `Status changed from ${current.status} to ${body.status}`, applicationId: current.id, performedById: req.user!.id } }); return tx.application.findUnique({ where: { id: current.id } }); });
    if (body.status === ApplicationStatus.COMPLETED) void queueSync(updated!.id); res.json(updated);
  } catch (e) { next(e); }
});
app.patch('/api/applications/:id/assignment', auth, roles(Role.ADMIN, Role.MANAGER), async (req: AuthRequest, res, next) => {
  try { const body = z.object({ assignedUserId: z.string().uuid(), version: z.number().int().positive() }).parse(req.body); const a = await accessibleApplication(req.params.id, req.user!); if (!a) throw new AppError(404, 'Application not found'); const u = await validateAssignee(body.assignedUserId, req.user!); if (!u) throw new AppError(400, 'Assignee is required'); const updated = await prisma.$transaction(async tx => { const r = await tx.application.updateMany({ where: { id: a.id, version: body.version }, data: { assignedUserId: u.id, teamId: u.teamId, version: { increment: 1 } } }); if (!r.count) throw new AppError(409, 'Application was modified by another user. Refresh and retry.'); await tx.activity.create({ data: { type: a.assignedUserId ? ActivityType.APPLICATION_REASSIGNED : ActivityType.APPLICATION_ASSIGNED, message: `${a.assignedUserId ? 'Reassigned' : 'Assigned'} application to ${u.name}`, applicationId: a.id, performedById: req.user!.id } }); return tx.application.findUnique({ where: { id: a.id }, include: { assignedUser: true } }); }); res.json(updated); } catch (e) { next(e); }
});

app.post('/api/applications/:id/work-items', auth, async (req: AuthRequest, res, next) => {
  try { const a = await accessibleApplication(req.params.id, req.user!); if (!a) throw new AppError(404, 'Application not found'); const body = z.object({ title: z.string().trim().min(3).max(150), description: z.string().trim().max(500).optional(), assignedUserId: z.string().uuid().optional() }).parse(req.body); const assignee = await validateAssignee(body.assignedUserId, req.user!); if (assignee && a.teamId && assignee.teamId !== a.teamId) throw new AppError(400, 'Work item assignee must belong to the application team'); const w = await prisma.$transaction(async tx => { const wi = await tx.workItem.create({ data: { title: body.title, description: body.description, applicationId: a.id, assignedUserId: assignee?.id } }); await tx.activity.create({ data: { type: ActivityType.WORK_ITEM_CREATED, message: `Work item created: ${wi.title}`, applicationId: a.id, performedById: req.user!.id } }); return tx.workItem.findUnique({ where: { id: wi.id }, include: { assignedUser: true } }); }); res.status(201).json(w); } catch (e) { next(e); }
});
app.patch('/api/work-items/:id', auth, async (req: AuthRequest, res, next) => {
  try { const body = z.object({ status: z.nativeEnum(WorkStatus).optional(), assignedUserId: z.string().uuid().nullable().optional(), title: z.string().trim().min(3).max(150).optional(), description: z.string().trim().max(500).nullable().optional() }).refine(v => Object.keys(v).length > 0, 'No changes supplied').parse(req.body); const w = await prisma.workItem.findUnique({ where: { id: req.params.id }, include: { application: true } }); if (!w) throw new AppError(404, 'Work item not found'); if (req.user!.role === Role.EXECUTIVE && w.assignedUserId !== req.user!.id) throw new AppError(403, 'You can only update work assigned to you'); if (req.user!.role === Role.MANAGER && w.application.teamId !== req.user!.teamId) throw new AppError(403, 'You can only update work in your team'); const assignee = body.assignedUserId ? await validateAssignee(body.assignedUserId, req.user!) : null; const status = body.status ?? w.status; const updated = await prisma.workItem.update({ where: { id: w.id }, data: { ...(body.title !== undefined ? { title: body.title } : {}), ...(body.description !== undefined ? { description: body.description } : {}), ...(body.assignedUserId !== undefined ? { assignedUserId: assignee?.id ?? null } : {}), ...(body.status ? { status, completedAt: status === WorkStatus.COMPLETED ? new Date() : null } : {}) } }); if (body.status === WorkStatus.COMPLETED && w.status !== WorkStatus.COMPLETED) await prisma.activity.create({ data: { type: ActivityType.WORK_ITEM_COMPLETED, message: `Work item completed: ${w.title}`, applicationId: w.applicationId, performedById: req.user!.id } }); res.json(updated); } catch (e) { next(e); }
});

async function queueSync(applicationId: string) { const key = `application-completed-${applicationId}`; const event = await prisma.syncEvent.upsert({ where: { idempotencyKey: key }, update: { status: SyncStatus.PENDING }, create: { idempotencyKey: key, applicationId, status: SyncStatus.PENDING } }); if (event.status !== SyncStatus.SYNCED) setImmediate(() => performSync(applicationId, key)); }
async function performSync(applicationId: string, key: string) { try { const response = await fetch(`${process.env.EXTERNAL_SYNC_URL ?? 'http://localhost:4000/api/mock-external-sync'}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-idempotency-key': key }, body: JSON.stringify({ applicationId }) }); if (!response.ok) throw new Error(`External service returned ${response.status}`); await prisma.$transaction([prisma.syncEvent.update({ where: { idempotencyKey: key }, data: { status: SyncStatus.SYNCED, attempts: { increment: 1 }, error: null } }), prisma.application.update({ where: { id: applicationId }, data: { syncStatus: SyncStatus.SYNCED, lastSyncError: null } })]); } catch (e: any) { await prisma.$transaction([prisma.syncEvent.update({ where: { idempotencyKey: key }, data: { status: SyncStatus.FAILED, attempts: { increment: 1 }, error: String(e.message ?? e) } }), prisma.application.update({ where: { id: applicationId }, data: { syncStatus: SyncStatus.FAILED, lastSyncError: String(e.message ?? e), syncAttempts: { increment: 1 } } })]); } }
app.post('/api/mock-external-sync', async (req, res) => { if (req.headers['x-idempotency-key'] === 'force-fail') return res.status(503).json({ message: 'Mock external service unavailable' }); res.json({ received: true, idempotencyKey: req.headers['x-idempotency-key'] }); });
app.post('/api/applications/:id/sync', auth, roles(Role.ADMIN, Role.MANAGER), async (req: AuthRequest, res, next) => { try { const a = await accessibleApplication(req.params.id, req.user!); if (!a) throw new AppError(404, 'Application not found'); if (a.status !== ApplicationStatus.COMPLETED) throw new AppError(400, 'Only completed applications can be synchronized'); await queueSync(a.id); res.status(202).json({ message: 'Synchronization queued' }); } catch (e) { next(e); } });

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ message: 'Validation failed', errors: err.issues.map(i => ({ field: i.path.join('.'), message: i.message })) });
  if (err instanceof Prisma.PrismaClientKnownRequestError) { if (err.code === 'P2002') return res.status(409).json({ message: 'A record with the same unique value already exists' }); if (err.code === 'P2025') return res.status(404).json({ message: 'Record not found' }); }
  const status = err instanceof AppError ? err.status : 500; if (status === 500) console.error(err); return res.status(status).json({ message: status === 500 ? 'Internal server error' : err.message });
});

export default app;
