import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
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

export function courseModuleIds(courseId: number) {
  return sql`(select ${modules.id} from ${modules} where ${modules.courseId} = ${courseId})`;
}

function getRosterLessons(courseId: number) {
  // Preserve the roster's module-then-lesson scan order. The editor supplies
  // its own tree in position order instead.
  return db
    .select({ id: lessons.id, title: lessons.title })
    .from(lessons)
    .where(inArray(lessons.moduleId, courseModuleIds(courseId)))
    .orderBy(lessons.moduleId, lessons.id)
    .all();
}

// Bind one parameter per set, even for courses with thousands of lessons.
function idSet(ids: number[]) {
  if (ids.length === 1) return sql`(${ids[0]})`;
  // JSON.stringify can shorten a large Number to a different SQLite integer.
  // Preserve the exact integer that a direct Number binding would compare.
  const json = ids.every(Number.isSafeInteger)
    ? JSON.stringify(ids)
    : `[${ids
        .map((id) => (Number.isInteger(id) ? BigInt(id) : JSON.stringify(id)))
        .join(",")}]`;
  return sql`(select value from json_each(${json}))`;
}

type RosterEnrollment = Pick<
  typeof enrollments.$inferSelect,
  "userId" | "enrolledAt" | "completedAt"
> & { name: string | null; email: string | null; completed: number };

function getEnrolledStudents(courseId: number, lessonIds: SQL) {
  // Group by enrollment so repeats stay separate and never multiply the
  // count. Repeated completion records still count towards progress.
  return db.all<RosterEnrollment>(sql`
    select e.user_id as userId, u.name, u.email,
           e.enrolled_at as enrolledAt, e.completed_at as completedAt,
           count(p.id) as completed
    from ${enrollments} e
    left join ${users} u on u.id = e.user_id
    left join ${lessonProgress} p on p.user_id = e.user_id
      and p.lesson_id in ${lessonIds}
      and p.status = ${LessonProgressStatus.Completed}
    where e.course_id = ${courseId}
    group by e.id
    order by e.id
  `);
}

function getLessonQuizzes(courseLessons: RosterLesson[], lessonIds: SQL) {
  if (!courseLessons.length) return [];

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
  courseLessons: RosterLesson[] = getRosterLessons(courseId)
) {
  const lessonIds = idSet(courseLessons.map((lesson) => lesson.id));
  const enrolled = getEnrolledStudents(courseId, lessonIds);
  const userIds = enrolled.map((row) => row.userId);
  const lessonQuizzes = getLessonQuizzes(courseLessons, lessonIds);
  const attempts = getBestAttempts(
    userIds,
    lessonQuizzes.map((q) => q.id)
  );
  const best = new Map(attempts.map((a) => [`${a.userId}:${a.quizId}`, a]));

  const students = enrolled.map((row) => ({
    userId: row.userId,
    name: row.name ?? "Unknown",
    email: row.email ?? "",
    enrolledAt: row.enrolledAt,
    completedAt: row.completedAt,
    progress: courseLessons.length
      ? Math.round((row.completed / courseLessons.length) * 100)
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
  }));

  return { students, quizCount: lessonQuizzes.length };
}
