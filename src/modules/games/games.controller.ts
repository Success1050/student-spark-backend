import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { GamesService } from './games.service.js';
import { GameHintsService } from './game-hints.service.js';
import { GroupBattleService } from './group-battle.service.js';
import { GeneralGameContentService } from './general-game-content.service.js';
import { GameAccessService } from './game-access.service.js';
import {
  CreateBattleDto,
  GenerateSoloGameDto,
  InviteBattleFriendDto,
  JoinBattleDto,
  SubmitSoloScoreDto,
} from './dto/games.dto.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';

@UseGuards(SchoolModuleGuard)
@Controller(['games', 'api/games'])
export class GamesController {
  constructor(
    private readonly gamesService: GamesService,
    private readonly hintsService: GameHintsService,
    private readonly groupBattleService: GroupBattleService,
    private readonly generalContent: GeneralGameContentService,
    private readonly gameAccess: GameAccessService,
  ) {}

  /** Which games this user can play right now (super-admin locks, free daily plays). */
  @Get('access')
  getGameAccess(@UserId() userId: string) {
    return this.gameAccess.getAccessForUser(userId);
  }

  /** What the student studies (courses / class / recent notes): used to suggest game topics. */
  @Get('study-profile')
  getStudyProfile(@UserId() userId: string) {
    return this.generalContent.topicSuggestions(userId);
  }

  /** Can this user host / join live group battles, and how big can their room be? */
  @Get('group/policy')
  getGroupBattlePolicy(@UserId() userId: string) {
    return this.groupBattleService.getPolicy(userId);
  }

  @Get('hints/wallet')
  getHintWallet(@UserId() userId: string) {
    return this.hintsService.getWallet(userId);
  }

  @Post('hints/use')
  @RequireSchoolModule('GAMES_ARCADE')
  useHintCredit(@UserId() userId: string) {
    return this.hintsService.useCredit(userId);
  }

  @Post('hints/purchase/verify')
  verifyHintPurchase(
    @Body() dto: { reference?: string; packId?: string },
    @UserId() userId: string,
  ) {
    return this.hintsService.verifyPurchase(userId, dto);
  }

  @Get('overview')
  getArcadeOverview(@UserId() userId: string) {
    return this.gamesService.getArcadeOverview(userId);
  }

  @Post('solo/generate')
  @RequireSchoolModule('GAMES_ARCADE')
  generateSoloGame(
    @Body() dto: GenerateSoloGameDto,
    @UserId() userId: string,
  ) {
    return this.gamesService.generateSoloGame(userId, dto);
  }

  @Post('solo/submit')
  @RequireSchoolModule('GAMES_ARCADE')
  submitSoloScore(
    @Body() dto: SubmitSoloScoreDto,
    @UserId() userId: string,
  ) {
    return this.gamesService.submitSoloScore(userId, dto);
  }

  @Get('stats')
  getUserStats(@UserId() userId: string) {
    return this.gamesService.getUserGameStats(userId);
  }

  @Get('leaderboard')
  getLeaderboard(@Query('schoolId') schoolId?: string) {
    return this.gamesService.getArcadeLeaderboard(schoolId);
  }

  @Get('ladder')
  getScholarLadder(@UserId() userId: string) {
    return this.gamesService.getScholarLadder(userId);
  }

  @Post('battle/create')
  @RequireSchoolModule('GAMES_ARCADE')
  createBattle(
    @Body() dto: CreateBattleDto,
    @UserId() userId: string,
  ) {
    return this.gamesService.createBattleMatch(userId, dto);
  }

  @Post('battle/join')
  @RequireSchoolModule('GAMES_ARCADE')
  joinBattle(
    @Body() dto: JoinBattleDto,
    @UserId() userId: string,
  ) {
    return this.gamesService.joinBattleMatch(userId, dto.inviteCode);
  }

  @Get('battle/match/:code')
  getBattleMatch(@Param('code') code: string) {
    return this.gamesService.getBattleMatchByPin(code);
  }

  @Post('battle/invite')
  @RequireSchoolModule('GAMES_ARCADE')
  inviteFriend(
    @Body() dto: InviteBattleFriendDto,
    @UserId() userId: string,
  ) {
    return this.gamesService.inviteBattleFriend(userId, dto);
  }
}
