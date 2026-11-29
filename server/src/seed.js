// ARC OS roster seed — 2026/27, KLE Technological University.
// Roles (agreed with Lax):
//   Lakshmi Saunshi — sole Super Admin, rank 1, above everyone.
//   Chidanand Karennavar — Second Admin, rank 2.
//   Dr Rakesh Tapaskar — Faculty. Prajwal — Mentor.
//   5th-sem members — Domain Leads. 3rd-sem members — Members.
//   Control Systems has NO 5th-sem lead: lead is honestly "Not decided".
// No passwords are seeded here. Passwords are set only via the one-time
// setup code (Lax, first) and one-time temporary passwords issued by Lax.
const db = require('./db');

const ROSTER = [
  // name, username, domain, semester, role, rank, github, photo
  ['Lakshmi Saunshi', 'lakshmi-saunshi', 'Drones and Autonomous Navigation', '5th sem', 'super_admin', 1, 'Sophon-001', '/assets/photos/lakshmi-saunshi.png'],
  ['Chidanand Karennavar', 'chidanand-karennavar', 'Perception', '5th sem', 'admin', 2, 'Chidanand26', '/assets/photos/chidanand-karennavar.png'],
  ['Dr Rakesh Tapaskar', 'rakesh-tapaskar', 'Faculty', 'Faculty', 'faculty', 3, null, '/assets/photos/rakesh-tapaskar.png'],
  ['Prajwal', 'prajwal', 'Faculty', 'Faculty', 'mentor', 4, null, '/assets/photos/prajwal.png'],
  ['Shlok Vengurlekar', 'shlok-vengurlekar', 'ROS, Simulation and Digital Twin', '5th sem', 'lead', 5, null, null],
  ['Srushti Joshi', 'srushti-joshi', 'AI and ML', '5th sem', 'lead', 5, null, '/assets/photos/srushti-joshi.png'],
  ['Sujal Kamble', 'sujal-kamble', 'Drones and Autonomous Navigation', '5th sem', 'lead', 5, null, null],
  ['Amogh Betageri', 'amogh-betageri', 'Drones and Autonomous Navigation', '5th sem', 'lead', 5, null, null],
  ['Srija', 'srija', 'Electronics and Embedded Systems', '5th sem', 'lead', 5, null, null],
  ['Farha Kundagol', 'farha-kundagol', 'Mechanical Design and CAD', '5th sem', 'lead', 5, null, '/assets/photos/farha-kundagol.png'],
  ['Pavanashree Kamat', 'pavanashree-kamat', 'Electronics and Embedded Systems', '5th sem', 'lead', 5, null, null],
  ['Soumya G', 'soumya-g', 'ROS, Simulation and Digital Twin', '5th sem', 'lead', 5, null, null],
  ['Gajanan P', 'gajanan-p', 'Mechanical Design and CAD', '5th sem', 'lead', 5, null, null],
  ['Nisha', 'nisha', 'Mechanical Design and CAD', '5th sem', 'lead', 5, null, null],
  ['Mrutyunjay H', 'mrutyunjay-h', 'Electronics and Embedded Systems', '3rd sem', 'member', 6, null, null],
  ['Prithvi K', 'prithvi-k', 'Control Systems and Mechatronics', '3rd sem', 'member', 6, null, null],
  ['Anurag P', 'anurag-p', 'Perception', '3rd sem', 'member', 6, null, null],
  ['Sampoorna K', 'sampoorna-k', 'Control Systems and Mechatronics', '3rd sem', 'member', 6, null, null],
  ['Supriya B', 'supriya-b', 'AI and ML', '3rd sem', 'member', 6, null, null],
  ['Adarsh K', 'adarsh-k', 'Mechanical Design and CAD', '3rd sem', 'member', 6, null, null],
];

const DOMAINS = [
  'Mechanical Design and CAD',
  'Electronics and Embedded Systems',
  'Control Systems and Mechatronics',
  'Perception',
  'AI and ML',
  'ROS, Simulation and Digital Twin',
  'Drones and Autonomous Navigation',
];

async function seedRoster() {
  const existing = await db.get('SELECT COUNT(*) AS c FROM members');
  if (existing && Number(existing.c) > 0) return { seeded: false, count: Number(existing.c) };
  for (const [name, username, domain, semester, role, rank, github, photo] of ROSTER) {
    const lead = role === 'member'
      ? (ROSTER.find((r) => r[2] === domain && r[4] === 'lead') || [null])[0]
      : null;
    const r = await db.query(
      `INSERT INTO members (name, username, domain, semester, role, rank, github_username, photo, lead_name, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [name, username, domain, semester, role, rank, github, photo, lead, db.nowIso()]
    );
    const id = r.rows[0] ? r.rows[0].id : r.insertId;
    await db.query('INSERT INTO accounts (member_id, password_hash, must_change) VALUES ($1, NULL, 0)', [id]);
  }
  // Starter lab resources (no fictional stock — inventory starts empty).
  for (const [name, kind, location] of [
    ['Oscilloscope', 'Lab equipment', 'Electronics Lab'],
    ['3D Printer', 'Lab equipment', 'Mechanical Lab'],
    ['LiDAR Unit', 'Sensor', 'Perception Lab'],
    ['Drone Test Area', 'Testing area', 'ARC Lab'],
    ['Soldering Station', 'Tool', 'Electronics Lab'],
  ]) {
    await db.query('INSERT INTO resources (name, kind, location, status) VALUES ($1,$2,$3,$4)', [name, kind, location, 'Available']);
  }
  return { seeded: true, count: ROSTER.length };
}

module.exports = { ROSTER, DOMAINS, seedRoster };
