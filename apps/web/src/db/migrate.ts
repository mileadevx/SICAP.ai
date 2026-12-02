import { migrate } from "drizzle-orm/libsql/migrator";

import { db } from "./schema";

migrate(db, { migrationsFolder: "./src/db/migrations" })
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
