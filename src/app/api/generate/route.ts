import { NextResponse } from "next/server";
import { generateObject, APICallError } from "ai";
import { google } from "@ai-sdk/google";
import { generateRequestSchema, syllabusSchema, type CourseType } from "@/lib/schemas/syllabus";
import { normalizeSyllabus } from "@/lib/syllabus-normalize";
import { verifyFirebaseIdToken, getAdminDb } from "@/lib/firebase-admin";
import { FREE_MAX_WEEKS, FREE_MONTHLY_GENERATIONS, currentMonthKey, type UsageDoc } from "@/lib/plan";

// A full structured syllabus can take longer to generate than Vercel's
// default serverless function timeout (10s on Hobby) allows.
export const maxDuration = 60;

// Tried in order. These are Google's rolling aliases, not pinned generations
// (e.g. gemini-2.5-flash) — pinned model IDs have been getting cut off from
// new API keys/projects as Google rotates generations, while the aliases are
// designed to keep resolving to a current, available model.
const MODEL_CANDIDATES = ["gemini-flash-latest", "gemini-flash-lite-latest"] as const;

// generateObject has no built-in per-call timeout, so a single slow/hung
// model call can silently eat the entire route's 60s budget and starve the
// fallback candidates. Bound each attempt explicitly instead.
const PER_ATTEMPT_TIMEOUT_MS = 20_000;

// Google's shared "flash" aliases occasionally return a transient
// overloaded/high-demand error (a 5xx/429 the AI SDK marks isRetryable) that
// usually clears within seconds — worth one quick retry before moving on to
// the next model candidate, rather than failing the whole request outright.
const RETRY_BACKOFF_MS = 1_500;

// Keeps total time spent across every model/retry attempt well under
// Vercel's 60s maxDuration, leaving headroom for auth verification, the
// Firestore usage transaction, and response serialization — all of which
// happen outside this budget but still count against the real deadline.
const OVERALL_BUDGET_MS = 50_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Only Google's own "this is temporary, retry" signal is worth spending
// budget on — a schema validation failure or a malformed request will just
// fail the same way again, so retrying it only burns time we could spend on
// the next model candidate instead.
function isRetryableError(error: unknown): boolean {
  return APICallError.isInstance(error) && error.isRetryable;
}

class LimitError extends Error {
  constructor(
    public code: "WEEKS_LIMIT" | "GENERATIONS_LIMIT",
    message: string,
  ) {
    super(message);
  }
}

async function verifyUser(request: Request): Promise<string> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) {
    throw new Response(JSON.stringify({ error: "Sign in to generate a syllabus." }), { status: 401 });
  }

  try {
    return await verifyFirebaseIdToken(token);
  } catch (error) {
    // The client only ever sees the generic message below — logging the
    // real cause here is the only way to tell a genuinely expired token
    // apart from a server-side misconfiguration (missing/invalid
    // FIREBASE_SERVICE_ACCOUNT_KEY, project ID mismatch, JWKS fetch
    // failure), which would otherwise look identical to the user.
    console.error("Firebase ID token verification failed:", error);
    throw new Response(JSON.stringify({ error: "Your session expired. Please sign in again." }), {
      status: 401,
    });
  }
}

// Reserves one generation slot for this user (atomically, so concurrent
// requests can't both slip past the free-tier cap), creating their usage
// doc on first use and rolling over the counter on a new month. Throws
// LimitError without writing anything if a free-tier cap is exceeded.
async function reserveGeneration(uid: string, weeks: number): Promise<void> {
  const db = getAdminDb();
  const ref = db.collection("users").doc(uid);
  const monthKey = currentMonthKey();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? (snap.data() as UsageDoc) : null;

    const plan = existing?.plan ?? "free";
    const sameMonth = existing?.monthKey === monthKey;
    const generationsThisMonth = sameMonth ? existing!.generationsThisMonth : 0;

    if (plan === "free" && weeks > FREE_MAX_WEEKS) {
      throw new LimitError(
        "WEEKS_LIMIT",
        `Free plan syllabi are capped at ${FREE_MAX_WEEKS} weeks. Upgrade for longer courses.`,
      );
    }

    if (plan === "free" && generationsThisMonth >= FREE_MONTHLY_GENERATIONS) {
      throw new LimitError(
        "GENERATIONS_LIMIT",
        `You've used all ${FREE_MONTHLY_GENERATIONS} free generations this month. Upgrade for unlimited.`,
      );
    }

    const next: UsageDoc = {
      plan,
      generationsThisMonth: generationsThisMonth + 1,
      monthKey,
      createdAt: existing?.createdAt ?? Date.now(),
    };
    tx.set(ref, next);
  });
}

// Best-effort refund when generation fails after a slot was reserved —
// failed attempts (model errors, timeouts) shouldn't cost the user a turn.
async function refundGeneration(uid: string): Promise<void> {
  try {
    const db = getAdminDb();
    const ref = db.collection("users").doc(uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const data = snap.data() as UsageDoc;
      if (data.generationsThisMonth > 0) {
        tx.update(ref, { generationsThisMonth: data.generationsThisMonth - 1 });
      }
    });
  } catch (error) {
    console.error("Failed to refund generation slot", error);
  }
}

// Course-type-specific instructions, appended to the shared core prompt
// below. Each one explicitly names which of the three optional schema
// sections (materialsAndSafety / projectMilestones / participationRubric)
// to include and tells the model to omit the other two — schema fields are
// all `.optional()`, so without this the model has no signal for which
// ones apply to a given course type.
const COURSE_TYPE_INSTRUCTIONS: Record<CourseType, string> = {
  lecture: `This is a lecture-based course. Do not include "materialsAndSafety", "projectMilestones", or "participationRubric" — omit those fields entirely and use only the core sections.`,
  online: `This is an online/asynchronous course. Do not include "materialsAndSafety", "projectMilestones", or "participationRubric" — omit those fields entirely and use only the core sections. Where relevant, reflect the asynchronous format in lesson summaries (e.g. recorded lectures, discussion boards, self-paced work) rather than assuming a live classroom.`,
  seminar: `This is a discussion-driven seminar course. In addition to the core sections, include a "participationRubric" array (3-5 items) describing how in-class participation is evaluated — each item needs a "criterion" (e.g. "Attendance", "Discussion quality", "Peer feedback") and a "description". Do not include "materialsAndSafety" or "projectMilestones".`,
  lab: `This is a lab/science course centered on hands-on experimental work. In addition to the core sections, include a "materialsAndSafety" object with a "materials" array (required equipment, supplies, or reagents) and a "safetyNotes" array (safety precautions and protocols relevant to the work). Do not include "projectMilestones" or "participationRubric".`,
  studio: `This is a studio/practicum course built around a cumulative project. In addition to the core sections, include a "projectMilestones" array (one entry per major checkpoint across the course) — each item needs a "week" (the week number it's due), a "title", and a "description". Do not include "materialsAndSafety" or "participationRubric".`,
};

// One prompt for every plan — free and paid users get identical content
// depth and quality. Plan only ever gates the exported PDF's watermark and
// visual template, never what gets generated. Every section is requested as
// a clearly labeled schema field (courseOverview, references, assessment,
// etc.) rather than left to open-ended prose, so the model includes them
// reliably on every call.
function buildPrompt(topic: string, weeks: number, skillLevel: string, courseType: CourseType): string {
  return `Create a ${weeks}-week course syllabus on "${topic}" for a ${skillLevel} audience.

Start with a course-level "courseOverview" (2-4 sentences framing what the
course covers and why it matters) and a "learningOutcomes" array (4-6 items)
summarizing what a learner can do after completing the course.

Break the course into weekly modules, one module per week, with 2-3 lessons
each. Every module's "title" must start with "Week N: " followed by a short
descriptive subtitle (e.g. "Week 1: Introduction to Neural Networks") —
always use the word "Week", never "Module", and always include the week
number, so section labels stay consistent throughout the syllabus. Each
module should have that title, a list of lessons, and a
"references" array of 1-3 real, specific academic readings or sources
relevant to that week's material — textbooks, key papers, or established
guidelines/criteria appropriate to the subject (author, title, and
edition/chapter where applicable) — ground these in recognized, well-known
sources for the subject rather than inventing obscure or fictional ones.

Each lesson needs a unique "key" (a short slug, stable across the response,
e.g. "week1-intro") — every lesson in the syllabus must have a different
key, and no lesson should be listed more than once anywhere in the
response — a title, a full lesson summary (3-5 sentences) written with
varied sentence structure and openings — do not start every summary with
the same template phrase like "This lesson explores..." or "Students will
learn...", objectives scaled to the topic's complexity (as many as are
genuinely useful, not capped at a fixed number), and an array of
prerequisiteLessonKeys referencing the "key" of any earlier lesson in this
same syllabus that a student should complete first (empty array if none).
A lesson must never list its own key as a prerequisite.

Include an "assessment" array describing the course-level evaluation
breakdown, each with a "name", a "weight" (e.g. "20%") that sums to 100%
across all components, and a short "description". Adapt the format to the
subject — exams/participation/final project for academic topics,
OSCEs/case presentations/practical evaluations for clinical or applied
topics, etc.

${COURSE_TYPE_INSTRUCTIONS[courseType]}`;
}

export async function POST(request: Request) {
  const requestStartedAt = Date.now();
  const body = await request.json().catch(() => null);
  const parsed = generateRequestSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const { topic, weeks, skillLevel, courseType } = parsed.data;

  let uid: string;
  try {
    uid = await verifyUser(request);
  } catch (response) {
    return response as Response;
  }

  try {
    await reserveGeneration(uid, weeks);
  } catch (error) {
    if (error instanceof LimitError) {
      return Response.json({ error: error.message, code: error.code }, { status: 403 });
    }
    console.error("Failed to check/reserve usage", error);
    return Response.json({ error: "Couldn't verify your plan. Please try again." }, { status: 500 });
  }

  const prompt = buildPrompt(topic, weeks, skillLevel, courseType);

  const attempts: string[] = [];
  let allFailuresRetryable = true;

  modelLoop: for (const modelId of MODEL_CANDIDATES) {
    // Attempt 1 is the first try on this model; attempt 2 is the one quick
    // retry, taken only if attempt 1 failed with a retryable (high-demand)
    // error and there's still budget left.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const remainingMs = OVERALL_BUDGET_MS - (Date.now() - requestStartedAt);
      if (remainingMs < 5_000) break modelLoop;

      if (attempt === 2) await sleep(RETRY_BACKOFF_MS);

      const controller = new AbortController();
      const timeoutMs = Math.min(PER_ATTEMPT_TIMEOUT_MS, remainingMs);
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const label = `${modelId}${attempt === 2 ? " (retry)" : ""}`;

      try {
        const { object } = await generateObject({
          model: google(modelId),
          schema: syllabusSchema,
          prompt,
          maxRetries: 0,
          abortSignal: controller.signal,
        });

        return NextResponse.json(normalizeSyllabus(object));
      } catch (error) {
        const timedOut = controller.signal.aborted;
        const retryable = isRetryableError(error);
        if (!retryable) allFailuresRetryable = false;

        console.error(`Syllabus generation failed with ${label}${timedOut ? " (timed out)" : ""}`, error);
        attempts.push(`${label}${timedOut ? " (timed out)" : ""}: ${String(error)}`);

        // A timeout or a non-retryable error (bad request, schema mismatch,
        // auth) will just fail the same way again — move straight to the
        // next model instead of spending the retry on this one.
        if (timedOut || !retryable) break;
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }

  await refundGeneration(uid);

  // Logged in full server-side above (per attempt); the client only ever
  // sees a clean, actionable message — never raw SDK error text.
  if (attempts.length > 0) {
    console.error("All syllabus generation attempts failed:", attempts.join(" | "));
  }
  const message =
    attempts.length > 0 && allFailuresRetryable
      ? "Our AI provider is experiencing high demand right now. Please try again in a few minutes."
      : "Couldn't generate a syllabus. Please try again.";

  return Response.json({ error: message }, { status: 500 });
}
