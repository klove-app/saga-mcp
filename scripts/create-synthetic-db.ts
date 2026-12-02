/** npm run fixture:create — (re)creates the synthetic test database. */
import { createSyntheticDb, targetFromEnv } from './synthetic.js';

const t = targetFromEnv();
createSyntheticDb(t)
  .then(() => console.log(`Synthetic SAGA-shaped database created at ${t.host}:${t.database}`))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
