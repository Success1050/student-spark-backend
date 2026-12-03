import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { MasteryService, subjectKeyOf } from '../mastery.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import {
  normalizePqQuestions,
  PQ_QUESTIONS_KEY,
  splitPaperText,
  StoredPqQuestion,
  StoredPqQuestionsDoc,
} from './pq-questions.util.js';

export interface PqModelAnswerJson {
  steps: string[];
  finalAnswer: string;
  markingPoints: Array<{ point: string; marks: number }>;
  commonMistakes: string[];
  topic: string;
  generatedAt: string;
}

const MAX_SCAN_IMAGES = 6;
const OCR_IMAGES_PER_CALL = 3;
const MAX_IMAGE_BASE64_CHARS = 6_000_000; // ~4.5 MB per photo
const COURSE_CODE_RE = /^[A-Za-z]{2,4}\s?-?\d{3}[A-Za-z]?$/;

const yearOf = (raw?: string | null): string | null => {
  const m = String(raw || '').match(/(19|20)\d{2}/);
  return m ? m[0] : null;
};

/** Hidden record holding a background search's charge (for refunds). */
const PQ_JOB_KEY = '__find_job__';
const topicKey = (name: string) => name.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Past questions upgrade: scan a paper from photos, topic frequency across years,
 * shared step-by-step model answers and self-marking into topic mastery.
 */
@Injectable()
export class PqStudyService {
  private readonly logger = new Logger(PqStudyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Access helpers
  // ---------------------------------------------------------------------------

  private async userSchoolId(userId: string): Promise<string | null> {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { schoolId: true } });
    return u?.schoolId || null;
  }

  private accessibleWhere(userId: string, schoolId: string | null) {
    return schoolId ? { OR: [{ userId }, { schoolId }] } : { userId };
  }

  private async questionsDoc(paperId: string): Promise<StoredPqQuestionsDoc | null> {
    const row = await this.prisma.pqModelAnswer.findUnique({
      where: { pastQuestionId_questionKey: { pastQuestionId: paperId, questionKey: PQ_QUESTIONS_KEY } },
    });
    const doc = row?.answerJson as unknown as StoredPqQuestionsDoc | undefined;
    return doc && Array.isArray(doc.questions) ? doc : null;
  }

  /**
   * Resolves a paper the student may read: their own / their school's PastQuestion, or a departmental
   * bank paper (public or their school's). Departmental papers are split into questions once and cached.
   */
  private async resolvePaper(userId: string, paperId: string) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const schoolId = await this.userSchoolId(userId);
    const pq = await this.prisma.pastQuestion.findFirst({
      where: { id: paperId, ...this.accessibleWhere(userId, schoolId) },
      include: { topics: { orderBy: { probability: 'desc' } } },
    });
    if (pq) {
      const doc = await this.questionsDoc(pq.id);
      return {
        kind: 'PERSONAL' as const,
        id: pq.id,
        title: pq.title,
        subject: pq.subject,
        year: pq.year,
        courseCode: COURSE_CODE_RE.test(pq.subject.trim()) ? pq.subject.trim().toUpperCase() : null,
        topics: pq.topics.map((t) => ({ name: t.name, probability: t.probability })),
        questions: doc?.questions || [],
        source: doc?.source || null,
        isOwner: pq.userId === userId,
        analyzed: pq.analyzed,
        createdAt: pq.createdAt,
      };
    }

    const dept = await this.prisma.departmentalPastQuestion.findFirst({
      where: { id: paperId, OR: [{ schoolId: null }, ...(schoolId ? [{ schoolId }] : [])] },
    });
    if (!dept) throw new NotFoundException('Past question not found.');
    let doc = await this.questionsDoc(dept.id);
    if (!doc) {
      const isPlaceholder = dept.questionText.startsWith('Uploaded Past Question Paper:');
      const questions = isPlaceholder ? [] : splitPaperText(dept.questionText, dept.courseTitle);
      doc = { questions, source: 'DEPARTMENTAL', extractedAt: new Date().toISOString() };
      if (questions.length) {
        await this.prisma.pqModelAnswer
          .create({ data: { pastQuestionId: dept.id, questionKey: PQ_QUESTIONS_KEY, answerJson: doc as unknown as object } })
          .catch(() => undefined);
      }
    }
    return {
      kind: 'DEPARTMENTAL' as const,
      id: dept.id,
      title: `${dept.courseCode} ${dept.academicYear} ${dept.examType}`,
      subject: dept.courseTitle,
      year: dept.academicYear,
      courseCode: dept.courseCode,
      topics: [] as Array<{ name: string; probability: number }>,
      questions: doc.questions,
      source: doc.source,
      isOwner: dept.uploadedById === userId,
      createdAt: dept.createdAt,
    };
  }

  private masterySubject(paper: { subject: string; courseCode: string | null }) {
    return {
      subjectKey: subjectKeyOf({ subject: paper.subject, courseCode: paper.courseCode }),
      subject: paper.courseCode || paper.subject || 'General',
    };
  }

  // ---------------------------------------------------------------------------
  // Papers
  // ---------------------------------------------------------------------------

  async listPapers(userId: string) {
    if (!userId) return { success: true, papers: [] };
    await this.sweepStaleSearches(userId).catch(() => undefined);
    const schoolId = await this.userSchoolId(userId);
    const papers = await this.prisma.pastQuestion.findMany({
      where: this.accessibleWhere(userId, schoolId),
      include: { topics: { orderBy: { probability: 'desc' }, take: 5 } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const docs = papers.length
      ? await this.prisma.pqModelAnswer.findMany({
          where: { pastQuestionId: { in: papers.map((p) => p.id) } },
          select: { pastQuestionId: true, questionKey: true, answerJson: true },
        })
      : [];
    const qCount = new Map<string, number>();
    const answerCount = new Map<string, number>();
    for (const d of docs) {
      if (d.questionKey === PQ_QUESTIONS_KEY) {
        qCount.set(d.pastQuestionId, ((d.answerJson as any)?.questions || []).length);
      } else if (d.questionKey !== PQ_JOB_KEY) {
        answerCount.set(d.pastQuestionId, (answerCount.get(d.pastQuestionId) || 0) + 1);
      }
    }
    return {
      success: true,
      papers: papers.map((p) => ({
        id: p.id,
        title: p.title,
        subject: p.subject,
        year: p.year,
        isMine: p.userId === userId,
        /** "Find a paper online" still searching in the background. */
        processing: !p.analyzed && p.userId === userId && Date.now() - p.createdAt.getTime() < 10 * 60 * 1000,
        questionCount: qCount.get(p.id) || 0,
        modelAnswersReady: answerCount.get(p.id) || 0,
        topTopics: p.topics.map((t) => ({ name: t.name, probability: t.probability })),
        createdAt: p.createdAt.toISOString(),
      })),
    };
  }

  async getPaper(userId: string, paperId: string) {
    const paper = await this.resolvePaper(userId, paperId);
    const cached = await this.prisma.pqModelAnswer.findMany({
      where: { pastQuestionId: paper.id, questionKey: { notIn: [PQ_QUESTIONS_KEY, PQ_JOB_KEY] } },
      select: { questionKey: true },
    });
    const ready = new Set(cached.map((c) => c.questionKey));
    const doc = await this.questionsDoc(paper.id).catch(() => null);
    return {
      success: true,
      paper: {
        ...paper,
        /** Where web-found questions came from (shown as "Source" links). */
        sources: doc?.source === 'WEB' ? doc.sources || [] : [],
        createdAt: paper.createdAt.toISOString(),
        questions: paper.questions.map((q) => ({ ...q, hasModelAnswer: ready.has(q.key) })),
        questionsAvailable: paper.questions.length > 0,
        processing: (paper as any).analyzed === false,
        hint:
          paper.questions.length > 0
            ? null
            : (paper as any).analyzed === false
              ? 'Still searching the web for this paper. We will notify you when it is ready.'
              : 'This paper was added before per-question view existed. Scan it again to get model answers and self-marking.',
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 1. Scan a paper from photos
  // ---------------------------------------------------------------------------

  async scanPaper(userId: string, dto: { images?: string[]; title?: string; subject?: string; year?: string }) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const images = (Array.isArray(dto?.images) ? dto.images : [])
      .map((s) => String(s || '').replace(/^data:image\/\w+;base64,/, '').replace(/\s+/g, ''))
      .filter((s) => s.length > 100);
    if (!images.length) throw new BadRequestException('Add at least one clear photo of the question paper.');
    if (images.length > MAX_SCAN_IMAGES) throw new BadRequestException(`You can scan up to ${MAX_SCAN_IMAGES} pages at a time.`);
    if (images.some((s) => s.length > MAX_IMAGE_BASE64_CHARS)) {
      throw new BadRequestException('One of the photos is too large. Please retake it at a lower quality.');
    }
    if (!(await this.openAi.hasConfiguredKey('SUMMARIZER'))) {
      throw new BadRequestException('Scanning is not available right now. Please try again later.');
    }

    const { usageId } = await this.premium.consume(userId, 'pq_scan');
    let createdId: string | null = null;
    try {
      // OCR (vision) in small batches so long papers stay within model limits.
      const texts: string[] = [];
      for (let i = 0; i < images.length; i += OCR_IMAGES_PER_CALL) {
        texts.push(await this.openAi.extractTextFromImageBatch(images.slice(i, i + OCR_IMAGES_PER_CALL)));
      }
      const paperText = texts.join('\n\n').trim();
      if (paperText.length < 20) {
        throw new BadRequestException("We couldn't read text from these photos. Use good lighting and keep the page flat.");
      }

      const raw = await this.openAi.chatCompletion({
        taskType: 'QUIZ',
        temperature: 0.1,
        maxTokens: 4000,
        systemPrompt: `You turn OCR text of a Nigerian exam / past question paper (WAEC, NECO, JAMB, university or school exam) into structured JSON.
Return ONLY valid JSON, no markdown:
{"subject": string, "year": string, "questions": [{"number": string, "text": string, "options": string[] (only for objective questions), "marks": number (only if printed), "topic": string}], "topics": [{"name": string, "probability": number}]}
Rules: keep question text faithful (fix obvious OCR errors only); "number" as printed (e.g. "1", "2a"); "topic" is the short syllabus topic each question tests (e.g. "Genetics", "Quadratic Equations");
"topics" lists the distinct topics in this paper with probability 50-100 = how likely the topic is to appear again. Use "Unknown" when subject/year are not visible.`,
        userPrompt: `${dto?.subject ? `Student says the subject is: ${dto.subject}\n` : ''}${dto?.year ? `Student says the year is: ${dto.year}\n` : ''}OCR text:\n${paperText.slice(0, 24000)}`,
      });
      const parsed = this.openAi.cleanJsonOutput<{
        subject?: string;
        year?: string;
        questions?: unknown[];
        topics?: Array<{ name?: string; probability?: number }>;
      }>(raw, {});

      const subject =
        String(dto?.subject || '').trim() ||
        (parsed.subject && !/^unknown/i.test(String(parsed.subject)) ? String(parsed.subject).trim() : '') ||
        'Unknown Subject';
      const year =
        String(dto?.year || '').trim() ||
        (parsed.year && !/^unknown/i.test(String(parsed.year)) ? String(parsed.year).trim() : '') ||
        'Unknown Year';
      const questions = normalizePqQuestions(parsed.questions, subject);
      if (!questions.length) {
        throw new BadRequestException("We couldn't find any questions on these photos. Try clearer photos of the question pages.");
      }

      // Topics: AI-provided, else derived from how often each topic appears on the paper.
      const topicMap = new Map<string, { name: string; probability: number }>();
      for (const t of Array.isArray(parsed.topics) ? parsed.topics : []) {
        const name = String(t?.name || '').trim().slice(0, 120);
        if (!name) continue;
        const p = Math.max(1, Math.min(100, Number(t?.probability) || 60));
        const k = topicKey(name);
        if (!topicMap.has(k) || topicMap.get(k)!.probability < p) topicMap.set(k, { name, probability: p });
      }
      const counts = new Map<string, { name: string; n: number }>();
      for (const q of questions) {
        const k = topicKey(q.topic);
        counts.set(k, { name: counts.get(k)?.name || q.topic, n: (counts.get(k)?.n || 0) + 1 });
      }
      for (const [k, c] of counts) {
        if (!topicMap.has(k)) {
          topicMap.set(k, { name: c.name, probability: Math.min(95, 50 + Math.round((c.n / questions.length) * 100)) });
        }
      }
      const topics = [...topicMap.values()].sort((a, b) => b.probability - a.probability).slice(0, 40);

      const schoolId = await this.userSchoolId(userId);
      const created = await this.prisma.pastQuestion.create({
        data: {
          userId,
          schoolId,
          title: String(dto?.title || '').trim().slice(0, 160) || `${subject} ${year} (scanned)`,
          subject: subject.slice(0, 160),
          year: year.slice(0, 40),
          fileUrl: null,
          analyzed: true,
        },
      });
      createdId = created.id;
      if (topics.length) {
        await this.prisma.pastQuestionTopic.createMany({
          data: topics.map((t) => ({ pastQuestionId: created.id, name: t.name, probability: t.probability })),
        });
      }
      const doc: StoredPqQuestionsDoc = { questions, source: 'SCAN', extractedAt: new Date().toISOString() };
      await this.prisma.pqModelAnswer.create({
        data: { pastQuestionId: created.id, questionKey: PQ_QUESTIONS_KEY, answerJson: doc as unknown as object },
      });

      return this.getPaper(userId, created.id);
    } catch (err) {
      this.logger.warn(`PQ scan failed for ${userId}: ${(err as Error)?.message}`);
      await this.premium.rollback(usageId);
      if (createdId) {
        await this.prisma.pqModelAnswer.deleteMany({ where: { pastQuestionId: createdId } }).catch(() => undefined);
        await this.prisma.pastQuestion.delete({ where: { id: createdId } }).catch(() => undefined);
      }
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('Scanning failed. You were not charged — please try again.');
    }
  }

  // ---------------------------------------------------------------------------
  // 1b. Find a past paper online (exam + subject + year) — uses 'pq_find'
  // ---------------------------------------------------------------------------

  /**
   * The AI searches the web for the real paper and copies its questions with source links.
   * It never invents questions: if the paper can't be found, nothing is charged.
   * A paper found once is cached and given free to the next student who asks for it.
   */
  async findPaperOnline(
    userId: string,
    dto: { examBody?: string; subject?: string; year?: string; paperType?: string; courseOrSchool?: string },
  ) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const examBody = String(dto?.examBody || '').trim().toUpperCase().replace(/[^A-Z_ -]/g, '').slice(0, 30) || 'WAEC';
    const subject = String(dto?.subject || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const year = String(dto?.year || '').trim().slice(0, 12);
    const paperType = String(dto?.paperType || '').trim().slice(0, 30);
    const courseOrSchool = String(dto?.courseOrSchool || '').trim().slice(0, 120);
    if (subject.length < 2) throw new BadRequestException('Enter the subject (e.g. Biology).');
    if (!/^(19|20)\d{2}(\/(19|20)?\d{2})?$/.test(year)) throw new BadRequestException('Enter the year, e.g. 2019.');
    const cacheSubject = `${examBody}|${subject.toLowerCase()}|${paperType.toLowerCase()}|${courseOrSchool.toLowerCase()}`;

    // Already found for someone else: free copy.
    const cached = await this.prisma.topicContent.findFirst({
      where: { examCode: 'PQ_WEB', subject: cacheSubject, topic: year, kind: 'PQ_PAPER' },
      orderBy: { createdAt: 'desc' },
    });
    if (cached) {
      const c = cached.contentJson as any;
      const saved = await this.saveFoundPaper(userId, c.title, c.subject || subject, year, c.questions, c.topics || [], c.sources || [], true);
      return { ...saved, partial: (c.questions || []).length < 20 };
    }

    const { usageId } = await this.premium.consume(userId, 'pq_find');
    const label = `${examBody.replace(/_/g, '-')} ${subject} ${year}${paperType ? ` ${paperType}` : ''}${courseOrSchool ? ` (${courseOrSchool})` : ''}`;
    // A "Searching..." paper appears in My Papers at once; the search runs in the background.
    const placeholder = await this.prisma.pastQuestion.create({
      data: {
        userId,
        schoolId: await this.userSchoolId(userId),
        title: `Searching: ${label}…`.slice(0, 160),
        subject: subject.slice(0, 160),
        year: year.slice(0, 40),
        analyzed: false,
      },
    });
    // Remember the charge so a restart mid-search can still refund it.
    await this.prisma.pqModelAnswer
      .create({ data: { pastQuestionId: placeholder.id, questionKey: PQ_JOB_KEY, answerJson: { usageId, label } as any } })
      .catch(() => undefined);
    void this.runFindJob(userId, placeholder.id, usageId, { label, subject, year, cacheSubject });
    return {
      success: true,
      queued: true,
      found: null,
      paperId: placeholder.id,
      message: `Searching the web for ${label}. Keep using the app: we'll notify you when it's ready (usually under a minute).`,
    };
  }

  /** Background part of "Find a paper online". Fills the placeholder paper, or removes it and refunds. */
  private async runFindJob(
    userId: string,
    paperId: string,
    usageId: string,
    job: { label: string; subject: string; year: string; cacheSubject: string },
  ) {
    const { label, subject, year, cacheSubject } = job;
    const fail = async (message: string) => {
      await this.premium.rollback(usageId);
      await this.prisma.pqModelAnswer.deleteMany({ where: { pastQuestionId: paperId } }).catch(() => undefined);
      await this.prisma.pastQuestion.delete({ where: { id: paperId } }).catch(() => undefined);
      this.notifyFind(userId, `Couldn't find ${label}`, message, null);
    };
    try {
      const { text, sources } = await this.openAi.webSearchCompletion({
        taskType: 'RESEARCH',
        systemPrompt: `You find REAL Nigerian past exam papers on the web for students (WAEC, NECO, JAMB/UTME, NABTEB, BECE, Post-UTME, university exams).
Search the web for the exact paper requested. Copy the questions exactly as they appear on the pages you found (objective options included). Do NOT write your own questions, do NOT fill gaps from memory, and do NOT mix papers from other years or subjects.
If you cannot find that specific paper's questions, return {"found": false, "reason": "..."}.
Return ONLY JSON:
{"found": true, "title": "WAEC Biology 2019 Objective", "subject": "Biology", "year": "2019",
 "questions": [{"number": "1", "text": "...", "options": ["A. ...","B. ...","C. ...","D. ..."], "topic": "Genetics"}],
 "topics": [{"name": "Genetics", "probability": 80}]}
Include up to 40 questions (keep each question complete; stop early rather than cut a question off). "topic" is the short syllabus topic each question tests. Keep the JSON compact.`,
        userPrompt: `Find this past question paper and extract its questions: ${label}`,
      });
      const parsed = this.openAi.cleanJsonOutput<any>(text, {});
      const questions = normalizePqQuestions(parsed?.questions, subject);
      if (!parsed?.found || !sources.length || questions.length < 3) {
        await fail(
          `We couldn't find the ${label} paper online${parsed?.reason ? ` (${String(parsed.reason).slice(0, 140)})` : ''}. You were not charged. Try another year, or scan the paper if you have it.`,
        );
        return;
      }
      const topics = (Array.isArray(parsed.topics) ? parsed.topics : [])
        .map((t: any) => ({ name: String(t?.name || '').trim().slice(0, 120), probability: Math.max(1, Math.min(100, Number(t?.probability) || 60)) }))
        .filter((t: any) => t.name)
        .slice(0, 40);
      const partial = questions.length < 20;
      const title = `${String(parsed.title || label).slice(0, 140)}${partial ? ' (partial)' : ''}`;
      await this.prisma.topicContent
        .create({
          data: { examCode: 'PQ_WEB', subject: cacheSubject, topic: year, kind: 'PQ_PAPER', contentJson: { title, subject, questions, topics, sources } as any },
        })
        .catch(() => undefined);
      await this.fillPaper(paperId, title, sources, questions, topics);
      this.notifyFind(
        userId,
        `Past paper ready: ${title}`,
        partial
          ? `${questions.length} questions found. The full paper is at the source links.`
          : `${questions.length} questions are ready to practise.`,
        paperId,
      );
    } catch (err) {
      this.logger.warn(`PQ find failed for ${userId}: ${(err as Error)?.message}`);
      await fail(`Searching for ${label} failed. You were not charged. Please try again.`);
    }
  }

  /** Turn the placeholder into the real paper (questions, topics, sources). */
  private async fillPaper(
    paperId: string,
    title: string,
    sources: Array<{ url: string; title: string }>,
    questions: StoredPqQuestion[],
    topics: Array<{ name: string; probability: number }>,
  ) {
    await this.prisma.pastQuestion.update({
      where: { id: paperId },
      data: { title, analyzed: true, fileUrl: sources[0]?.url || null },
    });
    if (topics.length) {
      await this.prisma.pastQuestionTopic.createMany({
        data: topics.map((t) => ({ pastQuestionId: paperId, name: t.name, probability: t.probability })),
      });
    }
    await this.prisma.pqModelAnswer.deleteMany({ where: { pastQuestionId: paperId, questionKey: PQ_JOB_KEY } }).catch(() => undefined);
    const doc: StoredPqQuestionsDoc = { questions, source: 'WEB', sources, extractedAt: new Date().toISOString() };
    await this.prisma.pqModelAnswer.create({
      data: { pastQuestionId: paperId, questionKey: PQ_QUESTIONS_KEY, answerJson: doc as unknown as object },
    });
  }

  private notifyFind(userId: string, title: string, body: string, paperId: string | null) {
    void this.notifications
      .dispatchNotification({
        userId,
        title,
        body,
        category: 'ACADEMIC',
        deepLink: paperId ? `/pqStudy?pastQuestionId=${paperId}` : '/pqStudy',
        dataJson: { type: 'PQ_FIND', paperId },
        channels: { inApp: true, push: true, email: false },
      } as any)
      .catch(() => undefined);
  }

  /** Searches lost to a server restart: refund and remove them. */
  private async sweepStaleSearches(userId: string) {
    const stale = await this.prisma.pastQuestion.findMany({
      where: { userId, analyzed: false, createdAt: { lt: new Date(Date.now() - 10 * 60 * 1000) } },
      select: { id: true },
    });
    for (const p of stale) {
      const job = await this.prisma.pqModelAnswer.findFirst({ where: { pastQuestionId: p.id, questionKey: PQ_JOB_KEY } });
      const usageId = (job?.answerJson as any)?.usageId;
      if (usageId) await this.premium.rollback(usageId).catch(() => undefined);
      await this.prisma.pqModelAnswer.deleteMany({ where: { pastQuestionId: p.id } }).catch(() => undefined);
      await this.prisma.pastQuestion.delete({ where: { id: p.id } }).catch(() => undefined);
    }
  }

  private async saveFoundPaper(
    userId: string,
    title: string,
    subject: string,
    year: string,
    questions: StoredPqQuestion[],
    topics: Array<{ name: string; probability: number }>,
    sources: Array<{ url: string; title: string }>,
    fromCache: boolean,
  ) {
    // Same paper already in this student's list: just open it.
    const existing = await this.prisma.pastQuestion.findFirst({
      where: { userId, title, year },
      select: { id: true },
    });
    if (existing) return { ...(await this.getPaper(userId, existing.id)), success: true, found: true, fromCache };

    const created = await this.prisma.pastQuestion.create({
      data: {
        userId,
        schoolId: await this.userSchoolId(userId),
        title,
        subject: subject.slice(0, 160),
        year: year.slice(0, 40),
        fileUrl: sources[0]?.url || null,
        analyzed: true,
      },
    });
    if (topics.length) {
      await this.prisma.pastQuestionTopic.createMany({
        data: topics.map((t) => ({ pastQuestionId: created.id, name: t.name, probability: t.probability })),
      });
    }
    const doc: StoredPqQuestionsDoc = { questions, source: 'WEB', sources, extractedAt: new Date().toISOString() };
    await this.prisma.pqModelAnswer.create({
      data: { pastQuestionId: created.id, questionKey: PQ_QUESTIONS_KEY, answerJson: doc as unknown as object },
    });
    return { ...(await this.getPaper(userId, created.id)), success: true, found: true, fromCache, sources };
  }

  // ---------------------------------------------------------------------------
  // 2. Topic frequency (free)
  // ---------------------------------------------------------------------------

  async frequency(userId: string, subject?: string) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const schoolId = await this.userSchoolId(userId);
    const all = await this.prisma.pastQuestion.findMany({
      where: this.accessibleWhere(userId, schoolId),
      select: { id: true, subject: true, year: true, topics: { select: { name: true } } },
      take: 500,
      orderBy: { createdAt: 'desc' },
    });

    const subjects = [...new Set(all.map((p) => p.subject).filter((s) => s && s !== 'Unknown Subject'))].sort();
    const wanted = String(subject || '').trim().toLowerCase();
    const papers = wanted
      ? all.filter((p) => p.subject.toLowerCase().includes(wanted) || wanted.includes(p.subject.toLowerCase()))
      : all;

    // Question-level topics from stored question docs enrich topic rows.
    const docs = papers.length
      ? await this.prisma.pqModelAnswer.findMany({
          where: { pastQuestionId: { in: papers.map((p) => p.id) }, questionKey: PQ_QUESTIONS_KEY },
          select: { pastQuestionId: true, answerJson: true },
        })
      : [];
    const qTopics = new Map<string, string[]>();
    for (const d of docs) {
      const qs = ((d.answerJson as any)?.questions || []) as StoredPqQuestion[];
      qTopics.set(d.pastQuestionId, qs.map((q) => q.topic).filter(Boolean));
    }

    const yearsSet = new Set<string>();
    const topicMap = new Map<string, { name: string; years: Set<string>; papers: Set<string>; questions: number }>();
    for (const p of papers) {
      const y = yearOf(p.year) || 'Unknown';
      yearsSet.add(y);
      const names = [...p.topics.map((t) => t.name), ...(qTopics.get(p.id) || [])];
      for (const name of names) {
        const k = topicKey(name);
        if (!k || k === 'general') continue;
        const e = topicMap.get(k) || { name, years: new Set<string>(), papers: new Set<string>(), questions: 0 };
        if (e.name === e.name.toLowerCase() && name !== name.toLowerCase()) e.name = name; // prefer "Genetics" over "genetics"
        e.years.add(y);
        e.papers.add(p.id);
        e.questions += 1;
        topicMap.set(k, e);
      }
    }

    const known = [...yearsSet].filter((y) => y !== 'Unknown').sort();
    const lastYears = known.slice(-10);
    const years = yearsSet.has('Unknown') ? [...lastYears, 'Unknown'] : lastYears;
    const yearWindow = new Set(years);
    const totalYears = years.length;

    const topics = [...topicMap.values()]
      .map((t) => {
        const ys = [...t.years].filter((y) => yearWindow.has(y)).sort();
        const count = ys.length;
        return {
          name: t.name,
          count,
          years: ys,
          papers: t.papers.size,
          questions: t.questions,
          share: totalYears ? Math.round((count / totalYears) * 100) : 0,
          label: `Appeared in ${count} of the last ${totalYears} year${totalYears === 1 ? '' : 's'}`,
        };
      })
      .filter((t) => t.count > 0)
      .sort((a, b) => b.count - a.count || b.questions - a.questions || a.name.localeCompare(b.name))
      .slice(0, 60);

    return {
      success: true,
      subject: subject || null,
      subjects,
      totalPapers: papers.length,
      years,
      topics,
      includesSchoolPapers: Boolean(schoolId),
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Model answers (cached = free; generating consumes 'model_answer')
  // ---------------------------------------------------------------------------

  private findQuestion(paper: { questions: StoredPqQuestion[] }, questionKey: string) {
    const q = paper.questions.find((x) => x.key === questionKey);
    if (!q) throw new NotFoundException('Question not found on this paper.');
    return q;
  }

  async getModelAnswer(userId: string, paperId: string, questionKey: string) {
    if (questionKey === PQ_QUESTIONS_KEY) throw new NotFoundException('Question not found on this paper.');
    const paper = await this.resolvePaper(userId, paperId);
    const question = this.findQuestion(paper, questionKey);
    const row = await this.prisma.pqModelAnswer.findUnique({
      where: { pastQuestionId_questionKey: { pastQuestionId: paper.id, questionKey } },
    });
    return {
      success: true,
      cached: Boolean(row),
      question,
      answer: (row?.answerJson as unknown as PqModelAnswerJson) || null,
    };
  }

  async generateModelAnswer(userId: string, paperId: string, questionKey: string) {
    const existing = await this.getModelAnswer(userId, paperId, questionKey);
    if (existing.answer) return existing;
    const paper = await this.resolvePaper(userId, paperId);
    const question = existing.question;

    const { usageId } = await this.premium.consume(userId, 'model_answer');
    try {
      const raw = await this.openAi.chatCompletion({
        taskType: 'QUIZ',
        temperature: 0.2,
        maxTokens: 1500,
        systemPrompt: `You are a Nigerian chief examiner writing the official marking scheme answer for one exam question.
Return ONLY valid JSON, no markdown:
{"steps": string[] (clear numbered working / explanation steps, 2-8 items), "finalAnswer": string, "markingPoints": [{"point": string, "marks": number}], "commonMistakes": string[] (1-4), "topic": string}
For objective questions, state the correct option letter and why the others are wrong in the steps. Marks in markingPoints should add up to the question's marks when given.`,
        userPrompt: `Subject: ${paper.subject} (${paper.year})\nQuestion ${question.number}${question.marks ? ` [${question.marks} marks]` : ''}:\n${question.text}${
          question.options?.length ? `\nOptions:\n${question.options.join('\n')}` : ''
        }`,
      });
      const p = this.openAi.cleanJsonOutput<Partial<PqModelAnswerJson> & { markingPoints?: unknown[] }>(raw, {});
      const steps = Array.isArray(p.steps) ? p.steps.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 12) : [];
      const finalAnswer = String(p.finalAnswer ?? '').trim();
      if (!steps.length || !finalAnswer) throw new Error('Invalid model answer JSON');
      const answer: PqModelAnswerJson = {
        steps,
        finalAnswer: finalAnswer.slice(0, 3000),
        markingPoints: (Array.isArray(p.markingPoints) ? p.markingPoints : [])
          .map((m: any) => ({ point: String(m?.point ?? '').trim().slice(0, 400), marks: Math.max(0, Number(m?.marks) || 0) }))
          .filter((m) => m.point)
          .slice(0, 12),
        commonMistakes: Array.isArray(p.commonMistakes)
          ? p.commonMistakes.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 6)
          : [],
        topic: String(p.topic ?? '').trim().slice(0, 120) || question.topic,
        generatedAt: new Date().toISOString(),
      };
      try {
        await this.prisma.pqModelAnswer.create({
          data: { pastQuestionId: paper.id, questionKey, answerJson: answer as unknown as object },
        });
      } catch (e: any) {
        if (e?.code === 'P2002') {
          // Someone generated it at the same moment: theirs is shared, this one is free.
          await this.premium.rollback(usageId);
          return this.getModelAnswer(userId, paperId, questionKey);
        }
        throw e;
      }
      return { success: true, cached: false, question, answer };
    } catch (err) {
      this.logger.warn(`Model answer failed ${paperId}/${questionKey}: ${(err as Error)?.message}`);
      await this.premium.rollback(usageId);
      throw new BadRequestException('Could not generate the model answer. You were not charged — please try again.');
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Self-mark -> topic mastery (+ wrong answers go to the review deck)
  // ---------------------------------------------------------------------------

  async selfMark(userId: string, paperId: string, dto: { questionKey?: string; correct?: boolean }) {
    const questionKey = String(dto?.questionKey || '');
    if (!questionKey) throw new BadRequestException('questionKey is required.');
    const paper = await this.resolvePaper(userId, paperId);
    const question = this.findQuestion(paper, questionKey);
    const correct = Boolean(dto?.correct);
    const { subjectKey, subject } = this.masterySubject(paper);
    await this.mastery.record(userId, [{ subjectKey, subject, topic: question.topic, correct }]);

    let addedToReview = false;
    if (!correct) {
      const ans = await this.prisma.pqModelAnswer.findUnique({
        where: { pastQuestionId_questionKey: { pastQuestionId: paper.id, questionKey } },
      });
      const answer = ans?.answerJson as unknown as PqModelAnswerJson | undefined;
      if (answer?.finalAnswer) {
        const n = await this.mastery.addReviewItems(userId, [
          {
            sourceType: 'PAST_QUESTION',
            sourceId: paper.id,
            subjectKey,
            subject,
            topic: question.topic,
            question: {
              type: 'FLASHCARD',
              prompt: question.text.slice(0, 1500),
              answer: answer.finalAnswer.slice(0, 1500),
              explanation: answer.steps.slice(0, 4).join('\n'),
            },
            wrong: true,
          },
        ]);
        addedToReview = n > 0;
      }
    }
    return { success: true, correct, topic: question.topic, subjectKey, addedToReview };
  }
}
