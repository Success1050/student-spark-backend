import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { findAdminMembership } from '../../common/guards/admin-permission.guard.js';
import { ADMIN_PERMISSION_LABELS } from '../../common/decorators/admin-permission.decorator.js';

/**
 * Daily staff sign-in. Teachers/bursars prove they are at school with the rotating 4-digit code
 * shown on the Staff Sign-in Board (changes every 60 s) or with phone location inside the
 * school's radius. Dates are Africa/Lagos (UTC+1, no daylight saving).
 *
 * Neon free tier: the board polls often, so each school's settings + secret and each admin's
 * membership check are cached in memory (single PM2 process).
 */

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const CODE_WINDOW_SECONDS = 60;
/** After 4pm Lagos, staff who haven't signed in today count as ABSENT. */
const ABSENT_CUTOFF_MINUTES = 16 * 60;
const MAX_RANGE_DAYS = 62;
const SETTINGS_TTL_MS = 10 * 60 * 1000;
const MEMBERSHIP_TTL_MS = 60 * 1000;
const WRONG_CODE_LIMIT = 5;
const WRONG_CODE_WINDOW_MS = 10 * 60 * 1000;

const STAFF_ROLES = ['TEACHER', 'SCHOOL_FINANCE', 'SCHOOL_ADMIN'] as const;
const LISTED_ROLES = ['TEACHER', 'SCHOOL_FINANCE'] as const;

export const MSG_WRONG_CODE =
  'That code is wrong or has expired. Check the Staff Sign-in Board and try again.';
export const MSG_TOO_FAR =
  "You're not at school yet. Move closer to school or use the code on the Staff Sign-in Board.";
export const MSG_NO_LOCATION =
  "Your school hasn't set its location yet. Use the code on the Staff Sign-in Board.";
export const MSG_TOO_MANY = 'Too many wrong codes. Wait a few minutes and try again.';
const MSG_NEED_PROOF = 'Enter the 4-digit code shown on the Staff Sign-in Board.';
const MSG_NOT_SIGNED_IN = "You haven't signed in today. Sign in first.";
const MSG_NOT_STAFF = 'Only staff of this school can use staff sign-in.';
const MSG_NO_SCHOOL = 'Open your school account to use staff sign-in.';

export type StaffDayStatus = 'ON_TIME' | 'LATE' | 'ABSENT' | 'NOT_YET' | 'NOT_A_SCHOOL_DAY';

export interface ProofInput {
  code?: string;
  latitude?: number;
  longitude?: number;
}

export interface TodayStatus {
  date: string;
  signedInAt: string | null;
  signedOutAt: string | null;
  isLate: boolean;
  resumeTime: string;
  locationEnabled: boolean;
}

interface CachedSettings {
  schoolName: string;
  resumeTime: string;
  lateGraceMinutes: number;
  latitude: number | null;
  longitude: number | null;
  radiusMeters: number;
  codeSecret: string;
  loadedAt: number;
}

export interface ClassRef {
  id: string;
  name: string;
  relation: 'FORM' | 'CLASS' | 'SUBJECT';
}

// ---------------------------------------------------------------------------
// Time helpers (Africa/Lagos)
// ---------------------------------------------------------------------------

function lagosParts(d: Date) {
  const l = new Date(d.getTime() + LAGOS_OFFSET_MS);
  const date = l.toISOString().slice(0, 10);
  return { date, minutes: l.getUTCHours() * 60 + l.getUTCMinutes(), dow: l.getUTCDay() };
}

function isWeekend(date: string): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

function isValidDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** The UTC instant of a Lagos wall-clock time on a Lagos date. */
function lagosInstant(date: string, hhmm: string): Date {
  return new Date(new Date(`${date}T${hhmm}:00Z`).getTime() - LAGOS_OFFSET_MS);
}

function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function codeFor(secret: string, window: number): string {
  const h = createHmac('sha256', secret).update(String(window)).digest();
  return String(h.readUInt32BE(0) % 10000).padStart(4, '0');
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

@Injectable()
export class StaffAttendanceService {
  private readonly settingsCache = new Map<string, CachedSettings>();
  private readonly staffCache = new Map<string, { ok: boolean; at: number }>();
  private readonly adminCache = new Map<
    string,
    { schoolId: string | null; restricted: boolean; permissions: string[]; at: number }
  >();
  private readonly wrongCodes = new Map<string, number[]>();

  constructor(private readonly prisma: PrismaService) {}

  // -------------------------------------------------------------------------
  // Caches / access checks
  // -------------------------------------------------------------------------

  private async getSettings(schoolId: string): Promise<CachedSettings> {
    const hit = this.settingsCache.get(schoolId);
    if (hit && Date.now() - hit.loadedAt < SETTINGS_TTL_MS) return hit;

    const [school, existing] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.prisma.staffAttendanceSettings.findUnique({ where: { schoolId } }),
    ]);
    if (!school) throw new NotFoundException('School not found.');
    const row =
      existing ??
      (await this.prisma.staffAttendanceSettings.upsert({
        where: { schoolId },
        update: {},
        create: { schoolId, codeSecret: randomBytes(32).toString('hex') },
      }));
    const cached: CachedSettings = {
      schoolName: school.name,
      resumeTime: row.resumeTime,
      lateGraceMinutes: row.lateGraceMinutes,
      latitude: row.latitude,
      longitude: row.longitude,
      radiusMeters: row.radiusMeters,
      codeSecret: row.codeSecret,
      loadedAt: Date.now(),
    };
    this.settingsCache.set(schoolId, cached);
    return cached;
  }

  private requireSchool(schoolId?: string | null): string {
    const id = schoolId ? String(schoolId).trim() : '';
    if (!id) throw new BadRequestException(MSG_NO_SCHOOL);
    return id;
  }

  /** The caller must be active staff (teacher, bursar or admin) of the token's school. */
  private async assertStaff(userId: string, schoolId: string): Promise<void> {
    const key = `${userId}|${schoolId}`;
    const hit = this.staffCache.get(key);
    let ok: boolean;
    if (hit && Date.now() - hit.at < MEMBERSHIP_TTL_MS) {
      ok = hit.ok;
    } else {
      const m = await this.prisma.membership.findFirst({
        where: {
          userId,
          schoolId,
          role: { in: [...STAFF_ROLES] },
          status: { not: 'SUSPENDED' },
          user: { isSuspended: false },
        },
        select: { id: true },
      });
      ok = !!m;
      this.staffCache.set(key, { ok, at: Date.now() });
    }
    if (!ok) throw new ForbiddenException(MSG_NOT_STAFF);
  }

  /**
   * SCHOOL_ADMIN of the token's school with the STAFF area (restricted admins need it, same as
   * the staff admin endpoints). Cached briefly so the board's polling stays off the database.
   */
  async assertAdmin(user: any): Promise<{ userId: string; schoolId: string }> {
    const userId = String(user?.id || '').trim();
    const schoolId = this.requireSchool(user?.schoolId);
    if (String(user?.role || '').toUpperCase() !== 'SCHOOL_ADMIN' || !userId) {
      throw new ForbiddenException('Insufficient role permissions for this resource');
    }
    const key = `${userId}|${schoolId}|${user?.membershipId || ''}`;
    let hit = this.adminCache.get(key);
    if (!hit || Date.now() - hit.at >= MEMBERSHIP_TTL_MS) {
      const m = await findAdminMembership(this.prisma, userId, user?.membershipId, schoolId);
      hit = {
        schoolId: m?.schoolId ?? null,
        restricted: !!m?.isRestrictedAdmin,
        permissions: m?.adminPermissions ?? [],
        at: Date.now(),
      };
      this.adminCache.set(key, hit);
    }
    if (hit.schoolId !== schoolId) {
      throw new ForbiddenException('You are not an admin of this school.');
    }
    if (hit.restricted && !hit.permissions.includes('STAFF')) {
      throw new ForbiddenException({
        code: 'ADMIN_PERMISSION_DENIED',
        requiredPermission: 'STAFF',
        message: `You don't have access to ${ADMIN_PERMISSION_LABELS.STAFF.label}. Ask the main school admin to give you access.`,
      });
    }
    return { userId, schoolId };
  }

  private isLateAt(signedInAt: Date, s: CachedSettings): boolean {
    return lagosParts(signedInAt).minutes > timeToMinutes(s.resumeTime) + s.lateGraceMinutes;
  }

  private toToday(
    date: string,
    rec: { signedInAt: Date; signedOutAt: Date | null; isLate: boolean } | null,
    s: CachedSettings,
  ): TodayStatus {
    return {
      date,
      signedInAt: rec ? rec.signedInAt.toISOString() : null,
      signedOutAt: rec?.signedOutAt ? rec.signedOutAt.toISOString() : null,
      isLate: rec ? rec.isLate : false,
      resumeTime: s.resumeTime,
      locationEnabled: s.latitude != null && s.longitude != null,
    };
  }

  // -------------------------------------------------------------------------
  // Proof of presence
  // -------------------------------------------------------------------------

  private checkThrottle(userId: string): number[] {
    const now = Date.now();
    const list = (this.wrongCodes.get(userId) || []).filter((t) => now - t < WRONG_CODE_WINDOW_MS);
    if (list.length) this.wrongCodes.set(userId, list);
    else this.wrongCodes.delete(userId);
    if (list.length >= WRONG_CODE_LIMIT) throw new BadRequestException(MSG_TOO_MANY);
    return list;
  }

  private codeMatches(secret: string, code: string): boolean {
    const window = Math.floor(Date.now() / 1000 / CODE_WINDOW_SECONDS);
    const given = Buffer.from(code);
    let ok = false;
    for (const w of [window, window - 1]) {
      const expected = Buffer.from(codeFor(secret, w));
      if (given.length === expected.length && timingSafeEqual(given, expected)) ok = true;
    }
    return ok;
  }

  /** Returns the method used, or throws a plain-language 400. */
  private verifyProof(userId: string, s: CachedSettings, body: ProofInput): 'CODE' | 'LOCATION' {
    const code = typeof body?.code === 'string' ? body.code.replace(/\s+/g, '') : '';
    const lat = Number(body?.latitude);
    const lng = Number(body?.longitude);
    const hasCoords =
      body?.latitude != null && body?.longitude != null && Number.isFinite(lat) && Number.isFinite(lng);
    const locationEnabled = s.latitude != null && s.longitude != null;

    if (hasCoords && !code) {
      if (!locationEnabled) throw new BadRequestException(MSG_NO_LOCATION);
      const d = distanceMeters(lat, lng, s.latitude!, s.longitude!);
      if (d > s.radiusMeters) throw new BadRequestException(MSG_TOO_FAR);
      return 'LOCATION';
    }
    if (hasCoords && locationEnabled) {
      // Both sent: a good location is enough, otherwise fall back to the code.
      const d = distanceMeters(lat, lng, s.latitude!, s.longitude!);
      if (d <= s.radiusMeters) return 'LOCATION';
    }
    if (!code) throw new BadRequestException(MSG_NEED_PROOF);

    const recent = this.checkThrottle(userId);
    if (/^\d{4}$/.test(code) && this.codeMatches(s.codeSecret, code)) return 'CODE';
    recent.push(Date.now());
    this.wrongCodes.set(userId, recent);
    if (this.wrongCodes.size > 5000) this.pruneWrongCodes();
    throw new BadRequestException(MSG_WRONG_CODE);
  }

  private pruneWrongCodes() {
    const now = Date.now();
    for (const [k, list] of this.wrongCodes) {
      if (!list.some((t) => now - t < WRONG_CODE_WINDOW_MS)) this.wrongCodes.delete(k);
    }
  }

  // -------------------------------------------------------------------------
  // Staff endpoints
  // -------------------------------------------------------------------------

  async getMyToday(userId: string, rawSchoolId?: string | null): Promise<TodayStatus> {
    const schoolId = this.requireSchool(rawSchoolId);
    await this.assertStaff(userId, schoolId);
    const s = await this.getSettings(schoolId);
    const date = lagosParts(new Date()).date;
    const rec = await this.prisma.staffAttendance.findUnique({
      where: { schoolId_userId_date: { schoolId, userId, date } },
      select: { signedInAt: true, signedOutAt: true, isLate: true },
    });
    return this.toToday(date, rec, s);
  }

  async signIn(userId: string, rawSchoolId: string | null | undefined, body: ProofInput): Promise<TodayStatus> {
    const schoolId = this.requireSchool(rawSchoolId);
    await this.assertStaff(userId, schoolId);
    const s = await this.getSettings(schoolId);
    const now = new Date();
    const date = lagosParts(now).date;
    const select = { signedInAt: true, signedOutAt: true, isLate: true } as const;

    const existing = await this.prisma.staffAttendance.findUnique({
      where: { schoolId_userId_date: { schoolId, userId, date } },
      select,
    });
    if (existing) return this.toToday(date, existing, s);

    const method = this.verifyProof(userId, s, body);
    try {
      const rec = await this.prisma.staffAttendance.create({
        data: {
          schoolId,
          userId,
          date,
          signedInAt: now,
          signInMethod: method,
          isLate: this.isLateAt(now, s),
        },
        select,
      });
      return this.toToday(date, rec, s);
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err;
      const rec = await this.prisma.staffAttendance.findUnique({
        where: { schoolId_userId_date: { schoolId, userId, date } },
        select,
      });
      return this.toToday(date, rec, s);
    }
  }

  async signOut(userId: string, rawSchoolId: string | null | undefined, body: ProofInput): Promise<TodayStatus> {
    const schoolId = this.requireSchool(rawSchoolId);
    await this.assertStaff(userId, schoolId);
    const s = await this.getSettings(schoolId);
    const now = new Date();
    const date = lagosParts(now).date;
    const existing = await this.prisma.staffAttendance.findUnique({
      where: { schoolId_userId_date: { schoolId, userId, date } },
      select: { id: true, signedInAt: true, signedOutAt: true, isLate: true },
    });
    if (!existing) throw new BadRequestException(MSG_NOT_SIGNED_IN);
    if (existing.signedOutAt) return this.toToday(date, existing, s);

    const method = this.verifyProof(userId, s, body);
    const rec = await this.prisma.staffAttendance.update({
      where: { id: existing.id },
      data: { signedOutAt: now, signOutMethod: method },
      select: { signedInAt: true, signedOutAt: true, isLate: true },
    });
    return this.toToday(date, rec, s);
  }

  // -------------------------------------------------------------------------
  // Admin endpoints
  // -------------------------------------------------------------------------

  async getBoard(user: any) {
    const { schoolId } = await this.assertAdmin(user);
    const s = await this.getSettings(schoolId);
    const nowSec = Math.floor(Date.now() / 1000);
    const window = Math.floor(nowSec / CODE_WINDOW_SECONDS);
    return {
      code: codeFor(s.codeSecret, window),
      expiresInSeconds: CODE_WINDOW_SECONDS - (nowSec % CODE_WINDOW_SECONDS),
      schoolName: s.schoolName,
      date: lagosParts(new Date()).date,
    };
  }

  private statusFor(
    date: string,
    rec: { isLate: boolean } | undefined,
    today: { date: string; minutes: number },
  ): StaffDayStatus {
    if (rec) return rec.isLate ? 'LATE' : 'ON_TIME';
    if (isWeekend(date)) return 'NOT_A_SCHOOL_DAY';
    if (date > today.date) return 'NOT_YET';
    if (date === today.date && today.minutes < ABSENT_CUTOFF_MINUTES) return 'NOT_YET';
    return 'ABSENT';
  }

  /** Active teachers and bursars of the school (one query). */
  private listStaff(schoolId: string) {
    return this.prisma.membership.findMany({
      where: {
        schoolId,
        role: { in: [...LISTED_ROLES] },
        status: { not: 'SUSPENDED' },
        user: { isSuspended: false },
      },
      select: {
        role: true,
        user: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true,
            teacherProfile: { select: { schoolId: true, staffId: true } },
          },
        },
      },
    });
  }

  async getDay(user: any, rawDate?: string) {
    const { schoolId } = await this.assertAdmin(user);
    const nowParts = lagosParts(new Date());
    const date = rawDate ? String(rawDate).trim() : nowParts.date;
    if (!isValidDate(date)) throw new BadRequestException('Use a date like 2026-12-21.');

    const [s, members, records, classes, subjects, profiles] = await Promise.all([
      this.getSettings(schoolId),
      this.listStaff(schoolId),
      this.prisma.staffAttendance.findMany({
        where: { schoolId, date },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true,
              teacherProfile: { select: { schoolId: true, staffId: true } },
              memberships: { where: { schoolId }, select: { role: true }, take: 1 },
            },
          },
        },
      }),
      this.prisma.schoolClass.findMany({
        where: { schoolId },
        select: { id: true, name: true, formTeacherId: true },
      }),
      this.prisma.schoolSubject.findMany({
        where: { schoolId, teacherId: { not: null } },
        select: { teacherId: true, classId: true },
      }),
      this.prisma.teacherProfile.findMany({
        where: { schoolId },
        select: {
          userId: true,
          assignedClasses: { select: { id: true } },
          assignedSubjects: { select: { classId: true } },
        },
      }),
    ]);

    // classes each staff member is tied to: FORM > CLASS > SUBJECT
    const classNames = new Map(classes.map((c) => [c.id, c.name]));
    const rank = { FORM: 0, CLASS: 1, SUBJECT: 2 } as const;
    const classMap = new Map<string, Map<string, ClassRef['relation']>>();
    const addClass = (uid: string | null | undefined, classId: string, relation: ClassRef['relation']) => {
      if (!uid || !classNames.has(classId)) return;
      let m = classMap.get(uid);
      if (!m) classMap.set(uid, (m = new Map()));
      const prev = m.get(classId);
      if (!prev || rank[relation] < rank[prev]) m.set(classId, relation);
    };
    for (const c of classes) addClass(c.formTeacherId, c.id, 'FORM');
    for (const p of profiles) {
      for (const c of p.assignedClasses) addClass(p.userId, c.id, 'CLASS');
      for (const sub of p.assignedSubjects) addClass(p.userId, sub.classId, 'SUBJECT');
    }
    for (const sub of subjects) addClass(sub.teacherId, sub.classId, 'SUBJECT');
    const classesFor = (uid: string): ClassRef[] =>
      [...(classMap.get(uid) || new Map<string, ClassRef['relation']>())]
        .map(([id, relation]) => ({ id, name: classNames.get(id) || '', relation }))
        .sort((a, b) => rank[a.relation] - rank[b.relation] || a.name.localeCompare(b.name));

    const recByUser = new Map(records.map((r) => [r.userId, r]));
    const people = new Map<
      string,
      { fullName: string; avatarUrl: string | null; role: string; staffId: string | null }
    >();
    for (const m of members) {
      if (!m.user) continue;
      const tp = m.user.teacherProfile;
      people.set(m.user.id, {
        fullName: m.user.fullName || 'Staff member',
        avatarUrl: m.user.avatarUrl ?? null,
        role: m.role,
        staffId: tp && tp.schoolId === schoolId ? tp.staffId ?? null : null,
      });
    }
    // Admins (or since-removed staff) who signed in that day still show up.
    for (const r of records) {
      if (people.has(r.userId) || !r.user) continue;
      const tp = r.user.teacherProfile;
      people.set(r.userId, {
        fullName: r.user.fullName || 'Staff member',
        avatarUrl: r.user.avatarUrl ?? null,
        role: r.user.memberships[0]?.role ?? 'TEACHER',
        staffId: tp && tp.schoolId === schoolId ? tp.staffId ?? null : null,
      });
    }

    const summary = { total: 0, onTime: 0, late: 0, absent: 0, notYet: 0 };
    const staff = [...people.entries()]
      .map(([userId, p]) => {
        const rec = recByUser.get(userId);
        const status = this.statusFor(date, rec, nowParts);
        summary.total++;
        if (status === 'ON_TIME') summary.onTime++;
        else if (status === 'LATE') summary.late++;
        else if (status === 'ABSENT') summary.absent++;
        else if (status === 'NOT_YET') summary.notYet++;
        return {
          userId,
          fullName: p.fullName,
          avatarUrl: p.avatarUrl,
          role: p.role,
          staffId: p.staffId,
          signedInAt: rec ? rec.signedInAt.toISOString() : null,
          signedOutAt: rec?.signedOutAt ? rec.signedOutAt.toISOString() : null,
          signInMethod: rec ? rec.signInMethod : null,
          status,
          note: rec?.note ?? null,
          classes: classesFor(userId),
        };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));

    return { date, resumeTime: s.resumeTime, summary, staff };
  }

  async getRange(user: any, from?: string, to?: string) {
    const { schoolId } = await this.assertAdmin(user);
    if (!isValidDate(from) || !isValidDate(to)) {
      throw new BadRequestException('Pick a start and end date like 2026-12-21.');
    }
    if (from > to) throw new BadRequestException('The start date must be before the end date.');
    const dates: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      dates.push(d);
      if (dates.length > MAX_RANGE_DAYS) {
        throw new BadRequestException(`Pick at most ${MAX_RANGE_DAYS} days at a time.`);
      }
    }

    const [members, records] = await Promise.all([
      this.listStaff(schoolId),
      this.prisma.staffAttendance.findMany({
        where: { schoolId, date: { gte: from, lte: to } },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              teacherProfile: { select: { schoolId: true, staffId: true } },
            },
          },
        },
      }),
    ]);

    const people = new Map<string, { fullName: string; staffId: string | null }>();
    const addPerson = (u: { id: string; fullName: string | null; teacherProfile: { schoolId: string; staffId: string | null } | null }) => {
      if (people.has(u.id)) return;
      const tp = u.teacherProfile;
      people.set(u.id, {
        fullName: u.fullName || 'Staff member',
        staffId: tp && tp.schoolId === schoolId ? tp.staffId ?? null : null,
      });
    };
    for (const m of members) if (m.user) addPerson(m.user);
    for (const r of records) if (r.user) addPerson(r.user);

    const recByKey = new Map(records.map((r) => [`${r.userId}|${r.date}`, r]));
    const nowParts = lagosParts(new Date());
    const sortedPeople = [...people.entries()].sort((a, b) => a[1].fullName.localeCompare(b[1].fullName));
    const rows: Array<{
      userId: string;
      fullName: string;
      staffId: string | null;
      date: string;
      signedInAt: string | null;
      signedOutAt: string | null;
      status: StaffDayStatus;
      isLate: boolean;
    }> = [];
    for (const date of dates) {
      for (const [userId, p] of sortedPeople) {
        const rec = recByKey.get(`${userId}|${date}`);
        const status = this.statusFor(date, rec, nowParts);
        if (status === 'NOT_A_SCHOOL_DAY') continue; // weekends without a record
        rows.push({
          userId,
          fullName: p.fullName,
          staffId: p.staffId,
          date,
          signedInAt: rec ? rec.signedInAt.toISOString() : null,
          signedOutAt: rec?.signedOutAt ? rec.signedOutAt.toISOString() : null,
          status,
          isLate: rec ? rec.isLate : false,
        });
      }
    }
    return { from, to, rows };
  }

  async markPresent(
    user: any,
    body: { userId?: string; date?: string; signedInAt?: string; note?: string },
  ) {
    const { userId: adminId, schoolId } = await this.assertAdmin(user);
    const targetId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    const note = typeof body?.note === 'string' ? body.note.trim() : '';
    if (!targetId) throw new BadRequestException('Choose the staff member to mark present.');
    if (!note) throw new BadRequestException('Add a short note saying why you are marking this person present.');
    if (note.length > 500) throw new BadRequestException('Keep the note under 500 characters.');

    const nowParts = lagosParts(new Date());
    let signedInAt: Date | null = null;
    if (body?.signedInAt) {
      signedInAt = new Date(String(body.signedInAt));
      if (Number.isNaN(signedInAt.getTime())) throw new BadRequestException('That sign-in time is not valid.');
      if (signedInAt.getTime() > Date.now() + 60_000) {
        throw new BadRequestException('The sign-in time cannot be in the future.');
      }
    }
    const date = body?.date ? String(body.date).trim() : signedInAt ? lagosParts(signedInAt).date : nowParts.date;
    if (!isValidDate(date)) throw new BadRequestException('Use a date like 2026-12-21.');
    if (date > nowParts.date) throw new BadRequestException("You can't mark a day that hasn't come yet.");
    if (signedInAt && lagosParts(signedInAt).date !== date) {
      throw new BadRequestException('The sign-in time must be on the chosen day.');
    }

    const [s, member] = await Promise.all([
      this.getSettings(schoolId),
      this.prisma.membership.findFirst({
        where: { userId: targetId, schoolId, role: { in: [...STAFF_ROLES] } },
        select: { id: true },
      }),
    ]);
    if (!member) throw new BadRequestException('That person is not a staff member of this school.');

    if (!signedInAt) {
      signedInAt = date === nowParts.date ? new Date() : lagosInstant(date, s.resumeTime);
    }
    const isLate = this.isLateAt(signedInAt, s);
    const rec = await this.prisma.staffAttendance.upsert({
      where: { schoolId_userId_date: { schoolId, userId: targetId, date } },
      create: {
        schoolId,
        userId: targetId,
        date,
        signedInAt,
        signInMethod: 'ADMIN',
        isLate,
        note,
        markedById: adminId,
      },
      update: { signedInAt, signInMethod: 'ADMIN', isLate, note, markedById: adminId },
    });
    return {
      userId: rec.userId,
      date: rec.date,
      signedInAt: rec.signedInAt.toISOString(),
      signedOutAt: rec.signedOutAt ? rec.signedOutAt.toISOString() : null,
      signInMethod: rec.signInMethod,
      isLate: rec.isLate,
      status: (rec.isLate ? 'LATE' : 'ON_TIME') as StaffDayStatus,
      note: rec.note,
      markedById: rec.markedById,
    };
  }

  private settingsView(s: CachedSettings) {
    return {
      resumeTime: s.resumeTime,
      lateGraceMinutes: s.lateGraceMinutes,
      latitude: s.latitude,
      longitude: s.longitude,
      radiusMeters: s.radiusMeters,
      locationEnabled: s.latitude != null && s.longitude != null,
    };
  }

  async getSettingsForAdmin(user: any) {
    const { schoolId } = await this.assertAdmin(user);
    return this.settingsView(await this.getSettings(schoolId));
  }

  async updateSettings(
    user: any,
    body: {
      resumeTime?: string;
      lateGraceMinutes?: number;
      latitude?: number | null;
      longitude?: number | null;
      radiusMeters?: number;
      clearLocation?: boolean;
    },
  ) {
    const { schoolId } = await this.assertAdmin(user);
    await this.getSettings(schoolId); // makes sure the row (and its secret) exists
    const data: Record<string, unknown> = {};

    if (body?.resumeTime !== undefined) {
      const t = String(body.resumeTime).trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) {
        throw new BadRequestException('Resumption time must look like 08:00.');
      }
      data.resumeTime = t;
    }
    if (body?.lateGraceMinutes !== undefined) {
      const g = Number(body.lateGraceMinutes);
      if (!Number.isInteger(g) || g < 0 || g > 240) {
        throw new BadRequestException('Grace period must be between 0 and 240 minutes.');
      }
      data.lateGraceMinutes = g;
    }
    if (body?.radiusMeters !== undefined) {
      const r = Number(body.radiusMeters);
      if (!Number.isInteger(r) || r < 50 || r > 1000) {
        throw new BadRequestException('Distance must be between 50 and 1000 metres.');
      }
      data.radiusMeters = r;
    }
    if (body?.clearLocation === true) {
      data.latitude = null;
      data.longitude = null;
    } else if (body?.latitude != null || body?.longitude != null) {
      const lat = Number(body.latitude);
      const lng = Number(body.longitude);
      if (!isNum(lat) || !isNum(lng) || body.latitude == null || body.longitude == null) {
        throw new BadRequestException('Send both latitude and longitude for the school location.');
      }
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new BadRequestException('That school location is not valid.');
      }
      data.latitude = lat;
      data.longitude = lng;
    }

    if (Object.keys(data).length) {
      await this.prisma.staffAttendanceSettings.update({ where: { schoolId }, data });
      this.settingsCache.delete(schoolId);
    }
    return this.settingsView(await this.getSettings(schoolId));
  }
}
