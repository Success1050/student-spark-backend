import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { GamesService } from '../games.service.js';
import { GameAccessService } from '../game-access.service.js';
import { BattleQuestion } from '../dto/games.dto.js';

type BattleGameType = 'QUIZ' | 'SPEED_MATH' | 'TRUE_FALSE';

interface ActiveBattleRoom {
  matchId: string;
  roomPin: string;
  hostSocketId: string;
  hostUserId: string;
  hostName: string;
  hostAvatar?: string;
  hostScore: number;
  opponentSocketId?: string;
  opponentUserId?: string;
  opponentName?: string;
  opponentAvatar?: string;
  opponentScore: number;
  isAiOpponent?: boolean;
  gameType: BattleGameType;
  durationPerQuestion: number;
  difficulty?: 'EASY' | 'MEDIUM' | 'HARD';
  focus?: string;
  questions: BattleQuestion[];
  /** Questions are still being generated (AI). Joiners can enter; the duel starts when ready. */
  preparing?: boolean;
  currentQuestionIndex: number;
  roundTimer?: NodeJS.Timeout;
  aiAnswerTimer?: NodeJS.Timeout;
  hostAnswer?: { selectedOption: number; timeRemaining: number; isCorrect: boolean };
  opponentAnswer?: { selectedOption: number; timeRemaining: number; isCorrect: boolean };
}

interface QueuedPlayer {
  socket: Socket;
  userId: string;
  userName: string;
  avatarUrl?: string;
  queuedAt: number;
  timer?: NodeJS.Timeout;
}

@WebSocketGateway({ namespace: '/games/quiz-battle', cors: { origin: '*' } })
export class QuizBattleGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  // Active rooms keyed by roomPin
  private readonly activeRooms = new Map<string, ActiveBattleRoom>();
  // Quick match queue
  private matchmakingQueue: QueuedPlayer[] = [];

  constructor(
    private readonly gamesService: GamesService,
    private readonly gameAccess: GameAccessService,
  ) { }

  /** Super-admin game lock for 1v1 battles. Emits battle:error and returns false when locked. */
  private async allowed(client: Socket, userId?: string): Promise<boolean> {
    try {
      await this.gameAccess.assertCanPlay(userId, 'BATTLE_1V1');
      return true;
    } catch (err: any) {
      const body = typeof err?.getResponse === 'function' ? err.getResponse() : null;
      client.emit('battle:error', {
        code: body?.code || 'GAME_LOCKED',
        message: body?.message || '1v1 battles are locked right now.',
      });
      return false;
    }
  }

  handleConnection(client: Socket) {
    // Client connected
  }

  handleDisconnect(client: Socket) {
    // Remove from quick match queue
    this.matchmakingQueue = this.matchmakingQueue.filter((q) => {
      if (q.socket.id === client.id) {
        if (q.timer) clearTimeout(q.timer);
        return false;
      }
      return true;
    });

    // Check if client was part of an active room
    for (const [pin, room] of this.activeRooms.entries()) {
      if (room.hostSocketId === client.id || room.opponentSocketId === client.id) {
        if (room.roundTimer) clearTimeout(room.roundTimer);
        if (room.aiAnswerTimer) clearTimeout(room.aiAnswerTimer);

        const isHost = room.hostSocketId === client.id;
        const otherSocketId = isHost ? room.opponentSocketId : room.hostSocketId;

        if (otherSocketId && otherSocketId !== 'AI_OPPONENT') {
          this.server.to(otherSocketId).emit('battle:opponent_disconnected', {
            message: 'Opponent disconnected from the arena. Match ended.',
            forfeitWinnerId: isHost ? room.opponentUserId : room.hostUserId,
          });
        }
        this.activeRooms.delete(pin);
        break;
      }
    }
  }

  private normalizeBattleOpts(payload?: {
    gameType?: string;
    focus?: string;
    difficulty?: string;
    questionCount?: number;
    secondsPerQuestion?: number;
    mathTopics?: string[];
    noteId?: string;
  }) {
    const rawType = String(payload?.gameType || 'QUIZ').toUpperCase();
    const gameType: BattleGameType =
      rawType === 'SPEED_MATH' || rawType === 'TRUE_FALSE' ? rawType : 'QUIZ';
    const rawDiff = String(payload?.difficulty || 'MEDIUM').toUpperCase();
    const difficulty: 'EASY' | 'MEDIUM' | 'HARD' =
      rawDiff === 'EASY' || rawDiff === 'HARD' ? rawDiff : 'MEDIUM';
    const qRaw = Math.round(Number(payload?.questionCount));
    const questionCount =
      Number.isFinite(qRaw) && qRaw > 0 ? Math.min(20, Math.max(5, qRaw)) : 5;
    const sRaw = Math.round(Number(payload?.secondsPerQuestion));
    const secondsPerQuestion =
      Number.isFinite(sRaw) && sRaw > 0 ? Math.min(60, Math.max(8, sRaw)) : 15;
    const focus =
      typeof payload?.focus === 'string' && payload.focus.trim()
        ? payload.focus.trim().slice(0, 80)
        : undefined;
    const mathTopics = Array.isArray(payload?.mathTopics)
      ? payload.mathTopics.map((t) => String(t).toUpperCase()).filter(Boolean)
      : undefined;
    return {
      gameType,
      difficulty,
      questionCount,
      secondsPerQuestion,
      focus,
      mathTopics,
      noteId: payload?.noteId,
    };
  }

  private async prepareBattleQuestions(
    userId: string,
    opts: ReturnType<QuizBattleGateway['normalizeBattleOpts']>,
  ): Promise<BattleQuestion[]> {
    if (opts.gameType === 'SPEED_MATH') {
      const res: any = await this.gamesService.generateSoloGame(
        userId,
        {
          mode: 'SPEED_MATH',
          difficulty: opts.difficulty,
          questionCount: Math.max(10, opts.questionCount),
          noteId: opts.noteId,
          topics: opts.mathTopics?.length
            ? opts.mathTopics
            : ['ARITHMETIC', 'PERCENTAGES', 'ALGEBRA'],
        },
        { skipAccessCheck: true },
      );
      const list = Array.isArray(res?.questions) ? res.questions : [];
      return list.slice(0, opts.questionCount).map((q: any, idx: number) => ({
        id: q.id || `sm-${idx + 1}`,
        question: q.question,
        options: Array.isArray(q.options) ? q.options : [],
        correctIndex: typeof q.correctIndex === 'number' ? q.correctIndex : 0,
        explanation: q.explanation,
        category: q.category || 'Speed Math',
      }));
    }

    if (opts.gameType === 'TRUE_FALSE') {
      const res: any = await this.gamesService.generateSoloGame(
        userId,
        {
          mode: 'TRUE_FALSE',
          difficulty: opts.difficulty,
          questionCount: Math.max(10, opts.questionCount),
          noteId: opts.noteId,
          focus: opts.focus,
        },
        { skipAccessCheck: true },
      );
      const list = Array.isArray(res?.statements) ? res.statements : [];
      return list.slice(0, opts.questionCount).map((st: any, idx: number) => ({
        id: st.id || `tf-${idx + 1}`,
        question: st.statement,
        options: ['True', 'False'],
        correctIndex: st.isTrue ? 0 : 1,
        explanation: st.explanation,
        category: st.category || 'True / False',
      }));
    }

    return this.gamesService.generateBattleQuestions(
      opts.noteId,
      undefined,
      opts.questionCount,
      userId,
      { difficulty: opts.difficulty, focus: opts.focus },
    );
  }

  /**
   * Host initializes a 1v1 duel room
   */
  @SubscribeMessage('battle:host')
  async handleHostBattle(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      userId: string;
      userName: string;
      avatarUrl?: string;
      noteId?: string;
      roomPin?: string;
      gameType?: BattleGameType;
      focus?: string;
      difficulty?: 'EASY' | 'MEDIUM' | 'HARD';
      questionCount?: number;
      secondsPerQuestion?: number;
      mathTopics?: string[];
    },
  ) {
    if (!(await this.allowed(client, payload?.userId))) return;
    const resolvedUser = await this.gamesService.resolveUserProfile(
      payload.userId,
      payload.userName,
      payload.avatarUrl,
    );
    const opts = this.normalizeBattleOpts(payload);
    let pin = payload.roomPin || 'SPK-' + Math.floor(1000 + Math.random() * 9000);
    pin = pin.trim().toUpperCase();

    // Register the room right away so a friend's PIN works instantly. Questions (AI, can take
    // 10-20 s the first time) are prepared in the background; the duel starts once both are ready.
    const room: ActiveBattleRoom = {
      matchId: 'match-' + Date.now(),
      roomPin: pin,
      hostSocketId: client.id,
      hostUserId: payload.userId,
      hostName: resolvedUser.fullName || 'Host Scholar',
      hostAvatar: resolvedUser.avatarUrl,
      hostScore: 0,
      opponentScore: 0,
      gameType: opts.gameType,
      durationPerQuestion: opts.secondsPerQuestion,
      difficulty: opts.difficulty,
      focus: opts.focus,
      questions: [],
      preparing: true,
      currentQuestionIndex: 0,
    };

    this.activeRooms.set(pin, room);
    client.join(`battle:${pin}`);

    client.emit('battle:hosted', {
      success: true,
      roomPin: pin,
      gameType: room.gameType,
      focus: room.focus,
      difficulty: room.difficulty,
      totalQuestions: opts.questionCount,
      questionDurationSeconds: room.durationPerQuestion,
      host: {
        userId: room.hostUserId,
        userName: room.hostName,
        avatarUrl: room.hostAvatar,
      },
    });

    let questions: BattleQuestion[] = [];
    try {
      questions = await this.prepareBattleQuestions(payload.userId, opts);
    } catch {
      questions = [];
    }
    // Host left (or the room was replaced) while questions were being prepared.
    if (this.activeRooms.get(pin) !== room) return;
    if (!questions.length) {
      this.server.to(`battle:${pin}`).emit('battle:error', {
        message: 'Could not prepare questions for this battle. Please host again.',
      });
      this.activeRooms.delete(pin);
      return;
    }
    room.questions = questions;
    room.preparing = false;
    if (room.opponentSocketId) this.beginDuel(pin);
  }

  /** Both players are in and questions are ready: announce the duel and start the countdown. */
  private beginDuel(pin: string) {
    const room = this.activeRooms.get(pin);
    if (!room || room.preparing || !room.opponentSocketId) return;
    this.server.to(`battle:${pin}`).emit('battle:ready', {
      roomPin: pin,
      gameType: room.gameType,
      focus: room.focus,
      difficulty: room.difficulty,
      host: {
        userId: room.hostUserId,
        userName: room.hostName,
        avatarUrl: room.hostAvatar,
        score: room.hostScore,
      },
      opponent: {
        userId: room.opponentUserId,
        userName: room.opponentName,
        avatarUrl: room.opponentAvatar,
        score: room.opponentScore,
      },
      totalQuestions: room.questions.length,
      durationPerQuestion: room.durationPerQuestion,
    });
    this.startBattleCountdown(pin);
  }

  /**
   * Challenger joins an existing room by PIN
   */
  @SubscribeMessage('battle:join')
  async handleJoinBattle(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      roomPin: string;
      userId: string;
      userName: string;
      avatarUrl?: string;
    },
  ) {
    if (!(await this.allowed(client, payload?.userId))) return;
    const pin = (payload.roomPin || '').trim().toUpperCase();
    const room = this.activeRooms.get(pin);

    if (!room) {
      client.emit('battle:error', {
        message: `No active battle arena found with PIN ${pin}. Please check PIN or host a new match.`,
      });
      return;
    }

    if (room.opponentSocketId && room.opponentSocketId !== client.id) {
      client.emit('battle:error', {
        message: 'This battle arena is already full with 2 players.',
      });
      return;
    }

    const resolvedUser = await this.gamesService.resolveUserProfile(
      payload.userId,
      payload.userName,
      payload.avatarUrl,
    );

    room.opponentSocketId = client.id;
    room.opponentUserId = payload.userId;
    room.opponentName = resolvedUser.fullName || 'Challenger';
    room.opponentAvatar = resolvedUser.avatarUrl;

    client.join(`battle:${pin}`);

    if (room.preparing) {
      // Questions still being written: both wait a few seconds, then the duel starts automatically.
      this.server.to(`battle:${pin}`).emit('battle:preparing', {
        message: 'Both players are in! Preparing your questions…',
      });
      return;
    }
    this.beginDuel(pin);
  }

  /**
   * Quick Match / Matchmaking queue
   */
  @SubscribeMessage('battle:quick_match')
  async handleQuickMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      userId: string;
      userName: string;
      avatarUrl?: string;
      noteId?: string;
      gameType?: BattleGameType;
      focus?: string;
      difficulty?: 'EASY' | 'MEDIUM' | 'HARD';
      questionCount?: number;
      secondsPerQuestion?: number;
      mathTopics?: string[];
    },
  ) {
    if (!(await this.allowed(client, payload?.userId))) return;
    const resolvedUser = await this.gamesService.resolveUserProfile(
      payload.userId,
      payload.userName,
      payload.avatarUrl,
    );
    const opts = this.normalizeBattleOpts(payload);

    // Check if there is an existing human player in queue
    const opponentInQueue = this.matchmakingQueue.find(
      (q) => q.socket.id !== client.id && q.userId !== payload.userId,
    );

    if (opponentInQueue) {
      // Remove opponent from queue
      if (opponentInQueue.timer) clearTimeout(opponentInQueue.timer);
      this.matchmakingQueue = this.matchmakingQueue.filter(
        (q) => q.socket.id !== opponentInQueue.socket.id,
      );

      const pin = 'SPK-' + Math.floor(1000 + Math.random() * 9000);
      const questions = await this.prepareBattleQuestions(payload.userId, opts);

      const room: ActiveBattleRoom = {
        matchId: 'quick-' + Date.now(),
        roomPin: pin,
        hostSocketId: opponentInQueue.socket.id,
        hostUserId: opponentInQueue.userId,
        hostName: opponentInQueue.userName,
        hostAvatar: opponentInQueue.avatarUrl,
        hostScore: 0,
        opponentSocketId: client.id,
        opponentUserId: payload.userId,
        opponentName: resolvedUser.fullName || 'Challenger',
        opponentAvatar: resolvedUser.avatarUrl,
        opponentScore: 0,
        gameType: opts.gameType,
        durationPerQuestion: opts.secondsPerQuestion,
        difficulty: opts.difficulty,
        focus: opts.focus,
        questions,
        currentQuestionIndex: 0,
      };

      this.activeRooms.set(pin, room);
      opponentInQueue.socket.join(`battle:${pin}`);
      client.join(`battle:${pin}`);

      this.server.to(`battle:${pin}`).emit('battle:ready', {
        roomPin: pin,
        isQuickMatch: true,
        gameType: room.gameType,
        focus: room.focus,
        difficulty: room.difficulty,
        host: {
          userId: room.hostUserId,
          userName: room.hostName,
          avatarUrl: room.hostAvatar,
          score: 0,
        },
        opponent: {
          userId: room.opponentUserId,
          userName: room.opponentName,
          avatarUrl: room.opponentAvatar,
          score: 0,
        },
        totalQuestions: questions.length,
        durationPerQuestion: room.durationPerQuestion,
      });

      this.startBattleCountdown(pin);
    } else {
      // Add to queue with a 4-second timeout to match with simulated AI bot
      const queueItem: QueuedPlayer = {
        socket: client,
        userId: payload.userId,
        userName: resolvedUser.fullName || 'Scholar',
        avatarUrl: resolvedUser.avatarUrl,
        queuedAt: Date.now(),
      };

      queueItem.timer = setTimeout(async () => {
        // Remove from queue
        this.matchmakingQueue = this.matchmakingQueue.filter(
          (q) => q.socket.id !== client.id,
        );

        // Spawn simulated AI Scholar opponent
        const pin = 'SPK-' + Math.floor(1000 + Math.random() * 9000);
        const questions = await this.prepareBattleQuestions(payload.userId, opts);

        const room: ActiveBattleRoom = {
          matchId: 'ai-duel-' + Date.now(),
          roomPin: pin,
          hostSocketId: client.id,
          hostUserId: payload.userId,
          hostName: resolvedUser.fullName || 'Scholar',
          hostAvatar: resolvedUser.avatarUrl,
          hostScore: 0,
          opponentSocketId: 'AI_OPPONENT',
          opponentUserId: 'ai-scholar-bot',
          opponentName: '🤖 Spark AI Scholar',
          opponentAvatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100',
          opponentScore: 0,
          isAiOpponent: true,
          gameType: opts.gameType,
          durationPerQuestion: opts.secondsPerQuestion,
          difficulty: opts.difficulty,
          focus: opts.focus,
          questions,
          currentQuestionIndex: 0,
        };

        this.activeRooms.set(pin, room);
        client.join(`battle:${pin}`);

        client.emit('battle:ready', {
          roomPin: pin,
          isQuickMatch: true,
          isAiMatch: true,
          gameType: room.gameType,
          focus: room.focus,
          difficulty: room.difficulty,
          host: {
            userId: room.hostUserId,
            userName: room.hostName,
            avatarUrl: room.hostAvatar,
            score: 0,
          },
          opponent: {
            userId: room.opponentUserId,
            userName: room.opponentName,
            avatarUrl: room.opponentAvatar,
            score: 0,
          },
          totalQuestions: questions.length,
          durationPerQuestion: room.durationPerQuestion,
        });

        this.startBattleCountdown(pin);
      }, 4000);

      this.matchmakingQueue.push(queueItem);
      client.emit('battle:searching', {
        message: 'Searching for an academic rival...',
      });
    }
  }

  /**
   * Player submits an answer for current question
   */
  @SubscribeMessage('battle:submit_answer')
  handleAnswer(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    payload: {
      roomPin: string;
      questionIndex: number;
      selectedOption: number;
      timeRemaining: number;
    },
  ) {
    const pin = (payload.roomPin || '').trim().toUpperCase();
    const room = this.activeRooms.get(pin);
    if (!room) return;

    const currentQ = room.questions[room.currentQuestionIndex];
    if (!currentQ) return;

    const isHost = client.id === room.hostSocketId;
    const isOpponent = client.id === room.opponentSocketId;
    if (!isHost && !isOpponent) return;

    const isCorrect = payload.selectedOption === currentQ.correctIndex;
    const speedBonus = isCorrect ? Math.round(Math.max(0, payload.timeRemaining) * 6) : 0;
    const roundScore = isCorrect ? 100 + speedBonus : 0;

    if (isHost && !room.hostAnswer) {
      room.hostAnswer = {
        selectedOption: payload.selectedOption,
        timeRemaining: payload.timeRemaining,
        isCorrect,
      };
      room.hostScore += roundScore;

      // Broadcast to opponent that host has locked in their answer
      if (room.opponentSocketId && room.opponentSocketId !== 'AI_OPPONENT') {
        this.server.to(room.opponentSocketId).emit('battle:opponent_answered', {
          player: 'HOST',
        });
      }
    } else if (isOpponent && !room.opponentAnswer) {
      room.opponentAnswer = {
        selectedOption: payload.selectedOption,
        timeRemaining: payload.timeRemaining,
        isCorrect,
      };
      room.opponentScore += roundScore;

      // Broadcast to host that opponent has locked in
      this.server.to(room.hostSocketId).emit('battle:opponent_answered', {
        player: 'OPPONENT',
      });
    }

    // If both have answered, resolve round immediately
    if (room.hostAnswer && room.opponentAnswer) {
      if (room.roundTimer) clearTimeout(room.roundTimer);
      if (room.aiAnswerTimer) clearTimeout(room.aiAnswerTimer);
      this.resolveRound(pin);
    }
  }

  /**
   * Emoji reaction burst
   */
  @SubscribeMessage('battle:reaction')
  handleReaction(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomPin: string; emoji: string },
  ) {
    const pin = (payload.roomPin || '').trim().toUpperCase();
    const room = this.activeRooms.get(pin);
    if (!room) return;

    const isHost = client.id === room.hostSocketId;
    this.server.to(`battle:${pin}`).emit('battle:reaction_received', {
      fromHost: isHost,
      emoji: payload.emoji,
    });
  }

  // =========================================================================
  // INTERNAL ROUND CONTROLLERS
  // =========================================================================

  private startBattleCountdown(pin: string) {
    let count = 3;
    const interval = setInterval(() => {
      this.server.to(`battle:${pin}`).emit('battle:countdown', { count });
      count--;
      if (count < 0) {
        clearInterval(interval);
        this.serveCurrentQuestion(pin);
      }
    }, 1000);
  }

  private serveCurrentQuestion(pin: string) {
    const room = this.activeRooms.get(pin);
    if (!room) return;

    const q = room.questions[room.currentQuestionIndex];
    if (!q) {
      this.finishBattle(pin);
      return;
    }

    room.hostAnswer = undefined;
    room.opponentAnswer = undefined;

    const durationSec = room.durationPerQuestion || 15;

    // Send question without revealing correctIndex
    this.server.to(`battle:${pin}`).emit('battle:question', {
      questionIndex: room.currentQuestionIndex,
      totalQuestions: room.questions.length,
      durationSeconds: durationSec,
      gameType: room.gameType,
      question: {
        id: q.id,
        question: q.question,
        options: q.options,
        category: q.category,
      },
      hostScore: room.hostScore,
      opponentScore: room.opponentScore,
    });

    // Simulate AI opponent answering if applicable
    if (room.isAiOpponent) {
      const maxDelay = Math.max(2500, Math.min(9000, (durationSec - 2) * 1000));
      const aiDelay = Math.floor(Math.random() * maxDelay) + 2000;
      room.aiAnswerTimer = setTimeout(() => {
        const isAiCorrect = Math.random() < 0.8; // 80% accuracy
        const optionCount = Math.max(2, q.options.length || 4);
        const chosenOption = isAiCorrect
          ? q.correctIndex
          : (q.correctIndex + 1) % optionCount;

        const timeRem = Math.max(1, Math.round(durationSec - aiDelay / 1000));
        const aiScore = isAiCorrect ? 100 + timeRem * 6 : 0;

        room.opponentAnswer = {
          selectedOption: chosenOption,
          timeRemaining: timeRem,
          isCorrect: isAiCorrect,
        };
        room.opponentScore += aiScore;

        this.server.to(room.hostSocketId).emit('battle:opponent_answered', {
          player: 'OPPONENT',
        });

        if (room.hostAnswer) {
          if (room.roundTimer) clearTimeout(room.roundTimer);
          this.resolveRound(pin);
        }
      }, aiDelay);
    }

    // Round expiration timer
    room.roundTimer = setTimeout(() => {
      this.resolveRound(pin);
    }, (durationSec + 1) * 1000);
  }

  private resolveRound(pin: string) {
    const room = this.activeRooms.get(pin);
    if (!room) return;

    const currentQ = room.questions[room.currentQuestionIndex];
    if (!currentQ) return;

    this.server.to(`battle:${pin}`).emit('battle:round_result', {
      questionIndex: room.currentQuestionIndex,
      correctIndex: currentQ.correctIndex,
      explanation: currentQ.explanation,
      hostAnswer: room.hostAnswer || { selectedOption: -1, isCorrect: false },
      opponentAnswer: room.opponentAnswer || { selectedOption: -1, isCorrect: false },
      hostScore: room.hostScore,
      opponentScore: room.opponentScore,
    });

    // Transition to next question or end after 3 seconds
    setTimeout(() => {
      room.currentQuestionIndex++;
      if (room.currentQuestionIndex < room.questions.length) {
        this.serveCurrentQuestion(pin);
      } else {
        this.finishBattle(pin);
      }
    }, 3200);
  }

  private async finishBattle(pin: string) {
    const room = this.activeRooms.get(pin);
    if (!room) return;

    const isTie = room.hostScore === room.opponentScore;
    const winnerId = isTie
      ? null
      : room.hostScore > room.opponentScore
        ? room.hostUserId
        : room.opponentUserId;

    // Record battle in database and calculate XP
    let summary: any = null;
    try {
      summary = await this.gamesService.completeBattleMatch(
        room.matchId,
        room.hostScore,
        room.opponentScore,
        winnerId || undefined,
      );
    } catch {
      summary = await this.gamesService
        .recordSocketBattleResult({
          roomPin: pin,
          hostUserId: room.hostUserId,
          opponentUserId: room.opponentUserId,
          isAiOpponent: room.isAiOpponent,
          hostScore: room.hostScore,
          opponentScore: room.opponentScore,
          winnerId: winnerId || null,
        })
        .catch(() => ({
          hostXpAwarded: isTie ? 40 : winnerId === room.hostUserId ? 60 : 25,
          opponentXpAwarded: isTie ? 40 : winnerId === room.opponentUserId ? 60 : 25,
        }));
    }

    this.server.to(`battle:${pin}`).emit('battle:completed', {
      winnerId,
      isTie,
      hostScore: room.hostScore,
      opponentScore: room.opponentScore,
      host: {
        userId: room.hostUserId,
        userName: room.hostName,
        avatarUrl: room.hostAvatar,
        score: room.hostScore,
        xpAwarded: summary?.hostXpAwarded || (winnerId === room.hostUserId ? 60 : 25),
      },
      opponent: {
        userId: room.opponentUserId,
        userName: room.opponentName,
        avatarUrl: room.opponentAvatar,
        score: room.opponentScore,
        xpAwarded: summary?.opponentXpAwarded || (winnerId === room.opponentUserId ? 60 : 25),
      },
      summary: isTie
        ? 'A brilliant academic stalemate! Both scholars proved their mettle.'
        : winnerId === room.hostUserId
          ? `${room.hostName} emerged victorious in this fierce scholarly duel!`
          : `${room.opponentName} claimed the victor’s laurels!`,
    });

    this.activeRooms.delete(pin);
  }
}
