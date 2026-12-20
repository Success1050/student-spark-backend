-- Daily staff sign-in (teacher attendance)
CREATE TABLE "staff_attendance" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "signedInAt" TIMESTAMP(3) NOT NULL,
    "signedOutAt" TIMESTAMP(3),
    "signInMethod" TEXT NOT NULL,
    "signOutMethod" TEXT,
    "isLate" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "markedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_attendance_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "staff_attendance_settings" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "resumeTime" TEXT NOT NULL DEFAULT '08:00',
    "lateGraceMinutes" INTEGER NOT NULL DEFAULT 0,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "radiusMeters" INTEGER NOT NULL DEFAULT 150,
    "codeSecret" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_attendance_settings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "staff_attendance_schoolId_userId_date_key" ON "staff_attendance"("schoolId", "userId", "date");
CREATE INDEX "staff_attendance_schoolId_date_idx" ON "staff_attendance"("schoolId", "date");
CREATE INDEX "staff_attendance_userId_idx" ON "staff_attendance"("userId");
CREATE UNIQUE INDEX "staff_attendance_settings_schoolId_key" ON "staff_attendance_settings"("schoolId");

ALTER TABLE "staff_attendance" ADD CONSTRAINT "staff_attendance_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "staff_attendance" ADD CONSTRAINT "staff_attendance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "staff_attendance_settings" ADD CONSTRAINT "staff_attendance_settings_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
