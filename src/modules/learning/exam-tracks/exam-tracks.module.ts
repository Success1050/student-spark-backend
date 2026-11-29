import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/ai.module.js';
import { ExamContentService } from './exam-content.service.js';
import { ExamSessionsService } from './exam-sessions.service.js';
import { ExamTracksController } from './exam-tracks.controller.js';
import { ExamTracksService } from './exam-tracks.service.js';

/** Feature area: exam-tracks (JAMB / WAEC / NECO / Post-UTME / university course prep). */
@Module({
  imports: [AiModule],
  controllers: [ExamTracksController],
  providers: [ExamTracksService, ExamContentService, ExamSessionsService],
})
export class ExamTracksModule {}
