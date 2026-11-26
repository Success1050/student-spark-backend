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
      client.data.userId = userId;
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

  emitUnreadCount(userId: string, unreadCount: number) {
    if (!this.server || !userId) return;
    this.server.to(`user:${userId}`).emit('notification:unread_count', {
      unreadCount,
    });
  }
}
