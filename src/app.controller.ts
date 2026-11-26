import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AppService } from './app.service.js';
import { Public } from './common/decorators/public.decorator.js';
import { PrismaService } from './database/prisma.service.js';

@Controller()
export class AppController {
  private maintenanceCache: { at: number; mode: boolean; message: string | null } | null = null;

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
   * Lightweight health probe for the mobile app / load balancer / deploy script.
   * 200 = API + database reachable. 503 = API up but database unreachable.
   * Also reports maintenance mode so the app can show a friendly banner.
   */
  @Public()
  @Get(['health', 'api/health'])
  async health(@Res() res: Response) {
    const started = Date.now();
    let dbOk = false;
    try {
      await Promise.race([
        this.prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => setTimeout(() => reject(new Error('db timeout')), 3000)),
      ]);
      dbOk = true;
    } catch {
      dbOk = false;
    }

    let maintenance = { mode: false, message: null as string | null };
    if (dbOk) {
      const now = Date.now();
      if (!this.maintenanceCache || now - this.maintenanceCache.at > 15_000) {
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
