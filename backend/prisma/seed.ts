import { PrismaClient, Role, Priority, ApplicationStatus, WorkStatus, SyncStatus, ActivityType } from '@prisma/client';
import bcrypt from 'bcryptjs';
const prisma = new PrismaClient();
async function main() {
  const team = await prisma.team.upsert({ where: { name: 'Operations' }, update: {}, create: { name: 'Operations' } });
  const passwordHash = await bcrypt.hash('Password123!', 10);
  const admin = await prisma.user.upsert({ where: { email: 'admin@example.com' }, update: {}, create: { name: 'Admin User', email: 'admin@example.com', passwordHash, role: Role.ADMIN } });
  const manager = await prisma.user.upsert({ where: { email: 'manager@example.com' }, update: { teamId: team.id }, create: { name: 'Maya Manager', email: 'manager@example.com', passwordHash, role: Role.MANAGER, teamId: team.id } });
  const executive = await prisma.user.upsert({ where: { email: 'executive@example.com' }, update: { teamId: team.id }, create: { name: 'Ethan Executive', email: 'executive@example.com', passwordHash, role: Role.EXECUTIVE, teamId: team.id } });
  const customer1 = await prisma.customer.upsert({ where: { email: 'anita@example.com' }, update: {}, create: { firstName: 'Anita', lastName: 'Sharma', email: 'anita@example.com', phone: '9876543210' } });
  const customer2 = await prisma.customer.upsert({ where: { email: 'rahul@example.com' }, update: {}, create: { firstName: 'Rahul', lastName: 'Mehta', email: 'rahul@example.com', phone: '9988776655' } });
  const existing = await prisma.application.count();
  if (existing === 0) {
    const a1 = await prisma.application.create({ data: { reference: 'APP-DEMO-001', subject: 'Identity verification', customerId: customer1.id, priority: Priority.HIGH, status: ApplicationStatus.IN_PROGRESS, assignedUserId: executive.id, teamId: team.id } });
    const a2 = await prisma.application.create({ data: { reference: 'APP-DEMO-002', subject: 'Document review', customerId: customer2.id, priority: Priority.MEDIUM, status: ApplicationStatus.UNDER_REVIEW, assignedUserId: executive.id, teamId: team.id } });
    await prisma.activity.createMany({ data: [
      { type: ActivityType.APPLICATION_CREATED, message: 'Application APP-DEMO-001 created', applicationId: a1.id, performedById: admin.id },
      { type: ActivityType.APPLICATION_ASSIGNED, message: 'Assigned application to Ethan Executive', applicationId: a1.id, performedById: manager.id },
      { type: ActivityType.STATUS_CHANGED, message: 'Status changed from NEW to IN_PROGRESS', applicationId: a1.id, performedById: manager.id },
      { type: ActivityType.APPLICATION_CREATED, message: 'Application APP-DEMO-002 created', applicationId: a2.id, performedById: admin.id },
      { type: ActivityType.STATUS_CHANGED, message: 'Status changed from IN_PROGRESS to UNDER_REVIEW', applicationId: a2.id, performedById: manager.id }
    ]});
    await prisma.workItem.createMany({ data: [
      { title: 'Verify submitted information', description: 'Check customer identity documents.', applicationId: a1.id, assignedUserId: executive.id, status: WorkStatus.IN_PROGRESS },
      { title: 'Review supporting documents', description: 'Perform final document review.', applicationId: a2.id, assignedUserId: executive.id, status: WorkStatus.TODO }
    ]});
  }
  console.log('Seeded demo data. Password: Password123!');
}
main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
