import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { lagosDate, MasteryService, subjectKeyOf } from '../mastery.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { ExamContentService } from './exam-content.service.js';
import { EXAMS, ExamMeta, examMeta, syllabusSeedRows } from './syllabus.data.js';

export interface SyllabusRow {
  topic: string;
  weight: number;
  orderIndex: number;
}

export interface ResolvedSubject {
  meta: ExamMeta;
  examCode: string;
  /** Shared AI content bucket (NECO -> WAEC, POST_UTME -> JAMB). */
  contentExam: string;
  subject: string;
  subjectKey: string;
  syllabus: SyllabusRow[];
}

export interface EnrollDto {
  examCode?: string;
  subjects?: string[];
  targetDate?: string | null;
  targetScore?: number | string | null;
  targetInstitution?: string | null;
}

const clean = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const SMALL_WORDS = new Set(['of', 'and', 'to', 'in', 'the', 'for', 'on', 'a', 'an', 'with']);
const titleCase = (s: string) =>
  s
    .split(' ')
    .map((w, i) => {
      if (!w) return w;
      if (w.length > 1 && w === w.toUpperCase()) return w; // keep acronyms
      const lower = w.toLowerCase();
      if (i > 0 && SMALL_WORDS.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');

/** "bio 101 - intro to biology" -> "BIO101 Intro to Biology". */
export function normalizeCourseName(raw: unknown): string {
  const s = clean(raw, 90).replace(/[^\p{L}\p{N} &(),:'/.-]/gu, '').trim();
  const m = s.match(/^([A-Za-z]{2,4})\s*-?\s*(\d{3}[A-Za-z]?)\b[\s:,.-]*(.*)$/);
  if (m) {
    const code = `${m[1].toUpperCase()}${m[2].toUpperCase()}`;
    const rest = titleCase(m[3].trim());
    return clean(rest ? `${code} ${rest}` : code, 80);
  }
  return clean(titleCase(s), 80);
}

export function masteryStatus(attempts: number, score: number): 'NEW' | 'WEAK' | 'FAIR' | 'STRONG' {
  if (!attempts) return 'NEW';
  if (score < 50) return 'WEAK';
  if (score < 75) return 'FAIR';
  return 'STRONG';
}

/** Weighted readiness: unpractised syllabus topics count as 0 (same rule as MasteryService). */
export function weightedReadiness(syllabus: SyllabusRow[], scoreOf: Map<string, number>): number {
  const totalW = syllabus.reduce((s, t) => s + t.weight, 0) || 1;
  return Math.round(syllabus.reduce((s, t) => s + (scoreOf.get(t.topic.toLowerCase()) || 0) * t.weight, 0) / totalW);
}

@Injectable()
export class ExamTracksService implements OnModuleInit {
  private readonly logger = new Logger(ExamTracksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
    private readonly content: ExamContentService,
  ) {}

  onModuleInit() {
    void this.seedSyllabus().catch((err) => this.logger.warn(`syllabus seed failed: ${err?.message}`));
  }

  /** Idempotent: inserts any missing syllabus topics (existing rows are left alone). */
  async seedSyllabus() {
    const rows = syllabusSeedRows();
    const codes = [...new Set(rows.map((r) => r.examCode))];
    const existing = await this.prisma.syllabusTopic.count({ where: { examCode: { in: codes } } });
    if (existing >= rows.length) return 0;
    const res = await this.prisma.syllabusTopic.createMany({ data: rows, skipDuplicates: true });
    if (res.count) this.logger.log(`Seeded ${res.count} syllabus topics`);
    return res.count;
  }

  // ---------------------------------------------------------------- helpers

  requireExam(code: unknown): ExamMeta {
    const meta = examMeta(String(code || ''));
    if (!meta) throw new BadRequestException({ code: 'EXAM_UNKNOWN', message: 'Pick JAMB, WAEC, NECO, Post-UTME or a university course.' });
    return meta;
  }

  async subjectsOf(examCode: string): Promise<{ subject: string; topicCount: number }[]> {
    const groups = await this.prisma.syllabusTopic.groupBy({
      by: ['subject'],
      where: { examCode },
      _count: { _all: true },
      orderBy: { subject: 'asc' },
    });
    return groups.map((g) => ({ subject: g.subject, topicCount: g._count._all }));
  }

  /** Exam + subject (case-insensitive) -> canonical names and syllabus. 404 if unknown. */
  async resolveSubject(examCodeRaw: unknown, subjectRaw: unknown): Promise<ResolvedSubject> {
    const meta = this.requireExam(examCodeRaw);
    const wanted = clean(subjectRaw, 120);
    if (!wanted) throw new BadRequestException('Choose a subject.');
    const rows = await this.prisma.syllabusTopic.findMany({
      where: { examCode: meta.code, subject: { equals: wanted, mode: 'insensitive' } },
      orderBy: { orderIndex: 'asc' },
      select: { subject: true, topic: true, weight: true, orderIndex: true },
    });
    if (!rows.length) throw new NotFoundException({ code: 'SUBJECT_UNKNOWN', message: `${wanted} is not available for ${meta.name}.` });
    const subject = rows[0].subject;
    return {
      meta,
      examCode: meta.code,
      contentExam: meta.contentExam,
      subject,
      subjectKey: subjectKeyOf({ examCode: meta.code, subject }),
      syllabus: rows.map(({ topic, weight, orderIndex }) => ({ topic, weight, orderIndex })),
    };
  }

  /** Canonical syllabus topic name (case-insensitive match). */
  resolveTopic(r: ResolvedSubject, topicRaw: unknown): string {
    const wanted = clean(topicRaw, 160).toLowerCase();
    const hit = r.syllabus.find((t) => t.topic.toLowerCase() === wanted);
    if (!hit) throw new NotFoundException({ code: 'TOPIC_UNKNOWN', message: 'That topic is not in this syllabus.' });
    return hit.topic;
  }

  // ---------------------------------------------------------------- catalog & tracks

  async catalog() {
    const exams = [];
    for (const e of EXAMS) {
      exams.push({
        code: e.code,
        name: e.name,
        description: e.description,
        aiSyllabus: e.syllabusFrom === 'AI',
        minSubjects: e.minSubjects,
        maxSubjects: e.maxSubjects,
        requiredSubjects: e.requiredSubjects,
        scoring: e.scoring,
        maxTargetScore: e.scoring === 'JAMB' ? 400 : 100,
        mock: { questionsPerSubject: e.mockQuestionsPerSubject, minutesPerSubject: e.mockMinutesPerSubject },
        // University courses are personal: the app lists the student's own courses from their track.
        subjects: e.syllabusFrom === 'AI' ? [] : await this.subjectsOf(e.code),
      });
    }
    return { success: true, exams };
  }

  async myTracks(userId: string) {
    const [enrollments, readiness, mastery] = await Promise.all([
      this.prisma.examTrackEnrollment.findMany({ where: { userId }, orderBy: { updatedAt: 'desc' } }),
      this.mastery.readiness(userId),
      this.prisma.topicMastery.findMany({
        where: { userId },
        select: { subjectKey: true, topic: true, score: true, attempts: true },
      }),
    ]);
    const syllabus = enrollments.length
      ? await this.prisma.syllabusTopic.findMany({
          where: { OR: enrollments.map((e) => ({ examCode: e.examCode, subject: { in: e.subjects } })) },
          orderBy: { orderIndex: 'asc' },
          select: { examCode: true, subject: true, topic: true, weight: true, orderIndex: true },
        })
      : [];
    const readyBy = new Map(readiness.subjects.map((s) => [s.subjectKey, s]));
    const today = new Date(`${lagosDate()}T00:00:00Z`).getTime();

    const tracks = enrollments.map((e) => {
      const meta = examMeta(e.examCode);
      const subjects = e.subjects.map((subject) => {
        const subjectKey = subjectKeyOf({ examCode: e.examCode, subject });
        const r = readyBy.get(subjectKey);
        const topics = syllabus.filter((t) => t.examCode === e.examCode && t.subject === subject);
        const m = new Map(
          mastery.filter((x) => x.subjectKey === subjectKey).map((x) => [x.topic.toLowerCase(), x]),
        );
        // What to practise next: a weak topic first, else the most important topic not yet started.
        const weak = topics
          .map((t) => ({ t, m: m.get(t.topic.toLowerCase()) }))
          .filter((x) => x.m && x.m.attempts > 0 && x.m.score < 60)
          .sort((a, b) => (a.m!.score - b.m!.score) || (b.t.weight - a.t.weight))[0];
        const fresh = [...topics]
          .filter((t) => !m.get(t.topic.toLowerCase())?.attempts)
          .sort((a, b) => b.weight - a.weight || a.orderIndex - b.orderIndex)[0];
        const lowest = topics
          .map((t) => ({ t, score: m.get(t.topic.toLowerCase())?.score ?? 0 }))
          .sort((a, b) => a.score - b.score)[0];
        const next = weak?.t || fresh || lowest?.t;
        return {
          subject,
          subjectKey,
          readiness: r?.readiness ?? 0,
          topicsPractised: r?.topicsPractised ?? 0,
          syllabusTopics: topics.length,
          weakest: r?.weakest ?? [],
          nextTopic: next ? { topic: next.topic, reason: weak ? 'WEAK' : fresh ? 'NEW' : 'REVISE' } : null,
        };
      });
      const daysLeft = e.targetDate
        ? Math.ceil((new Date(`${e.targetDate.toISOString().slice(0, 10)}T00:00:00Z`).getTime() - today) / 86_400_000)
        : null;
      const overall = subjects.length ? Math.round(subjects.reduce((s, x) => s + x.readiness, 0) / subjects.length) : 0;
      return {
        id: e.id,
        examCode: e.examCode,
        examName: meta?.name || e.examCode,
        scoring: meta?.scoring || 'PERCENT',
        maxTargetScore: meta?.scoring === 'JAMB' ? 400 : 100,
        subjects,
        overallReadiness: overall,
        // JAMB-style projection: readiness % of each subject scaled to 100, summed.
        projectedScore: meta?.scoring === 'JAMB' ? subjects.reduce((s, x) => s + x.readiness, 0) : overall,
        targetDate: e.targetDate ? e.targetDate.toISOString().slice(0, 10) : null,
        daysLeft,
        targetScore: e.targetScore,
        targetInstitution: e.targetInstitution,
        mock: meta ? { questionsPerSubject: meta.mockQuestionsPerSubject, minutesPerSubject: meta.mockMinutesPerSubject } : null,
      };
    });
    return { success: true, tracks, dueReviewCount: readiness.dueReviewCount };
  }

  private parseTarget(meta: ExamMeta, dto: EnrollDto) {
    const out: { targetDate?: Date | null; targetScore?: number | null; targetInstitution?: string | null } = {};
    if (dto.targetDate !== undefined) {
      if (!dto.targetDate) out.targetDate = null;
      else {
        const d = new Date(String(dto.targetDate).slice(0, 10) + 'T00:00:00Z');
        const now = Date.now();
        if (Number.isNaN(d.getTime()) || d.getTime() < now - 2 * 86_400_000 || d.getTime() > now + 3 * 365 * 86_400_000) {
          throw new BadRequestException('Pick an exam date within the next 3 years.');
        }
        out.targetDate = d;
      }
    }
    if (dto.targetScore !== undefined) {
      if (dto.targetScore === null || dto.targetScore === '') out.targetScore = null;
      else {
        const n = Math.round(Number(dto.targetScore));
        const max = meta.scoring === 'JAMB' ? 400 : 100;
        if (!Number.isFinite(n) || n < 0 || n > max) throw new BadRequestException(`Target score must be between 0 and ${max}.`);
        out.targetScore = n;
      }
    }
    if (dto.targetInstitution !== undefined) out.targetInstitution = clean(dto.targetInstitution, 120) || null;
    return out;
  }

  /** Create or update a track (subjects + targets). */
  async enroll(userId: string, dto: EnrollDto) {
    const meta = this.requireExam(dto.examCode);
    const existing = await this.prisma.examTrackEnrollment.findUnique({
      where: { userId_examCode: { userId, examCode: meta.code } },
    });
    let subjects: string[] | undefined;
    if (Array.isArray(dto.subjects)) {
      const available = await this.subjectsOf(meta.code);
      const canon = new Map(available.map((s) => [s.subject.toLowerCase(), s.subject]));
      const picked: string[] = [];
      for (const raw of [...meta.requiredSubjects, ...dto.subjects]) {
        const hit = canon.get(clean(raw, 120).toLowerCase());
        if (!hit) {
          throw new BadRequestException(
            meta.syllabusFrom === 'AI' ? `Add "${clean(raw, 60)}" as a course first.` : `${clean(raw, 60)} is not a ${meta.name} subject.`,
          );
        }
        if (!picked.includes(hit)) picked.push(hit);
      }
      if (!picked.length) throw new BadRequestException('Pick at least one subject.');
      if (picked.length > meta.maxSubjects) {
        throw new BadRequestException(
          meta.code === 'JAMB' ? 'JAMB is Use of English + 3 subjects.' : `Pick at most ${meta.maxSubjects} subjects.`,
        );
      }
      subjects = picked;
    } else if (!existing) {
      throw new BadRequestException('Pick your subjects.');
    }
    const targets = this.parseTarget(meta, dto);
    await this.prisma.examTrackEnrollment.upsert({
      where: { userId_examCode: { userId, examCode: meta.code } },
      update: { ...(subjects ? { subjects } : {}), ...targets },
      create: { userId, examCode: meta.code, subjects: subjects || [], ...targets },
    });
    return this.myTracks(userId);
  }

  async leave(userId: string, examCode: string) {
    const meta = this.requireExam(examCode);
    await this.prisma.examTrackEnrollment.deleteMany({ where: { userId, examCode: meta.code } });
    return { success: true };
  }

  /**
   * University course: AI writes the topic list ONCE per course (shared by everyone who adds the
   * same course). Generating a new list uses one `exam_practice`; adding an existing course is free.
   */
  async addCourse(userId: string, dto: { course?: string; examCode?: string }) {
    const meta = this.requireExam(dto.examCode || 'UNIVERSITY');
    const isCourse = meta.syllabusFrom === 'AI';
    // University: a course ("BIO101 Introductory Biology"). School exams: any subject the student
    // takes that isn't in the built-in list (e.g. "Further Mathematics", "Civic Education").
    const name = isCourse ? normalizeCourseName(dto.course) : titleCase(clean(dto.course, 60));
    if (name.length < 3) {
      throw new BadRequestException(isCourse ? 'Type your course, e.g. "BIO101 Introductory Biology".' : 'Type the subject, e.g. "Further Mathematics".');
    }

    const enrollment = await this.prisma.examTrackEnrollment.findUnique({
      where: { userId_examCode: { userId, examCode: meta.code } },
    });
    if (enrollment && enrollment.subjects.length >= meta.maxSubjects && !enrollment.subjects.some((s) => s.toLowerCase() === name.toLowerCase())) {
      throw new BadRequestException(`You can track up to ${meta.maxSubjects} ${isCourse ? 'courses' : 'subjects'}. Remove one first.`);
    }

    let subject = (
      await this.prisma.syllabusTopic.findFirst({
        where: { examCode: meta.code, subject: { equals: name, mode: 'insensitive' } },
        select: { subject: true },
      })
    )?.subject;
    let generated = false;
    let creditsSpent = 0;
    if (!subject) {
      const use = await this.premium.consume(userId, 'exam_practice');
      creditsSpent = use.creditsSpent;
      try {
        const topics = isCourse
          ? await this.content.generateCourseTopics(name)
          : await this.content.generateExamSubjectTopics(meta.name, name);
        if (!topics) {
          throw new BadRequestException({
            code: 'COURSE_UNKNOWN',
            message: `"${name}" doesn't look like a ${isCourse ? 'course' : `${meta.name} subject`}. Check the name and try again.`,
          });
        }
        await this.prisma.syllabusTopic.createMany({
          data: topics.map((t, i) => ({ examCode: meta.code, subject: name, topic: t.topic, orderIndex: i, weight: t.weight })),
          skipDuplicates: true,
        });
        subject = name;
        generated = true;
      } catch (err: any) {
        await this.premium.rollback(use.usageId);
        if (err instanceof BadRequestException) throw err;
        this.logger.warn(`course topics failed: ${err?.message}`);
        throw new ServiceUnavailableException("Couldn't build that course right now. Please try again.");
      }
    }
    const subjects = [...(enrollment?.subjects || []).filter((s) => s !== subject), subject];
    await this.prisma.examTrackEnrollment.upsert({
      where: { userId_examCode: { userId, examCode: meta.code } },
      update: { subjects },
      create: { userId, examCode: meta.code, subjects },
    });
    const topicCount = await this.prisma.syllabusTopic.count({ where: { examCode: meta.code, subject } });
    return { success: true, examCode: meta.code, subject, topicCount, generated, creditsSpent };
  }

  /** Remove one course/subject from a track. */
  async removeSubject(userId: string, examCode: string, subject: string) {
    const meta = this.requireExam(examCode);
    const e = await this.prisma.examTrackEnrollment.findUnique({ where: { userId_examCode: { userId, examCode: meta.code } } });
    if (!e) throw new NotFoundException('Track not found');
    const wanted = clean(subject, 120).toLowerCase();
    if (meta.requiredSubjects.some((s) => s.toLowerCase() === wanted)) {
      throw new BadRequestException(`${meta.requiredSubjects.join(', ')} is compulsory for ${meta.name}.`);
    }
    await this.prisma.examTrackEnrollment.update({
      where: { id: e.id },
      data: { subjects: e.subjects.filter((s) => s.toLowerCase() !== wanted) },
    });
    return this.myTracks(userId);
  }

  // ---------------------------------------------------------------- topics & lessons

  async topics(userId: string, examCode: string, subject: string) {
    const r = await this.resolveSubject(examCode, subject);
    const [mastery, lessons, pools] = await Promise.all([
      this.prisma.topicMastery.findMany({
        where: { userId, subjectKey: r.subjectKey },
        select: { topic: true, score: true, attempts: true, lastPracticedAt: true },
      }),
      this.prisma.topicContent.findMany({
        where: { examCode: r.contentExam, subject: r.subject, kind: 'LESSON' },
        select: { topic: true },
      }),
      this.prisma.topicContent.findMany({
        where: { examCode: r.contentExam, subject: r.subject, kind: 'QUESTIONS' },
        select: { topic: true },
      }),
    ]);
    const m = new Map(mastery.map((x) => [x.topic.toLowerCase(), x]));
    const withLesson = new Set(lessons.map((l) => l.topic));
    const withPool = new Set(pools.map((p) => p.topic));
    const topics = r.syllabus.map((t) => {
      const x = m.get(t.topic.toLowerCase());
      const score = Math.round(x?.score ?? 0);
      return {
        topic: t.topic,
        weight: t.weight,
        orderIndex: t.orderIndex,
        score,
        attempts: x?.attempts ?? 0,
        status: masteryStatus(x?.attempts ?? 0, score),
        lastPracticedAt: x?.lastPracticedAt ?? null,
        hasLesson: withLesson.has(t.topic),
        hasQuestions: withPool.has(t.topic),
      };
    });
    return {
      success: true,
      examCode: r.examCode,
      examName: r.meta.name,
      subject: r.subject,
      subjectKey: r.subjectKey,
      readiness: weightedReadiness(r.syllabus, new Map(mastery.map((x) => [x.topic.toLowerCase(), x.score]))),
      topics,
    };
  }

  /** Lesson for a topic: generated once and shared, free to read. */
  async lesson(userId: string, examCode: string, subject: string, topic: string) {
    const r = await this.resolveSubject(examCode, subject);
    const name = this.resolveTopic(r, topic);
    let lesson;
    try {
      lesson = await this.content.getOrCreateLesson(r.contentExam, r.subject, name);
    } catch (err: any) {
      this.logger.warn(`lesson failed: ${err?.message}`);
      throw new ServiceUnavailableException("Couldn't prepare this lesson right now. Please try again.");
    }
    const m = await this.prisma.topicMastery.findUnique({
      where: { userId_subjectKey_topic: { userId, subjectKey: r.subjectKey, topic: name } },
      select: { score: true, attempts: true },
    });
    const meta = r.syllabus.find((t) => t.topic === name)!;
    return {
      success: true,
      examCode: r.examCode,
      subject: r.subject,
      subjectKey: r.subjectKey,
      topic: name,
      weight: meta.weight,
      score: Math.round(m?.score ?? 0),
      attempts: m?.attempts ?? 0,
      status: masteryStatus(m?.attempts ?? 0, m?.score ?? 0),
      lesson,
    };
  }
}
