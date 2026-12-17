import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { OpenAiService } from '../ai/services/openai.service.js';
import { PdfParserService } from '../ai/services/pdf-parser.service.js';
import { TeacherService } from './teacher.service.js';
import {
  assertSessionOpenForWrite,
  assertTermOpenForWrite,
  isSessionClosed,
  pickDefaultOpenTerm,
} from '../../common/utils/term-lock.util.js';

export type ExamPaperStatus = 'DRAFT' | 'PENDING_REVIEW' | 'CHANGES_REQUESTED' | 'APPROVED';
export type ExamDifficulty = 'EASY' | 'MEDIUM' | 'HARD' | 'MIXED';
export type ExamMode = 'OBJECTIVES' | 'THEORY' | 'BOTH';

export interface ObjectiveQuestion {
  question: string;
  options: string[];
  /** Letter of the right option: A, B, C, D or E. */
  answer: string;
}
export interface TheoryQuestion {
  question: string;
  marks?: number | null;
  /** Short marking guide for the teacher and the reviewer. Never printed on the question paper. */
  guide?: string;
}
export interface ExamSections {
  objectives: { title: string; instruction: string; questions: ObjectiveQuestion[] };
  theory: { title: string; instruction: string; answerCount?: number | null; questions: TheoryQuestion[] };
}

export interface GenerateExamPaperInput {
  subjectId: string;
  classId?: string;
  sessionId?: string;
  termId?: string;
  title?: string;
  durationText?: string;
  instructions?: string;
  mode?: ExamMode;
  difficulty?: ExamDifficulty;
  /** Exact counts. */
  objectiveCount?: number;
  theoryCount?: number;
  /** Or a total plus the share of objectives (0–100). Used only when the counts are missing. */
  totalQuestions?: number;
  objectivePercent?: number;
  optionsPerQuestion?: number;
  /** "Answer only N questions" in the theory section. Empty = answer all. */
  theoryAnswerCount?: number;
  includeMarkingGuide?: boolean;
  noteIds?: string[];
  noteText?: string;
  fileBase64?: string;
  fileName?: string;
  mimeType?: string;
}

export interface UpdateExamPaperInput {
  title?: string;
  durationText?: string;
  instructions?: string;
  sessionId?: string | null;
  termId?: string | null;
  sections?: unknown;
}

const MAX_OBJECTIVES = 100;
const MAX_THEORY = 30;
const EDITABLE_BY_TEACHER: ExamPaperStatus[] = ['DRAFT', 'CHANGES_REQUESTED'];
const LETTERS = ['A', 'B', 'C', 'D', 'E'];

const clampInt = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};
const cleanStr = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, max);

@Injectable()
export class ExamPapersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly openAi: OpenAiService,
    private readonly pdfParser: PdfParserService,
    private readonly teacherService: TeacherService,
  ) {}

  // ───────────────────────── helpers ─────────────────────────

  private async teacherContext(userId: string) {
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { userId },
      select: { id: true, schoolId: true, user: { select: { fullName: true } } },
    });
    if (!profile?.schoolId) {
      throw new ForbiddenException('Only teachers in a school can create exam papers.');
    }
    return { schoolId: profile.schoolId, teacherName: profile.user?.fullName || 'Teacher' };
  }

  /** The subjects (each tied to one class) this teacher is allowed to set papers for. */
  private async allowedSubjects(userId: string) {
    const courses = await this.teacherService.getAssignedCourses(userId);
    return courses as Array<{
      id: string;
      name: string;
      courseCode: string;
      classId: string;
      className: string;
      levelCode?: string | null;
    }>;
  }

  private async assertTeacherSubject(userId: string, subjectId: string, classId?: string) {
    if (!subjectId) throw new BadRequestException('Choose the subject first.');
    const subjects = await this.allowedSubjects(userId);
    const subject = subjects.find((s) => s.id === subjectId);
    if (!subject) {
      throw new ForbiddenException('You can only set exams for subjects in classes you are assigned to.');
    }
    if (classId && subject.classId !== classId) {
      throw new BadRequestException('That subject does not belong to the class you picked.');
    }
    return subject;
  }

  /** Validates session/term belong to the school and returns their names. */
  private async resolvePeriod(schoolId: string, sessionId?: string | null, termId?: string | null) {
    let session: { id: string; name: string } | null = null;
    let term: { id: string; name: string; sessionId: string } | null = null;
    if (termId) {
      term = await this.prisma.academicTerm.findFirst({
        where: { id: termId, session: { schoolId } },
        select: { id: true, name: true, sessionId: true },
      });
      if (!term) throw new BadRequestException('That term was not found in your school.');
      sessionId = sessionId || term.sessionId;
      if (term.sessionId !== sessionId) {
        throw new BadRequestException('That term is not in the session you picked.');
      }
    }
    if (sessionId) {
      session = await this.prisma.academicSession.findFirst({
        where: { id: sessionId, schoolId },
        select: { id: true, name: true },
      });
      if (!session) throw new BadRequestException('That session was not found in your school.');
    }
    if (!session && !term) {
      // Default to the current term when it is open, otherwise the latest
      // open enabled term (a closed term never receives new papers).
      const allTerms = await this.prisma.academicTerm.findMany({
        where: { session: { schoolId } },
        select: {
          id: true,
          name: true,
          sessionId: true,
          isCurrent: true,
          isEnabled: true,
          isClosed: true,
          startDate: true,
          createdAt: true,
          session: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      const picked = pickDefaultOpenTerm(allTerms);
      if (picked) {
        term = { id: picked.id, name: picked.name, sessionId: picked.sessionId };
        session = { id: picked.session.id, name: picked.session.name };
      } else {
        session = await this.prisma.academicSession.findFirst({
          where: { schoolId, isCurrent: true },
          select: { id: true, name: true },
        });
      }
    }
    return {
      sessionId: session?.id || null,
      sessionName: session?.name || '',
      termId: term?.id || null,
      termName: term?.name || '',
    };
  }

  /** Papers tied to a closed term (or a fully closed session) are final. */
  private async assertPeriodOpen(termId?: string | null, sessionId?: string | null) {
    if (termId) await assertTermOpenForWrite(this.prisma, termId);
    else if (sessionId) await assertSessionOpenForWrite(this.prisma, sessionId);
  }

  private emptySections(): ExamSections {
    return {
      objectives: { title: 'Section A', instruction: 'Answer all questions in this section.', questions: [] },
      theory: { title: 'Section B', instruction: 'Answer all questions in this section.', answerCount: null, questions: [] },
    };
  }

  /** Cleans whatever the client or the AI sent into a safe sections object. */
  private normalizeSections(raw: unknown): ExamSections {
    const base = this.emptySections();
    const r = (raw && typeof raw === 'object' ? raw : {}) as any;
    const obj = r.objectives && typeof r.objectives === 'object' ? r.objectives : {};
    const th = r.theory && typeof r.theory === 'object' ? r.theory : {};

    const objectives: ObjectiveQuestion[] = (Array.isArray(obj.questions) ? obj.questions : [])
      .slice(0, MAX_OBJECTIVES)
      .map((q: any) => {
        const options = (Array.isArray(q?.options) ? q.options : [])
          .map((o: unknown) => cleanStr(o, 300).replace(/^\(?[A-Ea-e][).:]\s+/, ''))
          .filter(Boolean)
          .slice(0, 5);
        let answer = cleanStr(q?.answer ?? q?.correctAnswer, 5).toUpperCase().replace(/[^A-E0-9]/g, '');
        if (/^[0-4]$/.test(answer)) answer = LETTERS[Number(answer)];
        if (!LETTERS.slice(0, options.length).includes(answer)) answer = '';
        return { question: cleanStr(q?.question, 1000), options, answer };
      })
      .filter((q: ObjectiveQuestion) => q.question && q.options.length >= 2);

    const theory: TheoryQuestion[] = (Array.isArray(th.questions) ? th.questions : [])
      .slice(0, MAX_THEORY)
      .map((q: any) => {
        const marksNum = Number(q?.marks);
        return {
          question: cleanStr(q?.question, 2000),
          marks: Number.isFinite(marksNum) && marksNum > 0 ? Math.min(100, Math.round(marksNum)) : null,
          guide: cleanStr(q?.guide, 2000),
        };
      })
      .filter((q: TheoryQuestion) => q.question);

    const answerCountNum = Number(th.answerCount);
    const answerCount =
      Number.isFinite(answerCountNum) && answerCountNum > 0 && answerCountNum < theory.length
        ? Math.round(answerCountNum)
        : null;

    return {
      objectives: {
        title: cleanStr(obj.title, 80) || base.objectives.title,
        instruction: cleanStr(obj.instruction, 300) || base.objectives.instruction,
        questions: objectives,
      },
      theory: {
        title: cleanStr(th.title, 80) || base.theory.title,
        instruction:
          cleanStr(th.instruction, 300) ||
          (answerCount ? `Answer only ${answerCount} questions.` : base.theory.instruction),
        answerCount,
        questions: theory,
      },
    };
  }

  private countQuestions(sections: ExamSections) {
    return sections.objectives.questions.length + sections.theory.questions.length;
  }

  private toView(paper: any, opts: { includeSchool?: any } = {}) {
    const sections = this.normalizeSections(paper.sectionsJson);
    return {
      id: paper.id,
      schoolId: paper.schoolId,
      teacherId: paper.userId,
      teacherName: paper.teacherName,
      classId: paper.classId,
      className: paper.className,
      subjectId: paper.subjectId,
      subjectName: paper.subjectName,
      sessionId: paper.sessionId,
      sessionName: paper.sessionName,
      termId: paper.termId,
      termName: paper.termName,
      termIsClosed: Boolean(paper.__termIsClosed),
      title: paper.title,
      durationText: paper.durationText,
      instructions: paper.instructions,
      difficulty: paper.difficulty,
      settings: paper.settingsJson || {},
      sections,
      objectiveCount: sections.objectives.questions.length,
      theoryCount: sections.theory.questions.length,
      status: paper.status as ExamPaperStatus,
      reviewNote: paper.reviewNote,
      reviewedByName: paper.reviewedByName,
      reviewedAt: paper.reviewedAt,
      submittedAt: paper.submittedAt,
      createdAt: paper.createdAt,
      updatedAt: paper.updatedAt,
      ...(opts.includeSchool ? { school: opts.includeSchool } : {}),
    };
  }

  /** Flags papers whose term is closed (read-only in the UI). Mutations already reject closed terms. */
  private async markTermClosed<T extends { termId?: string | null }>(rows: T[]): Promise<T[]> {
    const ids = [...new Set(rows.map((r) => r.termId).filter((x): x is string => Boolean(x)))];
    if (!ids.length) return rows;
    const closed = await this.prisma.academicTerm.findMany({
      where: { id: { in: ids }, isClosed: true },
      select: { id: true },
    });
    const closedIds = new Set(closed.map((t) => t.id));
    return rows.map((r) => ({ ...r, __termIsClosed: Boolean(r.termId && closedIds.has(r.termId)) }));
  }

  private toListItem(paper: any) {
    const sections = this.normalizeSections(paper.sectionsJson);
    return {
      id: paper.id,
      title: paper.title,
      teacherId: paper.userId,
      teacherName: paper.teacherName,
      classId: paper.classId,
      className: paper.className,
      subjectId: paper.subjectId,
      subjectName: paper.subjectName,
      sessionName: paper.sessionName,
      termName: paper.termName,
      termIsClosed: Boolean(paper.__termIsClosed),
      difficulty: paper.difficulty,
      objectiveCount: sections.objectives.questions.length,
      theoryCount: sections.theory.questions.length,
      status: paper.status as ExamPaperStatus,
      reviewNote: paper.reviewNote,
      submittedAt: paper.submittedAt,
      reviewedAt: paper.reviewedAt,
      updatedAt: paper.updatedAt,
    };
  }

  private async schoolHeader(schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { name: true, logoUrl: true, address: true, institutionType: true },
    });
    return school
      ? {
          name: school.name,
          logoUrl: school.logoUrl,
          address: school.address,
          institutionType: school.institutionType,
        }
      : null;
  }

  private async notifySchoolAdmins(schoolId: string, title: string, body: string, paperId: string) {
    const admins = await this.prisma.membership.findMany({
      where: { schoolId, role: 'SCHOOL_ADMIN', status: 'ACTIVE' },
      select: { userId: true, isRestrictedAdmin: true, adminPermissions: true },
    });
    for (const a of admins) {
      if (a.isRestrictedAdmin && !(a.adminPermissions || []).includes('RESULTS')) continue;
      void this.notifications
        .dispatchNotification({
          userId: a.userId,
          schoolId,
          title,
          body,
          category: 'SCHOOL',
          deepLink: `/schoolAdmin/examPapers?id=${paperId}`,
        })
        .catch(() => {});
    }
  }

  // ───────────────────────── source text ─────────────────────────

  private async collectSource(userId: string, schoolId: string, subjectId: string, input: GenerateExamPaperInput) {
    const segments: string[] = [];
    const sourceNames: string[] = [];

    const noteIds = Array.isArray(input.noteIds) ? input.noteIds.filter(Boolean).slice(0, 10) : [];
    if (noteIds.length) {
      const notes = await this.prisma.note.findMany({
        // Only the teacher's own notes, or class notes for this subject in this school.
        where: {
          id: { in: noteIds },
          OR: [{ userId }, { schoolId, subjectId }],
        },
        select: { title: true, summary: true, listsOfTopic: true },
      });
      for (const n of notes) {
        const topics = Array.isArray(n.listsOfTopic) ? (n.listsOfTopic as string[]).join(', ') : '';
        segments.push(`Note: ${n.title}\n${topics ? `Topics: ${topics}\n` : ''}${n.summary || ''}`);
        sourceNames.push(n.title);
      }
    }

    if (input.fileBase64) {
      const lowerName = (input.fileName || '').toLowerCase();
      const mime = (input.mimeType || '').toLowerCase();
      const clean = input.fileBase64.includes('base64,')
        ? input.fileBase64.split('base64,')[1]
        : input.fileBase64;
      let text = '';
      if (mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|heic)$/i.test(lowerName)) {
        text = await this.openAi.extractTextFromImageBatch([clean]);
      } else if (mime.includes('pdf') || lowerName.endsWith('.pdf')) {
        text = await this.pdfParser.extractTextFromPdfBuffer(Buffer.from(clean, 'base64'));
      } else {
        text = await this.teacherService.extractTextFromUploadedNote({
          fileBase64: clean,
          fileName: input.fileName,
          mimeType: input.mimeType,
        });
      }
      if (text?.trim()) {
        segments.push(`Uploaded file (${input.fileName || 'note'}):\n${text.trim()}`);
        sourceNames.push(input.fileName || 'Uploaded file');
      }
    }

    if (input.noteText?.trim()) {
      segments.push(input.noteText.trim());
      sourceNames.push('Typed / pasted text');
    }

    const combined = segments.join('\n\n').trim();
    if (combined.length < 40) {
      throw new BadRequestException(
        'Add your notes first: upload a file (PDF, Word, text or a photo), pick one of your lesson notes, or paste the topics you taught.',
      );
    }
    return { text: combined.slice(0, 24000), sourceNames };
  }

  // ───────────────────────── AI generation ─────────────────────────

  private async aiGenerate(params: {
    schoolType: string;
    className: string;
    levelCode?: string | null;
    subjectName: string;
    termName: string;
    difficulty: ExamDifficulty;
    objectiveCount: number;
    theoryCount: number;
    optionsPerQuestion: number;
    includeGuide: boolean;
    source: string;
    avoid?: string[];
  }): Promise<{ objectives: any[]; theory: any[] }> {
    const {
      schoolType, className, levelCode, subjectName, termName, difficulty,
      objectiveCount, theoryCount, optionsPerQuestion, includeGuide, source, avoid,
    } = params;
    const difficultyText =
      difficulty === 'EASY'
        ? 'EASY: simple recall and definitions, short and clear wording.'
        : difficulty === 'HARD'
          ? 'HARD: application, reasoning and problem-solving; still within what this class was taught.'
          : difficulty === 'MIXED'
            ? 'MIXED: about 40% easy, 40% medium, 20% hard.'
            : 'MEDIUM: standard school exam level, understanding plus some application.';
    const letters = LETTERS.slice(0, optionsPerQuestion).join(', ');

    const systemPrompt = `You are an experienced Nigerian ${schoolType.toLowerCase()} school examiner setting a ${termName || 'term'} examination.
Class: ${className}${levelCode ? ` (level ${levelCode})` : ''}. Subject: ${subjectName}.
Write questions ONLY from the teacher's notes below, at the right level for this exact class. Use simple, clear English suitable for the pupils' age; for young/primary classes keep sentences short and familiar.
Difficulty: ${difficultyText}
Rules:
- Write EXACTLY ${objectiveCount} objective questions and EXACTLY ${theoryCount} theory questions.
- Objective questions: mix fill-in-the-gap ("________") and direct questions, like real Nigerian school exams. Each has exactly ${optionsPerQuestion} short options (${letters}), only one correct. Do not put letters inside the option text. Vary which letter is correct.
- Theory questions: open questions such as "What is…", "List (5)…", "Explain…", "Draw…"${includeGuide ? ', each with a short marking guide (key points expected)' : ''}. Give sensible marks for each.
- No repeated questions. No questions about things not in the notes.${avoid?.length ? `\n- Do NOT repeat any of these existing questions: ${avoid.slice(0, 80).map((q) => `"${q.slice(0, 120)}"`).join('; ')}` : ''}
Return ONLY valid JSON:
{"objectives":[{"question":"...","options":["...","..."],"answer":"A"}],"theory":[{"question":"...","marks":5${includeGuide ? ',"guide":"..."' : ''}}]}`;

    const raw = await this.openAi.chatCompletion({
      taskType: 'QUIZ',
      systemPrompt,
      userPrompt: `Teacher's notes:\n\n${source}\n\nWrite ${objectiveCount} objective and ${theoryCount} theory questions now.`,
      temperature: 0.4,
      maxTokens: Math.min(16000, 800 + objectiveCount * 140 + theoryCount * (includeGuide ? 260 : 120)),
    });
    const parsed = this.openAi.cleanJsonOutput<{ objectives?: any[]; theory?: any[] }>(raw, {
      objectives: [],
      theory: [],
    });
    return {
      objectives: Array.isArray(parsed.objectives) ? parsed.objectives : [],
      theory: Array.isArray(parsed.theory) ? parsed.theory : [],
    };
  }

  // ───────────────────────── teacher API ─────────────────────────

  /** Classes → subjects the teacher may use, plus the school's sessions and terms. */
  async getTeacherOptions(userId: string) {
    const { schoolId } = await this.teacherContext(userId);
    const subjects = await this.allowedSubjects(userId);
    const classMap = new Map<string, { id: string; name: string; subjects: { id: string; name: string; courseCode: string }[] }>();
    for (const s of subjects) {
      if (!classMap.has(s.classId)) classMap.set(s.classId, { id: s.classId, name: s.className, subjects: [] });
      classMap.get(s.classId)!.subjects.push({ id: s.id, name: s.name, courseCode: s.courseCode });
    }
    const sessions = await this.prisma.academicSession.findMany({
      where: { schoolId },
      select: {
        id: true,
        name: true,
        isCurrent: true,
        terms: {
          select: {
            id: true,
            name: true,
            isCurrent: true,
            isEnabled: true,
            isClosed: true,
            startDate: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const defaultTerm = pickDefaultOpenTerm(sessions.flatMap((s) => s.terms));
    const defaultSession = defaultTerm
      ? sessions.find((s) => s.terms.some((t) => t.id === defaultTerm.id))
      : null;
    return {
      classes: Array.from(classMap.values()),
      sessions: sessions.map((s) => ({
        id: s.id,
        name: s.name,
        isCurrent: s.isCurrent,
        isClosed: isSessionClosed(s.terms),
        terms: s.terms.map((t) => ({
          id: t.id,
          name: t.name,
          isCurrent: t.isCurrent,
          isEnabled: t.isEnabled,
          isClosed: t.isClosed,
        })),
      })),
      defaultSessionId: defaultSession?.id ?? null,
      defaultTermId: defaultTerm?.id ?? null,
      allTermsClosed: !defaultTerm && sessions.some((s) => s.terms.length > 0),
    };
  }

  async listTeacherPapers(userId: string, filters: { status?: string; subjectId?: string; classId?: string }) {
    const rows = await this.prisma.examPaper.findMany({
      where: {
        userId,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.subjectId ? { subjectId: filters.subjectId } : {}),
        ...(filters.classId ? { classId: filters.classId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return (await this.markTermClosed(rows)).map((r) => this.toListItem(r));
  }

  async getTeacherPaper(userId: string, id: string) {
    const paper = await this.prisma.examPaper.findFirst({ where: { id, userId } });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    const [flagged] = await this.markTermClosed([paper]);
    return this.toView(flagged, { includeSchool: await this.schoolHeader(paper.schoolId) });
  }

  async generate(userId: string, input: GenerateExamPaperInput) {
    const { schoolId, teacherName } = await this.teacherContext(userId);
    const subject = await this.assertTeacherSubject(userId, input.subjectId, input.classId);
    const period = await this.resolvePeriod(schoolId, input.sessionId, input.termId);
    await this.assertPeriodOpen(period.termId, period.sessionId);

    const mode: ExamMode = ['OBJECTIVES', 'THEORY', 'BOTH'].includes(String(input.mode))
      ? (input.mode as ExamMode)
      : 'BOTH';
    const difficulty: ExamDifficulty = ['EASY', 'MEDIUM', 'HARD', 'MIXED'].includes(String(input.difficulty))
      ? (input.difficulty as ExamDifficulty)
      : 'MEDIUM';

    let objectiveCount = clampInt(input.objectiveCount, 0, MAX_OBJECTIVES, -1);
    let theoryCount = clampInt(input.theoryCount, 0, MAX_THEORY, -1);
    if (objectiveCount < 0 && theoryCount < 0 && input.totalQuestions) {
      const total = clampInt(input.totalQuestions, 1, MAX_OBJECTIVES + MAX_THEORY, 20);
      const pct = clampInt(input.objectivePercent, 0, 100, 75);
      objectiveCount = Math.min(MAX_OBJECTIVES, Math.round((total * pct) / 100));
      theoryCount = Math.min(MAX_THEORY, total - objectiveCount);
    }
    if (objectiveCount < 0) objectiveCount = mode === 'THEORY' ? 0 : 20;
    if (theoryCount < 0) theoryCount = mode === 'OBJECTIVES' ? 0 : 5;
    if (mode === 'OBJECTIVES') theoryCount = 0;
    if (mode === 'THEORY') objectiveCount = 0;
    if (objectiveCount + theoryCount === 0) {
      throw new BadRequestException('Ask for at least one question.');
    }
    const optionsPerQuestion = clampInt(input.optionsPerQuestion, 3, 5, 4);
    const includeGuide = input.includeMarkingGuide !== false;

    if (!(await this.openAi.hasConfiguredKey('QUIZ'))) {
      throw new BadRequestException('AI question writing is not set up yet. Please contact StudentSpark support.');
    }

    const { text, sourceNames } = await this.collectSource(userId, schoolId, subject.id, input);
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { institutionType: true },
    });

    const aiBase = {
      schoolType: String(school?.institutionType || 'SECONDARY'),
      className: subject.className,
      levelCode: subject.levelCode,
      subjectName: subject.name,
      termName: period.termName,
      difficulty,
      optionsPerQuestion,
      includeGuide,
      source: text,
    };
    const first = await this.aiGenerate({ ...aiBase, objectiveCount, theoryCount });
    let objectives = first.objectives;
    let theory = first.theory;

    // One top-up call if the AI came back short.
    const missingObj = Math.max(0, objectiveCount - objectives.length);
    const missingTh = Math.max(0, theoryCount - theory.length);
    if (missingObj + missingTh > 0 && missingObj + missingTh >= Math.ceil((objectiveCount + theoryCount) * 0.1)) {
      try {
        const more = await this.aiGenerate({
          ...aiBase,
          objectiveCount: missingObj,
          theoryCount: missingTh,
          avoid: [...objectives, ...theory].map((q: any) => String(q?.question || '')).filter(Boolean),
        });
        objectives = [...objectives, ...more.objectives];
        theory = [...theory, ...more.theory];
      } catch {
        /* keep what we have */
      }
    }

    const theoryAnswerCount = clampInt(input.theoryAnswerCount, 0, MAX_THEORY, 0);
    const sections = this.normalizeSections({
      objectives: {
        questions: objectives.slice(0, objectiveCount).map((q: any) => ({
          question: q?.question,
          options: (Array.isArray(q?.options) ? q.options : []).slice(0, optionsPerQuestion),
          answer: q?.answer ?? q?.correctAnswer,
        })),
      },
      theory: {
        answerCount: theoryAnswerCount || null,
        questions: theory.slice(0, theoryCount),
      },
    });
    if (this.countQuestions(sections) === 0) {
      throw new BadRequestException(
        'The AI could not write questions from these notes. Try adding more detail, or a clearer file.',
      );
    }

    const termWord = period.termName ? `${period.termName} Examination` : 'Examination';
    const paper = await this.prisma.examPaper.create({
      data: {
        schoolId,
        userId,
        classId: subject.classId,
        subjectId: subject.id,
        sessionId: period.sessionId,
        termId: period.termId,
        teacherName,
        className: subject.className,
        subjectName: subject.name,
        sessionName: period.sessionName,
        termName: period.termName,
        title: cleanStr(input.title, 120) || termWord,
        durationText: cleanStr(input.durationText, 60),
        instructions: cleanStr(input.instructions, 600),
        difficulty,
        settingsJson: {
          mode,
          objectiveCount,
          theoryCount,
          optionsPerQuestion,
          theoryAnswerCount: theoryAnswerCount || null,
          includeMarkingGuide: includeGuide,
          sources: sourceNames,
        } as Prisma.InputJsonValue,
        sectionsJson: sections as unknown as Prisma.InputJsonValue,
        status: 'DRAFT',
      },
    });
    return this.toView(paper, { includeSchool: await this.schoolHeader(schoolId) });
  }

  async updateTeacherPaper(userId: string, id: string, input: UpdateExamPaperInput) {
    const paper = await this.prisma.examPaper.findFirst({ where: { id, userId } });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    if (!EDITABLE_BY_TEACHER.includes(paper.status as ExamPaperStatus)) {
      throw new BadRequestException(
        paper.status === 'PENDING_REVIEW'
          ? 'This paper is waiting for review. Withdraw it first to make changes.'
          : 'This paper is approved. Make a copy to change it.',
      );
    }
    return this.applyUpdate(paper, input);
  }

  private async applyUpdate(paper: any, input: UpdateExamPaperInput) {
    await this.assertPeriodOpen(paper.termId, paper.sessionId);
    const data: Prisma.ExamPaperUpdateInput = {};
    if (input.title !== undefined) {
      const t = cleanStr(input.title, 120);
      if (!t) throw new BadRequestException('The paper needs a title.');
      data.title = t;
    }
    if (input.durationText !== undefined) data.durationText = cleanStr(input.durationText, 60);
    if (input.instructions !== undefined) data.instructions = cleanStr(input.instructions, 600);
    if (input.sessionId !== undefined || input.termId !== undefined) {
      const period = await this.resolvePeriod(
        paper.schoolId,
        input.sessionId === undefined ? paper.sessionId : input.sessionId,
        input.termId === undefined ? paper.termId : input.termId,
      );
      await this.assertPeriodOpen(period.termId, period.sessionId);
      Object.assign(data, period);
    }
    if (input.sections !== undefined) {
      const sections = this.normalizeSections(input.sections);
      if (this.countQuestions(sections) === 0) {
        throw new BadRequestException('The paper must have at least one question.');
      }
      data.sectionsJson = sections as unknown as Prisma.InputJsonValue;
    }
    const updated = await this.prisma.examPaper.update({ where: { id: paper.id }, data });
    return this.toView(updated, { includeSchool: await this.schoolHeader(updated.schoolId) });
  }

  async submit(userId: string, id: string) {
    const paper = await this.prisma.examPaper.findFirst({ where: { id, userId } });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    if (!EDITABLE_BY_TEACHER.includes(paper.status as ExamPaperStatus)) {
      throw new BadRequestException('This paper has already been sent for review.');
    }
    await this.assertPeriodOpen(paper.termId, paper.sessionId);
    // A teacher may have been moved off the subject since generating the paper.
    await this.assertTeacherSubject(userId, paper.subjectId);
    const sections = this.normalizeSections(paper.sectionsJson);
    if (this.countQuestions(sections) === 0) {
      throw new BadRequestException('Add at least one question before sending for review.');
    }
    const missing = sections.objectives.questions.findIndex((q) => !q.answer);
    if (missing >= 0) {
      throw new BadRequestException(`Objective question ${missing + 1} has no correct answer picked.`);
    }
    const updated = await this.prisma.examPaper.update({
      where: { id },
      data: { status: 'PENDING_REVIEW', submittedAt: new Date() },
    });
    await this.notifySchoolAdmins(
      paper.schoolId,
      '📝 Exam paper to review',
      `${paper.teacherName} sent "${paper.title}" (${paper.subjectName}, ${paper.className}) for approval.`,
      paper.id,
    );
    return this.toView(updated);
  }

  async withdraw(userId: string, id: string) {
    const paper = await this.prisma.examPaper.findFirst({ where: { id, userId } });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    if (paper.status !== 'PENDING_REVIEW') {
      throw new BadRequestException('Only a paper waiting for review can be withdrawn.');
    }
    await this.assertPeriodOpen(paper.termId, paper.sessionId);
    const updated = await this.prisma.examPaper.update({ where: { id }, data: { status: 'DRAFT' } });
    return this.toView(updated);
  }

  /** Copies any of the teacher's papers into a new draft (e.g. to reuse last year's paper). */
  async duplicate(userId: string, id: string) {
    const paper = await this.prisma.examPaper.findFirst({ where: { id, userId } });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    await this.assertTeacherSubject(userId, paper.subjectId);
    const period = await this.resolvePeriod(paper.schoolId);
    await this.assertPeriodOpen(period.termId, period.sessionId);
    const copy = await this.prisma.examPaper.create({
      data: {
        schoolId: paper.schoolId,
        userId,
        classId: paper.classId,
        subjectId: paper.subjectId,
        ...period,
        teacherName: paper.teacherName,
        className: paper.className,
        subjectName: paper.subjectName,
        title: `${paper.title} (copy)`.slice(0, 120),
        durationText: paper.durationText,
        instructions: paper.instructions,
        difficulty: paper.difficulty,
        settingsJson: (paper.settingsJson ?? {}) as Prisma.InputJsonValue,
        sectionsJson: (paper.sectionsJson ?? {}) as Prisma.InputJsonValue,
        status: 'DRAFT',
      },
    });
    return this.toView(copy, { includeSchool: await this.schoolHeader(copy.schoolId) });
  }

  async deleteTeacherPaper(userId: string, id: string) {
    const paper = await this.prisma.examPaper.findFirst({ where: { id, userId } });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    if (paper.status === 'APPROVED') {
      throw new BadRequestException('Approved papers are kept as school records and cannot be deleted.');
    }
    await this.assertPeriodOpen(paper.termId, paper.sessionId);
    await this.prisma.examPaper.delete({ where: { id } });
    return { success: true };
  }

  // ───────────────────────── school admin API ─────────────────────────

  async listSchoolPapers(
    schoolId: string,
    f: {
      status?: string;
      classId?: string;
      subjectId?: string;
      teacherId?: string;
      sessionId?: string;
      termId?: string;
      search?: string;
      take?: number;
      skip?: number;
    },
  ) {
    const take = Math.min(Math.max(Number(f.take) || 30, 1), 100);
    const skip = Math.max(Number(f.skip) || 0, 0);
    const search = String(f.search || '').trim();
    const where: Prisma.ExamPaperWhereInput = {
      schoolId,
      // Drafts are the teacher's private work until they are sent.
      status: f.status && f.status !== 'ALL' ? f.status : { not: 'DRAFT' },
      ...(f.classId ? { classId: f.classId } : {}),
      ...(f.subjectId ? { subjectId: f.subjectId } : {}),
      ...(f.teacherId ? { userId: f.teacherId } : {}),
      ...(f.sessionId ? { sessionId: f.sessionId } : {}),
      ...(f.termId ? { termId: f.termId } : {}),
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: 'insensitive' } },
              { subjectName: { contains: search, mode: 'insensitive' } },
              { teacherName: { contains: search, mode: 'insensitive' } },
              { className: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    if (f.status === 'DRAFT') where.status = { in: [] }; // never expose drafts
    const [total, rows, counts] = await Promise.all([
      this.prisma.examPaper.count({ where }),
      this.prisma.examPaper.findMany({
        where,
        orderBy: [{ submittedAt: 'desc' }, { updatedAt: 'desc' }],
        take,
        skip,
      }),
      this.prisma.examPaper.groupBy({
        by: ['status'],
        where: { schoolId, status: { not: 'DRAFT' } },
        _count: { _all: true },
      }),
    ]);
    const statusCounts: Record<string, number> = { PENDING_REVIEW: 0, CHANGES_REQUESTED: 0, APPROVED: 0 };
    for (const c of counts) statusCounts[c.status] = c._count._all;
    return {
      items: (await this.markTermClosed(rows)).map((r) => this.toListItem(r)),
      total,
      take,
      skip,
      statusCounts,
    };
  }

  private async findSchoolPaper(schoolId: string, id: string) {
    const paper = await this.prisma.examPaper.findFirst({
      where: { id, schoolId, status: { not: 'DRAFT' } },
    });
    if (!paper) throw new NotFoundException('Exam paper not found.');
    return paper;
  }

  async getSchoolPaper(schoolId: string, id: string) {
    const paper = await this.findSchoolPaper(schoolId, id);
    const [flagged] = await this.markTermClosed([paper]);
    return this.toView(flagged, { includeSchool: await this.schoolHeader(schoolId) });
  }

  /** Admins may fix small mistakes while reviewing. */
  async updateSchoolPaper(schoolId: string, id: string, input: UpdateExamPaperInput) {
    const paper = await this.findSchoolPaper(schoolId, id);
    return this.applyUpdate(paper, input);
  }

  private async reviewerName(userId: string) {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } });
    return u?.fullName || 'School admin';
  }

  async approve(schoolId: string, id: string, adminUserId: string, note?: string) {
    const paper = await this.findSchoolPaper(schoolId, id);
    if (paper.status !== 'PENDING_REVIEW' && paper.status !== 'CHANGES_REQUESTED') {
      throw new BadRequestException('This paper is already approved.');
    }
    await this.assertPeriodOpen(paper.termId, paper.sessionId);
    const sections = this.normalizeSections(paper.sectionsJson);
    const missing = sections.objectives.questions.findIndex((q) => !q.answer);
    if (missing >= 0) {
      throw new BadRequestException(`Objective question ${missing + 1} has no correct answer picked.`);
    }
    const updated = await this.prisma.examPaper.update({
      where: { id },
      data: {
        status: 'APPROVED',
        reviewNote: cleanStr(note, 1000) || null,
        reviewedById: adminUserId,
        reviewedByName: await this.reviewerName(adminUserId),
        reviewedAt: new Date(),
      },
    });
    void this.notifications
      .dispatchNotification({
        userId: paper.userId,
        schoolId,
        title: '✅ Exam paper approved',
        body: `"${paper.title}" (${paper.subjectName}, ${paper.className}) is approved. You can now print it or save it as PDF.`,
        category: 'SCHOOL',
        deepLink: `/teacher/examPapers?id=${paper.id}`,
      })
      .catch(() => {});
    return this.toView(updated, { includeSchool: await this.schoolHeader(schoolId) });
  }

  async requestChanges(schoolId: string, id: string, adminUserId: string, note: string) {
    const paper = await this.findSchoolPaper(schoolId, id);
    const reason = cleanStr(note, 1000);
    if (!reason) throw new BadRequestException('Tell the teacher what to change.');
    await this.assertPeriodOpen(paper.termId, paper.sessionId);
    const updated = await this.prisma.examPaper.update({
      where: { id },
      data: {
        status: 'CHANGES_REQUESTED',
        reviewNote: reason,
        reviewedById: adminUserId,
        reviewedByName: await this.reviewerName(adminUserId),
        reviewedAt: new Date(),
      },
    });
    void this.notifications
      .dispatchNotification({
        userId: paper.userId,
        schoolId,
        title: '✏️ Changes requested on your exam paper',
        body: `"${paper.title}" (${paper.subjectName}, ${paper.className}): ${reason.slice(0, 140)}`,
        category: 'SCHOOL',
        deepLink: `/teacher/examPapers?id=${paper.id}`,
      })
      .catch(() => {});
    return this.toView(updated, { includeSchool: await this.schoolHeader(schoolId) });
  }
}
