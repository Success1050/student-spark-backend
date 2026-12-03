import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/ai.module.js';
import { FocusController } from './focus.controller.js';
import { FocusService } from './focus.service.js';

/** Feature area: focus timer (tracked study sessions, daily goal, post-session check). */
@Module({ imports: [AiModule], controllers: [FocusController], providers: [FocusService], exports: [FocusService] })
export class FocusModule {}
