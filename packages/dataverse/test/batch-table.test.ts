// @vitest-environment node
import { expect, test, vi } from "vitest";
import { DataverseClient, DataverseTable, createBatch, file, lookup, primaryKey, string, number } from "../src";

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

function jsonResponse(parts: string[]) {
  return new Response(multipart(parts), {
    status: 200,
    headers: { "Content-Type": "multipart/mixed; boundary=batchresponse" },
  });
}

function makePerson(client: DataverseClient) {
  return new DataverseTable({
    client,
    entitySetName: "people",
    logicalName: "person",
    fields: {
      id: primaryKey("personid"),
      name: string("fullname"),
      age: number("person_age"),
    },
  });
}

// --- Typed table CRUD ---

test("batch.table createRecord transforms the body and the returned record", async () => {
  let batchBody = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      batchBody = String(init?.body ?? "");
      return jsonResponse([
        httpPart("201 Created", {
          "Content-Type": "application/json",
          "OData-EntityId": "https://org.crm.dynamics.com/api/data/v9.2/people(guid-1)",
        }, JSON.stringify({
          "@odata.etag": 'W/"1"',
          personid: "guid-1",
          fullname: "Alice",
          person_age: 30,
        })),
      ]);
    },
  });
  const Person = makePerson(client);
  const batch = createBatch(client);
  const created = batch.table(Person).createRecord(
    { name: "Alice", age: 30 },
    { overriddenCreatedOn: "2026-09-13T14:22:00Z" },
  );
  await batch.execute();

  const record = await created;
  expect(record).toEqual({
    id: "guid-1",
    name: "Alice",
    age: 30,
    $etag: 'W/"1"',
  });
  expect(await created).toEqual(record);
  expect(batchBody).toContain("POST /api/data/v9.2/people?$select=");
  expect(batchBody).toContain('{"fullname":"Alice","person_age":30,"overriddencreatedon":"2026-09-13T14:22:00.000Z"}');
  expect(batchBody).toMatch(/Prefer: .*return=representation/i);
});

test("batch.table updateRecord defaults If-Match to *, transforms values and responses", async () => {
  let batchBody = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      batchBody = String(init?.body ?? "");
      return jsonResponse([
        httpPart("200 OK", { "Content-Type": "application/json" }, JSON.stringify({
          personid: "guid-1",
          fullname: "Bob",
          person_age: 40,
        })),
      ]);
    },
  });
  const Person = makePerson(client);
  const batch = createBatch(client);
  const updated = batch.table(Person).updateRecord("guid-1", { name: "Bob", age: 40 });
  await batch.execute();

  expect(await updated).toEqual({ id: "guid-1", name: "Bob", age: 40, $etag: undefined });
  expect(batchBody).toContain("PATCH /api/data/v9.2/people(guid-1)?$select=");
  expect(batchBody).toMatch(/If-Match: \*/i);
  expect(batchBody).toContain('{"fullname":"Bob","person_age":40}');
});

test("batch.table upsertRecord creates without an id and patches without defaulting If-Match", async () => {
  const bodies: string[] = [];
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      bodies.push(String(init?.body ?? ""));
      return jsonResponse(bodies.length === 1
        ? [httpPart("201 Created", { "Content-Type": "application/json" }, JSON.stringify({ personid: "new-id", fullname: "New", person_age: null }))]
        : [httpPart("200 OK", { "Content-Type": "application/json" }, JSON.stringify({ personid: "guid-1", fullname: "Changed", person_age: null }))]);
    },
  });
  const Person = makePerson(client);
  const first = createBatch(client);
  const created = first.table(Person).upsertRecord(undefined, { name: "New" });
  await first.execute();
  expect(await created).toMatchObject({ id: "new-id", name: "New" });

  const second = createBatch(client);
  const updated = second.table(Person).upsertRecord("guid-1", { name: "Changed" });
  await second.execute();
  expect(await updated).toMatchObject({ id: "guid-1", name: "Changed" });

  expect(bodies[0]).toContain("POST /api/data/v9.2/people");
  expect(bodies[1]).toContain("PATCH /api/data/v9.2/people(guid-1)");
  expect(bodies[1]).not.toMatch(/If-Match:/i);
});

test("batch.table delete/activate/deactivate mirror table methods", async () => {
  const bodies: string[] = [];
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      bodies.push(String(init?.body ?? ""));
      const count = bodies.length;
      return jsonResponse([
        httpPart(count === 1 ? "204 No Content" : "204 No Content", {}),
        httpPart("204 No Content", {}),
        httpPart("204 No Content", {}),
      ]);
    },
  });
  const Person = makePerson(client);
  const batch = createBatch(client);
  const table = batch.table(Person);
  const deleted = table.deleteRecord("guid-1", { ifMatch: 'W/"1"' });
  const activated = table.activateRecord("guid-2");
  const deactivated = table.deactivateRecord("guid-2");
  await batch.execute();

  expect(await deleted).toBe("guid-1");
  expect(await activated).toBe("guid-2");
  expect(await deactivated).toBe("guid-2");
  const body = bodies[0]!;
  expect(body).toContain("DELETE /api/data/v9.2/people(guid-1) HTTP/1.1");
  expect(body).toMatch(/If-Match: W\/"1"/i);
  expect(body).toContain("PUT /api/data/v9.2/people(guid-2)/statecode HTTP/1.1");
  expect(body).toContain('{"value":0}');
  expect(body).toContain('{"value":1}');
});

test("batch.table getRecord returns a typed record or null on 404", async () => {
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async () => jsonResponse([
      httpPart("200 OK", { "Content-Type": "application/json" }, JSON.stringify({ personid: "guid-1", fullname: "Alice", person_age: 30 })),
      httpPart("404 Not Found", { "Content-Type": "application/json" }, '{"error":{"code":"0x80060891","message":"missing"}}'),
    ]),
  });
  const Person = makePerson(client);
  const batch = createBatch(client);
  const table = batch.table(Person);
  const found = table.getRecord("guid-1", { ifNoneMatch: 'W/"1"' });
  const missing = table.getRecord("missing");
  await batch.execute();
  expect(await found).toEqual({ id: "guid-1", name: "Alice", age: 30, $etag: undefined });
  expect(await missing).toBeNull();
});

// --- Typed property operations ---

test("batch.table updatePropertyValue / deletePropertyValue batch plain value fields", async () => {
  let body = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      body = String(init?.body ?? "");
      return jsonResponse([
        httpPart("204 No Content", {}),
        httpPart("204 No Content", {}),
      ]);
    },
  });
  const Person = makePerson(client);
  const batch = createBatch(client);
  const table = batch.table(Person);
  const updated = table.updatePropertyValue("name", "guid-1", "Alice II");
  const cleared = table.deletePropertyValue("age", "guid-1");
  await batch.execute();

  expect(await updated).toBe("guid-1");
  expect(await cleared).toBe("guid-1");
  expect(body).toContain("PUT /api/data/v9.2/people(guid-1)/fullname HTTP/1.1");
  expect(body).toContain('{"value":"Alice II"}');
  expect(body).toContain("DELETE /api/data/v9.2/people(guid-1)/person_age HTTP/1.1");
});

// --- Changeset integration ---

test("changeset.table supports create + update using Content-ID reference", async () => {
  let body = "";
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (_url, init) => {
      body = String(init?.body ?? "");
      const nested = [
        'Content-Type: multipart/mixed; boundary="changesetresponse"',
        "",
        `--changesetresponse\r\n${httpPart("201 Created", { "Content-Type": "application/json" }, JSON.stringify({ personid: "guid-1", fullname: "New", person_age: 1 }))}`,
        `--changesetresponse\r\n${httpPart("200 OK", { "Content-Type": "application/json" }, JSON.stringify({ personid: "guid-1", fullname: "Updated", person_age: 1 }))}`,
        "--changesetresponse--",
      ].join("\r\n");
      return jsonResponse([nested]);
    },
  });
  const Person = makePerson(client);
  const batch = createBatch(client);
  const cs = batch.changeset().table(Person);
  const created = cs.createRecord({ name: "New", age: 1 });
  const updated = cs.updateRecord(created.reference!, { name: "Updated" });
  const result = await batch.execute();

  expect(result.ok).toBe(true);
  expect(created.reference).toBe("$1");
  expect(await created).toMatchObject({ id: "guid-1", name: "New" });
  expect(await updated).toMatchObject({ id: "guid-1", name: "Updated" });
  expect(body).toContain("Content-ID: 1");
  expect(body).toContain("Content-ID: 2");
  expect(body).toContain("PATCH /api/data/v9.2/people($1)?$select=");
});

// --- afterSave behavior ---

test("batch.table defers file afterSave uploads until after the batch response", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers }> = [];
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: String(init?.method), headers: new Headers(init?.headers) });
      if (calls.length === 1) {
        return jsonResponse([
          httpPart("201 Created", { "Content-Type": "application/json" }, JSON.stringify({ personid: "guid-1", fullname: "Alice" })),
        ]);
      }
      return new Response(null, { status: 204 });
    },
  });
  const Person = new DataverseTable({
    client,
    entitySetName: "people",
    logicalName: "person",
    fields: {
      id: primaryKey("personid"),
      name: string("fullname"),
      resume: file("myfile"),
    },
  });
  const batch = createBatch(client);
  const created = batch.table(Person).createRecord({
    name: "Alice",
    resume: { name: "resume.pdf", data: new Blob(["pdf-bytes"], { type: "application/pdf" }) },
  });
  await batch.execute();
  const record = await created;

  expect(record).toMatchObject({ id: "guid-1", name: "Alice" });
  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toBe("https://org.crm.dynamics.com/api/data/v9.2/$batch");
  expect(calls[1]!.url).toBe("https://org.crm.dynamics.com/api/data/v9.2/people(guid-1)/myfile");
  expect(calls[1]!.method).toBe("PATCH");
  expect(calls[1]!.headers.get("x-ms-file-name")).toBe("resume.pdf");
});

test("batch.table defers lookup navigation afterSave and runs nested upsert + associate", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const client = new DataverseClient({
    url: "https://org.crm.dynamics.com",
    fetch: async (url, init) => {
      const entry = { url: String(url), method: String(init?.method), body: init?.body ? String(init.body) : undefined };
      calls.push(entry);
      if (entry.url.endsWith("$batch")) {
        return jsonResponse([
          httpPart("201 Created", { "Content-Type": "application/json" }, JSON.stringify({ parentid: "parent-1", parent_name: "Parent" })),
        ]);
      }
      if (entry.url.includes("/children")) {
        return new Response(JSON.stringify({ childid: "child-1", child_name: "Child" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(null, { status: 204 });
    },
  });
  const Child = new DataverseTable({
    client,
    entitySetName: "children",
    logicalName: "child",
    fields: {
      id: primaryKey("childid"),
      name: string("child_name"),
    },
  });
  const Parent = new DataverseTable({
    client,
    entitySetName: "parents",
    logicalName: "parent",
    fields: {
      id: primaryKey("parentid"),
      name: string("parent_name"),
      child: lookup("primary_child", () => Child),
    },
  });
  const batch = createBatch(client);
  const created = batch.table(Parent).createRecord({
    name: "Parent",
    child: { name: "Child" } as any,
  });
  await batch.execute();
  const record = await created;

  expect(record).toMatchObject({ id: "parent-1", name: "Parent" });
  expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
    "POST https://org.crm.dynamics.com/api/data/v9.2/$batch",
    "POST https://org.crm.dynamics.com/api/data/v9.2/children?$select=childid,child_name",
    "PUT https://org.crm.dynamics.com/api/data/v9.2/parents(parent-1)/primary_child/$ref",
  ]);
  expect(calls[0]!.body).not.toContain("primary_child");
  expect(calls[1]!.body).toContain('{"child_name":"Child"}');
  expect(calls[2]!.body).toContain("children(child-1)");
});
