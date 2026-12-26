import { eq } from "drizzle-orm";
import { db } from "~/db";
import { categories, courses, lessons, modules, users } from "~/db/schema";

export function getModuleCourse(key: { id: number } | { slug: string }) {
  return db
    .select({
      id: courses.id,
      title: courses.title,
      slug: courses.slug,
      instructorName: users.name,
      instructorAvatarUrl: users.avatarUrl,
      instructorBio: users.bio,
    })
    .from(courses)
    .innerJoin(users, eq(courses.instructorId, users.id))
    .innerJoin(categories, eq(courses.categoryId, categories.id))
    .where("id" in key ? eq(courses.id, key.id) : eq(courses.slug, key.slug))
    .get();
}

export function getModuleWithLessons(id: number) {
  const mod = db.select().from(modules).where(eq(modules.id, id)).get();
  if (!mod) return null;

  const moduleLessons = db
    .select()
    .from(lessons)
    .where(eq(lessons.moduleId, id))
    .orderBy(lessons.position)
    .all();

  return { ...mod, lessons: moduleLessons };
}
