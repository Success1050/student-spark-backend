import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AppService } from './app.service.js';
import { Public } from './common/decorators/public.decorator.js';
import { PrismaService } from './database/prisma.service.js';

@Controller()
export class AppController {
  private maintenanceCache: { at: number; mode: boolean; message: string | null } | null = null;
  private dbProbeCache: { at: number; ok: boolean } | null = null;

  constructor(
    private readonly appService: AppService,
    private readonly prisma: PrismaService,
  ) {}

  @Public()
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  /**
   * Process-only liveness probe. Never touches the database, so uptime
   * monitors (UptimeRobot, load balancers) can ping it as often as they like
   * without keeping the Neon compute awake.
   */
  @Public()
  @Get(['health/live', 'api/health/live'])
  live(@Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      time: new Date().toISOString(),
    });
  }

  /**
   * Health probe for the mobile app / deploy script.
   * 200 = API + database reachable. 503 = API up but database unreachable.
   * Also reports maintenance mode so the app can show a friendly banner.
   * The database result is shared for 60s, so many open apps polling this
   * cause at most one `SELECT 1` per minute instead of one per request.
   */
  @Public()
  @Get(['health', 'api/health'])
  async health(@Res() res: Response) {
    const started = Date.now();
    const now0 = Date.now();
    let dbOk: boolean;
    if (this.dbProbeCache && now0 - this.dbProbeCache.at < 60_000) {
      dbOk = this.dbProbeCache.ok;
    } else {
      try {
        await Promise.race([
          this.prisma.$queryRaw`SELECT 1`,
          new Promise((_, reject) => setTimeout(() => reject(new Error('db timeout')), 3000)),
        ]);
        dbOk = true;
      } catch {
        dbOk = false;
      }
      // Only cache success; a failure is rechecked on the next request.
      this.dbProbeCache = dbOk ? { at: now0, ok: true } : null;
    }

    let maintenance = { mode: false, message: null as string | null };
    if (dbOk) {
      const now = Date.now();
      if (!this.maintenanceCache || now - this.maintenanceCache.at > 60_000) {
        const cfg = await this.prisma.platformConfig
          .findUnique({ where: { key: 'GLOBAL' }, select: { maintenanceMode: true, maintenanceMessage: true } })
          .catch(() => null);
        this.maintenanceCache = {
          at: now,
          mode: Boolean(cfg?.maintenanceMode),
          message: cfg?.maintenanceMessage ?? null,
        };
      }
      maintenance = { mode: this.maintenanceCache.mode, message: this.maintenanceCache.message };
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'ok' : 'degraded',
      database: dbOk ? 'up' : 'down',
      maintenanceMode: maintenance.mode,
      maintenanceMessage: maintenance.message,
      uptimeSeconds: Math.round(process.uptime()),
      latencyMs: Date.now() - started,
      time: new Date().toISOString(),
    });
  }
}
