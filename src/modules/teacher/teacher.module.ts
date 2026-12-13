import { Module } from '@nestjs/common';
import { TeacherController } from './teacher.controller.js';
import { TeacherService } from './teacher.service.js';
import { SchoolLessonNotesController } from './school-lesson-notes.controller.js';
import { TeacherExamPapersController, SchoolExamPapersController } from './exam-papers.controller.js';
import { ExamPapersService } from './exam-papers.service.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { AiModule } from '../ai/ai.module.js';
import { AssessmentsGradingModule } from '../assessments-grading/assessments-grading.module.js';

@Module({
  imports: [NotificationsModule, AiModule, AssessmentsGradingModule],
  controllers: [TeacherExamPapersController, TeacherController, SchoolLessonNotesController, SchoolExamPapersController],
  providers: [TeacherService, ExamPapersService],
  exports: [TeacherService],
})
export class TeacherModule {}
