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

// Apply a change after the previous statement has returned its rows and
// before the loader starts its next read on the same in-memory database.
function betweenReads(change: (previousQuery: string) => void) {
  const sql = testDb.$client;
  const prepare = sql.prepare.bind(sql);
  let previousQuery = "";
  vi.spyOn(sql, "prepare").mockImplementation((query) => {
    change(previousQuery);
    previousQuery = query;
    return prepare(query);
  });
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

  it("keeps the initial tree but counts and checks progress at their own times", async () => {
    const { sql, load } = enrolledCourse();
    sql.exec(`
      INSERT INTO modules (id, course_id, title, position, created_at)
        VALUES (1, 1, 'A', 1, '2026');
      INSERT INTO lessons (id, module_id, title, position, created_at)
        VALUES (1, 1, 'Original', 1, '2026');
      INSERT INTO lesson_progress (user_id, lesson_id, status)
        VALUES (1, 1, 'completed');
    `);
    betweenReads((query) => {
      if (
        query.includes('from "lessons"') &&
        query.includes("order by") &&
        !query.includes('"lesson_progress"')
      ) {
        sql.exec(`INSERT INTO lessons (id, module_id, title, position, created_at)
          VALUES (2, 1, 'After tree', 2, '2026')`);
      }
      if (query.includes('from "enrollments"')) {
        sql.exec(`INSERT INTO lessons (id, module_id, title, position, created_at)
          VALUES (3, 1, 'After enrollment', 0, '2026')`);
      }
      if (query.includes('from "lesson_progress"') && query.includes("count(")) {
        sql.exec(`
          INSERT INTO lessons (id, module_id, title, position, created_at)
            VALUES (4, 1, 'After count', 3, '2026');
          INSERT INTO lesson_progress (user_id, lesson_id, status)
            VALUES (1, 4, 'completed');
        `);
      }
    });

    const result = await load();
    expect(result.course.modules[0].lessons.map((lesson) => lesson.id)).toEqual([
      1,
    ]);
    expect(result.lessonCount).toBe(2);
    expect(result.progress).toBe(33);
    expect(result.lessonProgressMap).toEqual({ 1: "completed", 4: "completed" });
    expect(result.nextLessonId).toBe(3);
  });

  it("resumes in the new order using completions after the displayed statuses", async () => {
    const { sql, load } = enrolledCourse();
    sql.exec(`
      INSERT INTO modules (id, course_id, title, position, created_at)
        VALUES (1, 1, 'A', 1, '2026'), (2, 1, 'B', 2, '2026');
      INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
        (1, 1, 'A1', 1, '2026'), (2, 2, 'B1', 1, '2026'),
        (3, 2, 'B2', 2, '2026'), (4, 2, 'B3', 3, '2026');
      INSERT INTO lesson_progress (user_id, lesson_id, status)
        VALUES (1, 2, 'in_progress');
    `);
    betweenReads((query) => {
      if (query.includes('from "enrollments"')) {
        sql.exec("UPDATE modules SET position = 0 WHERE id = 2");
      }
      if (query.includes('from "lesson_progress"') && !query.includes("count(")) {
        sql.exec(`
          UPDATE lessons SET position = 4 WHERE id = 3;
          UPDATE lesson_progress SET status = 'completed' WHERE lesson_id = 2;
        `);
      }
    });

    const result = await load();
    expect(result.course.modules.map((mod) => mod.id)).toEqual([1, 2]);
    expect(result.progress).toBe(0);
    expect(result.lessonProgressMap).toEqual({ 2: "in_progress" });
    expect(result.nextLessonId).toBe(4);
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

  it("matches direct Number lookups when a SQLite ID rounds out of range", async () => {
    const { sql, load } = enrolledCourse();
    sql.exec(`
      INSERT INTO modules (id, course_id, title, position, created_at) VALUES
        (9223372036854775807, 1, 'Unreachable', 1, '2026'),
        (1, 1, 'Reachable', 2, '2026');
      INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
        (1, 9223372036854775807, 'Hidden', 1, '2026'),
        (9223372036854775807, 1, 'Visible', 1, '2026');
      INSERT INTO lesson_progress (user_id, lesson_id, status)
        VALUES (1, 9223372036854775807, 'completed');
    `);

    const result = await load();
    expect(result.course.modules[0].lessons).toEqual([]);
    expect(result.lessonCount).toBe(1);
    expect(result.progress).toBe(0);
    expect(result.lessonProgressMap).toEqual({});
    expect(result.nextLessonId).toBe(Number(9223372036854775807n));
  });

  it("bounds progress reads for a completed course with 1,050 modules and lessons", async () => {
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
    expect(progressReads).toHaveLength(3);
    const [[completionCount], [displayedStatuses], [resumeTarget]] =
      progressReads;
    expect(completionCount).toContain("count(");
    expect(displayedStatuses).toContain('from "lesson_progress"');
    expect(resumeTarget).toContain('left join "lesson_progress"');
  });
});
