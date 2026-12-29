import { DataverseKey, GUID } from "./types";
import { getName, Name, toTimestampValue } from "./util";
import { wrapString } from "./util";

const parenthesesRegEx = /\(([^)]+)\)/;

/**
 * A single Prefer value — either a raw string or a structured object
 * for annotations and page size.
 *
 * @example
 * // String form
 * const options: PreferOption[] = ["return=representation", "odata.track-changes"];
 *
 * @example
 * // Object form for annotations
 * const options: PreferOption[] = [{ annotations: "*" }];
 *
 * @example
 * // Object form for page size
 * const options: PreferOption[] = [{ maxPageSize: 500 }];
 */
export type PreferOption =
    | "return=representation"
    | "respond-async"
    | "odata.track-changes"
    | { annotations: "*" | string[] }
    | { maxPageSize: number };

export type RequestOptions = { signal?: AbortSignal };
export type QueryRequestOptions = RequestOptions & { query?: string };
export type GetRecordOptions = QueryRequestOptions & { ifNoneMatch?: string };
export type PatchRecordOptions = QueryRequestOptions & { ifMatch?: string; ifNoneMatch?: string };
export type DeleteRecordOptions = RequestOptions & { ifMatch?: string };
export type PostRecordOptions = QueryRequestOptions & {
    returnRepresentation?: boolean;
    /**
     * Overrides the record's "Created On" (`createdon`) with the given
     * date/time. On the wire this becomes the `overriddencreatedon` system
     * attribute — accepted only on create, and only by principals (or their
     * roles) granted the `prvOverrideCreatedOnCreatedBy` privilege.
     * Accepts a `Date` or an ISO timestamp string.
     */
    overriddenCreatedOn?: Date | string;
};

export class DataverseHttpError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly statusText: string,
        readonly body: unknown,
        readonly response?: Response,
    ) {
        super(message);
        this.name = "DataverseHttpError";
    }
}

/** Options for configuring a DataverseClient instance. */
export type DataverseClientOptions = {
    /** Base URL of the Dataverse environment (defaults to `location.origin`). */
    url?: string;
    /** Bearer token for authentication. */
    token?: string;
    /** Azure AD object ID to impersonate (sets CallerObjectId header). */
    impersonateByAAId?: string;
    /** Dataverse user ID to impersonate (sets MSCRMCallerID header). */
    impersonateByUserId?: string;
    /**
     * OData Prefer header values. Accepts an array of strings or structured objects.
     *
     * @example
     * ```ts
     * prefer: ["return=representation", { annotations: "*" }, { maxPageSize: 500 }]
     * ```
     */
    prefer?: PreferOption[];
    /** Use `"Strong"` to bypass caching and get the latest version. */
    consistency?: "Strong";
    /** Solution unique name — associates the request with an unmanaged solution. */
    solutionUniqueName?: string;
    /** Set to `true` to enable duplicate detection on create/update. */
    suppressDuplicateDetection?: boolean;
    /** Set to `true` to bypass custom plug-in execution (requires prvBypassCustomPlugins privilege). */
    bypassCustomPluginExecution?: boolean;
    /** Additional headers to include on every request. */
    headers?: Record<string, string>;
    /**
     * Custom fetch implementation used for every HTTP call (defaults to the
     * global `fetch`). Useful for token-refresh wrappers, retries, or
     * platform-provided clients (e.g. SPFx `HttpClient`).
     */
    fetch?: typeof fetch;
};

/**
 * Low-level HTTP client for the Dataverse Web API (v9.2).
 * Provides CRUD, batch, action, function, and bulk operation methods.
 *
 * @example
 * const client = new DataverseClient({
 *   url: "https://org.crm.dynamics.com",
 *   token: "eyJ...",
 * });
 *
 * @example
 * // With impersonation
 * const client = new DataverseClient({
 *   url: "https://org.crm.dynamics.com",
 *   impersonateByUserId: "00000000-0000-0000-0000-000000000001",
 * });
 */
export class DataverseClient {
    options: DataverseClientOptions;

    /** @param options Connection and authentication options. */
    constructor(options: DataverseClientOptions = {}) {
        const defaultUrl = typeof location !== "undefined" ? location.origin : undefined;
        const url = options.url ?? defaultUrl;
        if (!url) throw new Error("A Dataverse URL is required outside a browser");
        this.options = {
            ...options,
            url: url.replace(/\/+$/, ""),
        };
    }

    /**
     * Core HTTP fetch method for all Dataverse API calls.
     * Automatically prepends the API base path, applies auth headers,
     * handles 204/304 responses, and extracts OData-EntityId from POST headers.
     *
     * @example
     * await client.fetch("accounts?$select=name&$top=5")
     *
     * @example
     * await client.fetch("accounts", {
     *   method: "POST",
     *   body: JSON.stringify({ name: "New Account" }),
     * })
     */
    async fetch(resource: string, options: RequestInit & { raw?: boolean } = {}): Promise<any> {
        if (this._processChangeset(resource, options)) return;
        if (this._processBatch(resource, options)) return;
        const { raw, ...fetchOptions } = options;
        // Handle full URLs from @odata.nextLink
        const url = /^https?:\/\//i.test(resource)
            ? resource
            : `${this.options.url}/api/data/v9.2/${resource.replace(/^\/+/, "")}`;

        const {
            headers, impersonateByAAId, impersonateByUserId, token,
            prefer, consistency, solutionUniqueName,
            suppressDuplicateDetection, bypassCustomPluginExecution,
            fetch: fetchImpl = globalThis.fetch,
        } = this.options;

        const response = await fetchImpl(url, {
            ...fetchOptions,
            headers: {
                ...(raw ? {} : {
                    "OData-MaxVersion": "4.0",
                    "OData-Version": "4.0",
                    Accept: "application/json",
                    "Content-Type": "application/json; charset=utf-8",
                }),
                "If-None-Match": "null",
                ...(impersonateByUserId ? { MSCRMCallerID: impersonateByUserId } : {}),
                ...(impersonateByAAId ? { CallerObjectId: impersonateByAAId } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(prefer?.length ? { Prefer: this._resolvePrefer(prefer) } : {}),
                ...(consistency ? { Consistency: consistency } : {}),
                ...(solutionUniqueName ? { "MSCRM.SolutionUniqueName": solutionUniqueName } : {}),
                ...(suppressDuplicateDetection !== undefined ? { "MSCRM.SuppressDuplicateDetection": String(suppressDuplicateDetection) } : {}),
                ...(bypassCustomPluginExecution !== undefined ? { "MSCRM.BypassCustomPluginExecution": String(bypassCustomPluginExecution) } : {}),
                ...headers,
                ...fetchOptions.headers,
            },
        });

        if (raw) return response;

        if (response.status === 204) {
            // No Content
            const entityId = response.headers.get("OData-EntityId");
            if (entityId) return parenthesesRegEx.exec(entityId)?.[1];
            return;
        }

        if (response.status === 304) {
            // Not Modified (conditional GET)
            return null;
        }

        const isJson = response.headers.get("Content-Type")?.includes("application/json");
        if (isJson) {
            const data = await response.json();
            if (data.error) {
                throw new DataverseHttpError(
                    `${response.status} ${data.error.message ?? response.statusText}`,
                    response.status,
                    response.statusText,
                    data.error,
                    response,
                );
            }
            if (!response.ok) {
                throw new DataverseHttpError(
                    `${response.status} ${response.statusText}`,
                    response.status,
                    response.statusText,
                    data,
                    response,
                );
            }
            return data;
        }

        if (!response.ok) {
            const body = await response.text();
            throw new DataverseHttpError(
                `${response.status} ${response.statusText}`,
                response.status,
                response.statusText,
                body,
                response,
            );
        }

        return await response.text();
    }

    //
    // --- PRIVATE HELPER METHODS ---
    //

    private _resolvePrefer(prefer: PreferOption[]): string {
        return prefer
            .map((p) => {
                if (typeof p === "string") return p;
                if ("annotations" in p) {
                    const v = Array.isArray(p.annotations) ? p.annotations.join(",") : p.annotations;
                    return `odata.include-annotations="${v}"`;
                }
                if ("maxPageSize" in p) return `odata.maxpagesize=${p.maxPageSize}`;
                return "";
            })
            .filter(Boolean)
            .join(",");
    }

    /** Merges per-operation preferences with the client defaults without duplicates. */
    private _mergePrefer(required: string[] = [], excluded: string[] = []): string {
        const keyOf = (value: string) => value.split("=")[0]!.trim().toLowerCase();
        const replaced = new Set([...required, ...excluded].map(keyOf));
        const merged = this._resolvePrefer(this.options.prefer ?? [])
            .split(",")
            .map((value) => value.trim())
            .filter((value) => value && !replaced.has(keyOf(value)));
        merged.push(...required);
        return merged.join(",");
    }

    private async *_iteratePages(
        resource: string,
        pageSize?: number,
        signal?: AbortSignal,
    ): AsyncGenerator<any[]> {
        const extraHeaders: Record<string, string> = {};
        if (pageSize) {
            extraHeaders["Prefer"] = this._mergePrefer([`odata.maxpagesize=${pageSize}`]);
        }
        let nextLink: string | undefined = resource;
        while (nextLink) {
            const result = await this.fetch(nextLink, {
                headers: extraHeaders,
                signal,
            });
            yield result.value;
            nextLink = result["@odata.nextLink"];
        }
    }

    private _resource(path: string, query = ""): string {
        if (!query) return path;
        return `${path}${query.startsWith("?") ? query : `?${query}`}`;
    }

    //
    // --- PUBLIC API METHODS ---
    //

    /**
     * Retrieves a single record by ID. Returns `null` when the record is not found.
     *
     * @example
     * const account = await client.getRecord("accounts", "00000000-0000-0000-0000-000000000001",
     *   { query: "$select=name,revenue" })
     */
    async getRecord(
        entitySetName: Name,
        id: DataverseKey,
        options: GetRecordOptions = {},
    ) {
        try {
            const resource = this._resource(`${getName(entitySetName)}(${id})`, options.query);
            return await this.fetch(resource, {
                ...(options.ifNoneMatch ? { headers: { "If-None-Match": options.ifNoneMatch } as Record<string, string> } : {}),
                signal: options.signal,
            });
        } catch (error: any) {
            if (error?.status === 404 || error?.code === "0x80060891" || error?.body?.code === "0x80060891") return null;
            throw error;
        }
    }

    /**
     * Retrieves multiple records, automatically following `@odata.nextLink` pagination.
     *
     * @example
     * const accounts = await client.getRecords("accounts",
     *   { query: "$select=name,revenue&$filter=revenue gt 10000" })
     */
    async getRecords(
        entitySetName: Name,
        options: QueryRequestOptions & { pageSize?: number } = {},
    ): Promise<any[]> {
        const results: any[] = [];
        for await (const page of this.iteratePages(entitySetName, options)) {
            results.push(...page);
        }
        return results;
    }

    /**
     * Iterates over records one at a time, lazily following `@odata.nextLink` pagination.
     * Records within a page are yielded synchronously once the page arrives; only page
     * boundaries trigger HTTP requests. A `break` stops further requests.
     *
     * @param entitySetName The entity set to query (e.g. `"accounts"`).
     * @param options Query string (`query`), optional `pageSize`, and abort `signal`.
     *
     * @example
     * for await (const account of client.iterateRecords("accounts", { query: "$select=name", pageSize: 100 })) {
     *   console.log(account.name);
     * }
     */
    async *iterateRecords(
        entitySetName: Name,
        options: QueryRequestOptions & { pageSize?: number } = {},
    ): AsyncGenerator<any> {
        for await (const page of this.iteratePages(entitySetName, options)) {
            yield* page;
        }
    }

    /**
     * Iterates over pages of records, lazily following `@odata.nextLink` pagination.
     * The next page is only fetched when the consumer requests it, so `break`
     * stops further requests. Prefer this over {@link iterateRecords} when you
     * want to iterate a page's array synchronously.
     *
     * @param entitySetName The entity set to query (e.g. `"accounts"`).
     * @param options Query string (`query`), optional `pageSize`, and abort `signal`.
     *
     * @example
     * for await (const page of client.iteratePages("accounts", { query: "$select=name", pageSize: 100 })) {
     *   for (const account of page) console.log(account.name);
     * }
     */
    async *iteratePages(
        entitySetName: Name,
        options: QueryRequestOptions & { pageSize?: number } = {},
    ): AsyncGenerator<any[]> {
        yield* this._iteratePages(
            this._resource(getName(entitySetName), options.query),
            options.pageSize,
            options.signal,
        );
    }

    /**
     * Creates a record and returns its full representation by default.
     * Pass `returnRepresentation: false` to return only the generated GUID.
     *
     * @example
     * const newAccount = await client.postRecord("accounts",
     *   { name: "New Account", revenue: 50000 })
     * const id = await client.postRecord("accounts", { name: "New Account" },
     *   { returnRepresentation: false })
     */
    async postRecord(
        entitySetName: Name,
        value: object,
        options: PostRecordOptions & { returnRepresentation: false },
    ): Promise<GUID>;
    async postRecord(
        entitySetName: Name,
        value: object,
        options?: PostRecordOptions,
    ): Promise<any>;
    async postRecord(entitySetName: Name, value: object, options: PostRecordOptions = {}) {
        const returnRepresentation = options.returnRepresentation !== false;
        if (options.overriddenCreatedOn !== undefined) {
            value = { ...value, overriddencreatedon: toTimestampValue(options.overriddenCreatedOn) };
        }
        const prefer = returnRepresentation
            ? this._mergePrefer(["return=representation"])
            : this._mergePrefer([], ["return=representation"]);
        const result = await this.fetch(this._resource(getName(entitySetName), options.query), {
            method: "POST",
            // An explicit empty value also suppresses a client-level
            // return=representation when the caller opted out.
            ...((prefer || this.options.prefer?.length) ? { headers: { Prefer: prefer } } : {}),
            body: JSON.stringify(value),
            signal: options.signal,
        });
        if (returnRepresentation) return result;
        if (typeof result !== "string" || !result) {
            throw new Error("Dataverse did not return a record ID");
        }
        return result as GUID;
    }

    /**
     * Updates an existing record (partial update via PATCH).
     *
     * @example
     * await client.patchRecord("accounts", "00000000-0000-0000-0000-000000000001",
     *   { name: "Updated Name", revenue: 75000 })
     */
    async patchRecord(
        entitySetName: Name,
        id: string,
        value: object,
        options: PatchRecordOptions = {},
    ) {
        const extraHeaders: Record<string, string> = { Prefer: this._mergePrefer(["return=representation"]) };
        if (options.ifMatch) extraHeaders["If-Match"] = options.ifMatch;
        if (options.ifNoneMatch) extraHeaders["If-None-Match"] = options.ifNoneMatch;
        return this.fetch(this._resource(`${getName(entitySetName)}(${id})`, options.query), {
            method: "PATCH",
            headers: extraHeaders,
            body: JSON.stringify(value),
            signal: options.signal,
        });
    }

    /**
     * Deletes a record by ID.
     *
     * @example
     * const deletedId = await client.deleteRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001")
     */
    async deleteRecord(entitySetName: Name, id: string, options: DeleteRecordOptions = {}): Promise<GUID> {
        const request: RequestInit = { method: "DELETE", signal: options.signal };
        if (options.ifMatch) request.headers = { "If-Match": options.ifMatch } as Record<string, string>;
        await this.fetch(`${getName(entitySetName)}(${id})`, request);
        return id as GUID;
    }

    /**
     * Updates a single property value via PUT.
     *
     * @example
     * await client.updatePropertyValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "name", "New Name")
     */
    async updatePropertyValue(
        entitySetName: Name,
        id: string,
        propertyName: Name,
        value: any,
        options: RequestOptions & { ifMatch?: string } = {},
    ): Promise<GUID> {
        const request: RequestInit = {
            method: "PUT",
            body: JSON.stringify({ value }),
            signal: options.signal,
        };
        if (options.ifMatch) request.headers = { "If-Match": options.ifMatch } as Record<string, string>;
        await this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, request);
        return id as GUID;
    }

    /**
     * Deletes (nulls out) a single property value.
     *
     * @example
     * await client.deletePropertyValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "emailaddress1")
     */
    async deletePropertyValue(entitySetName: Name, id: string, propertyName: Name, options?: RequestOptions): Promise<GUID> {
        await this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, {
            method: "DELETE",
            ...options,
        });
        return id as GUID;
    }

    /**
     * Retrieves a single property value.
     *
     * @example
     * const name = await client.getPropertyValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "name")
     */
    async getPropertyValue(entitySetName: Name, id: string, propertyName: Name, options?: RequestOptions): Promise<any> {
        return this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, options).then((r) => r ? r.value : undefined);
    }

    /**
     * Retrieves a property's raw value (e.g. file content) via `/$value`.
     *
     * @example
     * const imageData = await client.getPropertyRawValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    async getPropertyRawValue(entitySetName: Name, id: string, propertyName: Name, options?: RequestOptions): Promise<any> {
        return this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}/$value`, { raw: true, ...options });
    }

    /**
     * Returns the URL for a property's raw value.
     *
     * @example
     * const url = client.getPropertyRawValueURL("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    getPropertyRawValueURL(entitySetName: Name, id: string, propertyName: Name): string {
        return `${this.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})/${getName(propertyName)}/$value`;
    }

    /**
     * Returns the full-size image download URL.
     *
     * @example
     * const url = client.getImageFullSizeURL("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    getImageFullSizeURL(entitySetName: Name, id: string, propertyName: Name): string {
        return `${this.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})/${getName(propertyName)}/$value?size=full`;
    }

    /**
     * Returns the legacy image download URL.
     *
     * @example
     * const url = client.getImageDownloadURL("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    getImageDownloadURL(entitySetName: Name, id: string, propertyName: Name): string {
        return `${this.options.url}/Image/download.aspx?Entity=${getName(entitySetName)}&Attribute=${getName(propertyName)}&Id=${id}&Full=true`;
    }

    /**
     * Uploads a file to a file property.
     *
     * @example
     * await client.updateFileProperty("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "myfile", "report.pdf", fileBlob)
     */
    async updateFileProperty(entitySetName: Name, id: string, propertyName: Name, filename: string, body: string | Blob | BufferSource, options?: RequestOptions) {
        return this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/octet-stream",
                "x-ms-file-name": filename,
            },
            body,
            ...options,
        });
    }

    // fetchBlob removed — use fetch(resource, { raw: true }).then(r => r.blob())

    /**
     * Activates a record (sets statecode to 0).
     *
     * @example
     * await client.activateRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001")
     */
    async activateRecord(entitySetName: Name, id: string): Promise<GUID> {
        return this.updatePropertyValue(entitySetName, id, "statecode", 0);
    }

    /**
     * Deactivates a record (sets statecode to 1).
     *
     * @example
     * await client.deactivateRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001")
     */
    async deactivateRecord(entitySetName: Name, id: string): Promise<GUID> {
        return this.updatePropertyValue(entitySetName, id, "statecode", 1);
    }

    /**
     * Associates two records via a navigation property.
     *
     * @example
     * await client.associateRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "primarycontactid",
     *   "contacts",
     *   "00000000-0000-0000-0000-000000000002")
     */
    async associateRecord(
        entitySetName: Name,
        parentId: string,
        propertyName: Name,
        childEntitySetName: Name,
        childId: string,
        options?: RequestOptions,
    ): Promise<GUID> {
        await this.fetch(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}/$ref`, {
            method: "PUT",
            body: JSON.stringify({
                "@odata.id": `${this.options.url}/api/data/v9.2/${getName(childEntitySetName)}(${childId})`,
            }),
            ...options,
        });
        return childId as GUID;
    }

    /** Adds a record to a collection-valued navigation property (`POST .../$ref`). */
    async associateCollectionRecord(
        entitySetName: Name,
        parentId: string,
        propertyName: Name,
        childEntitySetName: Name,
        childId: string,
        options?: RequestOptions,
    ): Promise<GUID> {
        await this.fetch(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}/$ref`, {
            method: "POST",
            body: JSON.stringify({
                "@odata.id": `${this.options.url}/api/data/v9.2/${getName(childEntitySetName)}(${childId})`,
            }),
            ...options,
        });
        return childId as GUID;
    }

    /**
     * Dissociates two records. If childId is omitted, all references are removed.
     *
     * @example
     * await client.dissociateRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "primarycontactid",
     *   "00000000-0000-0000-0000-000000000002")
     */
    async dissociateRecord(entitySetName: Name, parentId: string, propertyName: Name, childId?: string, options?: RequestOptions): Promise<GUID> {
        const resource = `${getName(entitySetName)}(${parentId})/${getName(propertyName)}${childId ? `(${childId})` : ""}/$ref`;
        await this.fetch(resource, { method: "DELETE", ...options });
        return (childId ?? parentId) as GUID;
    }

    /**
     * Retrieves associated records via a collection navigation property.
     *
     * @example
     * const contacts = await client.getAssociatedRecords("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "contact_customer_accounts",
     *   { query: "$select=fullname,email" })
     */
    async getAssociatedRecords(
        entitySetName: Name,
        id: string,
        navigationPropertyName: Name,
        options: QueryRequestOptions & { pageSize?: number } = {},
    ): Promise<any[]> {
        const records: any[] = [];
        for await (const page of this._iteratePages(
            this._resource(`${getName(entitySetName)}(${id})/${getName(navigationPropertyName)}`, options.query),
            options?.pageSize,
            options?.signal,
        )) {
            records.push(...page);
        }
        return records;
    }

    /**
     * Retrieves a single associated record via a single-valued navigation property.
     *
     * @example
     * const contact = await client.getAssociatedRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "primarycontactid",
     *   { query: "$select=fullname,email" })
     */
    async getAssociatedRecord(
        entitySetName: Name,
        id: string,
        navigationPropertyName: Name,
        options: QueryRequestOptions = {},
    ) {
        const resource = this._resource(`${getName(entitySetName)}(${id})/${getName(navigationPropertyName)}`, options.query);
        return this.fetch(resource, { signal: options.signal });
    }

    /**
     * Synchronizes a list of associated records: adds new ones and removes ones
     * no longer in the list.
     *
     * @example
     * await client.associateRecordToList("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "contact_customer_accounts",
     *   "contacts",
     *   "contactid",
     *   ["id1", "id2", "id3"])
     */
    async associateRecordToList(
        entitySetName: Name,
        parentId: string,
        propertyName: Name,
        childEntitySetName: Name,
        childPrimaryKeyName: Name,
        childIds: string[],
    ): Promise<GUID[]> {
        const currentAssociated = await this.getAssociatedRecords(
            entitySetName,
            parentId,
            propertyName,
            { query: `$select=${getName(childPrimaryKeyName)}` },
        );
        const currentIds = currentAssociated.map((r) => r[getName(childPrimaryKeyName)]);

        const promises: Promise<any>[] = [];

        // Associate new records
        for (const id of childIds) {
            if (!currentIds.includes(id)) {
                promises.push(this.associateCollectionRecord(entitySetName, parentId, propertyName, childEntitySetName, id));
            }
        }

        // Dissociate old records
        for (const id of currentIds) {
            if (!childIds.includes(id)) {
                promises.push(this.dissociateRecord(entitySetName, parentId, propertyName, id));
            }
        }

        await Promise.all(promises);
        return childIds as GUID[];
    }

    //
    // --- ACTIONS (POST - have side effects) ---
    //

    /**
     * Executes an unbound Dataverse action (POST).
     *
     * @example
     * const result = await client.executeAction("WinQuote", {
     *   QuoteClose: { ... },
     *   Status: 4,
     * })
     */
    async executeAction(actionName: string, params?: Record<string, any>): Promise<any> {
        return this.fetch(actionName, {
            method: "POST",
            body: params ? JSON.stringify(params) : undefined,
        });
    }

    /**
     * Executes a bound Dataverse action on a specific record or entity set (POST).
     *
     * @example
     * // Bound to a record
     * await client.executeBoundAction("accounts",
     *   "WinQuote", { Status: 4 },
     *   "00000000-0000-0000-0000-000000000001")
     *
     * @example
     * // Bound to an entity set (no id)
     * await client.executeBoundAction("accounts", "BulkDelete", { Query: ... })
     */
    async executeBoundAction(
        entitySetName: Name,
        actionName: string,
        params?: Record<string, any>,
        id?: string,
    ): Promise<any> {
        const path = id
            ? `${getName(entitySetName)}(${id})/Microsoft.Dynamics.CRM.${actionName}`
            : `${getName(entitySetName)}/Microsoft.Dynamics.CRM.${actionName}`;
        return this.fetch(path, {
            method: "POST",
            body: params ? JSON.stringify(params) : undefined,
        });
    }

    //
    // --- FUNCTIONS (GET - no side effects) ---
    //

    /**
     * Executes an unbound Dataverse function (GET).
     *
     * @example
     * const result = await client.executeFunction("WhoAmI")
     *
     * @example
     * const result = await client.executeFunction("CalculateTotalTime",
     *   { Start: "2025-01-01", End: "2025-12-31" })
     */
    async executeFunction(functionName: string, params?: Record<string, any>): Promise<any> {
        const paramString = params
            ? `(${Object.entries(params).map(([k, v]) => `${k}=${wrapString(v)}`).join(",")})`
            : "()";
        return this.fetch(`${functionName}${paramString}`);
    }

    /**
     * Executes a bound Dataverse function on a specific record (GET).
     *
     * @example
     * const result = await client.executeBoundFunction("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "CalculateDepreciation",
     *   { Year: 2025 })
     */
    async executeBoundFunction(
        entitySetName: Name,
        id: string,
        functionName: string,
        params?: Record<string, any>,
    ): Promise<any> {
        const paramString = params
            ? `(${Object.entries(params).map(([k, v]) => `${k}=${wrapString(v)}`).join(",")})`
            : "()";
        return this.fetch(
            `${getName(entitySetName)}(${id})/Microsoft.Dynamics.CRM.${functionName}${paramString}`
        );
    }

    //
    // --- BULK OPERATIONS ---
    //

    /**
     * Creates multiple records in a single API call using CreateMultiple.
     *
     * @example
     * await client.createMultiple("accounts", [
     *   { name: "Account 1" },
     *   { name: "Account 2" },
     * ])
     */
    async createMultiple(entitySetName: Name, records: Record<string, any>[]): Promise<any> {
        return this.fetch(
            `${getName(entitySetName)}/Microsoft.Dynamics.CRM.CreateMultiple`,
            { method: "POST", body: JSON.stringify({ Targets: records }) },
        );
    }

    /**
     * Updates multiple records in a single API call using UpdateMultiple.
     *
     * @example
     * await client.updateMultiple("accounts", [
     *   { accountid: "id1", name: "Updated 1" },
     *   { accountid: "id2", name: "Updated 2" },
     * ])
     */
    async updateMultiple(entitySetName: Name, records: Record<string, any>[]): Promise<any> {
        return this.fetch(
            `${getName(entitySetName)}/Microsoft.Dynamics.CRM.UpdateMultiple`,
            { method: "POST", body: JSON.stringify({ Targets: records }) },
        );
    }

    /**
     * Deletes multiple records in a single API call by their IDs.
     *
     * @example
     * await client.deleteMultiple("accounts", [
     *   "00000000-0000-0000-0000-000000000001",
     *   "00000000-0000-0000-0000-000000000002",
     * ])
     */
    async deleteMultiple(entitySetName: Name, ids: string[]): Promise<any> {
        const targets = ids.map(id => ({
            "@odata.id": `${this.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})`,
        }));
        return this.fetch(
            `${getName(entitySetName)}/Microsoft.Dynamics.CRM.DeleteMultiple`,
            { method: "POST", body: JSON.stringify({ Targets: targets }) },
        );
    }

    _batchTxs: NestedStringArray | null = null;

    /**
     * Groups multiple requests into a batch for improved performance.
     * All fetch() calls inside the callback are collected and sent as a single
     * HTTP request. While the callback runs those calls return `undefined`
     * (their individual responses are not available inside the callback);
     * the raw `$batch` response is returned after the request completes.
     * Avoid table CRUD methods inside the callback — they expect a parsed
     * server response and are not batch-aware.
     *
     * @example
     * await client.batch(async () => {
     *   await client.getRecord("accounts", "id1", { query: "$select=name" });
     *   await client.getRecord("accounts", "id2", { query: "$select=name" });
     * })
     */
    async batch(fn: () => Promise<void>) {
        if (this._batchTxs) throw new Error("Cannot nest batches")
        let tx: NestedStringArray | null = [];
        this._batchTxs = tx;
        try {
            await fn();
        } finally {
            tx = this._batchTxs;
            this._batchTxs = null;
        }
        if (!tx) return;

        const batchId = crypto.randomUUID();

        const body = [tx.map((v) => [`--batch_${batchId}`, v]), `--batch_${batchId}--`].flat(10).join("\r\n");

        const result = await this.fetch("$batch", {
            method: "POST",
            headers: {
                "Content-Type": `multipart/mixed; boundary="batch_${batchId}"`,
            },
            body,
        });

        return result
    }

    private _batchRequestLine(resource: string, method: string | undefined, options: RequestInit): NestedStringArray {
        const verb = (method ?? "GET").toUpperCase();
        const lines: NestedStringArray = [`${verb} /api/data/v9.2/${resource} HTTP/1.1`];
        const headers = new Headers(options.headers);
        if (options.body != null && !headers.has("Content-Type")) {
            headers.set("Content-Type", "application/json; type=entry");
        }
        headers.forEach((value, name) => lines.push(`${name}: ${value}`));
        lines.push("", options.body?.toString() ?? "");
        return lines;
    }

    _processBatch(resource: string, options: RequestInit): boolean {
        if (!this._batchTxs) return false;

        this._batchTxs.push([
            "Content-Type: application/http",
            "Content-Transfer-Encoding: binary",
            "",
            this._batchRequestLine(resource, options.method, options),
        ]);

        return true;
    }

    _changeSetTxs: NestedStringArray | null = null;

    /**
     * Groups multiple write operations into a change set within a batch.
     * All changes in a change set are committed atomically.
     * If not already inside a batch, automatically wraps one. GET/HEAD calls
     * are rejected. Responses are unavailable inside the callback, so avoid
     * `returnRepresentation: false` (which expects a returned id) and table
     * CRUD methods here.
     *
     * @example
     * await client.changeset(async () => {
     *   await client.postRecord("accounts", { name: "New" });
     *   await client.patchRecord("accounts", "id", { name: "Updated" });
     * })
     */
    async changeset(fn: () => Promise<void>): Promise<void> {
        if (this._changeSetTxs) throw new Error("Cannot nest changesets")
        if (!this._batchTxs) return this.batch(()=>this.changeset(fn))
        this._changeSetTxs = [];
        try {
            await fn();
        } finally {
            const id = crypto.randomUUID();
            this._batchTxs!.push([
                `Content-Type: multipart/mixed; boundary="changeset_${id}"`,
                "",
                this._changeSetTxs.map((v, i) => [
                    `--changeset_${id}`,
                    `Content-Type: application/http`,
                    `Content-Transfer-Encoding: binary`,
                    `Content-ID: ${i + 1}`,
                    "",
                    v,
                ]),
                `--changeset_${id}--`,
            ]);
            this._changeSetTxs = null;
        }
    }

    _processChangeset(resource: string, options: RequestInit): boolean {
        if (!this._batchTxs) return false;
        if (!this._changeSetTxs) return false;

        const method = (options.method ?? "GET").toUpperCase();
        if (method === "GET" || method === "HEAD") {
            throw new Error("GET/HEAD requests are not allowed inside a changeset");
        }
        this._changeSetTxs.push(this._batchRequestLine(resource, options.method, options));

        return true;
    }
}

type NestedStringArray = Array<string | NestedStringArray>;
