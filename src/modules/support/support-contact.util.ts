import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../database/prisma.service.js';

export const DEFAULT_SUPPORT_EMAIL = 'success@studentspark.online';
export const DEFAULT_SUPPORT_PHONE = '+2348128032967';

export interface SupportContact {
  email: string;
  phone: string;
  whatsapp: string;
  /** wa.me link built from the WhatsApp number (digits only). */
  whatsappUrl: string | null;
}

export function buildWhatsappUrl(raw: string | null | undefined): string | null {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 7 ? `https://wa.me/${digits}` : null;
}

/** Support contact from PlatformConfig, with defaults when a field is empty. */
export async function readSupportContact(prisma: PrismaService): Promise<SupportContact & { isDefault: boolean }> {
  const config = await prisma.platformConfig.findUnique({
    where: { key: 'GLOBAL' },
    select: { supportEmail: true, supportPhone: true, supportWhatsapp: true },
  });
  const email = config?.supportEmail?.trim() || DEFAULT_SUPPORT_EMAIL;
  const phone = config?.supportPhone?.trim() || DEFAULT_SUPPORT_PHONE;
  const whatsapp = config?.supportWhatsapp?.trim() || phone;
  return {
    email,
    phone,
    whatsapp,
    whatsappUrl: buildWhatsappUrl(whatsapp),
    isDefault: !config?.supportEmail && !config?.supportPhone && !config?.supportWhatsapp,
  };
}

/** Validates a support-contact update. Empty string / null clears the field (falls back to default). */
export function normalizeSupportContactInput(dto: Record<string, unknown>) {
  const data: { supportEmail?: string | null; supportPhone?: string | null; supportWhatsapp?: string | null } = {};
  const clean = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
  if (dto.email !== undefined || dto.supportEmail !== undefined) {
    const email = clean(dto.email ?? dto.supportEmail).toLowerCase();
    if (email && !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) {
      throw new BadRequestException('Enter a valid support email.');
    }
    data.supportEmail = email || null;
  }
  const phoneField = (value: unknown, label: string) => {
    const v = clean(value);
    if (!v) return null;
    if (!/^\+?[0-9 ()-]{7,20}$/.test(v)) {
      throw new BadRequestException(`Enter a valid ${label} (digits, spaces, + or -).`);
    }
    return v;
  };
  if (dto.phone !== undefined || dto.supportPhone !== undefined) {
    data.supportPhone = phoneField(dto.phone ?? dto.supportPhone, 'phone number');
  }
  if (dto.whatsapp !== undefined || dto.supportWhatsapp !== undefined) {
    data.supportWhatsapp = phoneField(dto.whatsapp ?? dto.supportWhatsapp, 'WhatsApp number');
  }
  return data;
}
