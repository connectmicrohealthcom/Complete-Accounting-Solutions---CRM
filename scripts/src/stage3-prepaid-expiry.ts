import { pool } from "@workspace/db";
import { runSalonPrepaidExpiry } from "../../artifacts/api-server/src/services/accounting-prepaid-movements";

try {
  const result = await runSalonPrepaidExpiry();
  console.log(JSON.stringify(result));
  if (result.deferred.length) process.exitCode = 1;
} finally {
  await pool.end();
}
