import { Module } from '@nestjs/common';
import { QuizzesController } from './quizzes.controller.js';
import { QuizzesService } from './quizzes.service.js';
import { AiModule } from '../ai/ai.module.js';
import { NoteStudyModule } from '../learning/note-study/note-study.module.js';

@Module({
  imports: [AiModule, NoteStudyModule],
  controllers: [QuizzesController],
  providers: [QuizzesService],
  exports: [QuizzesService],
})
export class QuizzesModule {}
