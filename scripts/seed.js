// Usage: npm run seed   (seeds the roster if the members table is empty)
const db = require('../server/src/db');
const { seedRoster } = require('../server/src/seed');
(async () => { await db.init(); console.log(await seedRoster()); process.exit(0); })();
