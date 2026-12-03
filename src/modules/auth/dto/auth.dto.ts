export class RegisterDto {
  email: string;
  password: string;
  fullName: string;
  role?: 'STUDENT' | 'TEACHER' | 'PARENT'; // Independent Student, Educator, or Parent/Guardian
  referralCode?: string;
  schoolInviteCode?: string;
}

export class LoginDto {
  email: string;
  password: string;
  /** Random id the app stores on the device: a remembered device skips the email code. */
  deviceId?: string;
}

export class InstitutionLoginDto {
  identifier: string; // Email OR Matric No / Admission No / Staff ID
  password: string;
  schoolCode?: string; // Optional: e.g. "UNZ-2026" or slug
  deviceId?: string;
}

export class FirstLoginChangePasswordDto {
  newPassword: string;
}

export class VerifyLoginOtpDto {
  tempTicket: string;
  code: string;
  /** Remember this device after a correct code. */
  deviceId?: string;
}

export class ResendLoginOtpDto {
  tempTicket: string;
}

export class GoogleExchangeDto {
  code: string;
}
