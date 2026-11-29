import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';

export interface NoteViewer {
  id: string;
  role?: string | null;
  schoolId?: string | null;
}

export const viewerFromReq = (userId: string, req: any): NoteViewer => ({
  id: userId,
  role: req?.user?.role ?? null,
  schoolId: req?.user?.schoolId ?? null,
});

export const isSuperAdmin = (v: NoteViewer) => String(v.role || '').toUpperCase() === 'SUPER_ADMIN';

/** Same rule as NotesService: owner, super admin, or a class note in the viewer's school. */
export function canReadNote(
  note: { userId: string; isClassNote: boolean; schoolId: string | null },
  viewer: NoteViewer,
) {
  if (!viewer.id) return false;
  if (note.userId === viewer.id) return true;
  if (isSuperAdmin(viewer)) return true;
  return Boolean(note.isClassNote && note.schoolId && note.schoolId === viewer.schoolId);
}

export async function loadReadableNote(prisma: PrismaService, noteId: string, viewer: NoteViewer) {
  const note = await prisma.note.findUnique({ where: { id: String(noteId || '') } });
  if (!note || !canReadNote(note, viewer)) throw new NotFoundException('Note not found');
  return note;
}

/** Note topics as { topic, explanation } whatever shape they were saved in. */
export function noteTopics(listsOfTopic: unknown): { topic: string; explanation: string }[] {
  const raw = Array.isArray(listsOfTopic) ? listsOfTopic : [];
  return raw
    .map((item: unknown) => {
      if (typeof item === 'string') return { topic: item, explanation: '' };
      const o = (item || {}) as Record<string, unknown>;
      return { topic: String(o.topic || o.title || '').trim(), explanation: String(o.explanation || '').trim() };
    })
    .filter((t) => t.topic || t.explanation);
}
