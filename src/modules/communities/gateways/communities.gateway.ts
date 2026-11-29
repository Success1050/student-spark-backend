import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { jwtVerify } from 'jose';
import { AuthSessionsService } from '../../auth/auth-sessions.service.js';
import { Server, Socket } from 'socket.io';
import { getJwtSecretKey } from '../../../common/utils/user-extractor.util.js';
import { PrismaService } from '../../../database/prisma.service.js';

interface SocketIdentity {
  userId: string;
  schoolId: string | null;
  role: string;
  fullName: string;
}

/**
 * Real-time gateway for Communities (group channels) & 1v1 Direct Messages (/communities).
 *
 * SECURITY: a socket's user comes ONLY from a verified access token (handshake.auth.token).
 * Joining a channel / DM room is checked against membership & school.
 *
 * Rooms:
 *  - user:{id}        every socket of a user (DM events, receipts, own read sync)
 *  - community:{id}   every member of a community (new messages → live unread badges)
 *  - channel:{id}     sockets currently VIEWING a channel (typing, edits, no push needed)
 *  - dm:{id}          sockets currently VIEWING a DM (typing, no push needed)
 */
@WebSocketGateway({ namespace: '/communities', cors: { origin: '*' } })
export class CommunitiesGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(CommunitiesGateway.name);
  private readonly onlineSocketsByUser = new Map<string, Set<string>>();
  /** socketId → rooms it is viewing (channel:* / dm:*) */
  private readonly viewingBySocket = new Map<string, Set<string>>();

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AuthSessionsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Connection & auth
  // ---------------------------------------------------------------------------

  private async authenticate(client: Socket): Promise<SocketIdentity | null> {
    const raw =
      (client.handshake.auth?.token as string | undefined) ||
      (client.handshake.headers?.authorization as string | undefined) ||
      '';
    const token = raw.replace(/^Bearer\s+/i, '').trim();
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, getJwtSecretKey(), { algorithms: ['HS256'] });
      const userId = typeof payload?.sub === 'string' ? payload.sub : '';
      if (!userId || (payload as any).type === 'refresh') return null;
      // Device signed out by a newer sign-in for the same school: no live chat for it.
      if ((await this.sessions.check(userId, payload as any).catch(() => 'OK')) !== 'OK') return null;
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, schoolId: true, role: true, fullName: true, isSuspended: true },
      });
      if (!user || user.isSuspended) return null;
      return {
        userId: user.id,
        schoolId: user.schoolId,
        role: String(user.role),
        fullName: user.fullName || 'Student',
      };
    } catch {
      return null;
    }
  }

  async handleConnection(client: Socket) {
    // Clients emit right after 'connect'; handlers await this so nothing is lost.
    const pending = this.authenticate(client);
    client.data.authPromise = pending;
    const identity = await pending;
    if (!identity) {
      client.emit('community:auth_error', { message: 'Session expired. Please sign in again.' });
      client.disconnect(true);
      return;
    }
    client.data.identity = identity;
    const { userId, schoolId } = identity;

    void client.join(`user:${userId}`);
    if (schoolId) void client.join(`school:${schoolId}`);
    if (!this.onlineSocketsByUser.has(userId)) this.onlineSocketsByUser.set(userId, new Set());
    this.onlineSocketsByUser.get(userId)!.add(client.id);

    try {
      const memberships = await this.prisma.communityMember.findMany({
        where: { userId },
        select: { communityId: true },
      });
      for (const m of memberships) void client.join(`community:${m.communityId}`);
    } catch (err) {
      this.logger.warn(`Could not join community rooms: ${(err as Error).message}`);
    }

    void this.markPendingDmsDelivered(userId);
    client.emit('community:ready', { userId });
  }

  handleDisconnect(client: Socket) {
    const identity = client.data?.identity as SocketIdentity | undefined;
    this.viewingBySocket.delete(client.id);
    if (!identity) return;
    const set = this.onlineSocketsByUser.get(identity.userId);
    if (set) {
      set.delete(client.id);
      if (set.size === 0) this.onlineSocketsByUser.delete(identity.userId);
    }
  }

  private async identityOf(client: Socket): Promise<SocketIdentity | null> {
    const ready = client.data?.identity as SocketIdentity | undefined;
    if (ready) return ready;
    const pending = client.data?.authPromise as Promise<SocketIdentity | null> | undefined;
    return pending ? await pending : null;
  }

  // ---------------------------------------------------------------------------
  // Presence helpers (used by the service to decide who needs a push)
  // ---------------------------------------------------------------------------

  isUserOnline(userId: string): boolean {
    const set = this.onlineSocketsByUser.get(userId);
    return !!set && set.size > 0;
  }

  getOnlineUserCount(): number {
    return this.onlineSocketsByUser.size;
  }

  /** True when one of the user's sockets currently has this channel / DM open. */
  isViewing(userId: string, room: string): boolean {
    const sockets = this.onlineSocketsByUser.get(userId);
    if (!sockets) return false;
    for (const id of sockets) if (this.viewingBySocket.get(id)?.has(room)) return true;
    return false;
  }

  private markViewing(client: Socket, room: string, viewing: boolean) {
    let rooms = this.viewingBySocket.get(client.id);
    if (!rooms) {
      rooms = new Set();
      this.viewingBySocket.set(client.id, rooms);
    }
    if (viewing) rooms.add(room);
    else rooms.delete(room);
  }

  // ---------------------------------------------------------------------------
  // Access checks
  // ---------------------------------------------------------------------------

  private async canAccessChannel(identity: SocketIdentity, channelId: string): Promise<boolean> {
    const channel = await this.prisma.communityChannel.findUnique({
      where: { id: channelId },
      select: {
        community: { select: { id: true, zone: true, isPublic: true, schoolId: true } },
      },
    });
    if (!channel) return false;
    const c = channel.community;
    if (identity.role === 'SUPER_ADMIN') return true;
    if (c.zone === 'CROSS_SCHOOL' && c.isPublic) return true;
    if (c.zone === 'MY_CAMPUS' && c.schoolId && c.schoolId === identity.schoolId) return true;
    const member = await this.prisma.communityMember.findUnique({
      where: { communityId_userId: { communityId: c.id, userId: identity.userId } },
      select: { id: true },
    });
    return Boolean(member);
  }

  private async dmParticipants(conversationId: string) {
    return this.prisma.directConversation.findUnique({
      where: { id: conversationId },
      select: { participantAId: true, participantBId: true },
    });
  }

  // ---------------------------------------------------------------------------
  // Client events
  // ---------------------------------------------------------------------------

  @SubscribeMessage('join:channel')
  async handleJoinChannel(@ConnectedSocket() client: Socket, @MessageBody() payload: { channelId?: string }) {
    const identity = await this.identityOf(client);
    const channelId = String(payload?.channelId || '');
    if (!identity || !channelId) return { joined: false };
    if (!(await this.canAccessChannel(identity, channelId))) return { joined: false, reason: 'FORBIDDEN' };
    void client.join(`channel:${channelId}`);
    this.markViewing(client, `channel:${channelId}`, true);
    return { joined: true, channelId };
  }

  @SubscribeMessage('leave:channel')
  async handleLeaveChannel(@ConnectedSocket() client: Socket, @MessageBody() payload: { channelId?: string }) {
    const channelId = String(payload?.channelId || '');
    if (channelId) {
      void client.leave(`channel:${channelId}`);
      this.markViewing(client, `channel:${channelId}`, false);
    }
    return { left: true };
  }

  @SubscribeMessage('join:dm')
  async handleJoinDm(@ConnectedSocket() client: Socket, @MessageBody() payload: { conversationId?: string }) {
    const identity = await this.identityOf(client);
    const conversationId = String(payload?.conversationId || '');
    if (!identity || !conversationId) return { joined: false };
    const conv = await this.dmParticipants(conversationId);
    if (!conv || (conv.participantAId !== identity.userId && conv.participantBId !== identity.userId)) {
      return { joined: false, reason: 'FORBIDDEN' };
    }
    void client.join(`dm:${conversationId}`);
    this.markViewing(client, `dm:${conversationId}`, true);
    return { joined: true, conversationId };
  }

  @SubscribeMessage('leave:dm')
  async handleLeaveDm(@ConnectedSocket() client: Socket, @MessageBody() payload: { conversationId?: string }) {
    const conversationId = String(payload?.conversationId || '');
    if (conversationId) {
      void client.leave(`dm:${conversationId}`);
      this.markViewing(client, `dm:${conversationId}`, false);
    }
    return { left: true };
  }

  @SubscribeMessage('typing:channel')
  async handleChannelTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { channelId?: string; isTyping?: boolean },
  ) {
    const identity = await this.identityOf(client);
    const channelId = String(payload?.channelId || '');
    if (!identity || !channelId || !client.rooms.has(`channel:${channelId}`)) return;
    client.to(`channel:${channelId}`).emit('community:typing', {
      channelId,
      userId: identity.userId,
      fullName: identity.fullName,
      isTyping: !!payload?.isTyping,
    });
  }

  @SubscribeMessage('typing:dm')
  async handleDmTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string; isTyping?: boolean },
  ) {
    const identity = await this.identityOf(client);
    const conversationId = String(payload?.conversationId || '');
    if (!identity || !conversationId || !client.rooms.has(`dm:${conversationId}`)) return;
    client.to(`dm:${conversationId}`).emit('dm:typing', {
      conversationId,
      userId: identity.userId,
      fullName: identity.fullName,
      isTyping: !!payload?.isTyping,
    });
  }

  /** The viewer saw new messages in a channel: move their read marker to now. */
  @SubscribeMessage('channel:read')
  async handleChannelRead(@ConnectedSocket() client: Socket, @MessageBody() payload: { channelId?: string }) {
    const identity = await this.identityOf(client);
    const channelId = String(payload?.channelId || '');
    if (!identity || !channelId || !client.rooms.has(`channel:${channelId}`)) return;
    await this.markChannelRead(identity.userId, channelId);
  }

  /** The viewer saw new messages in a DM: mark them read and tell the sender (blue ticks). */
  @SubscribeMessage('dm:read')
  async handleDmRead(@ConnectedSocket() client: Socket, @MessageBody() payload: { conversationId?: string }) {
    const identity = await this.identityOf(client);
    const conversationId = String(payload?.conversationId || '');
    if (!identity || !conversationId || !client.rooms.has(`dm:${conversationId}`)) return;
    await this.markDmRead(identity.userId, conversationId);
  }

  // ---------------------------------------------------------------------------
  // Read / delivery state (shared with the service)
  // ---------------------------------------------------------------------------

  async markChannelRead(userId: string, channelId: string) {
    const now = new Date();
    try {
      await this.prisma.communityChannelRead.upsert({
        where: { userId_channelId: { userId, channelId } },
        create: { userId, channelId, lastReadAt: now },
        update: { lastReadAt: now },
      });
      // Other devices of the same user clear the badge too.
      this.server?.to(`user:${userId}`).emit('community:read', { channelId, readAt: now.toISOString() });
    } catch (err) {
      this.logger.warn(`markChannelRead failed: ${(err as Error).message}`);
    }
  }

  async markDmRead(readerId: string, conversationId: string) {
    const conv = await this.dmParticipants(conversationId);
    if (!conv || (conv.participantAId !== readerId && conv.participantBId !== readerId)) return;
    const now = new Date();
    const result = await this.prisma.directMessage.updateMany({
      where: { conversationId, senderId: { not: readerId }, readAt: null },
      data: { readAt: now },
    });
    // Read implies delivered.
    await this.prisma.directMessage.updateMany({
      where: { conversationId, senderId: { not: readerId }, deliveredAt: null },
      data: { deliveredAt: now },
    });
    this.emitDmRead(conversationId, readerId, conv.participantAId, conv.participantBId, now, result.count);
  }

  /** On connect: everything sent to this user while they were away is now delivered. */
  private async markPendingDmsDelivered(userId: string) {
    try {
      const pending = await this.prisma.directMessage.findMany({
        where: {
          deliveredAt: null,
          senderId: { not: userId },
          conversation: { OR: [{ participantAId: userId }, { participantBId: userId }] },
        },
        select: { conversationId: true, senderId: true },
        distinct: ['conversationId'],
        take: 200,
      });
      if (pending.length === 0) return;
      const now = new Date();
      await this.prisma.directMessage.updateMany({
        where: {
          deliveredAt: null,
          senderId: { not: userId },
          conversationId: { in: pending.map((p) => p.conversationId) },
        },
        data: { deliveredAt: now },
      });
      for (const p of pending) {
        this.server?.to(`user:${p.senderId}`).emit('dm:delivered', {
          conversationId: p.conversationId,
          deliveredAt: now.toISOString(),
        });
      }
    } catch (err) {
      this.logger.warn(`markPendingDmsDelivered failed: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Emitters (called by CommunitiesService)
  // ---------------------------------------------------------------------------

  /** New channel message → viewers of the channel + every member (live badges / previews). */
  emitChannelMessage(channelId: string, message: unknown, communityId?: string) {
    if (!this.server || !channelId) return;
    let target = this.server.to(`channel:${channelId}`);
    if (communityId) target = target.to(`community:${communityId}`);
    target.emit('community:message:new', { channelId, communityId, message });
  }

  emitChannelMessageUpdated(channelId: string, message: unknown) {
    if (!this.server || !channelId) return;
    this.server.to(`channel:${channelId}`).emit('community:message:updated', { channelId, message });
  }

  emitChannelMessageDeleted(channelId: string, messageId: string) {
    if (!this.server || !channelId) return;
    this.server.to(`channel:${channelId}`).emit('community:message:deleted', { channelId, messageId });
  }

  emitDmMessage(conversationId: string, participantAId: string, participantBId: string, message: unknown) {
    if (!this.server) return;
    this.server
      .to(`user:${participantAId}`)
      .to(`user:${participantBId}`)
      .emit('dm:message:new', { conversationId, message });
  }

  emitDmRead(
    conversationId: string,
    readerId: string,
    participantAId?: string,
    participantBId?: string,
    readAt: Date = new Date(),
    count?: number,
  ) {
    if (!this.server || !conversationId) return;
    let target = this.server.to(`dm:${conversationId}`);
    if (participantAId) target = target.to(`user:${participantAId}`);
    if (participantBId) target = target.to(`user:${participantBId}`);
    target.emit('dm:read', { conversationId, readerId, readAt: readAt.toISOString(), count });
  }

  /** Put all of a user's connected sockets into / out of a community's room. */
  addUserToCommunity(userId: string, communityId: string) {
    this.server?.in(`user:${userId}`).socketsJoin(`community:${communityId}`);
  }

  removeUserFromCommunity(userId: string, communityId: string) {
    this.server?.in(`user:${userId}`).socketsLeave(`community:${communityId}`);
  }
}
