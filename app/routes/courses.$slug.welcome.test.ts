import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, expect, it, vi } from "vitest";
import { db, getSqlite } from "~/db";
import { setCurrentUserId } from "~/lib/session";
import { loader } from "./courses.$slug.welcome";

vi.mock("~/db", () => {
  const sqlite = new Database(":memory:");
  return { db: drizzle(sqlite), getSqlite: () => sqlite };
});

afterAll(() => getSqlite().close());

it("keeps the full ordered welcome curriculum beyond SQLite's OR depth limit", async () => {
  migrate(db, { migrationsFolder: "drizzle" });
  getSqlite().exec(`
    INSERT INTO users (id, name, email, role, created_at) VALUES
      (1, 'Teacher', 'teacher@example.test', 'instructor', '2026'),
      (2, 'Student', 'student@example.test', 'student', '2026');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Music', 'music');
    INSERT INTO courses (id, title, slug, description, sales_copy, instructor_id,
                         category_id, status, created_at, updated_at)
      VALUES (1, 'Piano', 'piano', 'Intro', 'Learn', 1, 1, 'published', '2026', '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES (2, 1, '2026');

    WITH RECURSIVE ids(id) AS (
      SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 1050
    )
    INSERT INTO modules (id, course_id, title, position, created_at)
      SELECT id, 1, 'Module', 1051 - id, '2026' FROM ids;
    INSERT INTO lessons (id, module_id, title, content, position, created_at) VALUES
      (1, 1049, 'Second', 'More', 2, '2026'),
      (2, 1, 'Final', 'End', 1, '2026'),
      (3, 1049, 'First', 'Start', 1, '2026');
  `);

  const request = new Request("https://example.test/courses/piano/welcome");
  request.headers.set("Cookie", await setCurrentUserId(request, 2));
  const { course } = await loader({
    request,
    params: { slug: "piano" },
  } as Parameters<typeof loader>[0]);

  expect(course.modules.map((mod) => mod.id)).toEqual(
    Array.from({ length: 1050 }, (_, i) => 1050 - i)
  );
  expect(course.modules[0].lessons).toEqual([]);
  expect(course.modules[1].lessons).toMatchObject([
    { id: 3, content: "Start" },
    { id: 1, content: "More" },
  ]);
  expect(course.modules.at(-1)?.lessons).toMatchObject([
    { id: 2, content: "End" },
  ]);
});
