import { z } from 'zod';
import {
    payrollMemberIssues,
    payrollMemberSchema,
    updatePayrollMemberSchema,
} from '../schemas/payroll';
import { HolidayCalendar, HolidayDay, PayrollMember } from '../types';
import { badRequest, conflict, notFound } from '../utils/errors';
import { db, now } from '../utils/firestore';
import { lftHolidays } from '../utils/holidays';
import * as membersRepo from '../repositories/payroll-members.repository';
import * as calendarsRepo from '../repositories/holiday-calendars.repository';
import * as providersRepo from '../repositories/service-providers.repository';
import * as usersRepo from '../repositories/users.repository';
import { AuditActor, recordAudit } from './audit.service';

type CreateInput = z.infer<typeof payrollMemberSchema>;
type UpdateInput = z.infer<typeof updatePayrollMemberSchema>;

/** Campos que se comparan para la bitácora (valor anterior y nuevo). */
const AUDITED_FIELDS = [
    'name', 'kind', 'serviceProviderId', 'userId', 'payRules', 'variablePay', 'isActive',
] as const;

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export const listPayrollMembers = (): Promise<PayrollMember[]> =>
    membersRepo.listPayrollMembers();

export const getPayrollMember = async (id: string): Promise<PayrollMember> => {
    const member = await membersRepo.getPayrollMemberById(id);
    if (!member) {
        throw notFound('Integrante de nómina');
    }
    return member;
};

const assertProviderExists = async (serviceProviderId: string | null): Promise<void> => {
    if (serviceProviderId && !(await providersRepo.getServiceProviderById(serviceProviderId))) {
        throw badRequest('El doctor del catálogo no existe');
    }
};

/** El empleado se liga a un usuario existente y activo (SPEC 71). */
const assertUserActive = async (userId: string | null): Promise<void> => {
    if (!userId) {
        return;
    }
    const profile = await usersRepo.getUserProfile(userId);
    if (!profile || !profile.isActive) {
        throw badRequest('El usuario del sistema no existe o está inactivo');
    }
};

/**
 * Un `serviceProvider` (doctor) o un `userId` (empleado) tiene como máximo un
 * integrante activo. Se lee dentro de la transacción que escribe, así dos altas
 * simultáneas no pasan las dos.
 */
const assertUniqueActive = async (
    transaction: FirebaseFirestore.Transaction,
    member: {
        id?: string;
        serviceProviderId: string | null;
        userId: string | null;
        isActive: boolean;
    },
): Promise<void> => {
    if (!member.isActive) {
        return;
    }
    const links = [
        { field: 'serviceProviderId', value: member.serviceProviderId, label: 'Ese doctor' },
        { field: 'userId', value: member.userId, label: 'Ese usuario' },
    ].filter((link) => link.value);
    const snapshots = [];
    for (const link of links) {
        snapshots.push(await transaction.get(
            membersRepo.payrollMembersCollection().where(link.field, '==', link.value),
        ));
    }
    snapshots.forEach((snapshot, index) => {
        if (snapshot.docs.some((doc) => doc.id !== member.id && doc.data().isActive === true)) {
            throw conflict(`${links[index].label} ya tiene un integrante de nómina activo`);
        }
    });
};

export const createPayrollMember = async (
    input: CreateInput,
    actor: AuditActor,
): Promise<PayrollMember> => {
    const serviceProviderId = input.serviceProviderId ?? null;
    const userId = input.userId ?? null;
    await assertProviderExists(serviceProviderId);
    await assertUserActive(userId);

    const ref = membersRepo.payrollMembersCollection().doc();
    const timestamp = now();
    const data = {
        name: input.name,
        kind: input.kind,
        serviceProviderId,
        userId,
        payRules: input.payRules,
        variablePay: input.variablePay,
        isActive: true,
        createdAt: timestamp,
        createdBy: actor.userId,
        updatedAt: timestamp,
        updatedBy: actor.userId,
    };
    await db().runTransaction(async (transaction) => {
        await assertUniqueActive(transaction, { serviceProviderId, userId, isActive: true });
        transaction.set(ref, data);
    });

    const member = { id: ref.id, ...data } as PayrollMember;
    await recordAudit({
        action: 'payrollMember.created',
        entity: 'payrollMember',
        entityId: ref.id,
        summary: `Alta en nómina: ${member.name} (${member.kind})`,
        userId: actor.userId,
        roleSlug: actor.roleSlug,
        changes: Object.fromEntries(
            AUDITED_FIELDS.map((field) => [field, { before: null, after: member[field] }]),
        ),
    });
    return member;
};

export const updatePayrollMember = async (
    id: string,
    input: UpdateInput,
    actor: AuditActor,
): Promise<PayrollMember> => {
    const ref = membersRepo.payrollMembersCollection().doc(id);
    let before: PayrollMember | null = null;
    let after: PayrollMember | null = null;

    await db().runTransaction(async (transaction) => {
        const doc = await transaction.get(ref);
        if (!doc.exists) {
            throw notFound('Integrante de nómina');
        }
        before = membersRepo.toPayrollMember(doc);
        const merged: PayrollMember = {
            ...before,
            ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
            id,
        } as PayrollMember;
        merged.serviceProviderId = merged.serviceProviderId ?? null;
        merged.userId = merged.userId ?? null;

        const issues = payrollMemberIssues(merged);
        if (issues.length) {
            throw badRequest(issues.map((issue) => `${issue.path}: ${issue.message}`).join(' · '));
        }
        if (merged.serviceProviderId !== before.serviceProviderId) {
            await assertProviderExists(merged.serviceProviderId);
        }
        if (merged.userId !== before.userId) {
            await assertUserActive(merged.userId);
        }
        await assertUniqueActive(transaction, merged);

        merged.updatedAt = now();
        merged.updatedBy = actor.userId;
        const { id: _id, ...data } = merged;
        transaction.set(ref, data);
        after = merged;
    });

    const previous = before as unknown as PayrollMember;
    const current = after as unknown as PayrollMember;
    const changes = Object.fromEntries(
        AUDITED_FIELDS
            .filter((field) => !sameValue(previous[field], current[field]))
            .map((field) => [field, { before: previous[field], after: current[field] }]),
    );
    if (Object.keys(changes).length) {
        await recordAudit({
            action: 'payrollMember.updated',
            entity: 'payrollMember',
            entityId: id,
            summary: `Cambio en nómina: ${current.name}`,
            userId: actor.userId,
            roleSlug: actor.roleSlug,
            changes,
        });
    }
    return current;
};

/* ── Calendario de festivos ─────────────────────────────────────────────── */

/** Documento del año o, sin él, los días LFT calculados (sin escribirlos). 1 lectura. */
export const getHolidayCalendar = async (year: number): Promise<HolidayCalendar> => {
    const days = await calendarsRepo.getHolidayCalendarDays(year);
    return days
        ? { year, days, persisted: true }
        : { year, days: lftHolidays(year), persisted: false };
};

export const saveHolidayCalendar = async (
    year: number,
    input: { days: HolidayDay[] },
    actor: AuditActor,
): Promise<HolidayCalendar> => {
    const outside = input.days.find((day) => !day.date.startsWith(`${year}-`));
    if (outside) {
        throw badRequest(`El día ${outside.date} no es del año ${year}`);
    }
    const days = [...input.days].sort((a, b) => a.date.localeCompare(b.date));
    const before = await getHolidayCalendar(year);
    await calendarsRepo.saveHolidayCalendar(year, days, actor.userId);
    await recordAudit({
        action: 'holidayCalendar.updated',
        entity: 'holidayCalendar',
        entityId: String(year),
        summary: `Días festivos de ${year}: ${days.length} días`,
        userId: actor.userId,
        roleSlug: actor.roleSlug,
        changes: { days: { before: before.days, after: days } },
    });
    return { year, days, persisted: true };
};
