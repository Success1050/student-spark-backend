import { Controller, Delete, Get, Param, Req } from '@nestjs/common';
import { NotesService } from './notes.service.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';

@Controller('notes')
export class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Get()
  findAll(@UserId() userId: string) {
    return this.notesService.findAllByUser(userId);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @UserId() userId: string, @Req() req: any) {
    return this.notesService.findOneById(id, {
      id: userId,
      role: req?.user?.role,
      schoolId: req?.user?.schoolId ?? null,
    });
  }

  @Delete(':id')
  remove(@Param('id') id: string, @UserId() userId: string, @Req() req: any) {
    return this.notesService.deleteNote(id, {
      id: userId,
      role: req?.user?.role,
      schoolId: req?.user?.schoolId ?? null,
    });
  }
}
