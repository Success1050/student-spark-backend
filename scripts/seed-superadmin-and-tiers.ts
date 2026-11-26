import 'dotenv/config';
import * as bcrypt from 'bcryptjs';
import {
  InstitutionCategory,
  InstitutionType,
  PrismaClient,
  SchoolModule,
  SchoolSubscriptionStatus,
  UserRole,
} from '@prisma/client';

const prisma = new PrismaClient();

const DEFAULT_AI_RESEARCH_SOURCES = [
  // Scholarships
  {
    id: 'src-opdesk-scholarships',
    name: 'Opportunity Desk — Scholarships & Fellowships',
    category: 'SCHOLARSHIP',
    type: 'RSS',
    url: 'https://opportunitydesk.org/category/scholarships/feed/',
    domain: 'opportunitydesk.org',
    enabled: true,
  },
  {
    id: 'src-afterschool-scholarships',
    name: 'AfterSchoolAfrica — Scholarships',
    category: 'SCHOLARSHIP',
    type: 'RSS',
    url: 'https://www.afterschoolafrica.com/feed/',
    domain: 'afterschoolafrica.com',
    enabled: true,
  },
  {
    id: 'src-scholarshipregion',
    name: 'Scholarship Region',
    category: 'SCHOLARSHIP',
    type: 'RSS',
    url: 'https://www.scholarshipregion.com/feed/',
    domain: 'scholarshipregion.com',
    enabled: true,
  },
  {
    id: 'src-scholars4dev',
    name: 'Scholars4Dev International Scholarships',
    category: 'SCHOLARSHIP',
    type: 'RSS',
    url: 'https://www.scholars4dev.com/feed/',
    domain: 'scholars4dev.com',
    enabled: true,
  },
  // Education News
  {
    id: 'src-channels-edu',
    name: 'Channels TV — Education News',
    category: 'NEWS',
    type: 'RSS',
    url: 'https://www.channelstv.com/category/education/feed/',
    domain: 'channelstv.com',
    enabled: true,
  },
  {
    id: 'src-punch-edu',
    name: 'Punch Nigeria — Education',
    category: 'NEWS',
    type: 'RSS',
    url: 'https://punchng.com/topics/education/feed/',
    domain: 'punchng.com',
    enabled: true,
  },
  {
    id: 'src-premiumtimes-edu',
    name: 'Premium Times — Education',
    category: 'NEWS',
    type: 'RSS',
    url: 'https://www.premiumtimesng.com/category/news/top-news/feed',
    domain: 'premiumtimesng.com',
    enabled: true,
  },
  // Online Job Vacancies & Graduate Roles
  {
    id: 'src-jobberman-ng',
    name: 'Jobberman Nigeria',
    category: 'JOB_VACANCY',
    type: 'HTML',
    url: 'https://www.jobberman.com/jobs',
    domain: 'jobberman.com',
    enabled: true,
  },
  {
    id: 'src-myjobmag-ng',
    name: 'MyJobMag Nigeria',
    category: 'JOB_VACANCY',
    type: 'RSS',
    url: 'https://www.myjobmag.com/jobs.xml',
    domain: 'myjobmag.com',
    enabled: true,
  },
  {
    id: 'src-remoteok',
    name: 'RemoteOK Entry/Tech Jobs',
    category: 'JOB_VACANCY',
    type: 'RSS',
    url: 'https://remoteok.com/remote-jobs.rss',
    domain: 'remoteok.com',
    enabled: true,
  },
  // Academic Events, Grants & Hackathons
  {
    id: 'src-devpost-hackathons',
    name: 'Devpost Global Hackathons',
    category: 'GRANT_HACKATHON',
    type: 'HTML',
    url: 'https://devpost.com/hackathons',
    domain: 'devpost.com',
    enabled: true,
  },
  {
    id: 'src-opdesk-conferences',
    name: 'Opportunity Desk — Conferences & Competitions',
    category: 'ACADEMIC_EVENT',
    type: 'RSS',
    url: 'https://opportunitydesk.org/category/conferences/feed/',
    domain: 'opportunitydesk.org',
    enabled: true,
  },
];

const DEFAULT_AI_BOOK_SOURCES = [
  {
    id: 'book-src-doab',
    name: 'Directory of Open Access Books (DOAB)',
    provider: 'DOAB',
    apiUrl: 'https://directory.doabooks.org/rest/search',
    licenseDefault: 'CC-BY-4.0',
    enabled: true,
  },
  {
    id: 'book-src-oapen',
    name: 'OAPEN Open Access Academic Library',
    provider: 'OAPEN',
    apiUrl: 'https://library.oapen.org/rest/search',
    licenseDefault: 'CC-BY-4.0',
    enabled: true,
  },
  {
    id: 'book-src-openstax',
    name: 'OpenStax Peer-Reviewed Textbooks',
    provider: 'OPENSTAX',
    apiUrl: 'https://openstax.org/subjects',
    licenseDefault: 'CC-BY-4.0',
    enabled: true,
  },
  {
    id: 'book-src-gutendex',
    name: 'Gutendex (Project Gutenberg Open Catalog)',
    provider: 'GUTENDEX',
    apiUrl: 'https://gutendex.com/books',
    licenseDefault: 'PUBLIC_DOMAIN',
    enabled: true,
  },
  {
    id: 'book-src-otl',
    name: 'Open Textbook Library (UMN)',
    provider: 'OPEN_TEXTBOOK_LIBRARY',
    apiUrl: 'https://open.umn.edu/opentextbooks/textbooks.json',
    licenseDefault: 'CC-BY-4.0',
    enabled: true,
  },
];

const SHARED_MODULES: SchoolModule[] = [
  SchoolModule.CLASS_NOTES,
  SchoolModule.ATTENDANCE,
  SchoolModule.CBT_ASSESSMENTS,
  SchoolModule.AUTO_GRADING_REPORT_CARDS,
  SchoolModule.FEE_COLLECTION,
  SchoolModule.STUDY_COMMUNITIES,
  SchoolModule.ELIBRARY_MARKETPLACE,
  SchoolModule.AI_STUDY_TOOLS,
  SchoolModule.GAMES_ARCADE,
  SchoolModule.INTER_SCHOOL_OLYMPIADS,
  SchoolModule.INSTITUTION_VACANCIES,
];

const NON_TERTIARY_MODULES: SchoolModule[] = [
  ...SHARED_MODULES,
  SchoolModule.PROMOTIONS_ENGINE,
  SchoolModule.PARENT_TERMINAL_REPORTS,
];

const TERTIARY_MODULES: SchoolModule[] = [
  ...SHARED_MODULES,
  SchoolModule.SUG_GOVERNANCE,
  SchoolModule.COURSE_REP_PORTAL,
  SchoolModule.LECTURER_ROYALTIES,
];

async function main() {
  console.log('=== StudentSpark Day 19 Foundation Seed ===');

  // 1. Upsert Global PlatformConfig
  const platformConfig = await prisma.platformConfig.upsert({
    where: { key: 'GLOBAL' },
    create: {
      key: 'GLOBAL',
      marketplacePlatformPercent: 20.0,
      studentReferralCommissionPercent: 20.0,
      schoolReferralBountyPercent: 10.0,
      schoolFeeTransactionFeePercent: 1.5,
      minimumWithdrawalKobo: 100000,
      paystackConvenienceFeeKobo: 30000,
      aiProvider: 'OPENAI',
      aiTutorModel: 'gpt-4o-mini',
      aiSummarizerModel: 'gpt-4o-mini',
      aiQuizModel: 'gpt-4o-mini',
      aiResearchModel: 'gpt-4o-mini',
      aiResearchSourcesJson: DEFAULT_AI_RESEARCH_SOURCES,
      aiBookSourcesJson: DEFAULT_AI_BOOK_SOURCES,
      aiResearchAutoEnabled: false,
      aiResearchIntervalHours: 24,
      maintenanceMode: false,
      allowPublicSignups: true,
      requireSuperAdminOtp: true,
    },
    update: {
      // Preserve admin customizations while ensuring source lists are initialized if null
    },
  });

  if (!platformConfig.aiResearchSourcesJson || !platformConfig.aiBookSourcesJson) {
    await prisma.platformConfig.update({
      where: { key: 'GLOBAL' },
      data: {
        aiResearchSourcesJson:
          platformConfig.aiResearchSourcesJson ?? DEFAULT_AI_RESEARCH_SOURCES,
        aiBookSourcesJson:
          platformConfig.aiBookSourcesJson ?? DEFAULT_AI_BOOK_SOURCES,
      },
    });
  }
  console.log('✓ Global PlatformConfig ensured (key=GLOBAL, AI Provider=' + platformConfig.aiProvider + ')');

  // 2. Upsert Root SuperAdmin
  const rootEmail = 'superadmin@studentspark.ng';
  const passwordHash = await bcrypt.hash('SparkSuper2026!', 10);

  let rootAdmin = await prisma.user.findUnique({ where: { email: rootEmail } });
  if (!rootAdmin) {
    rootAdmin = await prisma.user.create({
      data: {
        email: rootEmail,
        passwordHash,
        fullName: 'StudentSpark Root SuperAdmin',
        username: 'root_superadmin',
        role: UserRole.SUPER_ADMIN,
        isSuperAdminActive: true,
        superAdminPermissionTier: 'ROOT',
        mustChangePassword: false,
        referralCode: 'SPARK-ROOT-ADMIN',
        wallet: {
          create: {
            availableBalanceKobo: 0,
            pendingBalanceKobo: 0,
            totalWithdrawnKobo: 0,
          },
        },
      },
    });
  } else {
    rootAdmin = await prisma.user.update({
      where: { id: rootAdmin.id },
      data: {
        passwordHash: rootAdmin.passwordHash || passwordHash,
        role: UserRole.SUPER_ADMIN,
        isSuperAdminActive: true,
        superAdminPermissionTier: rootAdmin.superAdminPermissionTier || 'ROOT',
        mustChangePassword: false,
      },
    });
    const existingWallet = await prisma.wallet.findUnique({
      where: { userId: rootAdmin.id },
    });
    if (!existingWallet) {
      await prisma.wallet.create({
        data: {
          userId: rootAdmin.id,
          availableBalanceKobo: 0,
          pendingBalanceKobo: 0,
          totalWithdrawnKobo: 0,
        },
      });
    }
  }
  console.log(`✓ Root SuperAdmin ensured (${rootAdmin.email} | role=${rootAdmin.role})`);

  // 3. Upsert 6 Modular SchoolSubscriptionTiers
  const tierDefinitions = [
    {
      code: 'NON_TERTIARY_FREE',
      name: 'Secondary & K-12 Free Starter',
      description: 'Core notes, daily attendance roll call, and basic grade entry.',
      institutionCategory: InstitutionCategory.NON_TERTIARY,
      isDefaultFree: true,
      monthlyPriceNaira: 0,
      yearlyPriceNaira: 0,
      maxStudentSeats: 200,
      maxStaffSeats: 25,
      trialDays: 0,
      enabledModules: [
        SchoolModule.CLASS_NOTES,
        SchoolModule.ATTENDANCE,
        SchoolModule.AUTO_GRADING_REPORT_CARDS,
      ],
    },
    {
      code: 'NON_TERTIARY_STANDARD',
      name: 'Secondary Standard School',
      description: 'Full CBT exams, fee collection, report cards, promotions, and campus chats.',
      institutionCategory: InstitutionCategory.NON_TERTIARY,
      isDefaultFree: false,
      monthlyPriceNaira: 35000,
      yearlyPriceNaira: 350000,
      maxStudentSeats: 800,
      maxStaffSeats: 80,
      trialDays: 14,
      enabledModules: [
        SchoolModule.CLASS_NOTES,
        SchoolModule.ATTENDANCE,
        SchoolModule.CBT_ASSESSMENTS,
        SchoolModule.AUTO_GRADING_REPORT_CARDS,
        SchoolModule.FEE_COLLECTION,
        SchoolModule.STUDY_COMMUNITIES,
        SchoolModule.PROMOTIONS_ENGINE,
        SchoolModule.PARENT_TERMINAL_REPORTS,
        SchoolModule.INSTITUTION_VACANCIES,
      ],
    },
    {
      code: 'NON_TERTIARY_ENTERPRISE',
      name: 'Secondary Enterprise Complete',
      description: 'Every Non-Tertiary module including AI study tools, Games Arcade, Olympiads & E-Library.',
      institutionCategory: InstitutionCategory.NON_TERTIARY,
      isDefaultFree: false,
      monthlyPriceNaira: 75000,
      yearlyPriceNaira: 750000,
      maxStudentSeats: 3000,
      maxStaffSeats: 250,
      trialDays: 30,
      enabledModules: NON_TERTIARY_MODULES,
    },
    {
      code: 'TERTIARY_FREE',
      name: 'Campus & University Free Starter',
      description: 'Core lecture notes, attendance tracking, and course rep portal.',
      institutionCategory: InstitutionCategory.TERTIARY,
      isDefaultFree: true,
      monthlyPriceNaira: 0,
      yearlyPriceNaira: 0,
      maxStudentSeats: 500,
      maxStaffSeats: 50,
      trialDays: 0,
      enabledModules: [
        SchoolModule.CLASS_NOTES,
        SchoolModule.ATTENDANCE,
        SchoolModule.COURSE_REP_PORTAL,
      ],
    },
    {
      code: 'TERTIARY_CAMPUS_PRO',
      name: 'Tertiary Campus Pro',
      description: 'SUG Hub, Course Reps, CBT assessments, Fee Collection, E-Library & Communities.',
      institutionCategory: InstitutionCategory.TERTIARY,
      isDefaultFree: false,
      monthlyPriceNaira: 120000,
      yearlyPriceNaira: 1200000,
      maxStudentSeats: 5000,
      maxStaffSeats: 400,
      trialDays: 14,
      enabledModules: [
        SchoolModule.CLASS_NOTES,
        SchoolModule.ATTENDANCE,
        SchoolModule.CBT_ASSESSMENTS,
        SchoolModule.AUTO_GRADING_REPORT_CARDS,
        SchoolModule.FEE_COLLECTION,
        SchoolModule.STUDY_COMMUNITIES,
        SchoolModule.ELIBRARY_MARKETPLACE,
        SchoolModule.SUG_GOVERNANCE,
        SchoolModule.COURSE_REP_PORTAL,
        SchoolModule.INSTITUTION_VACANCIES,
      ],
    },
    {
      code: 'TERTIARY_UNIVERSITY_MAX',
      name: 'University & Polytechnic Max Suite',
      description: 'Full-scale campus operating system with AI tools, Lecturer Royalties, Games & National Olympiads.',
      institutionCategory: InstitutionCategory.TERTIARY,
      isDefaultFree: false,
      monthlyPriceNaira: 250000,
      yearlyPriceNaira: 2500000,
      maxStudentSeats: 25000,
      maxStaffSeats: 2000,
      trialDays: 30,
      enabledModules: TERTIARY_MODULES,
    },
  ];

  const tierMap = new Map<string, { id: string; enabledModules: SchoolModule[]; maxStudentSeats: number }>();

  for (const t of tierDefinitions) {
    const saved = await prisma.schoolSubscriptionTier.upsert({
      where: { code: t.code },
      create: {
        code: t.code,
        name: t.name,
        description: t.description,
        institutionCategory: t.institutionCategory,
        isDefaultFree: t.isDefaultFree,
        monthlyPriceNaira: t.monthlyPriceNaira,
        yearlyPriceNaira: t.yearlyPriceNaira,
        maxStudentSeats: t.maxStudentSeats,
        maxStaffSeats: t.maxStaffSeats,
        trialDays: t.trialDays,
        enabledModules: t.enabledModules,
        isActive: true,
      },
      update: {
        name: t.name,
        description: t.description,
        institutionCategory: t.institutionCategory,
        isDefaultFree: t.isDefaultFree,
        monthlyPriceNaira: t.monthlyPriceNaira,
        yearlyPriceNaira: t.yearlyPriceNaira,
        maxStudentSeats: t.maxStudentSeats,
        maxStaffSeats: t.maxStaffSeats,
        trialDays: t.trialDays,
        enabledModules: t.enabledModules,
      },
    });
    tierMap.set(t.code, {
      id: saved.id,
      enabledModules: saved.enabledModules,
      maxStudentSeats: saved.maxStudentSeats,
    });
  }
  console.log(`✓ Upserted ${tierDefinitions.length} modular SchoolSubscriptionTiers`);

  // 4. Backfill existing schools missing tierId onto their default free plan
  const unmappedSchools = await prisma.school.findMany({
    where: { tierId: null },
    select: { id: true, name: true, institutionType: true, isActive: true },
  });

  let backfilledCount = 0;
  for (const school of unmappedSchools) {
    const isTertiary =
      school.institutionType === InstitutionType.UNIVERSITY ||
      school.institutionType === InstitutionType.POLYTECHNIC;
    const defaultTier = tierMap.get(
      isTertiary ? 'TERTIARY_FREE' : 'NON_TERTIARY_FREE',
    );
    if (!defaultTier) continue;

    await prisma.school.update({
      where: { id: school.id },
      data: {
        tierId: defaultTier.id,
        enabledModules: defaultTier.enabledModules,
        maxSeats: defaultTier.maxStudentSeats,
        billingCycle: 'free',
        subscriptionStatus: school.isActive
          ? SchoolSubscriptionStatus.ACTIVE
          : SchoolSubscriptionStatus.SUSPENDED,
      },
    });

    await prisma.schoolSubscriptionHistory.create({
      data: {
        schoolId: school.id,
        newTierId: defaultTier.id,
        action: 'ASSIGNED',
        amountPaidNaira: 0,
        startDate: new Date(),
        performedById: rootAdmin.id,
        notes: 'Initial backfill to default Free starter tier during Day 19 migration.',
      },
    });
    backfilledCount += 1;
  }

  console.log(`✓ Backfilled ${backfilledCount} existing school(s) onto default Free tiers`);
  console.log('=== Day 19 Foundation Seed Complete ===');
}

main()
  .catch((err) => {
    console.error('❌ Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
