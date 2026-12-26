import { RouterContextProvider } from "react-router";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "~/db";
import { courses } from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
import { seedBaseData } from "~/test/setup";
import { loader } from "./courses";

vi.mock("~/db", async () => {
  const { createTestDb } = await import("~/test/setup");
  return { db: createTestDb() };
});

beforeEach(() => {
  db.$client.exec("BEGIN");
  return () => {
    vi.restoreAllMocks();
    db.$client.exec("ROLLBACK");
  };
});

afterAll(() => {
  db.$client.close();
});

async function loadCatalog(userId: number | null, query = "") {
  const url = new URL("https://test.invalid/courses" + query);
  const request = new Request(url);
  if (userId !== null) {
    request.headers.set("Cookie", await setCurrentUserId(request, userId));
  }
  return loader({
    url,
    request,
    pattern: "/courses",
    params: {},
    context: new RouterContextProvider(),
  });
}

it("batches visible courses without multiplying progress by enrollment rows", async () => {
  const { course, user, instructor } = seedBaseData(db);
  const [empty, other] = db
    .insert(courses)
    .values([
      { ...course, id: undefined, title: "Empty", slug: "empty" },
      { ...course, id: undefined, title: "Other", slug: "other" },
    ])
    .returning()
    .all();
  db.$client.exec(`
    INSERT INTO modules (id, course_id, title, position, created_at)
      VALUES (1, ${course.id}, 'A', 1, '2026'), (2, ${other.id}, 'B', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at)
      VALUES (1, 1, 'A', 1, '2026'), (2, 2, 'B', 1, '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES
      (${user.id}, ${course.id}, '2026'), (${user.id}, ${course.id}, '2026'),
      (${user.id}, ${empty.id}, '2026'), (${instructor.id}, ${other.id}, '2026');
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (${user.id}, 1, 'completed'), (${user.id}, 1, 'completed'),
      (${user.id}, 1, 'in_progress'), (${instructor.id}, 1, 'completed'),
      (${user.id}, 2, 'completed');
  `);

  const prepare = vi.spyOn(db.$client, "prepare");
  const result = await loadCatalog(user.id);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(6);
  const stats = result.courses.map((c) => [
    c.slug,
    [c.lessonCount, c.completedLessons, c.progress],
  ]);
  expect(Object.fromEntries(stats)).toEqual({
    [course.slug]: [1, 2, 200],
    empty: [0, 0, 0],
    other: [1, null, null],
  });

  prepare.mockClear();
  expect((await loadCatalog(user.id, "?q=missing")).courses).toEqual([]);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(2);

  prepare.mockClear();
  const guest = await loadCatalog(null, "?q=Other");
  expect(guest.courses).toMatchObject([
    { slug: "other", lessonCount: 1, completedLessons: null, progress: null },
  ]);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(4);
});

it("counts physical lessons and completions once per course for colliding lookup keys", async () => {
  const { course, user } = seedBaseData(db);
  const other = db
    .insert(courses)
    .values({ ...course, id: undefined, slug: "other" })
    .returning()
    .get();
  // These adjacent integers become the same Number when read from SQLite.
  const key = 2n ** 60n;
  db.$client.exec(`
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (${key}, ${course.id}, 'A', 1, '2026'),
      (${key + 1n}, ${course.id}, 'B', 2, '2026'),
      (${key + 2n}, ${other.id}, 'C', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (${key}, ${key}, 'A', 1, '2026'), (${key + 1n}, ${key}, 'B', 2, '2026'),
      (3, ${key + 1n}, 'C', 1, '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES
      (${user.id}, ${course.id}, '2026'), (${user.id}, ${other.id}, '2026');
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (${user.id}, ${key}, 'completed'), (${user.id}, ${key}, 'completed'),
      (${user.id}, ${key + 1n}, 'completed'), (${user.id}, 3, 'completed');
  `);

  const result = await loadCatalog(user.id);
  expect(result.courses).toHaveLength(2);
  for (const card of result.courses) {
    expect(card).toMatchObject({
      lessonCount: 2,
      completedLessons: 2,
      progress: 100,
    });
  }
});

it("matches valid enrollments by Number even when the enrolled course is outside the search", async () => {
  const { course, user } = seedBaseData(db);
  const key = 2n ** 60n;
  db.insert(courses)
    .values([
      { ...course, id: Number(key), slug: "valid", title: "Visible A" },
      { ...course, id: -Number(key), slug: "orphan", title: "Visible B" },
    ])
    .run();
  // Only the positive adjacent ID belongs to an actual course.
  db.$client.exec(`
    UPDATE courses SET id = ${key + 1n} WHERE id = ${course.id};
    PRAGMA defer_foreign_keys = ON;
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES
      (${user.id}, ${key + 1n}, '2026'), (${user.id}, ${-key + 1n}, '2026');
  `);

  const result = await loadCatalog(user.id, "?q=Visible");
  expect(result.courses).toHaveLength(2);
  expect(result.courses).toContainEqual(
    expect.objectContaining({ slug: "valid", completedLessons: 0, progress: 0 })
  );
  expect(result.courses).toContainEqual(
    expect.objectContaining({
      slug: "orphan",
      completedLessons: null,
      progress: null,
    })
  );
});
