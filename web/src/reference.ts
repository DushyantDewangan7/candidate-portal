/**
 * Reference data, copied from packages/contracts/src/reference.ts and upcasters.ts (the web app
 * does not import from packages). Fictional names only.
 */
const districtNames = [
  'Amaravati Nagar', 'Bhadragiri', 'Chandrapura', 'Devanahalli', 'Ekamra', 'Gandhavati', 'Haripura', 'Indravati',
  'Jayapura', 'Kanakagiri', 'Lakshmipura', 'Manjunagar', 'Nandigiri', 'Ottur', 'Pavagiri', 'Ramapura',
  'Saptagiri', 'Tungabhadra', 'Udayagiri', 'Vasantapura', 'Venkatagiri', 'Yadugiri', 'Arunagiri', 'Bhimapura',
  'Champavati', 'Dharmapuri', 'Gokulam', 'Hemavati', 'Kaveripura', 'Malapura',
];

export const districts = districtNames.map((name, i) => ({ code: `DT${String(i + 1).padStart(2, '0')}`, name }));

const deptNames = [
  'Revenue', 'Home', 'Health and Family Welfare', 'School Education', 'Higher Education', 'Agriculture', 'Horticulture',
  'Forest', 'Public Works', 'Water Resources', 'Rural Development', 'Urban Development', 'Transport', 'Energy',
  'Commerce and Industries', 'Labour', 'Social Welfare', 'Women and Child Development', 'Food and Civil Supplies',
  'Cooperation', 'Fisheries', 'Animal Husbandry', 'Tourism', 'Information', 'Law', 'Finance', 'Planning',
  'Personnel and Administrative Reforms', 'Excise', 'Registration and Stamps', 'Treasuries', 'Mines and Geology',
  'Sericulture', 'Minority Welfare', 'Backward Classes Welfare', 'Tribal Welfare', 'Youth Empowerment and Sports',
  'Kannada and Culture', 'Archives', 'Statistics',
];

export const departments = deptNames.map((name, i) => ({ id: `DEP${String(i + 1).padStart(2, '0')}`, name: `${name} Department` }));

export const shifts: Record<string, { date: string; start: string; end: string }> = {
  S1: { date: '2026-12-12', start: '09:00', end: '11:30' },
  S2: { date: '2026-12-12', start: '14:00', end: '16:30' },
  S3: { date: '2026-12-13', start: '09:00', end: '11:30' },
};
export const shiftIds = Object.keys(shifts);

export const QUESTIONS = 150;
export const EXAM_FEE = 500;
export const OBJECTION_FEE = 100;

export function districtName(code: unknown): string {
  const d = districts.find((x) => x.code === code);
  return d ? d.name : String(code ?? '—');
}

export function departmentName(id: unknown): string {
  const d = departments.find((x) => x.id === id);
  return d ? d.name : String(id ?? '—');
}

export function shiftText(id: unknown): string {
  const s = shifts[String(id)];
  if (!s) return String(id ?? '—');
  const date = new Date(`${s.date}T00:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  return `${String(id).replace(/^S/, '')} · ${date}, ${s.start}–${s.end}`;
}

export function reportingTime(id: unknown): string {
  const s = shifts[String(id)];
  if (!s) return '—';
  const [h, m] = s.start.split(':').map(Number);
  return `${String(h - 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
