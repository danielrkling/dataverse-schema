import { DataverseHttpError, type DataverseClient, type DeleteRecordOptions, type GetRecordOptions, type PatchRecordOptions, type PostRecordOptions, type QueryRequestOptions, type RequestOptions } from "./client";
import { mergePrefer } from "./prefer";
import { getName, Name, toTimestampValue, wrapString } from "./util";
import type { GUID, GenericNavigationProperty, GenericProperties, Infer, NarrowKeysByValue, DataverseKey, GenericValueProperty } from "./types";
import type { DataverseTable, MutationOptions } from "./table";
import { SKIP, type TransformContext } from "./fields";
import { buildTableQueryAst, type ODataTableQueryOptions } from "./query/odata/builder";
import { serializeODataSelect } from "./query/odata/ast";

// --- Public response/operation types ---

/** A parsed response part of a `$batch` response. */
export type BatchResponse = {
    status: number;
    statusText: string;
    ok: boolean;
    headers: Headers;
    /** Parsed JSON body when the part is JSON, raw text otherwise, `undefined` when empty. */
    body: any;
    /** Raw response body text. */
    text: string;
    /** Raw `OData-EntityId` response header, if present. */
    entityId?: string;
};

/** Options for executing a batch. */
export type BatchExecuteOptions = {
    /** Abort the outer `$batch` request. */
    signal?: AbortSignal;
    /** Throw a `DataverseBatchError` after parsing if any operation failed. */
    throwOnError?: boolean;
};

/** Result of `batch.execute()`. */
export type BatchExecutionResult = {
    /** All operations in creation order. */
    operations: readonly BatchOperation<any>[];
    /** Parsed response parts in wire order (flattened across changesets). */
    responses: readonly BatchResponse[];
    /** Raw `$batch` response text. */
    raw: string;
    /** `true` when every operation transformed without an error. */
    ok: boolean;
    /** Operations whose response could not be transformed (non-2xx or malformed). */
    failed: readonly BatchOperation<any>[];
};

/** Error thrown by `execute({ throwOnError: true })` when any operation failed. */
export class DataverseBatchError extends Error {
    constructor(
        message: string,
        readonly failedOperations: readonly BatchOperation<any>[],
        readonly responses: readonly BatchResponse[],
        readonly raw: string,
    ) {
        super(message);
        this.name = "DataverseBatchError";
    }
}

/** Options for a raw batch `request()`. */
export type BatchRequestInit = {
    method?: string;
    headers?: HeadersInit;
    /** String bodies are sent as-is; objects/arrays are JSON-stringified. */
    body?: string | object | null;
};

/**
 * A single operation queued in a batch. Await it after `batch.execute()`
 * resolves to get the transformed result (same shape as the corresponding
 * `DataverseClient` method). `.response` exposes the raw parsed part.
 */
export class BatchOperation<T = any> implements PromiseLike<T> {
    response?: BatchResponse;
    result?: T;
    error?: unknown;

    constructor(
        readonly method: string,
        readonly resource: string,
        /** Content-ID header value for changeset operations. */
        readonly contentId: string | undefined,
        /** OData `$<content-id>` reference for use in later changeset requests. */
        readonly reference: string | undefined,
    ) {}

    get executed(): boolean {
        return this.response !== undefined;
    }

    then<R1 = T, R2 = never>(
        onfulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
        onrejected?: ((reason: any) => R2 | PromiseLike<R2>) | null,
    ): Promise<R1 | R2> {
        if (!this.response) {
            return Promise.reject(
                new Error("Batch operation has not been executed. Call batch.execute() before awaiting an operation."),
            ).then(onfulfilled, onrejected);
        }
        if (this.error !== undefined) {
            return Promise.reject(this.error).then(onfulfilled, onrejected);
        }
        return Promise.resolve(this.result as T).then(onfulfilled, onrejected);
    }

    catch<R = never>(onrejected?: ((reason: any) => R | PromiseLike<R>) | null): Promise<T | R> {
        return this.then(undefined, onrejected);
    }

    finally(onfinally?: (() => void) | null): Promise<T> {
        return this.then(
            (value) => value,
            (reason) => { throw reason; },
        ).finally(onfinally);
    }
}

// --- Internal state ---

type PreparedBatchRequest = {
    method?: string;
    resource?: string;
    headers?: Record<string, string>;
    body?: string;
};

type BatchRequestSpec = {
    method: string;
    resource: string;
    headers: Record<string, string>;
    body?: string;
    /** Async transform run before serialization (e.g. table value transforms). */
    prepare?: () => Promise<PreparedBatchRequest | void> | PreparedBatchRequest | void;
    parse: (response: BatchResponse) => any | Promise<any>;
    /** Runs after a successful response + transform (e.g. file/navigation side effects). */
    afterSave?: (result: any) => Promise<void> | void;
};

type ChangesetScope = {
    id: number;
    operations: BatchOperation<any>[];
};

type BatchContext = {
    client: DataverseClient;
    operations: BatchOperation<any>[];
    specs: WeakMap<BatchOperation<any>, BatchRequestSpec>;
    scopes: WeakMap<BatchOperation<any>, ChangesetScope>;
    changesetCount: number;
    executed: boolean;
};

function addOperation<T>(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    request: {
        method: string;
        resource: string;
        headers?: Record<string, string>;
        body?: string;
        prepare?: BatchRequestSpec["prepare"];
        parse: (response: BatchResponse) => T | Promise<T>;
        afterSave?: (result: T) => Promise<void> | void;
    },
): BatchOperation<T> {
    if (ctx.executed) {
        throw new Error("Cannot add operations after batch.execute() has been called");
    }
    const method = request.method.toUpperCase();
    if (scope && (method === "GET" || method === "HEAD")) {
        throw new Error("GET/HEAD requests are not allowed inside a changeset");
    }
    const spec: BatchRequestSpec = {
        method,
        resource: request.resource,
        headers: request.headers ?? {},
        body: request.body,
        prepare: request.prepare,
        parse: request.parse,
        afterSave: request.afterSave,
    };
    const contentId = scope ? String(scope.operations.length + 1) : undefined;
    const operation = new BatchOperation<T>(
        method,
        spec.resource,
        contentId,
        contentId ? `$${contentId}` : undefined,
    );
    ctx.operations.push(operation);
    ctx.specs.set(operation, spec);
    if (scope) {
        scope.operations.push(operation);
        ctx.scopes.set(operation, scope);
    }
    return operation;
}

// --- Header/body helpers ---

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
    const result: Record<string, string> = {};
    if (!headers) return result;
    new Headers(headers).forEach((value, key) => {
        result[key] = value;
    });
    return result;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
    const lower = name.toLowerCase();
    return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function resource(path: string, query = ""): string {
    const pathPart = path.replace(/^\/+/, "");
    if (!query) return pathPart;
    return `${pathPart}${query.startsWith("?") ? query : `?${query}`}`;
}

function returnIdParser(id: string): (response: BatchResponse) => GUID {
    return (response) => {
        defaultParse(response);
        return id as GUID;
    };
}

// --- Response parsing ---

function getBodyError(body: any): any {
    if (body && typeof body === "object" && "error" in body) return (body as any).error;
    return undefined;
}

function extractEntityId(entityId: string): string | undefined {
    return /\(([^)]+)\)/.exec(entityId)?.[1];
}

function makeHttpError(response: BatchResponse): DataverseHttpError {
    const apiError = getBodyError(response.body);
    const detail = typeof apiError?.message === "string" ? apiError.message : response.statusText;
    const payload = apiError ?? response.body;
    const status = response.status >= 400 && response.status <= 599 ? response.status : 500;
    const synthetic = new Response(response.text || null, {
        status,
        statusText: response.statusText,
        headers: response.headers,
    });
    return new DataverseHttpError(
        `${response.status} ${detail}`,
        response.status,
        response.statusText,
        payload,
        synthetic,
    );
}

function defaultParse(response: BatchResponse): any {
    const apiError = getBodyError(response.body);
    if (apiError) throw makeHttpError(response);
    if (response.status === 204) {
        return response.entityId ? extractEntityId(response.entityId) : undefined;
    }
    if (response.status === 304) return null;
    if (!response.ok) throw makeHttpError(response);
    return response.body;
}

function parseGetRecord(response: BatchResponse): any {
    const apiError = getBodyError(response.body);
    if (response.status === 404 || apiError?.code === "0x80060891") return null;
    return defaultParse(response);
}

function parsePostRecordId(response: BatchResponse): any {
    const value = defaultParse(response);
    if (typeof value !== "string" || !value) {
        throw new Error("Dataverse did not return a record ID");
    }
    return value;
}

function parseHeaderBlock(text: string): Headers {
    const headers = new Headers();
    for (const line of text.split("\n")) {
        if (!line) continue;
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    return headers;
}

function parseHttpResponse(text: string): BatchResponse {
    const separator = text.indexOf("\n\n");
    const head = separator === -1 ? text : text.slice(0, separator);
    const bodyText = separator === -1 ? "" : text.slice(separator + 2);
    const lines = head.split("\n");
    const statusLine = (lines.shift() ?? "").trim();
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
    if (!match) {
        throw new Error(`Invalid $batch response: malformed status line "${statusLine}"`);
    }
    const status = Number(match[1]);
    const statusText = match[2] ?? "";
    const headers = parseHeaderBlock(lines.join("\n"));
    const contentType = headers.get("content-type") ?? "";
    let body: any = undefined;
    if (bodyText.length > 0) {
        if (/json/i.test(contentType)) {
            try {
                body = JSON.parse(bodyText);
            } catch {
                body = bodyText;
            }
        } else {
            body = bodyText;
        }
    }
    return {
        status,
        statusText,
        ok: status >= 200 && status < 300,
        headers,
        body,
        text: bodyText,
        entityId: headers.get("odata-entityid") ?? undefined,
    };
}

function parseMultipart(raw: string, boundary: string): BatchResponse[] {
    const normalized = raw.replace(/\r\n/g, "\n");
    const pieces = normalized.split(`--${boundary}`);
    const responses: BatchResponse[] = [];
    for (let i = 1; i < pieces.length; i++) {
        let piece = pieces[i]!;
        if (piece.startsWith("--")) break;
        piece = piece.replace(/^\n/, "");
        if (piece.endsWith("\n")) piece = piece.slice(0, -1);
        if (!piece.trim()) continue;

        const separator = piece.indexOf("\n\n");
        if (separator === -1) {
            throw new Error("Invalid $batch response: multipart part is missing a header separator");
        }
        const headerText = piece.slice(0, separator);
        const content = piece.slice(separator + 2);
        const headers = parseHeaderBlock(headerText);
        const contentType = headers.get("content-type") ?? "";

        if (/multipart\/mixed/i.test(contentType)) {
            const nested = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
            const nestedBoundary = nested?.[1] ?? nested?.[2];
            if (!nestedBoundary) {
                throw new Error("Invalid $batch response: changeset part is missing a boundary");
            }
            responses.push(...parseMultipart(content, nestedBoundary));
        } else if (/application\/http/i.test(contentType)) {
            responses.push(parseHttpResponse(content));
        } else {
            throw new Error(`Invalid $batch response: unexpected part Content-Type "${contentType}"`);
        }
    }
    return responses;
}

function parseBatchResponse(raw: string, contentType: string | null): BatchResponse[] {
    const headerBoundary = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? "");
    let boundary = headerBoundary?.[1] ?? headerBoundary?.[2];
    if (!boundary) {
        const firstLine = raw.replace(/\r\n/g, "\n").split("\n")[0]?.trim();
        if (firstLine?.startsWith("--")) boundary = firstLine.slice(2);
    }
    if (!boundary) {
        throw new Error("Invalid $batch response: missing multipart boundary");
    }
    return parseMultipart(raw, boundary);
}

// --- Serialization ---

function serializeHttpRequest(spec: BatchRequestSpec): string {
    const headers = { ...spec.headers };
    if (spec.body !== undefined && !hasHeader(headers, "content-type")) {
        headers["Content-Type"] = "application/json; type=entry";
    }
    const lines = [`${spec.method} /api/data/v9.2/${spec.resource} HTTP/1.1`];
    for (const [name, value] of Object.entries(headers)) {
        lines.push(`${name}: ${value}`);
    }
    lines.push("", spec.body ?? "");
    return lines.join("\r\n");
}

function serializeHttpOperation(spec: BatchRequestSpec, extraHeaders: string[] = []): string {
    return [
        "Content-Type: application/http",
        "Content-Transfer-Encoding: binary",
        ...extraHeaders,
        "",
        serializeHttpRequest(spec),
    ].join("\r\n");
}

type BatchEntry =
    | { kind: "operation"; operation: BatchOperation<any>; spec: BatchRequestSpec }
    | { kind: "changeset"; scope: ChangesetScope; boundary: string; items: Array<{ operation: BatchOperation<any>; spec: BatchRequestSpec }> };

function serializeBatch(batchBoundary: string, entries: BatchEntry[]): string {
    const parts = entries.map((entry) => {
        if (entry.kind === "operation") {
            return `--${batchBoundary}\r\n${serializeHttpOperation(entry.spec)}`;
        }
        const inner = entry.items.map(({ operation, spec }) =>
            `--${entry.boundary}\r\n${serializeHttpOperation(spec, [`Content-ID: ${operation.contentId}`])}`,
        ).join("\r\n");
        const changeset = [
            `Content-Type: multipart/mixed; boundary="${entry.boundary}"`,
            "",
            `${inner}\r\n--${entry.boundary}--`,
        ].join("\r\n");
        return `--${batchBoundary}\r\n${changeset}`;
    });
    return `${parts.join("\r\n")}\r\n--${batchBoundary}--\r\n`;
}

// --- Operation builders ---

function addRequest(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    resourcePath: string,
    init: BatchRequestInit = {},
): BatchOperation<any> {
    const headers = normalizeHeaders(init.headers);
    let body: string | undefined;
    if (init.body !== undefined && init.body !== null) {
        body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    }
    return addOperation(ctx, scope, {
        method: init.method ?? "GET",
        resource: resource(resourcePath),
        headers,
        body,
        parse: defaultParse,
    });
}

function addGetRecord(
    ctx: BatchContext,
    entitySetName: Name,
    id: string,
    options: GetRecordOptions = {},
): BatchOperation<any> {
    const headers: Record<string, string> = options.ifNoneMatch ? { "If-None-Match": options.ifNoneMatch } : {};
    return addOperation(ctx, undefined, {
        method: "GET",
        resource: resource(`${getName(entitySetName)}(${id})`, options.query),
        headers,
        parse: parseGetRecord,
    });
}

function addPostRecord(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    value: object,
    options: PostRecordOptions = {},
): BatchOperation<any> {
    let payload = value;
    if (options.overriddenCreatedOn !== undefined) {
        payload = { ...value, overriddencreatedon: toTimestampValue(options.overriddenCreatedOn) };
    }
    const returnRepresentation = options.returnRepresentation !== false;
    const prefer = returnRepresentation
        ? mergePrefer(ctx.client.options.prefer, ["return=representation"])
        : mergePrefer(ctx.client.options.prefer, [], ["return=representation"]);
    const headers: Record<string, string> = {};
    if (prefer || ctx.client.options.prefer?.length) headers["Prefer"] = prefer;
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(getName(entitySetName), options.query),
        headers,
        body: JSON.stringify(payload),
        parse: returnRepresentation ? defaultParse : parsePostRecordId,
    });
}

function addPatchRecord(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    id: string,
    value: object,
    options: PatchRecordOptions = {},
): BatchOperation<any> {
    const headers: Record<string, string> = {
        Prefer: mergePrefer(ctx.client.options.prefer, ["return=representation"]),
    };
    if (options.ifMatch) headers["If-Match"] = options.ifMatch;
    if (options.ifNoneMatch) headers["If-None-Match"] = options.ifNoneMatch;
    return addOperation(ctx, scope, {
        method: "PATCH",
        resource: resource(`${getName(entitySetName)}(${id})`, options.query),
        headers,
        body: JSON.stringify(value),
        parse: defaultParse,
    });
}

function addDeleteRecord(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    id: string,
    options: DeleteRecordOptions = {},
): BatchOperation<GUID> {
    const headers: Record<string, string> = options.ifMatch ? { "If-Match": options.ifMatch } : {};
    return addOperation(ctx, scope, {
        method: "DELETE",
        resource: resource(`${getName(entitySetName)}(${id})`),
        headers,
        parse: returnIdParser(id),
    });
}

function addUpdatePropertyValue(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    id: string,
    propertyName: Name,
    value: any,
    options: RequestOptions & { ifMatch?: string } = {},
): BatchOperation<GUID> {
    const headers: Record<string, string> = options.ifMatch ? { "If-Match": options.ifMatch } : {};
    return addOperation(ctx, scope, {
        method: "PUT",
        resource: resource(`${getName(entitySetName)}(${id})/${getName(propertyName)}`),
        headers,
        body: JSON.stringify({ value }),
        parse: returnIdParser(id),
    });
}

function addDeletePropertyValue(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    id: string,
    propertyName: Name,
    _options?: RequestOptions,
): BatchOperation<GUID> {
    return addOperation(ctx, scope, {
        method: "DELETE",
        resource: resource(`${getName(entitySetName)}(${id})/${getName(propertyName)}`),
        parse: returnIdParser(id),
    });
}

function addGetPropertyValue(
    ctx: BatchContext,
    entitySetName: Name,
    id: string,
    propertyName: Name,
): BatchOperation<any> {
    return addOperation(ctx, undefined, {
        method: "GET",
        resource: resource(`${getName(entitySetName)}(${id})/${getName(propertyName)}`),
        parse: (response) => {
            const value = defaultParse(response);
            return value ? value.value : undefined;
        },
    });
}

function addGetAssociatedRecord(
    ctx: BatchContext,
    entitySetName: Name,
    id: string,
    navigationPropertyName: Name,
    options: QueryRequestOptions = {},
): BatchOperation<any> {
    return addOperation(ctx, undefined, {
        method: "GET",
        resource: resource(`${getName(entitySetName)}(${id})/${getName(navigationPropertyName)}`, options.query),
        parse: defaultParse,
    });
}

function addAssociateRecord(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    parentId: string,
    propertyName: Name,
    childEntitySetName: Name,
    childId: string,
    options?: RequestOptions,
): BatchOperation<GUID> {
    void options;
    return addOperation(ctx, scope, {
        method: "PUT",
        resource: resource(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}/$ref`),
        body: JSON.stringify({
            "@odata.id": `${ctx.client.options.url}/api/data/v9.2/${getName(childEntitySetName)}(${childId})`,
        }),
        parse: returnIdParser(childId),
    });
}

function addAssociateCollectionRecord(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    parentId: string,
    propertyName: Name,
    childEntitySetName: Name,
    childId: string,
    options?: RequestOptions,
): BatchOperation<GUID> {
    void options;
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}/$ref`),
        body: JSON.stringify({
            "@odata.id": `${ctx.client.options.url}/api/data/v9.2/${getName(childEntitySetName)}(${childId})`,
        }),
        parse: returnIdParser(childId),
    });
}

function addDissociateRecord(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    parentId: string,
    propertyName: Name,
    childId?: string,
    options?: RequestOptions,
): BatchOperation<GUID> {
    void options;
    return addOperation(ctx, scope, {
        method: "DELETE",
        resource: resource(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}${childId ? `(${childId})` : ""}/$ref`),
        parse: returnIdParser(childId ?? parentId),
    });
}

function addExecuteAction(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    actionName: string,
    params?: Record<string, any>,
): BatchOperation<any> {
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(actionName),
        body: params ? JSON.stringify(params) : undefined,
        parse: defaultParse,
    });
}

function addExecuteBoundAction(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    actionName: string,
    params?: Record<string, any>,
    id?: string,
): BatchOperation<any> {
    const path = id
        ? `${getName(entitySetName)}(${id})/Microsoft.Dynamics.CRM.${actionName}`
        : `${getName(entitySetName)}/Microsoft.Dynamics.CRM.${actionName}`;
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(path),
        body: params ? JSON.stringify(params) : undefined,
        parse: defaultParse,
    });
}

function addExecuteFunction(
    ctx: BatchContext,
    functionName: string,
    params?: Record<string, any>,
): BatchOperation<any> {
    const paramString = params
        ? `(${Object.entries(params).map(([k, v]) => `${k}=${wrapString(v)}`).join(",")})`
        : "()";
    return addOperation(ctx, undefined, {
        method: "GET",
        resource: resource(`${functionName}${paramString}`),
        parse: defaultParse,
    });
}

function addExecuteBoundFunction(
    ctx: BatchContext,
    entitySetName: Name,
    id: string,
    functionName: string,
    params?: Record<string, any>,
): BatchOperation<any> {
    const paramString = params
        ? `(${Object.entries(params).map(([k, v]) => `${k}=${wrapString(v)}`).join(",")})`
        : "()";
    return addOperation(ctx, undefined, {
        method: "GET",
        resource: resource(`${getName(entitySetName)}(${id})/Microsoft.Dynamics.CRM.${functionName}${paramString}`),
        parse: defaultParse,
    });
}

function addCreateMultiple(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    records: Record<string, any>[],
): BatchOperation<any> {
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(`${getName(entitySetName)}/Microsoft.Dynamics.CRM.CreateMultiple`),
        body: JSON.stringify({ Targets: records }),
        parse: defaultParse,
    });
}

function addUpdateMultiple(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    records: Record<string, any>[],
): BatchOperation<any> {
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(`${getName(entitySetName)}/Microsoft.Dynamics.CRM.UpdateMultiple`),
        body: JSON.stringify({ Targets: records }),
        parse: defaultParse,
    });
}

function addDeleteMultiple(
    ctx: BatchContext,
    scope: ChangesetScope | undefined,
    entitySetName: Name,
    ids: string[],
): BatchOperation<any> {
    const targets = ids.map((id) => ({
        "@odata.id": `${ctx.client.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})`,
    }));
    return addOperation(ctx, scope, {
        method: "POST",
        resource: resource(`${getName(entitySetName)}/Microsoft.Dynamics.CRM.DeleteMultiple`),
        body: JSON.stringify({ Targets: targets }),
        parse: defaultParse,
    });
}

// --- Table integration ---

function tableQuery(
    table: DataverseTable<any>,
    options?: ODataTableQueryOptions<any>,
    expandNavigation = false,
): string {
    return serializeODataSelect(buildTableQueryAst(table, options, expandNavigation));
}

async function runTableAfterSave<TProperties extends GenericProperties>(
    table: DataverseTable<TProperties>,
    client: DataverseClient,
    recordId: string,
    value: Partial<Infer<TProperties>>,
): Promise<void> {
    const context: TransformContext = { table: table as any, client, recordId };
    const promises: Promise<void>[] = [];
    for (const [key, property] of Object.entries(table.fields) as [string, any][]) {
        if (key in value && (value as any)[key] !== undefined && property.afterSave) {
            promises.push(property.afterSave(context, (value as any)[key]));
        }
    }
    await Promise.all(promises);
}

/**
 * Typed table-level batch operations. Obtained from `batch.table(Table)` or
 * `changeset.table(Table)`; values are transformed with the table's field
 * definitions and responses are transformed back into `Infer<typeof Table>`.
 *
 * After-save side effects (file/image uploads, lookup/collection navigation
 * writes) are deferred until the `$batch` response is parsed and then run as
 * follow-up requests, matching `DataverseTable`'s semantics.
 */
export class BatchTable<TProperties extends GenericProperties> {
    #ctx: BatchContext;
    #scope: ChangesetScope | undefined;
    readonly table: DataverseTable<TProperties>;

    constructor(ctx: BatchContext, scope: ChangesetScope | undefined, table: DataverseTable<TProperties>) {
        this.#ctx = ctx;
        this.#scope = scope;
        this.table = table;
    }

    /** Queues a typed GET (auto-expanding navigation properties like `table.getRecord`). */
    getRecord(id: DataverseKey, options?: { ifNoneMatch?: string }): BatchOperation<Infer<TProperties> | null> {
        const table = this.table;
        const headers: Record<string, string> = options?.ifNoneMatch ? { "If-None-Match": options.ifNoneMatch } : {};
        return addOperation(this.#ctx, this.#scope, {
            method: "GET",
            resource: resource(`${table.entitySetName}(${id})`, tableQuery(table, undefined, true)),
            headers,
            parse: async (response) => {
                const apiError = getBodyError(response.body);
                if (response.status === 404 || apiError?.code === "0x80060891") return null;
                const raw = defaultParse(response);
                return await table.transformValueFromDataverse(raw);
            },
        });
    }

    createRecord(value: Partial<Infer<TProperties>>, options?: MutationOptions): BatchOperation<Infer<TProperties>> {
        const table = this.table;
        const ctx = this.#ctx;
        return addOperation<Infer<TProperties>>(ctx, this.#scope, {
            method: "POST",
            resource: resource(table.entitySetName, tableQuery(table)),
            headers: { Prefer: mergePrefer(ctx.client.options.prefer, ["return=representation"]) },
            prepare: async () => {
                const body = { ...(await table.transformValueToDataverse(value)) } as Record<string, any>;
                if (options?.overriddenCreatedOn !== undefined) {
                    body.overriddencreatedon = toTimestampValue(options.overriddenCreatedOn);
                }
                return { body: JSON.stringify(body) };
            },
            parse: async (response) => {
                const raw = defaultParse(response);
                return await table.transformValueFromDataverse(raw);
            },
            afterSave: async (result) => {
                const recordId = table.getPrimaryId(result);
                if (recordId === undefined) {
                    throw new Error("Created record response did not include its primary key");
                }
                await runTableAfterSave(table, ctx.client, recordId, value);
            },
        });
    }

    updateRecord(id: DataverseKey, value: Partial<Infer<TProperties>>, options?: MutationOptions): BatchOperation<Infer<TProperties>> {
        if (!id) throw new Error("No ID provided");
        const table = this.table;
        const ctx = this.#ctx;
        const transformCtx: TransformContext = { table: table as any, client: ctx.client, recordId: id as string };
        const headers: Record<string, string> = {
            Prefer: mergePrefer(ctx.client.options.prefer, ["return=representation"]),
            "If-Match": options?.ifMatch ?? "*",
        };
        if (options?.ifNoneMatch) headers["If-None-Match"] = options.ifNoneMatch;
        return addOperation<Infer<TProperties>>(ctx, this.#scope, {
            method: "PATCH",
            resource: resource(`${table.entitySetName}(${id})`, tableQuery(table)),
            headers,
            prepare: async () => ({ body: JSON.stringify(await table.transformValueToDataverse(value, transformCtx)) }),
            parse: async (response) => {
                const record = defaultParse(response);
                return await table.transformValueFromDataverse(record);
            },
            afterSave: async () => {
                await runTableAfterSave(table, ctx.client, id as string, value);
            },
        });
    }

    upsertRecord(id: DataverseKey | undefined, value: Partial<Infer<TProperties>>, options?: MutationOptions): BatchOperation<Infer<TProperties>> {
        if (!id) return this.createRecord(value, options);
        const table = this.table;
        const ctx = this.#ctx;
        const transformCtx: TransformContext = { table: table as any, client: ctx.client, recordId: id as string };
        const headers: Record<string, string> = {
            Prefer: mergePrefer(ctx.client.options.prefer, ["return=representation"]),
        };
        if (options?.ifMatch) headers["If-Match"] = options.ifMatch;
        if (options?.ifNoneMatch) headers["If-None-Match"] = options.ifNoneMatch;
        return addOperation<Infer<TProperties>>(ctx, this.#scope, {
            method: "PATCH",
            resource: resource(`${table.entitySetName}(${id})`, tableQuery(table)),
            headers,
            prepare: async () => ({ body: JSON.stringify(await table.transformValueToDataverse(value, transformCtx)) }),
            parse: async (response) => {
                const record = defaultParse(response);
                return await table.transformValueFromDataverse(record);
            },
            afterSave: async (result) => {
                const recordId = table.getPrimaryId(result) ?? (id as string);
                await runTableAfterSave(table, ctx.client, recordId, value);
            },
        });
    }

    deleteRecord(id: DataverseKey, options?: MutationOptions): BatchOperation<GUID> {
        return addDeleteRecord(this.#ctx, this.#scope, this.table.entitySetName, id as string, {
            ifMatch: options?.ifMatch,
        });
    }

    activateRecord(id: DataverseKey): BatchOperation<GUID> {
        return addUpdatePropertyValue(this.#ctx, this.#scope, this.table.entitySetName, id as string, "statecode", 0);
    }

    deactivateRecord(id: DataverseKey): BatchOperation<GUID> {
        return addUpdatePropertyValue(this.#ctx, this.#scope, this.table.entitySetName, id as string, "statecode", 1);
    }

    updatePropertyValue<TKey extends keyof TProperties>(
        key: TKey,
        id: DataverseKey,
        value: Infer<TProperties[TKey]>,
    ): BatchOperation<GUID> {
        const table = this.table;
        const ctx = this.#ctx;
        const prop = table.fields[key] as any;
        if (prop.getReadOnly()) throw new Error(`Cannot update readonly property "${String(key)}"`);

        if (prop.type === "lookupId") {
            const name = ((prop as any).navigationName as string | undefined) ?? prop.schemaName;
            if (value === null) {
                return addDissociateRecord(ctx, this.#scope, table.entitySetName, id as string, name);
            }
            return addAssociateRecord(
                ctx,
                this.#scope,
                table.entitySetName,
                id as string,
                name,
                prop.table.entitySetName,
                value as unknown as string,
            );
        }
        if (prop.type === "navigation") {
            throw new Error(`Cannot batch update navigation property "${String(key)}"; use table associations in the batch instead`);
        }
        if (prop.kind === "value" && prop.afterSave) {
            throw new Error(`Cannot batch update file/image property "${String(key)}"; uploads are not supported inside a batch`);
        }

        const transformCtx: TransformContext = { table: table as any, client: ctx.client, recordId: id as string };
        return addOperation<GUID>(ctx, this.#scope, {
            method: "PUT",
            resource: resource(`${table.entitySetName}(${id})/${prop.logicalName}`),
            prepare: async () => {
                let transformed = prop.transformValueToDataverse(value, transformCtx);
                if (transformed instanceof Promise) transformed = await transformed;
                if (transformed === SKIP) {
                    throw new Error(`Cannot batch update property "${String(key)}"`);
                }
                return { body: JSON.stringify({ value: transformed }) };
            },
            parse: returnIdParser(id as string),
        });
    }

    deletePropertyValue<TKey extends NarrowKeysByValue<TProperties, GenericValueProperty>>(
        key: TKey,
        id: DataverseKey,
    ): BatchOperation<GUID> {
        const prop = this.table.fields[key] as any;
        if (prop.getReadOnly()) throw new Error(`Cannot delete readonly property "${String(key)}"`);
        if (prop.kind === "value") {
            return addDeletePropertyValue(this.#ctx, this.#scope, this.table.entitySetName, id as string, prop.logicalName);
        }
        throw new Error("Cannot delete navigation property values");
    }

    associateRecord<TKey extends NarrowKeysByValue<TProperties, GenericNavigationProperty>>(
        key: TKey,
        id: DataverseKey,
        childId: GUID,
    ): BatchOperation<GUID> {
        const prop = this.table.fields[key] as any;
        if (prop.kind === "navigation") {
            const add = prop.type === "collection" || prop.type === "collectionIds"
                ? addAssociateCollectionRecord
                : addAssociateRecord;
            return add(this.#ctx, this.#scope, this.table.entitySetName, id as string, prop.schemaName, prop.table.entitySetName, childId);
        }
        throw new Error("Can only associate to navigation properties");
    }

    dissociateRecord<TKey extends NarrowKeysByValue<TProperties, GenericNavigationProperty>>(
        key: TKey,
        id: DataverseKey,
        childId?: GUID,
    ): BatchOperation<GUID> {
        const prop = this.table.fields[key] as any;
        if (prop.kind === "navigation") {
            return addDissociateRecord(this.#ctx, this.#scope, this.table.entitySetName, id as string, prop.schemaName, childId);
        }
        throw new Error("Can only dissociate navigation properties");
    }
}

// --- Changeset ---

/** A group of write operations inside a batch that commits atomically. */
export interface DataverseChangeset {
    /** Typed table-level operations scoped to this changeset (writes only). */
    table<TProperties extends GenericProperties>(table: DataverseTable<TProperties>): BatchTable<TProperties>;
    postRecord(entitySetName: Name, value: object, options: PostRecordOptions & { returnRepresentation: false }): BatchOperation<GUID>;
    postRecord(entitySetName: Name, value: object, options?: PostRecordOptions): BatchOperation<any>;
    patchRecord(entitySetName: Name, id: string, value: object, options?: PatchRecordOptions): BatchOperation<any>;
    deleteRecord(entitySetName: Name, id: string, options?: DeleteRecordOptions): BatchOperation<GUID>;
    updatePropertyValue(entitySetName: Name, id: string, propertyName: Name, value: any, options?: RequestOptions & { ifMatch?: string }): BatchOperation<GUID>;
    deletePropertyValue(entitySetName: Name, id: string, propertyName: Name, options?: RequestOptions): BatchOperation<GUID>;
    associateRecord(entitySetName: Name, parentId: string, propertyName: Name, childEntitySetName: Name, childId: string, options?: RequestOptions): BatchOperation<GUID>;
    associateCollectionRecord(entitySetName: Name, parentId: string, propertyName: Name, childEntitySetName: Name, childId: string, options?: RequestOptions): BatchOperation<GUID>;
    dissociateRecord(entitySetName: Name, parentId: string, propertyName: Name, childId?: string, options?: RequestOptions): BatchOperation<GUID>;
    activateRecord(entitySetName: Name, id: string): BatchOperation<GUID>;
    deactivateRecord(entitySetName: Name, id: string): BatchOperation<GUID>;
    executeAction(actionName: string, params?: Record<string, any>): BatchOperation<any>;
    executeBoundAction(entitySetName: Name, actionName: string, params?: Record<string, any>, id?: string): BatchOperation<any>;
    createMultiple(entitySetName: Name, records: Record<string, any>[]): BatchOperation<any>;
    updateMultiple(entitySetName: Name, records: Record<string, any>[]): BatchOperation<any>;
    deleteMultiple(entitySetName: Name, ids: string[]): BatchOperation<any>;
    /** Raw write request (`GET`/`HEAD` are rejected). */
    request(resource: string, init?: BatchRequestInit): BatchOperation<any>;
}

class ChangesetOperations implements DataverseChangeset {
    #ctx: BatchContext;
    #scope: ChangesetScope;

    constructor(ctx: BatchContext, scope: ChangesetScope) {
        this.#ctx = ctx;
        this.#scope = scope;
    }

    table<TProperties extends GenericProperties>(table: DataverseTable<TProperties>): BatchTable<TProperties> {
        return new BatchTable(this.#ctx, this.#scope, table);
    }

    postRecord(entitySetName: Name, value: object, options: PostRecordOptions & { returnRepresentation: false }): BatchOperation<GUID>;
    postRecord(entitySetName: Name, value: object, options?: PostRecordOptions): BatchOperation<any>;
    postRecord(entitySetName: Name, value: object, options: PostRecordOptions = {}) {
        return addPostRecord(this.#ctx, this.#scope, entitySetName, value, options);
    }

    patchRecord(entitySetName: Name, id: string, value: object, options?: PatchRecordOptions) {
        return addPatchRecord(this.#ctx, this.#scope, entitySetName, id, value, options);
    }

    deleteRecord(entitySetName: Name, id: string, options?: DeleteRecordOptions) {
        return addDeleteRecord(this.#ctx, this.#scope, entitySetName, id, options);
    }

    updatePropertyValue(entitySetName: Name, id: string, propertyName: Name, value: any, options?: RequestOptions & { ifMatch?: string }) {
        return addUpdatePropertyValue(this.#ctx, this.#scope, entitySetName, id, propertyName, value, options);
    }

    deletePropertyValue(entitySetName: Name, id: string, propertyName: Name, options?: RequestOptions) {
        return addDeletePropertyValue(this.#ctx, this.#scope, entitySetName, id, propertyName, options);
    }

    associateRecord(entitySetName: Name, parentId: string, propertyName: Name, childEntitySetName: Name, childId: string, options?: RequestOptions) {
        return addAssociateRecord(this.#ctx, this.#scope, entitySetName, parentId, propertyName, childEntitySetName, childId, options);
    }

    associateCollectionRecord(entitySetName: Name, parentId: string, propertyName: Name, childEntitySetName: Name, childId: string, options?: RequestOptions) {
        return addAssociateCollectionRecord(this.#ctx, this.#scope, entitySetName, parentId, propertyName, childEntitySetName, childId, options);
    }

    dissociateRecord(entitySetName: Name, parentId: string, propertyName: Name, childId?: string, options?: RequestOptions) {
        return addDissociateRecord(this.#ctx, this.#scope, entitySetName, parentId, propertyName, childId, options);
    }

    activateRecord(entitySetName: Name, id: string) {
        return addUpdatePropertyValue(this.#ctx, this.#scope, entitySetName, id, "statecode", 0);
    }

    deactivateRecord(entitySetName: Name, id: string) {
        return addUpdatePropertyValue(this.#ctx, this.#scope, entitySetName, id, "statecode", 1);
    }

    executeAction(actionName: string, params?: Record<string, any>) {
        return addExecuteAction(this.#ctx, this.#scope, actionName, params);
    }

    executeBoundAction(entitySetName: Name, actionName: string, params?: Record<string, any>, id?: string) {
        return addExecuteBoundAction(this.#ctx, this.#scope, entitySetName, actionName, params, id);
    }

    createMultiple(entitySetName: Name, records: Record<string, any>[]) {
        return addCreateMultiple(this.#ctx, this.#scope, entitySetName, records);
    }

    updateMultiple(entitySetName: Name, records: Record<string, any>[]) {
        return addUpdateMultiple(this.#ctx, this.#scope, entitySetName, records);
    }

    deleteMultiple(entitySetName: Name, ids: string[]) {
        return addDeleteMultiple(this.#ctx, this.#scope, entitySetName, ids);
    }

    request(resourcePath: string, init: BatchRequestInit = {}) {
        return addRequest(this.#ctx, this.#scope, resourcePath, init);
    }
}

// --- Batch ---

/**
 * A `$batch` builder with operation handles. Create one with `createBatch(client)`,
 * queue operations, call `execute()`, then await individual handles.
 */
export class DataverseBatch {
    #ctx: BatchContext;

    constructor(client: DataverseClient) {
        if (!client) throw new Error("createBatch requires a DataverseClient");
        this.#ctx = {
            client,
            operations: [],
            specs: new WeakMap(),
            scopes: new WeakMap(),
            changesetCount: 0,
            executed: false,
        };
    }

    /** Operations queued in this batch (creation order). */
    get operations(): readonly BatchOperation<any>[] {
        return this.#ctx.operations;
    }

    /** Creates a transactional changeset group. Write operations only. */
    changeset(): DataverseChangeset {
        if (this.#ctx.executed) {
            throw new Error("Cannot add a changeset after batch.execute() has been called");
        }
        const scope: ChangesetScope = { id: ++this.#ctx.changesetCount, operations: [] };
        return new ChangesetOperations(this.#ctx, scope);
    }

    /** Returns a typed table-level operation builder bound to this batch. */
    table<TProperties extends GenericProperties>(table: DataverseTable<TProperties>): BatchTable<TProperties> {
        return new BatchTable(this.#ctx, undefined, table);
    }

    /** Queues an arbitrary request. Objects passed as `body` are JSON-stringified. */
    request(resourcePath: string, init: BatchRequestInit = {}): BatchOperation<any> {
        return addRequest(this.#ctx, undefined, resourcePath, init);
    }

    getRecord(entitySetName: Name, id: string, options?: GetRecordOptions): BatchOperation<any> {
        return addGetRecord(this.#ctx, entitySetName, id, options);
    }

    postRecord(entitySetName: Name, value: object, options: PostRecordOptions & { returnRepresentation: false }): BatchOperation<GUID>;
    postRecord(entitySetName: Name, value: object, options?: PostRecordOptions): BatchOperation<any>;
    postRecord(entitySetName: Name, value: object, options: PostRecordOptions = {}) {
        return addPostRecord(this.#ctx, undefined, entitySetName, value, options);
    }

    patchRecord(entitySetName: Name, id: string, value: object, options?: PatchRecordOptions): BatchOperation<any> {
        return addPatchRecord(this.#ctx, undefined, entitySetName, id, value, options);
    }

    deleteRecord(entitySetName: Name, id: string, options?: DeleteRecordOptions): BatchOperation<GUID> {
        return addDeleteRecord(this.#ctx, undefined, entitySetName, id, options);
    }

    updatePropertyValue(entitySetName: Name, id: string, propertyName: Name, value: any, options?: RequestOptions & { ifMatch?: string }): BatchOperation<GUID> {
        return addUpdatePropertyValue(this.#ctx, undefined, entitySetName, id, propertyName, value, options);
    }

    deletePropertyValue(entitySetName: Name, id: string, propertyName: Name, options?: RequestOptions): BatchOperation<GUID> {
        return addDeletePropertyValue(this.#ctx, undefined, entitySetName, id, propertyName, options);
    }

    getPropertyValue(entitySetName: Name, id: string, propertyName: Name): BatchOperation<any> {
        return addGetPropertyValue(this.#ctx, entitySetName, id, propertyName);
    }

    getAssociatedRecord(entitySetName: Name, id: string, navigationPropertyName: Name, options?: QueryRequestOptions): BatchOperation<any> {
        return addGetAssociatedRecord(this.#ctx, entitySetName, id, navigationPropertyName, options);
    }

    associateRecord(entitySetName: Name, parentId: string, propertyName: Name, childEntitySetName: Name, childId: string, options?: RequestOptions): BatchOperation<GUID> {
        return addAssociateRecord(this.#ctx, undefined, entitySetName, parentId, propertyName, childEntitySetName, childId, options);
    }

    associateCollectionRecord(entitySetName: Name, parentId: string, propertyName: Name, childEntitySetName: Name, childId: string, options?: RequestOptions): BatchOperation<GUID> {
        return addAssociateCollectionRecord(this.#ctx, undefined, entitySetName, parentId, propertyName, childEntitySetName, childId, options);
    }

    dissociateRecord(entitySetName: Name, parentId: string, propertyName: Name, childId?: string, options?: RequestOptions): BatchOperation<GUID> {
        return addDissociateRecord(this.#ctx, undefined, entitySetName, parentId, propertyName, childId, options);
    }

    activateRecord(entitySetName: Name, id: string): BatchOperation<GUID> {
        return addUpdatePropertyValue(this.#ctx, undefined, entitySetName, id, "statecode", 0);
    }

    deactivateRecord(entitySetName: Name, id: string): BatchOperation<GUID> {
        return addUpdatePropertyValue(this.#ctx, undefined, entitySetName, id, "statecode", 1);
    }

    executeAction(actionName: string, params?: Record<string, any>): BatchOperation<any> {
        return addExecuteAction(this.#ctx, undefined, actionName, params);
    }

    executeBoundAction(entitySetName: Name, actionName: string, params?: Record<string, any>, id?: string): BatchOperation<any> {
        return addExecuteBoundAction(this.#ctx, undefined, entitySetName, actionName, params, id);
    }

    executeFunction(functionName: string, params?: Record<string, any>): BatchOperation<any> {
        return addExecuteFunction(this.#ctx, functionName, params);
    }

    executeBoundFunction(entitySetName: Name, id: string, functionName: string, params?: Record<string, any>): BatchOperation<any> {
        return addExecuteBoundFunction(this.#ctx, entitySetName, id, functionName, params);
    }

    createMultiple(entitySetName: Name, records: Record<string, any>[]): BatchOperation<any> {
        return addCreateMultiple(this.#ctx, undefined, entitySetName, records);
    }

    updateMultiple(entitySetName: Name, records: Record<string, any>[]): BatchOperation<any> {
        return addUpdateMultiple(this.#ctx, undefined, entitySetName, records);
    }

    deleteMultiple(entitySetName: Name, ids: string[]): BatchOperation<any> {
        return addDeleteMultiple(this.#ctx, undefined, entitySetName, ids);
    }

    /**
     * Sends the queued operations as one `$batch` request and maps the parsed
     * response parts back onto their operation handles. Per-operation failures
     * reject when the failed handle is awaited; pass `throwOnError: true` to
     * also throw a `DataverseBatchError` from `execute()`.
     */
    async execute(options: BatchExecuteOptions = {}): Promise<BatchExecutionResult> {
        const ctx = this.#ctx;
        if (ctx.executed) throw new Error("Batch has already been executed");
        ctx.executed = true;
        if (ctx.operations.length === 0) {
            return { operations: [], responses: [], raw: "", ok: true, failed: [] };
        }

        const wireOperations: BatchOperation<any>[] = [];
        const emittedScopes = new Set<ChangesetScope>();
        const blueprint: Array<
            | { kind: "operation"; operation: BatchOperation<any> }
            | { kind: "changeset"; scope: ChangesetScope }
        > = [];
        for (const operation of ctx.operations) {
            const scope = ctx.scopes.get(operation);
            if (scope) {
                if (emittedScopes.has(scope)) continue;
                emittedScopes.add(scope);
                blueprint.push({ kind: "changeset", scope });
                wireOperations.push(...scope.operations);
            } else {
                blueprint.push({ kind: "operation", operation });
                wireOperations.push(operation);
            }
        }

        // Resolve async prepare hooks (table value transforms) before serializing.
        const preparedSpecs = new Map<BatchOperation<any>, BatchRequestSpec>();
        for (const operation of wireOperations) {
            const spec = ctx.specs.get(operation)!;
            let prepared = spec;
            if (spec.prepare) {
                const patch = await spec.prepare();
                if (patch) {
                    prepared = {
                        ...spec,
                        method: (patch.method ?? spec.method).toUpperCase(),
                        resource: patch.resource ?? spec.resource,
                        headers: { ...spec.headers, ...(patch.headers ?? {}) },
                        body: patch.body !== undefined ? patch.body : spec.body,
                    };
                }
            }
            preparedSpecs.set(operation, prepared);
        }

        const entries: BatchEntry[] = blueprint.map((entry) =>
            entry.kind === "operation"
                ? { kind: "operation", operation: entry.operation, spec: preparedSpecs.get(entry.operation)! }
                : {
                    kind: "changeset",
                    scope: entry.scope,
                    boundary: `changeset_${entry.scope.id}_${crypto.randomUUID()}`,
                    items: entry.scope.operations.map((item) => ({
                        operation: item,
                        spec: preparedSpecs.get(item)!,
                    })),
                },
        );

        const batchBoundary = `batch_${crypto.randomUUID()}`;
        const body = serializeBatch(batchBoundary, entries);
        const response = await ctx.client.fetch("$batch", {
            raw: true,
            method: "POST",
            headers: { "Content-Type": `multipart/mixed; boundary="${batchBoundary}"` },
            body,
            signal: options.signal,
        }) as Response;

        const raw = await response.text();
        const contentType = response.headers.get("content-type");

        if (!response.ok) {
            let errorBody: any = raw;
            if (/json/i.test(contentType ?? "")) {
                try { errorBody = JSON.parse(raw); } catch { /* keep text */ }
            }
            throw makeHttpError({
                status: response.status,
                statusText: response.statusText,
                ok: false,
                headers: response.headers,
                body: errorBody,
                text: raw,
                entityId: response.headers.get("odata-entityid") ?? undefined,
            });
        }

        if (/json/i.test(contentType ?? "") && !/multipart\/mixed/i.test(contentType ?? "")) {
            let errorBody: any = raw;
            try { errorBody = JSON.parse(raw); } catch { /* keep text */ }
            const parsed: BatchResponse = {
                status: response.status,
                statusText: response.statusText,
                ok: true,
                headers: response.headers,
                body: errorBody,
                text: raw,
                entityId: response.headers.get("odata-entityid") ?? undefined,
            };
            if (getBodyError(errorBody)) throw makeHttpError(parsed);
            throw new Error("Invalid $batch response: expected multipart/mixed");
        }

        const responses = parseBatchResponse(raw, contentType);
        if (responses.length !== wireOperations.length) {
            throw new Error(
                `Invalid $batch response: expected ${wireOperations.length} response part(s), received ${responses.length}`,
            );
        }

        for (let i = 0; i < wireOperations.length; i++) {
            const operation = wireOperations[i]!;
            const part = responses[i]!;
            const spec = preparedSpecs.get(operation)!;
            operation.response = part;
            try {
                operation.result = await spec.parse(part);
            } catch (error) {
                operation.error = error;
            }
        }

        // Table afterSave hooks (files/images/navigation writes) run after the
        // batch response and may issue additional follow-up requests.
        for (const operation of wireOperations) {
            if (operation.error !== undefined) continue;
            const spec = preparedSpecs.get(operation)!;
            if (!spec.afterSave) continue;
            try {
                await spec.afterSave(operation.result);
            } catch (error) {
                operation.error = error;
            }
        }

        const failed = wireOperations.filter((operation) => operation.error !== undefined);
        const result: BatchExecutionResult = {
            operations: ctx.operations,
            responses,
            raw,
            ok: failed.length === 0,
            failed,
        };
        if (options.throwOnError && failed.length > 0) {
            const first = failed[0]!.error;
            const detail = first instanceof Error ? first.message : String(first);
            throw new DataverseBatchError(
                `${failed.length} batch operation(s) failed: ${detail}`,
                failed,
                responses,
                raw,
            );
        }
        return result;
    }
}

/**
 * Creates an explicit `$batch` builder bound to a client. Kept as a standalone
 * function (rather than a `DataverseClient` method) so the batch serializer,
 * parser and operation classes are tree-shaken away when unused.
 *
 * @example
 * const batch = createBatch(client);
 * const account = batch.getRecord("accounts", id, { query: "$select=name" });
 * const updated = batch.patchRecord("accounts", id, { name: "Updated" });
 * await batch.execute();
 * console.log(await account, await updated);
 */
export function createBatch(client: DataverseClient): DataverseBatch {
    return new DataverseBatch(client);
}
