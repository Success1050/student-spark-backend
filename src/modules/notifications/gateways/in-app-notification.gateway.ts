import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { jwtVerify } from 'jose';
import { getJwtSecretKey } from '../../../common/utils/user-extractor.util.js';
import {
  AuthSessionsService,
  SESSION_REPLACED_MESSAGE,
  tenantKeyFromPayload,
} from '../../auth/auth-sessions.service.js';
import { SparkCreditsService } from '../../credits/spark-credits.service.js';

/**
 * Real-Time In-App Notification Gateway (Socket.io)
 * Pushes instant in-app toast banners and unread badge increments to active mobile users.
 */
@WebSocketGateway({ namespace: '/notifications', cors: { origin: '*' } })
export class InAppNotificationGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(InAppNotificationGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly sessions: AuthSessionsService,
    private readonly credits: SparkCreditsService,
  ) {
    // Spark Credits balance changed (spent, refunded, bought, gifted): update the phone instantly.
    this.credits.onBalanceChange((e) => {
      if (!this.server) return;
      this.server.to(`user:${e.userId}`).emit('credits:balance', { balance: e.balance, delta: e.delta, kind: e.kind });
    });
    // Newest device wins: when an account signs in again for the same school, tell the older
    // device right away (it signs itself out) and drop its live connection.
    this.sessions.onKick((e) => void this.kickOldDevices(e));
  }

  private async kickOldDevices(e: { userId: string; tenantKey: string; keepSessionId: string | null; reason: string }) {
    if (!this.server) return;
    try {
      const sockets = await this.server.in(`user:${e.userId}`).fetchSockets();
      for (const s of sockets) {
        if (s.data?.tenantKey !== e.tenantKey) continue; // other schools stay signed in
        if (e.keepSessionId && s.data?.sid === e.keepSessionId) continue; // the new device
        s.emit('session:revoked', {
          code: e.reason === 'REPLACED' ? 'SESSION_REPLACED' : 'SESSION_REVOKED',
          tenantKey: e.tenantKey,
          keepSessionId: e.keepSessionId,
          message: e.reason === 'REPLACED' ? SESSION_REPLACED_MESSAGE : 'You have been signed out. Please sign in again.',
        });
        s.disconnect(true);
      }
    } catch (err: any) {
      this.logger.warn(`Could not notify old device: ${err?.message}`);
    }
  }

  /**
   * SECURITY: the room is derived ONLY from a cryptographically verified access token
   * (handshake.auth.token or Authorization header). A raw ?userId= is no longer trusted,
   * otherwise anyone could listen to another user's notifications.
   */
  async handleConnection(client: Socket) {
    const raw =
      (client.handshake.auth?.token as string | undefined) ||
      (client.handshake.headers?.authorization as string | undefined) ||
      '';
    const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw.trim();
    if (!token) {
      client.disconnect(true);
      return;
    }
    try {
      const { payload } = await jwtVerify(token, getJwtSecretKey(), { algorithms: ['HS256'] });
      const userId = String((payload as any).sub || (payload as any).id || '');
      if (!userId || (payload as any).type === 'refresh') throw new Error('bad token');
      const state = await this.sessions.check(userId, payload as any).catch(() => 'OK');
      if (state !== 'OK') {
        client.emit('session:revoked', {
          code: state === 'REPLACED' ? 'SESSION_REPLACED' : 'SESSION_REVOKED',
          message: state === 'REPLACED' ? SESSION_REPLACED_MESSAGE : 'You have been signed out. Please sign in again.',
        });
        client.disconnect(true);
        return;
      }
      client.data.userId = userId;
      client.data.tenantKey = tenantKeyFromPayload(payload as any);
      client.data.sid = typeof (payload as any).sid === 'string' ? (payload as any).sid : null;
      void client.join(`user:${userId}`);
      this.logger.debug(`Socket ${client.id} joined room user:${userId}`);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Socket ${client.id} disconnected from /notifications`);
  }

  @SubscribeMessage('register')
  handleRegister(@ConnectedSocket() client: Socket) {
    // Kept for older clients: only ever (re)joins the verified user's own room.
    const userId = client.data?.userId as string | undefined;
    if (userId) {
      void client.join(`user:${userId}`);
      return { joined: `user:${userId}` };
    }
    return { joined: null };
  }

  emitNewNotification(
    userId: string,
    notification: Record<string, unknown>,
    unreadCount: number,
  ) {
    if (!this.server || !userId) return;
    this.server.to(`user:${userId}`).emit('notification:new', {
      notification,
      unreadCount,
    });
    this.server.to(`user:${userId}`).emit('notification:unread_count', {
      unreadCount,
    });
  }

  /** Live progress of a background note summarization job (stage, %, pages, sections). */
  emitNoteProgress(userId: string, payload: Record<string, unknown>) {
    if (!this.server || !userId) return;
    this.server.to(`user:${userId}`).emit('note:progress', payload);
  }

  /** Live progress of a background student/staff bulk import job. */
  emitBulkImportProgress(userId: string, payload: Record<string, unknown>) {
    if (!this.server || !userId) return;
    this.server.to(`user:${userId}`).emit('bulk-import:progress', payload);
  }

  emitUnreadCount(userId: string, unreadCount: number) {
    if (!this.server || !userId) return;
    this.server.to(`user:${userId}`).emit('notification:unread_count', {
      unreadCount,
    });
  }
}
