/**
 * Moves the two seeded demo datasets forward in time so their newest row is
 * today; otherwise the dashboard's default "Last 30 Days" opens empty.
 *
 * Unlike db:seed it deletes nothing and touches nothing else, so it is safe on
 * the live demo and can be run again whenever the data has aged.
 *
 * Run: npm run demo:refresh   (uses DATABASE_URL)
 */
import { pool } from '../src/lib/db'

const DEMO_ORG_SLUG = 'acme-analytics'
const DEMO_DATASETS = ['Q3 Enterprise Sales Performance.csv', 'Fall Omnichannel Campaign ROI.csv']

export async function refreshDemoData() {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // FOR UPDATE: a second run at the same time waits, then finds nothing to move.
    const { rows: datasets } = await client.query<{ id: string; name: string }>(
      `SELECT d.id, d.name FROM "Dataset" d
       JOIN "Organization" o ON o.id = d."organizationId"
       WHERE o.slug = $1 AND d.name = ANY($2) AND d.status = 'COMPLETED'
       ORDER BY d.id FOR UPDATE OF d`,
      [DEMO_ORG_SLUG, DEMO_DATASETS]
    )
    if (datasets.length === 0) throw new Error('No demo datasets found in this database. Run "npm run db:seed" first.')

    for (const { id, name } of datasets) {
      const { rows } = await client.query<{ days: number | null }>(
        `SELECT (now() AT TIME ZONE 'UTC')::date - max(date)::date AS days FROM "DataPoint" WHERE "datasetId" = $1`,
        [id]
      )
      const days = rows[0].days ?? 0
      if (days > 0) {
        await client.query(`UPDATE "DataPoint" SET date = date + $2 * interval '1 day' WHERE "datasetId" = $1`, [id, days])
        // Two steps: a single shift could collide with a not-yet-moved row on
        // the unique (datasetId, date, category) index.
        const farAway = 100_000
        await client.query(`UPDATE "DailyRollup" SET date = date + $2::int WHERE "datasetId" = $1`, [id, days + farAway])
        await client.query(`UPDATE "DailyRollup" SET date = date - $2::int WHERE "datasetId" = $1`, [id, farAway])
      }
      console.log(days > 0 ? `✅ ${name}: moved forward ${days} days` : `✅ ${name}: already current`)
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

if (process.argv[1]?.includes('refresh-demo-data')) {
  refreshDemoData()
    .then(() => pool.end())
    .catch((err) => {
      console.error('❌ Demo refresh failed:', err)
      process.exit(1)
    })
}
