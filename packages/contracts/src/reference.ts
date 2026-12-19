/**
 * Reference data shared by every service and the seed: the fictional state's 30 districts and
 * 40 recruiting departments. Fictional names only.
 */
const districtNames = [
  'Amaravati Nagar', 'Bhadragiri', 'Chandrapura', 'Devanahalli', 'Ekamra', 'Gandhavati', 'Haripura', 'Indravati',
  'Jayapura', 'Kanakagiri', 'Lakshmipura', 'Manjunagar', 'Nandigiri', 'Ottur', 'Pavagiri', 'Ramapura',
  'Saptagiri', 'Tungabhadra', 'Udayagiri', 'Vasantapura', 'Venkatagiri', 'Yadugiri', 'Arunagiri', 'Bhimapura',
  'Champavati', 'Dharmapuri', 'Gokulam', 'Hemavati', 'Kaveripura', 'Malapura',
];

export const districts = districtNames.map((name, i) => ({ code: `DT${String(i + 1).padStart(2, '0')}`, name }));
export const districtCodes = districts.map((d) => d.code);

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
export const departmentIds = departments.map((d) => d.id);
