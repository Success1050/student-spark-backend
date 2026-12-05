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
import { GROUP_LIMITS, clampToRange } from '../game-limits.js';
import { AuthSessionsService } from '../../auth/auth-sessions.service.js';
import { Server, Socket } from 'socket.io';
import { getJwtSecretKey } from '../../../common/utils/user-extractor.util.js';
import { randomBytes } from 'crypto';
import { HttpException } from '@nestjs/common';
import { BattleQuestion, ConceptScrambleRound, OrderItRound } from '../dto/games.dto.js';
import { GameAccessService, GameKey } from '../game-access.service.js';
import { GeneralGameContentService } from '../general-game-content.service.js';
import { generateSpeedMathQuestions, normalizeDifficulty, SPEED_MATH_TOPICS, shuffle } from '../solo-game-generators.js';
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
/** Word rounds reveal the extra hints to everyone at these fractions of the round. */
const HINT_SCHEDULE = [0.35, 0.6, 0.8];
const MAX_WORD_GUESSES = 6;

type GameType = 'QUIZ' | 'SPEED_MATH' | 'SCRAMBLE' | 'TRUE_FALSE' | 'ORDER_IT';
const GAME_TYPES: GameType[] = ['QUIZ', 'SPEED_MATH', 'SCRAMBLE', 'TRUE_FALSE', 'ORDER_IT'];
/** Which super-admin game lock applies to each group game type. */
const GAME_ACCESS_KEY: Record<GameType, GameKey> = {
  QUIZ: 'QUIZ',
  SPEED_MATH: 'SPEED_MATH',
  SCRAMBLE: 'CONCEPT_SCRAMBLE',
  TRUE_FALSE: 'TRUE_FALSE',
  ORDER_IT: 'ORDER_IT',
};

/** Order It round with opaque item ids (so ids never reveal the right order). */
interface OrderRoundState {
  round: OrderItRound;
  /** item ids in the CORRECT order */
  correctIds: string[];
  /** id -> text */
  textById: Record<string, string>;
  /** ids in the shuffled order shown to players */
  shuffledIds: string[];
}
type Difficulty = 'EASY' | 'MEDIUM' | 'HARD';
type Scoring = 'SPEED' | 'ACCURACY';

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
  answer?: { option: number; atMs: number; correct: boolean; points: number; positionsCorrect?: number };
  /** Word rounds: wrong guesses this round. */
  wrongGuesses: number;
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
  /** MCQ rounds (QUIZ / SPEED_MATH). For SCRAMBLE this mirrors `words` (one entry per round). */
  questions: BattleQuestion[];
  /** SCRAMBLE rounds. */
  words: ConceptScrambleRound[];
  /** ORDER_IT rounds. */
  orders: OrderRoundState[];
  gameType: GameType;
  difficulty: Difficulty;
  focus: string | null;
  mathTopics: string[];
  scoring: Scoring;
  showExplanations: boolean;
  doubleFinal: boolean;
  /** Hints revealed so far in the current word round. */
  revealedHints: string[];
  hintTimers: NodeJS.Timeout[];
  status: RoomStatus;
  currentIndex: number;
  questionStartedAt: number;
  questionEndsAt: number;
  players: Map<string, GroupPlayer>;
  banned: Set<string>;
  /** Players over their daily limit who pay Spark Credits when the game starts (userId -> credits). */
  joinCredits: Map<string, number>;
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
    private readonly gameAccess: GameAccessService,
    private readonly generalContent: GeneralGameContentService,
    private readonly sessions: AuthSessionsService,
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
      if ((await this.sessions.check(userId, payload as any).catch(() => 'OK')) !== 'OK') return null;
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
      gameType?: GameType;
      difficulty?: Difficulty;
      /** Area of concentration, e.g. "Organic chemistry" (QUIZ / SCRAMBLE). */
      focus?: string;
      /** SPEED_MATH topics. */
      mathTopics?: string[];
      /** SPEED = faster correct answers score more; ACCURACY = every correct answer scores the same. */
      scoring?: Scoring;
      showExplanations?: boolean;
      /** Final question is worth double points. */
      doubleFinal?: boolean;
    },
  ) {
    const userId = await this.userOf(client);
    if (!userId) return this.fail(client, 'AUTH', 'Please sign in again.');

    const hostPlays = payload?.hostPlays !== false;
    let access: { maxPlayers: number; minPlayers: number; isSubscribed: boolean; creditCost: number };
    try {
      access = await this.groupBattle.assertCanHost(userId, hostPlays);
    } catch (err) {
      if (err instanceof GroupBattleDeniedError) return this.fail(client, err.code, err.message);
      return this.fail(client, 'SERVER', 'Could not check your plan. Please try again.');
    }

    this.leaveCurrentRoom(userId);

    const gameType: GameType = GAME_TYPES.includes(String(payload?.gameType) as GameType)
      ? (payload.gameType as GameType)
      : 'QUIZ';
    // Super-admin game locks: group battles themselves, and the chosen game.
    try {
      await this.gameAccess.assertCanPlay(userId, 'GROUP_BATTLE');
      await this.gameAccess.assertCanPlay(userId, GAME_ACCESS_KEY[gameType]);
    } catch (err) {
      if (err instanceof HttpException) {
        const body: any = err.getResponse();
        return this.fail(client, body?.code === 'GAME_DISABLED' ? 'DISABLED' : 'SUBSCRIPTION_REQUIRED', body?.message || 'This game is locked.');
      }
      return this.fail(client, 'SERVER', 'Could not check game access. Please try again.');
    }
    const difficulty = normalizeDifficulty(payload?.difficulty) as Difficulty;
    const focus = gameType === 'SPEED_MATH' ? null : GeneralGameContentService.cleanFocus(payload?.focus);
    const mathTopics = (Array.isArray(payload?.mathTopics) ? payload.mathTopics : [])
      .map((t) => String(t).toUpperCase())
      .filter((t) => (SPEED_MATH_TOPICS as readonly string[]).includes(t));
    const isWord = gameType === 'SCRAMBLE';
    // Hosts may pick preset or custom values; everything is clamped to the shared limits
    // (max 60s per question, capped counts so one game never asks the AI for a huge batch).
    const limits = GROUP_LIMITS[gameType as keyof typeof GROUP_LIMITS] || GROUP_LIMITS.QUIZ;
    const defaultCount = { SCRAMBLE: 8, ORDER_IT: 5, TRUE_FALSE: 15, QUIZ: 10, SPEED_MATH: 10 }[gameType] ?? 10;
    const defaultSeconds = { SCRAMBLE: 45, ORDER_IT: 45, TRUE_FALSE: 8, QUIZ: 15, SPEED_MATH: 15 }[gameType] ?? 15;
    const questionCount = clampToRange(payload?.questionCount, limits.count, defaultCount);
    const secondsPerQuestion = clampToRange(payload?.secondsPerQuestion, limits.seconds, defaultSeconds);
    // Only notes the host may use (their own, or class notes from their school).
    const noteId = gameType === 'SPEED_MATH' ? undefined : await this.gamesService.resolveUsableNoteId(userId, payload?.noteId);

    client.emit('group:preparing', {
      message: isWord
        ? 'Picking words…'
        : gameType === 'SPEED_MATH'
          ? 'Building maths questions…'
          : gameType === 'ORDER_IT'
            ? 'Preparing sequences…'
            : gameType === 'TRUE_FALSE'
              ? 'Writing statements…'
              : 'Preparing questions…',
    });
    const content = this.buildContent(userId, { gameType, difficulty, focus, mathTopics, noteId, questionCount });
    const [profile, built] = await Promise.all([this.gamesService.resolveUserProfile(userId), content]);
    if (!client.connected) return;
    const { questions, words, orders } = built;
    if (questions.length === 0) {
      return this.fail(client, 'SERVER', 'Could not prepare questions right now. Please try again.');
    }

    const pin = this.generatePin();
    const now = Date.now();
    const room: GroupRoom = {
      pin,
      hostUserId: userId,
      maxPlayers: access.maxPlayers,
      minPlayers: access.minPlayers,
      hostPlays,
      hostWasSubscribed: access.isSubscribed,
      noteId,
      noteTitle: noteId && payload?.noteTitle ? String(payload.noteTitle).slice(0, 120) : undefined,
      questionCount: questions.length,
      secondsPerQuestion,
      questions,
      words,
      orders,
      gameType,
      difficulty,
      focus,
      mathTopics,
      scoring: payload?.scoring === 'ACCURACY' ? 'ACCURACY' : 'SPEED',
      showExplanations: payload?.showExplanations !== false,
      doubleFinal: Boolean(payload?.doubleFinal),
      revealedHints: [],
      hintTimers: [],
      status: 'LOBBY',
      currentIndex: -1,
      questionStartedAt: 0,
      questionEndsAt: 0,
      players: new Map(),
      banned: new Set(),
      joinCredits: new Map(),
      sessionId: null,
      createdAt: now,
      lastActivityAt: now,
    };
    this.rooms.set(pin, room);
    this.addPlayer(room, client, userId, profile.fullName || 'Host', profile.avatarUrl || undefined, !hostPlays);
    this.broadcastLobby(room);
  }

  /** Questions (or words) for the chosen game, difficulty and area of concentration. */
  private async buildContent(
    userId: string,
    o: {
      gameType: GameType;
      difficulty: Difficulty;
      focus: string | null;
      mathTopics: string[];
      noteId?: string;
      questionCount: number;
    },
  ): Promise<{ questions: BattleQuestion[]; words: ConceptScrambleRound[]; orders: OrderRoundState[] }> {
    const noteCtx = o.noteId ? await this.gamesService.noteGameContext(o.noteId) : null;
    if (o.gameType === 'TRUE_FALSE') {
      const res = await this.generalContent.trueFalseStatements({
        userId,
        difficulty: o.difficulty,
        focus: o.focus,
        noteContext: noteCtx?.context,
        noteTitle: noteCtx?.title,
        count: o.questionCount,
      });
      const questions: BattleQuestion[] = res.statements.map((st) => ({
        id: st.id,
        question: st.statement,
        options: ['True', 'False'],
        correctIndex: st.isTrue ? 0 : 1,
        explanation: st.explanation,
        category: st.category,
      }));
      return { questions, words: [], orders: [] };
    }
    if (o.gameType === 'ORDER_IT') {
      const res = await this.generalContent.orderRounds({
        userId,
        difficulty: o.difficulty,
        focus: o.focus,
        noteContext: noteCtx?.context,
        noteTitle: noteCtx?.title,
        count: o.questionCount,
      });
      const orders: OrderRoundState[] = res.rounds.map((round) => {
        const ids = round.items.map(() => randomBytes(4).toString('hex'));
        const textById: Record<string, string> = {};
        ids.forEach((id, i) => (textById[id] = round.items[i]));
        let shuffledIds = shuffle(ids);
        for (let t = 0; t < 5 && shuffledIds.join() === ids.join(); t++) shuffledIds = shuffle(ids);
        return { round, correctIds: ids, textById, shuffledIds };
      });
      const questions: BattleQuestion[] = orders.map((st) => ({
        id: st.round.id,
        question: st.round.title,
        options: [],
        correctIndex: -1,
        explanation: st.round.explanation,
        category: st.round.category,
      }));
      return { questions, words: [], orders };
    }
    if (o.gameType === 'SPEED_MATH') {
      const topics = o.mathTopics.length ? o.mathTopics : ['ARITHMETIC', 'PERCENTAGES', 'ALGEBRA'];
      const questions = generateSpeedMathQuestions(topics as any, o.difficulty, o.questionCount).map((q) => ({
        id: q.id,
        question: q.question,
        options: q.options,
        correctIndex: q.correctIndex,
        explanation: `Answer: ${q.options[q.correctIndex]}`,
        category: q.category,
      }));
      return { questions, words: [], orders: [] };
    }
    if (o.gameType === 'SCRAMBLE') {
      const res: any = await this.gamesService.generateSoloGame(userId, {
        mode: 'CONCEPT_SCRAMBLE',
        noteId: o.noteId,
        difficulty: o.difficulty,
        rounds: o.questionCount,
        focus: o.focus || undefined,
      }, { skipAccessCheck: true });
      const words: ConceptScrambleRound[] = (res?.rounds || []).slice(0, o.questionCount);
      // Mirror rounds as "questions" so counts / progress work the same for every game type.
      const questions: BattleQuestion[] = words.map((w) => ({
        id: w.id,
        question: w.clue || w.hint,
        options: [],
        correctIndex: -1,
        explanation: `${w.word}: ${w.clue || w.hint}`,
        category: w.category,
      }));
      return { questions, words, orders: [] };
    }
    const questions = await this.gamesService.generateBattleQuestions(o.noteId, undefined, o.questionCount, userId, {
      difficulty: o.difficulty,
      focus: o.focus,
    });
    return { questions, words: [], orders: [] };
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
      await this.gameAccess.assertArcadeModule(userId);
    } catch (err) {
      if (err instanceof HttpException) {
        const body: any = err.getResponse();
        return this.fail(client, 'SUBSCRIPTION_REQUIRED', body?.message || 'Games are not included in your plan.');
      }
      return this.fail(client, 'SERVER', 'Could not check game access. Please try again.');
    }

    let joinCost = 0;
    try {
      joinCost = (await this.groupBattle.assertCanJoin(userId)).creditCost;
    } catch (err) {
      if (err instanceof GroupBattleDeniedError) return this.fail(client, err.code, err.message);
      return this.fail(client, 'SERVER', 'Could not check your plan. Please try again.');
    }

    const profile = await this.gamesService.resolveUserProfile(userId);
    if (!client.connected || !this.rooms.has(pin) || room.status !== 'LOBBY') return;
    if (this.competitorCount(room) >= room.maxPlayers) return this.fail(client, 'ROOM_FULL', 'This battle just filled up.');

    this.leaveCurrentRoom(userId);
    this.addPlayer(room, client, userId, profile.fullName || 'Scholar', profile.avatarUrl || undefined);
    if (joinCost > 0) {
      room.joinCredits.set(userId, joinCost);
      client.emit('group:credit_notice', {
        credits: joinCost,
        message: `You've used today's free group battles, so this one uses ${joinCost} Spark Credit${joinCost === 1 ? '' : 's'} when the game starts.`,
      });
    } else {
      room.joinCredits.delete(userId);
    }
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
    let hostCost = 0;
    try {
      const access = await this.groupBattle.assertCanHost(userId, room.hostPlays);
      room.hostWasSubscribed = access.isSubscribed;
      hostCost = access.creditCost;
    } catch (err) {
      if (err instanceof GroupBattleDeniedError) return this.fail(client, err.code, err.message);
      return this.fail(client, 'SERVER', 'Could not check your plan. Please try again.');
    }
    if (room.status !== 'LOBBY') return;

    // Over-the-limit host / players pay Spark Credits now that the game is really starting.
    if (hostCost > 0) {
      const paid = await this.groupBattle.chargeCredits(userId, hostCost, 'group_host', `Hosted group battle ${room.pin}`);
      if (!paid) {
        return this.fail(client, 'DAILY_LIMIT', "You don't have enough Spark Credits to start this battle. Top up or subscribe, then try again.");
      }
    }
    const charged: Array<[string, number]> = [];
    for (const [playerId, cost] of [...room.joinCredits.entries()]) {
      const player = room.players.get(playerId);
      if (!player || player.spectator || playerId === room.hostUserId) continue;
      const paid = await this.groupBattle.chargeCredits(playerId, cost, 'group_join', `Group battle ${room.pin}`);
      if (paid) charged.push([playerId, cost]);
      if (!paid) {
        if (player.socketId) {
          this.server.to(player.socketId).emit('group:kicked', {
            message: "You don't have enough Spark Credits for this battle (today's free games are used up). Top up to join the next one!",
          });
          this.server.in(player.socketId).socketsLeave(this.channel(room));
        }
        this.removePlayer(room, playerId);
      }
    }
    room.joinCredits.clear();
    if (this.connectedCount(room) < room.minPlayers) {
      // Someone couldn't pay and the room is now too small: give the host's credits back.
      if (hostCost > 0) await this.groupBattle.refundCredits(userId, hostCost, 'group_host');
      for (const [playerId, cost] of charged) {
        await this.groupBattle.refundCredits(playerId, cost, 'group_join');
        room.joinCredits.set(playerId, cost); // still owed if the game starts later
      }
      this.broadcastLobby(room);
      return this.fail(client, 'NOT_ENOUGH_PLAYERS', `A player couldn't pay for this battle, so you need at least ${room.minPlayers} players to start.`);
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
    @MessageBody() payload: { questionIndex?: number; selectedOption?: number; text?: string; order?: string[] },
  ) {
    const userId = await this.userOf(client);
    const room = userId ? this.roomOf(userId) : undefined;
    if (!room || !userId || room.status !== 'QUESTION') return;
    if (Number(payload?.questionIndex) !== room.currentIndex) return;
    const player = room.players.get(userId);
    if (!player || player.answer || player.spectator) return;

    const now = Date.now();
    if (now > room.questionEndsAt + 500) return; // late (500ms network grace)

    let option = 0;
    let correct = false;
    let positionsCorrect: number | undefined;
    if (room.gameType === 'ORDER_IT') {
      const st = room.orders[room.currentIndex];
      const order = Array.isArray(payload?.order) ? payload.order.map(String) : [];
      if (!st || order.length !== st.correctIds.length || new Set(order).size !== order.length) return;
      if (!order.every((id) => st.textById[id] !== undefined)) return;
      positionsCorrect = order.filter((id, i) => id === st.correctIds[i]).length;
      correct = positionsCorrect === st.correctIds.length;
    } else if (room.gameType === 'SCRAMBLE') {
      const word = room.words[room.currentIndex]?.word;
      const guess = String(payload?.text || '').toUpperCase().replace(/[^A-Z]/g, '');
      if (!word || !guess) return;
      if (guess !== word) {
        player.wrongGuesses += 1;
        const guessesLeft = Math.max(0, MAX_WORD_GUESSES - player.wrongGuesses);
        client.emit('group:guess_result', { questionIndex: room.currentIndex, correct: false, guessesLeft });
        if (guessesLeft > 0) return;
        // Out of guesses: locked in as wrong for this round.
        option = -1;
        correct = false;
      } else {
        correct = true;
      }
    } else {
      option = Math.round(Number(payload?.selectedOption));
      const q = room.questions[room.currentIndex];
      if (!q || !Number.isFinite(option) || option < 0 || option >= q.options.length) return;
      correct = option === q.correctIndex;
    }

    let points = correct ? this.pointsFor(room, player, now) : 0;
    // Order It partial credit: some items in the right place earn a share of a (non-streak) answer.
    if (!correct && room.gameType === 'ORDER_IT' && positionsCorrect) {
      const n = room.orders[room.currentIndex].correctIds.length;
      points = Math.round(this.pointsFor(room, { ...player, streak: 0 }, now) * 0.5 * (positionsCorrect / n));
    }
    player.answer = { option, atMs: now - room.questionStartedAt, correct, points, positionsCorrect };
    player.answeredCount += 1;
    room.lastActivityAt = now;

    client.emit('group:answer_ack', { questionIndex: room.currentIndex, selectedOption: option, correct: room.gameType === 'SCRAMBLE' ? correct : undefined });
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

  /** Points for a correct answer: speed (or flat) + streak bonus, doubled on the final question if enabled. */
  private pointsFor(room: GroupRoom, player: GroupPlayer, now: number): number {
    const durationMs = room.secondsPerQuestion * 1000;
    const remainingFrac = Math.max(0, Math.min(1, (room.questionEndsAt - now) / durationMs));
    const nextStreak = player.streak + 1;
    const streakBonus = Math.min(nextStreak - 1, 5) * 50;
    let points = room.scoring === 'ACCURACY' ? 1000 + streakBonus : 500 + Math.round(500 * remainingFrac) + streakBonus;
    if (room.doubleFinal && room.currentIndex === room.questions.length - 1) points *= 2;
    return points;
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

    for (const p of room.players.values()) {
      p.answer = undefined;
      p.wrongGuesses = 0;
    }
    room.status = 'QUESTION';
    room.currentIndex = index;
    room.questionStartedAt = Date.now();
    room.questionEndsAt = room.questionStartedAt + room.secondsPerQuestion * 1000;
    room.lastActivityAt = room.questionStartedAt;
    this.clearHintTimers(room);
    room.revealedHints = [];

    this.server.to(this.channel(room)).emit('group:question', this.questionPayload(room));
    if (room.gameType === 'SCRAMBLE') {
      const hints = room.words[index]?.hints || [];
      hints.slice(0, HINT_SCHEDULE.length).forEach((hint, i) => {
        const t = setTimeout(() => {
          if (room.status !== 'QUESTION' || room.currentIndex !== index) return;
          room.revealedHints.push(hint);
          this.server.to(this.channel(room)).emit('group:hint', {
            questionIndex: index,
            hint,
            hintNumber: room.revealedHints.length,
          });
        }, Math.round(room.secondsPerQuestion * 1000 * HINT_SCHEDULE[i]));
        room.hintTimers.push(t);
      });
    }
    if (room.timer) clearTimeout(room.timer);
    room.timer = setTimeout(() => this.revealRound(room), room.secondsPerQuestion * 1000 + 600);
  }

  private clearHintTimers(room: GroupRoom) {
    for (const t of room.hintTimers) clearTimeout(t);
    room.hintTimers = [];
  }

  private questionPayload(room: GroupRoom) {
    const q = room.questions[room.currentIndex];
    const base = {
      gameType: room.gameType,
      questionIndex: room.currentIndex,
      totalQuestions: room.questions.length,
      durationSeconds: room.secondsPerQuestion,
      endsAt: room.questionEndsAt,
      serverNow: Date.now(),
      isFinal: room.currentIndex === room.questions.length - 1,
      doublePoints: room.doubleFinal && room.currentIndex === room.questions.length - 1,
      answered: this.answeredCount(room),
      total: this.connectedCount(room),
    };
    if (room.gameType === 'ORDER_IT') {
      const st = room.orders[room.currentIndex];
      return {
        ...base,
        question: { id: q.id, question: st.round.title, options: [] as string[], category: st.round.category },
        order: {
          title: st.round.title,
          category: st.round.category,
          items: st.shuffledIds.map((id) => ({ id, text: st.textById[id] })),
        },
      };
    }
    if (room.gameType === 'SCRAMBLE') {
      const w = room.words[room.currentIndex];
      return {
        ...base,
        question: { id: q.id, question: w.clue || w.hint, options: [] as string[], category: w.category },
        word: {
          clue: w.clue || w.hint,
          category: w.category,
          length: w.word.length,
          // Letters of the answer, shuffled (never in order).
          letters: this.scrambleLetters(w.word),
          hints: [...room.revealedHints],
          maxGuesses: MAX_WORD_GUESSES,
        },
      };
    }
    return {
      ...base,
      question: { id: q.id, question: q.question, options: q.options, category: q.category },
    };
  }

  private scrambleLetters(word: string): string[] {
    const letters = word.split('');
    for (let i = 0; i < 5; i++) {
      const s = shuffle(letters);
      if (s.join('') !== word) return s;
    }
    return letters.reverse();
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
    this.clearHintTimers(room);
    const isWord = room.gameType === 'SCRAMBLE';

    const optionCounts = isWord || room.gameType === 'ORDER_IT' ? [] : q.options.map(() => 0);
    for (const p of room.players.values()) {
      if (p.spectator) continue;
      if (p.answer) {
        if (optionCounts.length && p.answer.option >= 0) optionCounts[p.answer.option] = (optionCounts[p.answer.option] || 0) + 1;
        if (!p.answer.correct && p.answer.points > 0) p.score += p.answer.points; // Order It partial credit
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
        roundPoints: p.answer ? p.answer.points : 0,
        positionsCorrect: p.answer?.positionsCorrect,
        answeredOption: p.answer ? p.answer.option : -1,
        correct: Boolean(p.answer?.correct),
        answerMs: p.answer ? p.answer.atMs : null,
      };
    });

    const isLast = room.currentIndex >= room.questions.length - 1;
    this.server.to(this.channel(room)).emit('group:round_result', {
      questionIndex: room.currentIndex,
      totalQuestions: room.questions.length,
      gameType: room.gameType,
      correctIndex: q.correctIndex,
      /** SCRAMBLE: the word everyone was guessing. */
      answerText: isWord ? room.words[room.currentIndex]?.word : undefined,
      /** ORDER_IT: the items in the correct order. */
      answerOrder:
        room.gameType === 'ORDER_IT' ? room.orders[room.currentIndex]?.round.items : undefined,
      solvedCount: isWord ? leaderboard.filter((r) => r.correct).length : undefined,
      explanation: room.showExplanations ? q.explanation : undefined,
      doublePoints: room.doubleFinal && isLastQuestion(room),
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
        gameType: room.gameType,
        difficulty: room.difficulty,
        focus: room.focus,
        mathTopics: room.mathTopics,
        scoring: room.scoring,
        showExplanations: room.showExplanations,
        doubleFinal: room.doubleFinal,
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
        client.emit('group:answer_ack', {
          questionIndex: room.currentIndex,
          selectedOption: player.answer.option,
          correct: room.gameType === 'SCRAMBLE' ? player.answer.correct : undefined,
        });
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
      wrongGuesses: 0,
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
    this.clearHintTimers(room);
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

function isLastQuestion(room: { currentIndex: number; questions: unknown[] }): boolean {
  return room.currentIndex === room.questions.length - 1;
}
