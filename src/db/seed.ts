import { fileURLToPath } from 'node:url';
import { getDb, closeDb } from '../shared/db.js';
import {
  users,
  applications,
  districts,
  centres,
  shifts,
  centreShifts,
  answerKeys,
  departments,
  systemClock,
} from './schema.js';
import { hashPassword } from '../shared/security.js';
import { putObject } from '../shared/storage.js';
import { config } from '../shared/config.js';
import { count } from 'drizzle-orm';

const DISTRICT_NAMES = [
  'Saptagiri Central', 'Tirumala North', 'Godavari East', 'Godavari West', 'Krishna Delta',
  'Guntur Plains', 'Prakasam Coast', 'Nellore South', 'Kurnool Ridge', 'Anantapur Drylands',
  'Kadapa Valley', 'Chittoor Hills', 'Visakha Port', 'Vizianagaram Fort', 'Srikakulam Bay',
  'Nagarjuna Basin', 'Amaravati Capital', 'Machilipatnam Coast', 'Rajahmundry Bridge', 'Kakinada Dock',
  'Eluru Canal', 'Ongole Granite', 'Tirupati Temple', 'Nandyal Forest', 'Adoni Textile',
  'Proddatur Mines', 'Hindupur Silk', 'Bhimavaram Aqua', 'Tenali Cultural', 'Palnadu Upland',
];

/**
 * Generates deterministic demo data for Saptagiri State Recruitment Board:
 * - 30 districts
 * - 450 centres (15 per district, capacities 200..1200) -> 1,350 centre-shift buckets
 * - 3 shifts across 2 days (150 questions each)
 * - 40 recruiting departments (3,200 total vacancies)
 * - 7 role demo logins + 12 initial sample candidates ready for end-to-end testing
 */
export async function seedDatabase(options?: { compact?: boolean }): Promise<void> {
  const db = await getDb();
  const [{ value: existingDistricts }] = await db.select({ value: count() }).from(districts);
  if (existingDistricts > 0) {
    console.log('[Seed] Database already seeded; skipping.');
    return;
  }

  // 1. Seed System Clock (publication set 1 hour ahead by default; controllable via admin clock API)
  const publishAt = new Date(Date.now() + 3600_000).toISOString();
  await db
    .insert(systemClock)
    .values({
      id: 1,
      overrideNowIso: null,
      resultsPublishAtIso: publishAt,
      activeRevision: 0,
    })
    .onConflictDoNothing();

  // 2. Seed 30 Districts
  const districtRows = DISTRICT_NAMES.map((name, i) => ({
    code: `DIST-${String(i + 1).padStart(2, '0')}`,
    name,
  }));
  await db.insert(districts).values(districtRows);

  // 3. Seed 3 Shifts
  const shiftRows = [
    { code: 'SHIFT_1', name: 'Day 1 Morning (09:30 - 12:00)', examDate: '2026-12-12', questionCount: 150 },
    { code: 'SHIFT_2', name: 'Day 1 Afternoon (14:30 - 17:00)', examDate: '2026-12-12', questionCount: 150 },
    { code: 'SHIFT_3', name: 'Day 2 Morning (09:30 - 12:00)', examDate: '2026-12-13', questionCount: 150 },
  ];
  await db.insert(shifts).values(shiftRows);

  // 4. Seed 450 Centres (or 30 in compact mode) & 3 shift slots per centre
  const centresPerDistrict = options?.compact ? 2 : 15;
  const centreValues: {
    districtCode: string;
    code: string;
    name: string;
    totalCapacity: number;
    groundFloorCapacity: number;
    status: string;
  }[] = [];

  for (let d = 0; d < districtRows.length; d++) {
    for (let c = 0; c < centresPerDistrict; c++) {
      const cap = 200 + ((d * 7 + c * 13) % 11) * 100; // 200 to 1200 seats
      const gfCap = Math.max(20, Math.floor(cap * 0.25));
      centreValues.push({
        districtCode: districtRows[d].code,
        code: `CTR-${String(d + 1).padStart(2, '0')}-${String(c + 1).padStart(2, '0')}`,
        name: `${districtRows[d].name} Govt College ${c + 1}`,
        totalCapacity: cap,
        groundFloorCapacity: gfCap,
        status: 'ACTIVE',
      });
    }
  }
  const insertedCentres = await db.insert(centres).values(centreValues).returning();

  const csValues: {
    centreId: number;
    shiftCode: string;
    totalCapacity: number;
    groundFloorCapacity: number;
  }[] = [];
  for (const ctr of insertedCentres) {
    for (const s of shiftRows) {
      csValues.push({
        centreId: ctr.id,
        shiftCode: s.code,
        totalCapacity: ctr.totalCapacity,
        groundFloorCapacity: ctr.groundFloorCapacity,
      });
    }
  }
  // Batch insert centreShifts
  for (let i = 0; i < csValues.length; i += 500) {
    await db.insert(centreShifts).values(csValues.slice(i, i + 500));
  }

  // 5. Seed 40 Recruiting Departments (totalling 3,200 vacancies = 80 each)
  const deptNames = [
    'Revenue & Land Records', 'State Treasury & Accounts', 'Public Works Engineering',
    'Rural Development', 'Municipal Administration', 'School Education Board',
    'Higher Technical Education', 'Public Health & Family Welfare', 'Transport Authority',
    'Agriculture & Cooperation', 'Water Resources & Irrigation', 'Forest & Environment',
    'Home & Civil Defence', 'Labour & Employment', 'Social Welfare Directorate',
    'Tribal Welfare', 'Backward Classes Welfare', 'Women & Child Development',
    'Commercial Taxes', 'Registration & Stamps', 'Excise & Prohibition',
    'Mines & Geology', 'Industries & Commerce', 'Information Technology & eGov',
    'Energy & Grid Operations', 'Food & Civil Supplies', 'Fisheries & Aquaculture',
    'Animal Husbandry', 'Horticulture & Sericulture', 'Panchayat Raj Audit',
    'Co-operative Societies', 'Youth Services & Sports', 'Tourism & Heritage',
    'Printing & Stationery', 'Legal Metrology', 'Fire & Disaster Response',
    'State Vigilance Commission', 'Election Secretariat', 'Statistical Directorate',
    'State Archives & Gazette',
  ];
  const deptValues = deptNames.map((name, i) => ({
    code: `DEPT-${String(i + 1).padStart(2, '0')}`,
    name,
    postTitle: i % 2 === 0 ? 'Junior Executive Officer' : 'Assistant Section Officer',
    vacancies: 80,
    webhookUrl: `${config.urls.simulators}/sim/department/DEPT-${String(i + 1).padStart(2, '0')}/webhook`,
    webhookSecret: `dept-secret-${String(i + 1).padStart(2, '0')}`,
  }));
  await db.insert(departments).values(deptValues);

  // 6. Seed Provisional Answer Keys (v1) for all 3 shifts (150 questions each)
  const opts = ['A', 'B', 'C', 'D'];
  for (const s of shiftRows) {
    const answers: Record<string, string[]> = {};
    for (let q = 1; q <= 150; q++) {
      answers[String(q)] = [opts[(q + s.code.charCodeAt(6)) % 4]];
    }
    await db.insert(answerKeys).values({
      shiftCode: s.code,
      version: 1,
      stage: 'PROVISIONAL',
      answers,
      droppedQuestions: [],
      changedQuestions: [],
    });
  }

  // 7. Seed Demo Users for every Role + 12 Sample Candidates
  const demoPassHash = hashPassword('Pariksha@2026');
  const staffUsers = [
    { email: 'controller@ssrb.gov.in', role: 'CONTROLLER', fullName: 'Dr. Raghava Rao (Controller)', dob: '1972-04-12', phone: '+919848000001' },
    { email: 'finance@ssrb.gov.in', role: 'FINANCE', fullName: 'Meera Krishnan (Finance Officer)', dob: '1978-08-22', phone: '+919848000002' },
    { email: 'scanner@ssrb.gov.in', role: 'SCANNER', fullName: 'Kiran Verma (District Hub Lead)', dob: '1985-11-03', phone: '+919848000003' },
    { email: 'expert@ssrb.gov.in', role: 'EXPERT', fullName: 'Prof. S. Narayanan (Subject Expert)', dob: '1969-01-19', phone: '+919848000004' },
    { email: 'helpdesk@ssrb.gov.in', role: 'HELPDESK', fullName: 'Ananya Sharma (Helpdesk Officer)', dob: '1991-06-15', phone: '+919848000005' },
    { email: 'dept01@ssrb.gov.in', role: 'DEPARTMENT', fullName: 'Revenue Department Nodal Officer', dob: '1980-02-28', phone: '+919848000006', departmentId: 1 },
  ];
  await db.insert(users).values(
    staffUsers.map((u) => ({
      ...u,
      passwordHash: demoPassHash,
    }))
  );

  // Sample photo SVG stored in MinIO/S3
  const samplePhotoSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="200"><rect width="160" height="200" fill="#e8e2d9"/><circle cx="80" cy="70" r="34" fill="#3a332e"/><rect x="36" y="114" width="88" height="66" rx="22" fill="#3a332e"/><text x="80" y="192" font-size="11" text-anchor="middle" fill="#1f1b18">SSRB PHOTO</text></svg>`;
  await putObject('photos/sample-v1.svg', samplePhotoSvg, 'image/svg+xml');

  const candidateNames = [
    'Aarav Reddy', 'Divya Lakshmi', 'Karthikeya Naidu', 'Sneha Patel',
    'Vikramaditya Joshi', 'Pooja Deshmukh', 'Harsha Vardhan', 'Nandini Iyer',
    'Siddharth Menon', 'Kavya Choudhary', 'Pranav Kulkarni', 'Roshni Banu',
  ];

  for (let i = 0; i < candidateNames.length; i++) {
    const email = i === 0 ? 'candidate@ssrb.gov.in' : `candidate${i + 1}@ssrb.gov.in`;
    const [u] = await db
      .insert(users)
      .values({
        email,
        role: 'CANDIDATE',
        fullName: candidateNames[i],
        passwordHash: demoPassHash,
        dob: `199${i % 9}-0${(i % 9) + 1}-${10 + i}`,
        phone: `+91984900${String(1000 + i)}`,
      })
      .returning();

    const rollNumber = `SSRB26-${String(100001 + i)}`;
    const d1 = districtRows[i % 5].code;
    const d2 = districtRows[(i + 1) % 5].code;
    const d3 = districtRows[(i + 2) % 5].code;

    await db.insert(applications).values({
      userId: u.id,
      rollNumber,
      districtPref1: d1,
      districtPref2: d2,
      districtPref3: d3,
      feeWaiver: i % 4 === 3,
      needsGroundFloor: i % 3 === 1,
      needsScribe: i === 4,
      photoKey: 'photos/sample-v1.svg',
      photoVersion: 1,
      feeStatus: i % 4 === 3 ? 'WAIVED' : i < 10 ? 'PAID' : 'UNPAID',
      status: i < 10 || i % 4 === 3 ? 'CONFIRMED' : 'SUBMITTED',
    });
  }

  console.log(
    `[Seed] Seeded ${districtRows.length} districts, ${insertedCentres.length} centres, ${deptValues.length} departments, 3 shift keys, 6 staff logins, and ${candidateNames.length} candidates.`
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  seedDatabase()
    .then(async () => {
      await closeDb();
    })
    .catch(async (err) => {
      console.error('[Seed] Failed:', err);
      await closeDb();
      process.exit(1);
    });
}
