import { SOLO_LIMITS, clampToRange } from './game-limits.js';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { OpenAiService } from '../ai/services/openai.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { GeneralGameContentService } from './general-game-content.service.js';
import { GameAccessService, GameKey } from './game-access.service.js';
import {
  MEMORY_CARD_LABELS,
  MemoryPair,
  SPEED_MATH_TOPICS,
  buildNoteContext,
  generateSpeedMathQuestions,
  normalizeDifficulty,
  parseAiJson,
  validateMcqItems,
  validateMemoryPairs,
  validateScrambleRounds,
} from './solo-game-generators.js';
import {
  BattleQuestion,
  ConceptScrambleRound,
  CreateBattleDto,
  GenerateSoloGameDto,
  InviteBattleFriendDto,
  MemoryMatchCard,
  ScholarLadderTier,
  SpeedMathQuestion,
  SubmitSoloScoreDto,
} from './dto/games.dto.js';

function shuffleArray<T>(array: T[]): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

const DEFAULT_MEMORY_PAIRS = [
  {
    term: 'Big-O Notation',
    definition: 'Worst-case asymptotic time/space complexity of an algorithm',
  },
  {
    term: 'Stack Data Structure',
    definition: 'LIFO (Last-In First-Out) collection using push & pop operations',
  },
  {
    term: 'Queue Data Structure',
    definition: 'FIFO (First-In First-Out) linear collection using enqueue & dequeue',
  },
  {
    term: 'Binary Search Tree',
    definition: 'Hierarchical node structure where left child is less than root',
  },
  {
    term: 'Hash Table',
    definition: 'Key-value map computing indices into an array of buckets in O(1)',
  },
  {
    term: 'Recursion',
    definition: 'Method where a function solves a problem by calling copies of itself',
  },
  {
    term: 'Polymorphism',
    definition: 'OOP principle allowing different objects to respond to identical calls',
  },
  {
    term: 'Mitochondria',
    definition: 'The biochemical powerhouse organelle generating cellular ATP energy',
  },
  {
    term: 'Thermodynamics (1st Law)',
    definition: 'Energy cannot be created or destroyed, only transferred or transformed',
  },
  {
    term: 'Ohm’s Law',
    definition: 'Electric current is proportional to voltage and inversely to resistance',
  },
];

const DEFAULT_SCRAMBLE_WORDS: ConceptScrambleRound[] = [
  {
    id: 'scramble-1',
    word: 'ALGORITHM',
    category: 'Computer Science',
    hint: 'A step-by-step procedure or mathematical recipe for solving a problem',
    difficulty: 'EASY',
    maxMistakes: 6,
  },
  {
    id: 'scramble-2',
    word: 'ENCAPSULATION',
    category: 'Object-Oriented Programming',
    hint: 'Bundling data and methods together while hiding internal details',
    difficulty: 'MEDIUM',
    maxMistakes: 6,
  },
  {
    id: 'scramble-3',
    word: 'MITOCHONDRIA',
    category: 'Biological Sciences',
    hint: 'The cellular organelle responsible for generating the majority of ATP energy',
    difficulty: 'MEDIUM',
    maxMistakes: 6,
  },
  {
    id: 'scramble-4',
    word: 'DERIVATIVE',
    category: 'Calculus & Mathematics',
    hint: 'The instantaneous rate of change of a mathematical function with respect to a variable',
    difficulty: 'HARD',
    maxMistakes: 6,
  },
  {
    id: 'scramble-5',
    word: 'EQUILIBRIUM',
    category: 'Physics & Chemistry',
    hint: 'A state in which opposing forces or chemical reaction rates are balanced',
    difficulty: 'MEDIUM',
    maxMistakes: 6,
  },
  {
    id: 'scramble-6',
    word: 'PROBABILITY',
    category: 'Statistics & Math',
    hint: 'A quantitative measure of the likelihood that a particular event will occur',
    difficulty: 'EASY',
    maxMistakes: 6,
  },
  {
    id: 'scramble-7',
    word: 'POLYMORPHISM',
    category: 'Software Engineering',
    hint: 'Ability of distinct classes to define their own specific implementation of a shared method',
    difficulty: 'HARD',
    maxMistakes: 6,
  },
  {
    id: 'scramble-8',
    word: 'RECURSION',
    category: 'Algorithms',
    hint: 'A problem-solving technique where a function calls itself until reaching a base condition',
    difficulty: 'EASY',
    maxMistakes: 6,
  },
];

export const SCHOLAR_LADDER_TIERS: ScholarLadderTier[] = [
  { level: 1, title: 'Novice Scholar', minXp: 0, maxXp: 49, badge: '📖', perk: 'Arcade Solo Mode', isUnlocked: true, isCurrent: false },
  { level: 2, title: 'Junior Apprentice', minXp: 50, maxXp: 119, badge: '🌱', perk: 'Daily Streak Multiplier', isUnlocked: false, isCurrent: false },
  { level: 3, title: 'Diligent Learner', minXp: 120, maxXp: 219, badge: '🥉', perk: '1v1 Friendly Battle', isUnlocked: false, isCurrent: false },
  { level: 4, title: 'Knowledge Seeker', minXp: 220, maxXp: 349, badge: '🔍', perk: 'Instant Hint Lifelines', isUnlocked: false, isCurrent: false },
  { level: 5, title: 'Concept Explorer', minXp: 350, maxXp: 519, badge: '🧭', perk: 'Custom Room Codes', isUnlocked: false, isCurrent: false },
  { level: 6, title: 'Academic Contender', minXp: 520, maxXp: 719, badge: '⚡', perk: '+10% XP Blitz Boost', isUnlocked: false, isCurrent: false },
  { level: 7, title: 'Logic Master', minXp: 720, maxXp: 969, badge: '🧩', perk: 'Speed Math Hard Tier', isUnlocked: false, isCurrent: false },
  { level: 8, title: 'Honor Roll Adept', minXp: 970, maxXp: 1299, badge: '🎖️', perk: 'Bronze Scholar Frame', isUnlocked: false, isCurrent: false },
  { level: 9, title: 'Senior Quizzer', minXp: 1300, maxXp: 1699, badge: '📚', perk: 'Quick Match Queue', isUnlocked: false, isCurrent: false },
  { level: 10, title: 'Campus Champion', minXp: 1700, maxXp: 2199, badge: '🏆', perk: 'Silver Scholar Shield', isUnlocked: false, isCurrent: false },
  { level: 11, title: 'Master Tactician', minXp: 2200, maxXp: 2799, badge: '🎯', perk: 'Custom Quiz Topics', isUnlocked: false, isCurrent: false },
  { level: 12, title: 'Distinguished Scholar', minXp: 2800, maxXp: 3599, badge: '🌟', perk: 'Gold Laureate Glow', isUnlocked: false, isCurrent: false },
  { level: 13, title: 'Academic Luminary', minXp: 3600, maxXp: 4599, badge: '🔮', perk: 'Referral Commission Booster', isUnlocked: false, isCurrent: false },
  { level: 14, title: 'First-Class Laureate', minXp: 4600, maxXp: 5999, badge: '💎', perk: 'Diamond First-Class Badge', isUnlocked: false, isCurrent: false },
  { level: 15, title: 'Grand Apex Scholar', minXp: 6000, maxXp: 999999, badge: '👑', perk: 'Hall of Fame Permanent Legend', isUnlocked: false, isCurrent: false },
];

export const DEFAULT_BATTLE_QUESTIONS: BattleQuestion[] = [
  {
    id: 'battle-q1',
    question: 'What is the worst-case time complexity of searching an element in a balanced Binary Search Tree (AVL / Red-Black)?',
    options: ['O(1)', 'O(log n)', 'O(n)', 'O(n log n)'],
    correctIndex: 1,
    explanation: 'Balanced BSTs maintain height proportional to log(n), guaranteeing O(log n) worst-case search time.',
    category: 'Computer Science',
  },
  {
    id: 'battle-q2',
    question: 'According to Le Chatelier’s principle, what happens to an exothermic reaction at dynamic equilibrium when temperature rises?',
    options: ['Shifts toward products', 'Shifts toward reactants', 'Rate constant drops to zero', 'Equilibrium remains unaffected'],
    correctIndex: 1,
    explanation: 'Exothermic reactions release heat; increasing temperature acts as adding a product, shifting equilibrium toward reactants.',
    category: 'Chemistry',
  },
  {
    id: 'battle-q3',
    question: 'Which cellular organelle synthesizes ATP through oxidative phosphorylation and contains its own circular mtDNA?',
    options: ['Golgi Complex', 'Mitochondria', 'Endoplasmic Reticulum', 'Lysosome'],
    correctIndex: 1,
    explanation: 'Mitochondria are the primary sites of ATP production in eukaryotic cells and possess their own semi-autonomous circular genome.',
    category: 'Biology',
  },
  {
    id: 'battle-q4',
    question: 'According to Faraday’s Law of Electromagnetic Induction, the induced electromotive force (EMF) is proportional to what rate?',
    options: ['Rate of change of electric current', 'Rate of change of magnetic flux', 'Velocity of the circuit conductor', 'Electrical resistance of the wire'],
    correctIndex: 1,
    explanation: 'Faraday’s law states EMF = -dΦ/dt, directly proportional to the time rate of change of magnetic flux.',
    category: 'Physics',
  },
  {
    id: 'battle-q5',
    question: 'What is the derivative of the natural logarithm function f(x) = ln(x) with respect to x for x > 0?',
    options: ['1/x', 'e^x', 'x ln(x) - x', '1/(x²)'],
    correctIndex: 0,
    explanation: 'The fundamental derivative of the natural log function is d/dx[ln(x)] = 1/x.',
    category: 'Mathematics',
  },
  {
    id: 'battle-q6',
    question: 'In computer networking, which transport layer protocol provides connectionless, low-latency transmission without guaranteed packet ordering?',
    options: ['TCP', 'UDP', 'HTTP/3', 'SCTP'],
    correctIndex: 1,
    explanation: 'UDP (User Datagram Protocol) is a lightweight, connectionless protocol that does not perform handshakes or packet reordering.',
    category: 'Computer Science',
  },
  {
    id: 'battle-q7',
    question: 'What type of chemical bond is formed when two atoms share one or more pairs of valence electrons equally?',
    options: ['Ionic Bond', 'Non-polar Covalent Bond', 'Hydrogen Bond', 'Metallic Bond'],
    correctIndex: 1,
    explanation: 'When electronegativities are similar, electrons are shared equally in non-polar covalent bonds.',
    category: 'Chemistry',
  },
  {
    id: 'battle-q8',
    question: 'During human DNA replication, what enzyme joins Okazaki fragments on the lagging strand by catalyzing phosphodiester bonds?',
    options: ['DNA Helicase', 'DNA Ligase', 'RNA Primase', 'Topoisomerase'],
    correctIndex: 1,
    explanation: 'DNA Ligase seals single-strand nicks between Okazaki fragments during lagging strand synthesis.',
    category: 'Biology',
  },
  {
    id: 'battle-q9',
    question: 'What is the SI unit of electric capacitance?',
    options: ['Henry', 'Farad', 'Tesla', 'Weber'],
    correctIndex: 1,
    explanation: 'Electric capacitance is measured in Farads (F), defined as 1 Coulomb per Volt.',
    category: 'Physics',
  },
  {
    id: 'battle-q10',
    question: 'If the determinant of a square matrix A is equal to zero (det(A) = 0), what does this prove about matrix A?',
    options: ['A is invertible', 'A is singular and has no inverse', 'All eigenvalues are zero', 'A is an identity matrix'],
    correctIndex: 1,
    explanation: 'A matrix with determinant 0 cannot be inverted because 1/det(A) would require division by zero.',
    category: 'Mathematics',
  },
  {
    id: 'battle-q11',
    question: 'Which sorting algorithm has a guaranteed worst-case time complexity of O(n log n) and operates as a divide-and-conquer strategy?',
    options: ['QuickSort', 'MergeSort', 'InsertionSort', 'BubbleSort'],
    correctIndex: 1,
    explanation: 'MergeSort divides arrays into halves and merges them in O(n log n) time in all cases.',
    category: 'Computer Science',
  },
  {
    id: 'battle-q12',
    question: 'What is the pH value of a neutral aqueous solution at standard temperature (25°C)?',
    options: ['0', '7', '14', '1'],
    correctIndex: 1,
    explanation: 'At 25°C, [H+] = [OH-] = 10^-7 M, resulting in -log(10^-7) = 7.',
    category: 'Chemistry',
  },
  {
    id: 'battle-q13',
    question: 'What is the light-dependent process in plants where water molecules split into oxygen, protons, and electrons?',
    options: ['Glycolysis', 'Photolysis', 'Calvin Cycle', 'Krebs Cycle'],
    correctIndex: 1,
    explanation: 'Photolysis occurs in Photosystem II inside thylakoid membranes, generating oxygen from water split by photons.',
    category: 'Biology',
  },
  {
    id: 'battle-q14',
    question: 'What physical law states that pressure applied to an enclosed fluid is transmitted undiminished in all directions?',
    options: ['Bernoulli’s Principle', 'Pascal’s Principle', 'Archimedes’ Principle', 'Hooke’s Law'],
    correctIndex: 1,
    explanation: 'Pascal’s principle governs hydraulic systems, where pressure changes are transmitted equally everywhere in an incompressible fluid.',
    category: 'Physics',
  },
  {
    id: 'battle-q15',
    question: 'What is the integral of cos(x) with respect to x?',
    options: ['-sin(x) + C', 'sin(x) + C', '-cos(x) + C', 'tan(x) + C'],
    correctIndex: 1,
    explanation: 'The indefinite integral of cosine is positive sine: ∫cos(x)dx = sin(x) + C.',
    category: 'Mathematics',
  },
  {
    id: 'battle-q16',
    question: 'Which CPU scheduling algorithm allocates fixed CPU time slices to each process in a cyclic order without priority bias?',
    options: ['Shortest Job First (SJF)', 'Round Robin (RR)', 'First-Come First-Served (FCFS)', 'Multilevel Queue'],
    correctIndex: 1,
    explanation: 'Round Robin assigns each runnable process a fixed time quantum in cyclical FIFO sequence.',
    category: 'Computer Science',
  },
  {
    id: 'battle-q17',
    question: 'Which gas law expresses the combined ideal gas relationship PV = nRT?',
    options: ['Boyle’s Law', 'Charles’s Law', 'Ideal Gas Law', 'Dalton’s Law'],
    correctIndex: 2,
    explanation: 'The Ideal Gas Law combines Boyle’s, Charles’s, and Avogadro’s laws into PV = nRT.',
    category: 'Chemistry',
  },
  {
    id: 'battle-q18',
    question: 'What law of mechanics establishes that every action has an equal and opposite reaction?',
    options: ['Newton’s First Law', 'Newton’s Second Law', 'Newton’s Third Law', 'Kepler’s Third Law'],
    correctIndex: 2,
    explanation: 'Newton’s Third Law states that when one body exerts a force on a second, the second exerts an equal force in the opposite direction.',
    category: 'Physics',
  },
];

export function calculateRank(xp: number): {
  rankLevel: number;
  rankName: string;
  nextRankXp: number;
  badge: string;
  perk: string;
  progressPercent: number;
} {
  const safeXp = Math.max(0, xp || 0);
  for (let i = SCHOLAR_LADDER_TIERS.length - 1; i >= 0; i--) {
    const tier = SCHOLAR_LADDER_TIERS[i];
    if (safeXp >= tier.minXp) {
      const nextTier = SCHOLAR_LADDER_TIERS[i + 1];
      const nextRankXp = nextTier ? nextTier.minXp : tier.minXp + 2000;
      const tierRange = nextRankXp - tier.minXp;
      const progressInTier = safeXp - tier.minXp;
      const progressPercent = Math.min(
        100,
        Math.max(0, Math.round((progressInTier / (tierRange || 1)) * 100)),
      );

      return {
        rankLevel: tier.level,
        rankName: tier.title,
        nextRankXp,
        badge: tier.badge,
        perk: tier.perk,
        progressPercent,
      };
    }
  }

  const first = SCHOLAR_LADDER_TIERS[0];
  return {
    rankLevel: first.level,
    rankName: first.title,
    nextRankXp: 50,
    badge: first.badge,
    perk: first.perk,
    progressPercent: 0,
  };
}

@Injectable()
export class GamesService {
  private readonly logger = new Logger(GamesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openaiService: OpenAiService,
    private readonly generalContent: GeneralGameContentService,
    private readonly gameAccess: GameAccessService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  /**
   * Resolves a user's real database full name & avatar for 1v1 battle rooms
   */
  async resolveUserProfile(userId?: string, fallbackName?: string, fallbackAvatar?: string) {
    const hasRealName =
      !!fallbackName &&
      fallbackName !== 'Scholar' &&
      fallbackName !== 'Host Scholar' &&
      fallbackName !== 'Challenger';
    // Client already supplied both a real name and a photo: nothing to look up.
    if (hasRealName && fallbackAvatar) {
      return { fullName: fallbackName as string, avatarUrl: fallbackAvatar };
    }
    if (!userId || userId === 'guest-player') {
      return { fullName: fallbackName || 'Scholar', avatarUrl: fallbackAvatar };
    }
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { fullName: true, avatarUrl: true, email: true },
      });
      if (user) {
        return {
          fullName: hasRealName
            ? (fallbackName as string)
            : user.fullName || user.email.split('@')[0],
          avatarUrl: user.avatarUrl || fallbackAvatar,
        };
      }
    } catch {}
    return { fullName: fallbackName || 'Scholar', avatarUrl: fallbackAvatar };
  }

  /**
   * Returns Arcade Overview, Mode metadata, and student XP rank
   */
  async getArcadeOverview(userId?: string) {
    let userStats = {
      xpPoints: 0,
      streak: 0,
      longestStreak: 0,
      totalGamesPlayed: 0,
      rank: calculateRank(0),
    };

    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          xpPoints: true,
          streak: true,
          longestStreak: true,
        },
      });

      if (user) {
        const gamesCount = await this.prisma.gameMatch.count({
          where: { hostUserId: userId, status: 'COMPLETED' },
        });

        userStats = {
          xpPoints: user.xpPoints,
          streak: user.streak,
          longestStreak: user.longestStreak,
          totalGamesPlayed: gamesCount,
          rank: calculateRank(user.xpPoints),
        };
      }
    }

    const modes = [
      {
        id: 'MEMORY_MATCH',
        title: 'Flashcard Memory Match',
        tagline: 'Flip & Match Academic Concepts',
        description:
          'Match definitions with course terms against the clock to sharpen conceptual memory.',
        icon: 'grid',
        color: '#6366f1',
        xpReward: '25 - 50 XP',
        durationLabel: '90s Sprint',
        type: 'SOLO_BRAIN',
        active: true,
      },
      {
        id: 'CONCEPT_SCRAMBLE',
        title: 'Concept Scramble',
        tagline: 'Academic Hangman & Word Decryption',
        description:
          'Decrypt core academic terminology letter-by-letter with contextual hints before sparks run out.',
        icon: 'key',
        color: '#f59e0b',
        xpReward: '30 - 75 XP',
        durationLabel: '5 Rounds',
        type: 'SOLO_BRAIN',
        active: true,
      },
      {
        id: 'SPEED_MATH',
        title: 'Speed Math & Formulas',
        tagline: '60-Second Rapid-Fire Blitz',
        description:
          'Solve arithmetic, powers, derivatives, and formulas under rapid timer pressure.',
        icon: 'flash',
        color: '#10b981',
        xpReward: '30 - 100 XP',
        durationLabel: '60s Sprint',
        type: 'SOLO_BRAIN',
        active: true,
      },
      {
        id: 'QUIZ_BATTLE_1V1',
        title: '1v1 Live Quiz Battle',
        tagline: 'Real-Time Cross-School Showdown',
        description:
          'Challenge a classmate or match with nationwide students in live synchronous exam duels.',
        icon: 'trophy',
        color: '#ec4899',
        xpReward: '75 - 150 XP',
        durationLabel: 'Live PvP',
        type: 'LIVE_PVP',
        active: true,
      },
      {
        id: 'SCHOLAR_LADDER',
        title: 'First-Class Scholar Ladder',
        tagline: '15-Level Progressive Exam Gauntlet',
        description:
          'Climb the 15-tier academic pyramid with increasing difficulty to earn First-Class badge.',
        icon: 'ribbon',
        color: '#8b5cf6',
        xpReward: '150 - 500 XP',
        durationLabel: '15 Tiers',
        type: 'PROGRESSIVE_LADDER',
        active: true,
      },
    ];

    return {
      success: true,
      userStats,
      modes,
    };
  }

  /**
   * Generates questions and decks for solo brain games, honouring the player's settings.
   */
  /**
   * A note can become game content only for its owner, or for classmates in the same school
   * (class notes). Returns the note id when allowed, otherwise undefined.
   */
  async resolveUsableNoteId(userId: string | undefined, noteId?: string | null): Promise<string | undefined> {
    if (!noteId || !userId) return undefined;
    const note = await this.prisma.note.findUnique({
      where: { id: noteId },
      select: { id: true, userId: true, schoolId: true },
    });
    if (!note) return undefined;
    if (note.userId === userId) return note.id;
    if (!note.schoolId) return undefined;
    const player = await this.prisma.user.findUnique({ where: { id: userId }, select: { schoolId: true } });
    return player?.schoolId && player.schoolId === note.schoolId ? note.id : undefined;
  }

  /** Title + cleaned text of a note for AI game prompts (caller must have checked access). */
  async noteGameContext(noteId: string): Promise<{ title: string; context: string } | null> {
    const note = await this.prisma.note.findUnique({
      where: { id: noteId },
      select: { id: true, title: true, listsOfTopic: true, summary: true },
    });
    return note ? { title: note.title, context: buildNoteContext(note as any) } : null;
  }

  async generateSoloGame(userId: string, dto: GenerateSoloGameDto, opts: { skipAccessCheck?: boolean } = {}) {
    // Super-admin game locks (subscribers-only / disabled). Group battles check access themselves.
    if (!opts.skipAccessCheck) {
      const accessKey: GameKey | undefined = (
        { QUIZ: 'QUIZ', SPEED_MATH: 'SPEED_MATH', MEMORY_MATCH: 'MEMORY_MATCH', CONCEPT_SCRAMBLE: 'CONCEPT_SCRAMBLE', ORDER_IT: 'ORDER_IT', TRUE_FALSE: 'TRUE_FALSE' } as Record<string, GameKey>
      )[dto.mode];
      if (accessKey) await this.gameAccess.assertCanPlay(userId, accessKey);
    }
    const difficulty = normalizeDifficulty(dto.difficulty);
    const note = dto.noteId
      ? await this.prisma.note.findUnique({
          where: { id: dto.noteId },
          select: { id: true, title: true, listsOfTopic: true, summary: true, userId: true, schoolId: true, classId: true, updatedAt: true },
        })
      : null;
    // Only your own notes, or class notes shared within your school, can become games.
    let usableNote = note && note.userId === userId ? note : null;
    if (note && !usableNote && note.schoolId && userId) {
      const player = await this.prisma.user.findUnique({ where: { id: userId }, select: { schoolId: true } });
      if (player?.schoolId && player.schoolId === note.schoolId) usableNote = note;
    }
    const noteTitle = usableNote?.title;
    const noteContext = usableNote ? buildNoteContext(usableNote) : '';
    // Saved game questions are reused per note; editing the note starts a fresh bank.
    const noteKey = usableNote ? `${usableNote.id}:${usableNote.updatedAt?.getTime?.() ?? ''}` : undefined;

    if (dto.mode === 'MEMORY_MATCH') {
      const pairCount = clampToRange(dto.pairCount, SOLO_LIMITS.MEMORY.count, 6);
      const timeLimitSeconds = clampToRange(dto.timeLimitSeconds, SOLO_LIMITS.MEMORY.seconds, pairCount * 15);
      let pairs: MemoryPair[] = [];

      if (usableNote) {
        try {
          pairs = await this.generalContent.noteBank<MemoryPair>('MEMORY', noteKey!, difficulty, async (avoid) => {
          const raw = await this.openaiService.chatCompletion({
            taskType: 'QUIZ',
            temperature: 0.5,
            maxTokens: 900,
            systemPrompt:
              'You design fair, accurate study games for students. You only use facts stated in the provided note and always reply with JSON only.',
            userPrompt: `Create ${pairCount + 2} "match the pair" cards from the note below (difficulty: ${difficulty}).

Each pair has a PROMPT card and a MATCH card that a student must connect.
RULES
- Use only facts actually stated in the note. Never invent facts.
- Each MATCH must answer ONLY its own PROMPT and clearly not fit any other prompt in the set.
- PROMPT: a key term, concept, name, formula, or a short question (max 7 words).
- MATCH: its definition, meaning, value or answer (max 14 words). Do not repeat the prompt's words.
- NEVER pair a generic category label with one example (bad: "Education Degree" -> "BSc in Software Engineering"; bad: "Skills" -> "Figma").
- If the note is not academic (e.g. a CV, letter or report), use clear QUESTION -> ANSWER pairs instead (good: "Which degree did George earn?" -> "BSc Software Engineering").
- EASY: core ideas. MEDIUM: important details. HARD: finer details, numbers and distinctions.
- "kind" is "TERM" (term -> meaning), "QUESTION" (question -> answer) or "FORMULA" (formula -> what it calculates).

Reply ONLY with JSON: {"pairs":[{"prompt":"...","match":"...","kind":"TERM"}]}${this.generalContent.avoidText(avoid)}

NOTE:
${noteContext}`,
          });
          const parsed = parseAiJson(raw);
          return validateMemoryPairs(Array.isArray(parsed) ? parsed : parsed?.pairs);
          }, Math.max(4, pairCount), { userId, keyOf: (p) => p.prompt });
        } catch (err) {
          this.logger.warn(`Memory match AI generation failed: ${(err as Error).message}`);
        }

        // Fallback: the note's own topics (topic -> first sentence of its explanation).
        if (pairs.length < 4 && Array.isArray(usableNote.listsOfTopic)) {
          pairs = validateMemoryPairs(
            (usableNote.listsOfTopic as any[]).map((t) => ({
              prompt: t?.topic,
              match: String(t?.explanation || '').replace(/[*_`#]/g, '').split(/(?<=[.!?])\s/)[0],
              kind: 'TERM',
            })),
          );
        }
      }

      // "Play General" (or the note gave too little): AI pairs matched to the student's courses.
      let generalLabel: string | undefined;
      if (pairs.length < 4) {
        const general = await this.generalContent.memoryPairs(userId, difficulty, dto.focus);
        if (general.pairs.length >= 4) {
          pairs = general.pairs;
          generalLabel = general.label;
        }
      }
      // Last resort only if the AI is unavailable.
      if (pairs.length < 4) {
        pairs = DEFAULT_MEMORY_PAIRS.map((p) => ({ prompt: p.term, match: p.definition, kind: 'TERM' as const }));
      }

      const chosenPairs = shuffleArray(pairs).slice(0, pairCount);
      this.generalContent.rememberServed(userId, 'MEMORY', chosenPairs.map((p) => p.prompt));
      const cards: MemoryMatchCard[] = [];
      chosenPairs.forEach((pair, idx) => {
        const pairId = `pair-${idx + 1}`;
        const labels = MEMORY_CARD_LABELS[pair.kind];
        cards.push({ id: `card-${idx + 1}-term`, pairId, type: 'TERM', content: pair.prompt, label: labels.prompt });
        cards.push({ id: `card-${idx + 1}-def`, pairId, type: 'DEFINITION', content: pair.match, label: labels.match });
      });

      return {
        success: true,
        mode: 'MEMORY_MATCH',
        noteTitle: noteTitle || generalLabel,
        difficulty,
        totalPairs: chosenPairs.length,
        timeLimitSeconds,
        cards: shuffleArray(cards),
      };
    }

    if (dto.mode === 'CONCEPT_SCRAMBLE') {
      const roundCount = clampToRange(dto.rounds, SOLO_LIMITS.SCRAMBLE.count, 5);
      // Max 60s per word.
      const roundTimeSeconds = clampToRange(dto.timeLimitSeconds, SOLO_LIMITS.SCRAMBLE.seconds, difficulty === 'HARD' ? 45 : 60);
      const [minLen, maxLen] = difficulty === 'EASY' ? [4, 7] : difficulty === 'HARD' ? [7, 12] : [5, 10];
      let rounds: ConceptScrambleRound[] = [];

      if (usableNote) {
        try {
          rounds = await this.generalContent.noteBank<ConceptScrambleRound>('SCRAMBLE', noteKey!, difficulty, async (avoid) => {
          const raw = await this.openaiService.chatCompletion({
            taskType: 'QUIZ',
            temperature: 0.6,
            maxTokens: 1200,
            systemPrompt:
              'You design fair, accurate word-guessing study games. You only use terms from the provided note and always reply with JSON only.',
            userPrompt: `Create ${roundCount + 2} "guess the concept" rounds from the note below (difficulty: ${difficulty}).

Each ANSWER is ONE important real word actually used in the note: ${minLen}-${maxLen} letters, A-Z only. No abbreviations and no joined-up phrases (bad: LINKEDLIST).
For each round give:
- "clue": a clear question that describes the concept WITHOUT using the word (max 18 words). It must be answerable from the note.
- "hints": exactly 3 extra hints, from vague to very helpful, each about the concept's meaning, use or context (e.g. "Where is it used?", an example, a related idea). NEVER reveal letters, the letter count, or the word itself.
If the note is not academic (e.g. a CV), use key words from it (skills, tools, roles, places).

Reply ONLY with JSON: {"rounds":[{"word":"PROTOTYPE","clue":"...","hints":["...","...","..."]}]}${this.generalContent.avoidText(avoid)}

NOTE:
${noteContext}`,
          });
          const parsed = parseAiJson(raw);
          const items: any[] = Array.isArray(parsed) ? parsed : parsed?.rounds || [];
          return validateScrambleRounds(items, usableNote.title.slice(0, 30)).map((r) => ({
            ...r,
            category: usableNote.title.slice(0, 30),
          }));
          }, Math.max(3, roundCount), { userId, keyOf: (r) => r.word });
        } catch (err) {
          this.logger.warn(`Concept scramble AI generation failed: ${(err as Error).message}`);
        }

        if (rounds.length < 3 && Array.isArray(usableNote.listsOfTopic)) {
          rounds = (usableNote.listsOfTopic as any[])
            .map((t, i) => {
              const word = String(t?.topic || '').toUpperCase().replace(/[^A-Z]/g, '');
              const sentences = String(t?.explanation || '')
                .replace(/[*_`#]/g, '')
                .split(/(?<=[.!?])\s/)
                .filter((s) => s && !s.toUpperCase().replace(/[^A-Z]/g, '').includes(word));
              if (word.length < 4 || word.length > 14 || sentences.length === 0) return null;
              return {
                id: `scramble-note-${i + 1}`,
                word,
                category: usableNote.title.slice(0, 30),
                hint: sentences[0].slice(0, 160),
                clue: sentences[0].slice(0, 160),
                hints: sentences.slice(1, 4).map((s) => s.slice(0, 140)),
                difficulty: word.length > 9 ? 'HARD' : 'MEDIUM',
                maxMistakes: 6,
              } as ConceptScrambleRound;
            })
            .filter((r): r is ConceptScrambleRound => Boolean(r));
        }
      }

      let generalScrambleLabel: string | undefined;
      if (rounds.length < 3) {
        const general = await this.generalContent.scrambleRounds(userId, difficulty, dto.focus);
        if (general.rounds.length >= 3) {
          rounds = general.rounds;
          generalScrambleLabel = general.label;
        }
      }
      // Last resort only if the AI is unavailable.
      if (rounds.length < 3) {
        rounds = DEFAULT_SCRAMBLE_WORDS.map((r) => ({
          ...r,
          clue: r.hint,
          hints: [`Subject area: ${r.category}.`, `Difficulty: ${r.difficulty.toLowerCase()}.`],
        }));
      }

      // Every round gets up to 3 question-style hints (pad with the subject if the AI gave fewer).
      const selectedRounds = shuffleArray(rounds)
        .slice(0, roundCount)
        .map((r) => ({
          ...r,
          hints: (r.hints && r.hints.length > 0 ? r.hints : [`It is a key idea in ${r.category}.`]).slice(0, 3),
        }));
      this.generalContent.rememberServed(userId, 'SCRAMBLE', selectedRounds.map((r) => r.word));

      return {
        success: true,
        mode: 'CONCEPT_SCRAMBLE',
        noteTitle: noteTitle || generalScrambleLabel,
        difficulty,
        totalRounds: selectedRounds.length,
        roundTimeSeconds,
        rounds: selectedRounds,
      };
    }

    if (dto.mode === 'ORDER_IT') {
      const rounds = clampToRange(dto.rounds, SOLO_LIMITS.ORDER_IT.count, 5);
      // Max 60s per puzzle.
      const secondsPerRound = clampToRange(dto.timeLimitSeconds, SOLO_LIMITS.ORDER_IT.seconds, difficulty === 'HARD' ? 45 : 60);
      const res = await this.generalContent.orderRounds({
        userId,
        difficulty,
        focus: dto.focus,
        noteContext: usableNote ? noteContext : undefined,
        noteTitle,
        noteKey,
        count: rounds,
      });
      return {
        success: true,
        mode: 'ORDER_IT',
        noteTitle: noteTitle || res.label,
        difficulty,
        totalRounds: res.rounds.length,
        secondsPerRound,
        // Items arrive in the CORRECT order; the app shuffles them for play.
        rounds: res.rounds,
      };
    }

    if (dto.mode === 'TRUE_FALSE') {
      const questionCount = clampToRange(dto.questionCount, SOLO_LIMITS.TRUE_FALSE.count, 20);
      const timeLimitSeconds = clampToRange(dto.timeLimitSeconds, SOLO_LIMITS.TRUE_FALSE.seconds, 60);
      const res = await this.generalContent.trueFalseStatements({
        userId,
        difficulty,
        focus: dto.focus,
        noteContext: usableNote ? noteContext : undefined,
        noteTitle,
        noteKey,
        count: questionCount,
      });
      return {
        success: true,
        mode: 'TRUE_FALSE',
        noteTitle: noteTitle || res.label,
        difficulty,
        totalQuestions: res.statements.length,
        timeLimitSeconds,
        statements: res.statements,
      };
    }

    if (dto.mode === 'QUIZ') {
      const questionCount = clampToRange(dto.questionCount, SOLO_LIMITS.QUIZ.count, 10);
      const secondsPerQuestion = clampToRange(dto.timeLimitSeconds, SOLO_LIMITS.QUIZ.seconds, 20);
      const questions = await this.generateBattleQuestions(usableNote?.id, undefined, questionCount, userId, {
        difficulty,
        focus: dto.focus,
      });
      const focusLabel = GeneralGameContentService.cleanFocus(dto.focus);
      return {
        success: true,
        mode: 'QUIZ',
        noteTitle: noteTitle || focusLabel || (await this.generalContent.getStudyProfile(userId)).label,
        difficulty,
        totalQuestions: questions.length,
        secondsPerQuestion,
        questions,
      };
    }

    if (dto.mode === 'SPEED_MATH') {
      const questionCount = clampToRange(dto.questionCount, SOLO_LIMITS.SPEED_MATH.count, 20);
      const timeLimitSeconds = clampToRange(dto.timeLimitSeconds, SOLO_LIMITS.SPEED_MATH.seconds, 60);
      const requested = Array.isArray(dto.topics) ? dto.topics.map((t) => String(t).toUpperCase()) : [];
      const proceduralTopics = SPEED_MATH_TOPICS.filter((t) => requested.includes(t));
      const wantsNote = requested.includes('NOTE') && Boolean(usableNote);

      let noteQuestions: SpeedMathQuestion[] = [];
      if (wantsNote && usableNote) {
        const target = proceduralTopics.length > 0 ? Math.ceil(questionCount / 2) : questionCount;
        try {
          const bank = await this.generalContent.noteBank<SpeedMathQuestion>('SPEED_MATH', noteKey!, difficulty, async (avoid) => {
          const raw = await this.openaiService.chatCompletion({
            taskType: 'QUIZ',
            temperature: 0.5,
            maxTokens: 1500,
            systemPrompt:
              'You write quick, accurate calculation and formula questions for students. Double-check every answer. Reply with JSON only.',
            userPrompt: `Write up to ${target} quick multiple-choice questions (difficulty: ${difficulty}) based on the formulas, numbers, rules and calculations in the note below. Each must be solvable mentally in under 15 seconds.
If the note has no formulas or numbers, write quick recall questions about its key facts instead.
Each question: max 90 characters; exactly 4 short options (max 25 chars each); one correct answer.

Reply ONLY with JSON: {"questions":[{"question":"...","options":["...","...","...","..."],"correctIndex":0,"category":"Short topic"}]}${this.generalContent.avoidText(avoid)}

NOTE:
${noteContext}`,
          });
          const parsed = parseAiJson(raw);
          return validateMcqItems(
            Array.isArray(parsed) ? parsed : parsed?.questions,
            usableNote.title.slice(0, 24),
          );
          }, Math.min(target, 4), { userId, keyOf: (q) => q.question });
          noteQuestions = shuffleArray(bank).slice(0, target);
          this.generalContent.rememberServed(userId, 'SPEED_MATH', noteQuestions.map((q) => q.question));
        } catch (err) {
          this.logger.warn(`Speed math note questions failed: ${(err as Error).message}`);
        }
      }

      const remaining = questionCount - noteQuestions.length;
      const procedural =
        remaining > 0
          ? generateSpeedMathQuestions(
              proceduralTopics.length > 0 || !wantsNote ? proceduralTopics : [...SPEED_MATH_TOPICS],
              difficulty,
              remaining,
            )
          : [];
      const questions = shuffleArray([...noteQuestions, ...procedural]);

      return {
        success: true,
        mode: 'SPEED_MATH',
        noteTitle: wantsNote ? noteTitle : undefined,
        difficulty,
        timeLimitSeconds,
        totalQuestions: questions.length,
        questions,
      };
    }

    return {
      success: false,
      message: 'Unknown solo game mode requested',
    };
  }

  /**
   * Submits score for a completed solo brain game, awards XP & updates streak
   */
  async submitSoloScore(userId: string, dto: SubmitSoloScoreDto) {
    if (!userId) {
      throw new NotFoundException('User identifier is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Calculate XP based on mode, score, and accuracy
    let xpAwarded = 25; // Base XP
    const accuracy = Math.min(Math.max(dto.accuracy || 0, 0), 100);

    if (dto.mode === 'MEMORY_MATCH') {
      // Up to 50 XP (accuracy + speed bonus)
      const accuracyBonus = Math.round((accuracy / 100) * 15);
      const timeBonus = dto.timeSpentSeconds < 45 ? 10 : 5;
      xpAwarded = Math.min(25 + accuracyBonus + timeBonus, 50);
    } else if (dto.mode === 'CONCEPT_SCRAMBLE') {
      // Up to 75 XP (solved words bonus)
      const solvedCount = Math.min(dto.score || 0, 5);
      xpAwarded = Math.min(25 + solvedCount * 10, 75);
    } else if (dto.mode === 'ORDER_IT') {
      // Up to 90 XP (rounds ordered perfectly, score = perfect rounds)
      xpAwarded = Math.min(25 + Math.min(dto.score || 0, 10) * 7, 90);
    } else if (dto.mode === 'TRUE_FALSE') {
      // Up to 90 XP (correct answers, score = number correct)
      xpAwarded = Math.min(25 + Math.min(dto.score || 0, 40) * 2, 90);
    } else if (dto.mode === 'QUIZ') {
      // Up to 100 XP (correct answers, score = number correct)
      const correctCount = Math.min(dto.score || 0, 20);
      xpAwarded = Math.min(25 + correctCount * 4, 100);
    } else if (dto.mode === 'SPEED_MATH') {
      // Up to 100 XP (correct answers count)
      const correctCount = Math.min(dto.score || 0, 25);
      xpAwarded = Math.min(25 + correctCount * 3, 100);
    }

    // Determine streak update
    const todayStr = new Date().toISOString().split('T')[0];
    let newStreak = user.streak;
    let newLongestStreak = user.longestStreak;

    if (user.lastCompletedDate !== todayStr) {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = yesterday.toISOString().split('T')[0];

      if (user.lastCompletedDate === yesterdayStr) {
        newStreak += 1;
      } else {
        newStreak = 1;
      }

      if (newStreak > newLongestStreak) {
        newLongestStreak = newStreak;
      }
    }

    // Transaction to update user stats & record GameMatch
    const [updatedUser, match] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          xpPoints: { increment: xpAwarded },
          streak: newStreak,
          longestStreak: newLongestStreak,
          lastCompletedDate: todayStr,
        },
      }),
      this.prisma.gameMatch.create({
        data: {
          mode: (dto.mode === 'QUIZ' ? 'QUIZ_SOLO' : dto.mode) as any,
          status: 'COMPLETED',
          hostUserId: userId,
          hostScore: Math.round(dto.score || 0),
          xpAwarded,
          noteId: dto.noteId,
          questionsJson: {
            accuracy,
            timeSpentSeconds: dto.timeSpentSeconds,
            details: dto.details || {},
          },
          completedAt: new Date(),
        },
      }),
    ]);

    const newRank = calculateRank(updatedUser.xpPoints);

    return {
      success: true,
      matchId: match.id,
      xpAwarded,
      totalXp: updatedUser.xpPoints,
      streak: updatedUser.streak,
      rank: newRank,
      summary: `Awesome work! You earned +${xpAwarded} Spark XP and advanced toward ${newRank.rankName}!`,
    };
  }

  /**
   * Retrieves player's personal arcade game history and performance stats
   */
  async getUserGameStats(userId: string) {
    if (!userId) {
      throw new NotFoundException('User identifier is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        username: true,
        xpPoints: true,
        streak: true,
        longestStreak: true,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const matches = await this.prisma.gameMatch.findMany({
      where: { hostUserId: userId, status: 'COMPLETED' },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    const modeCounts: Record<string, number> = {
      MEMORY_MATCH: 0,
      CONCEPT_SCRAMBLE: 0,
      SPEED_MATH: 0,
      QUIZ_BATTLE_1V1: 0,
      SCHOLAR_LADDER: 0,
    };

    let totalScore = 0;
    matches.forEach((m) => {
      if (modeCounts[m.mode] !== undefined) {
        modeCounts[m.mode]++;
      }
      totalScore += m.hostScore;
    });

    return {
      success: true,
      user: {
        ...user,
        rank: calculateRank(user.xpPoints),
      },
      stats: {
        totalGames: matches.length,
        averageScore:
          matches.length > 0 ? Math.round(totalScore / matches.length) : 0,
        modeCounts,
      },
      recentMatches: matches.map((m) => ({
        id: m.id,
        mode: m.mode,
        score: m.hostScore,
        xpAwarded: m.xpAwarded,
        playedAt: m.completedAt || m.createdAt,
      })),
    };
  }

  /**
   * Returns Arcade Leaderboard
   */
  async getArcadeLeaderboard(schoolId?: string) {
    // Only students compete on the leaderboard (no teachers, admins, finance or publisher accounts)
    const whereClause: any = { role: 'STUDENT' };
    if (schoolId) {
      whereClause.schoolId = schoolId;
    }

    const topUsers = await this.prisma.user.findMany({
      where: whereClause,
      select: {
        id: true,
        fullName: true,
        username: true,
        avatarUrl: true,
        xpPoints: true,
        streak: true,
        school: {
          select: {
            name: true,
            logoUrl: true,
          },
        },
      },
      orderBy: { xpPoints: 'desc' },
      take: 25,
    });

    const leaderboard = topUsers.map((u, idx) => ({
      rank: idx + 1,
      userId: u.id,
      fullName: u.fullName || u.username || 'Anonymous Scholar',
      username: u.username || 'scholar',
      avatarUrl: u.avatarUrl,
      xpPoints: u.xpPoints,
      streak: u.streak,
      schoolName: u.school?.name || 'Independent Scholar',
      schoolLogoUrl: u.school?.logoUrl || null,
      rankBadge: calculateRank(u.xpPoints).badge,
      rankTitle: calculateRank(u.xpPoints).rankName,
    }));

    return {
      success: true,
      schoolId,
      totalEntries: leaderboard.length,
      leaderboard,
    };
  }

  /**
   * Retrieves the 15-Level First-Class Scholar Ladder & player progression
   */
  async getScholarLadder(userId?: string) {
    let userXp = 0;
    let streak = 0;
    let longestStreak = 0;

    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { xpPoints: true, streak: true, longestStreak: true },
      });
      if (user) {
        userXp = user.xpPoints || 0;
        streak = user.streak || 0;
        longestStreak = user.longestStreak || 0;
      }
    }

    const currentRank = calculateRank(userXp);

    const ladderTiers: ScholarLadderTier[] = SCHOLAR_LADDER_TIERS.map((tier) => ({
      level: tier.level,
      title: tier.title,
      minXp: tier.minXp,
      maxXp: tier.maxXp,
      badge: tier.badge,
      perk: tier.perk,
      isUnlocked: userXp >= tier.minXp,
      isCurrent: currentRank.rankLevel === tier.level,
    }));

    return {
      success: true,
      userXp,
      streak,
      longestStreak,
      currentRank,
      totalLevels: SCHOLAR_LADDER_TIERS.length,
      ladder: ladderTiers,
    };
  }

  /**
   * Generates or retrieves 5 balanced questions for a 1v1 Quiz Battle
   */
  async generateBattleQuestions(
    noteId?: string,
    category?: string,
    count = 5,
    /** Whose courses to use for general (no-note) questions. */
    userId?: string,
    opts: { difficulty?: 'EASY' | 'MEDIUM' | 'HARD'; focus?: string | null } = {},
  ): Promise<BattleQuestion[]> {
    const levelLine =
      opts.difficulty === 'EASY'
        ? 'Difficulty: EASY (core ideas).'
        : opts.difficulty === 'HARD'
          ? 'Difficulty: HARD (finer details, numbers and tricky distinctions).'
          : opts.difficulty === 'MEDIUM'
            ? 'Difficulty: MEDIUM (important ideas a good student should know).'
            : 'Mix easy, medium and hard.';
    const total = Math.max(3, Math.min(20, Math.round(count) || 5));
    if (noteId) {
      try {
        const note = await this.prisma.note.findUnique({
          where: { id: noteId },
          select: { title: true, summary: true, updatedAt: true },
        });

        if (note && note.summary) {
          const buildPrompt = (avoid: string[]) => `Generate exactly ${total} balanced multiple-choice questions for a live academic quiz battle based on this note:
Title: ${note.title}
Content: ${(note.summary || '').slice(0, total > 5 ? 6000 : 3000)}
${levelLine}

Return ONLY valid JSON matching this structure:
[
  {
    "id": "q1",
    "question": "Clear, concise question?",
    "options": ["Option A", "Option B", "Option C", "Option D"],
    "correctIndex": 0,
    "explanation": "Brief 1-sentence reason why this is correct",
    "category": "${category || note.title || 'Academic Concept'}"
  }
]${this.generalContent.avoidText(avoid)}`;

          // Saved questions for this note are reused; the AI only tops the bank up.
          const buildFromNote = async (avoid: string[]): Promise<BattleQuestion[]> => {
          const rawText = await this.openaiService.chatCompletion({
            taskType: 'QUIZ',
            systemPrompt:
              'You are an expert university professor creating competitive, fair, 4-choice academic quiz battle questions. Always return raw JSON only.',
            userPrompt: buildPrompt(avoid),
            temperature: 0.6,
            maxTokens: Math.min(4000, 260 * total + 200),
          });

          const cleanJson = (rawText || '[]').replace(/```json\n?|\n?```/g, '').trim();
          const parsed = JSON.parse(cleanJson);
          if (!Array.isArray(parsed)) return [];
          return parsed.map((q: any, idx: number) => ({
              id: q.id || `battle-ai-${idx + 1}`,
              question: String(q.question),
              options: Array.isArray(q.options)
                ? q.options.slice(0, 4).map(String)
                : ['A', 'B', 'C', 'D'],
              correctIndex: Number(q.correctIndex) || 0,
              explanation: String(q.explanation || ''),
              category: String(q.category || category || 'Academic Concept'),
            })).filter(
              (q: BattleQuestion) =>
                q.question.length > 3 &&
                q.options.length === 4 &&
                q.correctIndex >= 0 &&
                q.correctIndex < 4,
            );
          };
          const bank = await this.generalContent.noteBank<BattleQuestion>(
            'BATTLE',
            `${noteId}:${note.updatedAt?.getTime?.() ?? ''}`,
            opts.difficulty || 'MIXED',
            buildFromNote,
            Math.min(3, total),
            { userId, keyOf: (q) => q.question },
          );

          if (bank.length >= Math.min(3, total)) {
            const fromNote = shuffleArray(bank)
              .slice(0, total)
              .map((q, idx) => ({ ...q, id: `battle-ai-${idx + 1}` }));
            if (fromNote.length >= total) {
              this.generalContent.rememberServed(userId, 'BATTLE', fromNote.map((q: BattleQuestion) => q.question));
              return fromNote;
            }
            if (fromNote.length >= 3) {
              const topUp = shuffleArray([...DEFAULT_BATTLE_QUESTIONS]).slice(0, total - fromNote.length);
              return [...fromNote, ...topUp];
            }
          }
        }
      } catch (err) {
        console.warn('AI Battle question generation failed, using default pool:', err);
      }
    }

    // General: AI questions matched to the host's courses (cached pool), then the fixed pool as a last resort.
    const generalJob = this.generalContent
      .battleQuestions(userId, total, { difficulty: opts.difficulty, focus: opts.focus })
      .catch(() => [] as BattleQuestion[]);
    // With no chosen topic, don't keep players waiting too long: after 20 s use the student's last
    // AI batch (or the standard set). The AI result still lands in the cache for the next game.
    const general = opts.focus
      ? await generalJob
      : await Promise.race([
          generalJob,
          new Promise<BattleQuestion[]>((resolve) => setTimeout(() => resolve([]), 20_000)),
        ]);
    if (general.length >= total) return general;
    // AI slow / failed: reuse this student's last AI batch before the fixed list.
    const cached = await this.generalContent.cachedBattleQuestions(userId, opts.focus, opts.difficulty).catch(() => []);
    if (cached.length >= total) return cached.slice(0, total);
    const shuffled = shuffleArray([...DEFAULT_BATTLE_QUESTIONS]);
    return [...general, ...shuffled].slice(0, total);
  }

  /**
   * Creates a 1v1 Battle Match in the database
   */
  async createBattleMatch(hostUserId: string, dto: CreateBattleDto) {
    if (!hostUserId) {
      throw new NotFoundException('Host user ID is required');
    }

    const hostUser = await this.prisma.user.findUnique({
      where: { id: hostUserId },
      select: {
        id: true,
        fullName: true,
        username: true,
        avatarUrl: true,
        schoolId: true,
        xpPoints: true,
      },
    });

    if (!hostUser) {
      throw new NotFoundException('Host user not found');
    }

    // Generate unique 6-character room PIN (e.g. SPK-4921)
    let pin = 'SPK-' + Math.floor(1000 + Math.random() * 9000);
    let attempts = 0;
    while (attempts < 5) {
      const existing = await this.prisma.gameMatch.findUnique({
        where: { inviteCode: pin },
      });
      if (!existing) break;
      pin = 'SPK-' + Math.floor(1000 + Math.random() * 9000);
      attempts++;
    }

    const questions = await this.generateBattleQuestions(dto.noteId, dto.category, 5, hostUserId);

    const match = await this.prisma.gameMatch.create({
      data: {
        mode: 'QUIZ_BATTLE_1V1',
        status: 'WAITING',
        hostUserId,
        schoolId: hostUser.schoolId,
        noteId: dto.noteId || null,
        inviteCode: pin,
        questionsJson: questions as any,
        hostScore: 0,
        opponentScore: 0,
        xpAwarded: 50,
      },
    });

    // Notify targeted friend if specified
    if (dto.targetOpponentUserId && this.notificationsService) {
      try {
        const hostDisplayName = hostUser.fullName || hostUser.username || 'A classmate';
        await this.notificationsService.dispatchNotification({
          userId: dto.targetOpponentUserId,
          title: '⚔️ 1v1 Battle Challenge!',
          body: `${hostDisplayName} challenged you to a Live Quiz Duel! Room PIN: ${pin}`,
          category: 'GAME_BATTLE',
          deepLink: `studentspark://games/battle?pin=${pin}`,
          dataJson: {
            matchId: match.id,
            inviteCode: pin,
            hostUserId,
          },
        });
      } catch (notifErr) {
        console.warn('Failed to send battle invite notification:', notifErr);
      }
    }

    return {
      success: true,
      matchId: match.id,
      inviteCode: pin,
      totalQuestions: questions.length,
      host: {
        id: hostUser.id,
        fullName: hostUser.fullName || hostUser.username || 'Host Scholar',
        username: hostUser.username,
        avatarUrl: hostUser.avatarUrl,
        rank: calculateRank(hostUser.xpPoints),
      },
      questions: questions.map((q) => ({
        id: q.id,
        question: q.question,
        options: q.options,
        category: q.category,
      })),
    };
  }

  /**
   * Joins an existing battle match by PIN
   */
  async joinBattleMatch(opponentUserId: string, inviteCode: string) {
    if (!inviteCode || !inviteCode.trim()) {
      throw new NotFoundException('Invite room PIN is required');
    }

    const normalizedCode = inviteCode.trim().toUpperCase();

    const match = await this.prisma.gameMatch.findFirst({
      where: {
        inviteCode: normalizedCode,
        status: { in: ['WAITING', 'IN_PROGRESS'] },
      },
      include: {
        hostUser: {
          select: {
            id: true,
            fullName: true,
            username: true,
            avatarUrl: true,
            xpPoints: true,
          },
        },
      },
    });

    if (!match) {
      throw new NotFoundException(`No active battle arena found with PIN ${normalizedCode}`);
    }

    let opponentUser: any = null;
    if (opponentUserId) {
      opponentUser = await this.prisma.user.findUnique({
        where: { id: opponentUserId },
        select: {
          id: true,
          fullName: true,
          username: true,
          avatarUrl: true,
          xpPoints: true,
        },
      });
    }

    // Attach opponent if waiting
    if (match.status === 'WAITING' && opponentUserId) {
      await this.prisma.gameMatch.update({
        where: { id: match.id },
        data: {
          opponentUserId,
          status: 'IN_PROGRESS',
        },
      });
    }

    const rawQuestions = (match.questionsJson as unknown as BattleQuestion[]) || [];

    return {
      success: true,
      matchId: match.id,
      inviteCode: match.inviteCode,
      status: 'IN_PROGRESS',
      host: {
        id: match.hostUser.id,
        fullName: match.hostUser.fullName || match.hostUser.username || 'Host Scholar',
        username: match.hostUser.username,
        avatarUrl: match.hostUser.avatarUrl,
        rank: calculateRank(match.hostUser.xpPoints),
      },
      opponent: opponentUser
        ? {
            id: opponentUser.id,
            fullName: opponentUser.fullName || opponentUser.username || 'Challenger',
            username: opponentUser.username,
            avatarUrl: opponentUser.avatarUrl,
            rank: calculateRank(opponentUser.xpPoints),
          }
        : null,
      totalQuestions: rawQuestions.length,
      questions: rawQuestions.map((q) => ({
        id: q.id,
        question: q.question,
        options: q.options,
        category: q.category,
      })),
    };
  }

  /**
   * Retrieves match details by PIN or ID
   */
  async getBattleMatchByPin(codeOrId: string) {
    const normalized = (codeOrId || '').trim().toUpperCase();

    const match = await this.prisma.gameMatch.findFirst({
      where: {
        OR: [{ inviteCode: normalized }, { id: codeOrId }],
      },
      include: {
        hostUser: {
          select: {
            id: true,
            fullName: true,
            username: true,
            avatarUrl: true,
            xpPoints: true,
          },
        },
        opponentUser: {
          select: {
            id: true,
            fullName: true,
            username: true,
            avatarUrl: true,
            xpPoints: true,
          },
        },
      },
    });

    if (!match) {
      throw new NotFoundException('Battle match not found');
    }

    const rawQuestions = (match.questionsJson as unknown as BattleQuestion[]) || [];

    return {
      success: true,
      match: {
        id: match.id,
        inviteCode: match.inviteCode,
        status: match.status,
        hostScore: match.hostScore,
        opponentScore: match.opponentScore,
        winnerId: match.winnerId,
        createdAt: match.createdAt,
        host: match.hostUser,
        opponent: match.opponentUser,
        totalQuestions: rawQuestions.length,
      },
    };
  }

  /**
   * Completes a battle match and awards XP & streak updates
   */
  async completeBattleMatch(
    matchId: string,
    hostScore: number,
    opponentScore: number,
    winnerId?: string,
  ) {
    const match = await this.prisma.gameMatch.findUnique({
      where: { id: matchId },
      include: { hostUser: true, opponentUser: true },
    });

    if (!match) {
      throw new NotFoundException('Battle match not found');
    }

    let resolvedWinnerId = winnerId;
    if (!resolvedWinnerId) {
      if (hostScore > opponentScore) {
        resolvedWinnerId = match.hostUserId;
      } else if (opponentScore > hostScore && match.opponentUserId) {
        resolvedWinnerId = match.opponentUserId;
      }
    }

    const isTie = hostScore === opponentScore;

    // XP calculation: Winner = +60 XP, Loser = +25 XP, Tie = +40 XP
    const hostXpAward = isTie ? 40 : resolvedWinnerId === match.hostUserId ? 60 : 25;
    const opponentXpAward = isTie
      ? 40
      : match.opponentUserId && resolvedWinnerId === match.opponentUserId
      ? 60
      : 25;

    // Update match record
    const updatedMatch = await this.prisma.gameMatch.update({
      where: { id: matchId },
      data: {
        hostScore,
        opponentScore,
        winnerId: resolvedWinnerId || null,
        status: 'COMPLETED',
        completedAt: new Date(),
        xpAwarded: Math.max(hostXpAward, opponentXpAward),
      },
    });

    // Update host XP & streak
    const [updatedHost] = await Promise.all([
      this.prisma.user.update({
        where: { id: match.hostUserId },
        data: {
          xpPoints: { increment: hostXpAward },
          streak: { increment: 1 },
          lastCompletedDate: new Date().toISOString(),
        },
        select: { id: true, xpPoints: true, streak: true },
      }),
      match.opponentUserId
        ? this.prisma.user.update({
            where: { id: match.opponentUserId },
            data: {
              xpPoints: { increment: opponentXpAward },
              streak: { increment: 1 },
              lastCompletedDate: new Date().toISOString(),
            },
            select: { id: true, xpPoints: true, streak: true },
          })
        : Promise.resolve(null),
    ]);

    return {
      success: true,
      matchId: updatedMatch.id,
      hostScore,
      opponentScore,
      winnerId: resolvedWinnerId,
      isTie,
      hostXpAwarded: hostXpAward,
      opponentXpAwarded: opponentXpAward,
      hostRank: calculateRank(updatedHost.xpPoints),
    };
  }

  /**
   * Persists XP, streaks & match history for socket-hosted 1v1 Quiz Battles (where rooms start directly over WS).
   */
  async recordSocketBattleResult(params: {
    roomPin: string;
    hostUserId: string;
    opponentUserId?: string;
    isAiOpponent?: boolean;
    hostScore: number;
    opponentScore: number;
    winnerId?: string | null;
  }) {
    const isTie = params.hostScore === params.opponentScore;
    const resolvedWinnerId =
      params.winnerId !== undefined
        ? params.winnerId
        : isTie
          ? null
          : params.hostScore > params.opponentScore
            ? params.hostUserId
            : params.opponentUserId || null;

    const hostXpAward = isTie ? 40 : resolvedWinnerId === params.hostUserId ? 60 : 25;
    const realOpponentId =
      !params.isAiOpponent &&
      params.opponentUserId &&
      params.opponentUserId !== 'ai-scholar-bot'
        ? params.opponentUserId
        : null;
    const opponentXpAward = isTie
      ? 40
      : realOpponentId && resolvedWinnerId === realOpponentId
        ? 60
        : 25;

    const todayStr = new Date().toISOString().split('T')[0];

    const hostExists = await this.prisma.user
      .findUnique({ where: { id: params.hostUserId }, select: { id: true, schoolId: true } })
      .catch(() => null);

    if (hostExists) {
      await this.prisma.user
        .update({
          where: { id: hostExists.id },
          data: {
            xpPoints: { increment: hostXpAward },
            streak: { increment: 1 },
            lastCompletedDate: todayStr,
          },
        })
        .catch(() => undefined);
    }

    if (realOpponentId) {
      await this.prisma.user
        .update({
          where: { id: realOpponentId },
          data: {
            xpPoints: { increment: opponentXpAward },
            streak: { increment: 1 },
            lastCompletedDate: todayStr,
          },
        })
        .catch(() => undefined);
    }

    if (hostExists) {
      await this.prisma.gameMatch
        .create({
          data: {
            mode: 'QUIZ_BATTLE_1V1',
            status: 'COMPLETED',
            hostUserId: hostExists.id,
            opponentUserId: realOpponentId,
            schoolId: hostExists.schoolId,
            inviteCode: `${params.roomPin}-${Date.now().toString().slice(-4)}`,
            questionsJson: [] as any,
            hostScore: params.hostScore,
            opponentScore: params.opponentScore,
            winnerId: realOpponentId ? resolvedWinnerId || null : resolvedWinnerId === hostExists.id ? hostExists.id : null,
            xpAwarded: Math.max(hostXpAward, opponentXpAward),
            completedAt: new Date(),
          },
        })
        .catch(() => undefined);
    }

    return {
      hostXpAwarded: hostXpAward,
      opponentXpAwarded: opponentXpAward,
    };
  }

  /**
   * Dispatches challenge invite notification to a classmate
   */
  async inviteBattleFriend(senderUserId: string, dto: InviteBattleFriendDto) {
    if (!this.notificationsService) {
      return { success: false, message: 'Notifications service unavailable' };
    }

    const sender = await this.prisma.user.findUnique({
      where: { id: senderUserId },
      select: { fullName: true, username: true },
    });

    const senderName = sender?.fullName || sender?.username || 'A classmate';

    await this.notificationsService.dispatchNotification({
      userId: dto.friendUserId,
      title: '⚔️ 1v1 Battle Challenge!',
      body: `${senderName} challenged you to a Live Quiz Duel! Room PIN: ${dto.inviteCode}`,
      category: 'GAME_BATTLE',
      deepLink: `studentspark://games/battle?pin=${dto.inviteCode}`,
      dataJson: {
        inviteCode: dto.inviteCode,
        senderUserId,
        noteTitle: dto.noteTitle,
      },
    });

    return {
      success: true,
      message: `Challenge sent to classmate! PIN: ${dto.inviteCode}`,
    };
  }
}
