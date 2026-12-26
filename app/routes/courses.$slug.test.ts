import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enrollments } from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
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

function enrolledCourse() {
  const { user, course } = seedBaseData(testDb);
  testDb
    .insert(enrollments)
    .values({ userId: user.id, courseId: course.id })
    .run();

  async function load() {
    const request = new Request("https://example.test/courses/test-course");
    request.headers.set("Cookie", await setCurrentUserId(request, user.id));
    return loader({
      request,
      params: { slug: course.slug },
    } as Parameters<typeof loader>[0]);
  }

  return { sql: testDb.$client, load };
}

describe("course detail progress", () => {
  it("counts every completion, resumes from the first status and displays the last", async () => {
    const { sql, load } = enrolledCourse();
    sql.exec(`
      INSERT INTO courses
        (id, title, slug, description, sales_copy, instructor_id, category_id, status, created_at, updated_at)
        VALUES (2, 'Other', 'other', '', '', 2, 1, 'published', '2026', '2026');
      INSERT INTO modules (id, course_id, title, position, created_at) VALUES
        (1, 1, 'A', 1, '2026'), (2, 1, 'B', 1, '2026'),
        (3, 1, 'Empty', 0, '2026'), (4, 2, 'Other', 1, '2026');
      INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
        (1, 2, 'B1', 1, '2026'), (2, 1, 'A1', 1, '2026'),
        (3, 1, 'A2', 1, '2026'), (4, 4, 'Other', 1, '2026');
      INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
        (1, 2, 'completed'), (1, 2, 'completed'), (1, 2, 'not_started'),
        (1, 3, 'in_progress'), (1, 3, 'completed'), (1, 3, 'completed'),
        (2, 1, 'completed'), (1, 4, 'completed');
    `);

    const result = await load();
    const lessonOrder = result.course.modules.map((mod) =>
      mod.lessons.map((lesson) => lesson.id)
    );
    expect(lessonOrder).toEqual([[], [2, 3], [1]]);
    expect(result.lessonCount).toBe(3);
    expect(result.progress).toBe(133);
    expect(result.nextLessonId).toBe(3);
    expect(result.lessonProgressMap).toEqual({
      2: "not_started",
      3: "completed",
    });
  });

  it("keeps lessons and progress for large module and lesson IDs of both signs", async () => {
    const { sql, load } = enrolledCourse();
    sql.exec(`
      INSERT INTO modules (id, course_id, title, position, created_at) VALUES
        (1000000000000000128, 1, 'A', 1, '2026'),
        (-1000000000000000128, 1, 'B', 2, '2026'),
        (1, 1, 'C', 3, '2026');
      INSERT INTO lessons (id, module_id, title, position, created_at)
        SELECT id, id, title, 1, '2026' FROM modules;
      INSERT INTO lesson_progress (user_id, lesson_id, status)
        SELECT 1, id, 'completed' FROM lessons WHERE id <> 1;
    `);
    const statements = vi.spyOn(sql, "prepare");

    const result = await load();
    const largeId = Number("1000000000000000128");
    expect(result.lessonCount).toBe(3);
    expect(result.progress).toBe(67);
    expect(result.nextLessonId).toBe(1);
    expect(result.lessonProgressMap).toEqual({
      [largeId]: "completed",
      [-largeId]: "completed",
    });
    const listReads = statements.mock.calls.filter(([query]) =>
      query.includes("json_each(?)")
    );
    expect(listReads).toHaveLength(2);
  });

  it("reads progress once for a completed course with 1,050 modules and lessons", async () => {
    const { sql, load } = enrolledCourse();
    sql.exec(`
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 1050)
      INSERT INTO modules (id, course_id, title, position, created_at)
        SELECT i, 1, 'Module', i, '2026' FROM ids;
      INSERT INTO lessons (id, module_id, title, position, created_at)
        SELECT id, id, 'Lesson', 1, '2026' FROM modules;
      INSERT INTO lesson_progress (user_id, lesson_id, status)
        SELECT 1, id, 'completed' FROM lessons;
    `);
    const statements = vi.spyOn(sql, "prepare");

    const result = await load();
    expect(result.lessonCount).toBe(1050);
    expect(result.progress).toBe(100);
    expect(result.nextLessonId).toBeNull();
    expect(Object.keys(result.lessonProgressMap)).toHaveLength(1050);
    const progressReads = statements.mock.calls.filter(([query]) =>
      /lesson_progress/i.test(query)
    );
    expect(progressReads).toHaveLength(1);
  });
});
