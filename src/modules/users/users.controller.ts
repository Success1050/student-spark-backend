import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { UsersService } from './users.service.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * Resolves the target user for a request. Users may only act on themselves; a SUPER_ADMIN
   * may target anyone. Prevents editing / reading other users' private profile data by id.
   */
  private resolveTarget(id: string, userId: string, req: any): string {
    if (!userId) throw new UnauthorizedException('Please sign in again');
    if (!id || id === 'me' || id === userId) return userId;
    if (String(req?.user?.role || '').toUpperCase() === 'SUPER_ADMIN') return id;
    throw new ForbiddenException('You can only access your own profile');
  }

  /** Upload / replace the signed-in user's profile picture (multipart field "file"). */
  @Post('me/avatar')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  uploadMyAvatar(
    @UploadedFile() file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
    @UserId() userId: string,
  ) {
    if (!userId) throw new UnauthorizedException('Please sign in again');
    return this.usersService.uploadAvatar(userId, file);
  }

  @Delete('me/avatar')
  removeMyAvatar(@UserId() userId: string) {
    if (!userId) throw new UnauthorizedException('Please sign in again');
    return this.usersService.removeAvatar(userId);
  }

  @Get(':id')
  getProfile(@Param('id') id: string, @UserId() userId: string, @Req() req: any) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.getProfile(finalId);
  }

  @Patch(':id')
  updateProfile(
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @UserId() userId: string,
    @Req() req: any,
  ) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.updateProfile(finalId, body);
  }

  @Get(':id/streak')
  getStreak(@Param('id') id: string, @UserId() userId: string, @Req() req: any) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.getStreak(finalId);
  }

  @Post(':id/streak')
  updateStreak(@Param('id') id: string, @UserId() userId: string, @Req() req: any) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.updateStreak(finalId);
  }

  @Get(':id/courses')
  getCourses(@Param('id') id: string, @UserId() userId: string, @Req() req: any) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.getUserCourses(finalId);
  }

  @Post(':id/courses')
  addCourse(
    @Param('id') id: string,
    @Body() body: { courseCode: string; color: string },
    @UserId() userId: string,
    @Req() req: any,
  ) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.addUserCourse(finalId, body.courseCode, body.color);
  }

  @Delete(':id/courses/:courseId')
  deleteCourse(
    @Param('id') id: string,
    @Param('courseId') courseId: string,
    @UserId() userId: string,
    @Req() req: any,
  ) {
    const finalId = this.resolveTarget(id, userId, req);
    return this.usersService.deleteUserCourse(courseId, finalId);
  }
}
