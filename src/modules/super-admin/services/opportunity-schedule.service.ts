import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { OpportunityStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { SuperAdminCommsPortalsService } from './super-admin-comms-portals.service.js';

/** Nigeria (WAT) is UTC+1 all year, with no daylight saving. */
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DEFAULT_SLOTS = ['08:00', '12:00', '18:00'];
const SLOT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface PostScheduleSettings {
  /** "HH:mm" in Nigeria time, sorted. */
  slots: string[];
  /** How many posts go out at each time. */
  perSlot: number;
}

/**
 * Scheduled publishing for opportunity / news posts. A scheduled post stays PENDING_REVIEW with
 * scheduledFor set; every minute the publisher approves the ones that are due (with the same
 * notification logic as a manual approve) and clears scheduledFor.
 */
@Injectable()
export class OpportunityScheduleService {
  private readonly logger = new Logger(OpportunityScheduleService.name);
  private running = false;
  /**
   * When the publisher next needs the DB: the earliest scheduled post (or a 6-hour safety
   * re-check). Querying every minute kept Neon awake 24/7; now it can scale to zero.
   * 0 = unknown, look it up on the next tick.
   */
  private nextCheckAt = 0;
  private static readonly SAFETY_RECHECK_MS = 6 * 60 * 60_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly comms: SuperAdminCommsPortalsService,
  ) {}

  // ───────── settings ─────────

  async getSettings(): Promise<PostScheduleSettings> {
    const cfg = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
      select: { postScheduleSlots: true, postSchedulePerSlot: true },
    });
    const slots = this.cleanSlots(cfg?.postScheduleSlots);
    return { slots: slots.length ? slots : DEFAULT_SLOTS, perSlot: Math.max(1, cfg?.postSchedulePerSlot || 1) };
  }

  async updateSettings(actorId: string, input: Partial<PostScheduleSettings>) {
    const current = await this.getSettings();
    const slots = input.slots !== undefined ? this.cleanSlots(input.slots) : current.slots;
    if (!slots.length) throw new BadRequestException('Add at least one posting time, e.g. 08:00.');
    if (slots.length > 24) throw new BadRequestException('Use at most 24 posting times a day.');
    const perSlot = input.perSlot !== undefined ? Math.round(Number(input.perSlot)) : current.perSlot;
    if (!Number.isFinite(perSlot) || perSlot < 1 || perSlot > 20) {
      throw new BadRequestException('Posts per time must be between 1 and 20.');
    }
    const data = { postScheduleSlots: slots, postSchedulePerSlot: perSlot };
    await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      update: data,
      create: { key: 'GLOBAL', ...data },
    });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_POST_SCHEDULE_UPDATED',
      entityType: 'PlatformConfig',
      entityId: 'GLOBAL',
      metadata: data,
    });
    return { success: true, settings: { slots, perSlot } };
  }

  private cleanSlots(raw: unknown): string[] {
    const list = Array.isArray(raw) ? raw : [];
    const out = new Set<string>();
    for (const v of list) {
      const m = String(v ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
      if (!m) continue;
      const hh = m[1].padStart(2, '0');
      const val = `${hh}:${m[2]}`;
      if (SLOT_RE.test(val)) out.add(val);
    }
    return Array.from(out).sort();
  }

  // ───────── picking a time ─────────

  /** The next posting time (from the settings) that still has room, at least 1 minute from now. */
  async nextFreeSlot(): Promise<Date> {
    const { slots, perSlot } = await this.getSettings();
    const now = Date.now();
    const scheduled = await this.prisma.curatedOpportunity.findMany({
      where: { status: OpportunityStatus.PENDING_REVIEW, scheduledFor: { gt: new Date(now) } },
      select: { scheduledFor: true },
    });
    const taken = new Map<number, number>();
    for (const s of scheduled) {
      const t = s.scheduledFor!.getTime();
      taken.set(t, (taken.get(t) || 0) + 1);
    }
    // Midnight today in Nigeria, as a UTC timestamp.
    const lagosNow = new Date(now + LAGOS_OFFSET_MS);
    const lagosMidnightUtc =
      Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate()) - LAGOS_OFFSET_MS;
    for (let day = 0; day < 366; day++) {
      for (const slot of slots) {
        const [h, m] = slot.split(':').map(Number);
        const at = lagosMidnightUtc + day * 86_400_000 + (h * 60 + m) * 60_000;
        if (at < now + 60_000) continue;
        if ((taken.get(at) || 0) < perSlot) return new Date(at);
      }
    }
    throw new BadRequestException('The schedule is full for the next year. Add more posting times.');
  }

  // ───────── scheduling posts ─────────

  /** at: an ISO time, or empty/"AUTO" for the next free posting time. */
  async schedule(id: string, actorId: string, input: { at?: string | null; notifyUsers?: boolean }) {
    this.nextCheckAt = 0;
    const item = await this.prisma.curatedOpportunity.findUnique({
      where: { id },
      select: { id: true, status: true, title: true },
    });
    if (!item) throw new NotFoundException('Post not found.');
    if (item.status !== OpportunityStatus.PENDING_REVIEW) {
      throw new BadRequestException('Only posts waiting in the queue can be scheduled.');
    }
    let when: Date;
    if (input.at && input.at !== 'AUTO') {
      when = new Date(input.at);
      if (Number.isNaN(when.getTime())) throw new BadRequestException('That time is not valid.');
      if (when.getTime() < Date.now() + 30_000) {
        throw new BadRequestException('Pick a time in the future.');
      }
      if (when.getTime() > Date.now() + 366 * 86_400_000) {
        throw new BadRequestException('Pick a time within the next year.');
      }
      when.setUTCSeconds(0, 0);
    } else {
      when = await this.nextFreeSlot();
    }
    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: {
        scheduledFor: when,
        scheduledNotify: input.notifyUsers !== false,
        scheduledById: actorId,
      },
    });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_SCHEDULE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
      metadata: { scheduledFor: when.toISOString(), notifyUsers: input.notifyUsers !== false },
    });
    return { success: true, scheduledFor: when, item: updated };
  }

  /** Puts several queued posts into the next free posting times, in the order given. */
  async scheduleMany(ids: string[], actorId: string, notifyUsers?: boolean) {
    const list = Array.from(new Set((ids || []).filter(Boolean))).slice(0, 100);
    if (!list.length) throw new BadRequestException('Pick at least one post.');
    const results: Array<{ id: string; scheduledFor?: Date; error?: string }> = [];
    for (const id of list) {
      try {
        const r = await this.schedule(id, actorId, { notifyUsers });
        results.push({ id, scheduledFor: r.scheduledFor });
      } catch (err: any) {
        results.push({ id, error: err?.message || 'Could not schedule' });
      }
    }
    return { success: true, results };
  }

  async unschedule(id: string, actorId: string) {
    this.nextCheckAt = 0;
    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: { scheduledFor: null },
    });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UNSCHEDULE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
    });
    return { success: true, item: updated };
  }

  // ───────── publisher ─────────

  @Cron('* * * * *', { name: 'scheduled-opportunity-publisher' })
  async publishDue() {
    if (this.running) return;
    if (this.nextCheckAt && Date.now() < this.nextCheckAt) return;
    this.running = true;
    try {
      const due = await this.prisma.curatedOpportunity.findMany({
        where: { status: OpportunityStatus.PENDING_REVIEW, scheduledFor: { lte: new Date() } },
        select: { id: true, scheduledNotify: true, scheduledById: true },
        orderBy: { scheduledFor: 'asc' },
        take: 20,
      });
      for (const item of due) {
        // Claim it first, so two server processes can never publish the same post twice.
        const claimed = await this.prisma.curatedOpportunity.updateMany({
          where: { id: item.id, status: OpportunityStatus.PENDING_REVIEW, scheduledFor: { not: null } },
          data: { scheduledFor: null },
        });
        if (claimed.count !== 1) continue;
        try {
          await this.comms.approveOpportunity(item.id, item.scheduledById || '', {
            notifyUsers: item.scheduledNotify,
          });
        } catch (err: any) {
          this.logger.error(`Scheduled publish failed for ${item.id}: ${err?.message || err}`);
        }
      }
      const next = await this.prisma.curatedOpportunity.findFirst({
        where: { status: OpportunityStatus.PENDING_REVIEW, scheduledFor: { gt: new Date() } },
        orderBy: { scheduledFor: 'asc' },
        select: { scheduledFor: true },
      });
      const safety = Date.now() + OpportunityScheduleService.SAFETY_RECHECK_MS;
      // More than 20 due at once: keep draining on the next tick.
      this.nextCheckAt =
        due.length >= 20 ? 0 : Math.min(next?.scheduledFor?.getTime() ?? safety, safety);
    } catch (err: any) {
      this.nextCheckAt = 0;
      this.logger.error(`Scheduled publisher error: ${err?.message || err}`);
    } finally {
      this.running = false;
    }
  }
}
