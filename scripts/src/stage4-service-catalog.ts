export {};

const [organizationSlug, ids, mode = "--preview", ...extras] = process.argv.slice(2);
if (!organizationSlug || !ids || !["--preview", "--apply"].includes(mode) || extras.length ||
    (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "development")) {
  throw new Error("In a test or development database, pass an organization slug and comma-separated service IDs, then --preview or --apply.");
}
const { pool } = await import("@workspace/db");
try {
  const { rehearseServiceCatalogTransfer } = await import("./stage4-catalog-migration");
  console.log(JSON.stringify(await rehearseServiceCatalogTransfer({
    organizationSlug, serviceIds: ids.split(",").map(Number), mode: mode === "--apply" ? "apply" : "preview",
  })));
} finally {
  await pool.end();
}
