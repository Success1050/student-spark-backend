import { SetMetadata } from '@nestjs/common';

/**
 * Areas a school admin can be limited to. The first admin of a school (and admins added without
 * limits) can do everything; an admin added with limits (Membership.isRestrictedAdmin) can only use
 * the areas in Membership.adminPermissions. Managing other admins is never delegated.
 */
export const ADMIN_PERMISSIONS = [
  'STUDENTS',
  'STAFF',
  'CLASSES',
  'RESULTS',
  'FINANCE',
  'COMMUNICATION',
  'VACANCIES',
  'SUPPORT_TICKETS',
  'SETTINGS',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

export const ADMIN_PERMISSION_LABELS: Record<AdminPermission, { label: string; description: string }> = {
  STUDENTS: { label: 'Students & parents', description: 'Add, edit and remove students; link parents.' },
  STAFF: { label: 'Teachers & staff', description: 'Add, edit and remove teachers and staff.' },
  CLASSES: { label: 'Classes, sessions & structure', description: 'Classes, departments, sessions and terms.' },
  RESULTS: { label: 'Results & promotions', description: 'Broadsheets, grading settings, report cards and promotions.' },
  FINANCE: { label: 'Fees & finance', description: 'Fee structures, invoices, payments and reconciliation.' },
  COMMUNICATION: { label: 'Broadcasts & circulars', description: 'Announcements to students, staff and parents.' },
  VACANCIES: { label: 'Vacancies', description: 'Post and manage school vacancies.' },
  SUPPORT_TICKETS: { label: 'Support tickets', description: 'See and answer help requests from people in the school.' },
  SETTINGS: { label: 'School settings', description: 'School profile, branding, plan and other settings.' },
};

export const ADMIN_PERMISSION_KEY = 'required_admin_permission';
/** Limits a school-admin endpoint to admins who have this area (unrestricted admins always pass). */
export const RequireAdminPermission = (permission: AdminPermission) =>
  SetMetadata(ADMIN_PERMISSION_KEY, permission);
