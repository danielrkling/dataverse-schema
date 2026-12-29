import {
  DataverseClient,
  DataverseTable,
  choice,
  date,
  file,
  image,
  lookup,
  number,
  primaryKey,
  string,
} from "../../../src"
import { DataverseProvisionClient, planProvision, provision, publishTables } from "../../../src/provision"
import { Suite } from "../harness/runner"
import { assert, assertEquals, skip } from "../harness/assert"

/*
 * Opt-in live-org suite for `dataverse-schema/provision`.
 *
 * Unlike the data suites, this one changes METADATA: it creates a uniquely
 * named custom table, then deletes it in `teardown`. That is why it only runs
 * when explicitly enabled:
 *
 *   window.__DV_TEST_CONFIG__ = { allowProvisioning: true }
 *   // or: ?suites=provision&provision=1
 *
 * Requires System Customizer or System Administrator in the target org.
 */

const RUN_SUFFIX = Date.now().toString(36)
const LOGICAL_NAME = `nnsyc200_prov${RUN_SUFFIX}`
// Dataverse appends "s" to derive the entity set for a name ending in a letter/digit.
const ENTITY_SET_NAME = `${LOGICAL_NAME}s`
const PRIMARY_NAME = `${LOGICAL_NAME}_name`
const LOOKUP_NAME = `${LOGICAL_NAME}_accountid`
const COUNT_NAME = `${LOGICAL_NAME}_count`

function buildTable(client: DataverseClient): DataverseTable<any> {
  const Account = new DataverseTable({
    client,
    entitySetName: "accounts",
    logicalName: "account",
    fields: {
      id: primaryKey("accountid"),
      name: string("name"),
    },
  })

  return new DataverseTable({
    client,
    entitySetName: ENTITY_SET_NAME,
    logicalName: LOGICAL_NAME,
    displayName: `Provision test ${RUN_SUFFIX}`,
    displayCollectionName: `Provision tests ${RUN_SUFFIX}`,
    description: "Temporary table created by the browser provision suite",
    primaryName: "name",
    fields: {
      id: primaryKey(`${LOGICAL_NAME}id`),
      name: string(PRIMARY_NAME, { maxLength: 120, displayName: "Name" }),
      text: string(`${LOGICAL_NAME}_text`, { maxLength: 400, displayName: "Text" }),
      count: number(COUNT_NAME, { columnType: "integer", displayName: "Count" }),
      due: date(`${LOGICAL_NAME}_due`, { displayName: "Due" }),
      status: choice(`${LOGICAL_NAME}_status`, { 100000000: "Active", 100000001: "Closed" }),
      account: lookup(LOOKUP_NAME, () => Account, { displayName: "Account" }),
      document: file(`${LOGICAL_NAME}_document`, { maxSizeInKB: 1024, displayName: "Document" }),
      photo: image(`${LOGICAL_NAME}_photo`, { maxSizeInKB: 1024, displayName: "Photo" }),
    },
  })
}

function requireOptIn(ctx: { cfg: { allowProvisioning?: boolean } }): void {
  if (ctx.cfg.allowProvisioning !== true) {
    skip(
      "Opt-in metadata suite. Set window.__DV_TEST_CONFIG__.allowProvisioning = true (or add ?provision=1). " +
        "It creates and deletes a uniquely named custom table.",
    )
  }
}

export const provisionSuite: Suite = {
  name: "provision",
  title: "Metadata provisioning",
  async setup(ctx) {
    requireOptIn(ctx)
    ctx.state.table = buildTable(ctx.client)
    ctx.state.logicalName = LOGICAL_NAME
    ctx.state.entitySetName = ENTITY_SET_NAME
  },
  tests: () => [
    {
      name: "plan reports the new table, its columns and the lookup as creates",
      fn: async (ctx) => {
        const plan = await planProvision(ctx.client, ctx.state.table)
        assertEquals(plan.conflicts, 0, "conflicts")
        assertEquals(plan.tableCreates, 1, "table creates")
        assertEquals(plan.lookupCreates, 1, "lookup creates")
        // primary name + text/count/due/status/document/photo
        assertEquals(plan.columnCreates, 7, "column creates")
        assertEquals(plan.warnings, [], "warnings")
      },
    },
    {
      name: "provision creates the table, columns, lookup and publishes",
      fn: async (ctx) => {
        const run = await provision(ctx.client, ctx.state.table)
        assert(run.result, `nothing applied — the plan reported ${run.plan.conflicts} conflict(s)`)
        assertEquals(run.result!.failures, [], "failures")
        assertEquals(run.result!.createdTables, [LOGICAL_NAME], "created tables")
        // text/count/due/status/document/photo — the primary name ships with the table
        assertEquals(run.result!.createdColumns.length, 6, "created columns")
        assertEquals(
          run.result!.createdRelationships,
          [`${LOGICAL_NAME}.${LOOKUP_NAME}`],
          "created relationships",
        )
        assert(run.result!.publishedEntities.includes(LOGICAL_NAME), "table was not published")
        assertEquals(run.result!.warnings, [], "warnings")
      },
    },
    {
      name: "Dataverse derived the declared entity set and primary key",
      fn: async (ctx) => {
        const entity = await new DataverseProvisionClient(ctx.client).getEntity(LOGICAL_NAME)
        assert(entity, "created table metadata is not readable")
        assertEquals(entity!.entitySetName, ENTITY_SET_NAME, "entity set name")
        assertEquals(entity!.primaryIdAttribute, `${LOGICAL_NAME}id`, "primary id attribute")
        assertEquals(entity!.primaryNameAttribute, PRIMARY_NAME, "primary name attribute")
      },
    },
    {
      name: "a second plan is idempotent",
      fn: async (ctx) => {
        const plan = await planProvision(ctx.client, ctx.state.table)
        assertEquals(plan.conflicts, 0, "conflicts")
        assertEquals(plan.tableCreates + plan.columnCreates + plan.lookupCreates, 0, "creates")
        assert(plan.skips > 0, "expected skip items")
      },
    },
    {
      name: "a retyped column is reported as a conflict",
      fn: async (ctx) => {
        const table = ctx.state.table as DataverseTable<any>
        const retyped = new DataverseTable({
          client: ctx.client,
          entitySetName: ENTITY_SET_NAME,
          logicalName: LOGICAL_NAME,
          primaryName: "name",
          fields: {
            ...table.fields,
            count: string(COUNT_NAME),
          },
        })
        const plan = await planProvision(ctx.client, retyped)
        const conflict = plan.items.find(
          (item) => item.column === COUNT_NAME && item.action === "conflict",
        )
        assert(
          conflict,
          `expected a conflict for ${COUNT_NAME}: ${JSON.stringify(plan.items.filter((i) => i.action === "conflict"))}`,
        )
        assert(plan.conflicts > 0, "expected conflicts > 0")
      },
    },
    {
      name: "publishTables re-publishes the created table",
      fn: async (ctx) => {
        const published = await publishTables(ctx.client, [LOGICAL_NAME])
        assertEquals(published, [LOGICAL_NAME], "published names")
      },
    },
  ],
  async teardown(ctx) {
    const logicalName = ctx.state.logicalName as string | undefined
    if (!logicalName) return

    try {
      // Deletion is intentionally not part of the provisioner, so the suite
      // uses the raw metadata API to undo its own footprint.
      await ctx.client.fetch(`EntityDefinitions(LogicalName='${logicalName}')`, { method: "DELETE" })
    } catch {
      // best effort: the table may never have been created
    }

    try {
      await publishTables(ctx.client, [logicalName])
    } catch {
      // the table is gone; publishing only refreshes the metadata cache
    }
  },
}
