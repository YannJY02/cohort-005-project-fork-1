import { RouterContextProvider } from "react-router";
import { afterAll, expect, it, vi } from "vitest";
import { db } from "~/db";
import { courses } from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
import { seedBaseData } from "~/test/setup";
import { loader } from "./courses";

vi.mock("~/db", async () => {
  const { createTestDb } = await import("~/test/setup");
  return { db: createTestDb() };
});

afterAll(() => {
  vi.restoreAllMocks();
  db.$client.close();
});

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

  const cookie = await setCurrentUserId(
    new Request("https://test.invalid"),
    user.id
  );
  const prepare = vi.spyOn(db.$client, "prepare");
  function load(query: string) {
    const url = new URL("https://test.invalid/courses" + query);
    return loader({
      url,
      request: new Request(url, { headers: { Cookie: cookie } }),
      pattern: "/courses",
      params: {},
      context: new RouterContextProvider(),
    });
  }

  const result = await load("");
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
  expect((await load("?q=missing")).courses).toEqual([]);
  expect(prepare.mock.calls.length).toBeLessThanOrEqual(2);
});
