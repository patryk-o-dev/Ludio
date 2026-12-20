import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateGameSessionDto } from './dto/create-game-session.dto';
import { GameSessionGateway } from './game-session/game-session.gateway';
import { RedisService } from '@/redis/redis.service';
import { InviteStatus } from '@/generated/prisma/enums';
import { SocketService } from '@/sockets/socket.service';

type UiSessionStatus = 'WAITING' | 'ACTIVE' | 'FINISHED';
type SessionPhase = 'waiting' | 'question' | 'summary' | 'completed';

type SessionAnswerOption = {
  id: string;
  value: string;
};

type QuestionAchievement = {
  achievementTitle: string;
  achievementDesc: string;
};

type SessionQuestionPayload = {
  id: string;
  url: string;
  urlPl: string;
  answers: SessionAnswerOption[];
  credits?: string;
  emoji?: string;
  achievement?: QuestionAchievement;
  correctAnswer?: SessionAnswerOption;
};

type SessionLiveState = {
  phase: SessionPhase;
  question: SessionQuestionPayload | null;
  questionId: string | null;
  qIndex: number;
  currentRuleIndex: number;
  startedAt: number | null;
  expiresAt: number | null;
  summaryEndsAt: number | null;
  timeLimitSeconds: number | null;
  totalPlayers: number;
  answeredUserIds: string[];
};

@Injectable()
export class GameSessionService implements OnModuleInit {
  private readonly runningSessionLoops = new Set<string>();
  private readonly logger = new Logger(GameSessionService.name);
  private readonly summaryTimeSeconds = 3;
  private readonly sessionLoopLockTtlSeconds = 15;
  private readonly sessionStateLockTtlSeconds = 30;
  private readonly sessionStateLockRetryDelayMs = 50;
  private readonly sessionStateLockRetryAttempts = 60;

  constructor(
    private readonly prisma: PrismaService,
    private readonly socketService: SocketService,
    @Inject(forwardRef(() => GameSessionGateway))
    private readonly gateway: GameSessionGateway,
    private readonly redisService: RedisService,
  ) {}

  async onModuleInit() {
    const activeSessions = await this.prisma.gameSession.findMany({
      where: { status: 'InProgress' },
      select: { id: true },
    });

    for (const session of activeSessions) {
      await this.scheduleStoredStateProgress(session.id);
    }
  }

  private async withSessionLoopLock(
    sessionId: string,
    routine: () => Promise<void>,
  ) {
    if (this.runningSessionLoops.has(sessionId)) {
      this.logger.warn(
        `Quiz loop for session ${sessionId} is already running. Skipping duplicate start request`,
      );
      return;
    }

    this.runningSessionLoops.add(sessionId);

    const lockKey = `game-session:${sessionId}:loop-lock`;
    const lockValue = `${process.pid}:${Date.now()}:${Math.random()}`;

    try {
      const acquired = await this.redisService.setIfAbsent(
        lockKey,
        lockValue,
        this.sessionLoopLockTtlSeconds,
      );
      if (!acquired) {
        this.logger.warn(
          `Quiz loop for session ${sessionId} is already locked. Skipping duplicate start request`,
        );
        return;
      }
    } catch (error) {
      this.runningSessionLoops.delete(sessionId);
      this.logger.error(
        `Failed to acquire quiz loop lock for session ${sessionId}`,
        error instanceof Error ? error.stack : undefined,
      );
      return;
    }

    try {
      await routine();
    } finally {
      this.runningSessionLoops.delete(sessionId);

      try {
        await this.redisService.delIfEqual(lockKey, lockValue);
      } catch {
        this.logger.warn(
          `Failed to release quiz loop lock for session ${sessionId}`,
        );
      }
    }
  }

  private getStateLockKey(sessionId: string) {
    return `game-session:${sessionId}:state-lock`;
  }

  private async withSessionStateLock<T>(
    sessionId: string,
    routine: () => Promise<T>,
  ): Promise<T> {
    const lockKey = this.getStateLockKey(sessionId);
    const lockValue = `${process.pid}:${Date.now()}:${Math.random()}`;

    for (
      let attempt = 1;
      attempt <= this.sessionStateLockRetryAttempts;
      attempt += 1
    ) {
      try {
        const acquired = await this.redisService.setIfAbsent(
          lockKey,
          lockValue,
          this.sessionStateLockTtlSeconds,
        );

        if (!acquired) {
          if (attempt < this.sessionStateLockRetryAttempts) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, this.sessionStateLockRetryDelayMs);
            });
            continue;
          }

          const message = `Timed out acquiring session state lock for session ${sessionId}`;
          this.logger.error(message);
          throw new Error(message);
        }
      } catch (error) {
        this.logger.error(
          `Failed to acquire session state lock for session ${sessionId}`,
          error instanceof Error ? error.stack : undefined,
        );
        throw error;
      }

      try {
        return await routine();
      } finally {
        try {
          const released = await this.redisService.delIfEqual(
            lockKey,
            lockValue,
          );

          if (!released) {
            this.logger.warn(
              `State lock for session ${sessionId} was not released because ownership changed`,
            );
          }
        } catch {
          this.logger.warn(
            `Failed to release session state lock for session ${sessionId}`,
          );
        }
      }
    }

    throw new Error(
      `Unexpected state lock control flow for session ${sessionId}`,
    );
  }

  private getStateKey(sessionId: string) {
    return `game-session:${sessionId}:state`;
  }

  private async getStoredState(sessionId: string) {
    return this.redisService.getJson<SessionLiveState>(
      this.getStateKey(sessionId),
    );
  }

  private async setStoredState(sessionId: string, state: SessionLiveState) {
    await this.redisService.setJson(
      this.getStateKey(sessionId),
      state,
      60 * 60,
    );
  }

  private async clearStoredState(sessionId: string) {
    await this.redisService.del(this.getStateKey(sessionId));
  }

  private async getPlayerCount(sessionId: string) {
    return this.prisma.gameSessionPlayer.count({
      where: { gameSessionId: sessionId },
    });
  }

  private async ensureTotalPlayersLocked(
    sessionId: string,
    state: SessionLiveState,
  ): Promise<SessionLiveState> {
    if (Number.isInteger(state.totalPlayers) && state.totalPlayers > 0) {
      return state;
    }

    const nextState = {
      ...state,
      totalPlayers: await this.getPlayerCount(sessionId),
    };
    await this.setStoredState(sessionId, nextState);
    return nextState;
  }

  private scheduleSessionProgress(sessionId: string, state: SessionLiveState) {
    if (state.phase === 'question' && state.expiresAt !== null) {
      const delayMs = Math.max(state.expiresAt - Date.now(), 0);
      setTimeout(() => {
        void this.reconcileStoredState(sessionId);
      }, delayMs);
      return;
    }

    if (state.phase === 'summary' && state.summaryEndsAt !== null) {
      const delayMs = Math.max(state.summaryEndsAt - Date.now(), 0);
      setTimeout(() => {
        void this.reconcileStoredState(sessionId);
      }, delayMs);
    }
  }

  private async scheduleStoredStateProgress(sessionId: string) {
    const state = await this.getStoredState(sessionId);
    if (!state) {
      return;
    }

    const normalizedState = await this.reconcileStoredState(sessionId, state);
    if (!normalizedState) {
      return;
    }

    this.scheduleSessionProgress(sessionId, normalizedState);
  }

  private async reconcileStoredStateLocked(sessionId: string) {
    const currentState = await this.getStoredState(sessionId);
    if (!currentState) {
      return { state: null, shouldStartQuizLoop: false };
    }

    const normalizedState = await this.ensureTotalPlayersLocked(
      sessionId,
      currentState,
    );

    if (
      normalizedState.phase === 'question' &&
      normalizedState.expiresAt !== null &&
      normalizedState.expiresAt <= Date.now()
    ) {
      return {
        state: await this.finishQuestionLocked(
          sessionId,
          this.summaryTimeSeconds,
          normalizedState,
        ),
        shouldStartQuizLoop: false,
      };
    }

    if (
      normalizedState.phase === 'summary' &&
      normalizedState.summaryEndsAt !== null &&
      normalizedState.summaryEndsAt <= Date.now()
    ) {
      return {
        state: normalizedState,
        shouldStartQuizLoop: true,
      };
    }

    return {
      state: normalizedState,
      shouldStartQuizLoop: false,
    };
  }

  private async reconcileStoredState(
    sessionId: string,
    state?: SessionLiveState | null,
  ) {
    const currentState = state ?? (await this.getStoredState(sessionId));
    if (!currentState) {
      return null;
    }

    const reconciliation = await this.withSessionStateLock(sessionId, () =>
      this.reconcileStoredStateLocked(sessionId),
    );

    if (reconciliation.shouldStartQuizLoop) {
      await this.startQuizLoop(sessionId);
      return this.getStoredState(sessionId);
    }

    return reconciliation.state;
  }

  private toUiStatus(
    status: 'NotStarted' | 'InProgress' | 'Completed',
  ): UiSessionStatus {
    switch (status) {
      case 'NotStarted':
        return 'WAITING';
      case 'InProgress':
        return 'ACTIVE';
      case 'Completed':
        return 'FINISHED';
    }
  }

  private shuffleArray<T>(items: T[]) {
    const next = [...items];
    for (let index = next.length - 1; index > 0; index -= 1) {
      const randomIndex = Math.floor(Math.random() * (index + 1));
      [next[index], next[randomIndex]] = [next[randomIndex], next[index]];
    }
    return next;
  }

  async findPendingInvites(userId: string) {
    const invites = await this.prisma.gameSessionPlayer.findMany({
      where: {
        userId,
        status: 'Invited',
      },
      include: {
        gameSession: true,
      },
    });

    const hostIds = invites.map((invite) => invite.gameSession.hostId);

    const hosts = await this.prisma.user.findMany({
      where: {
        id: {
          in: hostIds,
        },
      },
      select: {
        id: true,
        displayName: true,
        avatarUrl: true,
      },
    });

    return invites.map((invite) => {
      const host = hosts.find((user) => user.id === invite.gameSession.hostId);

      return {
        sessionId: invite.gameSession.id,
        hostId: host?.id,
        hostName: host?.displayName,
        hostAvatar: host?.avatarUrl,
      };
    });
  }

  async create(hostId: string, dto: CreateGameSessionDto) {
    const session = {
      id: crypto.randomUUID(),
      hostId: '123',
      config: {
        players: [
          {
            id: '123', // Być może rozbijemy na twitchId i guestId żeby inaczej je procedować
            inviteStatus: 'PENDING',
            timeMs: 0,
            points: 0,
          },
        ],
        rules: [
          {
            chipGuessId: 'game',
            chipById: 'character',
            chipFilterIds: [],
            difficulty: 1,
            questionsCount: 3,
          },
          {
            chipGuessId: 'game',
            chipById: 'character',
            chipFilterIds: [],
            difficulty: 1,
            questionsCount: 3,
          },
        ],
        options: {
          type: 'PRIVATE',
          timePerAnswer: 10,
          allowObstacles: false,
        },
      },
      status: 'NotStarted',
    };
    await this.redisService.set(
      `session:${session.id}`,
      JSON.stringify(session),
    );

    for (const player of session.config.players) {
      if (player.id === hostId) {
        continue;
      }

      this.socketService.emitSessionInvitations(session.config.players, {
        sessionId: session.id,
        hostId,
      });
    }

    const type = dto.type;

    const host = await this.prisma.user.findUnique({
      where: {
        id: hostId,
      },
      include: {
        ownedCommunity: {
          include: {
            members: true,
          },
        },
      },
    });

    let hostCommunityMembersIds = [];
    if (host.ownedCommunity) {
      hostCommunityMembersIds =
        host.ownedCommunity.members.map((m) => m.userId) || [];
    }

    if (!hostId) {
      throw new BadRequestException('Host ID is required');
    }

    let allPlayerIds: string[];

    if (type === 'COMMUNITY') {
      allPlayerIds = [...new Set([hostId, ...hostCommunityMembersIds])];
    } else if (type === 'PRIVATE') {
      allPlayerIds = [...new Set([hostId, ...dto.playerIds])];
    }

    const gameConfig = await this.prisma.gameConfig.findUnique({
      where: { id: dto.gameConfigId },
      include: { rules: true, options: true },
    });

    if (!gameConfig) {
      throw new NotFoundException('Game configuration not found or invalid');
    }

    if (type === 'COMMUNITY' && gameConfig.options?.timeLimitSeconds === null) {
      throw new BadRequestException(
        'Community quizzes cannot have unlimited answer time',
      );
    }

    const players = await this.prisma.user.findMany({
      where: { id: { in: allPlayerIds } },
    });

    if (players.length !== allPlayerIds.length) {
      throw new BadRequestException('One or more players are invalid');
    }

    if (type === 'COMMUNITY' && dto.playerIds.length > 0) {
      throw new BadRequestException(
        'Community sessions cannot specify playerIds',
      );
    }

    if (type === 'COMMUNITY' && !host.ownedCommunity) {
      throw new BadRequestException('Host does not have a community');
    }

    const communityId =
      type === 'COMMUNITY' ? host.ownedCommunity?.id : undefined;

    // const session = await this.prisma.gameSession.create({
    //   data: {
    //     hostId,
    //     gameConfig: {
    //       connect: { id: dto.gameConfigId },
    //     },
    //     players: {
    //       create: allPlayerIds.map((userId) => ({ userId })),
    //     },
    //     type: type,
    //     community: communityId
    //       ? {
    //           connect: {
    //             id: communityId,
    //           },
    //         }
    //       : undefined,
    //   },
    //   include: {
    //     gameConfig: {
    //       include: { rules: true, options: true },
    //     },
    //     players: true,
    //   },
    // });

    return session;
  }

  async findOne(id: string) {
    const session = await this.prisma.gameSession.findUnique({
      where: { id },
      include: {
        gameConfig: {
          include: { rules: true, options: true },
        },
        players: {
          include: {
            user: {
              select: { displayName: true },
            },
          },
        },
      },
    });
    if (!session) {
      throw new NotFoundException('Game session not found');
    }
    return session;
  }

  async findState(id: string) {
    const session = await this.prisma.gameSession.findUnique({
      where: { id },
      include: {
        gameConfig: {
          include: {
            rules: true,
            options: true,
          },
        },
        players: {
          include: {
            user: {
              select: { displayName: true, avatarUrl: true },
            },
          },
        },
      },
    });
    if (!session) {
      throw new NotFoundException('Game session not found');
    }

    const questionLimit = session.gameConfig.options?.questionLimit ?? 0;
    const live = await this.reconcileStoredState(id);
    const currentRuleIndex =
      live?.currentRuleIndex ??
      (session.gameConfig.rules.length > 0 && questionLimit > 0
        ? Math.floor(Math.max(session.qIndex - 1, 0) / questionLimit) %
          session.gameConfig.rules.length
        : 0);

    return {
      id: session.id,
      hostId: session.hostId,
      status: this.toUiStatus(session.status),
      currentRuleIndex,
      rulePools: session.gameConfig.rules.map((rule, ruleIndex) => {
        const questionsDrawnForRule =
          questionLimit > 0
            ? Math.max(
                0,
                Math.min(
                  session.qIndex - ruleIndex * questionLimit,
                  questionLimit,
                ),
              )
            : 0;

        return {
          id: rule.id,
          ruleId: rule.id,
          ruleIndex,
          questionCount: questionLimit,
          drawnCount: questionsDrawnForRule,
          _count: { candidates: 0 },
        };
      }),
      players: session.players,
      live:
        live ??
        ({
          phase: session.status === 'Completed' ? 'completed' : 'waiting',
          question: null,
          questionId: null,
          qIndex: session.qIndex,
          currentRuleIndex,
          startedAt: null,
          expiresAt: null,
          summaryEndsAt: null,
          timeLimitSeconds: null,
          totalPlayers: session.players.length,
          answeredUserIds: [],
        } satisfies SessionLiveState),
    };
  }

  async joinSession(sessionId: string) {
    const state = await this.findState(sessionId);
    this.gateway.server.to(sessionId).emit('session:state', state);
    return state;
  }

  async respondInvitation(sessionId: string, userId: string, accept: boolean) {
    const session = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      include: { players: true },
    });
    if (!session) {
      throw new NotFoundException('Game session not found');
    }

    const isPlayer = session.players.some((p) => p.userId === userId);
    if (!isPlayer) {
      throw new BadRequestException('User is not invited to this session');
    }

    if (session.status === 'Completed') {
      throw new BadRequestException('Game session is already completed');
    }

    await this.prisma.gameSession.update({
      where: { id: sessionId },
      data: {
        players: {
          update: {
            where: {
              gameSessionId_userId: {
                gameSessionId: sessionId,
                userId: userId,
              },
            },
            data: { status: accept ? 'Accepted' : 'Declined' },
          },
        },
      },
    });

    await this.joinSession(sessionId);

    if (!accept) {
      return this.findOne(sessionId);
    }

    return this.findOne(sessionId);
  }

  async playerSurrender(userId: string, sessionId: string) {
    const gameSession = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      include: { players: true },
    });

    if (!gameSession) {
      throw new NotFoundException('Game session not found');
    }

    const player = gameSession.players.find((p) => p.userId === userId);
    if (!player) {
      throw new BadRequestException('Player is not in this session');
    }

    if (player.status === 'Left') {
      throw new BadRequestException('Player has already surrendered');
    }

    await this.prisma.gameSessionPlayer.update({
      where: {
        gameSessionId_userId: { gameSessionId: sessionId, userId },
      },
      data: { status: 'Left' },
    });

    this.logger.log(`Player ${userId} surrendered from session ${sessionId}`);

    const shouldStartQuizLoop = await this.withSessionStateLock(
      sessionId,
      async () => {
        const reconciliation = await this.reconcileStoredStateLocked(sessionId);

        if (reconciliation.shouldStartQuizLoop) {
          return true;
        }

        const liveState = reconciliation.state;
        if (
          liveState &&
          liveState.phase === 'question' &&
          !liveState.answeredUserIds.includes(userId)
        ) {
          const updatedAnsweredUserIds = [...liveState.answeredUserIds, userId];
          const nextState = {
            ...liveState,
            answeredUserIds: updatedAnsweredUserIds,
          } satisfies SessionLiveState;

          await this.setStoredState(sessionId, nextState);

          this.gateway.server.to(sessionId).emit('session:player-answered', {
            userId,
            correct: false,
            points: 0,
          });

          if (updatedAnsweredUserIds.length >= liveState.totalPlayers) {
            await this.finishQuestionLocked(
              sessionId,
              this.summaryTimeSeconds,
              nextState,
            );
          }
        }

        return false;
      },
    );

    if (shouldStartQuizLoop) {
      await this.startQuizLoop(sessionId);
    }

    this.gateway.server.to(sessionId).emit('session:player-left', {
      userId,
    });

    return this.findOne(sessionId);
  }

  async submitAnswer(sessionId: string, userId: string, answerId: string) {
    const shouldStartQuizLoop = await this.withSessionStateLock(
      sessionId,
      async () => {
        const reconciliation = await this.reconcileStoredStateLocked(sessionId);

        if (reconciliation.shouldStartQuizLoop) {
          return true;
        }

        const liveState = reconciliation.state;
        if (
          !liveState ||
          liveState.phase !== 'question' ||
          !liveState.questionId ||
          liveState.answeredUserIds.includes(userId)
        ) {
          this.logger.warn(
            `Ignoring answer for session ${sessionId}, user ${userId}. live=${Boolean(liveState)}, phase=${liveState?.phase ?? 'none'}, questionId=${liveState?.questionId ?? 'none'}, alreadyAnswered=${liveState?.answeredUserIds.includes(userId) ?? false}`,
          );
          return false;
        }

        if (liveState.expiresAt !== null && Date.now() > liveState.expiresAt) {
          this.logger.warn(
            `Ignoring expired answer for session ${sessionId}, user ${userId}`,
          );
          return false;
        }

        const question = await this.prisma.question.findUnique({
          where: { id: liveState.questionId },
        });
        if (!question) {
          this.logger.warn(
            `Question ${liveState.questionId} not found for session ${sessionId}`,
          );
          return false;
        }

        const player = await this.prisma.gameSessionPlayer.findFirst({
          where: {
            gameSessionId: sessionId,
            userId: userId,
          },
        });

        if (!player || player.status !== 'Answering') {
          this.logger.warn(
            `Ignoring answer for inactive player ${userId} in session ${sessionId}`,
          );
          return false;
        }

        const timeMs =
          liveState.startedAt !== null ? Date.now() - liveState.startedAt : 0;

        const correct = question.answerId === answerId;
        const points = correct ? 1 : 0;

        await this.prisma.gameSessionPlayer.update({
          where: {
            gameSessionId_userId: { gameSessionId: sessionId, userId },
          },
          data: {
            score: { increment: points },
            timeMs: { increment: timeMs },
          },
        });

        const answeredUserIds = [
          ...new Set([...liveState.answeredUserIds, userId]),
        ];
        const nextState = {
          ...liveState,
          answeredUserIds,
        } satisfies SessionLiveState;

        await this.setStoredState(sessionId, nextState);

        this.gateway.server.to(sessionId).emit('session:player-answered', {
          userId,
          points,
        });

        if (answeredUserIds.length >= liveState.totalPlayers) {
          await this.finishQuestionLocked(
            sessionId,
            this.summaryTimeSeconds,
            nextState,
          );
        }

        return false;
      },
    );

    if (shouldStartQuizLoop) {
      await this.startQuizLoop(sessionId);
    }
  }

  async startGame(sessionId: string, userId: string) {
    const session = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        hostId: true,
        status: true,
        players: {
          select: {
            userId: true,
            status: true,
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Game session not found');
    }

    if (session.hostId !== userId) {
      throw new BadRequestException('Only the host can start the game');
    }

    if (session.status === 'Completed') {
      throw new BadRequestException('Game session is already completed');
    }

    if (session.status === 'InProgress') {
      return this.findState(sessionId);
    }

    const activePlayerIds = session.players
      .filter(
        (player) => player.userId === userId || player.status === 'Accepted',
      )
      .map((player) => player.userId);

    if (activePlayerIds.length === 0) {
      throw new BadRequestException(
        'No active players available to start the game',
      );
    }

    await this.prisma.$transaction([
      this.prisma.gameSessionPlayer.updateMany({
        where: {
          gameSessionId: sessionId,
          userId: { in: activePlayerIds },
        },
        data: { status: 'Answering' },
      }),
      this.prisma.gameSessionPlayer.deleteMany({
        where: {
          gameSessionId: sessionId,
          userId: { notIn: activePlayerIds },
        },
      }),
      this.prisma.gameSession.update({
        where: { id: sessionId },
        data: { status: 'InProgress' },
      }),
    ]);

    await this.joinSession(sessionId);
    await this.startQuizLoop(sessionId);

    return this.findState(sessionId);
  }

  private async startQuizLoop(sessionId: string) {
    await this.withSessionLoopLock(sessionId, async () => {
      await this.withSessionStateLock(sessionId, async () => {
        const currentLiveState = await this.getStoredState(sessionId);
        if (
          currentLiveState?.phase === 'question' ||
          currentLiveState?.phase === 'completed' ||
          (currentLiveState?.phase === 'summary' &&
            currentLiveState.summaryEndsAt !== null &&
            currentLiveState.summaryEndsAt > Date.now())
        ) {
          return;
        }

        const session = await this.prisma.gameSession.findUnique({
          where: { id: sessionId },
          include: {
            gameConfig: {
              include: {
                rules: {
                  include: {
                    chipFilters: true,
                  },
                },
                options: true,
              },
            },
            players: true,
            usedQuestions: true,
          },
        });
        if (!session) {
          throw new NotFoundException('Game session not found');
        }

        const qIndex = session.qIndex || 0;
        const questionsPerRule = session.gameConfig.options.questionLimit;
        const timeLimitSeconds = session.gameConfig.options.timeLimitSeconds;
        const totalRules = session.gameConfig.rules.length;
        const totalQuestions = questionsPerRule * totalRules;

        if (qIndex >= totalQuestions) {
          await this.endGame(sessionId);
          return;
        }

        const currentRuleIndex =
          Math.floor(qIndex / questionsPerRule) % totalRules;
        const usedIds = session.usedQuestions.map((q) => q.id);
        const currentRule = session.gameConfig.rules[currentRuleIndex];
        const filterIds = currentRule.chipFilters.map((f) => f.id);

        let questions = await this.prisma.question.findMany({
          where: {
            id: {
              notIn: usedIds,
            },
            chipGuesses: {
              some: {
                id: currentRule.chipGuessId,
              },
            },
            difficulty: session.gameConfig.options.difficulty,
            chipBy: {
              id: currentRule.chipById,
            },
            ...(filterIds.length > 0 && {
              chipFilters: {
                some: {
                  id: {
                    in: filterIds,
                  },
                },
              },
            }),
          },
          include: {
            achievement: true,
          },
        });

        if (!questions.length) {
          if (usedIds.length > 0) {
            this.logger.warn(
              `No unused questions left for session ${sessionId}. Resetting usedQuestions and retrying within the same lock`,
            );

            await this.prisma.gameSession.update({
              where: { id: sessionId },
              data: {
                usedQuestions: {
                  set: [],
                },
              },
            });

            questions = await this.prisma.question.findMany({
              where: {
                chipGuesses: {
                  some: {
                    id: currentRule.chipGuessId,
                  },
                },
                difficulty: session.gameConfig.options.difficulty,
                chipBy: {
                  id: currentRule.chipById,
                },
                ...(filterIds.length > 0 && {
                  chipFilters: {
                    some: {
                      id: {
                        in: filterIds,
                      },
                    },
                  },
                }),
              },
              include: {
                achievement: true,
              },
            });
          }

          if (!questions.length) {
            this.logger.warn(
              `No questions matched session ${sessionId} ruleIndex=${currentRuleIndex}. Session will stay active without starting a question until the rule/config is fixed`,
            );
            return;
          }
        }

        const randomQuestion =
          questions[Math.floor(Math.random() * questions.length)];

        const answerQuestions = await this.prisma.question.findMany({
          where: {
            chipGuesses: {
              some: {
                id: currentRule.chipGuessId,
              },
            },
            ...(filterIds.length > 0 && {
              chipFilters: {
                some: {
                  id: {
                    in: filterIds,
                  },
                },
              },
            }),
          },
          select: {
            answer: {
              select: {
                id: true,
                value: true,
                valuePl: true,
              },
            },
          },
        });

        const possibleAnswers = Array.from(
          new Map(
            answerQuestions.map(({ answer }) => [answer.id, answer]),
          ).values(),
        );

        const correctAnswer =
          possibleAnswers.find(
            (answer) => answer.id === randomQuestion.answerId,
          ) ??
          (await this.prisma.answer.findUnique({
            where: { id: randomQuestion.answerId },
            select: { id: true, value: true },
          }));

        if (!correctAnswer) {
          this.logger.error(
            `Missing correct answer ${randomQuestion.answerId} for question ${randomQuestion.id} in session ${sessionId}`,
          );
          throw new NotFoundException('Question answer not found');
        }

        const answerOptions = this.shuffleArray([
          correctAnswer,
          ...this.shuffleArray(
            possibleAnswers.filter((answer) => answer.id !== correctAnswer.id),
          ).slice(0, 49),
        ]);

        await this.prisma.gameSession.update({
          where: { id: sessionId },
          data: {
            qIndex: {
              increment: 1,
            },
            usedQuestions: {
              connect: {
                id: randomQuestion.id,
              },
            },
          },
        });

        const startedAt = Date.now();
        const expiresAt =
          timeLimitSeconds === null || timeLimitSeconds === undefined
            ? null
            : startedAt + timeLimitSeconds * 1000;

        const totalPlayers = session.players.filter(
          (player) => player.status === 'Answering',
        ).length;

        const answeredUserIds: string[] = [];

        const nextLiveState: SessionLiveState = {
          phase: 'question',
          question: {
            id: randomQuestion.id,
            url: randomQuestion.url,
            urlPl: randomQuestion.urlPl,
            credits: randomQuestion.credits ? randomQuestion.credits : null,
            emoji: randomQuestion.emoji ? randomQuestion.emoji : null,
            achievement: randomQuestion.achievement
              ? randomQuestion.achievement
              : undefined,
            answers: answerOptions,
          },
          questionId: randomQuestion.id,
          qIndex: qIndex + 1,
          currentRuleIndex,
          startedAt,
          expiresAt,
          summaryEndsAt: null,
          timeLimitSeconds: timeLimitSeconds ?? null,
          totalPlayers,
          answeredUserIds,
        };

        await this.setStoredState(sessionId, nextLiveState);

        this.scheduleSessionProgress(sessionId, nextLiveState);

        this.gateway.server
          .to(sessionId)
          .emit('session:question', nextLiveState);
      });
    });
  }

  private async finishQuestion(sessionId: string, summaryTimeSeconds: number) {
    await this.withSessionStateLock(sessionId, async () => {
      await this.finishQuestionLocked(sessionId, summaryTimeSeconds);
    });
  }

  private async finishQuestionLocked(
    sessionId: string,
    summaryTimeSeconds: number,
    liveState?: SessionLiveState | null,
  ) {
    const currentLiveState =
      liveState ?? (await this.getStoredState(sessionId));
    if (!currentLiveState || currentLiveState.phase !== 'question') {
      return currentLiveState;
    }

    const unansweredPlayers = await this.prisma.gameSessionPlayer.findMany({
      where: {
        gameSessionId: sessionId,
        userId: {
          notIn: currentLiveState.answeredUserIds,
        },
      },
      select: {
        userId: true,
      },
    });

    if (unansweredPlayers.length > 0) {
      await this.prisma.gameSessionPlayer.updateMany({
        where: {
          gameSessionId: sessionId,
          userId: {
            in: unansweredPlayers.map((player) => player.userId),
          },
        },
        data: {
          timeMs: {
            increment: (currentLiveState.timeLimitSeconds ?? 0) * 1000,
          },
        },
      });
    }

    const question = await this.prisma.question.findUnique({
      where: { id: currentLiveState.questionId },
    });

    const correctAnswer = await this.prisma.answer.findUnique({
      where: { id: question.answerId },
      select: { id: true, value: true },
    });

    const summaryState: SessionLiveState = {
      ...currentLiveState,
      phase: 'summary',
      expiresAt: null,
      summaryEndsAt: Date.now() + summaryTimeSeconds * 1000,
      question: currentLiveState.question
        ? {
            ...currentLiveState.question,
            correctAnswer,
          }
        : null,
    };

    await this.setStoredState(sessionId, summaryState);

    const players = await this.prisma.gameSessionPlayer.findMany({
      where: { gameSessionId: sessionId },
      include: {
        user: {
          select: {
            displayName: true,
            avatarUrl: true,
          },
        },
      },
    });

    this.gateway.server.to(sessionId).emit('session:summary', {
      ...summaryState,
      players,
    });

    this.scheduleSessionProgress(sessionId, summaryState);

    return summaryState;
  }

  private async endGame(sessionId: string) {
    const players = await this.prisma.gameSessionPlayer.findMany({
      where: { gameSessionId: sessionId },
      orderBy: [{ score: 'desc' }, { timeMs: 'asc' }],
      include: {
        user: {
          select: {
            displayName: true,
            avatarUrl: true,
          },
        },
      },
    });

    const session = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      select: {
        type: true,
        hostId: true,
        communityId: true,
      },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    await Promise.all(
      players.map((player, index) =>
        this.prisma.gameSessionPlayer.update({
          where: {
            gameSessionId_userId: {
              gameSessionId: sessionId,
              userId: player.userId,
            },
          },
          data: { rank: index + 1 },
        }),
      ),
    );

    await this.prisma.gameSession.update({
      where: { id: sessionId },
      data: { status: 'Completed' },
    });

    const rankings = players.map((p, index) => ({
      userId: p.userId,
      rank: index + 1,
      score: p.score,
      timeMs: p.timeMs,
      displayName: p.user.displayName,
      avatarUrl: p.user.avatarUrl,
    }));

    const communityRankings = rankings.filter(
      (player) => player.userId !== session.hostId,
    );

    if (session.type === 'COMMUNITY' && session.communityId) {
      for (const [index, player] of communityRankings.entries()) {
        const rank = index + 1;

        let points = 10;

        if (rank === 1) points = 100;
        else if (rank === 2) points = 70;
        else if (rank === 3) points = 40;
        else if (rank <= 10) points = 20;

        await this.prisma.communityMember.update({
          where: {
            communityId_userId: {
              communityId: session.communityId,
              userId: player.userId,
            },
          },
          data: {
            points: {
              increment: points,
            },
            gamesPlayed: {
              increment: 1,
            },
          },
        });
      }
    }

    const completedState: SessionLiveState = {
      phase: 'completed',
      question: null,
      questionId: null,
      qIndex: 0,
      currentRuleIndex: 0,
      startedAt: null,
      expiresAt: null,
      summaryEndsAt: null,
      timeLimitSeconds: null,
      totalPlayers: players.length,
      answeredUserIds: [],
    };

    await this.setStoredState(sessionId, completedState);

    const completedPayload = {
      sessionId,
      rankings,
      live: completedState,
    };

    this.gateway.server
      .to(sessionId)
      .emit('session:completed', completedPayload);

    if (session.type === 'COMMUNITY') {
      this.gateway.server
        .to(`overlay:${session.hostId}`)
        .emit('session:completed', completedPayload);
    }
  }
}
