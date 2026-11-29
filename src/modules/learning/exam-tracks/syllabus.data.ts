/**
 * Syllabus topics for Nigerian exams, based on the JAMB UTME and WAEC/NECO SSCE syllabuses.
 * Weight: 1 = occasional, 2 = regular, 3 = appears in almost every paper.
 *
 * NECO uses the WAEC list (the SSCE syllabuses are aligned) and POST_UTME uses the JAMB list.
 */

export type ExamCode = 'JAMB' | 'WAEC' | 'NECO' | 'POST_UTME' | 'UNIVERSITY';

/** [topic, weight] */
type T = [string, 1 | 2 | 3];

export interface ExamMeta {
  code: ExamCode;
  name: string;
  description: string;
  /** Where its topic list comes from: a seeded exam, or AI per course. */
  syllabusFrom: 'JAMB' | 'WAEC' | 'AI';
  /** Pool of shared AI questions/lessons (NECO shares WAEC's, Post-UTME shares JAMB's). */
  contentExam: string;
  minSubjects: number;
  maxSubjects: number;
  requiredSubjects: string[];
  scoring: 'JAMB' | 'WAEC' | 'PERCENT';
  /** Default mock: questions and minutes per subject. */
  mockQuestionsPerSubject: number;
  mockMinutesPerSubject: number;
}

export const EXAMS: ExamMeta[] = [
  {
    code: 'JAMB',
    name: 'JAMB UTME',
    description: 'Use of English + 3 subjects. Scored out of 400.',
    syllabusFrom: 'JAMB',
    contentExam: 'JAMB',
    minSubjects: 4,
    maxSubjects: 4,
    requiredSubjects: ['Use of English'],
    scoring: 'JAMB',
    mockQuestionsPerSubject: 40,
    mockMinutesPerSubject: 30,
  },
  {
    code: 'WAEC',
    name: 'WAEC (WASSCE)',
    description: 'Senior school certificate. Graded A1 to F9.',
    syllabusFrom: 'WAEC',
    contentExam: 'WAEC',
    minSubjects: 1,
    maxSubjects: 9,
    requiredSubjects: [],
    scoring: 'WAEC',
    mockQuestionsPerSubject: 40,
    mockMinutesPerSubject: 40,
  },
  {
    code: 'NECO',
    name: 'NECO (SSCE)',
    description: 'National Examinations Council SSCE. Graded A1 to F9.',
    syllabusFrom: 'WAEC',
    contentExam: 'WAEC',
    minSubjects: 1,
    maxSubjects: 9,
    requiredSubjects: [],
    scoring: 'WAEC',
    mockQuestionsPerSubject: 40,
    mockMinutesPerSubject: 40,
  },
  {
    code: 'POST_UTME',
    name: 'Post-UTME',
    description: 'University screening test. Usually English + your UTME subjects.',
    syllabusFrom: 'JAMB',
    contentExam: 'JAMB',
    minSubjects: 1,
    maxSubjects: 4,
    requiredSubjects: [],
    scoring: 'PERCENT',
    mockQuestionsPerSubject: 25,
    mockMinutesPerSubject: 15,
  },
  {
    code: 'UNIVERSITY',
    name: 'University course',
    description: 'Type your course, e.g. "BIO101 Introductory Biology".',
    syllabusFrom: 'AI',
    contentExam: 'UNIVERSITY',
    minSubjects: 1,
    maxSubjects: 12,
    requiredSubjects: [],
    scoring: 'PERCENT',
    mockQuestionsPerSubject: 40,
    mockMinutesPerSubject: 40,
  },
];

export const examMeta = (code: string): ExamMeta | undefined =>
  EXAMS.find((e) => e.code === String(code || '').toUpperCase());

const MATHEMATICS: T[] = [
  ['Number bases', 2],
  ['Fractions, decimals, approximations and percentages', 2],
  ['Indices, logarithms and surds', 3],
  ['Sets and Venn diagrams', 2],
  ['Simple and compound interest', 1],
  ['Variation', 2],
  ['Polynomials and factorisation', 2],
  ['Linear and quadratic equations', 3],
  ['Simultaneous equations', 2],
  ['Inequalities and linear programming', 2],
  ['Sequences and series (AP and GP)', 3],
  ['Matrices and determinants', 2],
  ['Binary operations', 1],
  ['Euclidean geometry: angles, triangles and polygons', 2],
  ['Circle theorems', 2],
  ['Mensuration: lengths, areas and volumes', 3],
  ['Loci and constructions', 1],
  ['Coordinate geometry of straight lines', 2],
  ['Trigonometry', 3],
  ['Bearings, heights and distances', 2],
  ['Differentiation', 2],
  ['Integration', 2],
  ['Statistics: mean, median, mode and dispersion', 3],
  ['Representation of data: charts and histograms', 2],
  ['Probability', 3],
  ['Permutation and combination', 2],
];

const PHYSICS: T[] = [
  ['Measurements, units and dimensions', 2],
  ['Scalars and vectors', 2],
  ['Motion: speed, velocity and acceleration', 3],
  ["Newton's laws of motion and momentum", 3],
  ['Projectiles and circular motion', 2],
  ['Work, energy and power', 3],
  ['Friction', 1],
  ['Simple machines', 2],
  ['Equilibrium of forces and moments', 2],
  ["Elasticity: Hooke's law and Young's modulus", 1],
  ['Pressure in solids, liquids and gases', 2],
  ["Density, upthrust and Archimedes' principle", 2],
  ['Temperature, heat and thermal expansion', 2],
  ['Gas laws', 2],
  ['Specific heat capacity and latent heat', 2],
  ['Waves and their properties', 3],
  ['Sound waves', 2],
  ['Light: reflection and plane mirrors', 2],
  ['Refraction, lenses and optical instruments', 3],
  ['Electrostatics and capacitors', 2],
  ["Current electricity and Ohm's law", 3],
  ['Electrical energy and power', 2],
  ['Magnetism and electromagnetic induction', 2],
  ['Alternating current circuits', 1],
  ['Atomic and nuclear physics: radioactivity', 2],
  ['Photoelectric effect and modern physics', 1],
  ['Basic electronics: semiconductors and diodes', 1],
];

const CHEMISTRY: T[] = [
  ['Separation of mixtures and purification', 2],
  ['Atomic structure and electronic configuration', 3],
  ['Periodic table and periodicity', 2],
  ['Chemical bonding', 3],
  ['Kinetic theory and gas laws', 2],
  ['Stoichiometry and the mole concept', 3],
  ['Chemical equations and formulae', 2],
  ['Water, hardness of water and solubility', 2],
  ['Air and environmental pollution', 1],
  ['Acids, bases and salts', 3],
  ['Oxidation and reduction (redox)', 3],
  ['Electrolysis', 3],
  ['Energy changes in reactions', 2],
  ['Rates of reaction', 2],
  ['Chemical equilibrium', 2],
  ['Non-metals: hydrogen, oxygen, halogens, nitrogen, sulphur, carbon', 2],
  ['Metals and their compounds', 2],
  ['Extraction of metals', 1],
  ['Organic chemistry: hydrocarbons', 3],
  ['Alkanols, alkanoic acids and esters', 2],
  ['Polymers, fats, soaps and carbohydrates', 1],
  ['Nuclear chemistry and radioactivity', 1],
  ['Qualitative analysis: tests for ions and gases', 2],
  ['Volumetric analysis', 2],
];

const BIOLOGY: T[] = [
  ['Characteristics of living things and classification', 2],
  ['Cell structure and organisation of life', 3],
  ['Cell division: mitosis and meiosis', 2],
  ['Kingdom Monera, Protista and Fungi', 1],
  ['Plant kingdom: diversity and features', 2],
  ['Animal kingdom: invertebrates and vertebrates', 2],
  ['Nutrition in plants: photosynthesis and mineral requirements', 3],
  ['Nutrition in animals and the digestive system', 3],
  ['Transport in plants and animals', 3],
  ['Respiration', 3],
  ['Excretion', 2],
  ['Support and movement: skeletal system', 2],
  ['Reproduction in plants', 2],
  ['Reproduction in animals and humans', 2],
  ['Growth and development', 1],
  ['Nervous coordination and sense organs', 2],
  ['Hormonal coordination in plants and animals', 2],
  ['Ecology: ecosystems, food chains and energy flow', 3],
  ['Population ecology and ecological succession', 2],
  ['Nutrient cycles: carbon, nitrogen and water', 2],
  ['Pollution and conservation of natural resources', 2],
  ['Variation and heredity', 2],
  ["Genetics: Mendel's laws and inheritance", 3],
  ['Evolution: theories and evidence', 2],
  ['Adaptation for survival', 2],
  ['Diseases, parasites and public health', 2],
];

const ECONOMICS: T[] = [
  ['Basic economic concepts: scarcity, choice and opportunity cost', 3],
  ['Economic systems', 2],
  ['Methods of economic analysis and tools', 1],
  ['Theory of demand', 3],
  ['Theory of supply', 3],
  ['Price determination and elasticity', 3],
  ['Theory of consumer behaviour: utility', 2],
  ['Theory of production', 2],
  ['Theory of costs and revenue', 2],
  ['Market structures: perfect competition and monopoly', 3],
  ['Business organisations', 2],
  ['Population and labour market', 2],
  ['National income', 2],
  ['Money, inflation and deflation', 3],
  ['Financial institutions and the Central Bank', 2],
  ['Public finance: taxation and the budget', 2],
  ['Economic growth and development planning', 1],
  ['Agriculture in the Nigerian economy', 2],
  ['Industry and industrialisation', 1],
  ['Natural resources and the petroleum industry', 2],
  ['International trade and balance of payments', 3],
  ['International economic organisations (ECOWAS, IMF, World Bank)', 1],
];

const GOVERNMENT: T[] = [
  ['Basic concepts: power, authority, legitimacy and sovereignty', 3],
  ['Forms of government: democracy, monarchy, oligarchy', 2],
  ['Constitutions and constitutionalism', 3],
  ['Separation of powers and checks and balances', 2],
  ['Organs of government: legislature, executive and judiciary', 3],
  ['Federalism, unitary and confederal systems', 2],
  ['Rule of law and fundamental human rights', 2],
  ['Political parties and pressure groups', 2],
  ['Electoral systems and electoral bodies', 2],
  ['Public opinion and the mass media', 1],
  ['Civil service and public corporations', 2],
  ['Pre-colonial political systems (Hausa-Fulani, Yoruba, Igbo)', 3],
  ['Colonial administration and indirect rule', 2],
  ['Nationalism and constitutional development in Nigeria (1922–1960)', 3],
  ['Nigerian constitutions after independence (1963–1999)', 2],
  ['Military rule in Nigeria', 2],
  ['Local government administration', 2],
  ['Nigerian foreign policy', 2],
  ['International organisations: UN, AU, ECOWAS, Commonwealth, OPEC', 2],
];

const LITERATURE: T[] = [
  ['Literary terms and devices', 3],
  ['Figures of speech', 3],
  ['Drama: features, types and techniques', 2],
  ['Prose: features, types and narrative techniques', 2],
  ['Poetry: features, types and techniques', 2],
  ['African prose: set texts', 2],
  ['Non-African prose: set texts', 2],
  ['African drama: set texts', 2],
  ['Non-African drama: set texts', 2],
  ['African poetry: set poems', 2],
  ['Non-African poetry: set poems', 2],
  ['Shakespearean drama', 2],
  ['Unseen prose passages', 2],
  ['Unseen poetry appreciation', 3],
  ['Literary appreciation: themes, setting and characterisation', 2],
];

const GEOGRAPHY: T[] = [
  ['The earth and the solar system', 2],
  ['Latitude, longitude and time', 3],
  ['Map reading: scale, contours and interpretation', 3],
  ['Rocks and the structure of the earth', 2],
  ['Earth movements: folding, faulting and vulcanicity', 2],
  ['Weathering, mass movement and landforms', 2],
  ['Rivers, glaciation, wind and coastal landforms', 2],
  ['Weather and climate elements', 3],
  ['Climate types and natural vegetation', 2],
  ['Soils', 1],
  ['Environmental hazards and conservation', 2],
  ['Population: distribution, growth and migration', 2],
  ['Settlements: rural and urban', 2],
  ['Transport and communication', 1],
  ['Agriculture and manufacturing industries', 2],
  ['Geography of Nigeria: relief, climate and resources', 3],
  ['Regional geography of West Africa', 1],
  ['Statistical diagrams and GIS basics', 1],
];

const CRS: T[] = [
  ['Creation and the fall of man', 2],
  ["God's covenant with Abraham and the patriarchs", 2],
  ['Moses, the Exodus and the Ten Commandments', 3],
  ['Joshua, the judges and leadership in Israel', 2],
  ['Saul, David and Solomon', 3],
  ['The divided kingdom and the prophets (Elijah, Elisha)', 2],
  ['Prophets of social justice: Amos, Hosea, Isaiah, Jeremiah', 2],
  ['Exile and return: Ezra and Nehemiah', 1],
  ['Birth, baptism and temptation of Jesus', 2],
  ['Teachings of Jesus: Sermon on the Mount and parables', 3],
  ['Miracles of Jesus', 2],
  ['Trial, death and resurrection of Jesus', 3],
  ['The early church and the Holy Spirit', 2],
  ['Missionary journeys of Paul', 2],
  ['Teachings in the Epistles (faith, love, Christian living)', 3],
];

const COMMERCE: T[] = [
  ['Introduction to commerce and its functions', 2],
  ['Occupation and division of labour', 2],
  ['Production and factors of production', 1],
  ['Home trade: retail and wholesale', 3],
  ['Foreign trade and its documents', 2],
  ['Purchase and sale of goods: documents and terms', 2],
  ['Business units: sole trader, partnership, companies', 3],
  ['Cooperative societies and public enterprises', 2],
  ['Money, banking and other financial institutions', 3],
  ['Stock exchange and capital market', 2],
  ['Insurance', 3],
  ['Transport', 2],
  ['Communication and ICT in business', 2],
  ['Advertising and marketing', 2],
  ['Consumer protection', 1],
  ['Warehousing', 1],
  ['Tourism and trade associations', 1],
];

const ACCOUNTING: T[] = [
  ['Nature and scope of accounting', 1],
  ['Source documents and books of original entry', 2],
  ['Double-entry principle and the ledger', 3],
  ['Cash book and petty cash book', 3],
  ['Bank reconciliation statement', 3],
  ['Trial balance and correction of errors', 3],
  ['Final accounts of a sole trader', 3],
  ['Adjustments: accruals, prepayments, bad debts', 2],
  ['Depreciation of fixed assets', 2],
  ['Control accounts', 2],
  ['Incomplete records and single entry', 2],
  ['Manufacturing accounts', 2],
  ['Partnership accounts', 2],
  ['Company accounts', 2],
  ['Non-profit making organisations', 2],
  ['Departmental and branch accounts', 1],
  ['Public sector accounting', 1],
  ['Interpretation of accounts: ratios', 1],
];

const AGRIC: T[] = [
  ['Meaning and importance of agriculture', 1],
  ['Agricultural ecology and soil formation', 2],
  ['Soil fertility, fertilisers and manures', 3],
  ['Land preparation, farm tools and mechanisation', 2],
  ['Crop production: cereals, legumes, tubers', 3],
  ['Crop improvement, pests and diseases of crops', 2],
  ['Weeds and their control', 1],
  ['Forestry and agroforestry', 1],
  ['Animal production: types and management', 3],
  ['Animal nutrition', 2],
  ['Animal reproduction and improvement', 2],
  ['Livestock pests and diseases', 2],
  ['Fisheries and aquaculture', 1],
  ['Agricultural economics: farm management and records', 2],
  ['Agricultural marketing and finance', 2],
  ['Agricultural extension', 1],
  ['Irrigation and drainage', 1],
];

const USE_OF_ENGLISH_JAMB: T[] = [
  ['Comprehension passages', 3],
  ['Summary', 2],
  ['Lexis: synonyms', 3],
  ['Lexis: antonyms', 3],
  ['Idioms and idiomatic expressions', 2],
  ['Structure: concord and agreement', 3],
  ['Structure: tenses and verb forms', 2],
  ['Structure: pronouns and prepositions', 2],
  ['Sentence completion: vocabulary in context', 3],
  ['Clauses, phrases and sentence types', 2],
  ['Question tags and punctuation', 1],
  ['Oral forms: vowel sounds', 2],
  ['Oral forms: consonant sounds', 2],
  ['Oral forms: word stress and emphatic stress', 2],
  ['Rhymes', 1],
];

const ENGLISH_WAEC: T[] = [
  ['Essay writing: narrative and descriptive', 2],
  ['Formal and informal letter writing', 3],
  ['Speech, article and report writing', 2],
  ['Comprehension passages', 3],
  ['Summary writing', 3],
  ['Lexis: synonyms and antonyms', 3],
  ['Idioms and figurative expressions', 2],
  ['Structure: concord and agreement', 3],
  ['Structure: tenses, verbs and modals', 2],
  ['Parts of speech and their functions', 2],
  ['Clauses and phrases: identification and function', 2],
  ['Sentence completion: vocabulary in context', 3],
  ['Punctuation and spelling', 1],
  ['Oral English: vowel sounds', 2],
  ['Oral English: consonant sounds', 2],
  ['Oral English: stress and intonation', 2],
  ['Rhymes and homophones', 1],
];

interface SubjectDef {
  jamb?: string;
  waec?: string;
  topics: T[];
}

/** Subject names differ slightly between JAMB and WAEC. */
const SUBJECTS: SubjectDef[] = [
  { jamb: 'Use of English', topics: USE_OF_ENGLISH_JAMB },
  { waec: 'English Language', topics: ENGLISH_WAEC },
  { jamb: 'Mathematics', waec: 'Mathematics', topics: MATHEMATICS },
  { jamb: 'Physics', waec: 'Physics', topics: PHYSICS },
  { jamb: 'Chemistry', waec: 'Chemistry', topics: CHEMISTRY },
  { jamb: 'Biology', waec: 'Biology', topics: BIOLOGY },
  { jamb: 'Economics', waec: 'Economics', topics: ECONOMICS },
  { jamb: 'Government', waec: 'Government', topics: GOVERNMENT },
  { jamb: 'Literature in English', waec: 'Literature in English', topics: LITERATURE },
  { jamb: 'Geography', waec: 'Geography', topics: GEOGRAPHY },
  { jamb: 'Christian Religious Studies', waec: 'Christian Religious Studies', topics: CRS },
  { jamb: 'Commerce', waec: 'Commerce', topics: COMMERCE },
  { jamb: 'Principles of Accounts', waec: 'Financial Accounting', topics: ACCOUNTING },
  { jamb: 'Agricultural Science', waec: 'Agricultural Science', topics: AGRIC },
];

export interface SeedTopic {
  examCode: string;
  subject: string;
  topic: string;
  orderIndex: number;
  weight: number;
}

/** Every seeded row, for all exams that use a fixed syllabus. */
export function syllabusSeedRows(): SeedTopic[] {
  const rows: SeedTopic[] = [];
  for (const exam of EXAMS) {
    if (exam.syllabusFrom === 'AI') continue;
    for (const def of SUBJECTS) {
      const subject = exam.syllabusFrom === 'JAMB' ? def.jamb : def.waec;
      if (!subject) continue;
      def.topics.forEach(([topic, weight], i) =>
        rows.push({ examCode: exam.code, subject, topic, orderIndex: i, weight }),
      );
    }
  }
  return rows;
}
