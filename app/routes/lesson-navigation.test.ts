import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { RouterContextProvider } from "react-router";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { db, getSqlite } from "~/db";
import { setCurrentUserId } from "~/lib/session";
import { loader } from "./courses.$slug.lessons.$lessonId";

vi.mock("~/db", async () => {
  const { drizzle } = await import("drizzle-orm/better-sqlite3");
  const db = drizzle(":memory:");
  return { db, getSqlite: () => db.$client };
});

const sqlite = getSqlite();

beforeAll(() => {
  migrate(db, { migrationsFolder: "drizzle" });
  sqlite.exec(`
    INSERT INTO users (id, name, email, role, created_at) VALUES
      (1, 'Student', 's@example.invalid', 'student', '2026'),
      (2, 'Teacher', 't@example.invalid', 'instructor', '2026');
    INSERT INTO categories (id, name, slug) VALUES (1, 'Category', 'category');
    INSERT INTO courses (id, title, slug, description, sales_copy, instructor_id,
                         category_id, status, created_at, updated_at) VALUES
      (1, 'Course', 'course', '', '', 2, 1, 'published', '2026', '2026'),
      (2, 'Other', 'other', '', '', 2, 1, 'published', '2026', '2026');
    INSERT INTO enrollments (user_id, course_id, enrolled_at) VALUES (1, 1, '2026');
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (3, 1, 'First', 1, '2026'), (1, 1, 'Empty', 2, '2026'),
      (2, 1, 'Middle', 2, '2026'), (4, 1, 'Last', 3, '2026'),
      (5, 2, 'Other', 1, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (1, 3, 'A', 1, '2026'), (2, 3, 'B', 1, '2026'), (3, 2, 'C', 1, '2026'),
      (4, 4, 'D', 1, '2026'), (5, 5, 'Other', 1, '2026');
  `);
});

beforeEach(() => {
  sqlite.exec("BEGIN");
});
afterEach(() => {
  vi.restoreAllMocks();
  sqlite.exec("ROLLBACK");
});
afterAll(() => sqlite.close());

function betweenReads(change: (previous: string, next: string) => void) {
  const prepare = sqlite.prepare.bind(sqlite);
  let previous = "";
  vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
    change(previous, query);
    previous = query;
    return prepare(query);
  });
}

async function load(lessonId = "3") {
  const url = new URL(
    `https://example.invalid/courses/course/lessons/${lessonId}`
  );
  const cookie = await setCurrentUserId(new Request(url), 1);
  return loader({
    request: new Request(url, {
      headers: { Cookie: cookie, "CF-IPCountry": "US" },
    }),
    url,
    params: { slug: "course", lessonId },
    context: new RouterContextProvider(),
    pattern: "/courses/:slug/lessons/:lessonId",
  });
}

it("keeps ties and empty modules while navigating across module boundaries", async () => {
  sqlite.exec(`
    UPDATE lessons SET content = 'Body', github_repo_url = 'repo' WHERE id = 3;
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (1, 5, 'completed'), (2, 4, 'completed'), (1, 2, 'completed');
  `);
  const page = await load();
  expect(page.curriculum).toEqual([
    {
      id: 3,
      title: "First",
      lessons: [
        { id: 1, title: "A" },
        { id: 2, title: "B" },
      ],
    },
    { id: 1, title: "Empty", lessons: [] },
    { id: 2, title: "Middle", lessons: [{ id: 3, title: "C" }] },
    { id: 4, title: "Last", lessons: [{ id: 4, title: "D" }] },
  ]);
  expect(page.prevLesson).toEqual({
    id: 2,
    title: "B",
    moduleId: 3,
    moduleTitle: "First",
  });
  expect(page.nextLesson).toEqual({
    id: 4,
    title: "D",
    moduleId: 4,
    moduleTitle: "Last",
  });
  expect(page.lesson).toMatchObject({
    id: 3,
    content: "Body",
    githubRepoUrl: "repo",
  });
  expect(page.instructorName).toBe("Teacher");
  expect(page.lessonStatus).toBe("in_progress");
  expect(page.lessonProgressMap).toEqual({ 2: "completed", 3: "in_progress" });
});

it("keeps both module titles when their IDs bind as the same Number", async () => {
  sqlite.exec(`
    INSERT INTO modules (id, course_id, title, position, created_at) VALUES
      (9007199254740993, 1, 'Earlier', 4, '2026'),
      (9007199254740992, 1, 'Later', 5, '2026');
    INSERT INTO lessons (id, module_id, title, position, created_at) VALUES
      (6, 9007199254740992, 'Matched', 1, '2026'),
      (7, 9007199254740993, 'Unmatched', 1, '2026');
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (1, 6, 'completed'), (1, 7, 'completed');
  `);
  const page = await load("4");
  const id = 9007199254740992;
  const lessons = [{ id: 6, title: "Matched" }];
  expect(page.curriculum.slice(4)).toEqual([
    { id, title: "Earlier", lessons },
    { id, title: "Later", lessons },
  ]);
  expect(page.nextLesson?.moduleTitle).toBe("Earlier");
  expect(page.lessonProgressMap).toEqual({ 4: "in_progress", 6: "completed" });
});

it("keeps navigation but refreshes progress membership after the write and reread", async () => {
  sqlite.exec(`
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (1, 4, 'completed'), (1, 5, 'completed');
  `);
  let progressReads = 0;
  betweenReads((previous) => {
    if (previous.includes('from "lesson_progress"') && ++progressReads === 2) {
      sqlite.exec(`
        UPDATE lessons SET module_id = 5 WHERE id = 4;
        UPDATE lessons SET module_id = 4 WHERE id = 5;
      `);
    }
  });

  const page = await load();
  expect(page.nextLesson?.id).toBe(4);
  expect(page.lessonStatus).toBe("in_progress");
  expect(page.lessonProgressMap).toEqual({ 3: "in_progress", 5: "completed" });
});

it("reads the original instructor's name after video state and before comments", async () => {
  sqlite.exec(`
    UPDATE lessons SET video_url = 'video', duration_minutes = 1 WHERE id = 3;
  `);
  betweenReads((previous, next) => {
    if (
      previous.includes('from "video_watch_events"') &&
      previous.includes("max(")
    ) {
      sqlite.exec(`
        UPDATE courses SET title = 'Changed', instructor_id = 1 WHERE id = 1;
        UPDATE users SET name = 'Revised' WHERE id = 2;
      `);
    }
    if (next.includes('from "comments"')) {
      sqlite.exec("UPDATE users SET name = 'Later' WHERE id = 2");
    }
  });

  const page = await load();
  expect(page.course).toEqual({ id: 1, title: "Course", slug: "course" });
  expect(page.instructorName).toBe("Revised");
});

it("uses the fallback if the instructor no longer matches the original ID", async () => {
  sqlite.exec("PRAGMA defer_foreign_keys = ON");
  betweenReads((previous) => {
    if (previous.includes('from "enrollments"')) {
      sqlite.exec("UPDATE users SET id = 6 WHERE id = 2");
    }
  });
  expect((await load()).instructorName).toBe("your instructor");
});

it("updates only the first progress row and shows the last one in the sidebar", async () => {
  sqlite.exec(`
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (1, 3, 'not_started'), (1, 3, 'completed');
  `);
  const page = await load();
  expect(page.lessonStatus).toBe("in_progress");
  expect(page.lessonProgressMap).toEqual({ 3: "completed" });
  expect(
    sqlite
      .prepare("SELECT status FROM lesson_progress ORDER BY id")
      .pluck()
      .all()
  ).toEqual(["in_progress", "completed"]);
});

it.each([
  ["in_progress", 1],
  ["completed", 0],
] as const)(
  "revisiting %s produces %i progress writes",
  async (status, writes) => {
    sqlite
      .prepare(
        "INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES (1, 3, ?)"
      )
      .run(status);
    const changes = sqlite.prepare("SELECT total_changes()").pluck();
    const before = Number(changes.get());
    const page = await load();
    expect(Number(changes.get()) - before).toBe(writes);
    expect(page.lessonStatus).toBe(status);
    expect(page.lessonProgressMap).toEqual({ 3: status });
  }
);

it("keeps progress and navigation beyond SQLite's expression depth", async () => {
  sqlite.exec(`
    WITH RECURSIVE ids(n) AS (VALUES(10) UNION ALL SELECT n+1 FROM ids WHERE n < 1059)
    INSERT INTO modules (id, course_id, title, position, created_at)
      SELECT n, 1, 'M', n, '2026' FROM ids;
    INSERT INTO lessons (id, module_id, title, position, created_at)
      SELECT id, id, 'L', 1, '2026' FROM modules WHERE id >= 10;
    INSERT INTO lesson_progress (user_id, lesson_id, status) VALUES
      (1, 1, 'completed'), (1, 1059, 'completed');
  `);
  const page = await load("1059");
  expect(page.curriculum).toHaveLength(1054);
  expect(page.prevLesson?.id).toBe(1058);
  expect(page.nextLesson).toBeNull();
  expect(page.lessonProgressMap).toEqual({ 1: "completed", 1059: "completed" });
});

it.each([
  ["UPDATE courses SET category_id = 99 WHERE id = 1", "Course not found"],
  ["UPDATE courses SET instructor_id = 99 WHERE id = 1", "Course not found"],
  ["UPDATE lessons SET module_id = 99 WHERE id = 3", "Module not found"],
  [
    "UPDATE lessons SET module_id = 5 WHERE id = 3",
    "Lesson not found in this course",
  ],
])("preserves the 404 for %s", async (change, message) => {
  sqlite.exec("PRAGMA defer_foreign_keys = ON");
  sqlite.exec(change);
  await expect(load()).rejects.toMatchObject({
    data: message,
    init: { status: 404 },
  });
});
