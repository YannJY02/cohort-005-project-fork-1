import { Outlet } from "react-router";
import type { Route } from "./+types/layout.app";
import { Sidebar } from "~/components/sidebar";
import { DevUI } from "~/components/dev-ui";
import { Toaster } from "sonner";
import { getCurrentUserId, getDevCountry } from "~/lib/session";
import { getCountryTierInfo, COUNTRIES } from "~/lib/ppp";
import { and, desc, eq, inArray, max, sql } from "drizzle-orm";
import { db } from "~/db";
import {
  users,
  courses,
  modules,
  lessons,
  lessonProgress,
  teams,
  teamMembers,
  TeamMemberRole,
  LessonProgressStatus,
} from "~/db/schema";

function getAllUsers() {
  return db.select().from(users).all();
}

function getUserById(id: number) {
  return db.select().from(users).where(eq(users.id, id)).get();
}

function getTeamForAdmin(userId: number) {
  const membership = db
    .select()
    .from(teamMembers)
    .where(
      and(
        eq(teamMembers.userId, userId),
        eq(teamMembers.role, TeamMemberRole.Admin)
      )
    )
    .get();

  if (!membership) return undefined;

  return db.select().from(teams).where(eq(teams.id, membership.teamId)).get();
}

function isTeamAdmin(userId: number) {
  return !!getTeamForAdmin(userId);
}

function getRecentlyProgressedCourses(userId: number) {
  const latestActivity = db
    .select({
      courseId: modules.courseId,
      progressId: max(lessonProgress.id).as("progress_id"),
    })
    .from(lessonProgress)
    .innerJoin(lessons, eq(lessonProgress.lessonId, lessons.id))
    .innerJoin(modules, eq(lessons.moduleId, modules.id))
    .where(eq(lessonProgress.userId, userId))
    .groupBy(modules.courseId)
    .as("latest_activity");

  // Join before limiting so missing courses don't take up a sidebar slot.
  const recent = db
    .select({
      courseId: courses.id,
      title: courses.title,
      slug: courses.slug,
      coverImageUrl: courses.coverImageUrl,
    })
    .from(latestActivity)
    .innerJoin(courses, eq(latestActivity.courseId, courses.id))
    .orderBy(desc(latestActivity.progressId))
    .limit(3)
    .all();

  if (recent.length === 0) return [];

  const courseIds = recent.map((course) => course.courseId);
  const inRecentCourses = inArray(modules.courseId, courseIds);
  const minSafe = Number.MIN_SAFE_INTEGER;
  const maxSafe = Number.MAX_SAFE_INTEGER;

  // The original lookups bound module and lesson IDs as JS numbers. Only
  // round lookup keys, and keep the primary-key join for safe module IDs.
  // Distinct record IDs prevent rounded keys from multiplying completions
  // while preserving separate completions of the same lesson.
  const counts = db.all<{
    courseId: number;
    completedLessons: number;
    totalLessons: number;
  }>(sql`
    WITH recent_lessons(course_id, lesson_id) AS (
      SELECT ${modules.courseId}, ${lessons.id}
      FROM ${modules}
      JOIN ${lessons} ON ${lessons.moduleId} = ${modules.id}
      WHERE ${inRecentCourses}
        AND ${modules.id} BETWEEN ${minSafe} AND ${maxSafe}

      UNION ALL

      SELECT ${modules.courseId}, ${lessons.id}
      FROM ${modules}
      JOIN ${lessons} ON ${lessons.moduleId} = CAST(${modules.id} AS REAL)
      WHERE ${inRecentCourses}
        AND (${modules.id} < ${minSafe} OR ${modules.id} > ${maxSafe})
    )
    SELECT r.course_id AS courseId,
           COUNT(DISTINCT ${lessonProgress.id}) AS completedLessons,
           COUNT(DISTINCT r.lesson_id) AS totalLessons
    FROM recent_lessons r
    LEFT JOIN ${lessonProgress}
      ON ${lessonProgress.lessonId} = CAST(r.lesson_id AS REAL)
      AND ${lessonProgress.userId} = ${userId}
      AND ${lessonProgress.status} = ${LessonProgressStatus.Completed}
    GROUP BY r.course_id
  `);

  return recent.map((course) => {
    const stats = counts.find((row) => row.courseId === course.courseId);
    const completedLessons = stats?.completedLessons ?? 0;
    const totalLessons = stats?.totalLessons ?? 0;
    return {
      ...course,
      completedLessons,
      totalLessons,
      progress: totalLessons
        ? Math.round((completedLessons / totalLessons) * 100)
        : 0,
    };
  });
}

export async function loader({ request }: Route.LoaderArgs) {
  const users = getAllUsers();
  const currentUserId = await getCurrentUserId(request);
  const currentUser = currentUserId ? getUserById(currentUserId) : null;
  const devCountry = await getDevCountry(request);
  const countryTierInfo = getCountryTierInfo(devCountry);

  const recentCourses = currentUserId
    ? getRecentlyProgressedCourses(currentUserId)
    : [];

  return {
    users: users.map((u) => ({ id: u.id, name: u.name, role: u.role })),
    currentUser: currentUser
      ? {
          id: currentUser.id,
          name: currentUser.name,
          role: currentUser.role,
          avatarUrl: currentUser.avatarUrl ?? null,
        }
      : null,
    recentCourses,
    devCountry,
    countryTierInfo,
    countries: COUNTRIES,
    isTeamAdmin: currentUserId ? isTeamAdmin(currentUserId) : false,
  };
}

export default function AppLayout({ loaderData }: Route.ComponentProps) {
  const {
    users,
    currentUser,
    recentCourses,
    devCountry,
    countryTierInfo,
    countries,
    isTeamAdmin: userIsTeamAdmin,
  } = loaderData;

  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar
        currentUser={currentUser}
        recentCourses={recentCourses}
        isTeamAdmin={userIsTeamAdmin}
      />
      <main className="flex-1 overflow-y-auto">
        <Outlet />
      </main>
      <DevUI
        users={users}
        currentUser={currentUser}
        devCountry={devCountry}
        countryTierInfo={countryTierInfo}
        countries={countries}
      />
      <Toaster position="bottom-right" richColors closeButton />
    </div>
  );
}
