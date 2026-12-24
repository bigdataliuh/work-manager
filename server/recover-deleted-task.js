import "dotenv/config";
import { pathToFileURL } from "node:url";

import { getDbPool } from "./db.js";
import { getStateRecord, saveStateRecord } from "./state-repository.js";

function parseArgs(argv = []) {
  const opts = { user: "", task: "", revision: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "--user" && argv[i + 1]) {
      opts.user = String(argv[++i]).trim();
    } else if (a === "--task" && argv[i + 1]) {
      opts.task = String(argv[++i]).trim();
    } else if (a === "--revision" && argv[i + 1]) {
      opts.revision = Number(argv[++i]);
    }
  }
  return opts;
}

function countTaskPlans(task) {
  let days = 0;
  let items = 0;
  for (const [k, list] of Object.entries(task?.dailyActions || {})) {
    if (!k) continue;
    const arr = Array.isArray(list) ? list : [list].filter(Boolean);
    if (arr.length) {
      days += 1;
      items += arr.length;
    }
  }
  return { days, items };
}

function summarizeTask(task, bucket = "tasks") {
  const { days, items } = countTaskPlans(task);
  return {
    id: String(task?.id || ""),
    name: String(task?.name || ""),
    bucket,
    category: String(task?.category || ""),
    priority: String(task?.priority || ""),
    status: String(task?.status || ""),
    projectId: task?.projectId ?? null,
    deadlineDate: String(task?.deadlineDate || ""),
    planDays: days,
    planItems: items,
    checklistCount: Array.isArray(task?.checklist) ? task.checklist.length : 0
  };
}

export async function recoverDeletedTask({ user, task, revision = null, dryRun = false } = {}) {
  if (!user) throw new Error("Missing --user <displayName|username|id>");
  if (!task) throw new Error("Missing --task <taskName>");

  const pool = getDbPool();
  const [userRows] = await pool.query(
    `SELECT id, username, display_name, department_id, is_active
       FROM users
      WHERE display_name = ? OR LOWER(username) = LOWER(?) OR CAST(id AS CHAR) = ?
      LIMIT 5`,
    [user, user, user]
  );
  if (!userRows.length) {
    throw new Error(`User not found: ${user}`);
  }
  if (userRows.length > 1) {
    throw new Error(`Multiple users matched '${user}': ${userRows.map((u) => `${u.display_name}(@${u.username}, id=${u.id})`).join(", ")}`);
  }

  const targetUser = {
    id: Number(userRows[0].id),
    username: userRows[0].username,
    displayName: userRows[0].display_name || userRows[0].username
  };

  const rootUsername = String(process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
  const [adminRows] = await pool.query(
    "SELECT id FROM users WHERE LOWER(username) = ? OR is_super_admin = 1 ORDER BY is_super_admin DESC, id ASC LIMIT 1",
    [rootUsername]
  );
  const actorUserId = adminRows.length ? Number(adminRows[0].id) : targetUser.id;

  const currentRecord = await getStateRecord(targetUser.id);
  const liveTasks = Array.isArray(currentRecord.state?.tasks) ? currentRecord.state.tasks : [];
  const liveArchived = Array.isArray(currentRecord.state?.archivedTasks) ? currentRecord.state.archivedTasks : [];
  const liveIds = new Set([...liveTasks, ...liveArchived].map((t) => String(t?.id || "")));

  const queryLower = task.toLowerCase();
  const matchesQuery = (t) => String(t?.name || "").toLowerCase().includes(queryLower);

  const liveMatches = [
    ...liveTasks.filter(matchesQuery).map((t) => summarizeTask(t, "tasks")),
    ...liveArchived.filter(matchesQuery).map((t) => summarizeTask(t, "archivedTasks"))
  ];

  // Scan user_state_history newest-first
  const [histRows] = await pool.query(
    `SELECT id, revision, data_json, created_at
       FROM user_state_history
      WHERE user_id = ?
      ORDER BY revision DESC, id DESC`,
    [targetUser.id]
  );

  const candidates = [];
  for (const row of histRows) {
    const rev = Number(row.revision);
    if (revision && rev !== revision) continue;
    let parsed = null;
    try {
      parsed = typeof row.data_json === "string" ? JSON.parse(row.data_json) : row.data_json;
    } catch {
      continue;
    }
    const hTasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
    const hArchived = Array.isArray(parsed?.archivedTasks) ? parsed.archivedTasks : [];

    for (const [bucket, list] of [["tasks", hTasks], ["archivedTasks", hArchived]]) {
      for (const item of list) {
        if (!matchesQuery(item)) continue;
        const alreadyLive = liveIds.has(String(item?.id || ""));
        candidates.push({
          revision: rev,
          savedAt: row.created_at ? new Date(row.created_at).toISOString() : null,
          alreadyLive,
          bucket,
          summary: summarizeTask(item, bucket),
          rawTask: item
        });
      }
    }
  }

  // Pick newest missing candidate (prefer exact name match, then latest revision)
  const missingCandidates = candidates.filter((c) => !c.alreadyLive);
  missingCandidates.sort((a, b) => {
    const aExact = a.summary.name === task ? 1 : 0;
    const bExact = b.summary.name === task ? 1 : 0;
    if (bExact !== aExact) return bExact - aExact;
    return b.revision - a.revision;
  });

  const chosen = missingCandidates[0] || null;
  const result = {
    dryRun: Boolean(dryRun),
    targetUser,
    currentRevision: currentRecord.revision,
    liveActiveCount: liveTasks.length,
    liveArchivedCount: liveArchived.length,
    liveMatches,
    historyCount: histRows.length,
    missingCandidateCount: missingCandidates.length,
    chosen: chosen
      ? { revision: chosen.revision, savedAt: chosen.savedAt, ...chosen.summary }
      : null,
    topCandidates: missingCandidates.slice(0, 6).map((c) => ({
      revision: c.revision,
      savedAt: c.savedAt,
      ...c.summary
    })),
    recovered: false
  };

  if (dryRun || !chosen) {
    return result;
  }

  const nextState = {
    ...currentRecord.state,
    categories: Array.isArray(currentRecord.state?.categories) ? [...currentRecord.state.categories] : [],
    tasks: [...liveTasks],
    archivedTasks: [...liveArchived],
    _lastModified: Date.now()
  };

  const recoveredTask = structuredClone(chosen.rawTask);
  if (recoveredTask.category && !nextState.categories.includes(recoveredTask.category)) {
    nextState.categories.push(recoveredTask.category);
  }
  if (chosen.bucket === "archivedTasks") {
    nextState.archivedTasks.unshift(recoveredTask);
  } else {
    nextState.tasks.unshift(recoveredTask);
  }

  const saved = await saveStateRecord(targetUser.id, nextState, currentRecord.revision, {
    actorUserId,
    forceReplace: true,
    returnHydratedState: true
  });

  const hydratedTasks = Array.isArray(saved?.state?.tasks) ? saved.state.tasks : [];
  const hydratedArchived = Array.isArray(saved?.state?.archivedTasks) ? saved.state.archivedTasks : [];
  const verified = [...hydratedTasks, ...hydratedArchived].find((t) => String(t.id) === String(recoveredTask.id));

  result.recovered = Boolean(verified);
  result.newRevision = Number(saved?.revision || 0);
  result.afterActiveCount = hydratedTasks.length;
  result.afterArchivedCount = hydratedArchived.length;
  result.verifiedTask = verified ? summarizeTask(verified, chosen.bucket) : null;
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const out = await recoverDeletedTask(opts);
    console.log(JSON.stringify(out, null, 2));
    await getDbPool().end();
    process.exit(0);
  } catch (err) {
    console.error("[recover-deleted-task] ERROR:", err?.message || err);
    await getDbPool().end().catch(() => {});
    process.exit(1);
  }
}
