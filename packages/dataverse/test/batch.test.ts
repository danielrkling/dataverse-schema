// @vitest-environment node
import { expect, test, vi } from "vitest";
import { DataverseBatchError, DataverseClient, DataverseHttpError, createBatch } from "../src";

function httpPart(status: string, headers: Record<string, string>, body = "") {
  return [
    "Content-Type: application/http",
    "Content-Transfer-Encoding: binary",
    "",
    `HTTP/1.1 ${status}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    body,
  ].join("\r\n");
}

function multipart(parts: string[], boundary = "batchresponse") {
  return `${parts.map((part) => `--${boundary}\r\n${part}`).join("\r\n")}\r\n--${boundary}--\r\n`;
}

function jsonResponse(body: string, boundary = "batchresponse") {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
  });
}

// --- Serialization and response mapping ---

test("createBatch queues operations, sends one $batch, and maps responses to handles", async () => {
  const bodies: string[] = [];
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: vi.fn(async (url, init) => {
      bodies.push(String(init?.body ?? ""));
      expect(String(url)).toBe("https://org.crm.dynamics.com/api/data/v9.2/$batch");
      expect(new Headers(init?.headers).get("Content-Type")).toMatch(/^multipart\/mixed; boundary="batch_/);
      return jsonResponse(multipart([
        httpPart("200 OK", { "Content-Type": "application/json" }, '{"name":"Contoso"}'),
        httpPart("200 OK", { "Content-Type": "application/json" }, '{"name":"Updated"}'),
      ]));
    }),
  });

  const batch = createBatch(client);
  const account = batch.getRecord("accounts", "guid-1", { query: "$select=name" });
  const updated = batch.patchRecord("accounts", "guid-1", { name: "Updated" });
  const result = await batch.execute();

  expect(bodies).toHaveLength(1);
  const body = bodies[0]!;
  expect(body).toContain("\r\n");
  expect(body).toContain("GET /api/data/v9.2/accounts(guid-1)?$select=name HTTP/1.1");
  expect(body).toContain("PATCH /api/data/v9.2/accounts(guid-1) HTTP/1.1");
  expect(body).toMatch(/Content-Type: application\/json; type=entry/i);
  expect(body).toMatch(/Prefer: .*return=representation/i);

  expect(result.ok).toBe(true);
  expect(result.operations).toHaveLength(2);
  expect(result.responses).toHaveLength(2);
  expect(result.failed).toHaveLength(0);
  expect(await account).toEqual({ name: "Contoso" });
  expect(await updated).toEqual({ name: "Updated" });
  expect(account.response?.status).toBe(200);
  expect(account.response?.headers.get("content-type")).toContain("application/json");
  expect(account.executed).toBe(true);
});

test("postRecord with returnRepresentation:false resolves the OData-EntityId id", async () => {
  let body = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    prefer: [{ annotations: "*" }],
    fetch: async (_url, init) => {
      body = String(init?.body ?? "");
      return jsonResponse(multipart([
        httpPart("204 No Content", {
          "OData-EntityId": "https://org.crm.dynamics.com/api/data/v9.2/accounts(guid-new)",
        }),
      ]));
    },
  });

  const batch = createBatch(client);
  const created = batch.postRecord(
    "accounts",
    { name: "New" },
    { returnRepresentation: false, overriddenCreatedOn: "2026-09-13T14:22:00Z" },
  );
  await batch.execute();

  expect(await created).toBe("guid-new");
  expect(body).toContain("POST /api/data/v9.2/accounts HTTP/1.1");
  expect(body).toContain('{"name":"New","overriddencreatedon":"2026-09-13T14:22:00.000Z"}');
  expect(body).not.toMatch(/Prefer: .*return=representation/i);
  expect(body).toMatch(/Prefer: .*odata\.include-annotations="\*"/i);
});

// --- Changesets ---

test("changesets serialize nested multipart, expose Content-ID references, and flatten responses", async () => {
  let body = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      body = String(init?.body ?? "");
      const nested = [
        "Content-Type: multipart/mixed; boundary=\"changesetresponse\"",
        "",
        `--changesetresponse\r\n${httpPart("201 Created", {
          "Content-Type": "application/json",
          "OData-EntityId": "https://org.crm.dynamics.com/api/data/v9.2/accounts(guid-created)",
        }, '{"accountid":"guid-created"}')}`,
        `--changesetresponse\r\n${httpPart("204 No Content", {
          "OData-EntityId": "https://org.crm.dynamics.com/api/data/v9.2/contacts(guid-contact)",
        })}`,
        "--changesetresponse--",
      ].join("\r\n");
      return jsonResponse(multipart([nested]));
    },
  });

  const batch = createBatch(client);
  const cs = batch.changeset();
  const created = cs.postRecord("accounts", { name: "Parent" });
  const linked = cs.postRecord("contacts", {
    fullname: "Child",
    "parentcustomerid_account@odata.bind": `accounts(${created.reference})`,
  });
  expect(created.contentId).toBe("1");
  expect(created.reference).toBe("$1");
  expect(linked.contentId).toBe("2");
  expect(linked.reference).toBe("$2");

  const result = await batch.execute();

  expect(body).toContain("Content-Type: multipart/mixed; boundary=\"changeset_");
  expect(body).toContain("Content-ID: 1");
  expect(body).toContain("Content-ID: 2");
  expect(body).toContain("POST /api/data/v9.2/accounts HTTP/1.1");
  expect(body).toContain("POST /api/data/v9.2/contacts HTTP/1.1");
  expect(body).toContain('"parentcustomerid_account@odata.bind":"accounts($1)"');
  expect(result.responses).toHaveLength(2);
  expect(result.ok).toBe(true);
  expect(await created).toEqual({ accountid: "guid-created" });
  expect(linked.response?.status).toBe(204);
  expect(linked.response?.entityId).toBe("https://org.crm.dynamics.com/api/data/v9.2/contacts(guid-contact)");
});

test("changeset request rejects GET/HEAD synchronously", () => {
  const client = new DataverseClient({ url: "https://org.crm.dynamics.com", fetch: async () => new Response("") });
  const batch = createBatch(client);
  const cs = batch.changeset();
  expect(() => cs.request("accounts(1)", { method: "GET" })).toThrow("not allowed inside a changeset");
  expect(() => cs.request("accounts(1)", { method: "HEAD" })).toThrow("not allowed inside a changeset");
  expect(() => batch.request("accounts(1)", { method: "GET" })).not.toThrow();
});

// --- Errors and result inspection ---

test("failed operations reject their handles with DataverseHttpError and appear in result.failed", async () => {
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async () => jsonResponse(multipart([
      httpPart("404 Not Found", {
        "Content-Type": "application/json",
      }, '{"error":{"code":"0x80060891","message":"Record not found"}}'),
      httpPart("400 Bad Request", {
        "Content-Type": "application/json",
      }, '{"error":{"code":"0x80040203","message":"Invalid property"}}'),
    ])),
  });

  const batch = createBatch(client);
  const missing = batch.getRecord("accounts", "missing-id");
  const invalid = batch.patchRecord("accounts", "guid-1", { name: "Bad" });
  const result = await batch.execute();

  expect(await missing).toBeNull();
  expect(result.ok).toBe(false);
  expect(result.failed).toEqual([invalid]);
  await expect(invalid).rejects.toBeInstanceOf(DataverseHttpError);
  await expect(invalid).rejects.toMatchObject({
    status: 400,
    body: { code: "0x80040203", message: "Invalid property" },
    message: "400 Invalid property",
  });
});

test("execute({ throwOnError: true }) throws DataverseBatchError with failed operations", async () => {
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async () => jsonResponse(multipart([
      httpPart("400 Bad Request", {
        "Content-Type": "application/json",
      }, '{"error":{"message":"Nope"}}'),
    ])),
  });

  const batch = createBatch(client);
  const failed = batch.patchRecord("accounts", "id", { name: "x" });
  let thrown: unknown;
  try {
    await batch.execute({ throwOnError: true });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(DataverseBatchError);
  const batchError = thrown as DataverseBatchError;
  expect(batchError.failedOperations).toEqual([failed]);
  expect(batchError.responses).toHaveLength(1);
  expect(batchError.raw).toContain("HTTP/1.1 400 Bad Request");
  expect(batchError.message).toContain("Nope");
  // The handle is still attached to its response even after execute() throws.
  expect(failed.response?.status).toBe(400);
  await expect(failed).rejects.toBeInstanceOf(DataverseHttpError);
});

// --- Lifecycle and isolation ---

test("handles reject clearly when awaited before execute", async () => {
  const client = new DataverseClient({ url: "https://org.crm.dynamics.com", fetch: async () => new Response("") });
  const batch = createBatch(client);
  const op = batch.getRecord("accounts", "guid-1");
  await expect(op).rejects.toThrow("has not been executed");
});

test("empty batch executes without a request and execute cannot be called twice", async () => {
  const fetchImpl = vi.fn(async () => jsonResponse(multipart([])));
  const client = new DataverseClient({ url: "https://org.crm.dynamics.com", fetch: fetchImpl });
  const batch = createBatch(client);
  const result = await batch.execute();
  expect(result).toEqual({ operations: [], responses: [], raw: "", ok: true, failed: [] });
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(batch.execute()).rejects.toThrow("already been executed");
  expect(() => batch.getRecord("accounts", "id")).toThrow("after batch.execute()");
});

test("separate batch instances do not share ambient state", async () => {
  const seen: string[] = [];
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      const body = String(init?.body ?? "");
      seen.push(body);
      const names = [...body.matchAll(/accounts\(([^)]+)\)/g)].map((match) => match[1]);
      return jsonResponse(multipart(names.map((name) =>
        httpPart("200 OK", { "Content-Type": "application/json" }, JSON.stringify({ name })),
      )));
    },
  });

  const first = createBatch(client);
  const second = createBatch(client);
  const a = first.getRecord("accounts", "first-id");
  const b = second.getRecord("accounts", "second-id");

  const [firstResult, secondResult] = await Promise.all([first.execute(), second.execute()]);
  expect(await a).toEqual({ name: "first-id" });
  expect(await b).toEqual({ name: "second-id" });
  expect(firstResult.responses).toHaveLength(1);
  expect(secondResult.responses).toHaveLength(1);
  expect(seen).toHaveLength(2);
});

// --- Raw request and generic helpers ---

test("request accepts object bodies and arbitrary methods/headers", async () => {
  let body = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      body = String(init?.body ?? "");
      return jsonResponse(multipart([
        httpPart("201 Created", { "Content-Type": "application/json" }, '{"ok":true}'),
      ]));
    },
  });

  const batch = createBatch(client);
  const op = batch.request("/accounts", {
    method: "post",
    headers: { "If-Match": 'W/"1"' },
    body: { name: "Raw" },
  });
  await batch.execute();

  expect(body).toContain("POST /api/data/v9.2/accounts HTTP/1.1");
  expect(body).toMatch(/if-match: W\/"1"/i);
  expect(body).toContain('{"name":"Raw"}');
  expect(await op).toEqual({ ok: true });
});

test("getPropertyValue unwraps the value property like the client method", async () => {
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async () => jsonResponse(multipart([
      httpPart("200 OK", { "Content-Type": "application/json" }, '{"value":"Alice"}'),
    ])),
  });
  const batch = createBatch(client);
  const name = batch.getPropertyValue("accounts", "guid-1", "name");
  await batch.execute();
  expect(await name).toBe("Alice");
});

test("client wide prefer options merge into per-operation Prefer headers", async () => {
  let body = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    prefer: [{ annotations: "*" }, { maxPageSize: 250 }],
    fetch: async (_url, init) => {
      body = String(init?.body ?? "");
      return jsonResponse(multipart([
        httpPart("200 OK", { "Content-Type": "application/json" }, "{}"),
      ]));
    },
  });
  const batch = createBatch(client);
  batch.patchRecord("accounts", "guid-1", { name: "B" });
  await batch.execute();
  expect(body).toContain('odata.include-annotations="*"');
  expect(body).toContain("odata.maxpagesize=250");
  expect(body.match(/return=representation/g)).toHaveLength(1);
});
