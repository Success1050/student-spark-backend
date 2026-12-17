-- Performance: indexes on hot foreign keys that had no index starting with them.
CREATE INDEX IF NOT EXISTS "student_subject_grades_studentId_termId_idx" ON "student_subject_grades"("studentId", "termId");
CREATE INDEX IF NOT EXISTS "terminal_report_cards_studentId_termId_idx" ON "terminal_report_cards"("studentId", "termId");
CREATE INDEX IF NOT EXISTS "class_enrollments_studentId_idx" ON "class_enrollments"("studentId");
CREATE INDEX IF NOT EXISTS "finance_payments_invoiceId_idx" ON "finance_payments"("invoiceId");
CREATE INDEX IF NOT EXISTS "quizzes_noteId_idx" ON "quizzes"("noteId");
CREATE INDEX IF NOT EXISTS "notes_subjectId_idx" ON "notes"("subjectId");
CREATE INDEX IF NOT EXISTS "users_classId_idx" ON "users"("classId");
CREATE INDEX IF NOT EXISTS "study_tasks_studyPlanId_idx" ON "study_tasks"("studyPlanId");
CREATE INDEX IF NOT EXISTS "school_subjects_teacherId_idx" ON "school_subjects"("teacherId");
