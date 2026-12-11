"use server";
import { revalidatePath } from "next/cache";
import { bool, runAndRedirect, str, strOrUndef } from "@/lib/actionHelpers";
import { limitByKey } from "@/lib/rateLimit";
import { requireUser } from "@/lib/session";
import { transportAdapter } from "@/lib/transport";
import {
  acceptSuggestion, addTask, applyTemplate, correctSession, dismissSuggestion, moveTask, performAction, removeTask, reportArrival, saveNightBefore, setLearning, updateTask,
} from "@/modules/routine/service";

const SETUP = "/app/routine";
const GO = "/app/routine/go";
const REPORT = "/app/routine/report";

function taskInput(fd: FormData) {
  return {
    name: str(fd, "name"), minutes: Number(str(fd, "minutes")),
    optional: bool(fd, "optional"), essential: bool(fd, "essential"), reminder: bool(fd, "reminder"), notes: str(fd, "notes") || null,
  };
}

// ---------- routine setup ----------
export async function routineAction(fd: FormData): Promise<void> {
  await runAndRedirect(SETUP, async () => {
    const user = await requireUser();
    await limitByKey("routine-edit", user.userId, 200, 60 * 60_000);
    const id = str(fd, "id");
    switch (str(fd, "intent")) {
      case "add": await addTask(user.userId, taskInput(fd)); return "Activity added.";
      case "update": await updateTask(user.userId, id, taskInput(fd)); return "Activity updated.";
      case "remove": await removeTask(user.userId, id); return "Activity removed.";
      case "up": await moveTask(user.userId, id, "up"); return;
      case "down": await moveTask(user.userId, id, "down"); return;
      case "template": { const n = await applyTemplate(user.userId, str(fd, "template")); return `Template applied: ${n} activities.`; }
      case "accept": { const m = await acceptSuggestion(user.userId, id); return `Updated to ${m} minutes.`; }
      case "dismiss": await dismissSuggestion(user.userId, id); return "Suggestion dismissed. Your routine was not changed.";
      case "learning": await setLearning(user.userId, bool(fd, "enabled")); return bool(fd, "enabled") ? "Learning is on. LeaveBy will only ever suggest changes." : "Learning is off.";
      case "night": {
        await saveNightBefore(user.userId, { enabled: bool(fd, "enabled"), time: str(fd, "time") || "20:30", items: fd.getAll("items").map(String) });
        return "Night-before reminders saved.";
      }
      default: throw new Error("Unknown action");
    }
  });
}

// ---------- the live coach ----------
export async function coachAction(fd: FormData): Promise<void> {
  await runAndRedirect(GO, async () => {
    const user = await requireUser();
    await limitByKey("coach", user.userId, 600, 60 * 60_000);
    const intent = str(fd, "intent");
    const allowed = ["start", "pause", "resume", "complete", "skip", "extend", "skip_selected", "leave"] as const;
    if (!(allowed as readonly string[]).includes(intent)) throw new Error("Unknown action");
    await performAction(user.userId, transportAdapter, intent as (typeof allowed)[number], {
      expectTaskId: strOrUndef(fd, "taskId"),
      extraMinutes: Number(str(fd, "minutes")) || undefined,
      confirmEssential: bool(fd, "confirmEssential"),
      confirmLeaveWithRemaining: bool(fd, "confirmLeave"),
      taskIds: fd.getAll("taskIds").map(String),
    });
    revalidatePath(GO);
    return intent === "start" ? "Your routine has started. One step at a time." : intent === "skip_selected" ? "Done. Only the activities you chose were skipped." : undefined;
  });
}

// ---------- reports ----------
export async function reportAction(fd: FormData): Promise<void> {
  await runAndRedirect(REPORT, async () => {
    const user = await requireUser();
    const sid = str(fd, "sessionId");
    const tri = (v: string) => (v === "yes" ? true : v === "no" ? false : undefined);
    if (str(fd, "intent") === "arrival") {
      await reportArrival(user.userId, sid, { onTime: str(fd, "onTime") === "yes" });
      return "Thanks. This is recorded as reported by you.";
    }
    await correctSession(user.userId, sid, { leftOnTime: tri(str(fd, "leftOnTime")), reportedOnTime: tri(str(fd, "reportedOnTime")), notes: str(fd, "notes") });
    return "Record corrected.";
  });
}
