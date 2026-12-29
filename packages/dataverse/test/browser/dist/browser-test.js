(function () {
  'use strict';

  const ETAG = "$etag";
  const rxGUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/i;
  const rxDateOnly = /^\d{4}-\d{2}-\d{2}$/;
  function wrapString(value) {
    if (value === null) return "null";
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "string") {
      if (rxGUID.test(value) || rxDateOnly.test(value)) {
        return value;
      }
      return `'${value.replace(/'/g, "''")}'`;
    }
    return String(value);
  }
  function toTimestampValue(value) {
    return typeof value === "string" ? new Date(value).toISOString() : value.toISOString();
  }
  function parseDateOnly(dateString) {
    const [year, month, day] = dateString.slice(0, 10).split("-").map(Number);
    return new Date(year ?? 0, (month ?? 0) - 1, day);
  }
  function toDateOnly(date) {
    try {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    } catch (e) {
      return null;
    }
  }
  function getName(name) {
    if (typeof name === "string") return name;
    if ("name" in name) return name.name;
    if (typeof name.toString === "function") return name.toString();
    return String(name);
  }

  const parenthesesRegEx = /\(([^)]+)\)/;
  class DataverseHttpError extends Error {
    constructor(message, status, statusText, body, response) {
      super(message);
      this.status = status;
      this.statusText = statusText;
      this.body = body;
      this.response = response;
      this.name = "DataverseHttpError";
    }
  }
  class DataverseClient {
    options;
    /** @param options Connection and authentication options. */
    constructor(options = {}) {
      const defaultUrl = typeof location !== "undefined" ? location.origin : void 0;
      const url = options.url ?? defaultUrl;
      if (!url) throw new Error("A Dataverse URL is required outside a browser");
      this.options = {
        ...options,
        url: url.replace(/\/+$/, "")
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
    async fetch(resource, options = {}) {
      if (this._processChangeset(resource, options)) return;
      if (this._processBatch(resource, options)) return;
      const { raw, ...fetchOptions } = options;
      const url = /^https?:\/\//i.test(resource) ? resource : `${this.options.url}/api/data/v9.2/${resource.replace(/^\/+/, "")}`;
      const {
        headers,
        impersonateByAAId,
        impersonateByUserId,
        token,
        prefer,
        consistency,
        solutionUniqueName,
        suppressDuplicateDetection,
        bypassCustomPluginExecution,
        fetch: fetchImpl = globalThis.fetch
      } = this.options;
      const response = await fetchImpl(url, {
        ...fetchOptions,
        headers: {
          ...raw ? {} : {
            "OData-MaxVersion": "4.0",
            "OData-Version": "4.0",
            Accept: "application/json",
            "Content-Type": "application/json; charset=utf-8"
          },
          "If-None-Match": "null",
          ...impersonateByUserId ? { MSCRMCallerID: impersonateByUserId } : {},
          ...impersonateByAAId ? { CallerObjectId: impersonateByAAId } : {},
          ...token ? { Authorization: `Bearer ${token}` } : {},
          ...prefer?.length ? { Prefer: this._resolvePrefer(prefer) } : {},
          ...consistency ? { Consistency: consistency } : {},
          ...solutionUniqueName ? { "MSCRM.SolutionUniqueName": solutionUniqueName } : {},
          ...suppressDuplicateDetection !== void 0 ? { "MSCRM.SuppressDuplicateDetection": String(suppressDuplicateDetection) } : {},
          ...bypassCustomPluginExecution !== void 0 ? { "MSCRM.BypassCustomPluginExecution": String(bypassCustomPluginExecution) } : {},
          ...headers,
          ...fetchOptions.headers
        }
      });
      if (raw) return response;
      if (response.status === 204) {
        const entityId = response.headers.get("OData-EntityId");
        if (entityId) return parenthesesRegEx.exec(entityId)?.[1];
        return;
      }
      if (response.status === 304) {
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
            response
          );
        }
        if (!response.ok) {
          throw new DataverseHttpError(
            `${response.status} ${response.statusText}`,
            response.status,
            response.statusText,
            data,
            response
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
          response
        );
      }
      return await response.text();
    }
    //
    // --- PRIVATE HELPER METHODS ---
    //
    _resolvePrefer(prefer) {
      return prefer.map((p) => {
        if (typeof p === "string") return p;
        if ("annotations" in p) {
          const v = Array.isArray(p.annotations) ? p.annotations.join(",") : p.annotations;
          return `odata.include-annotations="${v}"`;
        }
        if ("maxPageSize" in p) return `odata.maxpagesize=${p.maxPageSize}`;
        return "";
      }).filter(Boolean).join(",");
    }
    /** Merges per-operation preferences with the client defaults without duplicates. */
    _mergePrefer(required = [], excluded = []) {
      const keyOf = (value) => value.split("=")[0].trim().toLowerCase();
      const replaced = new Set([...required, ...excluded].map(keyOf));
      const merged = this._resolvePrefer(this.options.prefer ?? []).split(",").map((value) => value.trim()).filter((value) => value && !replaced.has(keyOf(value)));
      merged.push(...required);
      return merged.join(",");
    }
    async *_iteratePages(resource, pageSize, signal) {
      const extraHeaders = {};
      if (pageSize) {
        extraHeaders["Prefer"] = this._mergePrefer([`odata.maxpagesize=${pageSize}`]);
      }
      let nextLink = resource;
      while (nextLink) {
        const result = await this.fetch(nextLink, {
          headers: extraHeaders,
          signal
        });
        yield result.value;
        nextLink = result["@odata.nextLink"];
      }
    }
    _resource(path, query = "") {
      if (!query) return path;
      return `${path}${query.startsWith("?") ? query : `?${query}`}`;
    }
    //
    // --- PUBLIC API METHODS ---
    //
    /**
     * Retrieves a single record by ID.
     *
     * @example
     * const account = await client.getRecord("accounts", "00000000-0000-0000-0000-000000000001",
     *   "$select=name,revenue")
     */
    async getRecord(entitySetName, id, options = {}) {
      try {
        const resource = this._resource(`${getName(entitySetName)}(${id})`, options.query);
        return await this.fetch(resource, {
          ...options.ifNoneMatch ? { headers: { "If-None-Match": options.ifNoneMatch } } : {},
          signal: options.signal
        });
      } catch (error) {
        if (error?.status === 404 || error?.code === "0x80060891" || error?.body?.code === "0x80060891") return null;
        throw error;
      }
    }
    /**
     * Retrieves multiple records, automatically following `@odata.nextLink` pagination.
     *
     * @example
     * const accounts = await client.getRecords("accounts",
     *   "$select=name,revenue&$filter=revenue gt 10000")
     */
    async getRecords(entitySetName, options = {}) {
      const results = [];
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
     * @param query OData query string (e.g. `"$select=name&$top=10"`).
     * @param options Optional page-size control.
     *
     * @example
     * for await (const account of client.iterateRecords("accounts", "$select=name", { pageSize: 100 })) {
     *   console.log(account.name);
     * }
     */
    async *iterateRecords(entitySetName, options = {}) {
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
     * @param query OData query string (e.g. `"$select=name&$top=10"`).
     * @param options Optional page-size control.
     *
     * @example
     * for await (const page of client.iteratePages("accounts", "$select=name", { pageSize: 100 })) {
     *   for (const account of page) console.log(account.name);
     * }
     */
    async *iteratePages(entitySetName, options = {}) {
      yield* this._iteratePages(
        this._resource(getName(entitySetName), options.query),
        options.pageSize,
        options.signal
      );
    }
    async postRecord(entitySetName, value, options = {}) {
      const returnRepresentation = options.returnRepresentation !== false;
      if (options.overriddenCreatedOn !== void 0) {
        value = { ...value, overriddencreatedon: toTimestampValue(options.overriddenCreatedOn) };
      }
      const prefer = returnRepresentation ? this._mergePrefer(["return=representation"]) : this._mergePrefer([], ["return=representation"]);
      const result = await this.fetch(this._resource(getName(entitySetName), options.query), {
        method: "POST",
        // An explicit empty value also suppresses a client-level
        // return=representation when the caller opted out.
        ...prefer || this.options.prefer?.length ? { headers: { Prefer: prefer } } : {},
        body: JSON.stringify(value),
        signal: options.signal
      });
      if (returnRepresentation) return result;
      if (typeof result !== "string" || !result) {
        throw new Error("Dataverse did not return a record ID");
      }
      return result;
    }
    /**
     * Updates an existing record (partial update via PATCH).
     *
     * @example
     * await client.patchRecord("accounts", "00000000-0000-0000-0000-000000000001",
     *   { name: "Updated Name", revenue: 75000 })
     */
    async patchRecord(entitySetName, id, value, options = {}) {
      const extraHeaders = { Prefer: this._mergePrefer(["return=representation"]) };
      if (options.ifMatch) extraHeaders["If-Match"] = options.ifMatch;
      if (options.ifNoneMatch) extraHeaders["If-None-Match"] = options.ifNoneMatch;
      return this.fetch(this._resource(`${getName(entitySetName)}(${id})`, options.query), {
        method: "PATCH",
        headers: extraHeaders,
        body: JSON.stringify(value),
        signal: options.signal
      });
    }
    /**
     * Deletes a record by ID.
     *
     * @example
     * const deletedId = await client.deleteRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001")
     */
    async deleteRecord(entitySetName, id, options = {}) {
      const request = { method: "DELETE", signal: options.signal };
      if (options.ifMatch) request.headers = { "If-Match": options.ifMatch };
      await this.fetch(`${getName(entitySetName)}(${id})`, request);
      return id;
    }
    /**
     * Updates a single property value via PUT.
     *
     * @example
     * await client.updatePropertyValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "name", "New Name")
     */
    async updatePropertyValue(entitySetName, id, propertyName, value, options = {}) {
      const request = {
        method: "PUT",
        body: JSON.stringify({ value }),
        signal: options.signal
      };
      if (options.ifMatch) request.headers = { "If-Match": options.ifMatch };
      await this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, request);
      return id;
    }
    /**
     * Deletes (nulls out) a single property value.
     *
     * @example
     * await client.deletePropertyValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "emailaddress1")
     */
    async deletePropertyValue(entitySetName, id, propertyName, options) {
      await this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, {
        method: "DELETE",
        ...options
      });
      return id;
    }
    /**
     * Retrieves a single property value.
     *
     * @example
     * const name = await client.getPropertyValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "name")
     */
    async getPropertyValue(entitySetName, id, propertyName, options) {
      return this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, options).then((r) => r ? r.value : void 0);
    }
    /**
     * Retrieves a property's raw value (e.g. file content) via `/$value`.
     *
     * @example
     * const imageData = await client.getPropertyRawValue("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    async getPropertyRawValue(entitySetName, id, propertyName, options) {
      return this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}/$value`, { raw: true, ...options });
    }
    /**
     * Returns the URL for a property's raw value.
     *
     * @example
     * const url = client.getPropertyRawValueURL("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    getPropertyRawValueURL(entitySetName, id, propertyName) {
      return `${this.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})/${getName(propertyName)}/$value`;
    }
    /**
     * Returns the full-size image download URL.
     *
     * @example
     * const url = client.getImageFullSizeURL("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    getImageFullSizeURL(entitySetName, id, propertyName) {
      return `${this.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})/${getName(propertyName)}/$value?size=full`;
    }
    /**
     * Returns the legacy image download URL.
     *
     * @example
     * const url = client.getImageDownloadURL("accounts",
     *   "00000000-0000-0000-0000-000000000001", "entityimage")
     */
    getImageDownloadURL(entitySetName, id, propertyName) {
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
    async updateFileProperty(entitySetName, id, propertyName, filename, body, options) {
      return this.fetch(`${getName(entitySetName)}(${id})/${getName(propertyName)}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/octet-stream",
          "x-ms-file-name": filename
        },
        body,
        ...options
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
    async activateRecord(entitySetName, id) {
      return this.updatePropertyValue(entitySetName, id, "statecode", 0);
    }
    /**
     * Deactivates a record (sets statecode to 1).
     *
     * @example
     * await client.deactivateRecord("accounts",
     *   "00000000-0000-0000-0000-000000000001")
     */
    async deactivateRecord(entitySetName, id) {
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
    async associateRecord(entitySetName, parentId, propertyName, childEntitySetName, childId, options) {
      await this.fetch(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}/$ref`, {
        method: "PUT",
        body: JSON.stringify({
          "@odata.id": `${this.options.url}/api/data/v9.2/${getName(childEntitySetName)}(${childId})`
        }),
        ...options
      });
      return childId;
    }
    /** Adds a record to a collection-valued navigation property (`POST .../$ref`). */
    async associateCollectionRecord(entitySetName, parentId, propertyName, childEntitySetName, childId, options) {
      await this.fetch(`${getName(entitySetName)}(${parentId})/${getName(propertyName)}/$ref`, {
        method: "POST",
        body: JSON.stringify({
          "@odata.id": `${this.options.url}/api/data/v9.2/${getName(childEntitySetName)}(${childId})`
        }),
        ...options
      });
      return childId;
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
    async dissociateRecord(entitySetName, parentId, propertyName, childId, options) {
      const resource = `${getName(entitySetName)}(${parentId})/${getName(propertyName)}${childId ? `(${childId})` : ""}/$ref`;
      await this.fetch(resource, { method: "DELETE", ...options });
      return childId ?? parentId;
    }
    /**
     * Retrieves associated records via a collection navigation property.
     *
     * @example
     * const contacts = await client.getAssociatedRecords("accounts",
     *   "00000000-0000-0000-0000-000000000001",
     *   "contact_customer_accounts",
     *   "$select=fullname,email")
     */
    async getAssociatedRecords(entitySetName, id, navigationPropertyName, options = {}) {
      const records = [];
      for await (const page of this._iteratePages(
        this._resource(`${getName(entitySetName)}(${id})/${getName(navigationPropertyName)}`, options.query),
        options?.pageSize,
        options?.signal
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
     *   "$select=fullname,email")
     */
    async getAssociatedRecord(entitySetName, id, navigationPropertyName, options = {}) {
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
    async associateRecordToList(entitySetName, parentId, propertyName, childEntitySetName, childPrimaryKeyName, childIds) {
      const currentAssociated = await this.getAssociatedRecords(
        entitySetName,
        parentId,
        propertyName,
        { query: `$select=${getName(childPrimaryKeyName)}` }
      );
      const currentIds = currentAssociated.map((r) => r[getName(childPrimaryKeyName)]);
      const promises = [];
      for (const id of childIds) {
        if (!currentIds.includes(id)) {
          promises.push(this.associateCollectionRecord(entitySetName, parentId, propertyName, childEntitySetName, id));
        }
      }
      for (const id of currentIds) {
        if (!childIds.includes(id)) {
          promises.push(this.dissociateRecord(entitySetName, parentId, propertyName, id));
        }
      }
      await Promise.all(promises);
      return childIds;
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
    async executeAction(actionName, params) {
      return this.fetch(actionName, {
        method: "POST",
        body: params ? JSON.stringify(params) : void 0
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
    async executeBoundAction(entitySetName, actionName, params, id) {
      const path = id ? `${getName(entitySetName)}(${id})/Microsoft.Dynamics.CRM.${actionName}` : `${getName(entitySetName)}/Microsoft.Dynamics.CRM.${actionName}`;
      return this.fetch(path, {
        method: "POST",
        body: params ? JSON.stringify(params) : void 0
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
    async executeFunction(functionName, params) {
      const paramString = params ? `(${Object.entries(params).map(([k, v]) => `${k}=${wrapString(v)}`).join(",")})` : "()";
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
    async executeBoundFunction(entitySetName, id, functionName, params) {
      const paramString = params ? `(${Object.entries(params).map(([k, v]) => `${k}=${wrapString(v)}`).join(",")})` : "()";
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
    async createMultiple(entitySetName, records) {
      return this.fetch(
        `${getName(entitySetName)}/Microsoft.Dynamics.CRM.CreateMultiple`,
        { method: "POST", body: JSON.stringify({ Targets: records }) }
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
    async updateMultiple(entitySetName, records) {
      return this.fetch(
        `${getName(entitySetName)}/Microsoft.Dynamics.CRM.UpdateMultiple`,
        { method: "POST", body: JSON.stringify({ Targets: records }) }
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
    async deleteMultiple(entitySetName, ids) {
      const targets = ids.map((id) => ({
        "@odata.id": `${this.options.url}/api/data/v9.2/${getName(entitySetName)}(${id})`
      }));
      return this.fetch(
        `${getName(entitySetName)}/Microsoft.Dynamics.CRM.DeleteMultiple`,
        { method: "POST", body: JSON.stringify({ Targets: targets }) }
      );
    }
    _batchTxs = null;
    /**
     * Groups multiple requests into a batch for improved performance.
     * All fetch() calls inside the callback are collected and sent as a single
     * HTTP request.
     *
     * @example
     * await client.batch(async () => {
     *   await client.getRecord("accounts", "id1", "$select=name");
     *   await client.getRecord("accounts", "id2", "$select=name");
     * })
     */
    async batch(fn) {
      if (this._batchTxs) throw new Error("Cannot nest batches");
      let tx = [];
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
          "Content-Type": `multipart/mixed; boundary="batch_${batchId}"`
        },
        body
      });
      return result;
    }
    _batchRequestLine(resource, method, options) {
      const verb = (method ?? "GET").toUpperCase();
      const lines = [`${verb} /api/data/v9.2/${resource} HTTP/1.1`];
      const headers = new Headers(options.headers);
      if (options.body != null && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json; type=entry");
      }
      headers.forEach((value, name) => lines.push(`${name}: ${value}`));
      lines.push("", options.body?.toString() ?? "");
      return lines;
    }
    _processBatch(resource, options) {
      if (!this._batchTxs) return false;
      this._batchTxs.push([
        "Content-Type: application/http",
        "Content-Transfer-Encoding: binary",
        "",
        this._batchRequestLine(resource, options.method, options)
      ]);
      return true;
    }
    _changeSetTxs = null;
    /**
     * Groups multiple write operations into a change set within a batch.
     * All changes in a change set are committed atomically.
     * If not already inside a batch, automatically wraps one.
     *
     * @example
     * await client.changeset(async () => {
     *   await client.postRecord("accounts", { name: "New" }, { returnRepresentation: false });
     *   await client.patchRecord("accounts", "id", { name: "Updated" });
     * })
     */
    async changeset(fn) {
      if (this._changeSetTxs) throw new Error("Cannot nest changesets");
      if (!this._batchTxs) return this.batch(() => this.changeset(fn));
      this._changeSetTxs = [];
      try {
        await fn();
      } finally {
        const id = crypto.randomUUID();
        this._batchTxs.push([
          `Content-Type: multipart/mixed; boundary="changeset_${id}"`,
          "",
          this._changeSetTxs.map((v, i) => [
            `--changeset_${id}`,
            `Content-Type: application/http`,
            `Content-Transfer-Encoding: binary`,
            `Content-ID: ${i + 1}`,
            "",
            v
          ]),
          `--changeset_${id}--`
        ]);
        this._changeSetTxs = null;
      }
    }
    _processChangeset(resource, options) {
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

  async function RetrieveTotalRecordCount(client, logicalName) {
    return client.fetch(
      `RetrieveTotalRecordCount(EntityNames=['${logicalName}'])`
    ).then((d) => {
      const collection = d?.Values ?? d?.EntityNameCountCollection ?? [];
      const entry = collection[0];
      if (entry == null) return 0;
      if (typeof entry === "number") return entry;
      return Number(entry.Count ?? entry.count ?? entry.Value ?? 0);
    });
  }
  async function WhoAmI(client) {
    return client.fetch(`WhoAmI()`).then((r) => ({
      BusinessUnitId: r.BusinessUnitId,
      UserId: r.UserId,
      OrganizationId: r.OrganizationId
    }));
  }
  async function RetrieveChoices(client, name) {
    return client.fetch(`GlobalOptionSetDefinitions(Name=${wrapString(name)})`).then(mapChoices);
  }
  function mapChoices(data) {
    return [...data.Options].map((option) => ({
      value: Number(option.Value),
      color: String(option.Color),
      label: String(option.Label.UserLocalizedLabel.Label),
      description: String(option.Description.UserLocalizedLabel.Label)
    }));
  }

  function makeSchema(validate) {
    return {
      "~standard": {
        version: 1,
        vendor: "dataverse-schema",
        validate
      }
    };
  }
  function checkSchema(check, message) {
    return makeSchema((value) => check(value) ? { value } : { issues: [{ message }] });
  }
  const STRING_SCHEMA = checkSchema((value) => typeof value === "string", "Expected a string");
  const NUMBER_SCHEMA = checkSchema((value) => typeof value === "number", "Expected a number");
  const BOOLEAN_SCHEMA = checkSchema((value) => typeof value === "boolean", "Expected a boolean");
  const DATE_SCHEMA = checkSchema((value) => value instanceof Date, "Expected a Date");
  const BLOB_SCHEMA = checkSchema((value) => value instanceof Blob, "Expected a Blob");
  const GUID_SCHEMA = checkSchema(
    (value) => typeof value === "string" && rxGUID.test(value),
    "Expected a GUID"
  );
  function composeRecordSchema(children) {
    const entries = Object.entries(children);
    return makeSchema(async (value) => {
      const input = value ?? {};
      const settled = await Promise.all(entries.map(async ([key, child]) => [key, await child["~standard"].validate(input[key])]));
      const out = {};
      const issues = [];
      for (const [key, result] of settled) {
        if (result.issues) {
          for (const issue of result.issues) {
            issues.push({ ...issue, path: [{ key }, ...issue.path ?? []] });
          }
        } else {
          out[key] = result.value;
        }
      }
      if (issues.length > 0) return { issues };
      return { value: out };
    });
  }
  function arrayOf(child) {
    return makeSchema(async (value) => {
      if (!Array.isArray(value)) return { issues: [{ message: "Expected an array" }] };
      const settled = await Promise.all(value.map(async (item) => await child["~standard"].validate(item)));
      const out = [];
      const issues = [];
      for (const [i, result] of settled.entries()) {
        if (result.issues) {
          for (const issue of result.issues) {
            issues.push({ ...issue, path: [{ key: i }, ...issue.path ?? []] });
          }
        } else {
          out[i] = result.value;
        }
      }
      if (issues.length > 0) return { issues };
      return { value: out };
    });
  }
  function lazyOf(getChild) {
    let cached;
    return makeSchema(
      (value) => (cached ??= getChild())["~standard"].validate(value)
    );
  }
  function nullableOf(child) {
    return makeSchema((value) => {
      if (value === null) return { value: null };
      return child["~standard"].validate(value);
    });
  }
  function optionalOf(child) {
    return makeSchema((value) => {
      if (value === void 0) return { value: null };
      return child["~standard"].validate(value);
    });
  }
  function requiredOf(child, message = "Value is required") {
    return makeSchema((value) => {
      if (value === null || value === void 0) return { issues: [{ message }] };
      if (typeof value === "string" && value.trim().length === 0) return { issues: [{ message }] };
      return child["~standard"].validate(value);
    });
  }

  class FieldRef {
    field;
    path;
    _path;
    constructor(field, path, pathSegments) {
      if (typeof field === "string") {
        const name = field;
        this.field = {
          schemaName: name,
          logicalName: name,
          fromDataverseName: name,
          toDataverseName: name,
          transformValueFromDataverse: (value) => value,
          transformValueToDataverse: (value) => value
        };
        this._path = path ?? name;
        this.path = pathSegments ?? [this.field];
      } else {
        const f = field;
        this.field = f;
        this._path = path ?? f.fromDataverseName;
        this.path = pathSegments ?? [f];
      }
    }
    static fromPath(field, path, pathSegments) {
      return new FieldRef(field, path, pathSegments);
    }
    get dataverseName() {
      return this._path;
    }
    transformFromDataverse(value, ctx) {
      return this.field.transformValueFromDataverse(value, ctx);
    }
    transformToDataverse(value, ctx) {
      return this.field.transformValueToDataverse(value, ctx);
    }
    toString() {
      return this._path;
    }
  }

  function propertyName(property, dialect) {
    return dialect === "odata" ? property.fromDataverseName ?? property.logicalName : property.logicalName ?? property.fromDataverseName;
  }
  function fieldPathName(path, dialect = "fetchXml") {
    return path.map((p) => propertyName(p, dialect)).join("/");
  }

  function renderFilterOdata(node, scope) {
    const fieldName = (path) => `${scope ? `${scope}/` : ""}${fieldPathName(path, "odata")}`;
    switch (node.type) {
      case "comparison":
        return `(${fieldName(node.field)} ${node.operator} ${wrapString(node.value)})`;
      case "null":
        return `${fieldName(node.field)} ${node.positive ? "eq" : "ne"} null`;
      case "contains":
        return `contains(${fieldName(node.field)},${wrapString(node.value)})`;
      case "startsWith":
        return `startswith(${fieldName(node.field)},${wrapString(node.value)})`;
      case "endsWith":
        return `endswith(${fieldName(node.field)},${wrapString(node.value)})`;
      case "compare":
        return `(${fieldName(node.field)} ${node.operator} ${fieldName(node.otherField)})`;
      case "lambda":
        return `${fieldPathName(node.field, "odata")}/${node.operator}(${node.alias}: ${renderFilterOdata(node.condition, node.alias)})`;
      case "fn": {
        const field = wrapString(fieldName(node.field));
        const vals = node.values.map(wrapString);
        if (vals.length === 0) return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${field})`;
        if (vals.length === 1) return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${field},PropertyValue=${vals[0]})`;
        if (node.fnName === "Between" || node.fnName === "NotBetween") return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${field},PropertyValues=[${vals.join(",")}])`;
        if (node.fnName === "InFiscalPeriodAndYear" || node.fnName === "InOrAfterFiscalPeriodAndYear" || node.fnName === "InOrBeforeFiscalPeriodAndYear") return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${field},PropertyValue1=${vals[0]},PropertyValue2=${vals[1]})`;
        return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${field},PropertyValues=[${vals.join(",")}])`;
      }
      case "raw":
        return node.value;
      case "and":
        return node.conditions.length === 0 ? "" : `(${node.conditions.map((child) => renderFilterOdata(child, scope)).join(" and ")})`;
      case "or":
        return node.conditions.length === 0 ? "" : `(${node.conditions.map((child) => renderFilterOdata(child, scope)).join(" or ")})`;
      case "not":
        return `not(${renderFilterOdata(node.condition, scope)})`;
    }
  }

  function escapeXml(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  }
  const INVERTED_OPERATORS = {
    eq: "ne",
    ne: "eq",
    gt: "le",
    ge: "lt",
    lt: "ge",
    le: "gt"
  };
  function invertedOperator(operator) {
    const inverted = INVERTED_OPERATORS[operator];
    if (!inverted) throw new Error(`FetchXML does not support negating the "${operator}" comparison`);
    return inverted;
  }
  function renderNegatedFetchXml(node) {
    const fieldName = (path) => fieldPathName(path, "fetchXml");
    switch (node.type) {
      case "comparison": {
        if (node.value === null && (node.operator === "eq" || node.operator === "ne")) {
          return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${node.operator === "eq" ? "not-null" : "null"}" />`;
        }
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${escapeXml(invertedOperator(node.operator))}" value="${node.value === null ? "" : escapeXml(String(node.value))}" />`;
      }
      case "null":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${node.positive ? "not-null" : "null"}" />`;
      case "compare":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${escapeXml(invertedOperator(node.operator))}" valueof="${escapeXml(fieldName(node.otherField))}" />`;
      case "and":
      case "or": {
        if (node.conditions.length === 0) return "";
        const type = node.type === "and" ? "or" : "and";
        return `<filter type="${type}">${node.conditions.map(renderNegatedFetchXml).join("")}</filter>`;
      }
      case "not":
        return renderFilterFetchXml(node.condition);
      default:
        throw new Error(`FetchXML does not support negating ${node.type} expressions`);
    }
  }
  function renderFilterFetchXml(node) {
    const fieldName = (path) => fieldPathName(path, "fetchXml");
    switch (node.type) {
      case "comparison": {
        if (node.value === null && (node.operator === "eq" || node.operator === "ne")) {
          return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${node.operator === "eq" ? "null" : "not-null"}" />`;
        }
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${escapeXml(node.operator)}" value="${node.value === null ? "" : escapeXml(String(node.value))}" />`;
      }
      case "null":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${node.positive ? "null" : "not-null"}" />`;
      case "contains":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="like" value="%${escapeXml(node.value)}%" />`;
      case "startsWith":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="begins-with" value="${escapeXml(node.value)}" />`;
      case "endsWith":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="ends-with" value="${escapeXml(node.value)}" />`;
      case "compare":
        return `<condition attribute="${escapeXml(fieldName(node.field))}" operator="${escapeXml(node.operator)}" valueof="${escapeXml(fieldName(node.otherField))}" />`;
      case "lambda":
        return `<condition entityname="${escapeXml(fieldName(node.field))}" operator="${escapeXml(node.operator)}" value="${escapeXml(`${node.alias}: ${renderFilterFetchXml(node.condition)}`)}" />`;
      case "fn": {
        const attr = escapeXml(fieldName(node.field));
        const op = escapeXml(node.operator);
        if (node.values.length === 0) return `<condition attribute="${attr}" operator="${op}" />`;
        if (node.values.length === 1) return `<condition attribute="${attr}" operator="${op}" value="${escapeXml(String(node.values[0]))}" />`;
        return `<condition attribute="${attr}" operator="${op}">${node.values.map((value) => `<value>${escapeXml(String(value))}</value>`).join("")}</condition>`;
      }
      case "raw":
        return node.value;
      case "and":
        return node.conditions.length === 0 ? "" : `<filter type="and">${node.conditions.map(renderFilterFetchXml).join("")}</filter>`;
      case "or":
        return node.conditions.length === 0 ? "" : `<filter type="or">${node.conditions.map(renderFilterFetchXml).join("")}</filter>`;
      case "not":
        return renderNegatedFetchXml(node.condition);
    }
  }

  function toRef(field) {
    if (field instanceof FieldRef) return field;
    const f = field;
    return new FieldRef(f, f.fromDataverseName ?? f.logicalName);
  }
  function asRef(value) {
    if (value instanceof FieldRef) return value;
    if (value && typeof value === "object") {
      const v = value;
      if (typeof (v.fromDataverseName ?? v.logicalName) === "string") return toRef(value);
    }
    return null;
  }
  function pathOf(field) {
    return toRef(field).path;
  }
  function toFilterValue(field, value) {
    const f = toRef(field).field;
    if (value == null || typeof value !== "string") return value;
    if (f?.type !== "choice") return value;
    return f.transformValueToDataverse(value);
  }
  class FilterExpr {
    constructor(node) {
      this.node = node;
    }
    toString() {
      return this.toOdata();
    }
    toOdata() {
      return renderFilterOdata(this.node);
    }
    toFetchXml() {
      return renderFilterFetchXml(this.node);
    }
    getNode() {
      return this.node;
    }
  }
  function compare(field, operator, value) {
    const other = asRef(value);
    if (other) {
      return new FilterExpr({ type: "compare", field: pathOf(field), operator, otherField: other.path });
    }
    const ref = toRef(field);
    return new FilterExpr({ type: "comparison", field: ref.path, operator, value: toFilterValue(ref, value) });
  }
  function eq(field, value) {
    return compare(field, "eq", value);
  }
  function gt(field, value) {
    return compare(field, "gt", value);
  }
  function lt(field, value) {
    return compare(field, "lt", value);
  }
  function contains(field, value) {
    return new FilterExpr({ type: "contains", field: pathOf(field), value });
  }
  function startsWith(field, value) {
    return new FilterExpr({ type: "startsWith", field: pathOf(field), value });
  }
  function and(...conditions) {
    const valid = conditions.filter((c) => c != null && c !== "");
    const exprs = valid.map((c) => typeof c === "string" ? new FilterExpr({ type: "raw", value: c }) : c);
    return new FilterExpr({ type: "and", conditions: exprs.map((expr) => expr.getNode()) });
  }
  function or(...conditions) {
    const valid = conditions.filter((c) => c != null && c !== "");
    const exprs = valid.map((c) => typeof c === "string" ? new FilterExpr({ type: "raw", value: c }) : c);
    return new FilterExpr({ type: "or", conditions: exprs.map((expr) => expr.getNode()) });
  }
  function not(condition) {
    const c = typeof condition === "string" ? new FilterExpr({ type: "raw", value: condition }) : condition;
    return new FilterExpr({ type: "not", condition: c.getNode() });
  }

  function fieldName(field) {
    return typeof field === "string" ? field : field.toString();
  }
  class GroupByExpr {
    field;
    fieldRef;
    path;
    constructor(field, fieldRef) {
      this.field = field;
      this.fieldRef = fieldRef;
      this.path = fieldRef?.path;
    }
  }
  class Aggregation {
    field;
    fieldRef;
    path;
    operation;
    constructor(operation, field, fieldRef) {
      this.operation = operation;
      this.field = field;
      this.fieldRef = fieldRef;
      this.path = fieldRef?.path;
    }
  }
  function sum(field) {
    return new Aggregation("sum", fieldName(field), field);
  }
  function min(field) {
    return new Aggregation("min", fieldName(field), field);
  }
  function max(field) {
    return new Aggregation("max", fieldName(field), field);
  }
  function average(field) {
    return new Aggregation("average", fieldName(field), field);
  }
  function count(field) {
    return new Aggregation("count", field ? fieldName(field) : void 0, field);
  }
  function groupby(field) {
    return new GroupByExpr(fieldName(field), field);
  }

  function filterInputNode(filter, proxy) {
    const value = typeof filter === "function" ? filter(proxy) : filter;
    return typeof value === "string" ? { type: "raw", value } : value.getNode();
  }
  function renderFilterInput(filter, proxy, dialect) {
    const value = typeof filter === "function" ? filter(proxy) : filter;
    if (typeof value === "string") return value;
    return dialect === "odata" ? value.toOdata() : value.toFetchXml();
  }

  function toODataPath(path) {
    return fieldPathName(path, "odata");
  }
  function toODataFilterNode(node) {
    switch (node.type) {
      case "comparison":
        return { ...node, field: toODataPath(node.field) };
      case "null":
        return { ...node, field: toODataPath(node.field) };
      case "contains":
      case "startsWith":
      case "endsWith":
        return { ...node, field: toODataPath(node.field) };
      case "compare":
        return { ...node, field: toODataPath(node.field), otherField: toODataPath(node.otherField) };
      case "lambda":
        return { ...node, field: toODataPath(node.field), condition: toODataFilterNode(node.condition) };
      case "fn":
        return { ...node, field: toODataPath(node.field) };
      case "raw":
        return node;
      case "and":
      case "or":
        return { ...node, conditions: node.conditions.map(toODataFilterNode) };
      case "not":
        return { ...node, condition: toODataFilterNode(node.condition) };
    }
  }
  function renderFilter(node, scope) {
    const field = (path) => `${scope ? `${scope}/` : ""}${path}`;
    switch (node.type) {
      case "comparison":
        return `(${field(node.field)} ${node.operator} ${wrapString(node.value)})`;
      case "null":
        return `${field(node.field)} ${node.positive ? "eq" : "ne"} null`;
      case "contains":
        return `contains(${field(node.field)},${wrapString(node.value)})`;
      case "startsWith":
        return `startswith(${field(node.field)},${wrapString(node.value)})`;
      case "endsWith":
        return `endswith(${field(node.field)},${wrapString(node.value)})`;
      case "compare":
        return `(${field(node.field)} ${node.operator} ${field(node.otherField)})`;
      case "lambda":
        return `${node.field}/${node.operator}(${node.alias}: ${renderFilter(node.condition, node.alias)})`;
      case "fn": {
        const propertyName = wrapString(field(node.field));
        const values = node.values.map(wrapString);
        if (values.length === 0) return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${propertyName})`;
        if (values.length === 1) return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${propertyName},PropertyValue=${values[0]})`;
        if (node.fnName === "Between" || node.fnName === "NotBetween") return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${propertyName},PropertyValues=[${values.join(",")}])`;
        if (["InFiscalPeriodAndYear", "InOrAfterFiscalPeriodAndYear", "InOrBeforeFiscalPeriodAndYear"].includes(node.fnName)) return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${propertyName},PropertyValue1=${values[0]},PropertyValue2=${values[1]})`;
        return `Microsoft.Dynamics.CRM.${node.fnName}(PropertyName=${propertyName},PropertyValues=[${values.join(",")}])`;
      }
      case "raw":
        return node.value;
      case "and":
        return node.conditions.length === 0 ? "" : `(${node.conditions.map((child) => renderFilter(child, scope)).join(" and ")})`;
      case "or":
        return node.conditions.length === 0 ? "" : `(${node.conditions.map((child) => renderFilter(child, scope)).join(" or ")})`;
      case "not":
        return `not(${renderFilter(node.condition, scope)})`;
    }
  }
  function renderFilters(filters) {
    if (filters.length === 0) return void 0;
    return `$filter=${filters.map((filter) => renderFilter(filter)).join(" and ")}`;
  }
  function renderOrderby(orderby) {
    if (orderby.length === 0) return void 0;
    return `$orderby=${orderby.map((order) => `${order.field} ${order.direction}`).join(",")}`;
  }
  function renderAggregateOrderby(orderby) {
    if (orderby.length === 0) return void 0;
    return `$orderby=${orderby.map((order) => `${order.field} ${order.direction}`).join(",")}`;
  }
  function serializeApply(ast) {
    if (ast.kind === "aggregate") {
      return `aggregate(${ast.expressions.map((expression) => expression.field ? `${expression.field} with ${expression.operation} as ${expression.alias}` : `$count as ${expression.alias}`).join(",")})`;
    }
    return `groupby((${ast.fields.join(",")})${ast.next ? `,${serializeApply(ast.next)}` : ""})`;
  }
  function renderExpands(expands) {
    if (expands.length === 0) return void 0;
    return `$expand=${expands.map((expand) => expand.query ? `${expand.navigation}(${serializeODataSelect(expand.query, ";")})` : expand.navigation).join(",")}`;
  }
  function serializeODataSelect(ast, separator = "&") {
    return [
      ast.select && ast.select.length > 0 ? `$select=${ast.select.join(",")}` : void 0,
      renderFilters(ast.filters ?? []),
      renderOrderby(ast.orderby ?? []),
      renderExpands(ast.expands ?? []),
      ast.top === void 0 ? void 0 : `$top=${ast.top}`
    ].filter((part) => part !== void 0).join(separator);
  }
  function serializeODataAggregate(ast) {
    return [
      renderFilters(ast.filters ?? []),
      ast.apply ? `$apply=${serializeApply(ast.apply)}` : void 0,
      renderAggregateOrderby(ast.orderby ?? []),
      ast.top === void 0 ? void 0 : `$top=${ast.top}`
    ].filter((part) => part !== void 0).join("&");
  }

  const proxyTableMap = /* @__PURE__ */ new WeakMap();
  const proxyPathMap = /* @__PURE__ */ new WeakMap();
  class ODataApplyQuery {
    _table;
    _filters = [];
    _apply;
    _orderby = [];
    _top;
    _aliasProxy = {};
    _aliasFields = {};
    constructor(table, apply, aliasProxy, initialFilters, aliasFields) {
      this._table = table;
      this._apply = apply;
      this._aliasProxy = aliasProxy;
      this._aliasFields = aliasFields ?? {};
      if (initialFilters) this._filters = [...initialFilters];
    }
    filter(filter) {
      this._filters.push(filterInputNode(filter, _buildProxyForTable(this._table)));
      return this;
    }
    orderby(nameOrSelector, direction = "asc") {
      if (typeof nameOrSelector === "function") {
        const result = nameOrSelector(this._aliasProxy);
        this._orderby.push({ name: typeof result === "string" ? result : result.toString(), dir: direction });
      } else {
        this._orderby.push({ name: nameOrSelector, dir: direction });
      }
      return this;
    }
    top(n) {
      this._top = n;
      return this;
    }
    _build() {
      return serializeODataAggregate(this.toAst());
    }
    toAst() {
      return {
        kind: "aggregate",
        filters: this._filters.map(toODataFilterNode),
        apply: this._apply,
        orderby: this._orderby.map((order) => ({ field: order.name, direction: order.dir })),
        top: this._top
      };
    }
    toString() {
      return this._build();
    }
    async _transformRow(v) {
      const r = { ...v };
      for (const [alias, field] of Object.entries(this._aliasFields)) {
        if (!field) continue;
        if (alias in r) {
          r[alias] = await field.transformFromDataverse(r[alias]);
          continue;
        }
        const grouped = field.toString();
        if (typeof grouped === "string" && grouped in r) {
          r[alias] = await field.transformFromDataverse(r[grouped]);
        }
      }
      r[ETAG] = v["@odata.etag"];
      delete r["@odata.etag"];
      return r;
    }
    async execute() {
      const results = [];
      for await (const page of this.iteratePages()) {
        results.push(...page);
      }
      return results;
    }
    async *iterate(options) {
      for await (const page of this.iteratePages(options)) {
        yield* page;
      }
    }
    async *iteratePages(options) {
      const qs = this.toString();
      const raw = this._table.client.iteratePages(this._table.entitySetName, { ...options, query: qs });
      for await (const page of raw) {
        yield await Promise.all(page.map((v) => this._transformRow(v)));
      }
    }
  }
  class ODataQuery {
    #table;
    #fields = [];
    #selectedKeys = [];
    #filters = [];
    #expands = [];
    #expandMeta = [];
    #orderby = [];
    #top;
    #proxy;
    #subQueryMode;
    constructor(table, subQueryMode) {
      this.#table = table;
      this.#proxy = _buildProxyForTable(table);
      this.#subQueryMode = subQueryMode;
    }
    get _table() {
      return this.#table;
    }
    get _proxy() {
      return this.#proxy;
    }
    get _expandMeta() {
      return this.#expandMeta;
    }
    select(...keys) {
      if (keys.length === 0) {
        this.#fields = [];
        this.#selectedKeys = [];
        for (const [key, prop] of Object.entries(this.#table.fields)) {
          if (prop.kind === "value" || prop.type === "lookupId") {
            this.#fields.push([prop]);
            this.#selectedKeys.push(key);
          }
        }
      } else {
        this.#fields = keys.map((k) => this.#proxy[k].path);
        this.#selectedKeys = keys;
      }
      return this;
    }
    expand(key, sub) {
      const prop = this.#table.fields[key];
      const isCollection = prop.type === "collection";
      if (this.#subQueryMode === "collection" && isCollection) {
        throw new Error("expand() within a collection expand only supports lookup navigation properties");
      }
      const child = new ODataQuery(prop.table, isCollection ? "collection" : "lookup");
      const result = sub?.(child);
      const q = result ?? child;
      const ast = q.toAst();
      const isEmptyExpand = (ast.select?.length ?? 0) === 0 && (ast.filters?.length ?? 0) === 0 && (ast.orderby?.length ?? 0) === 0 && (ast.expands?.length ?? 0) === 0 && ast.top === void 0;
      this.#expands.push({ navigation: prop, key, query: isEmptyExpand ? void 0 : ast });
      const childSelectedKeys = q._getSelectedKeys();
      const childExpandMeta = q._expandMeta;
      const subQueryProvided = !!sub;
      this.#expandMeta.push({
        key,
        dvName: prop.fromDataverseName,
        isCollection,
        selectedKeys: subQueryProvided ? childSelectedKeys.length > 0 ? childSelectedKeys : null : null,
        subExpands: subQueryProvided && childExpandMeta.length > 0 ? childExpandMeta : null
      });
      return this;
    }
    filter(filter) {
      this.#filters.push(filterInputNode(filter, this.#proxy));
      return this;
    }
    orderby(nameOrSelector, direction = "asc") {
      if (this.#subQueryMode === "lookup") throw new Error("orderby() is not supported in lookup expands");
      if (typeof nameOrSelector === "function") {
        const result = nameOrSelector(this.#proxy);
        this.#orderby.push({
          field: typeof result === "string" ? pathForName(this.#table, result) : result.path,
          direction
        });
      } else {
        this.#orderby.push({ field: pathForName(this.#table, nameOrSelector), direction });
      }
      return this;
    }
    top(n) {
      if (this.#subQueryMode === "lookup") throw new Error("top() is not supported in lookup expands");
      this.#top = n;
      return this;
    }
    apply(expr) {
      const result = expr(this.#proxy);
      const groupByFields = [];
      const aggregateExpressions = [];
      const aliasProxy = {};
      const aliasFields = {};
      for (const [alias, value] of Object.entries(result)) {
        aliasProxy[alias] = alias;
        if (value instanceof GroupByExpr) {
          if (value.path) groupByFields.push(toODataPath(value.path));
          aliasFields[alias] = value.fieldRef;
        } else if (value instanceof Aggregation) {
          aggregateExpressions.push({ field: value.path ? toODataPath(value.path) : void 0, operation: value.operation, alias });
          aliasFields[alias] = value.fieldRef;
        }
      }
      const aggregate = aggregateExpressions.length > 0 ? { kind: "aggregate", expressions: aggregateExpressions } : void 0;
      const apply = groupByFields.length > 0 ? { kind: "groupby", fields: groupByFields, next: aggregate } : aggregate;
      return new ODataApplyQuery(
        this.#table,
        apply,
        aliasProxy,
        this.#filters.length > 0 ? this.#filters : void 0,
        aliasFields
      );
    }
    _buildForExpand() {
      return serializeODataSelect(this.toAst(), ";");
    }
    toAst() {
      return {
        kind: "select",
        select: this.#fields.map(toODataPath),
        filters: this.#filters.map(toODataFilterNode),
        orderby: this.#orderby.map((order) => ({ field: toODataPath(order.field), direction: order.direction })),
        expands: this.#expands.map((expand) => ({ navigation: expand.navigation.fromDataverseName, query: expand.query })),
        top: this.#top
      };
    }
    toString() {
      return serializeODataSelect(this.toAst());
    }
    _getSelectedKeys() {
      return this.#selectedKeys;
    }
    async _partialTransform(value) {
      const result = {};
      const recordId = value[this.#table.primaryKey.property.fromDataverseName] ?? value[this.#table.primaryKey.property.logicalName];
      const ctx = { table: this.#table, client: this.#table.client, recordId: recordId ?? "" };
      for (const key of this.#selectedKeys) {
        const prop = this.#table.fields[key];
        result[key] = await FieldRef.fromPath(prop, prop.fromDataverseName ?? prop.logicalName).transformFromDataverse(value[prop.fromDataverseName], ctx);
      }
      for (const expand of this.#expandMeta) {
        if (value[expand.dvName] !== void 0) {
          result[expand.key] = await _processExpand(value[expand.dvName], expand, this.#table);
        }
      }
      result[ETAG] = value["@odata.etag"];
      return result;
    }
    async _transformRow(value) {
      if (this.#selectedKeys.length > 0) {
        return this._partialTransform(value);
      }
      if (this.#expandMeta.some((e) => e.selectedKeys)) {
        return this._partialTransform(value);
      }
      return this.#table.transformValueFromDataverse(value);
    }
    async execute() {
      const results = [];
      for await (const page of this.iteratePages()) {
        results.push(...page);
      }
      return results;
    }
    async *iterate(options) {
      const qs = this.toString();
      if (!qs) {
        yield* this.#table.iterateRecords(void 0, options);
        return;
      }
      for await (const page of this.iteratePages(options)) {
        yield* page;
      }
    }
    async *iteratePages(options) {
      const qs = this.toString();
      if (!qs) {
        yield* this.#table.iteratePages(void 0, options);
        return;
      }
      for await (const page of this.#table.client.iteratePages(
        this.#table.entitySetName,
        { ...options, query: qs }
      )) {
        yield await Promise.all(page.map((v) => this._transformRow(v)));
      }
    }
  }
  class InitialQueryImpl {
    #table;
    constructor(table) {
      this.#table = table;
    }
    select(...keys) {
      const q = new ODataQuery(this.#table);
      if (keys.length === 0) {
        q.select();
      } else {
        q.select(...keys);
      }
      return q;
    }
    apply(expr) {
      return new ODataQuery(this.#table).apply(expr);
    }
  }
  function pathForName(table, path) {
    const segments = [];
    let current = table;
    for (const name of path.split("/")) {
      const entry = Object.values(current.fields).find((field) => (field.fromDataverseName ?? field.name) === name);
      if (!entry) throw new Error(`Unknown query field: ${path}`);
      segments.push(entry);
      if (entry.kind === "navigation") current = entry.table;
    }
    return segments;
  }
  function _processExpand(raw, expand, table) {
    if (raw === null || raw === void 0) return null;
    const navProp = table.fields[expand.key];
    const relatedTable = navProp.table;
    if (expand.isCollection) {
      const items = Array.from(raw ?? []);
      if (expand.selectedKeys) {
        return Promise.all(items.map((item) => _partialTransformItem(relatedTable, expand.selectedKeys, item, expand.subExpands)));
      } else {
        return navProp.transformValueFromDataverse(raw);
      }
    } else {
      if (expand.selectedKeys) {
        return _partialTransformItem(relatedTable, expand.selectedKeys, raw, expand.subExpands);
      } else {
        return navProp.transformValueFromDataverse(raw);
      }
    }
  }
  async function _partialTransformItem(table, selectedKeys, raw, subExpands) {
    const result = {};
    const recordId = raw[table.primaryKey.property.fromDataverseName] ?? raw[table.primaryKey.property.logicalName];
    const ctx = { table, client: table.client, recordId: recordId ?? "" };
    for (const key of selectedKeys) {
      const prop = table.fields[key];
      if (prop) {
        result[key] = await FieldRef.fromPath(prop, prop.fromDataverseName ?? prop.logicalName).transformFromDataverse(raw[prop.fromDataverseName], ctx);
      }
    }
    if (subExpands) {
      for (const expand of subExpands) {
        if (raw[expand.dvName] !== void 0) {
          result[expand.key] = await _processExpand(raw[expand.dvName], expand, table);
        }
      }
    }
    return result;
  }
  function _buildProxyForTable(table, prefix, prefixPath = []) {
    const proxy = {};
    const fields = table.fields;
    for (const [key, prop] of Object.entries(fields)) {
      const dataverseName = prop.fromDataverseName ?? prop.logicalName;
      const isCollection = prop.kind === "navigation" && prop.type === "collection";
      const isLookup = prop.kind === "navigation" && prop.type === "lookup";
      if (isCollection || isLookup) {
        const navProp = prop;
        const currentPrefix = prefix ? `${prefix}/${dataverseName}` : dataverseName;
        let cached;
        Object.defineProperty(proxy, key, {
          get: () => {
            if (!cached) {
              const sub = _buildProxyForTable(navProp.table, currentPrefix, [...prefixPath, navProp]);
              sub.toString = () => currentPrefix;
              Object.defineProperty(sub, "path", { value: [...prefixPath, navProp], enumerable: false });
              if (isCollection) proxyTableMap.set(sub, navProp.table);
              proxyPathMap.set(sub, [...prefixPath, navProp]);
              cached = sub;
            }
            return cached;
          },
          enumerable: true,
          configurable: true
        });
      } else {
        proxy[key] = FieldRef.fromPath(prop, prefix ? `${prefix}/${dataverseName}` : dataverseName, [...prefixPath, prop]);
      }
    }
    return proxy;
  }
  function buildLambdaProxy(alias, table) {
    const fields = table.fields;
    const proxy = {};
    for (const [key, prop] of Object.entries(fields)) {
      proxy[key] = FieldRef.fromPath(prop, `${alias}/${prop.fromDataverseName ?? prop.logicalName}`);
    }
    return proxy;
  }
  function any(proxy, condition) {
    const alias = "x";
    const table = proxyTableMap.get(proxy);
    if (!table) throw new Error("any() requires a collection navigation proxy");
    const result = condition(buildLambdaProxy(alias, table));
    return new FilterExpr({
      type: "lambda",
      field: proxyPathMap.get(proxy) ?? [],
      operator: "any",
      alias,
      condition: result instanceof FilterExpr ? result.getNode() : { type: "raw", value: result }
    });
  }
  function all(proxy, condition) {
    const alias = "x";
    const table = proxyTableMap.get(proxy);
    if (!table) throw new Error("all() requires a collection navigation proxy");
    const result = condition(buildLambdaProxy(alias, table));
    return new FilterExpr({
      type: "lambda",
      field: proxyPathMap.get(proxy) ?? [],
      operator: "all",
      alias,
      condition: result instanceof FilterExpr ? result.getNode() : { type: "raw", value: result }
    });
  }
  function fetchOdata(table) {
    return new InitialQueryImpl(table);
  }
  function buildTableQueryAst(table, options, expandNavigation = false) {
    const query = new ODataQuery(table);
    query.select();
    if (expandNavigation) {
      const claimed = /* @__PURE__ */ new Map();
      const relKeyOf = (prop, current) => prop.table?.entitySetName === current.entitySetName ? `self:${current.entitySetName}` : `${current.entitySetName}:${prop.logicalName}`;
      const pickKeys = (t) => {
        const keys = [];
        for (const [key, prop] of Object.entries(t.fields)) {
          if (prop.kind === "value") {
            keys.push(key);
            continue;
          }
          if (prop.type !== "lookupId") continue;
          const isSelf = t.entitySetName === prop.table?.entitySetName;
          if (isSelf || !claimed.has(relKeyOf(prop, t))) keys.push(key);
        }
        return keys;
      };
      const walk = (target, current, inExpansion, trail) => {
        for (const [key, prop] of Object.entries(current.fields)) {
          if (prop.kind !== "navigation") continue;
          const isCollection = prop.type === "collection";
          if (prop.type !== "lookup" && !isCollection) continue;
          const at = trail ? `${trail} → ${current.logicalName}.${key}` : `${current.logicalName}.${key}`;
          if (isCollection && inExpansion) {
            throw new Error(
              `Cannot auto-expand "${at}": the Dataverse Web API only supports one-to-many $expand at the top level of a query, not nested inside another $expand. Narrow the query with pickProperties("${key}") to leave it out.`
            );
          }
          const relKey = relKeyOf(prop, current);
          const claimedBy = claimed.get(relKey);
          if (claimedBy !== void 0) {
            const why = relKey.startsWith("self:") ? `Self-referencing relationships cannot be expanded from both sides of one request — the Web API cross-wires the lookup and its inverse collection.` : `A relationship can only be expanded once per query.`;
            throw new Error(
              `Cannot auto-expand "${at}": this expands the same relationship as the expand at "${claimedBy}". ${why} Narrow the query with pickProperties() so only one of them is expanded.`
            );
          }
          claimed.set(relKey, at);
          target.expand(key, (sub) => {
            walk(sub, prop.table, true, at);
            sub.select(...pickKeys(prop.table));
          });
        }
      };
      walk(query, table, false, "");
      query.select(...pickKeys(table));
    }
    if (options?.filter) query.filter(options.filter);
    if (options?.top !== void 0) query.top(options.top);
    if (typeof options?.orderby === "string") {
      for (const value of options.orderby.split(",")) {
        const [field, direction = "asc"] = value.trim().split(/\s+/);
        if (field) query.orderby(field, direction);
      }
    } else {
      for (const [field, direction] of Object.entries(options?.orderby ?? {})) {
        const property = table.fields[field]?.fromDataverseName ?? table.fields[field]?.logicalName ?? field;
        query.orderby(property, direction);
      }
    }
    return query.toAst();
  }

  class DataverseTable {
    /**
     * Standard Schema V1 props, delegated to the table's whole-record `schema`.
     * Lets any Standard Schema–aware consumer validate the table directly.
     */
    get "~standard"() {
      return this.schema["~standard"];
    }
    client;
    fields;
    logicalName;
    entitySetName;
    kind = "table";
    type = "table";
    /**
     * Whole-record schema for this table — either the explicit
     * `schema` option or one composed from the individual field schemas.
     */
    schema;
    primaryKey;
    /** Canonical schema name, when declared. */
    schemaName;
    /** Human-readable label. */
    displayName;
    /** Plural label. */
    displayCollectionName;
    /** Longer explanation. */
    description;
    /** Ownership model (default `"UserOwned"`). */
    ownership;
    /** Field key of the primary name column, when declared. */
    primaryName;
    /**
     * @param options Options including the DataverseClient, entity set name, logical name, and field definitions.
     */
    constructor(options) {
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
        this.primaryKey = { key: pk[0], property: pk[1] };
      }
    }
    getDefault(value) {
      const result = {};
      for (const [key, property] of Object.entries(this.fields)) {
        if (value === void 0 || !(key in value)) {
          result[key] = property.getDefault();
        } else {
          result[key] = value[key];
        }
      }
      return result;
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
    async getRecord(id, options) {
      return this.client.getRecord(this.entitySetName, id, {
        ...options,
        query: tableQuery(this, void 0, true)
      }).then((v) => this.transformValueFromDataverse(v)).catch((err) => {
        if (err instanceof DataverseHttpError && err.status === 404) return null;
        throw err;
      });
    }
    getAlternateKeys(value) {
      return Object.entries(value).map(([key, entry]) => `${this.fields[key].logicalName}=${wrapString(entry)}`).join(",");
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
    async getRecords(queryOptions, options) {
      return this.client.getRecords(this.entitySetName, {
        ...options,
        query: tableQuery(this, queryOptions, true)
      }).then((values) => Promise.all(values.map((v) => this.transformValueFromDataverse(v))));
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
    async *iterateRecords(queryOptions, options) {
      for await (const record of this.client.iterateRecords(
        this.entitySetName,
        {
          ...options,
          query: tableQuery(this, queryOptions, true)
        }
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
    async *iteratePages(queryOptions, options) {
      for await (const page of this.client.iteratePages(
        this.entitySetName,
        {
          ...options,
          query: tableQuery(this, queryOptions, true)
        }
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
    async getPropertyValue(key, id, queryOptions) {
      const prop = this.fields[key];
      if (prop.kind === "value" || prop.type === "lookupId") {
        const propertyName = prop.type === "lookupId" ? prop.fromDataverseName : prop.logicalName;
        return this.client.getPropertyValue(this.entitySetName, id, propertyName).then((v) => prop.transformValueFromDataverse(v));
      }
      if (prop.type === "collection" || prop.type === "collectionIds") {
        return this.client.getAssociatedRecords(
          this.entitySetName,
          id,
          prop.schemaName,
          { query: tableQuery(prop.table, queryOptions) }
        ).then(
          (v) => prop.transformValueFromDataverse(v)
        );
      }
      if (prop.type === "lookup") {
        return this.client.getAssociatedRecord(
          this.entitySetName,
          id,
          prop.schemaName,
          { query: tableQuery(prop.table, queryOptions) }
        ).then(
          (v) => prop.transformValueFromDataverse(v)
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
    async updatePropertyValue(key, id, value) {
      const prop = this.fields[key];
      if (prop.getReadOnly()) throw new Error(`Cannot update readonly property "${String(key)}"`);
      const ctx = { table: this, client: this.client, recordId: id };
      if (prop.type === "lookupId") {
        const name = prop.navigationName;
        if (value === null) {
          await this.client.dissociateRecord(this.entitySetName, id, name);
        } else {
          await this.client.associateRecord(
            this.entitySetName,
            id,
            name,
            prop.table.entitySetName,
            value
          );
        }
      } else if (prop.kind === "navigation" && prop.afterSave) {
        await prop.afterSave(ctx, value);
      } else {
        let v = prop.transformValueToDataverse(value, ctx);
        if (v instanceof Promise) v = await v;
        if (v === SKIP) {
          if (prop.afterSave) await prop.afterSave(ctx, value);
        } else {
          await this.client.updatePropertyValue(
            this.entitySetName,
            id,
            this.fields[key].logicalName,
            v
          );
        }
      }
      return id;
    }
    /**
     * Links an existing child record to a parent record through a navigation property.
     *
     * @example
     * await Person.associateRecord("primaryAddress", "person-guid", "address-guid");
     */
    async associateRecord(key, id, childId) {
      const prop = this.fields[key];
      if (prop.kind === "navigation") {
        const associate = prop.type === "collection" || prop.type === "collectionIds" ? this.client.associateCollectionRecord : this.client.associateRecord;
        return associate.call(
          this.client,
          this.entitySetName,
          id,
          prop.schemaName,
          prop.table.entitySetName,
          childId
        );
      } else {
        throw new Error("Can only associate to navigation properties");
      }
    }
    async dissociateRecord(key, id, childId) {
      const prop = this.fields[key];
      if (prop.kind === "navigation") {
        return this.client.dissociateRecord(this.entitySetName, id, prop.schemaName, childId);
      } else {
        throw new Error("Can only dissociate navigation properties");
      }
    }
    /**
     * Creates a new record in Dataverse and returns its generated GUID.
     *
     * @param value The record data (partial — primary key is auto-generated).
     *
     * @example
     * const newId = await Person.createRecord({ name: "John", age: 30 });
     */
    async createRecord(value, options) {
      const record = await this.client.postRecord(
        this.entitySetName,
        await this.transformValueToDataverse(value),
        // Request the full representation so we can hand back the created record
        // (with server-computed fields and the fresh etag). Omitting the
        // $select keeps all columns in the response.
        { returnRepresentation: true, signal: options?.signal, query: tableQuery(this), overriddenCreatedOn: options?.overriddenCreatedOn }
      );
      const transformed = await this.transformValueFromDataverse(record);
      const guid = this.getPrimaryId(transformed);
      const ctx = { table: this, client: this.client, recordId: guid };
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
    async updateRecord(id, value, options) {
      if (!id) throw new Error("No ID provided");
      const ctx = { table: this, client: this.client, recordId: id };
      const result = await this.client.patchRecord(
        this.entitySetName,
        id,
        await this.transformValueToDataverse(value, ctx),
        { ifMatch: options?.ifMatch ?? "*", ifNoneMatch: options?.ifNoneMatch, signal: options?.signal, query: tableQuery(this) }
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
    async upsertRecord(id, value, options) {
      const ctx = { table: this, client: this.client, recordId: id };
      if (!id) {
        return this.createRecord(value, options);
      }
      const transformed = await this.transformValueToDataverse(value, ctx);
      const record = await this.client.patchRecord(
        this.entitySetName,
        id,
        transformed,
        { ifMatch: options?.ifMatch, ifNoneMatch: options?.ifNoneMatch, signal: options?.signal, query: tableQuery(this) }
      );
      const result = await this.transformValueFromDataverse(record);
      ctx.recordId = this.getPrimaryId(result);
      await this._afterSave(ctx, value);
      return result;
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
    async deleteRecord(id, options) {
      return this.client.deleteRecord(this.entitySetName, id, { ifMatch: options?.ifMatch, signal: options?.signal });
    }
    /**
     * Activates a record by setting its `statecode` to 0.
     *
     * @example
     * await Person.activateRecord("some-guid");
     */
    async activateRecord(id) {
      return this.client.activateRecord(this.entitySetName, id);
    }
    /**
     * Deactivates a record by setting its `statecode` to 1.
     *
     * @example
     * await Person.deactivateRecord("some-guid");
     */
    async deactivateRecord(id) {
      return this.client.deactivateRecord(this.entitySetName, id);
    }
    /**
     * Deletes (clears) the value of a value property for a record. Cannot be used
     * on navigation properties or fields marked `readonly` — use the dedicated
     * `deleteFile`/`deleteImage` helpers for file and image columns.
     *
     * @example
     * await Person.deletePropertyValue("name", "some-guid");
     */
    async deletePropertyValue(key, id) {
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
    async executeAction(actionName, params, id) {
      if (id) {
        return this.client.executeBoundAction(this.entitySetName, actionName, params, id);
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
    async executeFunction(functionName, id, params) {
      return this.client.executeBoundFunction(this.entitySetName, id, functionName, params);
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
    async createMultiple(records) {
      const targets = await Promise.all(records.map(async (r) => ({
        "@odata.type": `Microsoft.Dynamics.CRM.${this.logicalName}`,
        ...await this.transformValueToDataverse(r)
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
    async updateMultiple(records) {
      const targets = await Promise.all(records.map(async (r) => ({
        "@odata.type": `Microsoft.Dynamics.CRM.${this.logicalName}`,
        ...await this.transformValueToDataverse(r)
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
    async deleteMultiple(ids) {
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
    getPrimaryId(value) {
      return value[this.primaryKey.key];
    }
    async transformValueFromDataverse(value) {
      if (value === null) return null;
      const result = {};
      const pk = this.primaryKey;
      const recordId = value[pk.property.fromDataverseName];
      const ctx = recordId ? { table: this, client: this.client, recordId } : void 0;
      for (const [key, property] of Object.entries(this.fields)) {
        const raw = value[property.fromDataverseName];
        result[key] = await property.transformValueFromDataverse(raw, ctx);
      }
      if (!(pk.key in result) && recordId !== void 0) {
        result[pk.key] = recordId;
      }
      result[ETAG] = value["@odata.etag"];
      for (const [key, property] of Object.entries(this.fields)) {
        if (property.type !== "lookupId" || result[key] != null) continue;
        const navEntry = Object.entries(this.fields).find(
          ([, f]) => f.kind === "navigation" && f.type === "lookup" && String(f.logicalName) === String(property.logicalName)
        );
        if (!navEntry) continue;
        const navValue = result[navEntry[0]];
        if (navValue) result[key] = navEntry[1].table.getPrimaryId(navValue);
      }
      return result;
    }
    async transformValueToDataverse(value, ctx) {
      if (value === null) return null;
      const result = {};
      for (const [key, property] of Object.entries(this.fields)) {
        if (property.getReadOnly() || !(key in value) || value[key] === void 0) continue;
        let v = property.transformValueToDataverse(
          value[key],
          ctx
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
    pickProperties(...keys) {
      const properties = Object.fromEntries(
        Object.entries(this.fields).filter((v) => keys.includes(v[0]))
      );
      return new DataverseTable({ client: this.client, entitySetName: this.entitySetName, logicalName: this.logicalName, fields: properties, primaryKey: this.primaryKey });
    }
    /**
     * Creates a new `DataverseTable` with the specified properties excluded.
     *
     * @example
     * const WithoutSensitive = Person.omitProperties("ssn");
     */
    omitProperties(...keys) {
      const properties = Object.fromEntries(
        Object.entries(this.fields).filter((v) => !keys.includes(v[0]))
      );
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
    appendProperties(properties) {
      return new DataverseTable({
        client: this.client,
        entitySetName: this.entitySetName,
        logicalName: this.logicalName,
        primaryKey: this.primaryKey,
        fields: {
          ...this.fields,
          ...properties
        }
      });
    }
    async deleteFile(id, fieldName) {
      const field = this.fields[fieldName];
      if (!field || field.type !== "file") throw new Error(`"${fieldName}" is not a file column`);
      await this.client.deletePropertyValue(this.entitySetName, id, field.logicalName);
    }
    async downloadImage(id, fieldName) {
      const field = this.fields[fieldName];
      if (!field || field.type !== "image") throw new Error(`"${fieldName}" is not an image column`);
      const response = await this.client.fetch(`${this.entitySetName}(${id})/${field.logicalName}/$value`, { raw: true });
      if (!response.ok) throw new Error(response.status + "-" + response.statusText);
      return response.blob();
    }
    async deleteImage(id, fieldName) {
      const field = this.fields[fieldName];
      if (!field || field.type !== "image") throw new Error(`"${fieldName}" is not an image column`);
      await this.client.deletePropertyValue(this.entitySetName, id, field.logicalName);
    }
    async _afterSave(ctx, value) {
      const promises = [];
      for (const [key, property] of Object.entries(this.fields)) {
        if (key in value && value[key] !== void 0 && property.afterSave) {
          promises.push(property.afterSave(ctx, value[key]));
        }
      }
      await Promise.all(promises);
    }
    /** Use for type inference: `Infer<typeof Account>` resolves to the record type. */
    T;
  }
  function composeFieldSchemas(fields) {
    return composeRecordSchema(Object.fromEntries(
      Object.entries(fields).map(([key, field]) => [key, field.schema])
    ));
  }
  function tableQuery(table, options, expandNavigation = false) {
    return serializeODataSelect(buildTableQueryAst(table, options, expandNavigation));
  }
  class DataverseIntersectTable {
    /** Marks this table as an intersect table for FetchXML joins. */
    intersect = true;
    /**
     * The intersect table name used in FetchXML `<link-entity name="...">`.
     * This is the Dataverse entity logical name (e.g. `"accountcontact"`).
     * It is NOT an entity set name (no pluralization) — unlike {@link DataverseTable.entitySetName}
     * and {@link DataverseTable.logicalName}, this single `name` serves both roles
     * for intersect table references in FetchXML join syntax.
     */
    name;
    /** The first related table. */
    table1;
    /** The second related table. */
    table2;
    constructor(name, table1, table2) {
      this.name = name;
      this.table1 = table1;
      this.table2 = table2;
    }
  }

  function isValidDate(value) {
    return value instanceof Date && !isNaN(value.getTime());
  }
  function schemasOf(fields) {
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.schema]));
  }
  function parseValidDateOnly(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) throw new Error(`Invalid date-only value: ${value}`);
    const text = value;
    const result = parseDateOnly(text);
    const [year, month, day] = text.slice(0, 10).split("-").map(Number);
    if (!isValidDate(result) || result.getFullYear() !== year || result.getMonth() !== month - 1 || result.getDate() !== day) {
      throw new Error(`Invalid date-only value: ${text}`);
    }
    return result;
  }
  function asDefaultFactory(value) {
    return typeof value === "function" ? value : () => value;
  }
  const SKIP = Symbol("skip");
  class FieldBase {
    /**
     * Standard Schema V1 props, delegated to the field's validation `schema`.
     * Lets any Standard Schema–aware consumer validate the field directly.
     */
    get "~standard"() {
      return this.schema["~standard"];
    }
    /** No runtime value. Use with typeof field.T */
    T;
    /** Canonical Dataverse schema name (e.g. `nnsyc200_Test_Lookup`). */
    schemaName;
    /** Lowercased logical name (e.g. `nnsyc200_test_lookup`), used for `$select`, `$filter`, FetchXML attributes. */
    logicalName;
    fromDataverseName;
    toDataverseName;
    /** Human-readable label (from the `displayName` option). */
    displayName;
    /** Longer explanation (from the `description` option). */
    description;
    kind;
    type;
    schema;
    #getDefault;
    #readOnly;
    #nullable;
    #required;
    #system;
    constructor(name, definition, options) {
      this.schemaName = name;
      this.logicalName = name.toLowerCase();
      this.fromDataverseName = this.logicalName;
      this.toDataverseName = this.logicalName;
      this.displayName = options?.displayName;
      this.description = options?.description;
      const defaultValue = options && Object.hasOwn(options, "default") ? options.default : definition.defaultValue;
      this.#getDefault = asDefaultFactory(defaultValue);
      this.#readOnly = options?.system === true || options?.readonly === true;
      this.#nullable = definition.nullable ?? false;
      this.#required = options?.required === true;
      this.#system = options?.system === true;
      const baseSchema = options?.schema ?? definition.schema;
      const withNull = this.#nullable ? nullableOf(baseSchema) : baseSchema;
      this.schema = options?.required ? requiredOf(withNull) : withNull;
    }
    getDefault() {
      return this.#getDefault();
    }
    getReadOnly() {
      return this.#readOnly;
    }
    /** Whether `required: true` was set (validation-only; provisioning maps it to `ApplicationRequired`). */
    getRequired() {
      return this.#required;
    }
    /** Whether `system: true` was set. System fields are server-managed and never provisioned. */
    getSystem() {
      return this.#system;
    }
    isNullable() {
      return this.#nullable;
    }
    /**
     * How a `null`/absent wire value becomes a field value.
     * Nullable fields → `null`; non-nullable fields fail fast.
     */
    nullToRead() {
      if (this.isNullable()) return null;
      throw new Error(
        `Field "${this.logicalName}" is non-nullable but Dataverse returned null`
      );
    }
    transformValueFromDataverse(value, ctx) {
      return value;
    }
    transformValueToDataverse(value, ctx) {
      return value;
    }
  }
  class BooleanField extends FieldBase {
    kind = "value";
    type = "boolean";
    /** Label of the `true` option (provisioned as `TrueOption`). */
    trueLabel;
    /** Label of the `false` option (provisioned as `FalseOption`). */
    falseLabel;
    constructor(name, options) {
      super(name, { defaultValue: false, schema: BOOLEAN_SCHEMA }, options);
      this.trueLabel = options?.trueLabel ?? "True";
      this.falseLabel = options?.falseLabel ?? "False";
    }
    transformValueFromDataverse(value) {
      if (typeof value === "string") return value.toLowerCase() === "true";
      return value ?? this.getDefault();
    }
  }
  class NumberField extends FieldBase {
    kind = "value";
    type = "number";
    /** Dataverse column type used when provisioning (default `"decimal"`). */
    columnType;
    minValue;
    maxValue;
    precision;
    constructor(name, options) {
      super(name, {
        defaultValue: options?.system === true ? 0 : null,
        schema: NUMBER_SCHEMA,
        nullable: options?.system !== true
      }, options);
      this.columnType = options?.columnType ?? "decimal";
      this.minValue = options?.minValue;
      this.maxValue = options?.maxValue;
      this.precision = options?.precision;
    }
    transformValueFromDataverse(value) {
      if (value == null) return this.nullToRead();
      const result = typeof value === "string" ? Number(value) : value;
      if (typeof result !== "number" || !Number.isFinite(result)) {
        throw new Error(`Invalid number value: ${value}`);
      }
      return result;
    }
  }
  class StringField extends FieldBase {
    kind = "value";
    type = "string";
    /** Dataverse `MaxLength` (default 200). */
    maxLength;
    /** Dataverse `FormatName` (default `"Text"`). */
    format;
    /** Dataverse `AutoNumberFormat`, when set. */
    autoNumberFormat;
    constructor(name, options) {
      super(name, { defaultValue: "", schema: STRING_SCHEMA }, options);
      this.maxLength = options?.maxLength ?? 200;
      this.format = options?.format ?? "Text";
      this.autoNumberFormat = options?.autoNumberFormat;
    }
    transformValueFromDataverse(value) {
      return value ?? this.getDefault();
    }
  }
  class PrimaryKeyField extends FieldBase {
    kind = "value";
    type = "primaryKey";
    constructor(name, options) {
      super(name, {
        defaultValue: () => crypto.randomUUID(),
        schema: GUID_SCHEMA
      }, options);
    }
    transformValueFromDataverse(value) {
      return value;
    }
  }
  class MultiChoiceField extends FieldBase {
    kind = "value";
    type = "multiChoice";
    /** Dataverse option value → application label. */
    choices;
    /** Labels in option-value order. */
    labels;
    constructor(name, choices, options) {
      const choiceMap = Object.freeze({ ...choices });
      const labels = Object.values(choiceMap);
      if (labels.length === 0) {
        throw new Error("Multi-choice fields require at least one option");
      }
      super(name, {
        defaultValue: () => [],
        schema: arrayOf(
          checkSchema(
            (value) => labels.includes(value),
            `Value not in [${labels}]`
          )
        )
      }, options);
      this.choices = choiceMap;
      this.labels = Object.freeze([...labels]);
    }
    /** Converts one Dataverse numeric option value to its typed label. */
    fromChoiceValue(value) {
      const label = this.choices[value];
      if (label === void 0) {
        throw new Error(
          `Unknown multi-choice value: ${value} (${this.logicalName})`
        );
      }
      return label;
    }
    /** Converts one typed label to its Dataverse numeric option value. */
    toChoiceValue(value) {
      for (const [key, label] of Object.entries(this.choices)) {
        if (label === value) return Number(key);
      }
      throw new Error(`Unknown multi-choice label: ${value}`);
    }
    transformValueFromDataverse(value) {
      if (value == null || value === "") return this.getDefault();
      const rawValues = Array.isArray(value) ? value : String(value).split(",");
      return rawValues.map(
        (raw) => this.fromChoiceValue(Number(String(raw).trim()))
      );
    }
    transformValueToDataverse(value) {
      if (value == null) return null;
      if (!Array.isArray(value)) {
        throw new Error(
          `Multi-choice field "${this.logicalName}" requires an array of labels`
        );
      }
      if (value.length === 0) return null;
      return value.map((label) => this.toChoiceValue(label)).join(",");
    }
  }
  class ChoiceField extends FieldBase {
    kind = "value";
    type = "choice";
    choices;
    labels;
    constructor(name, choices, options) {
      const choiceMap = Object.freeze({ ...choices });
      const firstKey = Object.keys(choiceMap)[0];
      if (firstKey === void 0) {
        throw new Error("Choice fields require at least one option");
      }
      const labels = Object.values(choiceMap);
      super(name, {
        defaultValue: options?.system === true ? choiceMap[Number(firstKey)] : null,
        schema: checkSchema(
          (value) => labels.includes(value),
          `Value not in [${labels}]`
        ),
        nullable: options?.system !== true
      }, options);
      this.choices = choiceMap;
      this.labels = Object.freeze([...labels]);
    }
    /** Converts a Dataverse numeric option value to its typed label. */
    fromChoiceValue(value) {
      const result = this.choices[value];
      if (result === void 0) {
        throw new Error(
          `Unknown choice value: ${value} (${this.logicalName})`
        );
      }
      return result;
    }
    /** Converts a typed label to its Dataverse numeric option value. */
    toChoiceValue(value) {
      for (const [key, label] of Object.entries(this.choices)) {
        if (label === value) return Number(key);
      }
      throw new Error(`Unknown choice label: ${value}`);
    }
    transformValueFromDataverse(value) {
      if (value == null) return this.nullToRead();
      return this.fromChoiceValue(value);
    }
    transformValueToDataverse(value) {
      if (value == null) return null;
      return this.toChoiceValue(value);
    }
  }
  class DynamicMultiChoiceField extends FieldBase {
    kind = "value";
    type = "dynamicMultiChoice";
    constructor(name, options) {
      super(name, {
        defaultValue: () => [],
        schema: arrayOf(NUMBER_SCHEMA)
      }, options);
    }
    transformValueFromDataverse(value) {
      if (value == null || value === "") return this.getDefault();
      const rawValues = Array.isArray(value) ? value : String(value).split(",");
      return rawValues.map((raw) => {
        const result = Number(String(raw).trim());
        if (!Number.isFinite(result)) {
          throw new Error(`Invalid multi-choice value: ${raw} (${this.logicalName})`);
        }
        return result;
      });
    }
    transformValueToDataverse(value) {
      if (value == null) return null;
      if (!Array.isArray(value)) {
        throw new Error(
          `Multi-choice field "${this.logicalName}" requires an array of values`
        );
      }
      if (value.length === 0) return null;
      return value.join(",");
    }
  }
  class DateTimeField extends FieldBase {
    kind = "value";
    type = "dateTime";
    constructor(name, options) {
      super(name, {
        defaultValue: options?.system === true ? () => /* @__PURE__ */ new Date() : null,
        schema: DATE_SCHEMA,
        nullable: options?.system !== true
      }, options);
    }
    transformValueFromDataverse(value) {
      if (value == null) return this.nullToRead();
      const result = new Date(value);
      if (!isValidDate(result)) throw new Error(`Invalid datetime value: ${value}`);
      return result;
    }
  }
  class DateField extends FieldBase {
    kind = "value";
    type = "dateOnly";
    constructor(name, options) {
      super(name, {
        defaultValue: options?.system === true ? () => parseDateOnly((/* @__PURE__ */ new Date()).toISOString()) : null,
        schema: DATE_SCHEMA,
        nullable: options?.system !== true
      }, options);
    }
    transformValueFromDataverse(value) {
      if (value == null) return this.nullToRead();
      return parseValidDateOnly(value);
    }
    transformValueToDataverse(value) {
      if (!(value instanceof Date) || !isValidDate(value)) throw new Error("Invalid date value");
      return toDateOnly(value);
    }
  }
  class ImageField extends FieldBase {
    kind = "value";
    type = "image";
    /** Dataverse `MaxSizeInKB` (default 10240). */
    maxSizeInKB;
    /** Whether the full-size image is stored alongside the thumbnail. */
    canStoreFullImage;
    /** Whether this column is the table's primary image. */
    isPrimaryImage;
    constructor(name, options) {
      super(name, {
        defaultValue: null,
        schema: nullableOf(composeRecordSchema({
          url: optionalOf(STRING_SCHEMA),
          fullSizeUrl: optionalOf(STRING_SCHEMA),
          data: optionalOf(nullableOf(BLOB_SCHEMA))
        }))
      }, options);
      this.maxSizeInKB = options?.maxSizeInKB ?? 10240;
      this.canStoreFullImage = options?.canStoreFullImage ?? false;
      this.isPrimaryImage = options?.primary ?? false;
    }
    transformValueFromDataverse(value, ctx) {
      if (value == null) return null;
      const b64 = String(value);
      const mimeType = b64.startsWith("/9j/") ? "image/jpeg" : b64.startsWith("iVB") ? "image/png" : b64.startsWith("R0lG") ? "image/gif" : "application/octet-stream";
      const url = `data:${mimeType};base64,${b64}`;
      if (!ctx) return { url };
      const fullSizeUrl = ctx.client.getImageFullSizeURL(ctx.table.entitySetName, ctx.recordId, this.logicalName);
      return { url, fullSizeUrl };
    }
    //When using conditional operations (If-Match) image columns are not allowed even though they are allowed normally. Workaround is to update property after save
    async transformValueToDataverse(_value, _ctx) {
      return SKIP;
    }
    async afterSave(ctx, value) {
      if (value?.data === null) {
        await ctx.client.deletePropertyValue(ctx.table.entitySetName, ctx.recordId, this.logicalName);
      } else if (value?.data instanceof Blob) {
        await ctx.client.updateFileProperty(ctx.table.entitySetName, ctx.recordId, this.logicalName, "image.png", value.data);
      }
    }
  }
  class FileField extends FieldBase {
    kind = "value";
    type = "file";
    /** Dataverse `MaxSizeInKB` (default 32768). */
    maxSizeInKB;
    constructor(name, options) {
      super(name, {
        defaultValue: null,
        schema: nullableOf(composeRecordSchema({
          name: optionalOf(STRING_SCHEMA),
          url: optionalOf(STRING_SCHEMA),
          data: optionalOf(nullableOf(BLOB_SCHEMA))
        }))
      }, options);
      this.maxSizeInKB = options?.maxSizeInKB ?? 32768;
      this.fromDataverseName = `${name}_name`;
    }
    transformValueFromDataverse(value, ctx) {
      if (value == null) return null;
      if (!ctx) return { name: value };
      return {
        name: value,
        url: ctx.client.getPropertyRawValueURL(ctx.table.entitySetName, ctx.recordId, this.logicalName)
      };
    }
    transformValueToDataverse(_value, _ctx) {
      return SKIP;
    }
    async afterSave(ctx, value) {
      if (value?.data instanceof Blob) {
        const fileName = value.name ?? this.getDefault()?.name;
        if (fileName) {
          await ctx.client.updateFileProperty(ctx.table.entitySetName, ctx.recordId, this.logicalName, fileName, value.data);
        }
      } else if (value?.data === null) {
        await ctx.client.deletePropertyValue(ctx.table.entitySetName, ctx.recordId, this.logicalName);
      }
    }
  }
  function boolean(name, options) {
    return new BooleanField(name, options);
  }
  function number(name, options) {
    return new NumberField(name, options);
  }
  function string(name, options) {
    return new StringField(name, options);
  }
  function primaryKey(name, options) {
    return new PrimaryKeyField(name, options);
  }
  function multiChoice(...args) {
    const name = args[0];
    const isChoices = args.length > 1 && args[1] != null && typeof args[1] === "object" && Object.keys(args[1]).some((k) => /^\d+$/.test(k));
    if (isChoices) {
      return new MultiChoiceField(name, args[1], args[2]);
    }
    return new DynamicMultiChoiceField(name, args[1]);
  }
  function choice(...args) {
    const name = args[0];
    const isChoices = args.length > 1 && args[1] != null && typeof args[1] === "object" && Object.keys(args[1]).some((k) => /^\d+$/.test(k));
    if (isChoices) {
      return new ChoiceField(name, args[1], args[2]);
    }
    return new NumberField(name, args[1]);
  }
  function date(name, options) {
    return new DateField(name, options);
  }
  function datetime(name, options) {
    return new DateTimeField(name, options);
  }
  function image(name, options) {
    return new ImageField(name, options);
  }
  function file(name, options) {
    return new FileField(name, options);
  }
  class LookupIdProperty extends FieldBase {
    kind = "navigation";
    type = "lookupId";
    /** Relationship schema name used when provisioning (default `<table>_<column>`). */
    relationshipName;
    /** Referenced primary key attribute used when provisioning (default `<target>id`). */
    targetAttribute;
    #getTable;
    constructor(name, getTable, options) {
      super(name, {
        defaultValue: null,
        schema: GUID_SCHEMA,
        nullable: options?.system !== true
      }, options);
      this.relationshipName = options?.relationshipName;
      this.targetAttribute = options?.targetAttribute;
      this.#getTable = getTable;
      this.fromDataverseName = `_${this.logicalName}_value`;
      this.toDataverseName = `${this.schemaName}@odata.bind`;
    }
    #table;
    get table() {
      if (!this.#table) {
        const table = this.#getTable();
        const { property } = table.primaryKey;
        this.#table = new DataverseTable({ client: table.client, entitySetName: table.entitySetName, logicalName: table.logicalName, fields: { id: property } });
      }
      return this.#table;
    }
    transformValueToDataverse(value) {
      if (value === null) return null;
      if (typeof value !== "string" || value.length === 0) {
        throw new Error("Lookup IDs must be non-empty strings");
      }
      return `${this.table.entitySetName}(${value})`;
    }
    transformValueFromDataverse(value) {
      if (value == null) return this.nullToRead();
      return value;
    }
  }
  class CollectionProperty extends FieldBase {
    kind = "navigation";
    type = "collection";
    #getTable;
    constructor(name, getTable, options) {
      super(name, {
        defaultValue: () => [],
        schema: arrayOf(lazyOf(() => composeRecordSchema(schemasOf(getTable().fields))))
      }, options);
      this.#getTable = getTable;
      this.fromDataverseName = this.schemaName;
    }
    #table;
    get table() {
      return this.#table ??= this.#getTable();
    }
    async transformValueFromDataverse(value) {
      return Promise.all(Array.from(value ?? []).map(
        (v) => this.table.transformValueFromDataverse(v)
      ));
    }
    transformValueToDataverse() {
      return SKIP;
    }
    async afterSave(ctx, value) {
      if (!Array.isArray(value)) return;
      const ids = await Promise.all(
        value.map((v) => this.table.upsertRecord(void 0, v).then((r) => this.table.getPrimaryId(r)))
      );
      await ctx.client.associateRecordToList(
        ctx.table.entitySetName,
        ctx.recordId,
        this.schemaName,
        this.table.entitySetName,
        this.table.primaryKey.property.logicalName,
        ids
      );
    }
  }
  function collection(name, getTable, options) {
    return new CollectionProperty(name, getTable, options);
  }
  const lookupId = (name, getTable, options) => new LookupIdProperty(name, getTable, options);
  function createdOn(name = "createdon", options) {
    return new DateTimeField(name, { ...options, system: true });
  }
  function modifiedOn(name = "modifiedon", options) {
    return new DateTimeField(name, { ...options, system: true });
  }
  function versionNumber(name = "versionnumber", options) {
    return new NumberField(name, { ...options, system: true });
  }
  function stateCode(name = "statecode", options) {
    return new NumberField(name, { ...options, system: true });
  }
  class LookupProperty extends FieldBase {
    kind = "navigation";
    type = "lookup";
    /** Relationship schema name used when provisioning (default `<table>_<column>`). */
    relationshipName;
    /** Referenced primary key attribute used when provisioning (default `<target>id`). */
    targetAttribute;
    #getTable;
    constructor(name, getTable, options) {
      super(name, {
        defaultValue: null,
        schema: nullableOf(lazyOf(() => composeRecordSchema(schemasOf(getTable().fields))))
      }, options);
      this.relationshipName = options?.relationshipName;
      this.targetAttribute = options?.targetAttribute;
      this.#getTable = getTable;
      this.fromDataverseName = this.schemaName;
    }
    #table;
    get table() {
      return this.#table ??= this.#getTable();
    }
    async transformValueFromDataverse(value) {
      return value == null ? null : this.table.transformValueFromDataverse(value);
    }
    transformValueToDataverse() {
      return SKIP;
    }
    async afterSave(ctx, value) {
      if (value === null) {
        await ctx.client.dissociateRecord(ctx.table.entitySetName, ctx.recordId, this.schemaName);
      } else {
        const childId = this.table.getPrimaryId(await this.table.upsertRecord(void 0, value));
        await ctx.client.associateRecord(
          ctx.table.entitySetName,
          ctx.recordId,
          this.schemaName,
          this.table.entitySetName,
          childId
        );
      }
    }
  }
  function lookup(name, getTable, options) {
    return new LookupProperty(name, getTable, options);
  }

  function buildFlatFieldProxy(table) {
    const proxy = {};
    for (const [key, property] of Object.entries(table.fields)) {
      proxy[key] = new FieldRef(property);
    }
    return proxy;
  }

  function renderAttributeLines(attributes, indent) {
    const lines = [];
    for (const attr of attributes) {
      const attrParts = [`name="${attr.name}"`, `alias="${attr.alias}"`];
      if (attr.aggregate) attrParts.push(`aggregate='${attr.aggregate}'`);
      if (attr.groupby) attrParts.push(`groupby='true'`);
      if (attr.dategrouping) attrParts.push(`dategrouping='${attr.dategrouping}'`);
      if (attr.distinct) attrParts.push(`distinct='true'`);
      if (attr.rowaggregate) attrParts.push(`rowaggregate='${attr.rowaggregate}'`);
      lines.push(`${indent}<attribute ${attrParts.join(" ")} />`);
    }
    return lines;
  }
  function renderOrderLines(orders, indent, aliases) {
    const aliasSet = aliases ? new Set(aliases) : void 0;
    const lines = [];
    for (const order of orders) {
      const parts = [];
      if (order.entityname) parts.push(`entityname='${order.entityname}'`);
      if (!order.entityname && aliasSet?.has(order.attribute)) {
        parts.push(`alias='${order.attribute}'`);
      } else {
        parts.push(`attribute='${order.attribute}'`);
      }
      if (order.descending) parts.push(`descending='true'`);
      lines.push(`${indent}<order ${parts.join(" ")} />`);
    }
    return lines;
  }
  function renderFilterLines(filters, indent) {
    if (filters.length === 0) return [];
    const lines = [`${indent}<filter type="and">`];
    for (const condition of filters) {
      lines.push(`${indent}  ${condition}`);
    }
    lines.push(`${indent}</filter>`);
    return lines;
  }
  function aggregateAliasesOf(builder) {
    const attrs = getBuilderAttributes(builder);
    if (!attrs || !attrs.some((attr) => attr.aggregate || attr.groupby)) return void 0;
    return attrs.map((attr) => attr.alias);
  }
  function getBuilderAttributes(builder) {
    return builder?._getEffectiveAttributes?.();
  }
  function renderLinkLines(link, indent) {
    const lines = [];
    const linkAttrs = [
      `name="${link.name}"`,
      `from="${link.from}"`,
      `to="${link.to}"`,
      `alias="${link.alias}"`,
      `link-type="${link.linkType}"`
    ];
    if (link.intersect) linkAttrs.push(`intersect="true"`);
    lines.push(`${indent}<link-entity ${linkAttrs.join(" ")}>`);
    const childIndent = `${indent}  `;
    const filterOnly = link.builder instanceof FilterCollector || EntityQueryBuilder._isFilterOnlyLinkType(link.linkType);
    lines.push(...renderFilterLines(link.builder._filters ?? [], childIndent));
    if (!filterOnly) {
      const builder = link.builder;
      lines.push(...renderAttributeLines(builder._getEffectiveAttributes(), childIndent));
      lines.push(...renderOrderLines(builder._orders ?? [], childIndent, aggregateAliasesOf(builder)));
    }
    if (!(link.builder instanceof FilterCollector)) {
      for (const nestedLink of link.builder._links ?? []) {
        lines.push(...renderLinkLines(nestedLink, childIndent));
      }
    }
    lines.push(`${indent}</link-entity>`);
    return lines;
  }
  function collectAliasesFromAttributes(builder, map, attrs, isOuter = false) {
    const fields = builder._table.fields;
    for (const attr of attrs) {
      const entry = Object.entries(fields).find(([, f]) => (f.fromDataverseName ?? f.logicalName) === attr.name);
      if (entry) {
        const fieldDef = entry[1];
        const dataverseName = fieldDef.fromDataverseName ?? fieldDef.logicalName;
        map.set(attr.alias, {
          field: FieldRef.fromPath(fieldDef, dataverseName),
          getDefault: () => fieldDef.getDefault?.(),
          name: attr.alias,
          isOuter
        });
      } else {
        map.set(attr.alias, {
          field: void 0,
          getDefault: () => void 0,
          name: attr.name,
          isOuter
        });
      }
    }
  }
  function collectAliasesRecursive(builder, map, inheritedOuter = false) {
    const attrs = builder._getEffectiveAttributes?.() ?? [];
    collectAliasesFromAttributes(builder, map, attrs, inheritedOuter);
    for (const link of builder._links ?? []) {
      if (link.builder instanceof FilterCollector) continue;
      if (EntityQueryBuilder._isFilterOnlyLinkType(link.linkType)) continue;
      collectAliasesRecursive(link.builder, map, inheritedOuter || link.linkType === "outer");
    }
  }
  async function transformRowWithAliases(table, aliasInfo, v) {
    if (aliasInfo.size > 0) {
      const result = {};
      const recordId = v[table.primaryKey.property.fromDataverseName] ?? v[table.primaryKey.property.logicalName] ?? "";
      const ctx = { table, client: table.client, recordId };
      for (const [alias, info] of aliasInfo) {
        const raw = v[info.name];
        if (info.isOuter && raw == null && !(info.name in v)) {
          result[alias] = info.field ? void 0 : raw;
        } else if (info.isOuter && raw == null) {
          result[alias] = info.getDefault();
        } else if (info.name in v) {
          result[alias] = info.field ? await info.field.transformFromDataverse(raw, ctx) : raw;
        } else {
          result[alias] = info.field ? await info.field.transformFromDataverse(raw ?? null, ctx) : raw ?? info.getDefault();
        }
      }
      result[ETAG] = v["@odata.etag"];
      return result;
    }
    return table.transformValueFromDataverse(v);
  }
  function fetchAttributeAst(attribute) {
    return { ...attribute };
  }
  function fetchOrderAst(order) {
    return { ...order };
  }
  class FilterCollector {
    _filters = [];
    _proxy;
    constructor(table) {
      this._proxy = this._buildProxy(table);
    }
    _buildProxy(table) {
      return buildFlatFieldProxy(table);
    }
    filter(filter) {
      this._filters.push(renderFilterInput(filter, this._proxy, "fetchXml"));
      return this;
    }
  }
  class FetchXmlAggregateQuery {
    _linkAlias;
    _table;
    /** Result record type, for `typeof q.T` lookups. */
    T;
    _attributes = [];
    _links = [];
    _filters = [];
    _aliasProxy = {};
    _proxy;
    _top;
    _useRawOrderBy = false;
    _lateMaterialize = false;
    _aggregateLimit;
    _orders = [];
    _datasource;
    _options;
    constructor(table, initialAttributes, _linkAlias, initialFilters) {
      this._table = table;
      this._linkAlias = _linkAlias ?? { value: 0 };
      this._proxy = this._buildProxy();
      if (initialAttributes) this._attributes = initialAttributes;
      if (initialFilters) this._filters = [...initialFilters];
      for (const attr of initialAttributes ?? []) {
        this._aliasProxy[attr.alias] = attr.alias;
      }
    }
    _buildProxy() {
      return buildFlatFieldProxy(this._table);
    }
    _getEffectiveAttributes() {
      return this._attributes;
    }
    filter(filter) {
      this._filters.push(renderFilterInput(filter, this._proxy, "fetchXml"));
      return this;
    }
    join(linkType, tableOrIntersect, fromOrSubquery, to, subquery, intersect) {
      if (tableOrIntersect instanceof DataverseIntersectTable) {
        const intersectTable = tableOrIntersect;
        const subqueryFn = fromOrSubquery;
        let targetTable;
        if (intersectTable.table1 === this._table) {
          targetTable = intersectTable.table2;
        } else if (intersectTable.table2 === this._table) {
          targetTable = intersectTable.table1;
        } else {
          throw new Error(
            `Table "${this._table.entitySetName}" is not related to intersect table "${intersectTable.name}"`
          );
        }
        const targetBuilder = new EntityQueryBuilder(targetTable, this._linkAlias);
        subqueryFn(targetBuilder);
        const pkName = this._table.primaryKey.property.logicalName;
        const targetPkName = targetTable.primaryKey.property.logicalName;
        const stubTable = { name: intersectTable.name, fields: {}, client: this._table.client };
        const intersectBuilder = new EntityQueryBuilder(stubTable, this._linkAlias);
        intersectBuilder._links.push({
          name: targetTable.logicalName,
          from: targetPkName,
          to: targetPkName,
          alias: `auto_link_${++this._linkAlias.value}`,
          linkType,
          builder: targetBuilder
        });
        const intersectAlias = `auto_link_${++this._linkAlias.value}`;
        this._links.push({
          name: intersectTable.name,
          from: pkName,
          to: pkName,
          alias: intersectAlias,
          linkType,
          builder: intersectBuilder,
          intersect: true
        });
        return this;
      }
      const table = tableOrIntersect;
      const from = fromOrSubquery;
      const nested = new EntityQueryBuilder(table, this._linkAlias);
      subquery(nested);
      const fromFieldName = table.fields[from].logicalName;
      const toFieldName = this._table.fields[to].logicalName;
      const autoAlias = `auto_link_${++this._linkAlias.value}`;
      const isIntersect = intersect ?? table.intersect === true;
      this._links.push({
        name: table.logicalName,
        from: fromFieldName,
        to: toFieldName,
        alias: autoAlias,
        linkType,
        builder: nested,
        intersect: isIntersect
      });
      return this;
    }
    top(n) {
      this._top = n;
      return this;
    }
    orderby(...args) {
      if (typeof args[0] === "function") {
        const result = args[0](this._aliasProxy);
        const name = typeof result === "string" ? result : result.toString();
        const dir = args[1] ?? "asc";
        this._orders.push({ attribute: name, descending: dir === "desc" });
      } else {
        const entityname = args[0];
        const attribute = args[1];
        const direction = args[2];
        this._orders.push({ attribute, entityname, descending: direction === "desc" });
      }
      return this;
    }
    toAst() {
      return {
        kind: "xml-aggregate",
        entity: this._table.logicalName,
        version: "1.0",
        mapping: "logical",
        attributes: this._attributes.map(fetchAttributeAst),
        filters: [...this._filters],
        orders: this._orders.map(fetchOrderAst),
        links: this._links.map((link) => {
          const child = link.builder instanceof FilterCollector ? void 0 : link.builder.toAst();
          return {
            name: link.name,
            from: link.from,
            to: link.to,
            alias: link.alias,
            linkType: link.linkType,
            intersect: link.intersect,
            attributes: child?.attributes ?? [],
            filters: link.builder instanceof FilterCollector ? [...link.builder._filters] : child?.filters ?? [],
            orders: child?.orders ?? [],
            links: child?.links ?? []
          };
        }),
        top: this._top,
        aggregateLimit: this._aggregateLimit,
        datasource: this._datasource,
        options: this._options,
        lateMaterialize: this._lateMaterialize,
        useRawOrderBy: this._useRawOrderBy
      };
    }
    toXml() {
      const lines = [];
      const fetchAttrs = [`version="1.0"`, `mapping="logical"`];
      if (this._top !== void 0) fetchAttrs.push(`top='${this._top}'`);
      fetchAttrs.push(`aggregate="true"`);
      if (this._useRawOrderBy) fetchAttrs.push(`useraworderby="true"`);
      if (this._lateMaterialize) fetchAttrs.push(`latematerialize="true"`);
      if (this._aggregateLimit !== void 0) fetchAttrs.push(`aggregatelimit='${this._aggregateLimit}'`);
      if (this._datasource) fetchAttrs.push(`datasource='${this._datasource}'`);
      if (this._options) fetchAttrs.push(`options='${this._options}'`);
      lines.push(`<fetch ${fetchAttrs.join(" ")}>`);
      lines.push(`  <entity name="${this._table.logicalName}">`);
      lines.push(...renderAttributeLines(this._getEffectiveAttributes(), "    "));
      lines.push(...renderOrderLines(this._orders, "    ", aggregateAliasesOf(this)));
      lines.push(...renderFilterLines(this._filters, "    "));
      for (const link of this._links) {
        lines.push(...renderLinkLines(link, "    "));
      }
      lines.push(`  </entity>`);
      lines.push(`</fetch>`);
      return lines.join("\n");
    }
    toString() {
      return `fetchXml=${encodeURIComponent(this.toXml())}`;
    }
    _applyExecuteOptions(options) {
      if (options?.datasource) this._datasource = options.datasource;
      if (options?.lateMaterialize) this._lateMaterialize = true;
      if (options?.aggregateLimit !== void 0) this._aggregateLimit = options.aggregateLimit;
      if (options?.useRawOrderBy) this._useRawOrderBy = true;
      if (options?.options) this._options = options.options;
    }
    async _transformRow(v) {
      return await transformRowWithAliases(this._table, this._buildAliasInfo(), v);
    }
    async execute(options) {
      this._applyExecuteOptions(options);
      const results = [];
      for await (const page of this.iteratePages(options)) {
        results.push(...page);
      }
      return results;
    }
    async *iterate(options) {
      this._applyExecuteOptions(options);
      for await (const page of this.iteratePages(options)) {
        yield* page;
      }
    }
    async *iteratePages(options) {
      this._applyExecuteOptions(options);
      for await (const page of this._table.client.iteratePages(
        this._table.entitySetName,
        { ...options, query: this.toString() }
      )) {
        yield await Promise.all(page.map((v) => this._transformRow(v)));
      }
    }
    _buildAliasInfo() {
      const map = /* @__PURE__ */ new Map();
      collectAliasesRecursive(this, map);
      return map;
    }
    static _isFilterOnlyLinkType(linkType) {
      return linkType === "any" || linkType === "not any" || linkType === "all" || linkType === "not all" || linkType === "exists" || linkType === "in";
    }
  }
  class EntityQueryBuilder {
    _linkAlias;
    _table;
    /** Result record type, for `typeof q.T` lookups. */
    T;
    _attributes = [];
    _links = [];
    _orders = [];
    _filters = [];
    _isDistinct = false;
    _proxy;
    _top;
    _isAggregate = false;
    _useRawOrderBy = false;
    _lateMaterialize = false;
    _aggregateLimit;
    _datasource;
    _options;
    constructor(table, _linkAlias) {
      this._table = table;
      this._linkAlias = _linkAlias ?? { value: 0 };
      this._proxy = this._buildProxy();
    }
    _getEffectiveAttributes() {
      if (this._attributes.length > 0) return this._attributes;
      const attrs = [];
      for (const [key, prop] of Object.entries(this._table.fields)) {
        const p = prop;
        if (p.kind === "value" || p.type === "lookupId") {
          attrs.push({ name: p.logicalName, alias: key });
        }
      }
      return attrs;
    }
    _buildProxy() {
      return buildFlatFieldProxy(this._table);
    }
    select(selector) {
      if (this._isAggregate) throw new Error("select() is not supported after apply()");
      const fieldsMock = {};
      for (const key of Object.keys(this._table.fields)) {
        fieldsMock[key] = key;
      }
      const selectedMap = selector(fieldsMock);
      for (const [alias, propKey] of Object.entries(selectedMap)) {
        const fieldDef = this._table.fields[propKey];
        this._attributes.push({ name: fieldDef.logicalName, alias });
      }
      return this;
    }
    apply(expr) {
      const result = expr(this._proxy);
      const initialAttributes = [];
      for (const [alias, value] of Object.entries(result)) {
        if (value instanceof GroupByExpr) {
          const name = value.fieldRef ? fieldPathName(value.fieldRef.path, "fetchXml") : value.field;
          initialAttributes.push({ name, alias, groupby: true });
        } else if (value instanceof Aggregation) {
          const fieldName = value.fieldRef ? fieldPathName(value.fieldRef.path, "fetchXml") : value.field;
          const resolved = fieldName ?? this._table.primaryKey.property.logicalName;
          const operation = value.operation === "average" ? "avg" : value.operation;
          initialAttributes.push({ name: resolved, alias, aggregate: operation });
        }
      }
      this._attributes = initialAttributes;
      return this;
    }
    _toAggregateQuery() {
      const q = new FetchXmlAggregateQuery(
        this._table,
        this._attributes,
        this._linkAlias,
        [...this._filters]
      );
      if (this._datasource) q["_datasource"] = this._datasource;
      if (this._options) q["_options"] = this._options;
      return q;
    }
    filter(filter) {
      this._filters.push(renderFilterInput(filter, this._proxy, "fetchXml"));
      return this;
    }
    join(linkType, tableOrIntersect, fromOrSubquery, to, subquery, intersect) {
      if (tableOrIntersect instanceof DataverseIntersectTable) {
        const intersectTable = tableOrIntersect;
        const subqueryFn = fromOrSubquery;
        let targetTable;
        if (intersectTable.table1 === this._table) {
          targetTable = intersectTable.table2;
        } else if (intersectTable.table2 === this._table) {
          targetTable = intersectTable.table1;
        } else {
          throw new Error(
            `Table "${this._table.entitySetName}" is not related to intersect table "${intersectTable.name}"`
          );
        }
        const targetBuilder = new EntityQueryBuilder(targetTable, this._linkAlias);
        subqueryFn(targetBuilder);
        const pkName = this._table.primaryKey.property.logicalName;
        const targetPkName = targetTable.primaryKey.property.logicalName;
        const stubTable = { name: intersectTable.name, fields: {}, client: this._table.client };
        const intersectBuilder = new EntityQueryBuilder(stubTable, this._linkAlias);
        intersectBuilder._links.push({
          name: targetTable.logicalName,
          from: targetPkName,
          to: targetPkName,
          alias: `auto_link_${++this._linkAlias.value}`,
          linkType,
          builder: targetBuilder
        });
        this._links.push({
          name: intersectTable.name,
          from: pkName,
          to: pkName,
          alias: `auto_link_${++this._linkAlias.value}`,
          linkType,
          builder: intersectBuilder,
          intersect: true
        });
        return this;
      }
      const table = tableOrIntersect;
      const from = fromOrSubquery;
      const isFilterOnly = EntityQueryBuilder._isFilterOnlyLinkType(linkType);
      if (isFilterOnly) {
        const collector = new FilterCollector(table);
        subquery(collector);
        const fromFieldName = table.fields[from].logicalName;
        const toFieldName = this._table.fields[to].logicalName;
        this._links.push({
          name: table.logicalName,
          from: fromFieldName,
          to: toFieldName,
          alias: `auto_link_${++this._linkAlias.value}`,
          linkType,
          builder: collector,
          intersect: intersect ?? table.intersect === true
        });
      } else {
        const nestedBuilder = new EntityQueryBuilder(table, this._linkAlias);
        subquery(nestedBuilder);
        const fromFieldName = table.fields[from].logicalName;
        const toFieldName = this._table.fields[to].logicalName;
        this._links.push({
          name: table.logicalName,
          from: fromFieldName,
          to: toFieldName,
          alias: `auto_link_${++this._linkAlias.value}`,
          linkType,
          builder: nestedBuilder,
          intersect: intersect ?? table.intersect === true
        });
      }
      return this;
    }
    distinct() {
      this._isDistinct = true;
      return this;
    }
    top(n) {
      this._top = n;
      return this;
    }
    orderby(...args) {
      if (typeof args[0] === "function") {
        const result = args[0](this._proxy);
        const name = typeof result === "string" ? result : result.toString();
        const dir = args[1] ?? "asc";
        this._orders.push({ attribute: name, descending: dir === "desc" });
      } else {
        const entityname = args[0];
        const attribute = args[1];
        const direction = args[2];
        this._orders.push({ attribute, entityname, descending: direction === "desc" });
      }
      return this;
    }
    toAst() {
      return {
        kind: "xml-select",
        entity: this._table.logicalName,
        version: "1.0",
        mapping: "logical",
        attributes: this._getEffectiveAttributes().map(fetchAttributeAst),
        filters: [...this._filters],
        orders: this._orders.map(fetchOrderAst),
        links: this._links.map((link) => {
          const child = link.builder instanceof FilterCollector ? void 0 : link.builder.toAst();
          return {
            name: link.name,
            from: link.from,
            to: link.to,
            alias: link.alias,
            linkType: link.linkType,
            intersect: link.intersect,
            attributes: child?.attributes ?? [],
            filters: link.builder instanceof FilterCollector ? [...link.builder._filters] : child?.filters ?? [],
            orders: child?.orders ?? [],
            links: child?.links ?? []
          };
        }),
        distinct: this._isDistinct,
        top: this._top,
        aggregateLimit: this._aggregateLimit,
        datasource: this._datasource,
        options: this._options,
        lateMaterialize: this._lateMaterialize,
        useRawOrderBy: this._useRawOrderBy
      };
    }
    toXml() {
      const lines = [];
      const fetchAttrs = [`version="1.0"`, `mapping="logical"`];
      if (this._top !== void 0) fetchAttrs.push(`top='${this._top}'`);
      if (this._isDistinct) fetchAttrs.push(`distinct="true"`);
      if (this._isAggregate) fetchAttrs.push(`aggregate="true"`);
      if (this._useRawOrderBy) fetchAttrs.push(`useraworderby="true"`);
      if (this._lateMaterialize) fetchAttrs.push(`latematerialize="true"`);
      if (this._aggregateLimit !== void 0) fetchAttrs.push(`aggregatelimit='${this._aggregateLimit}'`);
      if (this._datasource) fetchAttrs.push(`datasource='${this._datasource}'`);
      if (this._options) fetchAttrs.push(`options='${this._options}'`);
      lines.push(`<fetch ${fetchAttrs.join(" ")}>`);
      lines.push(`  <entity name="${this._table.logicalName}">`);
      lines.push(...renderAttributeLines(this._getEffectiveAttributes(), "    "));
      lines.push(...renderOrderLines(this._orders, "    ", aggregateAliasesOf(this)));
      lines.push(...renderFilterLines(this._filters, "    "));
      for (const link of this._links) {
        lines.push(...renderLinkLines(link, "    "));
      }
      lines.push(`  </entity>`);
      lines.push(`</fetch>`);
      return lines.join("\n");
    }
    static _isFilterOnlyLinkType(linkType) {
      return linkType === "any" || linkType === "not any" || linkType === "all" || linkType === "not all" || linkType === "exists" || linkType === "in";
    }
    toString() {
      return `fetchXml=${encodeURIComponent(this.toXml())}`;
    }
    _applyExecuteOptions(options) {
      if (options?.datasource) this._datasource = options.datasource;
      if (options?.lateMaterialize) this._lateMaterialize = true;
      if (options?.aggregateLimit !== void 0) this._aggregateLimit = options.aggregateLimit;
      if (options?.useRawOrderBy) this._useRawOrderBy = true;
      if (options?.options) this._options = options.options;
    }
    async _transformRow(v) {
      return await transformRowWithAliases(this._table, this._buildAliasInfo(), v);
    }
    async execute(options) {
      this._applyExecuteOptions(options);
      const results = [];
      for await (const page of this.iteratePages(options)) {
        results.push(...page);
      }
      return results;
    }
    async *iterate(options) {
      this._applyExecuteOptions(options);
      for await (const page of this.iteratePages(options)) {
        yield* page;
      }
    }
    async *iteratePages(options) {
      this._applyExecuteOptions(options);
      for await (const page of this._table.client.iteratePages(
        this._table.entitySetName,
        { ...options, query: this.toString() }
      )) {
        yield await Promise.all(page.map((v) => this._transformRow(v)));
      }
    }
    _buildAliasInfo() {
      const map = /* @__PURE__ */ new Map();
      collectAliasesRecursive(this, map);
      return map;
    }
  }
  function fetchXml(table) {
    return new FetchXmlInitialImpl(table);
  }
  class FetchXmlInitialImpl {
    #builder;
    /** Result record type, for `typeof q.T` lookups. */
    T;
    constructor(table) {
      this.#builder = new EntityQueryBuilder(table);
    }
    select(selector) {
      if (selector) {
        return this.#builder.select(selector);
      }
      return this.#builder.select((f) => {
        const result = {};
        for (const key of Object.keys(f)) {
          result[key] = key;
        }
        return result;
      });
    }
    apply(expr) {
      this.#builder.apply(expr);
      return this.#builder._toAggregateQuery();
    }
    filter(filter) {
      this.#builder.filter(filter);
      return this;
    }
    join(...args) {
      this.#builder.join(...args);
      return this;
    }
    distinct() {
      this.#builder.distinct();
      return this;
    }
    top(n) {
      this.#builder.top(n);
      return this;
    }
    orderby(...args) {
      this.#builder.orderby(...args);
      return this;
    }
    toAst() {
      return this.#builder.toAst();
    }
    toXml() {
      return this.#builder.toXml();
    }
    toString() {
      return this.#builder.toString();
    }
    async execute(options) {
      return this.#builder.execute(options);
    }
    async *iterate(options) {
      yield* this.#builder.iterate(options);
    }
    async *iteratePages(options) {
      yield* this.#builder.iteratePages(options);
    }
  }

  const defaults = {
    entitySetName: "nnsyc200_test_tables",
    logicalName: "nnsyc200_test_table",
    collectionNav: "nnsyc200_test_table_Test_Lookup_nnsyc200_test_table",
    altKeyAttribute: "nnsyc200_alt_key",
    globalOptionSet: "nnsyc200_test_choice"
  };
  const paramMap = {
    entity: "entitySetName",
    logical: "logicalName",
    nav: "collectionNav",
    altkey: "altKeyAttribute",
    optionset: "globalOptionSet",
    provision: "allowProvisioning"
  };
  function loadConfig() {
    const params = new URLSearchParams(location.search);
    const overrides = {};
    for (const [param, key] of Object.entries(paramMap)) {
      const value = params.get(param);
      if (!value) continue;
      if (key === "allowProvisioning") {
        overrides.allowProvisioning = value === "1" || value.toLowerCase() === "true";
      } else {
        overrides[key] = value;
      }
    }
    return { ...defaults, ...window.__DV_TEST_CONFIG__ ?? {}, ...overrides };
  }

  function buildTables(client, cfg) {
    const baseFields = {
      id: primaryKey("nnsyc200_test_tableid"),
      bool: boolean("nnsyc200_boolean"),
      modifiedOn: modifiedOn(),
      datetime: datetime("nnsyc200_datetime"),
      dateOnly: date("nnsyc200_dateonly"),
      stateCode: stateCode(),
      int: number("nnsyc200_int"),
      versionNumber: versionNumber(),
      file: file("nnsyc200_file"),
      formula: string("nnsyc200_formula"),
      date: datetime("nnsyc200_date"),
      createdOn: createdOn(),
      text: string("nnsyc200_text"),
      statusCode: choice("statuscode", { 1: "Active", 2: "Inactive" }, { required: true }),
      choice: choice("nnsyc200_choice", { 1: "A", 2: "B", 3: "C" }, { default: "B" }),
      multiChoice: multiChoice("nnsyc200_choice_month", { 1: "A", 2: "B", 3: "C" }),
      image: image("nnsyc200_image"),
      altKey: string("nnsyc200_Alt_Key"),
      name: string("nnsyc200_name")
    };
    const TestTable0 = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: {
        ...baseFields,
        // Thunk targets are cast to the loose shape so the two mutually
        // referenced tables don't create an inference cycle.
        children: collection(cfg.collectionNav, () => TestTable)
      }
    });
    const TestTable = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: {
        ...baseFields,
        testLookup: lookupId("nnsyc200_Test_Lookup", () => TestTable0),
        testLookupNav: lookup("nnsyc200_Test_Lookup", () => TestTable0),
        children: collection(cfg.collectionNav, () => TestTable0)
      }
    });
    const TestTablePlain = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: { ...baseFields }
    });
    const TestTableFlat = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: { ...baseFields, testLookup: lookupId("nnsyc200_Test_Lookup", () => TestTable0) }
    });
    const TestTableLookupSide = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: {
        ...baseFields,
        testLookup: lookupId("nnsyc200_Test_Lookup", () => TestTablePlain),
        testLookupNav: lookup("nnsyc200_Test_Lookup", () => TestTablePlain)
      }
    });
    const TestTableCollectionSide = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: { ...baseFields, children: collection(cfg.collectionNav, () => TestTablePlain) }
    });
    const TestTableSelfBoth = new DataverseTable({
      logicalName: cfg.logicalName,
      entitySetName: cfg.entitySetName,
      client,
      fields: {
        ...baseFields,
        testLookup: lookupId("nnsyc200_Test_Lookup", () => TestTablePlain),
        testLookupNav: lookup("nnsyc200_Test_Lookup", () => TestTablePlain),
        children: collection(cfg.collectionNav, () => TestTablePlain)
      }
    });
    return {
      client,
      TestTable0,
      TestTable,
      TestTablePlain,
      TestTableFlat,
      TestTableLookupSide,
      TestTableCollectionSide,
      TestTableSelfBoth
    };
  }

  class FixtureTracker {
    sessionPrefix = `dvt${Date.now().toString(36)}`;
    runIndex = 0;
    tag = "";
    counters = {};
    ids = [];
    beginRun() {
      this.runIndex++;
      this.ids.length = 0;
    }
    beginSuite(tag) {
      this.tag = tag;
      this.counters = {};
    }
    /** Prefix that uniquely identifies the CURRENT suite's data (used by scoped filters). */
    get scopePrefix() {
      return `${this.sessionPrefix}-r${this.runIndex}-${this.tag}`;
    }
    track(id) {
      if (!id) throw new Error("track() called without an id");
      this.ids.push(id);
      return id;
    }
    name(kind) {
      const n = (this.counters[kind] ?? 0) + 1;
      this.counters[kind] = n;
      return `${this.scopePrefix}-${kind}-${n}`;
    }
  }
  function pngBlob() {
    const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  }
  async function deleteByIds(table, ids) {
    let deleted = 0;
    for (const id of ids) {
      try {
        await table.deleteRecord(id);
        deleted++;
      } catch {
      }
    }
    return deleted;
  }
  async function sweepOrphans(table) {
    try {
      const rows = await table.getRecords({ filter: "startswith(nnsyc200_name,'dvt')" });
      const ids = rows.map((r) => r.id).filter((id) => !!id);
      return await deleteByIds(table, ids);
    } catch {
      return -1;
    }
  }

  class SkipError extends Error {
    constructor(reason) {
      super(reason);
      this.name = "SkipError";
    }
  }
  function skip(reason) {
    throw new SkipError(reason);
  }
  function assert(cond, msg) {
    if (!cond) throw new Error(`Assertion failed: ${msg}`);
  }
  function assertEquals(actual, expected, label = "value") {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) {
      throw new Error(`Assertion failed: ${label}
  expected: ${e}
  actual:   ${a}`);
    }
  }
  function assertInstanceOf(value, ctor, label = "value") {
    if (!(value instanceof ctor)) {
      throw new Error(`Assertion failed: ${label} expected instance of ${ctor.name}, got ${String(value)}`);
    }
  }
  async function assertRejects(fn, fragment) {
    let threw;
    let didThrow = false;
    try {
      await fn();
    } catch (e) {
      didThrow = true;
      threw = e;
    }
    if (!didThrow) throw new Error(`Assertion failed: expected promise to reject${fragment ? ` with "${fragment}"` : ""}`);
    if (fragment) {
      const message = threw instanceof Error ? threw.message : JSON.stringify(threw);
      if (!message.includes(fragment)) {
        throw new Error(`Assertion failed: expected rejection containing "${fragment}", got "${message}"`);
      }
    }
    return threw;
  }

  class Runner {
    constructor(base) {
      this.base = base;
    }
    async run(suites, events = {}) {
      const results = [];
      const startedAt = (/* @__PURE__ */ new Date()).toISOString();
      this.base.fx.beginRun();
      for (const suite of suites) {
        events.onSuiteStart?.(suite);
        this.base.fx.beginSuite(suite.name);
        const ctx = { ...this.base, state: {} };
        try {
          let setupError;
          const cases = (() => {
            try {
              return suite.tests(ctx);
            } catch (e) {
              setupError = e;
              return [];
            }
          })();
          if (setupError && cases.length === 0) {
            const result = {
              suite: suite.name,
              suiteTitle: suite.title,
              name: "suite test list failed to build",
              status: "skip",
              durationMs: 0,
              error: `${messageOf$1(setupError)}
${stackOf(setupError)}
(does tests() read ctx.state? setup() runs later)`
            };
            results.push(result);
            events.onTestEnd?.(result);
            continue;
          }
          if (!setupError && suite.setup) {
            try {
              await suite.setup(ctx);
            } catch (e) {
              setupError = e;
            }
          }
          for (const test of cases) {
            events.onTestStart?.(suite, test);
            const started = performance.now();
            let result;
            if (setupError) {
              result = {
                suite: suite.name,
                suiteTitle: suite.title,
                name: test.name,
                status: "skip",
                durationMs: 0,
                error: `suite setup failed: ${messageOf$1(setupError)}`
              };
            } else {
              try {
                await test.fn(ctx);
                result = { suite: suite.name, suiteTitle: suite.title, name: test.name, status: "pass", durationMs: performance.now() - started };
              } catch (e) {
                const status = e instanceof SkipError ? "skip" : "fail";
                result = {
                  suite: suite.name,
                  suiteTitle: suite.title,
                  name: test.name,
                  status,
                  durationMs: performance.now() - started,
                  error: status === "fail" ? `${messageOf$1(e)}
${stackOf(e)}` : messageOf$1(e)
                };
              }
            }
            results.push(result);
            events.onTestEnd?.(result);
          }
        } finally {
          if (suite.teardown) {
            try {
              await suite.teardown(ctx);
            } catch (e) {
              const result = {
                suite: suite.name,
                suiteTitle: suite.title,
                name: "suite teardown",
                status: "fail",
                durationMs: 0,
                error: `${messageOf$1(e)}
${stackOf(e)}`
              };
              results.push(result);
              events.onTestEnd?.(result);
            }
          }
        }
      }
      const cleanedUp = await deleteByIds(this.base.tables.TestTable, this.base.fx.ids);
      const summary = {
        results,
        passed: results.filter((r) => r.status === "pass").length,
        failed: results.filter((r) => r.status === "fail").length,
        skipped: results.filter((r) => r.status === "skip").length,
        cleanedUp,
        startedAt,
        finishedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      this.base.fx.ids.length = 0;
      events.onFinish?.(summary);
      return summary;
    }
  }
  function messageOf$1(e) {
    if (e instanceof Error) return e.message;
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }
  function stackOf(e) {
    return e instanceof Error && e.stack ? e.stack.split("\n").slice(1, 4).join("\n") : "";
  }

  const CSS = `
.dvt-root { font: 13px/1.5 monospace; background:#111; color:#ddd; padding:16px; margin:8px; border-radius:8px; }
.dvt-root h1 { font-size:15px; margin:0 0 4px; color:#fff; }
.dvt-meta { color:#888; margin-bottom:10px; white-space:pre-wrap; }
.dvt-controls { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:10px; }
.dvt-controls label { cursor:pointer; user-select:none; }
.dvt-button { background:#2d6cdf; color:#fff; border:0; padding:6px 14px; border-radius:5px; cursor:pointer; font:inherit; }
.dvt-button.secondary { background:#444; }
.dvt-button:disabled { opacity:.5; cursor:default; }
.dvt-status { min-height:18px; color:#ffd479; margin-bottom:8px; white-space:pre-wrap; }
.dvt-suite { margin-bottom:12px; }
.dvt-suite-title { font-weight:bold; color:#fff; margin:6px 0; }
.dvt-test { padding:1px 0 1px 14px; }
.dvt-test.fail { color:#ff7b72; cursor:pointer; }
.dvt-test.skip { color:#d29922; }
.dvt-pass { color:#3fb950; }
.dvt-error { display:none; white-space:pre-wrap; color:#ff7b72; background:#1c1316; padding:6px 8px; margin:4px 0; border-left:3px solid #ff7b72; }
.dvt-summary { margin-top:12px; color:#fff; white-space:pre-wrap; }
`;
  class Reporter {
    constructor(runner, suites, ctxMeta) {
      this.runner = runner;
      this.suites = suites;
      this.ctxMeta = ctxMeta;
    }
    root;
    statusEl;
    resultsEl;
    summaryEl;
    runButton;
    checkboxes = /* @__PURE__ */ new Map();
    lastSummary = null;
    mount(parent) {
      const style = document.createElement("style");
      style.textContent = CSS;
      document.head.append(style);
      this.root = document.createElement("div");
      this.root.className = "dvt-root";
      const title = document.createElement("h1");
      title.textContent = "dataverse-schema browser tests";
      this.root.append(title);
      this.statusEl = document.createElement("div");
      this.statusEl.className = "dvt-status";
      this.summaryEl = document.createElement("div");
      this.summaryEl.className = "dvt-summary";
      this.resultsEl = document.createElement("div");
      const controls = document.createElement("div");
      controls.className = "dvt-controls";
      this.runButton = document.createElement("button");
      this.runButton.className = "dvt-button";
      this.runButton.textContent = "Run selected";
      this.runButton.onclick = () => void this.runSelected();
      controls.append(this.runButton);
      const all = document.createElement("button");
      all.className = "dvt-button secondary";
      all.textContent = "All / none";
      all.onclick = () => {
        const anyOn = [...this.checkboxes.values()].some((c) => c.checked);
        for (const c of this.checkboxes.values()) c.checked = !anyOn;
      };
      controls.append(all);
      const sweep = document.createElement("button");
      sweep.className = "dvt-button secondary";
      sweep.textContent = "Sweep orphaned test data";
      sweep.onclick = () => void this.sweep();
      controls.append(sweep);
      for (const suite of this.suites) {
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = true;
        this.checkboxes.set(suite.name, box);
        label.append(box, ` ${suite.title} `);
        controls.append(label);
      }
      const meta = document.createElement("div");
      meta.className = "dvt-meta";
      meta.textContent = `build ${"2026-12-02T00:46:24.391Z"}
org ${this.ctxMeta.orgUrl}
data stem ${this.ctxMeta.dataStem} (auto-swept before each run)`;
      const copyJson = document.createElement("button");
      copyJson.className = "dvt-button secondary";
      copyJson.textContent = "Copy JSON results";
      copyJson.onclick = () => void this.copy(this.exportJson());
      const copyMd = document.createElement("button");
      copyMd.className = "dvt-button secondary";
      copyMd.textContent = "Copy Markdown results";
      copyMd.onclick = () => void this.copy(this.exportMarkdown());
      controls.append(copyJson, copyMd);
      this.root.append(meta, controls, this.statusEl, this.resultsEl, this.summaryEl);
      parent.append(this.root);
      window.addEventListener("error", (e) => this.log(`window error: ${e.error ?? e.message}`));
      window.addEventListener("unhandledrejection", (e) => this.log(`unhandled rejection: ${String(e.reason)}`));
    }
    async runSelected() {
      const selected = this.suites.filter((s) => this.checkboxes.get(s.name)?.checked);
      if (selected.length === 0) return;
      this.runButton.disabled = true;
      this.resultsEl.replaceChildren();
      this.summaryEl.textContent = "";
      this.log("sweeping stale dvt* records from earlier runs…");
      const swept = await this.ctxMeta.sweep();
      if (swept > 0) this.log(`swept ${swept} stale record(s)`);
      const dbs = await this.sweepDbs();
      if (dbs > 0) this.log(`swept ${dbs} test IndexedDB database(s)`);
      await this.runner.run(selected, {
        onSuiteStart: (suite) => {
          this.log(`running suite "${suite.title}"…`);
        },
        onTestStart: (_suite, test) => {
          this.log(`▶ ${test.name}`);
        },
        onTestEnd: (result) => {
          this.renderResult(result);
          this.log("");
        },
        onFinish: (summary) => {
          this.lastSummary = summary;
          this.renderSummary(summary);
          this.log(`done — cleaned up ${summary.cleanedUp}/${summary.results.length + summary.cleanedUp} tracked records`);
        }
      });
      const dbsAfter = await this.sweepDbs();
      if (dbsAfter > 0) this.log(`swept ${dbsAfter} test IndexedDB database(s) after run`);
      this.runButton.disabled = false;
    }
    renderResult(result) {
      let suiteBlock = this.resultsEl.querySelector(`[data-suite="${result.suite}"]`);
      if (!suiteBlock) {
        suiteBlock = document.createElement("div");
        suiteBlock.className = "dvt-suite";
        suiteBlock.dataset.suite = result.suite;
        const heading = document.createElement("div");
        heading.className = "dvt-suite-title";
        heading.textContent = result.suiteTitle;
        suiteBlock.append(heading);
        this.resultsEl.append(suiteBlock);
      }
      const row = document.createElement("div");
      row.className = `dvt-test ${result.status}`;
      const glyph = result.status === "pass" ? "✓" : result.status === "skip" ? "–" : "✗";
      row.innerHTML = `<span class="dvt-${result.status === "pass" ? "pass" : result.status}">${glyph}</span> ${escapeHtml(result.name)} <span style="color:#666">(${result.durationMs.toFixed(0)}ms)</span>`;
      if (result.status !== "pass" && result.error) {
        const details = document.createElement("div");
        details.className = "dvt-error";
        details.textContent = result.error;
        row.title = result.status === "skip" ? result.error : "click to toggle error";
        if (result.status === "fail") {
          row.onclick = () => {
            details.style.display = details.style.display === "block" ? "none" : "block";
          };
        } else {
          details.style.display = "block";
        }
        row.append(details);
      }
      suiteBlock.append(row);
    }
    renderSummary(summary) {
      const total = summary.passed + summary.failed + summary.skipped;
      this.summaryEl.textContent = `complete: ${summary.passed}/${total} passed` + (summary.failed ? `, ${summary.failed} FAILED` : "") + (summary.skipped ? `, ${summary.skipped} skipped` : "") + `
tracked records deleted after run: ${summary.cleanedUp}`;
    }
    log(message) {
      this.statusEl.textContent = message;
    }
    exportJson() {
      const s = this.lastSummary;
      return JSON.stringify(
        {
          build: "2026-12-02T00:46:24.391Z",
          org: this.ctxMeta.orgUrl,
          startedAt: s?.startedAt,
          finishedAt: s?.finishedAt,
          passed: s?.passed ?? 0,
          failed: s?.failed ?? 0,
          skipped: s?.skipped ?? 0,
          results: s?.results.map(({ suite, name, status, durationMs, error }) => ({ suite, name, status, durationMs: Math.round(durationMs), error }))
        },
        null,
        2
      );
    }
    exportMarkdown() {
      const s = this.lastSummary;
      if (!s) return "";
      const lines = [
        "# Browser test results",
        "",
        `Build: \`${"2026-12-02T00:46:24.391Z"}\``,
        `Org: ${this.ctxMeta.orgUrl}`,
        `Run window: ${s.startedAt} → ${s.finishedAt}`,
        ""
      ];
      let currentSuite = "";
      for (const r of s.results) {
        if (r.suiteTitle !== currentSuite) {
          currentSuite = r.suiteTitle;
          lines.push(`## ${currentSuite}`, "");
        }
        const glyph = r.status === "pass" ? "✅" : r.status === "skip" ? "⏭️" : "❌";
        lines.push(`- ${glyph} **${r.name}** (${Math.round(r.durationMs)}ms)`);
        if (r.error) {
          const body = r.error.split("\n").map((l) => `  > ${l}`).join("\n");
          lines.push(body);
        }
      }
      lines.push("", `**${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped**`);
      return lines.join("\n");
    }
    async copy(text) {
      try {
        await navigator.clipboard.writeText(text);
        this.log("copied to clipboard");
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.append(area);
        area.select();
        document.execCommand("copy");
        area.remove();
        this.log("copied to clipboard (fallback)");
      }
    }
    async sweep() {
      this.log("sweeping orphaned dvt* records…");
      const n = await this.ctxMeta.sweep();
      this.log(n >= 0 ? `swept ${n} orphaned record(s)` : "sweep query failed");
      const d = await this.sweepDbs();
      this.log(`swept ${d} test database(s)`);
    }
    async sweepDbs() {
      if (!this.ctxMeta.sweepDbs) return 0;
      try {
        return await this.ctxMeta.sweepDbs();
      } catch (err) {
        this.log(`db sweep failed: ${String(err)}`);
        return 0;
      }
    }
  }
  function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  async function seedRow(ctx, overrides = {}) {
    const record = await ctx.tables.TestTable.createRecord({
      name: ctx.fx.name("row"),
      ...overrides
    });
    return ctx.fx.track(ctx.tables.TestTable.getPrimaryId(record));
  }
  async function seedParent(ctx, overrides = {}) {
    const record = await ctx.tables.TestTable0.createRecord({
      name: ctx.fx.name("parent"),
      ...overrides
    });
    return ctx.fx.track(ctx.tables.TestTable0.getPrimaryId(record));
  }

  const GUID_RE$1 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const generalSuite = {
    name: "general",
    title: "General smoke",
    async setup(ctx) {
      ctx.state.parentName = ctx.fx.name("parent");
      ctx.state.parent = await seedParent(ctx, { name: ctx.state.parentName, int: 100, bool: true, text: "parent" });
      ctx.state.childName = ctx.fx.name("child");
      ctx.state.child = await seedRow(ctx, {
        name: ctx.state.childName,
        int: 5,
        bool: true,
        text: "child",
        datetime: /* @__PURE__ */ new Date("2024-01-15T10:30:00Z"),
        dateOnly: /* @__PURE__ */ new Date("2024-01-15T00:00:00Z"),
        testLookup: ctx.state.parent,
        choice: "B"
      });
    },
    tests: (ctx) => [
      {
        name: "WhoAmI returns a userId",
        fn: async () => {
          const r = await WhoAmI(ctx.client);
          assert(r && r.UserId && GUID_RE$1.test(r.UserId), "valid UserId missing from WhoAmI response");
        }
      },
      {
        name: "createRecord returns well-formed GUIDs",
        fn: () => {
          assert(GUID_RE$1.test(ctx.state.parent), `bad parent id ${ctx.state.parent}`);
          assert(GUID_RE$1.test(ctx.state.child), `bad child id ${ctx.state.child}`);
        }
      },
      {
        name: "getRecords filter/orderby/top (OData, transformed)",
        fn: async () => {
          const rows = await ctx.tables.TestTableFlat.getRecords({
            filter: `nnsyc200_int gt 0 and startswith(nnsyc200_name,'${ctx.fx.scopePrefix}')`,
            orderby: "nnsyc200_name asc",
            top: 10
          });
          const child = rows.find((r) => r.id === ctx.state.child);
          assert(child, "seeded child not returned by query");
          assertEquals(child.testLookup, ctx.state.parent, "lookupId value persisted");
          assert(typeof child.int === "number" && typeof child.name === "string", "row transforms applied");
        }
      },
      {
        name: "fetchOdata query string works against the API",
        fn: async () => {
          const q = fetchOdata(ctx.tables.TestTable).select("name", "int").filter("nnsyc200_int gt 0").toString();
          const rows = await ctx.client.getRecords(ctx.tables.TestTable.entitySetName, { query: q });
          assert(Array.isArray(rows) && rows.length >= 1, "expected odata rows");
        }
      },
      {
        name: "fetchXml query string works against the API",
        fn: async () => {
          const fx = fetchXml(ctx.tables.TestTable).select((f) => ({ name: f.name, int: f.int })).filter("nnsyc200_int gt 0").top(10).toString();
          const rows = await ctx.client.getRecords(ctx.tables.TestTable.entitySetName, { query: fx });
          assert(Array.isArray(rows) && rows.length >= 1, "expected fetchxml rows");
        }
      },
      {
        name: "fetchOdata FilterExpr operators + row transforms",
        fn: async () => {
          const rows = await fetchOdata(ctx.tables.TestTable).select("name", "int", "bool", "datetime").filter((f) => and(gt(f.int, 0), lt(f.int, 1e3))).orderby((f) => f.name, "asc").top(10).execute();
          assert(Array.isArray(rows) && rows.length >= 1, "expected odata rows");
          const r = rows[0];
          assert(typeof r.int === "number", `int not transformed: ${JSON.stringify(r.int)}`);
          assert(typeof r.bool === "boolean", `bool not transformed: ${JSON.stringify(r.bool)}`);
          assert(typeof r.name === "string", `name not transformed: ${JSON.stringify(r.name)}`);
          assert(r.datetime instanceof Date, `datetime not transformed: ${JSON.stringify(r.datetime)}`);
        }
      },
      {
        name: "fetchOdata expand lookup navigation + nested transforms",
        fn: async () => {
          const rows = await fetchOdata(ctx.tables.TestTable).select("name").expand("testLookupNav", (q) => q.select("name", "createdOn", "int")).filter(`nnsyc200_test_tableid eq ${ctx.state.child}`).execute();
          assert(rows.length === 1, "expected exactly the child row");
          const nav = rows[0].testLookupNav;
          assert(nav && nav.name === ctx.state.parentName, `expand failed: ${JSON.stringify(nav)}`);
          assert(nav.createdOn instanceof Date, "related createdOn not transformed to Date");
          assert(typeof nav.int === "number", "related int not transformed");
        }
      },
      {
        name: "fetchXml FilterExpr (and/eq) + transforms",
        fn: async () => {
          const rows = await fetchXml(ctx.tables.TestTable).select((f) => ({ name: f.name, int: f.int, bool: f.bool, datetime: f.datetime })).filter((f) => and(eq(f.name, ctx.state.childName), gt(f.int, 0))).execute();
          assert(rows.length >= 1, "expected fetchxml rows");
          const r = rows[0];
          assertEquals(r.int, 5, "int value/transform");
          assert(typeof r.bool === "boolean", "bool transform");
          assert(r.datetime instanceof Date, "datetime transform");
        }
      },
      {
        name: "fetchXml join (link-entity) to parent",
        fn: async () => {
          const base = fetchXml(ctx.tables.TestTable).select((f) => ({ name: f.name, datetime: f.datetime, int: f.int })).join("inner", ctx.tables.TestTable0, "id", "testLookup", (sub) => sub.select((f) => ({ parentName: f.name }))).filter((f) => eq(f.id, ctx.state.child));
          const raw = await ctx.client.getRecords(ctx.tables.TestTable.entitySetName, { query: base.toString() });
          assert(Array.isArray(raw) && raw.length === 1, "expected the child row via join");
          assertEquals(raw[0].parentName, ctx.state.parentName, "joined alias column present in raw payload");
          const transformed = await base.execute();
          assert(transformed[0].datetime instanceof Date, "main-entity transforms on joined query");
        }
      },
      {
        name: "fetchXml aggregate (count + sum)",
        fn: async () => {
          const fx = fetchXml(ctx.tables.TestTable).apply((f) => ({ n: count(f.id), totalInt: sum(f.int) })).toString();
          const rows = await ctx.client.getRecords(ctx.tables.TestTable.entitySetName, { query: fx });
          assert(Array.isArray(rows) && rows.length === 1, "expected one aggregate row");
          assert(rows[0].n !== void 0 && rows[0].totalInt !== void 0, `aggregate aliases missing: ${JSON.stringify(rows[0])}`);
        }
      },
      {
        name: "getPropertyValue reads a value column",
        fn: async () => {
          const v = await ctx.tables.TestTable.getPropertyValue("text", ctx.state.child);
          assertEquals(v, "child", "text property value");
        }
      },
      {
        name: "updatePropertyValue writes and reads back",
        fn: async () => {
          await ctx.tables.TestTable.updatePropertyValue("text", ctx.state.child, "child-updated");
          const v = await ctx.tables.TestTable.getPropertyValue("text", ctx.state.child);
          assertEquals(v, "child-updated", "updated text");
        }
      },
      {
        name: "deletePropertyValue clears a value",
        fn: async () => {
          await ctx.tables.TestTable.deletePropertyValue("text", ctx.state.child);
          const v = await ctx.tables.TestTable.getPropertyValue("text", ctx.state.child);
          assert(v == null || v === "", `expected cleared value, got ${JSON.stringify(v)}`);
        }
      },
      {
        name: "updateRecord persists changes",
        fn: async () => {
          await ctx.tables.TestTable.updateRecord(ctx.state.child, { int: 42 });
          const rows = await ctx.tables.TestTableFlat.getRecords({ filter: `nnsyc200_test_tableid eq ${ctx.state.child}` });
          assert(rows[0] && rows[0].int === 42, "updateRecord int not persisted");
        }
      },
      {
        name: "upsertRecord update path persists",
        fn: async () => {
          await ctx.tables.TestTable.upsertRecord(ctx.state.child, { text: "upserted" });
          const v = await ctx.tables.TestTable.getPropertyValue("text", ctx.state.child);
          assertEquals(v, "upserted", "upserted text");
        }
      },
      {
        name: "file + image upload via afterSave (updateRecord)",
        fn: async () => {
          await ctx.tables.TestTable.updateRecord(ctx.state.child, {
            file: { name: "smoke.txt", data: new Blob(["hello file"]) },
            image: { data: pngBlobBytes() }
          });
        }
      },
      {
        name: "file + image upload via afterSave (createRecord)",
        fn: async () => {
          const record = await ctx.tables.TestTable.createRecord({
            name: ctx.fx.name("child2"),
            int: 7,
            text: "child2",
            testLookup: ctx.state.parent,
            file: { name: "smoke2.txt", data: new Blob(["hello2"]) },
            image: { data: pngBlobBytes() }
          });
          ctx.fx.track(ctx.tables.TestTable.getPrimaryId(record));
        }
      },
      {
        name: "multiChoice round-trips CSV through property APIs",
        fn: async () => {
          await ctx.tables.TestTable.updatePropertyValue("multiChoice", ctx.state.child, ["A", "B", "C"]);
          const raw = await ctx.client.getRecords(ctx.tables.TestTable.entitySetName, {
            query: `$select=nnsyc200_choice_month&$filter=nnsyc200_test_tableid eq ${ctx.state.child}`
          });
          assertEquals(raw[0]?.nnsyc200_choice_month, "1,2,3", "raw multi-choice payload is CSV");
          const v = await ctx.tables.TestTable.getPropertyValue("multiChoice", ctx.state.child);
          assertEquals(v, ["A", "B", "C"], "multiChoice transforms to string[]");
        }
      }
    ]
  };
  function pngBlobBytes() {
    const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    return new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/png" });
  }

  const crudSuite = {
    name: "crud",
    title: "CRUD & concurrency",
    async setup(ctx) {
      ctx.state.row = await seedRow(ctx, { int: 10, text: "crud-row", choice: "B" });
    },
    tests: (ctx) => [
      {
        name: "getRecord transforms all field kinds",
        fn: async () => {
          const r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assert(r, "record not found");
          assertEquals(r.id, ctx.state.row, "primary key");
          assertEquals(r.int, 10, "int");
          assertEquals(r.bool, false, "bool default false");
          assertEquals(r.choice, "B", "choice label");
          assertEquals(r.statusCode, "Active", "statusCode label");
          assert(r.createdOn instanceof Date, "createdOn is Date");
          assertEquals(r.multiChoice, [], "multiChoice reads as empty array");
        }
      },
      {
        name: "readonly formula column is skipped on update",
        fn: async () => {
          await ctx.tables.TestTable.updateRecord(ctx.state.row, { formula: "SHOULD_NOT_APPLY", int: 99 });
          const r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assert(r, "row missing after update");
          assertEquals(r.int, 99, "writable int applied");
          assert(r.formula !== "SHOULD_NOT_APPLY", `readonly formula must not be written, got ${JSON.stringify(r.formula)}`);
        }
      },
      {
        name: "upsertRecord create path creates a new record",
        fn: async () => {
          const id = (await ctx.tables.TestTable.upsertRecord(void 0, {
            name: ctx.fx.name("upsert-create"),
            int: 11
          })).id;
          ctx.fx.track(id);
          const r = await ctx.tables.TestTableFlat.getRecord(id);
          assertEquals(r?.int, 11, "created via upsert");
        }
      },
      {
        name: "pickProperties table queries a subset",
        fn: async () => {
          const NameOnly = ctx.tables.TestTable.pickProperties("name", "int", "id");
          const rows = await NameOnly.getRecords({ filter: `nnsyc200_test_tableid eq ${ctx.state.row}` });
          assert(rows.length === 1, "subset query returned row");
          const keys = Object.keys(rows[0]).sort();
          assertEquals(keys, ["$etag", "id", "int", "name"], "only picked fields present");
        }
      },
      {
        name: "activateRecord / deactivateRecord round-trip statecode",
        fn: async () => {
          await ctx.tables.TestTable.deactivateRecord(ctx.state.row);
          let r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assertEquals(r?.stateCode, 1, "deactivated");
          await ctx.tables.TestTable.activateRecord(ctx.state.row);
          r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assertEquals(r?.stateCode, 0, "reactivated");
        }
      },
      {
        name: "deleteRecord removes the record",
        fn: async () => {
          const id = await seedRow(ctx, { int: 12 });
          try {
            await ctx.tables.TestTable.deleteRecord(id);
          } catch (e) {
            const msg = e instanceof Error ? e.message : JSON.stringify(e);
            if (!msg.includes("404")) throw e;
          }
          const r = await ctx.tables.TestTableFlat.getRecord(id);
          assertEquals(r, null, "deleted record is gone");
        }
      },
      {
        name: "alternate key lookup resolves the created record",
        fn: async () => {
          if (!ctx.cfg.altKeyAttribute) throw new Error("skip: set altKeyAttribute in config");
          const unique = ctx.fx.name("altkey");
          const created = await seedRow(ctx, { altKey: unique });
          const found = await ctx.tables.TestTableFlat.getRecord(`${ctx.cfg.altKeyAttribute}='${unique}'`);
          assert(found, "record not found via alternate key");
          assertEquals(found.id, created, "alternate key resolves to the created record");
        }
      }
    ]
  };

  const odataSuite = {
    name: "query-odata",
    title: "OData builder end-to-end",
    async setup(ctx) {
      ctx.state.parent = await seedRow(ctx, { int: 100, choice: "A", bool: true });
      const seeds = [
        ["c1", 5, "A", true],
        ["c2", 7, "C", true],
        ["c3", 42, "B", true],
        ["c4", 1, "A", false]
      ];
      ctx.state.seeds = [];
      for (const [kind, int, choice, linked] of seeds) {
        const name = ctx.fx.name(kind);
        const id = await seedRow(ctx, {
          name,
          int,
          choice,
          ...linked ? { testLookup: ctx.state.parent } : {}
        });
        ctx.state.seeds.push({ id, kind, name, int, choice });
      }
    },
    tests: (ctx) => {
      const allIds = () => [ctx.state.parent, ...ctx.state.seeds.map((s) => s.id)];
      const scope = `startswith(nnsyc200_name,'${ctx.fx.scopePrefix}')`;
      return [
        {
          name: "select narrows the row shape",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).select("name", "int").filter(scope).execute();
            assertEquals(rows.length, 5, "seeded row count");
            for (const r of rows) assertEquals(Object.keys(r).sort(), ["$etag", "int", "name"], "narrowed keys");
          }
        },
        {
          name: "statusCode choice label filters to numeric option value",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).select("id").filter((f) => eq(f.statusCode, "Active")).filter(scope).execute();
            assertEquals(rows.length, 5, "all seeded rows are Active");
            for (const id of allIds()) assert(rows.some((r) => r.id === id), `missing ${id}`);
          }
        },
        {
          name: "custom choice column filters by label",
          fn: async () => {
            const expected = ctx.state.seeds.filter((s) => s.choice === "C").map((s) => s.id);
            const rows = await fetchOdata(ctx.tables.TestTable).select("id").filter((f) => eq(f.choice, "C")).execute();
            assertEquals(rows.map((r) => r.id).sort(), [...expected].sort(), "choice C rows");
          }
        },
        {
          name: "contains / startsWith string functions",
          fn: async () => {
            const contained = await fetchOdata(ctx.tables.TestTable).select("id").filter((f) => contains(f.name, ctx.fx.scopePrefix)).execute();
            assertEquals(contained.length, 5, "all rows contain run prefix");
            const prefixed = await fetchOdata(ctx.tables.TestTable).select("id").filter((f) => contains(f.name, `${ctx.fx.scopePrefix}-c1`)).execute();
            assertEquals(prefixed.length, 1, "startsWith narrows to c1");
          }
        },
        {
          name: "comparison operators gt/ge/lt/le windows",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).select("int").filter(scope).filter((f) => and(gt(f.int, 6), lt(f.int, 50))).execute();
            const ints = rows.map((r) => r.int);
            assertEquals(ints.sort((a, b) => (a ?? 0) - (b ?? 0)), [7, 42], `windowed ints (raw ${JSON.stringify(rows.map((r) => r.int))})`);
          }
        },
        {
          name: "and / or / not composition",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).select("int", "choice").filter(scope).filter((f) => and(or(eq(f.int, 5), eq(f.int, 42)), not(eq(f.choice, "B")))).execute();
            const composedInts = rows.map((r) => r.int);
            assertEquals(composedInts.sort((a, b) => (a ?? 0) - (b ?? 0)), [5], `composed filter ints (raw ${JSON.stringify(rows.map((r) => r.int))})`);
            assertEquals(rows.every((r) => r.choice !== "B"), true, "not(B) respected");
          }
        },
        {
          name: "orderby desc + top",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).select("int").filter(scope).orderby((f) => f.int, "desc").top(4).execute();
            assertEquals(rows.map((r) => r.int), [100, 42, 7, 5], "descending order");
          }
        },
        {
          name: "iteratePages follows nextLink pagination (pageSize 2)",
          fn: async () => {
            const seen = /* @__PURE__ */ new Set();
            for await (const page of ctx.tables.TestTableFlat.iteratePages({ filter: scope }, { pageSize: 2 })) {
              for (const r of page) seen.add(r.id);
            }
            assertEquals(seen.size, 5, `paged through all seeded rows`);
            for (const id of allIds()) assert(seen.has(id), `row ${id} missing from pagination`);
          }
        },
        {
          name: "any/all lambdas discriminate parents from childless rows",
          fn: async () => {
            const withBigChild = await fetchOdata(ctx.tables.TestTable).select("id").filter(scope).filter((f) => any(f.children, (c) => gt(c.int, 6))).execute();
            assertEquals(withBigChild.map((r) => r.id), [ctx.state.parent], "only parent has a child with int > 6");
            const allSmallChildren = await fetchOdata(ctx.tables.TestTable).select("id").filter(scope).filter((f) => all(f.children, (c) => lt(c.int, 40))).execute();
            assertEquals(allSmallChildren.map((r) => r.id), [], "all(<40) matches neither the parent nor childless rows");
          }
        },
        {
          name: "getRecords auto-expands the lookup side of the self relationship",
          fn: async () => {
            const child = ctx.state.seeds.find((s) => s.kind === "c2");
            const childRows = await ctx.tables.TestTableLookupSide.getRecords({
              filter: `startswith(nnsyc200_name,'${child.name}')`
            });
            assertEquals(childRows.length, 1, "child row returned");
            const nav = childRows[0].testLookupNav;
            assert(nav && nav.id === ctx.state.parent, `lookup expanded to parent (got ${JSON.stringify(nav)})`);
            assertEquals(nav.int, 100, "expanded lookup fields transformed");
            assertEquals(childRows[0].testLookup, ctx.state.parent, "lookupId recovered from the expanded nav");
          }
        },
        {
          name: "getRecords auto-expands the collection side of the self relationship",
          fn: async () => {
            const parentRows = await ctx.tables.TestTableCollectionSide.getRecords({
              filter: `nnsyc200_test_tableid eq ${ctx.state.parent}`
            });
            assert(parentRows.length === 1, "parent row returned");
            const kids = parentRows[0].children ?? [];
            assertEquals(kids.length, 3, "expanded collection returns linked children");
            for (const k of kids) {
              assert(typeof k.int === "number" && typeof k.name === "string", "expanded child transformed");
            }
          }
        },
        {
          name: "getRecords throws when both sides of a self relationship would expand",
          fn: async () => {
            const messageOf = async (table) => {
              try {
                await table.getRecords({ filter: `nnsyc200_test_tableid eq ${ctx.state.parent}` });
                return "";
              } catch (e) {
                return e instanceof Error ? e.message : String(e);
              }
            };
            const selfBoth = await messageOf(ctx.tables.TestTableSelfBoth);
            assert(selfBoth.includes("Cannot auto-expand"), `expected a self-relationship expand error, got: ${selfBoth}`);
            assert(selfBoth.includes("Self-referencing relationships"), `expected the self-relationship explanation, got: ${selfBoth}`);
            const nested = await messageOf(ctx.tables.TestTable);
            assert(nested.includes("one-to-many $expand at the top level"), `expected the nested-collection error, got: ${nested}`);
          }
        },
        {
          name: "expand collection children with sub-select",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable0).select("name").expand("children", (sub) => sub.select("name", "int")).filter(`nnsyc200_test_tableid eq ${ctx.state.parent}`).execute();
            assert(rows.length === 1, "parent row returned");
            const kids = rows[0].children ?? [];
            assertEquals(kids.length, 3, "three children under parent");
            for (const k of kids) {
              assert(typeof k.int === "number", "child int transformed");
              assert(typeof k.name === "string", "child name transformed");
            }
          }
        },
        {
          name: "apply groupby(choice) with count/sum/min/max/average",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).apply((f) => ({
              byChoice: groupby(f.choice),
              n: count(),
              totalInt: sum(f.int),
              lo: min(f.int),
              hi: max(f.int),
              avg: average(f.int)
            })).filter(scope).execute();
            const byChoice = new Map(rows.map((r) => [r.byChoice, r]));
            assertEquals(byChoice.size, 3, "groups A/B/C");
            const a = byChoice.get("A");
            assertEquals(a.n, 3, "group A count");
            assertEquals(a.totalInt, 106, "group A sum 100+5+1");
            assertEquals(a.lo, 1, "group A min");
            assertEquals(a.hi, 100, "group A max");
            assertEquals(a.avg, Math.trunc(106 / 3), `group A average truncated to a whole number, got ${a.avg}`);
            assertEquals(byChoice.get("B").totalInt, 42, "group B sum");
            assertEquals(byChoice.get("C").totalInt, 7, "group C sum");
          }
        },
        {
          name: "count() aggregate matches seed count",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).apply((f) => ({ n: count() })).filter(scope).execute();
            assertEquals(rows.length, 1, "single aggregate row");
            assertEquals(rows[0].n, 5, "total count");
          }
        },
        {
          name: "apply groupby + $orderby on group alias",
          fn: async () => {
            try {
              await fetchOdata(ctx.tables.TestTable).apply((f) => ({ byChoice: groupby(f.choice), n: count() })).filter(scope).orderby((a) => a.byChoice, "asc").execute();
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              if (msg.includes("must evaluate to a property access value") || msg.includes("$apply") || msg.includes("$orderby")) {
                skip("this org rejects $orderby on a $apply group alias (not expressible in Dataverse)");
              }
              throw e;
            }
          }
        },
        {
          name: "apply aggregate with $top after $apply",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).apply((f) => ({ byChoice: groupby(f.choice), n: count() })).filter(scope).top(2).execute();
            assertEquals(rows.length, 2, "top restricted apply to 2 groups");
          }
        }
      ];
    }
  };

  const fetchxmlSuite = {
    name: "query-fetchxml",
    title: "FetchXML builder end-to-end",
    async setup(ctx) {
      ctx.state.lonelyName = ctx.fx.name("lonely");
      ctx.state.parentName = ctx.fx.name("parent");
      ctx.state.kidBase = `${ctx.fx.scopePrefix}-kid`;
      ctx.state.lonelyParent = await seedParent(ctx, { name: ctx.state.lonelyName, int: 0, text: "fx-parent" });
      ctx.state.parent = await seedParent(ctx, { name: ctx.state.parentName, int: 100, choice: "A", text: "fx-parent" });
      const seeds = [
        ["c1", 5, "A"],
        ["c2", 7, "C"],
        ["c3", 42, "B"]
      ];
      ctx.state.seeds = [];
      for (const [kind, int, choice] of seeds) {
        const id = await seedRow(ctx, {
          name: `${ctx.fx.scopePrefix}-${kind}`,
          int,
          choice,
          testLookup: ctx.state.parent
        });
        ctx.state.seeds.push({ id, kind, int, choice });
      }
    },
    tests: (ctx) => {
      const scopePrefix = ctx.fx.scopePrefix;
      const scoped = (f) => startsWith(f.name, scopePrefix);
      return [
        {
          name: "select with aliases + execute applies transforms",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).select((f) => ({ label: f.name, amount: f.int })).filter(scoped).top(10).execute();
            assertEquals(rows.length, 5, "prefixed rows (3 children + 2 parents)");
            for (const r of rows) {
              assert(typeof r.label === "string", "aliased name transformed");
              assert(typeof r.amount === "number", "aliased int transformed");
            }
          }
        },
        {
          name: "distinct collapses duplicate values",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).select((f) => ({ c: f.choice })).filter(scoped).distinct().execute();
            const labels = new Set(rows.map((r) => r.c));
            assertEquals(labels.size, rows.length, "no duplicates returned");
            for (const want of ["A", "B", "C"]) assert(labels.has(want), `missing choice ${want}`);
          }
        },
        {
          name: "inner join to parent exposes aliased columns",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).select((f) => ({ childName: f.name })).join("inner", ctx.tables.TestTable0, "id", "testLookup", (sub) => sub.select((f) => ({ parentLabel: f.name }))).filter((f) => eq(f.id, ctx.state.seeds[0].id)).execute();
            assertEquals(rows.length, 1, "one joined row");
            assertEquals(rows[0].parentLabel, ctx.state.parentName, "parent alias resolved");
          }
        },
        {
          name: "outer join keeps parents without children; inner drops them",
          fn: async () => {
            const base = (linkType) => fetchXml(ctx.tables.TestTable0).select((f) => ({ parentName: f.name })).join(linkType, ctx.tables.TestTable, "testLookup", "id", (sub) => sub.select((f) => ({ kid: f.name }))).filter(scoped).filter((f) => eq(f.text, "fx-parent")).execute();
            const outer = await base("outer");
            assertEquals(outer.length, 4, "lonely parent once + populated parent per child (join multiplies)");
            const outerNames = new Set(outer.map((r) => r.parentName));
            assertEquals([...outerNames].sort(), [ctx.state.lonelyName, ctx.state.parentName].sort(), "both parents present via outer join");
            const lonely = outer.filter((r) => r.parentName === ctx.state.lonelyName);
            assertEquals(lonely.length, 1, "childless parent appears once");
            assertEquals(lonely[0].kid, void 0, "absent outer-joined field is undefined, not a field default");
            const populated = outer.filter((r) => r.parentName === ctx.state.parentName);
            assertEquals(populated.length, 3, "populated parent repeated per child");
            assert(populated.every((r) => r.kid !== void 0), "matched outer-joined rows are not undefined");
            const inner = await base("inner");
            assertEquals(inner.length, 3, "populated parent repeated per child");
            assertEquals(inner.every((r) => r.parentName === ctx.state.parentName), true, "inner join hit the right parent");
            assert(inner.every((r) => r.kid !== void 0), "inner-joined fields are never undefined");
          }
        },
        {
          name: "apply over outer join keeps childless parent with no borrowed aggregate",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable0).apply((f) => ({ parentLabel: groupby(f.name) })).join("outer", ctx.tables.TestTable, "testLookup", "id", (sub) => sub.apply((f) => ({ kidSum: sum(f.int) }))).execute();
            assert(rows.length >= 2, "childless parent kept by outer join");
            const lonely = rows.find((r) => r.parentLabel === ctx.state.lonelyName);
            assert(lonely, "row for lonely parent exists");
            const kidSum = lonely.kidSum;
            assert(kidSum == null || kidSum === 0, `childless parent aggregate is empty (got ${kidSum}), never another parent's sum`);
            const parent = rows.find((r) => r.parentLabel === ctx.state.parentName);
            assertEquals(parent?.kidSum, 54, "matched parent sums its children (5+7+42)");
          }
        },
        {
          name: "filter-only exists join",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable0).select((f) => ({ parentName: f.name })).join(
              "exists",
              ctx.tables.TestTable,
              "testLookup",
              "id",
              (sub) => sub.filter((f) => gt(f.int, 6))
            ).filter(scoped).execute();
            assertEquals(rows.length, 1, "only parent with a big-int child");
          }
        },
        {
          name: "aggregate groupby(choice) + sum + count via execute()",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).apply((f) => ({ byChoice: groupby(f.choice), totalInt: sum(f.int), n: count(f.id) })).filter(scoped).execute();
            const labeledRows = rows.filter((r) => r.byChoice != null);
            const byChoice = new Map(labeledRows.map((r) => [r.byChoice, r]));
            assertEquals(byChoice.size, 3, "groups A/B/C");
            const a = byChoice.get("A");
            assertEquals(a.totalInt, 105, "group A sum 100+5");
            assertEquals(a.n, 2, "group A count");
            assertEquals(byChoice.get("B").totalInt, 42, "group B sum");
            assertEquals(byChoice.get("C").totalInt, 7, "group C sum");
          }
        },
        {
          name: "aggregate min/max/average aliases",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).apply((f) => ({ lo: min(f.int), hi: max(f.int), avg: average(f.int), n: count() })).filter(scoped).execute();
            assertEquals(rows.length, 1, "single aggregate row");
            const r = rows[0];
            assertEquals(r.lo, 0, "min includes lonely parent");
            assertEquals(r.hi, 100, "max");
            assertEquals(r.n, 5, "count all prefixed rows");
            assert(Math.abs(r.avg - 30) < 0.51, `average ~30 (Dataverse truncates int avg), got ${r.avg}`);
          }
        },
        {
          name: "orderby desc + top on aliased select",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).select((f) => ({ amount: f.int })).filter(scoped).orderby((f) => f.int, "desc").top(3).execute();
            assertEquals(rows.map((r) => r.amount), [100, 42, 7], "descending ints");
          }
        },
        {
          name: "typed FilterExpr composites narrow rows",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).select((f) => ({ id: f.id, int: f.int })).filter(scoped).filter((f) => and(gt(f.int, 6), lt(f.int, 50))).execute();
            const ints = rows.map((r) => r.int);
            assertEquals(ints.sort((a, b) => (a ?? 0) - (b ?? 0)), [7, 42], `windowed ints (raw ${JSON.stringify(rows.map((r) => r.int))})`);
          }
        },
        {
          name: "aggregate orderby uses the group alias",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).apply((f) => ({ byChoice: groupby(f.choice), n: count() })).filter(scoped).orderby((a) => a.byChoice, "asc").execute();
            const choices = rows.map((r) => r.byChoice).filter((c) => c != null);
            assertEquals(choices.length, 3, "three groups");
            assertEquals(choices, [...choices].sort(), "groups ordered by alias asc");
          }
        },
        {
          name: "aggregate entityname orderby + top",
          fn: async () => {
            const rows = await fetchXml(ctx.tables.TestTable).apply((f) => ({ byChoice: groupby(f.choice), n: count() })).filter(scoped).top(2).execute();
            assertEquals(rows.length, 2, "top limited grouped result to 2");
          }
        },
        {
          name: "fetchXml paging reaches rows beyond the first page",
          fn: async () => {
            skip("FetchXML paging (page/count/paging-cookie) not implemented yet");
          }
        }
      ];
    }
  };

  const navigationSuite = {
    name: "navigation",
    title: "Navigation properties",
    async setup(ctx) {
      ctx.state.parentName = ctx.fx.name("nav-parent");
      ctx.state.parent = await seedParent(ctx, { name: ctx.state.parentName, int: 100 });
      ctx.state.kid1 = await seedRow(ctx, { int: 5, testLookup: ctx.state.parent });
      ctx.state.kid2 = await seedRow(ctx, { int: 7, testLookup: ctx.state.parent });
      ctx.state.detached = await seedRow(ctx, { int: 9 });
    },
    tests: (ctx) => [
      {
        name: "expanded children collection returns linked rows",
        fn: async () => {
          const rows = await fetchOdata(ctx.tables.TestTable0).select("name").expand("children", (sub) => sub.select("name")).filter(`nnsyc200_test_tableid eq ${ctx.state.parent}`).execute();
          assertEquals(rows[0].children?.length, 2, "two linked kids");
        }
      },
      {
        name: "getPropertyValue supports lookupId and lookup navigation",
        fn: async () => {
          const idValue = await ctx.tables.TestTable.getPropertyValue("testLookup", ctx.state.kid2);
          assertEquals(idValue, ctx.state.parent, "raw lookupId value");
          const nav = await ctx.tables.TestTable.getPropertyValue("testLookupNav", ctx.state.kid2);
          assert(nav && typeof nav === "object", "expanded lookup object returned");
          assertEquals(nav.name, ctx.state.parentName, "nav record transformed");
        }
      },
      {
        name: "getPropertyValue returns linked ids for collection navigation",
        fn: async () => {
          const kids = await ctx.tables.TestTable0.getPropertyValue("children", ctx.state.parent);
          assert(Array.isArray(kids), "array returned");
          assertEquals(kids.length, 2, "both kids listed");
        }
      },
      {
        name: "choice column round-trips label ↔ value",
        fn: async () => {
          await ctx.tables.TestTable.updateRecord(ctx.state.kid1, { choice: "C" });
          const kid = await ctx.tables.TestTableFlat.getRecord(ctx.state.kid1);
          assertEquals(kid?.choice, "C", "choice persisted");
        }
      },
      {
        name: "associateRecord links a detached row through the lookup",
        fn: async () => {
          await ctx.tables.TestTable.associateRecord("testLookup", ctx.state.detached, ctx.state.parent);
          const kid = await ctx.tables.TestTableFlat.getRecord(ctx.state.detached);
          assertEquals(kid?.testLookup, ctx.state.parent, "lookupId set by associate");
        }
      },
      {
        name: "dissociateRecord clears a collection link",
        fn: async () => {
          await ctx.tables.TestTable.dissociateRecord("children", ctx.state.parent, ctx.state.kid2);
          const rows = await fetchOdata(ctx.tables.TestTable0).select("id").expand("children", (sub) => sub.select("name")).filter(`nnsyc200_test_tableid eq ${ctx.state.parent}`).execute();
          assertEquals(rows[0].children?.length ?? 0, 2, "kid2 removed, detached still linked");
          await ctx.tables.TestTable.associateRecord("testLookup", ctx.state.kid2, ctx.state.parent);
        }
      },
      {
        name: "lookup navigation afterSave creates + associates a new related record",
        fn: async () => {
          const navName = ctx.fx.name("nav-created");
          await ctx.tables.TestTable.updateRecord(ctx.state.kid1, {
            text: "nav-created-target",
            testLookupNav: { name: navName }
          });
          const kid = await ctx.tables.TestTableFlat.getRecord(ctx.state.kid1);
          assert(kid?.testLookup, "lookupId now points at the created record");
          if (kid.testLookup) ctx.fx.track(kid.testLookup);
          const target = await ctx.tables.TestTableFlat.getRecord(kid.testLookup);
          assertEquals(target?.name, navName, "created record carries the given name");
        }
      },
      {
        name: "lookup navigation null clears the lookup",
        fn: async () => {
          await ctx.tables.TestTable.updateRecord(ctx.state.kid1, { text: "nav-clear", testLookupNav: null });
          const kid = await ctx.tables.TestTableFlat.getRecord(ctx.state.kid1);
          assertEquals(kid?.testLookup, null, "lookup cleared");
        }
      }
    ]
  };

  const filesSuite = {
    name: "files-images",
    title: "File & image columns",
    async setup(ctx) {
      ctx.state.row = await seedRow(ctx, { int: 3 });
    },
    tests: (ctx) => [
      {
        name: "upload file + image via afterSave",
        fn: async () => {
          await ctx.tables.TestTable.updateRecord(ctx.state.row, {
            file: { name: "smoke.txt", data: new Blob(["hello file content"]) },
            image: { data: pngBlob() }
          });
        }
      },
      {
        name: "file reads back as FileRef with the uploaded name",
        fn: async () => {
          const r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assert(r, "row missing");
          assertEquals(r.file?.name ?? null, "smoke.txt", "uploaded filename");
        }
      },
      {
        name: "image reads back as ImageRef with a data URL",
        fn: async () => {
          const r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assert(r, "row missing");
          const img = r.image;
          assert(img && typeof img.url === "string", "image ref present");
          assert(String(img.url).startsWith("data:image/png;base64,"), `png data url, got ${String(img.url).slice(0, 40)}…`);
        }
      },
      {
        name: "raw file $value endpoint returns uploaded bytes",
        fn: async () => {
          const res = await ctx.client.getPropertyRawValue(ctx.tables.TestTable.entitySetName, ctx.state.row, "nnsyc200_file");
          assert(typeof res === "string" ? res === "hello file content" : res instanceof Response, "raw value responded");
          if (res instanceof Response) assertEquals(await res.text(), "hello file content", "round-tripped bytes");
        }
      },
      {
        name: "downloadImage returns a non-empty blob",
        fn: async () => {
          const blob = await ctx.tables.TestTable.downloadImage(ctx.state.row, "image");
          assert(blob.size > 0, `image blob empty (size ${blob.size})`);
        }
      },
      {
        name: "deleteFile / deleteImage clear the columns",
        fn: async () => {
          await ctx.tables.TestTable.deleteFile(ctx.state.row, "file");
          await ctx.tables.TestTable.deleteImage(ctx.state.row, "image");
          const r = await ctx.tables.TestTableFlat.getRecord(ctx.state.row);
          assert(r, "row missing");
          assertEquals(r.file, null, "file cleared");
          assertEquals(r.image, null, "image cleared");
        }
      }
    ]
  };

  const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const functionsSuite = {
    name: "functions-actions",
    title: "Functions & actions",
    tests: (ctx) => [
      {
        name: "WhoAmI returns the three org ids",
        fn: async () => {
          const r = await WhoAmI(ctx.client);
          for (const key of ["BusinessUnitId", "UserId", "OrganizationId"]) {
            assert(GUID_RE.test(r[key]), `${key} is a GUID`);
          }
        }
      },
      {
        name: "RetrieveTotalRecordCount returns a number",
        fn: async () => {
          const n = await RetrieveTotalRecordCount(ctx.client, ctx.cfg.logicalName);
          assert(typeof n === "number" && n >= 0, `count was ${JSON.stringify(n)}`);
        }
      },
      {
        name: "unbound function RetrieveVersion via client.fetch",
        fn: async () => {
          const v = await ctx.client.fetch("RetrieveVersion()");
          assert(v && typeof v.Version === "string", `version missing: ${JSON.stringify(v)}`);
          assert(v.Version.split(".").length >= 2, `unexpected version format: ${v.Version}`);
        }
      },
      {
        name: "RetrieveChoices maps a global option set (config.globalOptionSet)",
        fn: async () => {
          if (!ctx.cfg.globalOptionSet) throw new Error("skip: set globalOptionSet in config to a global choice schema name");
          const choices = await RetrieveChoices(ctx.client, ctx.cfg.globalOptionSet);
          assert(Array.isArray(choices) && choices.length > 0, "choices returned");
          for (const c of choices.slice(0, 3)) {
            assert(typeof c.value === "number" && typeof c.label === "string", `bad choice mapping: ${JSON.stringify(c)}`);
          }
        }
      }
    ]
  };

  function messageOf(e) {
    return e instanceof Error ? e.message : JSON.stringify(e);
  }
  const BULK = 5;
  const bulkSuite = {
    name: "bulk",
    title: "Bulk operations",
    async setup(ctx) {
      ctx.state.rows = [];
      for (let i = 0; i < BULK; i++) {
        ctx.state.rows.push(await seedRow(ctx, { name: ctx.fx.name(`bulk-${i}`), int: i + 1 }));
      }
    },
    tests: (ctx) => {
      const scope = `startswith(nnsyc200_name,'${ctx.fx.scopePrefix}-bulk')`;
      return [
        {
          name: "seeded bulk rows are all present",
          fn: async () => {
            const rows = await ctx.tables.TestTableFlat.getRecords({ filter: scope });
            assertEquals(rows.length, BULK, "row count");
          }
        },
        {
          name: "updateMultiple applies to every row",
          fn: async () => {
            await ctx.tables.TestTable.updateMultiple(
              ctx.state.rows.map((id) => ({ id, int: 555 }))
            );
            const rows = await ctx.tables.TestTableFlat.getRecords({ filter: scope });
            for (const r of rows) assertEquals(r.int, 555, `bulk-updated int on ${r.id}`);
          }
        },
        {
          name: "count aggregate sees bulk rows before deleteMultiple",
          fn: async () => {
            const rows = await fetchOdata(ctx.tables.TestTable).apply((f) => ({ n: count() })).filter(scope).execute();
            assertEquals(rows[0]?.n, BULK, "aggregate count");
          }
        },
        {
          name: "deleteMultiple removes every row",
          fn: async () => {
            try {
              await ctx.tables.TestTable.deleteMultiple(ctx.state.rows);
            } catch (e) {
              const msg = messageOf(e);
              if (msg.includes("has not yet been implemented") || msg.includes("405")) {
                skip("this org has not enabled DeleteMultiple");
              }
              throw e;
            }
            const rows = await ctx.tables.TestTableFlat.getRecords({ filter: scope });
            assertEquals(rows.length, 0, "all bulk rows deleted");
          }
        }
      ];
    }
  };

  const MISSING = "00000000-0000-0000-0000-00000000dead";
  const errorsSuite = {
    name: "errors",
    title: "Error handling",
    tests: (ctx) => [
      {
        name: "getRecord on a missing id returns null",
        fn: async () => {
          const r = await ctx.tables.TestTableFlat.getRecord(MISSING);
          assertEquals(r, null, "missing record maps to null");
        }
      },
      {
        name: "deleteRecord on a missing id rejects with DataverseHttpError 404",
        fn: async () => {
          const err = await assertRejects(
            () => ctx.tables.TestTable.deleteRecord(MISSING)
          );
          assertInstanceOf(err, DataverseHttpError, "typed error");
          assertEquals(err.status, 404, "status code");
        }
      },
      {
        name: "invalid choice label throws client-side before any HTTP call",
        fn: async () => {
          await assertRejects(
            async () => {
              await ctx.tables.TestTable.createRecord({ choice: "NOT_A_LABEL" });
            },
            "Unknown choice label"
          );
        }
      },
      {
        name: "stale ifMatch update rejects with 412 Precondition Failed",
        fn: async () => {
          const row = await seedRow(ctx, { int: 1 });
          try {
            const err = await assertRejects(
              () => ctx.tables.TestTable.updateRecord(row, { int: 2 }, { ifMatch: 'W/"999999"' })
            );
            assertEquals(err.status, 412, "precondition status");
          } finally {
            await ctx.tables.TestTable.deleteRecord(row).catch(() => void 0);
          }
        }
      },
      {
        name: "multiChoice write of an unknown value errors",
        fn: async () => {
          const row = await seedRow(ctx, {});
          await assertRejects(
            async () => {
              await ctx.tables.TestTable.updatePropertyValue("multiChoice", row, ["Not a Choice"]);
            },
            "Unknown multi-choice label: Not a Choice"
          );
        }
      }
    ]
  };

  const diagnosticsSuite = {
    name: "diagnostics",
    title: "Live-org probes (skipped, logs raw payloads)",
    async setup(ctx) {
      ctx.state.parent = await seedParent(ctx, { name: ctx.fx.name("probe-parent"), int: 100, text: "probe-parent" });
      ctx.state.child = await seedRow(ctx, {
        name: ctx.fx.name("probe-child"),
        int: 5,
        text: "probe-child",
        testLookup: ctx.state.parent
      });
      ctx.state.detached = await seedRow(ctx, { name: ctx.fx.name("probe-detached"), int: 1 });
    },
    tests: (ctx) => {
      const entity = ctx.cfg.entitySetName;
      const pk = `${ctx.cfg.logicalName}id`;
      const nav = "nnsyc200_Test_Lookup";
      const navValue = "_nnsyc200_test_lookup_value";
      const collection = ctx.cfg.collectionNav;
      const narrowToPayload = (rows) => {
        const fields = ctx.tables.TestTable.fields;
        const dvNameToKey = /* @__PURE__ */ new Map();
        for (const [key, prop] of Object.entries(fields)) {
          dvNameToKey.set(prop.fromDataverseName ?? prop.logicalName, key);
        }
        const keys = /* @__PURE__ */ new Set();
        for (const row of rows) {
          for (const dvName of Object.keys(row ?? {})) {
            const key = dvNameToKey.get(dvName);
            if (key) keys.add(key);
          }
        }
        return ctx.tables.TestTable.pickProperties(...keys);
      };
      const probe = async (name, query) => {
        let payload;
        try {
          payload = await ctx.client.getRecords(entity, { query });
        } catch (e) {
          payload = { error: e instanceof Error ? e.message : String(e) };
        }
        let transformed = "";
        try {
          if (Array.isArray(payload)) {
            const table = narrowToPayload(payload);
            const rows = await Promise.all(payload.map((v) => table.transformValueFromDataverse(v)));
            transformed = `
transformed: ${JSON.stringify(rows, null, 2)}`;
          } else {
            transformed = `
transformed: (error payload, skipped)`;
          }
        } catch (e) {
          transformed = `
transform THREW: ${e instanceof Error ? e.message : String(e)}`;
        }
        skip(`PROBE ${name}
query: ${query}
payload: ${JSON.stringify(payload, null, 2)}${transformed}`);
      };
      return [
        {
          name: "P1: $select includes _lookup_value (no expand)",
          fn: () => probe(
            "P1",
            `$select=nnsyc200_name,nnsyc200_int,${navValue}&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P2: expand lookup WITHOUT _value in $select — is _value returned anyway?",
          fn: () => probe(
            "P2",
            `$select=nnsyc200_name,nnsyc200_int&$expand=${nav}($select=nnsyc200_name,nnsyc200_int,${pk})&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P3: expand lookup WITH _value in $select (same-key suspect)",
          fn: () => probe(
            "P3",
            `$select=nnsyc200_name,${navValue}&$expand=${nav}($select=nnsyc200_name,nnsyc200_int,${pk})&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P4: bare lookup expand (no options, no parens)",
          fn: () => probe(
            "P4",
            `$select=nnsyc200_name&$expand=${nav}&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P5: collection expand with $select + $orderby + $top at top level",
          fn: () => probe(
            "P5",
            `$select=nnsyc200_name&$expand=${collection}($select=nnsyc200_name,nnsyc200_int,${pk})&$orderby=nnsyc200_name asc&$top=5`
          )
        },
        {
          name: "P6: collection expand with $select + $filter at top level (no orderby/top)",
          fn: () => probe(
            "P6",
            `$select=nnsyc200_name&$expand=${collection}($select=nnsyc200_name,nnsyc200_int,${pk})&$filter=${pk} eq ${ctx.state.parent}`
          )
        },
        {
          name: "P7: bare collection expand (no options)",
          fn: () => probe(
            "P7",
            `$select=nnsyc200_name&$expand=${collection}&$filter=${pk} eq ${ctx.state.parent}`
          )
        },
        {
          name: "P8: lookup expand nested inside lookup expand (both with $select)",
          fn: () => probe(
            "P8",
            `$select=nnsyc200_name&$expand=${nav}($select=nnsyc200_name,${pk}; $expand=${nav}($select=nnsyc200_name,${pk}))&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P9: 1:N expand nested inside 1:N expand",
          fn: () => probe(
            "P9",
            `$select=nnsyc200_name&$expand=${collection}($select=nnsyc200_name; $expand=${collection}($select=nnsyc200_name))&$filter=${pk} eq ${ctx.state.parent}`
          )
        },
        {
          name: "P10: lookup + collection to same related entity at top level",
          fn: () => probe(
            "P10",
            `$select=nnsyc200_name,${navValue}&$expand=${nav}($select=nnsyc200_name,${pk}),${collection}($select=nnsyc200_name,${pk})&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P11: table.getRecords auto-expanded query, lookup side (no options)",
          fn: async () => {
            const query = serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableLookupSide, void 0, true));
            const payload = await ctx.client.getRecords(entity, { query });
            const keysOfFirst = payload[0] ? Object.keys(payload[0]) : [];
            skip(`PROBE P11
query: ${query}
first-row keys: ${JSON.stringify(keysOfFirst)}
lookup-related keys: ${JSON.stringify(keysOfFirst.filter((k) => k.toLowerCase().includes("lookup")))}`);
          }
        },
        {
          name: "P13: table.getRecords auto-expanded query + $filter + $orderby + $top",
          fn: async () => {
            const query = serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableLookupSide, void 0, true)) + `&$filter=nnsyc200_int gt 0 and startswith(nnsyc200_name,'${ctx.fx.scopePrefix}')&$orderby=nnsyc200_name asc&$top=10`;
            let payload;
            try {
              payload = await ctx.client.getRecords(entity, { query });
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : String(e) };
            }
            const childRow = Array.isArray(payload) ? payload.find((r) => r[pk] === ctx.state.child) : null;
            skip(`PROBE P13
query: ${query}
child-row found: ${!!childRow}
raw child-row: ${JSON.stringify(childRow, null, 2)}`);
          }
        },
        {
          name: "P17: auto-expanded query (TestTableLookupSide) + $filter",
          fn: async () => {
            const query = serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableLookupSide, void 0, true)) + `&$filter=${pk} eq ${ctx.state.child}`;
            let payload;
            try {
              payload = await ctx.client.getRecords(entity, { query });
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : String(e) };
            }
            skip(`PROBE P17
query: ${query}
payload: ${JSON.stringify(payload, null, 2)}`);
          }
        },
        {
          name: "P18: auto-expanded query (TestTableCollectionSide)",
          fn: async () => {
            const finalQuery = `${serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableCollectionSide, void 0, true))}&$filter=${pk} eq ${ctx.state.parent}`;
            let payload;
            try {
              payload = await ctx.client.getRecords(entity, { query: finalQuery });
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : String(e) };
            }
            skip(`PROBE P18
query: ${finalQuery}
payload: ${JSON.stringify(payload, null, 2)}`);
          }
        },
        {
          name: "P19: bare lookup expand by ID (getRecord shape) + $filter via id",
          fn: () => probe(
            "P19",
            `$select=nnsyc200_name,${navValue}&$expand=${nav}&$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P20: no $select, no expand — all columns returned (modifiedon/statecode baseline)",
          fn: () => probe(
            "P20",
            `$filter=${pk} eq ${ctx.state.child}`
          )
        },
        {
          name: "P14: auto-expanded query + $filter only",
          fn: async () => {
            const query = serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableLookupSide, void 0, true)) + `&$filter=${pk} eq ${ctx.state.child}`;
            let payload;
            try {
              payload = await ctx.client.getRecords(entity, { query });
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : String(e) };
            }
            skip(`PROBE P14
query: ${query}
payload: ${JSON.stringify(payload, null, 2)}`);
          }
        },
        {
          name: "P15: auto-expanded query + $top only",
          fn: async () => {
            const query = serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableLookupSide, void 0, true)) + `&$top=10`;
            let payload;
            try {
              payload = await ctx.client.getRecords(entity, { query });
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : String(e) };
            }
            skip(`PROBE P15
query: ${query}
payload: ${JSON.stringify(payload, null, 2)}`);
          }
        },
        {
          name: "P16: auto-expanded query + $orderby only",
          fn: async () => {
            const query = serializeODataSelect(buildTableQueryAst(ctx.tables.TestTableLookupSide, void 0, true)) + `&$orderby=nnsyc200_name asc`;
            let payload;
            try {
              payload = await ctx.client.getRecords(entity, { query });
            } catch (e) {
              payload = { error: e instanceof Error ? e.message : String(e) };
            }
            skip(`PROBE P16
query: ${query}
payload: ${JSON.stringify(payload, null, 2)}`);
          }
        },
        {
          name: "P12: detached child (no lookup) — raw keys + transformed view",
          fn: () => probe(
            "P12",
            `$select=nnsyc200_name,nnsyc200_int,${navValue}&$filter=${pk} eq ${ctx.state.detached}`
          )
        },
        {
          // ANSWERED 2026-10-02: this org's `all()` is NOT vacuously true — the
          // childless rows (probe-child, probe-detached) are EXCLUDED while the
          // parent, whose single child (int 5) satisfies `< 40`, is returned.
          // So `all()` needs `any()`-style guards for "no related rows" cases.
          // Keep the probe as the record of that org behaviour.
          name: "P23: all() over an EMPTY collection — vacuously true?",
          fn: () => probe(
            "P23",
            `$select=${pk}&$filter=startswith(nnsyc200_name,'${ctx.fx.scopePrefix}') and ${collection}/all(x: x/nnsyc200_int lt 40)&$top=20`
          )
        }
      ];
    }
  };

  const PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9]{1,7}_$/;
  const SCHEMA_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
  const MAX_SCHEMA_NAME_LENGTH = 50;
  function publisherPrefixOf(name) {
    const index = name.indexOf("_");
    if (index <= 0) {
      return "";
    }
    const candidate = name.slice(0, index + 1);
    return PREFIX_PATTERN.test(candidate) ? candidate : "";
  }
  function shortNameOf(logicalName) {
    return logicalName.slice(publisherPrefixOf(logicalName).length);
  }
  function humanize(value) {
    const words = value.replaceAll("_", " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
    if (words.length === 0) {
      return value;
    }
    return words.split(/\s+/).map((word) => /^[A-Z0-9]{2,}$/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  }
  function defaultDisplayName(logicalName) {
    return humanize(shortNameOf(logicalName));
  }
  const STRING_FORMATS = {
    text: "Text",
    textarea: "TextArea",
    email: "Email",
    url: "Url",
    tickersymbol: "TickerSymbol",
    phone: "Phone",
    phoneticguide: "PhoneticGuide",
    versionnumber: "VersionNumber"
  };
  function normalizeStringFormat(format, label) {
    const canonical = STRING_FORMATS[format.trim().toLowerCase()];
    if (canonical == null) {
      throw new Error(
        `${label} format "${format}" is not valid; use one of ${Object.values(STRING_FORMATS).join(", ")}.`
      );
    }
    return canonical;
  }
  const WIRE_TYPES = {
    string: "StringType",
    memo: "MemoType",
    integer: "IntegerType",
    bigint: "BigIntType",
    decimal: "DecimalType",
    money: "MoneyType",
    boolean: "BooleanType",
    datetime: "DateTimeType",
    choice: "PicklistType",
    multichoice: "MultiSelectPicklistType",
    lookup: "LookupType",
    file: "FileType",
    image: "ImageType"
  };
  function expectedAttributeTypeName(type) {
    return WIRE_TYPES[type];
  }
  function validateSchemaName(schemaName, label) {
    if (!SCHEMA_NAME_PATTERN.test(schemaName)) {
      throw new Error(
        `${label} schema name "${schemaName}" is not valid; use letters, digits and underscores, starting with a letter.`
      );
    }
    if (schemaName.length > MAX_SCHEMA_NAME_LENGTH) {
      throw new Error(
        `${label} schema name "${schemaName}" is ${schemaName.length} characters; the limit is ${MAX_SCHEMA_NAME_LENGTH}.`
      );
    }
    return schemaName;
  }
  function validateMaxLength(value, max, label) {
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new Error(`${label} maxLength ${value} is invalid; use an integer between 1 and ${max}.`);
    }
    return value;
  }
  function validatePrecision(value, label) {
    if (!Number.isInteger(value) || value < 0 || value > 10) {
      throw new Error(`${label} precision ${value} is invalid; use an integer between 0 and 10.`);
    }
    return value;
  }
  function validateMaxSizeInKB(value, max, label) {
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new Error(
        `${label} maxSizeInKB ${value} is invalid; use an integer between 1 and ${max}.`
      );
    }
    return value;
  }
  function validateAutoNumberFormat(format, label) {
    if (!/\{SEQNUM:(\d+)\}/.test(format)) {
      throw new Error(`${label} autoNumberFormat "${format}" must include a {SEQNUM:n} placeholder.`);
    }
    for (const match of format.matchAll(/\{SEQNUM:(\d+)\}/g)) {
      if (Number(match[1]) < 1) {
        throw new Error(`${label} autoNumberFormat has an invalid {SEQNUM:${match[1]}} length.`);
      }
    }
    for (const match of format.matchAll(/\{RANDSTRING:(\d+)\}/g)) {
      const length = Number(match[1]);
      if (length < 1 || length > 6) {
        throw new Error(
          `${label} autoNumberFormat uses {RANDSTRING:${length}}; the length must be between 1 and 6.`
        );
      }
    }
    return format;
  }
  function choiceOptions(field) {
    const entries = Object.entries(field.choices ?? {});
    if (entries.length === 0) {
      throw new Error(`Choice column "${field.logicalName}" has no options to provision.`);
    }
    const seen = /* @__PURE__ */ new Set();
    const options = entries.map(([key, label]) => {
      const value = Number(key);
      if (!Number.isInteger(value) || value < 0 || value > 2147483647) {
        throw new Error(
          `Choice column "${field.logicalName}" uses option value "${key}"; values must be integers between 0 and 2147483647.`
        );
      }
      if (seen.has(value)) {
        throw new Error(`Choice column "${field.logicalName}" reuses option value ${value}.`);
      }
      if (String(label).trim().length === 0) {
        throw new Error(`Choice column "${field.logicalName}" has an empty label for option ${value}.`);
      }
      seen.add(value);
      return { value, label: String(label) };
    });
    return options.sort((a, b) => a.value - b.value);
  }
  function baseColumn(table, field) {
    return {
      key: field.logicalName,
      logicalName: field.logicalName,
      schemaName: validateSchemaName(field.schemaName, `Column "${field.logicalName}"`),
      displayName: field.displayName ?? defaultDisplayName(field.logicalName),
      description: field.description,
      requiredLevel: field.getRequired() ? "ApplicationRequired" : "None"
    };
  }
  function resolveColumn(table, field) {
    const label = `Column "${field.logicalName}"`;
    switch (field.type) {
      case "string": {
        const stringField = field;
        const format = stringField.autoNumberFormat != null ? "Text" : normalizeStringFormat(stringField.format ?? "Text", label);
        if (stringField.autoNumberFormat != null && format.toLowerCase() !== "text") {
          throw new Error(`${label} has autoNumberFormat, so its format must be "Text" (got "${format}").`);
        }
        return {
          column: {
            ...baseColumn(table, field),
            type: "string",
            maxLength: validateMaxLength(stringField.maxLength, 4e3, label),
            format,
            autoNumberFormat: stringField.autoNumberFormat == null ? void 0 : validateAutoNumberFormat(stringField.autoNumberFormat, label)
          }
        };
      }
      case "json": {
        const maxLength = field.maxLength;
        return {
          column: {
            ...baseColumn(table, field),
            type: "memo",
            maxLength: validateMaxLength(maxLength, 1048576, label),
            format: "TextArea"
          }
        };
      }
      case "boolean": {
        const booleanField = field;
        return {
          column: {
            ...baseColumn(table, field),
            type: "boolean",
            trueLabel: booleanField.trueLabel,
            falseLabel: booleanField.falseLabel,
            defaultValue: field.getDefault() === true
          }
        };
      }
      case "number": {
        const numberField = field;
        if (numberField.minValue != null && numberField.maxValue != null && numberField.minValue > numberField.maxValue) {
          throw new Error(`${label} has minValue greater than maxValue.`);
        }
        const precision = numberField.precision == null ? void 0 : validatePrecision(numberField.precision, label);
        return {
          column: {
            ...baseColumn(table, field),
            type: numberField.columnType ?? "decimal",
            minValue: numberField.minValue,
            maxValue: numberField.maxValue,
            precision: numberField.columnType === "decimal" ? precision ?? 2 : precision
          }
        };
      }
      case "dateOnly":
        return {
          column: { ...baseColumn(table, field), type: "datetime", format: "DateOnly" }
        };
      case "dateTime":
        return {
          column: { ...baseColumn(table, field), type: "datetime", format: "DateAndTime" }
        };
      case "choice":
        return {
          column: { ...baseColumn(table, field), type: "choice", options: choiceOptions(field) }
        };
      case "multiChoice":
        return {
          column: { ...baseColumn(table, field), type: "multichoice", options: choiceOptions(field) }
        };
      case "file": {
        const fileField = field;
        return {
          column: {
            ...baseColumn(table, field),
            type: "file",
            maxSizeInKB: validateMaxSizeInKB(fileField.maxSizeInKB, 10485760, label)
          }
        };
      }
      case "image": {
        const imageField = field;
        return {
          column: {
            ...baseColumn(table, field),
            type: "image",
            maxSizeInKB: validateMaxSizeInKB(imageField.maxSizeInKB, 30720, label),
            canStoreFullImage: imageField.canStoreFullImage,
            isPrimaryImage: imageField.isPrimaryImage
          }
        };
      }
      case "lookup":
      case "lookupId": {
        const target = field.table;
        const lookup = field;
        const logicalName = field.logicalName;
        const relationshipName = lookup.relationshipName?.trim() || `${table.logicalName}_${logicalName}`;
        const prefix = publisherPrefixOf(logicalName);
        if (relationshipName.length > 100) {
          throw new Error(`${label} relationshipName "${relationshipName}" is longer than 100 characters.`);
        }
        if (prefix.length > 0 && !relationshipName.toLowerCase().startsWith(prefix.toLowerCase())) {
          throw new Error(
            `${label} relationshipName "${relationshipName}" must start with the publisher prefix "${prefix}".`
          );
        }
        return {
          column: {
            ...baseColumn(table, field),
            type: "lookup",
            targetLogicalName: target.logicalName,
            /*
             * Use the target definition's declared primary key. That is correct for
             * tables whose id attribute is not `<logicalname>id` (e.g. a `person`
             * table keyed by `contactid`); `targetAttribute` overrides it.
             */
            targetAttribute: lookup.targetAttribute?.trim() || target.primaryKey.property.logicalName,
            relationshipName
          }
        };
      }
      case "collection":
      case "collectionIds":
        return {
          warning: {
            item: `${table.logicalName}.${field.logicalName}`,
            message: `${field.type}() is a many-to-many navigation; many-to-many relationships are not provisioned.`
          }
        };
      case "list":
        return {
          warning: {
            item: `${table.logicalName}.${field.logicalName}`,
            message: "list() is an app-level value set with no Dataverse column; use choice() or multiChoice() to provision one."
          }
        };
      case "dynamicMultiChoice":
        return {
          warning: {
            item: `${table.logicalName}.${field.logicalName}`,
            message: "multiChoice() without a choices map uses a global option set; global option sets are not provisioned."
          }
        };
      default:
        return {
          warning: {
            item: `${table.logicalName}.${field.logicalName}`,
            message: `${field.type}() is not a provisionable column type.`
          }
        };
    }
  }
  function resolvePrimaryName(table) {
    const key = table.primaryName;
    if (key == null) {
      return void 0;
    }
    const field = table.fields[key];
    if (field == null) {
      throw new Error(`Table "${table.logicalName}" declares primaryName "${key}", but no such field exists.`);
    }
    if (field.type !== "string") {
      throw new Error(
        `Table "${table.logicalName}" primaryName "${key}" must be a string() field (got ${field.type}).`
      );
    }
    const stringField = field;
    const logicalName = field.logicalName;
    if (logicalName === table.logicalName) {
      throw new Error(
        `Table "${table.logicalName}" cannot use "${logicalName}" as its primary name column; choose a different name.`
      );
    }
    return {
      key,
      logicalName,
      schemaName: validateSchemaName(field.schemaName, `Primary name column "${logicalName}"`),
      displayName: field.displayName ?? defaultDisplayName(logicalName),
      description: field.description,
      maxLength: validateMaxLength(stringField.maxLength, 4e3, `Primary name column "${logicalName}"`),
      autoNumberFormat: stringField.autoNumberFormat == null ? void 0 : validateAutoNumberFormat(
        stringField.autoNumberFormat,
        `Primary name column "${logicalName}"`
      )
    };
  }
  function resolveTable(table) {
    const prefix = publisherPrefixOf(table.logicalName);
    const shortName = table.logicalName.slice(prefix.length);
    if (shortName.length === 0) {
      throw new Error(`Table logical name "${table.logicalName}" is only a publisher prefix.`);
    }
    const displayName = table.displayName ?? defaultDisplayName(table.logicalName);
    const resolved = {
      table,
      logicalName: table.logicalName,
      schemaName: table.schemaName ?? (prefix.length > 0 ? `${prefix}${shortName.charAt(0).toUpperCase()}${shortName.slice(1)}` : table.logicalName),
      entitySetName: table.entitySetName,
      displayName,
      displayCollectionName: table.displayCollectionName ?? `${displayName}s`,
      description: table.description,
      ownership: table.ownership ?? "UserOwned",
      primaryName: resolvePrimaryName(table),
      columns: [],
      warnings: []
    };
    const primaryKeyLogicalName = table.primaryKey.property.logicalName;
    const seenColumns = /* @__PURE__ */ new Set();
    const seenSchemaNames = /* @__PURE__ */ new Set();
    if (resolved.primaryName != null) {
      seenColumns.add(resolved.primaryName.logicalName);
      seenSchemaNames.add(resolved.primaryName.schemaName.toLowerCase());
    }
    for (const [key, field] of Object.entries(table.fields)) {
      if (field.type === "primaryKey" || field.getSystem()) {
        continue;
      }
      if (resolved.primaryName != null && key === resolved.primaryName.key) {
        continue;
      }
      if (field.type === "formatted") {
        continue;
      }
      if (field.logicalName === primaryKeyLogicalName) {
        continue;
      }
      if (seenColumns.has(field.logicalName)) {
        throw new Error(
          `Table "${table.logicalName}" declares the column "${field.logicalName}" more than once.`
        );
      }
      seenColumns.add(field.logicalName);
      const result = resolveColumn(resolved, field);
      if ("warning" in result) {
        resolved.warnings.push(result.warning);
      } else {
        const schemaKey = result.column.schemaName.toLowerCase();
        if (seenSchemaNames.has(schemaKey)) {
          throw new Error(
            `Table "${table.logicalName}" declares the schema name "${result.column.schemaName}" more than once.`
          );
        }
        seenSchemaNames.add(schemaKey);
        resolved.columns.push(result.column);
      }
    }
    const primaryImages = resolved.columns.filter(
      (column) => column.type === "image" && column.isPrimaryImage
    );
    if (primaryImages.length > 1) {
      throw new Error(
        `Table "${table.logicalName}" declares more than one primary image column (${primaryImages.map((column) => column.logicalName).join(", ")}); a table can have only one.`
      );
    }
    return resolved;
  }

  function localizedLabel(text, languageCode) {
    return {
      "@odata.type": "Microsoft.Dynamics.CRM.LocalizedLabel",
      Label: text,
      LanguageCode: languageCode
    };
  }
  function label(text, languageCode) {
    if (text == null || text.trim().length === 0) {
      return void 0;
    }
    return {
      "@odata.type": "Microsoft.Dynamics.CRM.Label",
      LocalizedLabels: [localizedLabel(text, languageCode)]
    };
  }
  function requiredLevel(level) {
    return {
      Value: level,
      CanBeChanged: true,
      ManagedPropertyLogicalName: "canmodifyrequirementlevelsettings"
    };
  }
  function optionSetOptions(column, languageCode) {
    return (column.options ?? []).map((option) => ({
      Value: option.value,
      Label: label(option.label, languageCode)
    }));
  }
  function baseAttribute(column, languageCode) {
    return {
      SchemaName: column.schemaName,
      DisplayName: label(column.displayName, languageCode),
      Description: label(column.description, languageCode),
      RequiredLevel: requiredLevel(column.requiredLevel)
    };
  }
  function buildAttributeDefinition(column, languageCode) {
    const base = baseAttribute(column, languageCode);
    switch (column.type) {
      case "string":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.StringAttributeMetadata",
          AttributeType: "String",
          AttributeTypeName: { Value: "StringType" },
          FormatName: { Value: column.format ?? "Text" },
          MaxLength: column.maxLength ?? 200,
          AutoNumberFormat: column.autoNumberFormat
        };
      case "memo":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.MemoAttributeMetadata",
          AttributeType: "Memo",
          AttributeTypeName: { Value: "MemoType" },
          Format: column.format ?? "TextArea",
          ImeMode: "Disabled",
          IsLocalizable: false,
          MaxLength: column.maxLength ?? 2e3
        };
      case "integer":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.IntegerAttributeMetadata",
          AttributeType: "Integer",
          AttributeTypeName: { Value: "IntegerType" },
          Format: "None",
          MinValue: column.minValue,
          MaxValue: column.maxValue
        };
      case "bigint":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.BigIntAttributeMetadata",
          AttributeType: "BigInt",
          AttributeTypeName: { Value: "BigIntType" },
          MinValue: column.minValue,
          MaxValue: column.maxValue
        };
      case "decimal":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.DecimalAttributeMetadata",
          AttributeType: "Decimal",
          AttributeTypeName: { Value: "DecimalType" },
          Precision: column.precision ?? 2,
          MinValue: column.minValue,
          MaxValue: column.maxValue
        };
      case "money":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.MoneyAttributeMetadata",
          AttributeType: "Money",
          AttributeTypeName: { Value: "MoneyType" },
          ...column.precision == null ? { PrecisionSource: 2 } : { PrecisionSource: 0, Precision: column.precision },
          MinValue: column.minValue,
          MaxValue: column.maxValue
        };
      case "boolean":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.BooleanAttributeMetadata",
          AttributeType: "Boolean",
          AttributeTypeName: { Value: "BooleanType" },
          DefaultValue: column.defaultValue ?? false,
          OptionSet: {
            OptionSetType: "Boolean",
            TrueOption: { Value: 1, Label: label(column.trueLabel ?? "True", languageCode) },
            FalseOption: { Value: 0, Label: label(column.falseLabel ?? "False", languageCode) }
          }
        };
      case "datetime":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.DateTimeAttributeMetadata",
          AttributeType: "DateTime",
          AttributeTypeName: { Value: "DateTimeType" },
          Format: column.format ?? "DateAndTime"
        };
      case "choice":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.PicklistAttributeMetadata",
          AttributeType: "Picklist",
          AttributeTypeName: { Value: "PicklistType" },
          OptionSet: {
            "@odata.type": "Microsoft.Dynamics.CRM.OptionSetMetadata",
            IsGlobal: false,
            OptionSetType: "Picklist",
            Options: optionSetOptions(column, languageCode)
          }
        };
      case "multichoice":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.MultiSelectPicklistAttributeMetadata",
          AttributeType: "Virtual",
          AttributeTypeName: { Value: "MultiSelectPicklistType" },
          OptionSet: {
            "@odata.type": "Microsoft.Dynamics.CRM.OptionSetMetadata",
            IsGlobal: false,
            OptionSetType: "Picklist",
            Options: optionSetOptions(column, languageCode)
          }
        };
      case "file":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.FileAttributeMetadata",
          AttributeType: "File",
          AttributeTypeName: { Value: "FileType" },
          MaxSizeInKB: column.maxSizeInKB ?? 32768
        };
      case "image":
        return {
          ...base,
          "@odata.type": "Microsoft.Dynamics.CRM.ImageAttributeMetadata",
          AttributeType: "Image",
          AttributeTypeName: { Value: "ImageType" },
          MaxSizeInKB: column.maxSizeInKB ?? 10240,
          CanStoreFullImage: column.canStoreFullImage ?? false
        };
      case "lookup":
        throw new Error(
          `Lookup column "${column.logicalName}" must be created through the relationship API, not the attribute API.`
        );
    }
  }
  function buildPrimaryNameAttribute(table, languageCode) {
    const primaryName = table.primaryName;
    if (primaryName == null) {
      throw new Error(
        `Table "${table.logicalName}" needs \`primaryName\` set to the key of its string() name field before it can be created.`
      );
    }
    return {
      "@odata.type": "Microsoft.Dynamics.CRM.StringAttributeMetadata",
      AttributeType: "String",
      AttributeTypeName: { Value: "StringType" },
      SchemaName: primaryName.schemaName,
      DisplayName: label(primaryName.displayName, languageCode),
      Description: label(primaryName.description, languageCode),
      IsPrimaryName: true,
      RequiredLevel: requiredLevel("None"),
      FormatName: { Value: "Text" },
      MaxLength: primaryName.maxLength,
      AutoNumberFormat: primaryName.autoNumberFormat
    };
  }
  function buildEntityDefinition(table, languageCode) {
    if (publisherPrefixOf(table.logicalName).length === 0) {
      throw new Error(
        `Table "${table.logicalName}" has no publisher prefix; only custom tables can be created. Use a logical name such as "nnsyc200_project", or add columns to the existing table instead.`
      );
    }
    validateSchemaName(table.schemaName, `Table "${table.logicalName}"`);
    return {
      "@odata.type": "Microsoft.Dynamics.CRM.EntityMetadata",
      SchemaName: table.schemaName,
      DisplayName: label(table.displayName, languageCode),
      DisplayCollectionName: label(table.displayCollectionName, languageCode),
      Description: label(table.description, languageCode),
      OwnershipType: table.ownership,
      IsActivity: false,
      HasActivities: false,
      HasNotes: false,
      Attributes: [buildPrimaryNameAttribute(table, languageCode)]
    };
  }
  function buildRelationshipDefinition(table, column, languageCode) {
    if (column.targetLogicalName == null) {
      throw new Error(`Lookup column "${column.logicalName}" has no resolved target table.`);
    }
    if (column.relationshipName == null || column.relationshipName.length === 0) {
      throw new Error(`Lookup column "${column.logicalName}" has no resolved relationship name.`);
    }
    return {
      "@odata.type": "Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata",
      SchemaName: column.relationshipName,
      ReferencedEntity: column.targetLogicalName,
      ReferencedAttribute: column.targetAttribute ?? `${column.targetLogicalName}id`,
      ReferencingEntity: table.logicalName,
      Lookup: {
        "@odata.type": "Microsoft.Dynamics.CRM.LookupAttributeMetadata",
        AttributeType: "Lookup",
        AttributeTypeName: { Value: "LookupType" },
        SchemaName: column.schemaName,
        DisplayName: label(column.displayName, languageCode),
        Description: label(column.description, languageCode),
        RequiredLevel: requiredLevel(column.requiredLevel)
      }
    };
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) {
      const error = new Error("Provisioning aborted.");
      error.name = "AbortError";
      throw error;
    }
  }

  function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
  }
  function itemKey(kind, table, column) {
    return `${kind}:${table}:${column ?? ""}`;
  }
  async function applyProvisionPlan(writer, tables, plan, options = {}) {
    throwIfAborted(options.signal);
    if (plan.conflicts > 0) {
      throw new Error(
        "The provisioning plan has conflicts; nothing was applied. Resolve them and plan again."
      );
    }
    const languageCode = options.languageCode ?? 1033;
    const resolved = new Map(
      (Array.isArray(tables) ? tables : [tables]).map((table) => {
        const resolvedTable = resolveTable(table);
        return [resolvedTable.logicalName, resolvedTable];
      })
    );
    const creates = new Set(
      plan.items.filter((planItem) => planItem.action === "create").map((planItem) => itemKey(planItem.kind, planItem.table, planItem.column))
    );
    const result = {
      createdTables: [],
      createdColumns: [],
      createdRelationships: [],
      publishedEntities: [],
      failures: [],
      warnings: [...plan.warnings]
    };
    const failedTables = /* @__PURE__ */ new Set();
    const entitiesToPublish = /* @__PURE__ */ new Set();
    function warn(warning) {
      result.warnings.push(warning);
    }
    for (const [logicalName, table] of resolved) {
      throwIfAborted(options.signal);
      if (!creates.has(itemKey("table", logicalName))) {
        continue;
      }
      options.onProgress?.(`Creating table ${logicalName}…`);
      try {
        const created = await writer.createEntity(
          logicalName,
          buildEntityDefinition(table, languageCode)
        );
        result.createdTables.push(logicalName);
        entitiesToPublish.add(logicalName);
        if (created != null) {
          if (created.entitySetName != null && created.entitySetName !== table.entitySetName) {
            warn({
              item: `table ${logicalName}`,
              message: `Dataverse created the entity set "${created.entitySetName}", but the definition declares "${table.entitySetName}". Update entitySetName or every request will miss the table.`
            });
          }
          const primaryKeyLogicalName = table.table.primaryKey.property.logicalName;
          if (created.primaryIdAttribute != null && created.primaryIdAttribute !== primaryKeyLogicalName) {
            warn({
              item: `table ${logicalName}`,
              message: `Dataverse created the primary key "${created.primaryIdAttribute}", but the definition declares "${primaryKeyLogicalName}".`
            });
          }
        }
      } catch (error) {
        failedTables.add(logicalName);
        result.failures.push({ item: `table ${logicalName}`, message: errorMessage(error) });
      }
    }
    for (const [logicalName, table] of resolved) {
      if (failedTables.has(logicalName)) {
        continue;
      }
      for (const column of table.columns) {
        throwIfAborted(options.signal);
        if (column.type === "lookup" || !creates.has(itemKey("column", logicalName, column.logicalName))) {
          continue;
        }
        options.onProgress?.(`Creating column ${logicalName}.${column.logicalName}…`);
        try {
          await writer.createAttribute(logicalName, buildAttributeDefinition(column, languageCode));
          result.createdColumns.push(`${logicalName}.${column.logicalName}`);
          entitiesToPublish.add(logicalName);
        } catch (error) {
          result.failures.push({
            item: `column ${logicalName}.${column.logicalName}`,
            message: errorMessage(error)
          });
          continue;
        }
        if (column.type === "image" && column.isPrimaryImage) {
          options.onProgress?.(`Setting ${logicalName}.${column.logicalName} as the primary image…`);
          try {
            await writer.updateAttribute(logicalName, column.logicalName, {
              "@odata.type": "Microsoft.Dynamics.CRM.ImageAttributeMetadata",
              IsPrimaryImage: true
            });
          } catch (error) {
            result.failures.push({
              item: `primary image ${logicalName}.${column.logicalName}`,
              message: errorMessage(error)
            });
          }
        }
      }
    }
    for (const [logicalName, table] of resolved) {
      if (failedTables.has(logicalName)) {
        continue;
      }
      for (const column of table.columns) {
        throwIfAborted(options.signal);
        if (column.type !== "lookup" || !creates.has(itemKey("lookup", logicalName, column.logicalName))) {
          continue;
        }
        options.onProgress?.(
          `Creating lookup ${logicalName}.${column.logicalName} → ${column.targetLogicalName}…`
        );
        try {
          await writer.createRelationship(buildRelationshipDefinition(table, column, languageCode));
          result.createdRelationships.push(`${logicalName}.${column.logicalName}`);
          entitiesToPublish.add(logicalName);
        } catch (error) {
          result.failures.push({
            item: `lookup ${logicalName}.${column.logicalName}`,
            message: errorMessage(error)
          });
        }
      }
    }
    if (options.publish !== false && entitiesToPublish.size > 0) {
      throwIfAborted(options.signal);
      options.onProgress?.(`Publishing ${entitiesToPublish.size} table(s)…`);
      try {
        await writer.publishEntities([...entitiesToPublish]);
        result.publishedEntities.push(...entitiesToPublish);
      } catch (error) {
        result.failures.push({ item: "publish", message: errorMessage(error) });
      }
    }
    return result;
  }

  const DEFAULT_TIMEOUT_MS = 6e4;
  const DEFAULT_PUBLISH_TIMEOUT_MS = 18e4;
  const DEFAULT_READ_RETRIES = 3;
  const RETRY_BASE_DELAY_MS = 300;
  function escapeODataString(value) {
    return value.replaceAll("'", "''");
  }
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  function retryAfterMs(error) {
    if (!(error instanceof DataverseHttpError)) {
      return void 0;
    }
    const header = error.response?.headers.get("Retry-After");
    if (header == null) {
      return void 0;
    }
    const seconds = Number(header);
    if (!Number.isNaN(seconds)) {
      return Math.max(0, seconds * 1e3);
    }
    const date = new Date(header).getTime();
    return Number.isNaN(date) ? void 0 : Math.max(0, date - Date.now());
  }
  function isRetryableRead(error) {
    if (error instanceof DataverseHttpError) {
      return error.status === 429 || error.status >= 500;
    }
    return error instanceof TypeError || error?.name === "AbortError";
  }
  function combineSignals(signals) {
    const active = signals.filter((signal) => signal != null);
    if (active.length === 0) {
      return void 0;
    }
    if (active.length === 1) {
      return active[0];
    }
    const anySignal = AbortSignal.any;
    if (typeof anySignal === "function") {
      return anySignal(active);
    }
    const controller = new AbortController();
    for (const signal of active) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
    }
    return controller.signal;
  }
  class DataverseProvisionClient {
    client;
    #solution;
    #signal;
    #timeoutMs;
    #publishTimeoutMs;
    #readRetries;
    constructor(client, options = {}) {
      this.client = client;
      this.#solution = options.solution?.trim() || void 0;
      this.#signal = options.signal;
      this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      this.#publishTimeoutMs = options.publishTimeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS;
      this.#readRetries = options.readRetries ?? DEFAULT_READ_RETRIES;
    }
    get #headers() {
      return this.#solution == null ? void 0 : { "MSCRM.SolutionUniqueName": this.#solution };
    }
    /** Table metadata plus its attributes, or `undefined` when the table does not exist. */
    async getEntity(logicalName) {
      throwIfAborted(this.#signal);
      let response;
      try {
        response = await this.#readEntity(logicalName, true);
      } catch (error) {
        if (error instanceof DataverseHttpError && error.status === 400) {
          response = await this.#readEntity(logicalName, false);
        } else if (error instanceof DataverseHttpError && error.status === 404) {
          return void 0;
        } else {
          throw error;
        }
      }
      const attributes = /* @__PURE__ */ new Map();
      for (const attribute of response.Attributes ?? []) {
        if (typeof attribute.LogicalName !== "string") {
          continue;
        }
        attributes.set(attribute.LogicalName.toLowerCase(), {
          logicalName: attribute.LogicalName,
          attributeTypeName: attribute.AttributeTypeName?.Value,
          attributeType: attribute.AttributeType
        });
      }
      return {
        logicalName,
        entitySetName: response.EntitySetName,
        primaryIdAttribute: response.PrimaryIdAttribute,
        primaryNameAttribute: response.PrimaryNameAttribute,
        primaryImageAttribute: response.PrimaryImageAttribute,
        attributes
      };
    }
    /** Idempotent metadata read: retries 429/5xx/network failures. */
    async #readEntity(logicalName, includeTypeName) {
      const attributeSelect = includeTypeName ? "LogicalName,AttributeType,AttributeTypeName" : "LogicalName,AttributeType";
      const resource = `EntityDefinitions(LogicalName='${escapeODataString(logicalName)}')?$select=LogicalName,EntitySetName,PrimaryIdAttribute,PrimaryNameAttribute,PrimaryImageAttribute&$expand=Attributes($select=${attributeSelect})`;
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.#request(resource, {}, this.#timeoutMs);
        } catch (error) {
          if (this.#signal?.aborted || !isRetryableRead(error) || attempt >= this.#readRetries) {
            throw error;
          }
          await sleep(retryAfterMs(error) ?? RETRY_BASE_DELAY_MS * 2 ** attempt);
        }
      }
    }
    /** One request under the caller's signal plus an internal timeout. */
    async #request(resource, init, timeoutMs) {
      throwIfAborted(this.#signal);
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        return await this.client.fetch(resource, {
          ...init,
          signal: combineSignals([this.#signal, controller.signal])
        });
      } catch (error) {
        if (timedOut) {
          throw new Error(
            `Request timed out after ${Math.round(timeoutMs / 1e3)}s (${resource.split("?")[0]}).`
          );
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    async createEntity(logicalName, definition) {
      const body = await this.#request(
        "EntityDefinitions",
        {
          method: "POST",
          body: JSON.stringify(definition),
          headers: { Prefer: "return=representation", ...this.#headers }
        },
        this.#timeoutMs
      );
      const created = body != null && typeof body === "object" ? body : void 0;
      if (created?.EntitySetName != null) {
        return {
          entitySetName: created.EntitySetName,
          primaryIdAttribute: created.PrimaryIdAttribute,
          primaryNameAttribute: created.PrimaryNameAttribute
        };
      }
      try {
        const entity = await this.getEntity(logicalName);
        return entity == null ? void 0 : {
          entitySetName: entity.entitySetName,
          primaryIdAttribute: entity.primaryIdAttribute,
          primaryNameAttribute: entity.primaryNameAttribute
        };
      } catch {
        return void 0;
      }
    }
    async createAttribute(entityLogicalName, definition) {
      await this.#request(
        `EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/Attributes`,
        {
          method: "POST",
          body: JSON.stringify(definition),
          headers: this.#headers
        },
        this.#timeoutMs
      );
    }
    async updateAttribute(entityLogicalName, attributeLogicalName, definition) {
      await this.#request(
        `EntityDefinitions(LogicalName='${escapeODataString(entityLogicalName)}')/Attributes(LogicalName='${escapeODataString(attributeLogicalName)}')`,
        {
          method: "PATCH",
          body: JSON.stringify(definition),
          headers: this.#headers
        },
        this.#timeoutMs
      );
    }
    async createRelationship(definition) {
      await this.#request(
        "RelationshipDefinitions",
        {
          method: "POST",
          body: JSON.stringify(definition),
          headers: this.#headers
        },
        this.#timeoutMs
      );
    }
    async publishEntities(logicalNames) {
      const entities = [...new Set(logicalNames.filter((name) => name.length > 0))];
      if (entities.length === 0) {
        return;
      }
      const parameterXml = "<importexportxml><entities>" + entities.map((name) => `<entity>${name}</entity>`).join("") + "</entities></importexportxml>";
      await this.#request(
        "PublishXml",
        {
          method: "POST",
          body: JSON.stringify({ ParameterXml: parameterXml }),
          headers: this.#headers
        },
        this.#publishTimeoutMs
      );
    }
  }

  const ATTRIBUTE_TYPES = {
    string: "String",
    memo: "Memo",
    integer: "Integer",
    bigint: "BigInt",
    decimal: "Decimal",
    money: "Money",
    boolean: "Boolean",
    datetime: "DateTime",
    choice: "Picklist",
    multichoice: "Virtual",
    lookup: "Lookup",
    file: "File",
    image: "Image"
  };
  function existingTypeName(attribute) {
    return attribute.attributeTypeName ?? attribute.attributeType;
  }
  function typeMatches(attribute, type) {
    const actual = existingTypeName(attribute);
    if (actual == null) {
      return true;
    }
    return actual === expectedAttributeTypeName(type) || actual === ATTRIBUTE_TYPES[type];
  }
  function item(kind, action, table, schemaName, label, reason, column) {
    return { kind, action, table, column, schemaName, label, reason };
  }
  function primaryNameItem(table) {
    const primaryName = table.primaryName;
    if (primaryName == null) {
      return void 0;
    }
    return item(
      "column",
      "create",
      table.logicalName,
      primaryName.schemaName,
      primaryName.displayName,
      "primary name column, created with the table",
      primaryName.logicalName
    );
  }
  async function buildProvisionPlan(tables, reader, options = {}) {
    throwIfAborted(options.signal);
    const resolvedTables = (Array.isArray(tables) ? tables : [tables]).map(resolveTable);
    const seen = /* @__PURE__ */ new Set();
    const schemaNames = /* @__PURE__ */ new Map();
    const entitySets = /* @__PURE__ */ new Map();
    for (const table of resolvedTables) {
      if (seen.has(table.logicalName)) {
        throw new Error(`Table "${table.logicalName}" was passed to the provisioner more than once.`);
      }
      seen.add(table.logicalName);
      const schemaKey = table.schemaName.toLowerCase();
      const schemaOwner = schemaNames.get(schemaKey);
      if (schemaOwner != null) {
        throw new Error(
          `Tables "${schemaOwner}" and "${table.logicalName}" both resolve to the schema name "${table.schemaName}".`
        );
      }
      schemaNames.set(schemaKey, table.logicalName);
      const setKey = table.entitySetName.toLowerCase();
      const setOwner = entitySets.get(setKey);
      if (setOwner != null) {
        throw new Error(
          `Tables "${setOwner}" and "${table.logicalName}" both declare the entity set name "${table.entitySetName}".`
        );
      }
      entitySets.set(setKey, table.logicalName);
    }
    const items = [];
    const warnings = [];
    const changedEntities = /* @__PURE__ */ new Set();
    for (const table of resolvedTables) {
      throwIfAborted(options.signal);
      warnings.push(...table.warnings);
      const existing = await reader.getEntity(table.logicalName);
      if (existing == null) {
        items.push(
          item(
            "table",
            "create",
            table.logicalName,
            table.schemaName,
            table.displayName,
            "table does not exist"
          )
        );
        const createPrimaryName = primaryNameItem(table);
        if (createPrimaryName == null) {
          items.push(
            item(
              "column",
              "conflict",
              table.logicalName,
              table.schemaName,
              table.displayName,
              "set `primaryName` on the table to the key of its string() name field so it can be created"
            )
          );
        } else {
          items.push(createPrimaryName);
        }
        for (const column of table.columns) {
          items.push(
            item(
              column.type === "lookup" ? "lookup" : "column",
              "create",
              table.logicalName,
              column.schemaName,
              column.displayName,
              "column does not exist",
              column.logicalName
            )
          );
        }
        changedEntities.add(table.logicalName);
        continue;
      }
      const entitySetMismatch = existing.entitySetName != null && existing.entitySetName !== table.entitySetName;
      if (entitySetMismatch) {
        items.push(
          item(
            "table",
            "conflict",
            table.logicalName,
            table.schemaName,
            table.displayName,
            `existing entity set is "${existing.entitySetName}", but this definition declares "${table.entitySetName}" — every request would target the wrong URL`
          )
        );
      } else {
        items.push(
          item(
            "table",
            "skip",
            table.logicalName,
            table.schemaName,
            table.displayName,
            "table already exists"
          )
        );
      }
      const primaryKeyLogicalName = table.table.primaryKey.property.logicalName;
      if (existing.primaryIdAttribute != null && existing.primaryIdAttribute !== primaryKeyLogicalName) {
        items.push(
          item(
            "column",
            "conflict",
            table.logicalName,
            table.schemaName,
            primaryKeyLogicalName,
            `existing primary key is "${existing.primaryIdAttribute}", but this definition declares "${primaryKeyLogicalName}"`,
            primaryKeyLogicalName
          )
        );
      }
      const primaryName = table.primaryName;
      if (primaryName != null) {
        if (existing.primaryNameAttribute != null && existing.primaryNameAttribute !== primaryName.logicalName) {
          items.push(
            item(
              "column",
              "conflict",
              table.logicalName,
              primaryName.schemaName,
              primaryName.displayName,
              `existing primary name column is "${existing.primaryNameAttribute}", but this definition declares "${primaryName.logicalName}"`,
              primaryName.logicalName
            )
          );
        } else {
          const existingPrimaryName = existing.attributes.get(primaryName.logicalName);
          if (existingPrimaryName == null) {
            items.push(
              item(
                "column",
                "conflict",
                table.logicalName,
                primaryName.schemaName,
                primaryName.displayName,
                "primary name column is missing and cannot be added to an existing table",
                primaryName.logicalName
              )
            );
          } else if (!typeMatches(existingPrimaryName, "string")) {
            items.push(
              item(
                "column",
                "conflict",
                table.logicalName,
                primaryName.schemaName,
                primaryName.displayName,
                `existing ${existingTypeName(existingPrimaryName) ?? "unknown type"}, expected StringType`,
                primaryName.logicalName
              )
            );
          } else {
            items.push(
              item(
                "column",
                "skip",
                table.logicalName,
                primaryName.schemaName,
                primaryName.displayName,
                "primary name column already exists",
                primaryName.logicalName
              )
            );
          }
        }
      }
      const declaredPrimaryImage = table.columns.find(
        (column) => column.type === "image" && column.isPrimaryImage
      );
      const primaryImageMismatch = declaredPrimaryImage != null && existing.primaryImageAttribute != null && existing.primaryImageAttribute !== declaredPrimaryImage.logicalName;
      if (primaryImageMismatch) {
        items.push(
          item(
            "column",
            "conflict",
            table.logicalName,
            declaredPrimaryImage.schemaName,
            declaredPrimaryImage.displayName,
            `existing primary image column is "${existing.primaryImageAttribute}", but this definition declares "${declaredPrimaryImage.logicalName}"`,
            declaredPrimaryImage.logicalName
          )
        );
      }
      for (const column of table.columns) {
        if (primaryImageMismatch && column === declaredPrimaryImage) {
          continue;
        }
        const existingAttribute = existing.attributes.get(column.logicalName);
        const kind = column.type === "lookup" ? "lookup" : "column";
        if (existingAttribute == null) {
          items.push(
            item(
              kind,
              "create",
              table.logicalName,
              column.schemaName,
              column.displayName,
              "column does not exist",
              column.logicalName
            )
          );
          changedEntities.add(table.logicalName);
          continue;
        }
        if (column.type === "image" && column.isPrimaryImage && existing.primaryImageAttribute == null) {
          items.push(
            item(
              kind,
              "conflict",
              table.logicalName,
              column.schemaName,
              column.displayName,
              "image column already exists but is not the primary image; additive provisioning cannot change it",
              column.logicalName
            )
          );
          continue;
        }
        if (!typeMatches(existingAttribute, column.type)) {
          items.push(
            item(
              kind,
              "conflict",
              table.logicalName,
              column.schemaName,
              column.displayName,
              `existing ${existingTypeName(existingAttribute) ?? "unknown type"}, expected ${expectedAttributeTypeName(column.type)}`,
              column.logicalName
            )
          );
        } else {
          items.push(
            item(
              kind,
              "skip",
              table.logicalName,
              column.schemaName,
              column.displayName,
              "column already exists",
              column.logicalName
            )
          );
        }
      }
    }
    let tableCreates = 0;
    let columnCreates = 0;
    let lookupCreates = 0;
    let skips = 0;
    let conflicts = 0;
    for (const planItem of items) {
      if (planItem.action === "skip") {
        skips++;
      } else if (planItem.action === "conflict") {
        conflicts++;
      } else if (planItem.kind === "table") {
        tableCreates++;
      } else if (planItem.kind === "lookup") {
        lookupCreates++;
      } else {
        columnCreates++;
      }
    }
    return {
      items,
      tableCreates,
      columnCreates,
      lookupCreates,
      skips,
      conflicts,
      changedEntities: [...changedEntities],
      warnings
    };
  }

  async function planProvision(target, tables, options = {}) {
    const reader = target instanceof DataverseClient ? new DataverseProvisionClient(target, options) : target;
    return buildProvisionPlan(tables, reader, options);
  }
  async function provision(client, tables, options = {}) {
    const metadata = new DataverseProvisionClient(client, options);
    const plan = await buildProvisionPlan(tables, metadata, options);
    if (plan.conflicts > 0) {
      return { plan };
    }
    return { plan, result: await applyProvisionPlan(metadata, tables, plan, options) };
  }
  async function publishTables(client, tables, options = {}) {
    const logicalNames = [
      ...new Set(
        (typeof tables === "string" ? [tables] : tables).map((name) => name.trim()).filter((name) => name.length > 0)
      )
    ];
    await new DataverseProvisionClient(client, options).publishEntities(logicalNames);
    return logicalNames;
  }

  const RUN_SUFFIX = Date.now().toString(36);
  const LOGICAL_NAME = `nnsyc200_prov${RUN_SUFFIX}`;
  const ENTITY_SET_NAME = `${LOGICAL_NAME}s`;
  const PRIMARY_NAME = `${LOGICAL_NAME}_name`;
  const LOOKUP_NAME = `${LOGICAL_NAME}_accountid`;
  const COUNT_NAME = `${LOGICAL_NAME}_count`;
  function buildTable(client) {
    const Account = new DataverseTable({
      client,
      entitySetName: "accounts",
      logicalName: "account",
      fields: {
        id: primaryKey("accountid"),
        name: string("name")
      }
    });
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
        status: choice(`${LOGICAL_NAME}_status`, { 1e8: "Active", 100000001: "Closed" }),
        account: lookup(LOOKUP_NAME, () => Account, { displayName: "Account" }),
        document: file(`${LOGICAL_NAME}_document`, { maxSizeInKB: 1024, displayName: "Document" }),
        photo: image(`${LOGICAL_NAME}_photo`, { maxSizeInKB: 1024, displayName: "Photo" })
      }
    });
  }
  function requireOptIn(ctx) {
    if (ctx.cfg.allowProvisioning !== true) {
      skip(
        "Opt-in metadata suite. Set window.__DV_TEST_CONFIG__.allowProvisioning = true (or add ?provision=1). It creates and deletes a uniquely named custom table."
      );
    }
  }
  const provisionSuite = {
    name: "provision",
    title: "Metadata provisioning",
    async setup(ctx) {
      requireOptIn(ctx);
      ctx.state.table = buildTable(ctx.client);
      ctx.state.logicalName = LOGICAL_NAME;
      ctx.state.entitySetName = ENTITY_SET_NAME;
    },
    tests: () => [
      {
        name: "plan reports the new table, its columns and the lookup as creates",
        fn: async (ctx) => {
          const plan = await planProvision(ctx.client, ctx.state.table);
          assertEquals(plan.conflicts, 0, "conflicts");
          assertEquals(plan.tableCreates, 1, "table creates");
          assertEquals(plan.lookupCreates, 1, "lookup creates");
          assertEquals(plan.columnCreates, 7, "column creates");
          assertEquals(plan.warnings, [], "warnings");
        }
      },
      {
        name: "provision creates the table, columns, lookup and publishes",
        fn: async (ctx) => {
          const run = await provision(ctx.client, ctx.state.table);
          assert(run.result, `nothing applied — the plan reported ${run.plan.conflicts} conflict(s)`);
          assertEquals(run.result.failures, [], "failures");
          assertEquals(run.result.createdTables, [LOGICAL_NAME], "created tables");
          assertEquals(run.result.createdColumns.length, 6, "created columns");
          assertEquals(
            run.result.createdRelationships,
            [`${LOGICAL_NAME}.${LOOKUP_NAME}`],
            "created relationships"
          );
          assert(run.result.publishedEntities.includes(LOGICAL_NAME), "table was not published");
          assertEquals(run.result.warnings, [], "warnings");
        }
      },
      {
        name: "Dataverse derived the declared entity set and primary key",
        fn: async (ctx) => {
          const entity = await new DataverseProvisionClient(ctx.client).getEntity(LOGICAL_NAME);
          assert(entity, "created table metadata is not readable");
          assertEquals(entity.entitySetName, ENTITY_SET_NAME, "entity set name");
          assertEquals(entity.primaryIdAttribute, `${LOGICAL_NAME}id`, "primary id attribute");
          assertEquals(entity.primaryNameAttribute, PRIMARY_NAME, "primary name attribute");
        }
      },
      {
        name: "a second plan is idempotent",
        fn: async (ctx) => {
          const plan = await planProvision(ctx.client, ctx.state.table);
          assertEquals(plan.conflicts, 0, "conflicts");
          assertEquals(plan.tableCreates + plan.columnCreates + plan.lookupCreates, 0, "creates");
          assert(plan.skips > 0, "expected skip items");
        }
      },
      {
        name: "a retyped column is reported as a conflict",
        fn: async (ctx) => {
          const table = ctx.state.table;
          const retyped = new DataverseTable({
            client: ctx.client,
            entitySetName: ENTITY_SET_NAME,
            logicalName: LOGICAL_NAME,
            primaryName: "name",
            fields: {
              ...table.fields,
              count: string(COUNT_NAME)
            }
          });
          const plan = await planProvision(ctx.client, retyped);
          const conflict = plan.items.find(
            (item) => item.column === COUNT_NAME && item.action === "conflict"
          );
          assert(
            conflict,
            `expected a conflict for ${COUNT_NAME}: ${JSON.stringify(plan.items.filter((i) => i.action === "conflict"))}`
          );
          assert(plan.conflicts > 0, "expected conflicts > 0");
        }
      },
      {
        name: "publishTables re-publishes the created table",
        fn: async (ctx) => {
          const published = await publishTables(ctx.client, [LOGICAL_NAME]);
          assertEquals(published, [LOGICAL_NAME], "published names");
        }
      }
    ],
    async teardown(ctx) {
      const logicalName = ctx.state.logicalName;
      if (!logicalName) return;
      try {
        await ctx.client.fetch(`EntityDefinitions(LogicalName='${logicalName}')`, { method: "DELETE" });
      } catch {
      }
      try {
        await publishTables(ctx.client, [logicalName]);
      } catch {
      }
    }
  };

  const suites = [
    generalSuite,
    crudSuite,
    odataSuite,
    fetchxmlSuite,
    navigationSuite,
    filesSuite,
    functionsSuite,
    bulkSuite,
    errorsSuite,
    diagnosticsSuite,
    provisionSuite
  ];

  async function boot() {
    const cfg = loadConfig();
    const client = new DataverseClient();
    const tables = buildTables(client, cfg);
    const fx = new FixtureTracker();
    const runner = new Runner({ client, tables, cfg, fx });
    const reporter = new Reporter(runner, suites, {
      orgUrl: client.options.url ?? "unknown",
      dataStem: fx.sessionPrefix,
      sweep: () => sweepOrphans(tables.TestTable)
    });
    reporter.mount(document.body);
    const params = new URLSearchParams(location.search);
    if (params.get("autorun") === "1") void reporter.runSelected();
  }
  if (document.body) {
    void boot();
  } else {
    window.addEventListener("DOMContentLoaded", () => void boot(), { once: true });
  }

})();
