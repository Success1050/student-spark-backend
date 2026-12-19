/**
 * In-process signal that study tasks were created/moved, so the reminder cron can skip
 * database polling until the next task is actually due (lets Neon scale to zero).
 */
let version = 0;

export function markStudyTasksChanged(): void {
  version += 1;
}

export function studyTasksVersion(): number {
  return version;
}
