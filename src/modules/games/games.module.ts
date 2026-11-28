import { Module } from '@nestjs/common';
import { GamesController } from './games.controller.js';
import { GamesService } from './games.service.js';
import { GameHintsService } from './game-hints.service.js';
import { QuizBattleGateway } from './gateways/quiz-battle.gateway.js';
import { GroupBattleGateway } from './gateways/group-battle.gateway.js';
import { GroupBattleService } from './group-battle.service.js';
import { GeneralGameContentService } from './general-game-content.service.js';
import { GameAccessService } from './game-access.service.js';
import { AiModule } from '../ai/ai.module.js';

@Module({
  imports: [AiModule],
  controllers: [GamesController],
  providers: [GamesService, GeneralGameContentService, GameAccessService, GameHintsService, GroupBattleService, QuizBattleGateway, GroupBattleGateway],
  exports: [GamesService, GameAccessService],
})
export class GamesModule {}
