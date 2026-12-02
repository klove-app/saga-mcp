/**
 * Child process for the "failed attach" regression test in integration.test.ts. It attaches to a database that
 * does not exist, expects the error, and then simply ends. If the driver left a socket or a reconnect behind,
 * the process would never end on its own, and the test kills it after a timeout and fails.
 */
import { attachClosingOnError } from '../src/db.js';

const [host, port, database, user] = process.argv.slice(2);
try {
  await attachClosingOnError({ host, port: Number(port), database, user, password: process.env.SAGA_TEST_FB_PASSWORD });
  console.error('attach unexpectedly succeeded');
  process.exitCode = 2;
} catch {
  console.log('attach failed as expected');
}
