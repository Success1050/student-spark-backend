import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/ai.module.js';
import { NoteStudyController } from './note-study.controller.js';
import { NoteStudyService } from './note-study.service.js';
import { NoteQuizService } from './note-quiz.service.js';

/** Feature area: note-study (study pack, Ask this note, quiz retry / timed exam / history). */
@Module({
  imports: [AiModule],
  controllers: [NoteStudyController],
  providers: [NoteStudyService, NoteQuizService],
  exports: [NoteQuizService],
})
export class NoteStudyModule {}
