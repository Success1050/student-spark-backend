import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  NOTE_MAX_UPLOAD_BYTES,
  NOTE_UPLOAD_TMP_DIR,
  NoteSummarizerService,
} from './services/note-summarizer.service.js';
import { StudyPlanAiService } from './services/study-plan-ai.service.js';
import { QuizGeneratorAiService } from './services/quiz-generator-ai.service.js';
import { PqPredictorAiService } from './services/pq-predictor-ai.service.js';
import { MotivationAiService } from './services/motivation-ai.service.js';
import { AiTutorService } from './services/ai-tutor.service.js';
import {
  AiTutorChatDto,
  GenerateMotivationAiDto,
  GeneratePqFromNotesAiDto,
  GenerateQuizFromNoteAiDto,
  GenerateStudyPlanAiDto,
  UploadNoteAiDto,
  UploadPastQuestionAiDto,
} from './dto/ai-requests.dto.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';

/**
 * Preserves 100% route compatibility with studentspark_backend/server.js (/api/*)
 */
@Controller('api')
export class AiController {
  constructor(
    private readonly noteSummarizer: NoteSummarizerService,
    private readonly studyPlanAi: StudyPlanAiService,
    private readonly quizGeneratorAi: QuizGeneratorAiService,
    private readonly memoryMatchOrPqPredictorAi: PqPredictorAiService,
    private readonly motivationAi: MotivationAiService,
    private readonly aiTutor: AiTutorService,
  ) {}

  /**
   * Streams the file straight to disk (no base64, no 25 MB JSON cap), creates the note in
   * QUEUED state and returns immediately. Summarization runs as a background job.
   */
  @Post('notes/upload')
  @UseInterceptors(
    FileInterceptor('file', {
      // Multer streams the upload to disk (creates the dir if missing); mime type is tracked separately.
      dest: NOTE_UPLOAD_TMP_DIR,
      limits: { fileSize: NOTE_MAX_UPLOAD_BYTES },
      fileFilter: (
        _req: unknown,
        file: { mimetype?: string },
        cb: (error: Error | null, accept: boolean) => void,
      ) => {
        const ok = file.mimetype === 'application/pdf' || Boolean(file.mimetype?.startsWith('image/'));
        cb(ok ? null : new BadRequestException('Only PDF or image files are supported'), ok);
      },
    }),
  )
  async uploadNoteMultipart(
    @UploadedFile() file: { path: string; originalname?: string; mimetype?: string; size?: number } | undefined,
    @Body() body: { title?: string; userId?: string; mimeType?: string; classId?: string; subjectId?: string },
    @UserId() userId: string,
  ) {
    if (!file?.path) throw new BadRequestException('No file uploaded');
    return this.noteSummarizer.enqueueNoteUpload({
      userId: userId || '',
      title: body.title || file.originalname || 'Untitled note',
      localFilePath: file.path,
      mimeType: file.mimetype || body.mimeType,
      classId: body.classId,
      subjectId: body.subjectId,
    });
  }

  /** Upload rules for the signed-in user (subscription gates for textbooks / OCR). */
  @Get('notes/upload-policy')
  getNoteUploadPolicy(@UserId() userId: string) {
    return this.noteSummarizer.getUploadPolicy(userId);
  }

  @Get('notes/:id/status')
  getNoteProcessingStatus(@Param('id') id: string, @UserId() userId: string) {
    return this.noteSummarizer.getStatus(id, userId || undefined);
  }

  @Post('notes/:id/retry')
  retryNoteProcessing(@Param('id') id: string, @UserId() userId: string) {
    return this.noteSummarizer.retry(id, userId || undefined);
  }

  /** Legacy base64 JSON upload (older app builds). Now also returns immediately and runs in background. */
  @Post('upload-note')
  async uploadAndSummarizeNote(
    @Body() dto: UploadNoteAiDto,
    @UserId() userId: string,
  ) {
    const finalUserId = userId;
    const fileBuffer = Buffer.from(dto.file || '', 'base64');
    return this.noteSummarizer.uploadAndSummarizeNote({
      userId: finalUserId,
      title: dto.title,
      fileBuffer,
      mimeType: dto.mimeType,
    });
  }

  @Post('study-plan')
  async generateStudyPlan(
    @Body() dto: GenerateStudyPlanAiDto,
    @UserId() userId: string,
  ) {
    const finalUserId = userId;
    const parsedHours =
      typeof dto.hours === 'number'
        ? dto.hours
        : typeof dto.studyHours === 'string'
          ? parseInt(dto.studyHours.split('-')[0], 10) || 4
          : Number(dto.studyHours) || 4;

    return this.studyPlanAi.generateStudyPlanFromNotes({
      userId: finalUserId,
      examDate: dto.examDate,
      planName: dto.planName,
      durationDays: Number(dto.duration) || 14,
      studyHoursRange: String(dto.studyHours || dto.hours || '4-5'),
      hoursPerDay: parsedHours,
      subjects: dto.subjects,
      noteIds: dto.noteIds || dto.notes,
      aiOptions: dto.aiOptions,
    });
  }

  @Post('upload-notes-for-pq')
  async generatePqFromNotes(
    @Body() dto: GeneratePqFromNotesAiDto,
    @UserId() userId: string,
  ) {
    const finalUserId = userId;
    return this.memoryMatchOrPqPredictorAi.generatePracticeQuestionsFromNotes(
      dto.noteIds,
      finalUserId,
    );
  }

  @Post('upload-notes-for-quiz')
  async generateQuizFromNote(
    @Body() dto: GenerateQuizFromNoteAiDto,
    @UserId() userId: string,
  ) {
    const finalUserId = userId;
    return this.quizGeneratorAi.generateQuizFromNote(dto.noteId, finalUserId);
  }

  @Post('upload-past-question')
  async uploadAndAnalyzePastQuestion(
    @Body() dto: UploadPastQuestionAiDto,
    @UserId() userId: string,
  ) {
    const finalUserId = userId;
    const fileBuffer = Buffer.from(dto.file || '', 'base64');
    return this.memoryMatchOrPqPredictorAi.uploadAndAnalyzePastQuestionPdf({
      userId: finalUserId,
      title: dto.title,
      fileBuffer,
    });
  }

  @Post('motivation-gen')
  async generateMotivation(
    @Body() dto: GenerateMotivationAiDto,
    @UserId() userId: string,
  ) {
    const finalUserId = userId;
    const motivation = await this.motivationAi.generateDailyMotivation(finalUserId);
    return { message: 'Motivation generated and saved successfully', motivation };
  }

  @Post('ai/tutor-chat')
  async chatWithAiTutor(
    @Body() dto: AiTutorChatDto,
    @UserId() userId: string,
  ) {
    return this.aiTutor.chatWithTutor({
      ...dto,
      userId,
    });
  }

  @Post('tutor-chat')
  async chatWithAiTutorAlias(
    @Body() dto: AiTutorChatDto,
    @UserId() userId: string,
  ) {
    return this.aiTutor.chatWithTutor({
      ...dto,
      userId,
    });
  }

  @Post('ai/tutor-extract')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 15 * 1024 * 1024 },
      fileFilter: (
        _req: unknown,
        file: { mimetype?: string; originalname?: string },
        cb: (error: Error | null, accept: boolean) => void,
      ) => {
        const mime = (file.mimetype || '').toLowerCase();
        const name = (file.originalname || '').toLowerCase();
        const ok =
          mime === 'application/pdf' ||
          mime.startsWith('image/') ||
          mime.startsWith('text/') ||
          name.endsWith('.pdf') ||
          name.endsWith('.txt') ||
          name.endsWith('.md');
        cb(
          ok
            ? null
            : new BadRequestException('Upload a PDF, image, or plain text file.'),
          ok,
        );
      },
    }),
  )
  async extractTutorFile(
    @UploadedFile()
    file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
    @UserId() userId: string,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('No file uploaded');
    }
    return this.aiTutor.extractStudyFileForTutor(
      file.buffer,
      file.originalname || 'study-file',
      file.mimetype,
      userId,
    );
  }

  @Post('tutor-extract')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 15 * 1024 * 1024 },
    }),
  )
  async extractTutorFileAlias(
    @UploadedFile()
    file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
    @UserId() userId: string,
  ) {
    return this.extractTutorFile(file, userId);
  }
}
