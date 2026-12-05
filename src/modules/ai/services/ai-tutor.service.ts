import { BookChaptersService } from './book-chapters.service.js';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from './openai.service.js';
import { PdfParserService } from './pdf-parser.service.js';
import { DrmWatermarkService } from '../../marketplace/drm/drm-watermark.service.js';
import { AiTutorChatDto } from '../dto/ai-requests.dto.js';
import { PremiumStudyService } from '../../learning/premium-study.service.js';
import { SchoolEntitlementsService } from '../../entitlements/school-entitlements.service.js';
import { UsageTrackingService } from '../../usage-tracking/usage-tracking.service.js';

export interface AiTutorResponse {
  answer: string;
  suggestedFollowUps: string[];
  creditsSpent?: number;
  creditsBalance?: number;
  referenceContext: {
    type: 'NOTE' | 'BOOK_CHAPTER' | 'CUSTOM';
    title: string;
    courseCode?: string;
    chapterTitle?: string;
  };
}

@Injectable()
export class AiTutorService {
  private readonly logger = new Logger(AiTutorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
    private readonly drmService: DrmWatermarkService,
    private readonly pdfParser: PdfParserService,
    @Optional() private readonly premium?: PremiumStudyService,
    @Optional() private readonly bookChapters?: BookChaptersService,
    @Optional() private readonly entitlements?: SchoolEntitlementsService,
    @Optional() private readonly usageTracking?: UsageTrackingService,
  ) {}

  private async assertVisionOcrAllowed(userId?: string): Promise<void> {
    if (!userId) return;

    const [user, cfg] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          role: true,
          schoolId: true,
          memberships: { orderBy: { isDefault: 'desc' }, take: 1, select: { schoolId: true } },
        },
      }),
      this.prisma.platformConfig
        .findUnique({ where: { key: 'GLOBAL' }, select: { requireSubscriptionForOcr: true } })
        .catch(() => null),
    ]);

    if (String(user?.role || '').toUpperCase() === 'SUPER_ADMIN') return;

    const resolvedSchoolId = user?.memberships?.[0]?.schoolId || user?.schoolId || null;
    if (!resolvedSchoolId && this.entitlements) {
      const indSnap = await this.entitlements.getIndependentEntitlementSnapshot(userId);
      if (
        indSnap &&
        indSnap.billingEnforced &&
        !indSnap.launchFreeMode &&
        !indSnap.enabledModules.includes('VISION_OCR')
      ) {
        throw new ForbiddenException({
          code: 'MODULE_LOCKED',
          requiredModules: ['VISION_OCR'],
          isIndependent: true,
          isPlanExpired: Boolean(indSnap.isPlanExpired),
          tierName: indSnap.planName,
          canBuyCredits: false,
          message: `Scanning photos and scanned PDFs requires Vision OCR, which isn't included in your ${indSnap.planName} plan. Upgrade to Premium Scholar or Pro Scholar to unlock it.`,
        });
      }
    }

    if (
      cfg?.requireSubscriptionForOcr &&
      this.usageTracking &&
      !(await this.usageTracking.hasPaidAccess(userId))
    ) {
      throw new ForbiddenException({
        code: 'MODULE_LOCKED',
        requiredModules: ['VISION_OCR'],
        isIndependent: !resolvedSchoolId,
        isPlanExpired: false,
        tierName: null,
        canBuyCredits: false,
        message:
          'Scanning photos and scanned PDFs requires Vision OCR on a paid plan. Upgrade to continue.',
      });
    }
  }

  /**
   * Extracts readable text from a PDF, photo/image, or plain text file uploaded
   * directly inside the AI Tutor so students can ask questions about it immediately.
   */
  async extractStudyFileForTutor(
    fileBuffer: Buffer,
    fileName: string,
    mimeType?: string,
    userId?: string,
  ): Promise<{ fileName: string; extractedText: string; charCount: number; preview: string }> {
    const lowerName = (fileName || '').toLowerCase();
    const mime = (mimeType || '').toLowerCase();
    let rawText = '';

    if (
      mime.startsWith('text/') ||
      lowerName.endsWith('.txt') ||
      lowerName.endsWith('.md') ||
      lowerName.endsWith('.csv')
    ) {
      rawText = fileBuffer.toString('utf8');
    } else if (mime.startsWith('image/')) {
      await this.assertVisionOcrAllowed(userId);
      rawText = await this.openAi.extractTextFromImageBatch([fileBuffer.toString('base64')]);
    } else if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) {
      let ocrBlockedErr: unknown = null;
      try {
        await this.assertVisionOcrAllowed(userId);
      } catch (err) {
        ocrBlockedErr = err;
      }
      rawText = await this.pdfParser.extractTextFromPdfBuffer(fileBuffer, {
        allowOcr: !ocrBlockedErr,
        onOcrBlocked: () => {
          throw ocrBlockedErr;
        },
      });
    } else {
      throw new BadRequestException(
        'Unsupported file type. Upload a PDF, image (JPG/PNG/WEBP), or text file.',
      );
    }

    const cleaned = rawText.replace(/\u0000/g, '').trim();
    if (!cleaned) {
      throw new BadRequestException(
        'Could not extract readable text from this file. Try a clearer photo or searchable PDF.',
      );
    }

    const clipped = cleaned.slice(0, 14000);
    return {
      fileName: fileName || 'Uploaded Document',
      extractedText: clipped,
      charCount: clipped.length,
      preview: clipped.slice(0, 240),
    };
  }

  async chatWithTutor(dto: AiTutorChatDto): Promise<AiTutorResponse> {
    let contextTitle = 'General Study Material';
    let contextType: 'NOTE' | 'BOOK_CHAPTER' | 'CUSTOM' = 'CUSTOM';
    let courseCode = '';
    let chapterTitle: string | undefined;
    let materialBody = '';

    // 1. Resolve Note Context
    if (dto.noteId) {
      const note = await this.prisma.note.findUnique({
        where: { id: dto.noteId },
      });
      if (note) {
        contextType = 'NOTE';
        contextTitle = note.title;
        courseCode = note.courseCode;

        let topicsSummary = '';
        if (Array.isArray(note.listsOfTopic)) {
          topicsSummary = (note.listsOfTopic as any[])
            .map((t, idx) => `Topic ${idx + 1}: ${t.topic || ''} - ${t.explanation || ''}`)
            .join('\n');
        }

        materialBody = [
          `Note Title: ${note.title}`,
          `Course / Subject Code: ${note.courseCode}`,
          `AI Summary:\n${note.summary}`,
          `Detailed Topics & Explanations:\n${topicsSummary}`,
        ].join('\n\n');
      }
    }
    // 2. Resolve Book Context
    else if (dto.bookId) {
      const book = await this.prisma.marketplaceItem.findUnique({
        where: { id: dto.bookId },
      });
      if (book) {
        contextType = 'BOOK_CHAPTER';
        contextTitle = book.title;
        courseCode = book.courseCode;

        // Real chapters built from the book's PDF (empty until ready: then the tutor uses the description).
        const chapters = this.bookChapters ? (await this.bookChapters.getOrStart(book.id)).chapters : [];
        const targetChapter =
          typeof dto.chapterNumber === 'number'
            ? chapters.find((c) => c.chapterNumber === dto.chapterNumber) || chapters[0]
            : chapters[0];

        chapterTitle = targetChapter ? `Chapter ${targetChapter.chapterNumber}: ${targetChapter.title}` : undefined;

        materialBody = [
          `Textbook Title: ${book.title}`,
          `Author: ${book.authorName || 'Academic Educator'}`,
          `Course Code: ${book.courseCode}`,
          `Description: ${book.description}`,
          chapterTitle ? `Active Chapter: ${chapterTitle}` : '',
          targetChapter ? `Chapter Summary: ${targetChapter.summary}` : '',
          targetChapter ? `Chapter Core Content:\n${targetChapter.content.slice(0, 12000)}` : '',
          targetChapter?.keyPoints ? `Key Points:\n- ${targetChapter.keyPoints.join('\n- ')}` : '',
        ].filter(Boolean).join('\n\n');
      }
    }

    if (dto.contextText?.trim()) {
      materialBody += `\n\nAdditional Student Context / Selected Passage:\n${dto.contextText.trim()}`;
    }

    if (!materialBody.trim()) {
      materialBody = 'General Academic Query across Nigerian University, Polytechnic, and Secondary Curriculum.';
    }

    // 2. Persona / Pedagogy by Mode
    const mode = dto.mode || 'GENERAL';
    let modeGuidance = '';
    switch (mode) {
      case 'EXPLAIN_SIMPLE':
        modeGuidance =
          'Explain the concept with maximum clarity, using intuitive analogies, everyday relatable examples (with Nigerian/African contextual anchors where helpful), and simple language without condescension.';
        break;
      case 'DEEP_DIVE':
        modeGuidance =
          'Provide a thorough, comprehensive academic breakdown. Include theoretical derivations, architectural principles, step-by-step logic, and exact mathematical or scientific notations where applicable.';
        break;
      case 'TEST_ME':
        modeGuidance =
          'Act as an encouraging examiner. If the user answered a question, evaluate their answer with constructive praise and specific corrections. If the user asks to be tested, provide 2 crisp conceptual questions with a hint.';
        break;
      case 'EXAM_TIPS':
        modeGuidance =
          'Highlight high-yield exam patterns, typical marking scheme expectations, common examiner traps, memory acronyms, and formulas essential for scoring full marks.';
        break;
      default:
        modeGuidance =
          'Provide a balanced, structured, and pedagogical response. Encourage the student and guide their critical thinking.';
        break;
    }

    // 3. System Prompt
    const systemPrompt = [
      `You are Spark AI Tutor, a brilliant, friendly, and pedagogically gifted academic tutor for StudentSpark (an education ecosystem for universities, polytechnics, and secondary schools).`,
      `Your primary goal is to help students truly master their coursework, ace tests, and build deep understanding.`,
      `STUDY MATERIAL CONTEXT:\n${materialBody.substring(0, 15000)}`,
      `TUTOR MODE INSTRUCTION (${mode}):\n${modeGuidance}`,
      `GUIDELINES:`,
      `1. Format using clean GitHub-style Markdown (bullet points, bold highlights, code blocks, clean KaTeX-ready math).`,
      `2. Directly address the student's question before elaborating. Ground your explanation in the study material above whenever possible.`,
      `3. Always end your response with exactly three insightful follow-up questions the student can ask next, formatted inside a triple-backtick json block at the very end as:`,
      `\`\`\`json`,
      `{"suggestedFollowUps": ["Question 1?", "Question 2?", "Question 3?"]}`,
      `\`\`\``,
    ].join('\n\n');

    // 4. Construct messages with chat history
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: systemPrompt },
    ];

    if (dto.chatHistory && Array.isArray(dto.chatHistory)) {
      // Include last 6 turns to avoid context overflow
      const recentHistory = dto.chatHistory.slice(-6);
      for (const msg of recentHistory) {
        if (msg.content?.trim()) {
          messages.push({
            role: msg.role === 'assistant' ? 'assistant' : 'user',
            content: msg.content.trim(),
          });
        }
      }
    }

    messages.push({
      role: 'user',
      content: dto.question.trim(),
    });

    // The plan's "AI Tutor Turns/day" (school plan or own plan), then Spark Credits.
    let usage: { usageId: string | null; creditsSpent: number; balanceAfter?: number } | null = null;
    if (dto.userId && this.usageTracking) {
      const quota = await this.usageTracking.verifyQuota(dto.userId, 'ai_tutor');
      const usageId = quota.limit === Infinity ? null : await this.usageTracking.recordUsage(dto.userId, 'ai_tutor');
      usage = { usageId, creditsSpent: quota.paidWithCredits ?? 0 };
    }

    try {
      const rawContent = await this.openAi.chatMessagesCompletion({
        taskType: 'TUTOR',
        messages,
        temperature: 0.6,
        maxTokens: 1200,
      });

      // Extract JSON suggestedFollowUps if present
      let answer = rawContent;
      let suggestedFollowUps: string[] = [];

      const jsonMatch = rawContent.match(/```json\s*([\s\S]*?)\s*```/);
      if (jsonMatch && jsonMatch[1]) {
        try {
          const parsed = JSON.parse(jsonMatch[1]);
          if (Array.isArray(parsed.suggestedFollowUps)) {
            suggestedFollowUps = parsed.suggestedFollowUps.map((q: any) => String(q).trim()).filter(Boolean);
          }
          // Remove the json block from the answer visible to the user
          answer = rawContent.replace(jsonMatch[0], '').trim();
        } catch {
          // ignore parsing error
        }
      }

      if (suggestedFollowUps.length === 0) {
        suggestedFollowUps = [
          'Can you explain this with another practical example?',
          'What are the most common exam questions on this?',
          'Can you test me on this concept?',
        ];
      }

      return {
        answer,
        suggestedFollowUps,
        creditsSpent: usage?.creditsSpent ?? 0,
        ...(typeof usage?.balanceAfter === 'number'
          ? { creditsBalance: usage.balanceAfter }
          : {}),
        referenceContext: {
          type: contextType,
          title: contextTitle,
          courseCode: courseCode || undefined,
          chapterTitle,
        },
      };
    } catch (err: any) {
      if (usage?.usageId && this.usageTracking) {
        await this.usageTracking.rollbackUsage(usage.usageId).catch(() => undefined);
      }
      this.logger.error('Failed to generate AI tutor response', err);
      return {
        answer: `I had a temporary hiccup communicating with the AI service (${err?.message || 'Network error'}). Please try again in a moment!`,
        suggestedFollowUps: [
          'Can you retry explaining this?',
          'What is the core idea of this note?',
        ],
        creditsSpent: 0,
        referenceContext: {
          type: contextType,
          title: contextTitle,
          courseCode: courseCode || undefined,
          chapterTitle,
        },
      };
    }
  }
}
