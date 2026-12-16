// One-off script (not part of the server) that runs the three anomaly
// queries from NOTES.md against the live staging.flat_sales table, to
// prove each anomaly is real on this data, not just a theoretical claim.
import { Client } from "pg";

async function main() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  client.on("error", (err) => console.error("Postgres client error:", err));
  await client.connect();

  try {
    console.log("--- Update anomaly: Ali Traders' city ---");
    const update = await client.query(
      "SELECT DISTINCT customer_city FROM staging.flat_sales WHERE customer_name = $1 ORDER BY customer_city",
      ["Ali Traders"],
    );
    console.table(update.rows);

    console.log("\n--- Insert anomaly: adding a new product with no order yet ---");
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO staging.flat_sales (product_name, product_category, unit_price)
         VALUES ($1, $2, $3)`,
        ["Label Printer", "Electrical", 3200.0],
      );
      console.log("(unexpectedly succeeded)");
    } catch (err) {
      console.log("Rejected, as expected:", (err as Error).message);
    } finally {
      await client.query("ROLLBACK");
    }

    console.log("\n--- Delete anomaly: removing Sukkur Traders' only order line ---");
    await client.query("BEGIN");
    const before = await client.query(
      "SELECT count(*)::int AS rows FROM staging.flat_sales WHERE customer_name = $1",
      ["Sukkur Traders"],
    );
    console.log("Rows before delete:", before.rows[0].rows);
    await client.query("DELETE FROM staging.flat_sales WHERE customer_name = $1", [
      "Sukkur Traders",
    ]);
    const after = await client.query(
      "SELECT count(*)::int AS rows FROM staging.flat_sales WHERE customer_name = $1",
      ["Sukkur Traders"],
    );
    console.log("Rows after delete:", after.rows[0].rows, "(all record of the customer is gone)");
    await client.query("ROLLBACK"); // don't actually keep the delete
    console.log("(rolled back, so the demo data is unchanged for the next migration)");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
