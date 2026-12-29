import { DataverseClient, DataverseHttpError } from "./client";
import { buildTableQueryAst, ODataTableQueryOptions } from "./query/odata/builder";
import { serializeODataSelect } from "./query/odata/ast";
import { CollectionIdsProperty, CollectionProperty, LookupProperty, LookupIdProperty, PrimaryKeyField, FileField, ImageField } from "./fields";
import { FieldBase, SKIP, TransformContext } from "./fields";
import { composeRecordSchema, ValidationSchema } from "./schema";
import {
  AlternateKey,
  DataverseKey,
  DataverseRecord,
  GenericNavigationProperty,
  GenericProperties,
  GenericValueProperty,
  GUID,
  Infer,
  NarrowKeysByValue,
} from "./types";
import { ETAG, select, wrapString } from "./util";

export type TableRequestOptions = {
  pageSize?: number;
  signal?: AbortSignal;
};

export type MutationOptions = {
  ifMatch?: string;
  ifNoneMatch?: string;
  signal?: AbortSignal;
  /**
   * Overrides the record's "Created On" (`createdon`) with the given
   * date/time on create. Only meaningful for `createRecord` — Dataverse
   * accepts the underlying `overriddencreatedon` attribute on create only,
   * and requires the `prvOverrideCreatedOnCreatedBy` privilege.
   * Accepts a `Date` or an ISO timestamp string.
   */
  overriddenCreatedOn?: Date | string;
};

/** Ownership model of a custom table. */
export type TableOwnership = "UserOwned" | "OrganizationOwned";

export type DataverseTableOptions<TProperties extends GenericProperties> = {
  client: DataverseClient;
  entitySetName: string;
  logicalName: string;
  fields: TProperties;
  schema?: ValidationSchema<Infer<TProperties>>;
  /**
   * Overrides the auto-detected primary key (normally found by scanning
   * `fields` for a `primaryKey()` field). Useful for derived/projected tables
   * whose `fields` exclude the pk — Dataverse returns the pk attribute in
   * responses regardless of `$select`, so row identity still works.
   */
  primaryKey?: { key: string; property: PrimaryKeyField };
  /** Canonical schema name (defaults to the publisher-prefixed PascalCase logical name). */
  schemaName?: string;
  /** Human-readable label. Used by UIs, and as the table's `DisplayName` when provisioning. */
  displayName?: string;
  /** Plural label (e.g. "Projects"). Defaults to `${displayName}s`. */
  displayCollectionName?: string;
  /** Longer explanation. Used by UIs, and as the table's `Description` when provisioning. */
  description?: string;
  /** Table ownership (default `"UserOwned"`). */
  ownership?: TableOwnership;
  /**
   * Field key of the string column that is the table's primary name attribute.
   * Required to create a table (Dataverse creates it together with the table);
   * ignored when the table already exists.
   */
  primaryName?: keyof TProperties & string;
};

/**
 * Represents a Dataverse table (entity) and provides methods for CRUD, querying,
 * navigation properties, actions, functions, and bulk operations.
 *
 * Create instances via the constructor with an options object.
 * All API calls go through the provided {@link DataverseClient}.
 *
 * @template TProperties An object mapping property names to their field definitions.
 *
 * @example
 * const client = new DataverseClient({ url: "https://org.crm.dynamics.com" });
 *
 * const Account = new DataverseTable({
 *   client,
 *   entitySetName: "accounts",
 *   logicalName: "account",
 *   fields: {
 *     id: primaryKey("accountid"),
 *     name: string("name"),
 *     revenue: number("revenue"),
 *     primaryContact: lookup("primarycontactid", () => Contact),
 *   },
 * });
 *
 * // Type-safe queries
 * const record = await Account.getRecord("GUID-HERE");
 * console.log(record.name); // typed as string
 */
export class DataverseTable<TProperties extends GenericProperties> implements ValidationSchema<Infer<TProperties>> {
  /**
   * Standard Schema V1 props, delegated to the table's whole-record `schema`.
   * Lets any Standard Schema–aware consumer validate the table directly.
   */
  get "~standard"(): ValidationSchema<Infer<TProperties>>["~standard"] {
    return this.schema["~standard"];
  }
  client: DataverseClient;
  fields: TProperties;
  logicalName: string;
  entitySetName: string;
  kind = "table" as const;
  type = "table" as const;
  /**
   * Whole-record schema for this table — either the explicit
   * `schema` option or one composed from the individual field schemas.
   */
  schema: ValidationSchema<Infer<TProperties>>;
  primaryKey: { key: string; property: PrimaryKeyField };
  /** Canonical schema name, when declared. */
  readonly schemaName?: string;
  /** Human-readable label. */
  readonly displayName?: string;
  /** Plural label. */
  readonly displayCollectionName?: string;
  /** Longer explanation. */
  readonly description?: string;
  /** Ownership model (default `"UserOwned"`). */
  readonly ownership: TableOwnership;
  /** Field key of the primary name column, when declared. */
  readonly primaryName?: string;

  /**
   * @param options Options including the DataverseClient, entity set name, logical name, and field definitions.
   */
  constructor(options: DataverseTableOptions<TProperties> & { schema?: ValidationSchema<Infer<TProperties>> }) {
    this.client = options.client;
    this.entitySetName = options.entitySetName;
    this.logicalName = options.logicalName;
    this.fields = options.fields;
    this.schemaName = options.schemaName;
    this.displayName = options.displayName;
    this.displayCollectionName = options.displayCollectionName;
    this.description = options.description;
    this.ownership = options.ownership ?? "UserOwned";
    this.primaryName = options.primaryName;
    this.schema = options.schema ?? composeFieldSchemas(this.fields);
    if (options.primaryKey) {
      this.primaryKey = options.primaryKey;
    } else {
      const pk = Object.entries(this.fields).find((f) => f[1].type === "primaryKey");
      if (!pk) throw new Error("No Primary Key found in schema");
      this.primaryKey = { key: pk[0], property: pk[1] as PrimaryKeyField };
    }
  }

  getDefault(value?: Partial<Infer<TProperties>>): Infer<TProperties> {
    const result = {} as Record<string, any>;
    for (const [key, property] of Object.entries(this.fields)) {
      if (value === undefined || !(key in value)) {
        result[key] = property.getDefault();
      } else {
        result[key] = value[key as keyof typeof value];
      }
    }
    return result as Infer<TProperties>;
  }

  /**
   * Retrieves a single record by its primary key (GUID) or alternate key.
   * Returns `null` when the record is not found.
   *
   * @param id The primary key GUID, alternate key, or string identifier.
   *
   * @example
   * const account = await Account.getRecord("acme-1234-abcd");
   * if (account) console.log(account.name);
   */
  async getRecord(id: DataverseKey, options?: { signal?: AbortSignal; ifNoneMatch?: string }): Promise<Infer<TProperties> | null> {
    return this.client
      .getRecord(this.entitySetName, id, {
        ...options,
        query: tableQuery(this as unknown as DataverseTable<GenericProperties>, undefined, true),
      })
      .then((v) => this.transformValueFromDataverse(v))
      .catch((err: unknown) => {
        if (err instanceof DataverseHttpError && err.status === 404) return null;
        throw err;
      });
  }

  getAlternateKeys(value: Partial<Infer<TProperties>>): AlternateKey {
    return Object.entries(value)
      .map(([key, entry]) => `${this.fields[key].logicalName}=${wrapString(entry)}`)
      .join(",") as AlternateKey;
  }

  /**
   * Retrieves multiple records from the table, with optional filtering, sorting, and paging.
   *
   * @param queryOptions Optional query parameters (filter, orderby, top).
   *
   * @example
   * const activeAccounts = await Account.getRecords({
   *   filter: "statecode eq 0",
   *   orderby: "name asc",
   *   top: 10,
   * });
   */
  async getRecords(
    queryOptions?: ODataTableQueryOptions<TProperties>,
    options?: TableRequestOptions,
  ): Promise<Infer<TProperties>[]> {
    return this.client
      .getRecords(this.entitySetName, {
        ...options,
        query: tableQuery(this as unknown as DataverseTable<GenericProperties>, queryOptions, true),
      })
      .then((values) => Promise.all(values.map((v) => this.transformValueFromDataverse(v))));
  }

  /**
   * Iterates over records one at a time, lazily following `@odata.nextLink` pagination.
   * Each record is transformed like {@link getRecords}. Records within a page are
   * yielded synchronously once the page arrives; only page boundaries trigger HTTP
   * requests. A `break` stops further requests.
   *
   * @param queryOptions Optional query parameters (filter, orderby, top).
   * @param options Optional page-size control.
   *
   * @example
   * for await (const account of Account.iterateRecords({ filter: "statecode eq 0" }, { pageSize: 100 })) {
   *   console.log(account.name);
   * }
   */
  async *iterateRecords(
    queryOptions?: ODataTableQueryOptions<TProperties>,
    options?: TableRequestOptions,
  ): AsyncGenerator<Infer<TProperties>> {
    for await (const record of this.client.iterateRecords(
      this.entitySetName,
      {
        ...options,
        query: tableQuery(this as unknown as DataverseTable<GenericProperties>, queryOptions, true),
      },
    )) {
      yield await this.transformValueFromDataverse(record);
    }
  }

  /**
   * Iterates over pages of records, lazily following `@odata.nextLink` pagination.
   * Each yielded page is transformed like {@link getRecords}. The next page is
   * only fetched when the consumer requests it, so `break` stops further requests.
   * Prefer this over {@link iterateRecords} when you want to iterate a page's
   * array synchronously.
   *
   * @param queryOptions Optional query parameters (filter, orderby, top).
   * @param options Optional page-size control.
   *
   * @example
   * for await (const page of Account.iteratePages({ filter: "statecode eq 0" }, { pageSize: 100 })) {
   *   for (const account of page) console.log(account.name);
   * }
   */
  async *iteratePages(
    queryOptions?: ODataTableQueryOptions<TProperties>,
    options?: TableRequestOptions,
  ): AsyncGenerator<Infer<TProperties>[]> {
    for await (const page of this.client.iteratePages(
      this.entitySetName,
      {
        ...options,
        query: tableQuery(this as unknown as DataverseTable<GenericProperties>, queryOptions, true),
      },
    )) {
      yield await Promise.all(page.map((v) => this.transformValueFromDataverse(v)));
    }
  }

  /**
   * Retrieves the value of a single property for a record by ID.
   * Works for value properties, lookup IDs, lookups (returns expanded record), and collections.
   *
   * @example
   * const age = await Person.getPropertyValue("age", "some-guid");
   * const address = await Person.getPropertyValue("primaryAddress", "some-guid");
   */
  async getPropertyValue<TKey extends keyof TProperties>(
    key: TKey,
    id: DataverseKey,
    queryOptions?: ODataTableQueryOptions,
  ): Promise<Infer<TProperties[TKey]>> {
    const prop = this.fields[key];
    if (prop.kind === "value" || prop.type === "lookupId") {
      const propertyName = prop.type === "lookupId" ? (prop as LookupIdProperty).fromDataverseName : prop.logicalName;
      return this.client
        .getPropertyValue(this.entitySetName, id, propertyName)
        .then((v) => prop.transformValueFromDataverse(v)) as Infer<
          TProperties[TKey]
        >;
    }
    if (prop.type === "collection" || prop.type === "collectionIds") {
      return this.client
        .getAssociatedRecords(
          this.entitySetName,
          id,
          prop.schemaName,
          { query: tableQuery(prop.table as DataverseTable<GenericProperties>, queryOptions) },
        )
        .then(
          (v) =>
            prop.transformValueFromDataverse(v) as Infer<TProperties[TKey]>,
        );
    }
    if (prop.type === "lookup") {
      return this.client
        .getAssociatedRecord(
          this.entitySetName,
          id,
          prop.schemaName,
          { query: tableQuery(prop.table, queryOptions) },
        )
        .then(
          (v) =>
            prop.transformValueFromDataverse(v) as Infer<TProperties[TKey]>,
        );
    }
    throw new Error("Invalid Property kind for getPropertyValue");
  }

  /**
   * Updates the value of a single property for a record by ID.
   * For navigation properties, this associates/dissociates related records.
   * File/image columns accept `{ data: Blob | null }` to upload/clear content.
   * Throws for fields marked `readonly`.
   *
   * @example
   * await Person.updatePropertyValue("age", "some-guid", 35);
   */
  async updatePropertyValue<TKey extends keyof TProperties>(
    key: TKey,
    id: DataverseKey,
    value: Infer<TProperties[TKey]>,
  ): Promise<GUID> {
    const prop = this.fields[key];
    if (prop.getReadOnly()) throw new Error(`Cannot update readonly property "${String(key)}"`);
    const ctx: TransformContext = { table: this as any, client: this.client, recordId: id as string };

    if (prop.type === "lookupId") {
      const name = (prop as any).navigationName as string;
      if (value === null) {
        await this.client.dissociateRecord(this.entitySetName, id, name);
      } else {
        await this.client.associateRecord(
          this.entitySetName, id, name,
          prop.table.entitySetName, value as GUID,
        );
      }
    } else if (prop.kind === "navigation" && prop.afterSave) {
      await prop.afterSave(ctx, value);
    } else {
      let v = (prop as FieldBase<any>).transformValueToDataverse(value as any, ctx);
      if (v instanceof Promise) v = await v;
      if (v === SKIP) {
        // File/image columns: the column value is never written directly; route
        // the explicit `{ data: Blob | null }` channel through afterSave.
        if (prop.afterSave) await prop.afterSave(ctx, value);
      } else {
        await this.client.updatePropertyValue(
          this.entitySetName,
          id,
          this.fields[key].logicalName,
          v,
        );
      }
    }
    return id as GUID;
  }

  /**
   * Links an existing child record to a parent record through a navigation property.
   *
   * @example
   * await Person.associateRecord("primaryAddress", "person-guid", "address-guid");
   */
  async associateRecord<
    TKey extends NarrowKeysByValue<TProperties, GenericNavigationProperty>,
  >(key: TKey, id: DataverseKey, childId: GUID): Promise<GUID> {
    const prop = this.fields[key];
    if (prop.kind === "navigation") {
      const associate = prop.type === "collection" || prop.type === "collectionIds"
        ? this.client.associateCollectionRecord
        : this.client.associateRecord;
      return associate.call(
        this.client,
        this.entitySetName,
        id,
        prop.schemaName,
        prop.table.entitySetName,
        childId,
      );
    } else {
      throw new Error("Can only associate to navigation properties");
    }
  }

  /**
   * Removes the link between a parent and child record through a navigation property.
   * Overloads:
   * - Collection/collectionIds: requires childId
   * - Lookup/lookupId: omits childId (clears the lookup)
   *
   * @example
   * await Person.dissociateRecord("addresses", "person-guid", "address-guid");
   * await Person.dissociateRecord("primaryAddress", "person-guid"); // clears lookup
   */
  async dissociateRecord<
    TKey extends NarrowKeysByValue<
      TProperties,
      CollectionProperty<any> | CollectionIdsProperty
    >,
  >(key: TKey, id: DataverseKey, childId: GUID): Promise<GUID>;
  async dissociateRecord<
    TKey extends NarrowKeysByValue<
      TProperties,
      LookupProperty<any> | LookupIdProperty
    >,
  >(key: TKey, id: DataverseKey): Promise<GUID>;
  async dissociateRecord<
    TKey extends NarrowKeysByValue<TProperties, GenericNavigationProperty>,
  >(key: TKey, id: DataverseKey, childId?: GUID): Promise<GUID> {
    const prop = this.fields[key];
    if (prop.kind === "navigation") {
      return this.client.dissociateRecord(this.entitySetName, id, prop.schemaName, childId);
    } else {
      throw new Error("Can only dissociate navigation properties");
    }
  }

  /**
   * Creates a new record in Dataverse and returns the created record transformed
   * from the server response (including its generated primary key and `$etag`).
   *
   * @param value The record data (partial — primary key is auto-generated).
   * @returns The transformed created record. Use `getPrimaryId(created)` or the
   * primary-key field to obtain its id.
   *
   * @example
   * const created = await Person.createRecord({ name: "John", age: 30 });
   * const newId = Person.getPrimaryId(created);
   */
  async createRecord(value: Partial<Infer<TProperties>>, options?: MutationOptions): Promise<Infer<TProperties>> {
    const record = await this.client.postRecord(
      this.entitySetName,
      await this.transformValueToDataverse(value),
      // Request the full representation so we can hand back the created record
      // (with server-computed fields and the fresh etag). Omitting the
      // $select keeps all columns in the response.
      { returnRepresentation: true, signal: options?.signal, query: tableQuery(this), overriddenCreatedOn: options?.overriddenCreatedOn },
    );
    const transformed = await this.transformValueFromDataverse(record);
    const guid = this.getPrimaryId(transformed)!
    const ctx: TransformContext = { table: this as any, client: this.client, recordId: guid };
    await this._afterSave(ctx, value);
    return transformed;
  }

  /**
   * Updates an existing record by ID. Supports optimistic concurrency via the
   * `ifMatch` option (If-Match header). When `ifMatch` is omitted it defaults
   * to `"*"`, which updates the record only if it already exists.
   *
   * @param id The record's primary key.
   * @param value The fields to update (partial record data).
   * @param options Mutation options (`ifMatch`, `ifNoneMatch`, `signal`).
   *
   * @example
   * await Person.updateRecord("some-guid", { name: "Jane" });
   * // Conditional update:
   * await Person.updateRecord("some-guid", { name: "Jane" }, { ifMatch: 'W/"123456"' });
   */
  /**
   * Updates an existing record by ID. Supports optimistic concurrency via the
   * `ifMatch` option (If-Match header). When `ifMatch` is omitted it defaults
   * to `"*"`, which updates the record only if it already exists.
   *
   * Returns the full record as returned by Dataverse after the write
   * (transformed), including the fresh `$etag` and any server-computed fields.
   *
   * @param id The record's primary key.
   * @param value The fields to update (partial record data).
   * @param options Mutation options (`ifMatch`, `ifNoneMatch`, `signal`).
   *
   * @example
   * await Person.updateRecord("some-guid", { name: "Jane" });
   * // Conditional update:
   * await Person.updateRecord("some-guid", { name: "Jane" }, { ifMatch: 'W/"123456"' });
   */
  async updateRecord(id: DataverseKey, value: Partial<Infer<TProperties>>, options?: MutationOptions): Promise<Infer<TProperties>> {
    if (!id) throw new Error("No ID provided")
    const ctx: TransformContext = { table: this as any, client: this.client, recordId: id as string };
    const result = await this.client.patchRecord(
      this.entitySetName,
      id,
      await this.transformValueToDataverse(value, ctx),
      { ifMatch: options?.ifMatch ?? "*", ifNoneMatch: options?.ifNoneMatch, signal: options?.signal, query: tableQuery(this) },
    );
    await this._afterSave(ctx, value);
    return this.transformValueFromDataverse(result);
  }
  /**
   * Creates or updates a record. If `id` is provided the record is updated via
   * PATCH; otherwise a new record is created via POST. Navigation properties
   * (collections, lookups) are also synced through nested upserts.
   *
   * @param id The GUID of an existing record, or `undefined` to create new.
   * @param value The record data (partial for updates).
   * @param options Mutation options (`ifMatch`, `ifNoneMatch`, `signal`).
   *
   * @example
   * // Create
   * const newId = await Person.upsertRecord(undefined, { name: "John" });
   * // Update
   * await Person.upsertRecord(existingId, { name: "Jane" });
   */
  async upsertRecord(id: DataverseKey | undefined, value: Partial<Infer<TProperties>>, options?: MutationOptions): Promise<Infer<TProperties>> {
    const ctx: TransformContext = { table: this as any, client: this.client, recordId: id as string };

    if (!id){
      return this.createRecord(value,options)
    }

    const transformed = await this.transformValueToDataverse(value, ctx);
    const record = await this.client.patchRecord(
      this.entitySetName,
      id,
      transformed,
      { ifMatch: options?.ifMatch, ifNoneMatch: options?.ifNoneMatch, signal: options?.signal, query: tableQuery(this) },
    );
    const result = await this.transformValueFromDataverse(record);
    ctx.recordId = this.getPrimaryId(result)!
    await this._afterSave(ctx, value);
    return result

  }

  /**
   * Deletes a record by its primary key. Supports optimistic concurrency via the
   * `ifMatch` option (If-Match header).
   *
   * @param id The primary key of the record to delete.
   * @param options Mutation options (`ifMatch`, `ifNoneMatch`, `signal`).
   *
   * @example
   * await Person.deleteRecord("some-guid");
   */
  async deleteRecord(id: DataverseKey, options?: MutationOptions): Promise<GUID> {
    return this.client.deleteRecord(this.entitySetName, id, { ifMatch: options?.ifMatch, signal: options?.signal });
  }

  /**
   * Activates a record by setting its `statecode` to 0.
   *
   * @example
   * await Person.activateRecord("some-guid");
   */
  async activateRecord(id: DataverseKey): Promise<GUID> {
    return this.client.activateRecord(this.entitySetName, id)
  }

  /**
   * Deactivates a record by setting its `statecode` to 1.
   *
   * @example
   * await Person.deactivateRecord("some-guid");
   */
  async deactivateRecord(id: DataverseKey): Promise<GUID> {
    return this.client.deactivateRecord(this.entitySetName, id)
  }

  /**
   * Deletes (clears) the value of a value property for a record. Cannot be used
   * on navigation properties or fields marked `readonly` — use the dedicated
   * `deleteFile`/`deleteImage` helpers for file and image columns.
   *
   * @example
   * await Person.deletePropertyValue("name", "some-guid");
   */
  async deletePropertyValue<
    TKey extends NarrowKeysByValue<TProperties, GenericValueProperty>,
  >(key: TKey, id: DataverseKey): Promise<GUID> {
    const prop = this.fields[key];
    if (prop.getReadOnly()) throw new Error(`Cannot delete readonly property "${String(key)}"`);
    if (prop.kind === "value") {
      return this.client.deletePropertyValue(this.entitySetName, id, prop.logicalName);
    }
    throw new Error("Cannot delete navigation property values");
  }

  //
  // --- ACTIONS & FUNCTIONS ---
  //

  /**
   * Executes a bound Dataverse action on this entity set or a specific record.
   * POST /{entitySet}({id})/Microsoft.Dynamics.CRM.{ActionName}
   *
   * @param actionName The Dataverse action name (without the CRM namespace prefix, e.g. `"GenerateInvoice"`).
   * @param params Optional parameters to pass in the request body.
   * @param id Optional record GUID — if provided, the action is bound to a specific record.
   *
   * @example
   * // Bound to entity set
   * await Account.executeAction("BulkDetectDuplicates", { ... });
   * // Bound to a record
   * await Account.executeAction("CalculatePrice", { discount: 10 }, "record-guid");
   */
  async executeAction(actionName: string, params?: Record<string, any>, id?: DataverseKey): Promise<any> {
    if (id) {
      return this.client.executeBoundAction(this.entitySetName, actionName, params, id as string);
    }
    return this.client.executeBoundAction(this.entitySetName, actionName, params);
  }

  /**
   * Executes a bound Dataverse function on a record.
   * GET /{entitySet}({id})/Microsoft.Dynamics.CRM.{FunctionName}(...)
   *
   * @param functionName The Dataverse function name (e.g. `"CalculateActualValueOfOpportunity"`).
   * @param id The record GUID to bind the function to.
   * @param params Optional function parameters (appended as query parameters).
   *
   * @example
   * const result = await Opportunity.executeFunction(
   *   "CalculateActualValueOfOpportunity",
   *   "opportunity-guid",
   * );
   */
  async executeFunction(functionName: string, id: DataverseKey, params?: Record<string, any>): Promise<any> {
    return this.client.executeBoundFunction(this.entitySetName, id as string, functionName, params);
  }

  //
  // --- BULK OPERATIONS ---
  //

  /**
   * Creates multiple records in a single API call via `CreateMultiple`.
   *
   * @param records Array of partial records to create.
   *
   * @example
   * await Account.createMultiple([
   *   { name: "Acme" },
   *   { name: "Beta" },
   * ]);
   */
  async createMultiple(records: Partial<Infer<TProperties>>[]): Promise<any> {
    const targets = await Promise.all(records.map(async (r) => ({
      "@odata.type": `Microsoft.Dynamics.CRM.${this.logicalName}`,
      ...(await this.transformValueToDataverse(r)),
    })));
    return this.client.createMultiple(this.entitySetName, targets);
  }

  /**
   * Updates multiple records in a single API call via `UpdateMultiple`.
   *
   * @param records Array of partial records to update (must include primary key).
   *
   * @example
   * await Account.updateMultiple([
   *   { id: "guid-1", name: "Acme Updated" },
   *   { id: "guid-2", name: "Beta Updated" },
   * ]);
   */
  async updateMultiple(records: Partial<Infer<TProperties>>[]): Promise<any> {
    const targets = await Promise.all(records.map(async (r) => ({
      "@odata.type": `Microsoft.Dynamics.CRM.${this.logicalName}`,
      ...(await this.transformValueToDataverse(r)),
    })));
    return this.client.updateMultiple(this.entitySetName, targets);
  }

  /**
   * Deletes multiple records in a single API call via `DeleteMultiple`.
   *
   * @param ids Array of record GUIDs to delete.
   *
   * @example
   * await Account.deleteMultiple(["guid-1", "guid-2"]);
   */
  async deleteMultiple(ids: string[]): Promise<any> {
    return this.client.deleteMultiple(this.entitySetName, ids);
  }

  /**
   * Extracts the primary key GUID from a record object, or `undefined` if not present.
   *
   * Note: Dataverse always returns the primary key attribute in responses,
   * independent of `$select` — so this works even for tables whose `fields`
   * don't declare the pk.
   *
   * @example
   * const account = await Account.getRecord("some-guid");
   * const pk = Account.getPrimaryId(account); // GUID | undefined
   */
  getPrimaryId(value: Partial<Infer<TProperties>>): GUID | undefined {
    return value[this.primaryKey.key as keyof typeof value] as GUID | undefined;
  }

  async transformValueFromDataverse(value: any): Promise<Infer<TProperties>> {
    if (value === null) return null as unknown as Infer<TProperties>;
    const result = {} as Record<PropertyKey, any>;
    const pk = this.primaryKey;
    const recordId = value[pk.property.fromDataverseName] as GUID | undefined;
    const ctx: TransformContext | undefined = recordId ? { table: this as any, client: this.client, recordId } : undefined;
    for (const [key, property] of Object.entries(this.fields)) {
      const raw = value[property.fromDataverseName];
      result[key] = await property.transformValueFromDataverse(raw, ctx);
    }
    // Dataverse always returns the pk independent of $select, so preserve it
    // on the transformed record even when the pk field isn't declared in
    // `fields` (keeps getPrimaryId / collection getKey working for projected
    // tables).
    if (!(pk.key in result) && recordId !== undefined) {
      result[pk.key] = recordId;
    }
    result[ETAG] = value["@odata.etag"];
    // lookupId recovery: when the paired lookup nav was auto-expanded in place
    // of the raw `_id_value` column (see buildTableQueryAst), the id is still
    // readable from the expanded related record's primary key.
    for (const [key, property] of Object.entries(this.fields) as [string, any][]) {
      if (property.type !== "lookupId" || result[key] != null) continue;
      const navEntry = Object.entries(this.fields).find(
        ([, f]: [string, any]) => f.kind === "navigation" && f.type === "lookup" && String(f.logicalName) === String(property.logicalName),
      );
      if (!navEntry) continue;
      const navValue = result[navEntry[0]];
      if (navValue) result[key] = (navEntry[1] as any).table.getPrimaryId(navValue);
    }
    return result as Infer<TProperties>;
  }

  async transformValueToDataverse(
    value: Partial<Infer<TProperties>>,
    ctx?: TransformContext,
  ): Promise<DataverseRecord> {
    if (value === null) return null as unknown as DataverseRecord;
    const result = {} as Record<string, any>;
    for (const [key, property] of Object.entries(this.fields)) {
      if (property.getReadOnly() || !(key in value) || value[key as keyof typeof value] === undefined) continue;
      let v = (property as FieldBase<any>).transformValueToDataverse(
        value[key as keyof typeof value] as any,
        ctx,
      );
      if (v instanceof Promise) v = await v;
      if (v !== SKIP) result[property.toDataverseName] = v;
    }
    return result;
  }

  /**
   * Creates a new `Table` with only the specified properties. Useful for
   * narrowing the type when querying a subset of columns.
   *
   * @example
   * const NameOnly = Account.pickProperties("name", "id");
   * const records = await NameOnly.getRecords(); // { name: string; id: GUID }[]
   */
  pickProperties<TKeys extends keyof TProperties>(
    ...keys: TKeys[]
  ): DataverseTable<Pick<TProperties, TKeys>> {
    const properties = Object.fromEntries(
      Object.entries(this.fields).filter((v) => keys.includes(v[0] as any)),
    ) as Pick<TProperties, TKeys>;
    return new DataverseTable({ client: this.client, entitySetName: this.entitySetName, logicalName: this.logicalName, fields: properties, primaryKey: this.primaryKey });
  }

  /**
   * Creates a new `DataverseTable` with the specified properties excluded.
   *
   * @example
   * const WithoutSensitive = Person.omitProperties("ssn");
   */
  omitProperties<TKeys extends keyof TProperties>(
    ...keys: TKeys[]
  ): DataverseTable<Omit<TProperties, TKeys>> {
    const properties = Object.fromEntries(
      Object.entries(this.fields).filter((v) => !keys.includes(v[0] as any)),
    ) as Omit<TProperties, TKeys>;
    return new DataverseTable({ client: this.client, entitySetName: this.entitySetName, logicalName: this.logicalName, fields: properties, primaryKey: this.primaryKey });
  }

  /**
   * Creates a new `DataverseTable` with additional properties appended.
   *
   * @example
   * const Extended = Account.appendProperties({
   *   customField: string("new_stringcolumn"),
   * });
   * // Extended has all original fields plus `customField`
   */
  appendProperties<TAppendedProperties extends GenericProperties>(
    properties: TAppendedProperties,
  ): DataverseTable<Omit<TProperties, keyof TAppendedProperties> & TAppendedProperties> {
    return new DataverseTable({
      client: this.client, entitySetName: this.entitySetName, logicalName: this.logicalName, primaryKey: this.primaryKey, fields: {
        ...this.fields,
        ...properties,
      } as any
    });
  }

  async deleteFile(id: GUID, fieldName: string): Promise<void> {
    const field = this.fields[fieldName];
    if (!field || field.type !== "file") throw new Error(`"${fieldName}" is not a file column`);
    await this.client.deletePropertyValue(this.entitySetName, id, (field as FileField).logicalName);
  }

  async downloadImage(id: GUID, fieldName: string): Promise<Blob> {
    const field = this.fields[fieldName];
    if (!field || field.type !== "image") throw new Error(`"${fieldName}" is not an image column`);
    const response = await this.client.fetch(`${this.entitySetName}(${id})/${field.logicalName}/$value`, { raw: true });
    if (!response.ok) throw new Error(response.status + "-" + response.statusText);
    return response.blob();
  }

  async deleteImage(id: GUID, fieldName: string): Promise<void> {
    const field = this.fields[fieldName];
    if (!field || field.type !== "image") throw new Error(`"${fieldName}" is not an image column`);
    await this.client.deletePropertyValue(this.entitySetName, id, field.logicalName);
  }

  private async _afterSave(ctx: TransformContext, value: Partial<Infer<TProperties>>): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [key, property] of Object.entries(this.fields)) {
      if (key in value && (value as any)[key] !== undefined && property.afterSave) {
        promises.push(property.afterSave(ctx, (value as any)[key]));
      }
    }
    await Promise.all(promises);
  }

  /** Use for type inference: `Infer<typeof Account>` resolves to the record type. */
  T!: Infer<TProperties>;
}



/**
 * Composes a whole-record schema from the individual field schemas.
 * Used as the default table schema when no explicit `schema` option is given.
 *
 * The composed schema is Standard Schema V1 compatible — it validates each
 * field independently via that field's own `~standard.validate` and aggregates
 * the issues, so it works regardless of which schema library produced the
 * field schemas (valibot, Zod, ArkType, etc.).
 */
function composeFieldSchemas<TProperties extends GenericProperties>(
  fields: TProperties,
): ValidationSchema<Infer<TProperties>> {
  return composeRecordSchema(Object.fromEntries(
    Object.entries(fields).map(([key, field]) => [key, (field as FieldBase<any>).schema]),
  )) as ValidationSchema<Infer<TProperties>>;
}

function tableQuery(
  table: DataverseTable<any>,
  options?: ODataTableQueryOptions<any>,
  expandNavigation = false,
): string {
  return serializeODataSelect(buildTableQueryAst(table, options, expandNavigation));
}



/**
 * Represents a Dataverse many-to-many intersect (association) table.
 *
 * This is a simple descriptor for use with FetchXML's {@link EntityQueryBuilder.join join()}
 * method. It does NOT extend {@link DataverseTable} — it is not a queryable entity on its own.
 *
 * @example
 * const AccountContact = new DataverseIntersectTable("accountcontact", Account, Contact);
 *
 * // Use in FetchXML via join():
 * fetchXml(Account)
 *   .select(f => ({ name: f.name }))
 *   .join("inner", AccountContact, sub =>
 *     sub.select(f => ({ accountName: f.name }))
 *   )
 */
export class DataverseIntersectTable<
  T1 extends GenericProperties,
  T2 extends GenericProperties,
> {
  /** Marks this table as an intersect table for FetchXML joins. */
  readonly intersect = true

  /**
   * The intersect table name used in FetchXML `<link-entity name="...">`.
   * This is the Dataverse entity logical name (e.g. `"accountcontact"`).
   * It is NOT an entity set name (no pluralization) — unlike {@link DataverseTable.entitySetName}
   * and {@link DataverseTable.logicalName}, this single `name` serves both roles
   * for intersect table references in FetchXML join syntax.
   */
  readonly name: string

  /** The first related table. */
  readonly table1: DataverseTable<T1>
  /** The second related table. */
  readonly table2: DataverseTable<T2>

  constructor(
    name: string,
    table1: DataverseTable<T1>,
    table2: DataverseTable<T2>,
  ) {
    this.name = name
    this.table1 = table1
    this.table2 = table2
  }
}


