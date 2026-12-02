import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';
import { CommunitiesService } from './communities.service.js';
import {
  CreateChannelDto,
  CreateCommunityDto,
  JoinCommunityByCodeDto,
  SendChannelMessageDto,
  SendDmMessageDto,
  StartDmDto,
  ToggleReactionDto,
  UploadCommunityMediaDto,
} from './dto/communities.dto.js';

@UseGuards(SchoolModuleGuard)
@Controller(['communities', 'api/communities'])
export class CommunitiesController {
  constructor(private readonly communitiesService: CommunitiesService) {}

  @Get('hub')
  getHub(@UserId() userId: string, @Query('schoolId') schoolId?: string) {
    return this.communitiesService.getCommunitiesHub(userId, schoolId);
  }

  @Get()
  listCompat(@UserId() userId: string, @Query('schoolId') schoolId?: string) {
    return this.communitiesService.getCommunitiesHub(userId, schoolId);
  }

  @Post()
  @RequireSchoolModule('STUDY_COMMUNITIES')
  createCommunity(
    @UserId() userId: string,
    @Body() dto: CreateCommunityDto,
    @Query('schoolId') schoolId?: string,
  ) {
    return this.communitiesService.createCommunity(userId, dto, schoolId);
  }

  @Post(':communityId/channels')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  createChannel(
    @UserId() userId: string,
    @Param('communityId') communityId: string,
    @Body() dto: CreateChannelDto,
  ) {
    return this.communitiesService.createChannel(userId, communityId, dto);
  }

  @Post(':communityId/join')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  joinCommunity(@UserId() userId: string, @Param('communityId') communityId: string) {
    return this.communitiesService.joinCommunity(userId, communityId);
  }

  @Post('join-code')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  joinByCode(@UserId() userId: string, @Body() dto: JoinCommunityByCodeDto) {
    return this.communitiesService.joinCommunityByInviteCode(userId, dto.inviteCode);
  }

  /** Mute / unmute chat push notifications for a community. Body: { muted: boolean } */
  @Post(':communityId/mute')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  setMuted(
    @UserId() userId: string,
    @Param('communityId') communityId: string,
    @Body() body: { muted?: boolean },
  ) {
    return this.communitiesService.setCommunityMuted(userId, communityId, Boolean(body?.muted));
  }

  /** Mark a channel read (clears its unread badge on all of the user's devices). */
  @Post('channels/:channelId/read')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  markChannelRead(@UserId() userId: string, @Param('channelId') channelId: string) {
    return this.communitiesService.markChannelRead(userId, channelId);
  }

  @Post(':communityId/leave')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  leaveCommunity(@UserId() userId: string, @Param('communityId') communityId: string) {
    return this.communitiesService.leaveCommunity(userId, communityId);
  }

  @Get('channels/:channelId/messages')
  getChannelMessages(
    @UserId() userId: string,
    @Param('channelId') channelId: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    return this.communitiesService.getChannelMessages(userId, channelId, {
      limit: limit ? Number(limit) : undefined,
      before,
    });
  }

  @Post('channels/:channelId/messages')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  sendChannelMessage(
    @UserId() userId: string,
    @Param('channelId') channelId: string,
    @Body() dto: SendChannelMessageDto,
  ) {
    return this.communitiesService.sendChannelMessage(userId, channelId, dto);
  }

  @Post('messages/:messageId/react')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  toggleReaction(
    @UserId() userId: string,
    @Param('messageId') messageId: string,
    @Body() dto: ToggleReactionDto,
  ) {
    return this.communitiesService.toggleMessageReaction(userId, messageId, dto.emoji);
  }

  @Post('messages/:messageId/pin')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  togglePin(@UserId() userId: string, @Param('messageId') messageId: string) {
    return this.communitiesService.togglePinMessage(userId, messageId);
  }

  @Delete('messages/:messageId')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  deleteMessage(@UserId() userId: string, @Param('messageId') messageId: string) {
    return this.communitiesService.deleteChannelMessage(userId, messageId);
  }

  // ---- Cross-School & Campus 1v1 DMs & Peer Discovery ----

  @Get('peers')
  discoverPeers(
    @UserId() userId: string,
    @Query('search') search?: string,
    @Query('scope') scope?: 'ALL' | 'MY_CAMPUS' | 'OTHER_SCHOOLS',
  ) {
    return this.communitiesService.discoverPeers(userId, { search, scope });
  }

  /** Public chat profile of someone you DM / study with (DM header sheet). */
  @Get('users/:userId/profile')
  getChatProfile(@UserId() userId: string, @Param('userId') targetId: string) {
    return this.communitiesService.getChatProfile(userId, targetId);
  }

  @Get('dms')
  listDms(@UserId() userId: string) {
    return this.communitiesService.listDmConversations(userId);
  }

  @Post('dms')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  startDm(@UserId() userId: string, @Body() dto: StartDmDto) {
    return this.communitiesService.startOrGetDm(userId, dto.recipientId);
  }

  @Get('dms/:conversationId/messages')
  getDmMessages(
    @UserId() userId: string,
    @Param('conversationId') conversationId: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    return this.communitiesService.getDmMessages(userId, conversationId, {
      limit: limit ? Number(limit) : undefined,
      before,
    });
  }

  @Post('dms/:conversationId/messages')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  sendDmMessage(
    @UserId() userId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: SendDmMessageDto,
  ) {
    return this.communitiesService.sendDmMessage(userId, conversationId, dto);
  }

  @Post('upload-media')
  @RequireSchoolModule('STUDY_COMMUNITIES')
  uploadMedia(@UserId() userId: string, @Body() dto: UploadCommunityMediaDto) {
    return this.communitiesService.uploadChatMedia(userId, dto);
  }

  @Get('shareable-notes')
  getShareableNotes(@UserId() userId: string) {
    return this.communitiesService.getShareableStudyNotes(userId);
  }
}
