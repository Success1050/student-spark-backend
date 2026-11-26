import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

/** Fields that must never leave the server, whatever endpoint returns them. */
const ALWAYS_STRIP = new Set(['passwordHash', 'geminiApiKeyOverride', 'tokenHash']);

/** A full School row (as opposed to an explicit "reveal key" payload). */
const looksLikeSchoolRow = (obj: Record<string, unknown>) =>
  'masterSecretKey' in obj && ('slug' in obj || 'schoolCode' in obj) && 'enabledModules' in obj;

/**
 * Defense in depth: recursively removes credential material from every JSON response, so an
 * accidental `include: { user: true }` / `school: true` can never leak password hashes or a
 * school's master secret key. Super admins may still see school master keys (they manage them);
 * explicit "reveal secret" responses are not school rows and are unaffected.
 */
function scrub(value: unknown, isSuperAdmin: boolean, depth = 0): unknown {
  if (depth > 14 || value === null || typeof value !== 'object') return value;
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const s = scrub(v, isSuperAdmin, depth + 1);
      if (s !== v) changed = true;
      return s;
    });
    return changed ? out : value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value; // Decimal, class instances, etc.

  const obj = value as Record<string, unknown>;
  const stripSchoolKey = !isSuperAdmin && looksLikeSchoolRow(obj);
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(obj)) {
    if (ALWAYS_STRIP.has(key) || (stripSchoolKey && key === 'masterSecretKey')) {
      out = out || { ...obj };
      delete out[key];
      continue;
    }
    const child = obj[key];
    const cleaned = scrub(child, isSuperAdmin, depth + 1);
    if (cleaned !== child) {
      out = out || { ...obj };
      out[key] = cleaned;
    }
  }
  return out || obj;
}

@Injectable()
export class TransformInterceptor<T> implements NestInterceptor<T, unknown> {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest?.();
    const isSuperAdmin = String(req?.user?.role || '').toUpperCase() === 'SUPER_ADMIN';
    return next.handle().pipe(
      map((raw) => {
        const res = scrub(raw, isSuperAdmin);
        if (res && typeof res === 'object' && 'success' in res) {
          return res;
        }
        return {
          success: true,
          data: res,
          timestamp: new Date().toISOString(),
        };
      }),
    );
  }
}
