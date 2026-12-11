export {};

const [organizationSlug, ids, mode = "--preview", ...extras] = process.argv.slice(2);
if (!organizationSlug || !ids || !["--preview", "--apply"].includes(mode) || extras.length ||
    (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "development")) {
  throw new Error("In a test or development database, pass an organization slug and comma-separated appointment IDs, then --preview or --apply.");
}
const { pool } = await import("@workspace/db");
try {
  const { rehearseAppointmentTransfer } = await import("./stage4-appointment-migration");
  const result = await rehearseAppointmentTransfer({
    organizationSlug, appointmentIds: ids.split(",").map(Number), mode: mode === "--apply" ? "apply" : "preview",
  });
  console.log(JSON.stringify(result));
  if (mode === "--apply" && !result.canApply) process.exitCode = 1;
} finally {
  await pool.end();
}
