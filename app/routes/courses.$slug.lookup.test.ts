import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb, seedBaseData } from "~/test/setup";
import { loader } from "./courses.$slug";

let testDb: ReturnType<typeof createTestDb>;

vi.mock("~/db", () => ({
  get db() {
    return testDb;
  },
}));

beforeEach(() => {
  testDb = createTestDb();
});

afterEach(() => {
  testDb.$client.close();
});

function load(slug: string) {
  return loader({
    request: new Request(`https://example.test/courses/${slug}`),
    params: { slug },
  } as Parameters<typeof loader>[0]);
}

it("reads the course description and sales copy only once", async () => {
  const { course } = seedBaseData(testDb);
  const statements = vi.spyOn(testDb.$client, "prepare");

  const result = await load(course.slug);
  expect(result.course.description).toBe(course.description);
  expect(result.course.salesCopy).toBe(course.salesCopy);

  const columns = statements.mock.results.flatMap((statement) =>
    statement.type === "return" ? statement.value.columns() : []
  );
  for (const field of ["description", "sales_copy"]) {
    expect(columns.filter((column) => column.name === field)).toHaveLength(1);
  }
});

it.each(["", "unknown"])("returns a 404 for slug %j", async (slug) => {
  seedBaseData(testDb);
  await expect(load(slug)).rejects.toMatchObject({
    data: "Course not found",
    init: { status: 404 },
  });
});
