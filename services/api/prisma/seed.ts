import { seedFixtures } from "./fixtures.js";

await seedFixtures(process.env.SEED_DATABASE_URL);
console.log("Synthetic identity fixtures are ready.");
