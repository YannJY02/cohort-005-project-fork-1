import { and, count, eq, inArray, sql } from "drizzle-orm";
import { db } from "~/db";
import {
  enrollments,
  lessonProgress,
  LessonProgressStatus,
  lessons,
  modules,
  quizAttempts,
  quizzes,
  users,
} from "~/db/schema";

type RosterLesson = { id: number; title: string };

// The original lookups bound each returned ID as a JS Number. Round only
// the lookup key to binary64, never the stored foreign key being matched.
function courseModuleIds(courseId: number) {
  return sql`(select cast(${modules.id} as real) from ${modules}
              where ${modules.courseId} = ${courseId})`;
}

export function getEditorLessons(courseModules: { id: number }[]) {
  if (!courseModules.length) return [];
  return db
    .select()
    .from(lessons)
    .where(inArray(lessons.moduleId, idSet(courseModules.map((m) => m.id))))
    .orderBy(lessons.position)
    .all();
}

export function getRosterCounts(courseId: number) {
  // These are independent reads between the editor tree and enrollment list.
  const lessonCount = db
    .select({ count: count() })
    .from(lessons)
    .where(inArray(lessons.moduleId, courseModuleIds(courseId)))
    .get();
  const enrollmentCount = db
    .select({ count: count() })
    .from(enrollments)
    .where(eq(enrollments.courseId, courseId))
    .get();
  return {
    lessonCount: lessonCount?.count ?? 0,
    enrollmentCount: enrollmentCount?.count ?? 0,
  };
}

function idsJson(ids: number[]) {
  // JSON.stringify can shorten a large Number to a different SQLite integer.
  // Preserve the exact integer that a direct Number binding would compare.
  return ids.every(Number.isSafeInteger)
    ? JSON.stringify(ids)
    : `[${ids
        .map((id) => (Number.isInteger(id) ? BigInt(id) : JSON.stringify(id)))
        .join(",")}]`;
}

// Bind one parameter per set, even for courses with thousands of lessons.
function idSet(ids: number[]) {
  if (ids.length === 1) return sql`(${ids[0]})`;
  return sql`(select value from json_each(${idsJson(ids)}))`;
}

function getEnrollments(courseId: number) {
  return db
    .select({
      userId: enrollments.userId,
      enrolledAt: enrollments.enrolledAt,
      completedAt: enrollments.completedAt,
    })
    .from(enrollments)
    .where(eq(enrollments.courseId, courseId))
    .orderBy(enrollments.id)
    .all();
}

function getRosterQuizzes(courseId: number) {
  // Group by the original module and lesson rows: two modules may resolve
  // to the same lessons. SQLite takes the title from the unique minimum ID.
  return db.all<{ id: number; title: string; lessonTitle: string }>(sql`
    select min(q.id) as id, q.title, l.title as lessonTitle
    from ${quizzes} q
    join ${lessons} l on q.lesson_id = cast(l.id as real)
    join ${modules} m on l.module_id = cast(m.id as real)
    where m.course_id = ${courseId}
    group by m.id, l.id
    order by m.id, l.id
  `);
}

function getEditorQuizzes(courseLessons: RosterLesson[]) {
  if (!courseLessons.length) return [];
  const lessonIds = idSet(courseLessons.map((lesson) => lesson.id));

  // The old .get() read the lowest rowid for each lesson.
  const firstIds = sql`(
    select min(${quizzes.id}) from ${quizzes}
    where ${quizzes.lessonId} in ${lessonIds}
    group by ${quizzes.lessonId}
  )`;
  const rows = db
    .select({
      id: quizzes.id,
      title: quizzes.title,
      lessonId: quizzes.lessonId,
    })
    .from(quizzes)
    .where(inArray(quizzes.id, firstIds))
    .all();
  const byLesson = new Map(rows.map((quiz) => [quiz.lessonId, quiz]));

  return courseLessons.flatMap((lesson) => {
    const quiz = byLesson.get(lesson.id);
    return quiz ? [{ ...quiz, lessonTitle: lesson.title }] : [];
  });
}

type StudentDetails = {
  userId: number;
  name: string | null;
  email: string | null;
  completed: number;
  total: number;
};

function getStudentDetails(courseId: number, userIds: number[]) {
  if (!userIds.length) return new Map<number, StudentDetails>();

  // Re-read the scope after quizzes. Count each original lesson once, even
  // when several IDs round to the same lookup key for progress records.
  const rows = db.all<StudentDetails>(sql`
    with course_lessons as materialized (
      select cast(${lessons.id} as real) as lessonId from ${lessons}
      where ${lessons.moduleId} in ${courseModuleIds(courseId)}
    )
    select s.value as userId, u.name, u.email,
           (select count(*) from course_lessons) as total,
           count(p.id) as completed
    from json_each(${idsJson(userIds)}) s
    left join ${users} u on u.id = s.value
    left join ${lessonProgress} p on p.user_id = s.value
      and p.lesson_id in (select lessonId from course_lessons)
      and p.status = ${LessonProgressStatus.Completed}
    group by s.key
  `);
  return new Map(rows.map((row) => [row.userId, row]));
}

function getBestAttempts(userIds: number[], quizIds: number[]) {
  if (!userIds.length || !quizIds.length) return [];

  // Keep score and passed from the same row, including the first tied score.
  const ranked = db
    .select({
      userId: quizAttempts.userId,
      quizId: quizAttempts.quizId,
      score: quizAttempts.score,
      passed: quizAttempts.passed,
      rank: sql<number>`row_number() over (
        partition by ${quizAttempts.userId}, ${quizAttempts.quizId}
        order by ${quizAttempts.score} desc, ${quizAttempts.id}
      )`.as("rank"),
    })
    .from(quizAttempts)
    .where(
      and(
        inArray(quizAttempts.quizId, idSet(quizIds)),
        inArray(quizAttempts.userId, idSet(userIds))
      )
    )
    .as("ranked");

  const { userId, quizId, score, passed } = ranked;
  return db
    .select({ userId, quizId, score, passed })
    .from(ranked)
    .where(eq(ranked.rank, 1))
    .all();
}

export function getCourseRoster(
  courseId: number,
  courseLessons?: RosterLesson[]
) {
  const enrolled = getEnrollments(courseId);
  const userIds = [...new Set(enrolled.map((row) => row.userId))];
  const lessonQuizzes = courseLessons
    ? getEditorQuizzes(courseLessons)
    : getRosterQuizzes(courseId);
  const details = getStudentDetails(courseId, userIds);
  const attempts = getBestAttempts(
    userIds,
    lessonQuizzes.map((q) => q.id)
  );
  const best = new Map(attempts.map((a) => [`${a.userId}:${a.quizId}`, a]));

  const students = enrolled.map((row) => {
    const student = details.get(row.userId);
    return {
      userId: row.userId,
      name: student?.name ?? "Unknown",
      email: student?.email ?? "",
      enrolledAt: row.enrolledAt,
      completedAt: row.completedAt,
      progress: student?.total
        ? Math.round((student.completed / student.total) * 100)
        : 0,
      quizScores: lessonQuizzes.map((quiz) => {
        const attempt = best.get(`${row.userId}:${quiz.id}`);
        return {
          quizId: quiz.id,
          quizTitle: quiz.title,
          lessonTitle: quiz.lessonTitle,
          bestScore: attempt?.score ?? null,
          passed: attempt?.passed ?? null,
        };
      }),
    };
  });

  return { students, quizCount: lessonQuizzes.length };
}
