import { eq, placeholder } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  courses,
  enrollments,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
} from "~/db/schema";
import { setCurrentUserId } from "~/lib/session";
import { loader as studentModule } from "~/routes/courses.$slug.$moduleId";
import { loader as teacherModule } from "~/routes/instructor.$courseId.modules.$moduleId";
import { createTestDb, seedBaseData } from "./setup";

let db: ReturnType<typeof createTestDb>;
vi.mock("~/db", () => ({
  get db() {
    return db;
  },
}));

beforeEach(() => {
  db = createTestDb();
});

afterEach(() => {
  db.$client.close();
});

async function requestFor(userId: number) {
  const request = new Request("https://example.test/");
  request.headers.set("Cookie", await setCurrentUserId(request, userId));
  return request;
}

it("loads one module and course-wide progress across 1,050 modules", async () => {
  const { user, instructor, course } = seedBaseData(db);
  const id = placeholder("id");
  const addModule = db
    .insert(modules)
    .values({ id, courseId: course.id, title: "M", position: id })
    .prepare();
  const addLesson = db
    .insert(lessons)
    .values({ id, moduleId: id, title: "L", position: 1, content: "Body" })
    .prepare();
  for (let i = 1; i <= 1050; i++) {
    addModule.run({ id: i });
    addLesson.run({ id: i });
  }
  db.insert(enrollments).values({ userId: user.id, courseId: course.id }).run();
  const { Completed, InProgress } = LessonProgressStatus;
  db.insert(lessonProgress)
    .values([
      { userId: user.id, lessonId: 1, status: Completed },
      { userId: user.id, lessonId: 1050, status: Completed },
      { userId: user.id, lessonId: 1, status: InProgress },
      { userId: instructor.id, lessonId: 1, status: Completed },
    ])
    .run();

  const student = await studentModule({
    params: { slug: course.slug, moduleId: "1" },
    request: await requestFor(user.id),
  } as Parameters<typeof studentModule>[0]);
  const teacher = await teacherModule({
    params: { courseId: String(course.id), moduleId: "1" },
    request: await requestFor(instructor.id),
  } as Parameters<typeof teacherModule>[0]);

  expect(student.lessonProgressMap).toEqual({ 1: InProgress, 1050: Completed });
  expect(student.completedLessons).toBe(0);
  expect(student.module.lessons).toMatchObject([{ id: 1, content: "Body" }]);
  expect(teacher.module).toEqual(student.module);
  expect(teacher.course).toEqual(student.course);
});

it.each([
  { missing: "categoryId", teacherStatus: 404 },
  { missing: "instructorId", teacherStatus: 403 },
])("checks ownership before resolving a broken $missing", async ({
  missing,
  teacherStatus,
}) => {
  const { user, instructor, course } = seedBaseData(db);
  db.insert(modules)
    .values({ id: 1, courseId: course.id, title: "M", position: 1 })
    .run();
  db.$client.pragma("foreign_keys = OFF");
  db.update(courses)
    .set({ [missing]: -1 })
    .where(eq(courses.id, course.id))
    .run();

  await expect(
    studentModule({
      params: { slug: course.slug, moduleId: "1" },
      request: await requestFor(user.id),
    } as Parameters<typeof studentModule>[0])
  ).rejects.toMatchObject({ data: "Course not found", init: { status: 404 } });
  await expect(
    teacherModule({
      params: { courseId: String(course.id), moduleId: "1" },
      request: await requestFor(instructor.id),
    } as Parameters<typeof teacherModule>[0])
  ).rejects.toMatchObject({ init: { status: teacherStatus } });
});
