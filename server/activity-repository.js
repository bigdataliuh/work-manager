import { maskUsernameForActor } from "./auth-repository.js";
import { safeClipUnicode } from "./date-utils.js";
import { getDbPool } from "./db.js";

const MAX_SUMMARY_LEN = 480;
const MAX_ACTIVITIES_PER_QUERY = 120;

function clipText(value, maxLen) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (Array.from(s).length <= maxLen) return s;
  return `${safeClipUnicode(s, Math.max(1, maxLen - 1))}…`;
}

export async function ensureActivitySchema() {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_activities (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      workspace_user_id INT UNSIGNED NOT NULL,
      task_id VARCHAR(64) NOT NULL,
      actor_user_id INT UNSIGNED NULL DEFAULT NULL,
      action_type VARCHAR(40) NOT NULL,
      summary VARCHAR(500) NOT NULL,
      detail_json TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_task_activities_target (workspace_user_id, task_id, created_at, id),
      CONSTRAINT fk_task_activities_workspace FOREIGN KEY (workspace_user_id) REFERENCES users(id) ON DELETE CASCADE,
      CONSTRAINT fk_task_activities_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

function shortDay(dayKey) {
  const s = String(dayKey || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
  }
  return s;
}

function formatDeadlineReadable(task) {
  if (!task) return "未设置";
  const mode = task.deadlineMode || "none";
  if (mode === "date" && task.deadlineDate) return String(task.deadlineDate).trim();
  if (mode === "text" && task.deadlineText && String(task.deadlineText).trim()) {
    return clipText(String(task.deadlineText).trim(), 40);
  }
  return "未设置";
}

function normalizeCollaboratorList(raw) {
  const s = String(raw || "").trim().replace(/\s+/g, " ");
  if (!s) return { raw: "", tokens: [] };
  const matches = s.match(/@[^\s@，,、;；:：()（）[\]【】]+/g) || [];
  const seen = new Set();
  const tokens = [];
  for (const m of matches) {
    if (!seen.has(m)) {
      seen.add(m);
      tokens.push(m);
    }
  }
  return { raw: s, tokens };
}

function itemLabel(item) {
  const title = String(item?.title || "").trim();
  const content = String(item?.content || "").trim();
  return clipText(title || content || "计划事项", 36);
}

function isActivePlanItem(item) {
  return Boolean(item) && item.status !== "canceled";
}

function isDonePlanItem(item) {
  return Boolean(item?.done) || item?.status === "done";
}

function activePlanItems(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(isActivePlanItem);
}

/**
 * Computes concise, human-readable activity entries for single-day plan edits
 * (used by `saveTaskDayPlansRelational` and multi-day diffing).
 */
export function buildDayPlanActivityEntries(prevItems = [], nextItems = [], dayKey = "") {
  const prevActive = activePlanItems(prevItems);
  const nextActive = activePlanItems(nextItems);
  const dLabel = shortDay(dayKey);
  const entries = [];

  // Match items by title first to distinguish completion toggles from add/remove
  const usedPrev = new Set();
  const usedNext = new Set();

  // Pass 1: exact label matches (detect done toggle)
  nextActive.forEach((nItem, nIdx) => {
    const nTitle = String(nItem.title || nItem.content || "").trim();
    const pIdx = prevActive.findIndex((pItem, idx) => {
      if (usedPrev.has(idx)) return false;
      return String(pItem.title || pItem.content || "").trim() === nTitle;
    });
    if (pIdx >= 0) {
      usedPrev.add(pIdx);
      usedNext.add(nIdx);
      const pDone = isDonePlanItem(prevActive[pIdx]);
      const nDone = isDonePlanItem(nItem);
      if (pDone !== nDone) {
        entries.push({
          actionType: "plan_changed",
          summary: nDone
            ? `完成了 ${dLabel} 排期「${itemLabel(nItem)}」`
            : `取消完成 ${dLabel} 排期「${itemLabel(nItem)}」`,
          detail: { day: dayKey, op: nDone ? "done" : "undone" }
        });
      }
    }
  });

  const unmatchedPrev = prevActive.filter((_, idx) => !usedPrev.has(idx));
  const unmatchedNext = nextActive.filter((_, idx) => !usedNext.has(idx));

  // Pass 2: if same count of unmatched items on this day, treat paired index changes as edits
  if (unmatchedPrev.length > 0 && unmatchedPrev.length === unmatchedNext.length) {
    for (let i = 0; i < unmatchedNext.length; i += 1) {
      const nItem = unmatchedNext[i];
      entries.push({
        actionType: "plan_changed",
        summary: `修改了 ${dLabel} 排期为「${itemLabel(nItem)}」`,
        detail: { day: dayKey, op: "edit" }
      });
    }
    return entries;
  }

  for (const nItem of unmatchedNext) {
    entries.push({
      actionType: "plan_changed",
      summary: `在 ${dLabel} 新增排期「${itemLabel(nItem)}」`,
      detail: { day: dayKey, op: "add" }
    });
  }
  for (const pItem of unmatchedPrev) {
    entries.push({
      actionType: "plan_changed",
      summary: `移除了 ${dLabel} 排期「${itemLabel(pItem)}」`,
      detail: { day: dayKey, op: "remove" }
    });
  }

  return entries;
}

/**
 * Computes concise, anti-spam activity entries across all days of a task's `dailyActions`.
 * Collapses cross-day reschedules/deferrals into one entry and summarizes bulk operations (>3 items).
 */
export function buildDailyPlanActivityEntries(prevDaily = {}, nextDaily = {}) {
  const prevObj = prevDaily && typeof prevDaily === "object" ? prevDaily : {};
  const nextObj = nextDaily && typeof nextDaily === "object" ? nextDaily : {};
  const allDays = [...new Set([...Object.keys(prevObj), ...Object.keys(nextObj)])].sort();
  if (!allDays.length) return [];

  // Track raw per-day adds & removes to detect cross-day moves / deferrals
  const directEntries = [];
  const addedPool = [];
  const removedPool = [];

  for (const day of allDays) {
    const prevActive = activePlanItems(prevObj[day]);
    const nextActive = activePlanItems(nextObj[day]);

    const usedPrev = new Set();
    const usedNext = new Set();

    nextActive.forEach((nItem, nIdx) => {
      const nTitle = String(nItem.title || nItem.content || "").trim();
      const pIdx = prevActive.findIndex((pItem, idx) => {
        if (usedPrev.has(idx)) return false;
        return String(pItem.title || pItem.content || "").trim() === nTitle;
      });
      if (pIdx >= 0) {
        usedPrev.add(pIdx);
        usedNext.add(nIdx);
        const pDone = isDonePlanItem(prevActive[pIdx]);
        const nDone = isDonePlanItem(nItem);
        if (pDone !== nDone) {
          directEntries.push({
            actionType: "plan_changed",
            summary: nDone
              ? `完成了 ${shortDay(day)} 排期「${itemLabel(nItem)}」`
              : `取消完成 ${shortDay(day)} 排期「${itemLabel(nItem)}」`,
            detail: { day, op: nDone ? "done" : "undone" }
          });
        }
      }
    });

    const uPrev = prevActive.filter((_, idx) => !usedPrev.has(idx));
    const uNext = nextActive.filter((_, idx) => !usedNext.has(idx));

    if (uPrev.length > 0 && uPrev.length === uNext.length) {
      for (const nItem of uNext) {
        directEntries.push({
          actionType: "plan_changed",
          summary: `修改了 ${shortDay(day)} 排期为「${itemLabel(nItem)}」`,
          detail: { day, op: "edit" }
        });
      }
    } else {
      for (const nItem of uNext) addedPool.push({ day, item: nItem, title: String(nItem.title || nItem.content || "").trim() });
      for (const pItem of uPrev) removedPool.push({ day, item: pItem, title: String(pItem.title || pItem.content || "").trim() });
    }
  }

  // Pair cross-day reschedules/deferrals (same title moved from dayA -> dayB, or deferredFrom match)
  const matchedRemoved = new Set();
  const matchedAdded = new Set();
  const moveEntries = [];

  addedPool.forEach((added, aIdx) => {
    const rIdx = removedPool.findIndex((rem, idx) => {
      if (matchedRemoved.has(idx) || rem.day === added.day) return false;
      if (added.item?.deferredFrom && added.item.deferredFrom === rem.day && rem.title === added.title) return true;
      return rem.title === added.title;
    });
    if (rIdx >= 0) {
      matchedAdded.add(aIdx);
      matchedRemoved.add(rIdx);
      const fromDay = removedPool[rIdx].day;
      const toDay = added.day;
      moveEntries.push({
        actionType: "plan_changed",
        summary: `将「${itemLabel(added.item)}」排期从 ${shortDay(fromDay)} 调整至 ${shortDay(toDay)}`,
        detail: { fromDay, toDay, op: "move" }
      });
    }
  });

  const remAdded = addedPool.filter((_, idx) => !matchedAdded.has(idx));
  const remRemoved = removedPool.filter((_, idx) => !matchedRemoved.has(idx));

  const out = [...directEntries, ...moveEntries];

  // Collapse bulk additions (e.g. recurring task materialization or AI breakdown) to prevent timeline spam
  if (remAdded.length > 3) {
    const days = [...new Set(remAdded.map((x) => x.day))].sort();
    const rangeStr = days.length > 1 ? `${shortDay(days[0])} ~ ${shortDay(days[days.length - 1])}` : shortDay(days[0]);
    out.push({
      actionType: "plan_changed",
      summary: `新增了 ${remAdded.length} 条排期（${rangeStr}）`,
      detail: { op: "bulk_add", count: remAdded.length, days }
    });
  } else {
    for (const entry of remAdded) {
      out.push({
        actionType: "plan_changed",
        summary: `在 ${shortDay(entry.day)} 新增排期「${itemLabel(entry.item)}」`,
        detail: { day: entry.day, op: "add" }
      });
    }
  }

  if (remRemoved.length > 3) {
    const days = [...new Set(remRemoved.map((x) => x.day))].sort();
    const rangeStr = days.length > 1 ? `${shortDay(days[0])} ~ ${shortDay(days[days.length - 1])}` : shortDay(days[0]);
    out.push({
      actionType: "plan_changed",
      summary: `移除了 ${remRemoved.length} 条排期（${rangeStr}）`,
      detail: { op: "bulk_remove", count: remRemoved.length, days }
    });
  } else {
    for (const entry of remRemoved) {
      out.push({
        actionType: "plan_changed",
        summary: `移除了 ${shortDay(entry.day)} 排期「${itemLabel(entry.item)}」`,
        detail: { day: entry.day, op: "remove" }
      });
    }
  }

  return out;
}

/**
 * Pure diff engine: produces high-signal, zero-noise collaborative activity entries
 * for task creation/assignment, status/archive transitions, priority, deadline, blocker,
 * collaborators/responsible, and daily schedule mutations.
 */
export function buildTaskActivityEntries(prevTask, prevArchived, nextTask, nextArchived, { context = {} } = {}) {
  if (!nextTask) return [];
  const entries = [];

  // 1. Creation / Direct Assignment
  if (!prevTask) {
    const assignedToName = String(context?.assignedToName || "").trim();
    if (assignedToName) {
      entries.push({
        actionType: "assigned",
        summary: `创建并指派给「${clipText(assignedToName, 40)}」`,
        detail: { assignedToName }
      });
    } else if (context?.createdViaProject) {
      entries.push({
        actionType: "created",
        summary: "在项目中创建了任务",
        detail: { projectId: nextTask.projectId || null }
      });
    } else {
      entries.push({
        actionType: "created",
        summary: "创建了任务",
        detail: null
      });
    }
    return entries;
  }

  // 2. Archive / Restore / Status transitions
  const becameDone = prevTask.status !== "已完成" && nextTask.status === "已完成";
  if (!prevArchived && nextArchived) {
    entries.push({
      actionType: "archived",
      summary: "将任务完结归档",
      detail: { fromStatus: prevTask.status || "" }
    });
  } else if (prevArchived && !nextArchived) {
    entries.push({
      actionType: "restored",
      summary: `从归档恢复了任务（${nextTask.status || "进行中"}）`,
      detail: { toStatus: nextTask.status || "进行中" }
    });
  } else if ((prevTask.status || "") !== (nextTask.status || "")) {
    entries.push({
      actionType: "status_changed",
      summary: `将状态从「${prevTask.status || "未设置"}」改为「${nextTask.status || "未设置"}」`,
      detail: { from: prevTask.status || "", to: nextTask.status || "" }
    });
  }

  // 3. Priority changes
  if ((prevTask.priority || "") !== (nextTask.priority || "")) {
    entries.push({
      actionType: "priority_changed",
      summary: `将优先级从「${prevTask.priority || "中"}」改为「${nextTask.priority || "中"}」`,
      detail: { from: prevTask.priority || "", to: nextTask.priority || "" }
    });
  }

  // 4. Deadline changes
  const prevDeadline = formatDeadlineReadable(prevTask);
  const nextDeadline = formatDeadlineReadable(nextTask);
  if (prevDeadline !== nextDeadline) {
    let summary;
    if (prevDeadline === "未设置") {
      summary = `设置截止时间为 ${nextDeadline}`;
    } else if (nextDeadline === "未设置") {
      summary = `清除了截止时间（原为 ${prevDeadline}）`;
    } else {
      summary = `将截止时间从 ${prevDeadline} 改为 ${nextDeadline}`;
    }
    entries.push({
      actionType: "deadline_changed",
      summary,
      detail: { from: prevDeadline, to: nextDeadline }
    });
  }

  // 5. Blocker mark / clear / reason update
  const prevBlocked = Boolean(prevTask.blocked);
  const nextBlocked = Boolean(nextTask.blocked);
  const prevReason = String(prevTask.blockerReason || "").trim();
  const nextReason = String(nextTask.blockerReason || "").trim();
  if (!prevBlocked && nextBlocked) {
    entries.push({
      actionType: "blocker_changed",
      summary: nextReason ? `标记为阻塞：${clipText(nextReason, 80)}` : "标记为阻塞",
      detail: { blocked: true, reason: nextReason }
    });
  } else if (prevBlocked && !nextBlocked) {
    // Skip redundant blocker-cleared entry when task simultaneously transitioned to 已完成 or archived
    if (!becameDone && !nextArchived) {
      entries.push({
        actionType: "blocker_changed",
        summary: "解除了阻塞状态",
        detail: { blocked: false }
      });
    }
  } else if (prevBlocked && nextBlocked && prevReason !== nextReason) {
    entries.push({
      actionType: "blocker_changed",
      summary: nextReason ? `更新了阻塞说明：${clipText(nextReason, 80)}` : "清空了阻塞说明",
      detail: { blocked: true, reason: nextReason }
    });
  }

  // 6. Collaborators & Responsible changes
  const prevResp = String(prevTask.responsible || "").trim();
  const nextResp = String(nextTask.responsible || "").trim();
  if (prevResp !== nextResp) {
    entries.push({
      actionType: "assignee_changed",
      summary: nextResp ? `将负责人改为「${clipText(nextResp, 40)}」` : "清空了负责人",
      detail: { from: prevResp, to: nextResp }
    });
  }

  const prevPart = normalizeCollaboratorList(prevTask.participants);
  const nextPart = normalizeCollaboratorList(nextTask.participants);
  if (prevPart.raw !== nextPart.raw) {
    if (context?.joinedCollab) {
      entries.push({
        actionType: "collaborators_changed",
        summary: "加入了该任务协作",
        detail: { joined: true }
      });
    } else if (prevPart.tokens.length || nextPart.tokens.length) {
      const prevSet = new Set(prevPart.tokens);
      const nextSet = new Set(nextPart.tokens);
      const added = nextPart.tokens.filter((t) => !prevSet.has(t));
      const removed = prevPart.tokens.filter((t) => !nextSet.has(t));
      if (added.length && !removed.length) {
        entries.push({
          actionType: "collaborators_changed",
          summary: `添加了协作者 ${clipText(added.join(" "), 80)}`,
          detail: { added }
        });
      } else if (removed.length && !added.length) {
        entries.push({
          actionType: "collaborators_changed",
          summary: `移除了协作者 ${clipText(removed.join(" "), 80)}`,
          detail: { removed }
        });
      } else {
        entries.push({
          actionType: "collaborators_changed",
          summary: nextPart.raw ? `更新了协作者为 ${clipText(nextPart.raw, 80)}` : "清空了协作者",
          detail: { added, removed }
        });
      }
    } else {
      entries.push({
        actionType: "collaborators_changed",
        summary: nextPart.raw ? `更新了协作者为「${clipText(nextPart.raw, 80)}」` : "清空了协作者",
        detail: null
      });
    }
  }

  // 7. Daily schedule changes (only when not skipping plans, e.g. patchTaskRelational doesn't touch dailyActions)
  if (!context?.skipDailyPlans) {
    const planEntries = buildDailyPlanActivityEntries(prevTask.dailyActions, nextTask.dailyActions);
    entries.push(...planEntries);
  }

  return entries.map((e) => ({
    actionType: String(e.actionType || "updated").slice(0, 40),
    summary: clipText(String(e.summary || "").trim(), MAX_SUMMARY_LEN),
    detail: e.detail ?? null
  })).filter((e) => e.summary);
}

export async function insertTaskActivitiesInTx(conn, workspaceUserId, taskId, actorUserId, entries = []) {
  if (!Array.isArray(entries) || !entries.length) return 0;
  const wsId = Number(workspaceUserId);
  const tid = String(taskId || "").trim();
  if (!Number.isInteger(wsId) || wsId <= 0 || !tid) return 0;

  const tuples = entries
    .filter((e) => e && e.summary)
    .map((e) => [
      wsId,
      tid,
      actorUserId ? Number(actorUserId) : null,
      String(e.actionType || "updated").slice(0, 40),
      clipText(String(e.summary).trim(), MAX_SUMMARY_LEN),
      e.detail ? JSON.stringify(e.detail) : null
    ]);

  if (!tuples.length) return 0;
  for (let offset = 0; offset < tuples.length; offset += 200) {
    await conn.query(
      `INSERT INTO task_activities (
        workspace_user_id, task_id, actor_user_id, action_type, summary, detail_json
      ) VALUES ?`,
      [tuples.slice(offset, offset + 200)]
    );
  }
  return tuples.length;
}

export async function insertBatchTaskActivitiesInTx(conn, rows = []) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const tuples = [];
  for (const r of rows) {
    const wsId = Number(r?.workspaceUserId);
    const tid = String(r?.taskId || "").trim();
    const summary = clipText(String(r?.summary || "").trim(), MAX_SUMMARY_LEN);
    if (!Number.isInteger(wsId) || wsId <= 0 || !tid || !summary) continue;
    tuples.push([
      wsId,
      tid,
      r.actorUserId ? Number(r.actorUserId) : null,
      String(r.actionType || "updated").slice(0, 40),
      summary,
      r.detail ? JSON.stringify(r.detail) : null
    ]);
  }
  if (!tuples.length) return 0;
  for (let offset = 0; offset < tuples.length; offset += 200) {
    await conn.query(
      `INSERT INTO task_activities (
        workspace_user_id, task_id, actor_user_id, action_type, summary, detail_json
      ) VALUES ?`,
      [tuples.slice(offset, offset + 200)]
    );
  }
  return tuples.length;
}

export async function deleteTaskActivitiesInTx(conn, workspaceUserId, taskIds = []) {
  if (!Array.isArray(taskIds) || !taskIds.length) return;
  for (let offset = 0; offset < taskIds.length; offset += 200) {
    await conn.query(
      "DELETE FROM task_activities WHERE workspace_user_id = ? AND task_id IN (?)",
      [Number(workspaceUserId), taskIds.slice(offset, offset + 200)]
    );
  }
}

function normalizeActivityRow(row, actor = null) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceUserId: Number(row.workspace_user_id),
    taskId: row.task_id,
    actionType: row.action_type || "updated",
    summary: row.summary || "",
    actor: {
      id: row.actor_user_id ? Number(row.actor_user_id) : null,
      username: row.actor_username ? maskUsernameForActor(actor, row.actor_username) : "",
      displayName: row.actor_display_name || (row.actor_user_id ? "成员" : "系统")
    },
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

export async function listTaskActivities(workspaceUserId, taskId, actor = null, { limit = 100 } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_ACTIVITIES_PER_QUERY, Number(limit) || 100));
  const pool = getDbPool();
  // Fetch the latest N entries, then sort chronologically ascending for timeline readability
  const [rows] = await pool.query(
    `SELECT sub.*,
            u.username AS actor_username,
            u.display_name AS actor_display_name
       FROM (
         SELECT id, workspace_user_id, task_id, actor_user_id, action_type, summary, created_at
           FROM task_activities
          WHERE workspace_user_id = ?
            AND task_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
       ) sub
       LEFT JOIN users u ON u.id = sub.actor_user_id
      ORDER BY sub.created_at ASC, sub.id ASC`,
    [Number(workspaceUserId), String(taskId), safeLimit]
  );
  return rows.map((r) => normalizeActivityRow(r, actor));
}
