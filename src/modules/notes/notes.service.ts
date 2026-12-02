import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import { PrismaService } from '../../database/prisma.service.js';

/**
 * Replaces Supabase 'notes' table queries (getAllNotes, getDetailsNotes, deleteNote).
 */
@Injectable()
export class NotesService {
  private readonly logger = new Logger(NotesService.name);

  constructor(private readonly prisma: PrismaService) {}

  private formatNote(note: {
    id: string;
    userId: string;
    schoolId: string | null;
    classId: string | null;
    subjectId: string | null;
    title: string;
    summary: string;
    courseCode: string;
    color: string;
    listsOfTopic: unknown;
    fileUrl: string | null;
    isClassNote: boolean;
    createdAt: Date;
    updatedAt: Date;
    processingStatus?: string;
    processingStage?: string | null;
    processingProgress?: number;
    processingError?: string | null;
    processingErrorCode?: string | null;
    pageCount?: number | null;
    pagesProcessed?: number;
    chunksTotal?: number;
    chunksDone?: number;
    sourceFilePath?: string | null;
    usageRecordId?: string | null;
  }) {
    const { sourceFilePath: _src, usageRecordId: _usage, ...publicNote } = note;
    const rawTopics = Array.isArray(note.listsOfTopic) ? note.listsOfTopic : [];
    const normalizedTopics = rawTopics.map((item: unknown, idx: number) => {
      if (typeof item === 'string') {
        return { id: idx + 1, topic: item, title: item, explanation: '' };
      }
      const obj = (item || {}) as Record<string, unknown>;
      return {
        id: Number(obj.id) || idx + 1,
        topic: String(obj.topic || obj.title || `Topic ${idx + 1}`),
        title: String(obj.topic || obj.title || `Topic ${idx + 1}`),
        explanation: String(obj.explanation || ''),
      };
    });

    return {
      ...publicNote,
      status: note.processingStatus || 'READY',
      processing_status: note.processingStatus || 'READY',
      processing: {
        status: note.processingStatus || 'READY',
        stage: note.processingStage ?? null,
        progress: note.processingProgress ?? 100,
        error: note.processingError ?? null,
        errorCode: note.processingErrorCode ?? null,
        pageCount: note.pageCount ?? null,
        pagesProcessed: note.pagesProcessed ?? 0,
        chunksTotal: note.chunksTotal ?? 0,
        chunksDone: note.chunksDone ?? 0,
      },
      user_id: note.userId,
      course_code: note.courseCode,
      file_url: note.fileUrl,
      ai_summary: note.summary,
      lists_of_topic: normalizedTopics,
      created_at: note.createdAt.toISOString(),
    };
  }

  async findAllByUser(userId: string) {
    if (!userId) return [];
    const notes = await this.prisma.note.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return notes.map((n) => this.formatNote(n));
  }

  /**
   * Owner can always read. Class notes are readable by members of the same school.
   * Super admins can read anything.
   */
  async findOneById(noteId: string, viewer: { id?: string; role?: string; schoolId?: string | null }) {
    const note = await this.prisma.note.findUnique({
      where: { id: String(noteId) },
    });
    if (!note) throw new NotFoundException('Note not found');
    if (!this.canRead(note, viewer)) throw new NotFoundException('Note not found');
    return this.formatNote(note);
  }

  private canRead(
    note: { userId: string; isClassNote: boolean; schoolId: string | null },
    viewer: { id?: string; role?: string; schoolId?: string | null },
  ) {
    if (!viewer.id) return false;
    if (note.userId === viewer.id) return true;
    if (String(viewer.role).toUpperCase() === 'SUPER_ADMIN') return true;
    return Boolean(note.isClassNote && note.schoolId && note.schoolId === viewer.schoolId);
  }

  async deleteNote(noteId: string, viewer: { id?: string; role?: string; schoolId?: string | null }) {
    const note = await this.prisma.note.findUnique({
      where: { id: String(noteId) },
      select: { sourceFilePath: true, userId: true, schoolId: true },
    });
    if (!note) throw new NotFoundException('Note not found');
    const role = String(viewer.role).toUpperCase();
    const allowed =
      note.userId === viewer.id ||
      role === 'SUPER_ADMIN' ||
      (role === 'SCHOOL_ADMIN' && !!note.schoolId && note.schoolId === viewer.schoolId);
    if (!allowed) throw new ForbiddenException('You can only delete your own notes');
    await this.prisma.note.delete({
      where: { id: String(noteId) },
    });
    // A note deleted while still queued/processing may leave its uploaded temp file behind.
    if (note?.sourceFilePath) {
      await fs.promises.unlink(note.sourceFilePath).catch(() => undefined);
    }
    return { deleted: true, id: noteId };
  }
}
