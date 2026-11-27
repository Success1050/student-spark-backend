import { Logger, OnModuleDestroy } from '@nestjs/common';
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
import { Server, Socket } from 'socket.io';
import { getJwtSecretKey } from '../../../common/utils/user-extractor.util.js';
import { BattleQuestion } from '../dto/games.dto.js';
import { GamesService } from '../games.service.js';
import { GroupBattleDeniedError, GroupBattleService } from '../group-battle.service.js';

/*
 * LIVE GROUP BATTLE: many players, one PIN, server-driven rounds.
 * Every player is identified ONLY by a verified access token (handshake.auth.token).
 * Scores are computed on the server from the server's own clock, so clients can't fake speed.
 */

const COUNTDOWN_SECONDS = 3;
const REVEAL_MS = 4500;
const LOBBY_IDLE_MS = 30 * 60 * 1000;
const RECONNECT_GRACE_MS = 45 * 1000;
const QUESTION_COUNTS = [5, 10, 15];
const SECONDS_OPTIONS = [10, 15, 20];

type RoomStatus = 'LOBBY' | 'COUNTDOWN' | 'QUESTION' | 'REVEAL' | 'FINISHED';

interface GroupPlayer {
  userId: string;
  name: string;
  avatarUrl?: string;
  socketId: string | null;
  connected: boolean;
  disconnectedAt?: number;
  score: number;
  streak: number;
  bestStreak: number;
  correctCount: number;
  answeredCount: number;
  joinedAt: number;
  /** Host running the game as quizmaster ("Just host"): sees everything, never scores. */
  spectator: boolean;
  /** Answer for the current question only. */
  answer?: { option: number; atMs: number; correct: boolean; points: number };
}

interface GroupRoom {
  pin: string;
  hostUserId: string;
  maxPlayers: number;
  minPlayers: number;
  /** false = host runs the game as quizmaster and doesn't compete. */
  hostPlays: boolean;
  hostWasSubscribed: boolean;
  noteId?: string;
  noteTitle?: string;
  questionCount: number;
  secondsPerQuestion: number;
  questions: BattleQuestion[];
  status: RoomStatus;
  currentIndex: number;
  questionStartedAt: number;
  questionEndsAt: number;
  players: Map<string, GroupPlayer>;
  banned: Set<string>;
  sessionId: string | null;
  timer?: NodeJS.Timeout;
  createdAt: number;
  lastActivityAt: number;
}

interface SocketAuth {
  userId: string;
}

@WebSocketGateway({ namespace: '/games/group-battle', cors: { origin: '*' } })
export class GroupBattleGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(GroupBattleGateway.name);

  @WebSocketServer()
  server: Server;

  private readonly rooms = new Map<string, GroupRoom>();
  /** userId -> pin of the room they're in (one room per user). */
  private readonly userRoom = new Map<string, string>();
  private readonly lastReactionAt = new Map<string, number>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly gamesService: GamesService,
    private readonly groupBattle: GroupBattleService,
  ) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
    for (const room of this.rooms.values()) if (room.timer) clearTimeout(room.timer);
  }

  // ---------------------------------------------------------------------------
  // Connection / auth
  // ---------------------------------------------------------------------------

  private async authenticate(client: Socket): Promise<SocketAuth | null> {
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
      return { userId };
    } catch {
      return null;
    }
  }

  async handleConnection(client: Socket) {
    // Clients emit right after 'connect', before this async check finishes, so handlers await it.
    const pending = this.authenticate(client);
    client.data.authPromise = pending;
    const auth = await pending;
    if (!auth) {
      client.emit('group:error', {
        code: 'AUTH',
        message: 'Your session has expired. Please sign in again to play group battles.',
      });
      client.disconnect(true);
      return;
    }
    client.data.auth = auth;
  }

  handleDisconnect(client: Socket) {
    const auth = client.data?.auth as SocketAuth | undefined;
    if (!auth) return;
    const pin = this.userRoom.get(auth.userId);
    const room = pin ? this.rooms.get(pin) : undefined;
    if (!room) return;
    const player = room.players.get(auth.userId);
    if (!player || player.socketId !== client.id) return; // already reconnected on a newer socket

    if (room.status === 'LOBBY') {
      if (auth.userId === room.hostUserId) {
        this.closeRoom(room, 'The host left, so this group battle was closed.');
      } else {
        this.removePlayer(room, auth.userId);
        this.broadcastLobby(room);
      }
      return;
    }

    // Mid-game: keep their score on the board and let them reconnect.
    player.connected = false;
    player.socketId = null;
    player.disconnectedAt = Date.now();
    this.broadcastLobby(room);
    this.maybeResolveEarly(room);
    if (this.connectedCount(room) === 0) this.finishGame(room, true);
  }

  private async userOf(client: Socket): Promise<string | null> {
    const ready = (client.data?.auth as SocketAuth | undefined)?.userId;
    if (ready) return ready;
    const pending = client.data?.authPromise as Promise<SocketAuth | null> | undefined;
    const auth = pending ? await pending : null;
    return auth?.userId || null;
  }

  private fail(client: Socket, code: string, message: string) {
    client.emit('group:error', { code, message });
  }

  // ---------------------------------------------------------------------------
  // Client events
  // ---------------------------------------------------------------------------

  @SubscribeMessage('group:host')
  async handleHost(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      noteId?: string;
      noteTitle?: string;
      questionCount?: number;
      secondsPerQuestion?: number;
      /** false = "Just host": run the game as quizmaster without competing. */
      hostPlays?: boolean;
    },
  ) {
    const userId = await this.userOf(client);
    if (!userId) return this.fail(client, 'AUTH', 'Please sign in again.');

    const hostPlays = payload?.hostPlays !== false;
    let access: { maxPlayers: number; minPlayers: number; isSubscribed: boolean };
    try {
      access = await this.groupBattle.assertCanHost(userId, hostPlays);
    } catch (err) {
      if (err instanceof GroupBattleDeniedError) return this.fail(client, err.code, err.message);
      return this.fail(client, 'SERVER', 'Could not check your plan. Please try again.');
    }

    this.leaveCurrentRoom(userId);

    const questionCount = QUESTION_COUNTS.includes(Number(payload?.questionCount))
      ? Number(payload.questionCount)
      : 10;
    const secondsPerQuestion = SECONDS_OPTIONS.includes(Number(payload?.secondsPerQuestion))
      ? Number(payload.secondsPerQuestion)
      : 15;

    client.emit('group:preparing', { message: 'Preparing questions…' });
    const [profile, questions] = await Promise.all([
      this.gamesService.resolveUserProfile(userId),
      this.gamesService.generateBattleQuestions(payload?.noteId, undefined, questionCount, userId),
    ]);
    if (!client.connected) return;

    const pin = this.generatePin();
    const now = Date.now();
    const room: GroupRoom = {
      pin,
      hostUserId: userId,
      maxPlayers: access.maxPlayers,
      minPlayers: access.minPlayers,
      hostPlays,
      hostWasSubscribed: access.isSubscribed,
      noteId: payload?.noteId || undefined,
      noteTitle: payload?.noteTitle ? String(payload.noteTitle).slice(0, 120) : undefined,
      questionCount: questions.length,
      secondsPerQuestion,
      questions,
      status: 'LOBBY',
      currentIndex: -1,
      questionStartedAt: 0,
      questionEndsAt: 0,
      players: new Map(),
      banned: new Set(),
      sessionId: null,
      createdAt: now,
      lastActivityAt: now,
    };
    this.rooms.set(pin, room);
    this.addPlayer(room, client, userId, profile.fullName || 'Host', profile.avatarUrl || undefined, !hostPlays);
    this.broadcastLobby(room);
  }

  @SubscribeMessage('group:join')
  async handleJoin(@ConnectedSocket() client: Socket, @MessageBody() payload: { pin?: string }) {
    const userId = await this.userOf(client);
    if (!userId) return this.fail(client, 'AUTH', 'Please sign in again.');
    const pin = String(payload?.pin || '').trim().toUpperCase();
    const room = this.rooms.get(pin);
    if (!room || room.status === 'FINISHED') {
      return this.fail(client, 'NOT_FOUND', `No group battle found with PIN ${pin || '—'}. Check the PIN with your host.`);
    }

    const existing = room.players.get(userId);
    if (existing) {
      // Reconnect (app restarted, network blip): reattach to the same seat.
      const otherPin = this.userRoom.get(userId);
      if (otherPin && otherPin !== room.pin) this.leaveCurrentRoom(userId);
      this.userRoom.set(userId, room.pin);
      this.attachSocket(room, existing, client);
      this.broadcastLobby(room);
      this.sendCurrentState(room, existing, client);
      return;
    }

    if (room.banned.has(userId)) return this.fail(client, 'KICKED', 'The host removed you from this battle.');
    if (room.status !== 'LOBBY') {
      return this.fail(client, 'ALREADY_STARTED', 'This battle has already started. Ask the host for the next one!');
    }
    if (this.competitorCount(room) >= room.maxPlayers) {
      return this.fail(
        client,
        'ROOM_FULL',
        room.hostWasSubscribed
          ? `This battle is full (${room.maxPlayers} players).`
          : `This battle is full (${room.maxPlayers} players).`,
      );
    }

    try {
      await this.groupBattle.assertCanJoin(userId);
    } catch (err) {
      if (err instanceof GroupBattleDeniedError) return this.fail(client, err.code, err.message);
      return this.fail(client, 'SERVER', 'Could not check your plan. Please try again.');
    }

    const profile = await this.gamesService.resolveUserProfile(userId);
    if (!client.connected || !this.rooms.has(pin) || room.status !== 'LOBBY') return;
    if (this.competitorCount(room) >= room.maxPlayers) return this.fail(client, 'ROOM_FULL', 'This battle just filled up.');

    this.leaveCurrentRoom(userId);
    this.addPlayer(room, client, userId, profile.fullName || 'Scholar', profile.avatarUrl || undefined);
    this.broadcastLobby(room);
  }

  @SubscribeMessage('group:leave')
  async handleLeave(@ConnectedSocket() client: Socket) {
    const userId = await this.userOf(client);
    if (!userId) return;
    this.leaveCurrentRoom(userId);
    client.emit('group:left', {});
  }

  @SubscribeMessage('group:kick')
  async handleKick(@ConnectedSocket() client: Socket, @MessageBody() payload: { userId?: string }) {
    const userId = await this.userOf(client);
    const room = userId ? this.roomOf(userId) : undefined;
    if (!room || room.hostUserId !== userId || room.status !== 'LOBBY') return;
    const target = String(payload?.userId || '');
    if (!target || target === userId || !room.players.has(target)) return;
    const player = room.players.get(target)!;
    room.banned.add(target);
    if (player.socketId) {
      this.server.to(player.socketId).emit('group:kicked', { message: 'The host removed you from this battle.' });
      this.server.in(player.socketId).socketsLeave(this.channel(room));
    }
    this.removePlayer(room, target);
    this.broadcastLobby(room);
  }

  @SubscribeMessage('group:start')
  async handleStart(@ConnectedSocket() client: Socket) {
    const userId = await this.userOf(client);
    const room = userId ? this.roomOf(userId) : undefined;
    if (!room || !userId) return this.fail(client, 'NOT_FOUND', 'You are not in a group battle.');
    if (room.hostUserId !== userId) return this.fail(client, 'NOT_HOST', 'Only the host can start the battle.');
    if (room.status !== 'LOBBY') return;
    if (this.connectedCount(room) < room.minPlayers) {
      return this.fail(
        client,
        'NOT_ENOUGH_PLAYERS',
        `You need at least ${room.minPlayers} players${room.hostPlays ? '' : ' (not counting you as quizmaster)'} to start.`,
      );
    }

    // Re-check the plan at start (free allowance is only used when a game actually starts).
    try {
      const access = await this.groupBattle.assertCanHost(userId, room.hostPlays);
      room.hostWasSubscribed = access.isSubscribed;
    } catch (err) {
      if (err instanceof GroupBattleDeniedError) return this.fail(client, err.code, err.message);
      return this.fail(client, 'SERVER', 'Could not check your plan. Please try again.');
    }
    if (room.status !== 'LOBBY') return;

    room.status = 'COUNTDOWN';
    room.lastActivityAt = Date.now();
    room.sessionId = await this.groupBattle.startSession({
      hostUserId: room.hostUserId,
      pin: room.pin,
      noteId: room.noteId,
      participantIds: [...room.players.values()].filter((p) => !p.spectator).map((p) => p.userId),
      hostPlayed: room.hostPlays,
      questionCount: room.questions.length,
      hostWasSubscribed: room.hostWasSubscribed,
    });
    this.broadcastLobby(room);
    this.runCountdown(room);
  }

  @SubscribeMessage('group:answer')
  async handleAnswer(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { questionIndex?: number; selectedOption?: number },
  ) {
    const userId = await this.userOf(client);
    const room = userId ? this.roomOf(userId) : undefined;
    if (!room || !userId || room.status !== 'QUESTION') return;
    if (Number(payload?.questionIndex) !== room.currentIndex) return;
    const player = room.players.get(userId);
    if (!player || player.answer || player.spectator) return;

    const option = Math.round(Number(payload?.selectedOption));
    const q = room.questions[room.currentIndex];
    if (!q || !Number.isFinite(option) || option < 0 || option >= q.options.length) return;

    const now = Date.now();
    if (now > room.questionEndsAt + 500) return; // late (500ms network grace)
    const durationMs = room.secondsPerQuestion * 1000;
    const remainingFrac = Math.max(0, Math.min(1, (room.questionEndsAt - now) / durationMs));
    const correct = option === q.correctIndex;

    let points = 0;
    if (correct) {
      const nextStreak = player.streak + 1;
      const streakBonus = Math.min(nextStreak - 1, 5) * 50;
      points = 500 + Math.round(500 * remainingFrac) + streakBonus;
    }
    player.answer = { option, atMs: now - room.questionStartedAt, correct, points };
    player.answeredCount += 1;
    room.lastActivityAt = now;

    client.emit('group:answer_ack', { questionIndex: room.currentIndex, selectedOption: option });
    this.server.to(this.channel(room)).emit('group:answered_count', {
      questionIndex: room.currentIndex,
      answered: this.answeredCount(room),
      total: this.connectedCount(room),
    });
    this.maybeResolveEarly(room);
  }

  @SubscribeMessage('group:reaction')
  async handleReaction(@ConnectedSocket() client: Socket, @MessageBody() payload: { emoji?: string }) {
    const userId = await this.userOf(client);
    const room = userId ? this.roomOf(userId) : undefined;
    if (!room || !userId) return;
    const allowed = ['🔥', '🤯', '👏', '⚡', '😎', '😂', '💪', '🎉'];
    const emoji = String(payload?.emoji || '');
    if (!allowed.includes(emoji)) return;
    const last = this.lastReactionAt.get(userId) || 0;
    if (Date.now() - last < 800) return;
    this.lastReactionAt.set(userId, Date.now());
    const player = room.players.get(userId);
    this.server.to(this.channel(room)).emit('group:reaction', {
      userId,
      name: player?.name || 'Player',
      emoji,
    });
  }

  // ---------------------------------------------------------------------------
  // Game loop
  // ---------------------------------------------------------------------------

  private runCountdown(room: GroupRoom) {
    let count = COUNTDOWN_SECONDS;
    const tick = () => {
      if (!this.rooms.has(room.pin)) return;
      if (count <= 0) {
        this.serveQuestion(room, 0);
        return;
      }
      this.server.to(this.channel(room)).emit('group:countdown', { count });
      count -= 1;
      room.timer = setTimeout(tick, 1000);
    };
    tick();
  }

  private serveQuestion(room: GroupRoom, index: number) {
    if (!this.rooms.has(room.pin)) return;
    const q = room.questions[index];
    if (!q) return this.finishGame(room);

    for (const p of room.players.values()) p.answer = undefined;
    room.status = 'QUESTION';
    room.currentIndex = index;
    room.questionStartedAt = Date.now();
    room.questionEndsAt = room.questionStartedAt + room.secondsPerQuestion * 1000;
    room.lastActivityAt = room.questionStartedAt;

    this.server.to(this.channel(room)).emit('group:question', this.questionPayload(room));
    if (room.timer) clearTimeout(room.timer);
    room.timer = setTimeout(() => this.revealRound(room), room.secondsPerQuestion * 1000 + 600);
  }

  private questionPayload(room: GroupRoom) {
    const q = room.questions[room.currentIndex];
    return {
      questionIndex: room.currentIndex,
      totalQuestions: room.questions.length,
      durationSeconds: room.secondsPerQuestion,
      endsAt: room.questionEndsAt,
      serverNow: Date.now(),
      question: { id: q.id, question: q.question, options: q.options, category: q.category },
      answered: this.answeredCount(room),
      total: this.connectedCount(room),
    };
  }

  private maybeResolveEarly(room: GroupRoom) {
    if (room.status !== 'QUESTION') return;
    const connected = [...room.players.values()].filter((p) => p.connected && !p.spectator);
    if (connected.length > 0 && connected.every((p) => p.answer)) {
      if (room.timer) clearTimeout(room.timer);
      room.timer = setTimeout(() => this.revealRound(room), 400);
    }
  }

  private revealRound(room: GroupRoom) {
    if (!this.rooms.has(room.pin) || room.status !== 'QUESTION') return;
    const q = room.questions[room.currentIndex];
    room.status = 'REVEAL';

    const optionCounts = q.options.map(() => 0);
    for (const p of room.players.values()) {
      if (p.spectator) continue;
      if (p.answer) {
        optionCounts[p.answer.option] = (optionCounts[p.answer.option] || 0) + 1;
        if (p.answer.correct) {
          p.score += p.answer.points;
          p.streak += 1;
          p.correctCount += 1;
          p.bestStreak = Math.max(p.bestStreak, p.streak);
        } else {
          p.streak = 0;
        }
      } else {
        p.streak = 0;
      }
    }

    const leaderboard = this.leaderboard(room).map((row) => {
      const p = room.players.get(row.userId)!;
      return {
        ...row,
        roundPoints: p.answer?.correct ? p.answer.points : 0,
        answeredOption: p.answer ? p.answer.option : -1,
        correct: Boolean(p.answer?.correct),
        answerMs: p.answer ? p.answer.atMs : null,
      };
    });

    const isLast = room.currentIndex >= room.questions.length - 1;
    this.server.to(this.channel(room)).emit('group:round_result', {
      questionIndex: room.currentIndex,
      totalQuestions: room.questions.length,
      correctIndex: q.correctIndex,
      explanation: q.explanation,
      optionCounts,
      leaderboard,
      isLast,
      nextInMs: REVEAL_MS,
    });

    if (room.timer) clearTimeout(room.timer);
    room.timer = setTimeout(() => {
      if (isLast) this.finishGame(room);
      else this.serveQuestion(room, room.currentIndex + 1);
    }, REVEAL_MS);
  }

  private async finishGame(room: GroupRoom, abandoned = false) {
    if (!this.rooms.has(room.pin) || room.status === 'FINISHED') return;
    if (room.timer) clearTimeout(room.timer);
    room.status = 'FINISHED';

    const board = this.leaderboard(room);
    if (abandoned) {
      await this.groupBattle.cancelSession(room.sessionId);
      this.closeRoom(room, 'Everyone left, so this group battle ended.');
      return;
    }

    const xpByUser = await this.groupBattle.completeSession(
      room.sessionId,
      board.map((r) => ({
        userId: r.userId,
        name: r.name,
        score: r.score,
        correctCount: r.correctCount,
        rank: r.rank,
        answeredCount: room.players.get(r.userId)?.answeredCount || 0,
      })),
    );

    this.server.to(this.channel(room)).emit('group:completed', {
      pin: room.pin,
      totalQuestions: room.questions.length,
      leaderboard: board.map((r) => ({ ...r, xpAwarded: xpByUser[r.userId] || 0 })),
      winner: board[0] || null,
    });
    // Leave the finished room around briefly so late reconnects get the final board.
    setTimeout(() => this.disposeRoom(room), 60_000).unref?.();
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private leaderboard(room: GroupRoom) {
    const sorted = [...room.players.values()].filter((p) => !p.spectator).sort(
      (a, b) => b.score - a.score || b.correctCount - a.correctCount || a.joinedAt - b.joinedAt,
    );
    let lastScore: number | null = null;
    let lastRank = 0;
    return sorted.map((p, i) => {
      const rank = lastScore === p.score ? lastRank : i + 1;
      lastScore = p.score;
      lastRank = rank;
      return {
        userId: p.userId,
        name: p.name,
        avatarUrl: p.avatarUrl,
        score: p.score,
        rank,
        streak: p.streak,
        bestStreak: p.bestStreak,
        correctCount: p.correctCount,
        connected: p.connected,
        isHost: p.userId === room.hostUserId,
      };
    });
  }

  private lobbyPayload(room: GroupRoom) {
    return {
      pin: room.pin,
      status: room.status,
      hostUserId: room.hostUserId,
      maxPlayers: room.maxPlayers,
      minPlayers: room.minPlayers,
      hostPlays: room.hostPlays,
      /** Competing players (excludes a quizmaster host). */
      playerCount: this.competitorCount(room),
      hostWasSubscribed: room.hostWasSubscribed,
      settings: {
        questionCount: room.questions.length,
        secondsPerQuestion: room.secondsPerQuestion,
        noteTitle: room.noteTitle || null,
      },
      players: [...room.players.values()]
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map((p) => ({
          userId: p.userId,
          name: p.name,
          avatarUrl: p.avatarUrl,
          isHost: p.userId === room.hostUserId,
          isSpectator: p.spectator,
          connected: p.connected,
          score: p.score,
        })),
    };
  }

  private broadcastLobby(room: GroupRoom) {
    this.server.to(this.channel(room)).emit('group:lobby', this.lobbyPayload(room));
  }

  /** Brings a reconnecting player up to date with whatever phase the room is in. */
  private sendCurrentState(room: GroupRoom, player: GroupPlayer, client: Socket) {
    if (room.status === 'QUESTION') {
      client.emit('group:question', this.questionPayload(room));
      if (player.answer) {
        client.emit('group:answer_ack', { questionIndex: room.currentIndex, selectedOption: player.answer.option });
      }
    } else if (room.status === 'FINISHED') {
      client.emit('group:completed', {
        pin: room.pin,
        totalQuestions: room.questions.length,
        leaderboard: this.leaderboard(room).map((r) => ({ ...r, xpAwarded: 0 })),
        winner: this.leaderboard(room)[0] || null,
      });
    }
  }

  private addPlayer(
    room: GroupRoom,
    client: Socket,
    userId: string,
    name: string,
    avatarUrl?: string,
    spectator = false,
  ) {
    const player: GroupPlayer = {
      userId,
      name: String(name).slice(0, 60),
      avatarUrl,
      socketId: null,
      connected: false,
      score: 0,
      streak: 0,
      bestStreak: 0,
      correctCount: 0,
      answeredCount: 0,
      joinedAt: Date.now(),
      spectator,
    };
    room.players.set(userId, player);
    this.userRoom.set(userId, room.pin);
    this.attachSocket(room, player, client);
    room.lastActivityAt = Date.now();
  }

  private attachSocket(room: GroupRoom, player: GroupPlayer, client: Socket) {
    if (player.socketId && player.socketId !== client.id) {
      this.server.in(player.socketId).socketsLeave(this.channel(room));
    }
    player.socketId = client.id;
    player.connected = true;
    player.disconnectedAt = undefined;
    void client.join(this.channel(room));
  }

  private removePlayer(room: GroupRoom, userId: string) {
    room.players.delete(userId);
    if (this.userRoom.get(userId) === room.pin) this.userRoom.delete(userId);
  }

  private leaveCurrentRoom(userId: string) {
    const room = this.roomOf(userId);
    if (!room) return;
    const player = room.players.get(userId);
    if (player?.socketId) this.server.in(player.socketId).socketsLeave(this.channel(room));

    if (room.status === 'LOBBY') {
      if (room.hostUserId === userId) this.closeRoom(room, 'The host closed this group battle.');
      else {
        this.removePlayer(room, userId);
        this.broadcastLobby(room);
      }
    } else if (room.status === 'FINISHED') {
      this.removePlayer(room, userId);
    } else if (player) {
      // Leaving mid-game: keep score on the board, stop waiting for their answers.
      player.connected = false;
      player.socketId = null;
      player.disconnectedAt = Date.now();
      if (this.userRoom.get(userId) === room.pin) this.userRoom.delete(userId);
      this.broadcastLobby(room);
      this.maybeResolveEarly(room);
      if (this.connectedCount(room) === 0) void this.finishGame(room, true);
    }
  }

  private closeRoom(room: GroupRoom, message: string) {
    this.server.to(this.channel(room)).emit('group:closed', { message });
    this.disposeRoom(room);
  }

  private disposeRoom(room: GroupRoom) {
    if (room.timer) clearTimeout(room.timer);
    this.server.in(this.channel(room)).socketsLeave(this.channel(room));
    for (const userId of room.players.keys()) {
      if (this.userRoom.get(userId) === room.pin) this.userRoom.delete(userId);
    }
    this.rooms.delete(room.pin);
  }

  private sweep() {
    const now = Date.now();
    for (const room of this.rooms.values()) {
      if (room.status === 'LOBBY' && now - room.lastActivityAt > LOBBY_IDLE_MS) {
        this.closeRoom(room, 'This lobby was closed after 30 minutes without starting.');
        continue;
      }
      if (room.status !== 'LOBBY' && room.status !== 'FINISHED') {
        for (const p of room.players.values()) {
          if (!p.connected && p.disconnectedAt && now - p.disconnectedAt > RECONNECT_GRACE_MS) {
            if (this.userRoom.get(p.userId) === room.pin) this.userRoom.delete(p.userId);
          }
        }
      }
    }
  }

  private roomOf(userId: string): GroupRoom | undefined {
    const pin = this.userRoom.get(userId);
    return pin ? this.rooms.get(pin) : undefined;
  }

  /** Connected competing players (a quizmaster host doesn't count). */
  private connectedCount(room: GroupRoom) {
    let n = 0;
    for (const p of room.players.values()) if (p.connected && !p.spectator) n++;
    return n;
  }

  private competitorCount(room: GroupRoom) {
    let n = 0;
    for (const p of room.players.values()) if (!p.spectator) n++;
    return n;
  }

  private answeredCount(room: GroupRoom) {
    let n = 0;
    for (const p of room.players.values()) if (p.connected && !p.spectator && p.answer) n++;
    return n;
  }

  private channel(room: GroupRoom) {
    return `group:${room.pin}`;
  }

  private generatePin(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 20; attempt++) {
      let code = '';
      for (let i = 0; i < 5; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
      const pin = `GRP-${code}`;
      if (!this.rooms.has(pin)) return pin;
    }
    return `GRP-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  }
}
