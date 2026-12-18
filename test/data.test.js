import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  createEmptyPlanItem,
  dateKey,
  defaultData,
  formatDeadline,
  getCellItems,
  getMonday,
  normalizeData,
  normalizePlanItem,
  normalizePlanItems,
  normalizeTask,
  sameContent,
  sortTasks,
  updateTimestamp
} from "../src/data.js";

describe("data normalization and helpers", () => {
  test("normalizePlanItem handles strings, objects, statuses, and empty entries", () => {
    assert.equal(normalizePlanItem(null), null);
    assert.equal(normalizePlanItem("   "), null);
    assert.deepEqual(normalizePlanItem("  review PR "), { title: "", content: "review PR", done: false, status: "pending" });
    assert.deepEqual(normalizePlanItem({ title: "T", content: "", done: true }), {
      title: "T",
      content: "",
      done: true,
      status: "done"
    });
    assert.deepEqual(normalizePlanItem({ title: "Wait", content: "c", status: "waiting", deferredFrom: "2026-12-17" }), {
      title: "Wait",
      content: "c",
      done: false,
      status: "waiting",
      deferredFrom: "2026-12-17"
    });
    assert.deepEqual(createEmptyPlanItem(), { title: "", content: "", done: false, status: "pending" });
  });

  test("normalizePlanItems strips editor keys and blanks", () => {
    const cleaned = normalizePlanItems([
      { _editorKey: "k1", title: "Step 1", content: "Do it", status: "pending", done: false },
      { _editorKey: "k2", title: "  ", content: "  ", status: "pending", done: false }
    ]);
    assert.equal(cleaned.length, 1);
    assert.equal("_editorKey" in cleaned[0], false);
  });

  test("getCellItems uses fast path and filters canceled unless requested", () => {
    const task = normalizeTask({
      id: "t1",
      name: "Work",
      dailyActions: {
        "2026-12-18": [
          { title: "Active", content: "", status: "pending", done: false },
          { title: "Dropped", content: "", status: "canceled", done: false }
        ]
      }
    });
    assert.equal(getCellItems(task, "2026-12-18").length, 1);
    assert.equal(getCellItems(task, "2026-12-18")[0].title, "Active");
    assert.equal(getCellItems(task, "2026-12-18", { includeCanceled: true }).length, 2);
    assert.equal(getCellItems(task, "2026-12-19"), null);
  });

  test("sameContent compares tasks ignoring _lastModified", () => {
    const a = normalizeData({ _lastModified: 100, tasks: [{ id: "1", name: "Alpha" }] });
    const b = normalizeData({ _lastModified: 99999, tasks: [{ id: "1", name: "Alpha" }] });
    const c = normalizeData({ _lastModified: 100, tasks: [{ id: "1", name: "Beta" }] });
    assert.equal(sameContent(a, b), true);
    assert.equal(sameContent(a, c), false);
  });

  test("sortTasks orders by priority, status, deadline, then name", () => {
    const tasks = [
      normalizeTask({ id: "1", name: "Low", priority: "低", status: "进行中" }),
      normalizeTask({ id: "2", name: "High late", priority: "高", status: "进行中", deadlineMode: "date", deadlineDate: "2026-12-25" }),
      normalizeTask({ id: "3", name: "High early", priority: "高", status: "进行中", deadlineMode: "date", deadlineDate: "2026-12-20" }),
      normalizeTask({ id: "4", name: "High done", priority: "高", status: "已完成" })
    ];
    assert.deepEqual(sortTasks(tasks).map((task) => task.id), ["3", "2", "4", "1"]);
  });

  test("date helpers and deadline formatting", () => {
    const sunday = new Date("2026-12-20T12:00:00");
    assert.equal(dateKey(getMonday(sunday)), "2026-12-14");
    assert.equal(formatDeadline({ deadlineMode: "date", deadlineDate: "2026-12-20" }), "12/20");
    assert.equal(formatDeadline({ deadlineMode: "text", deadlineText: "本周五" }), "本周五");
    assert.equal(formatDeadline({ deadlineMode: "none" }), "");
  });

  test("updateTimestamp preserves task references without full re-normalization", () => {
    const base = normalizeData({ ...defaultData(), tasks: [{ id: "t1", name: "One" }] });
    const next = updateTimestamp(base);
    assert.strictEqual(next.tasks[0], base.tasks[0]);
    assert.ok(next._lastModified >= base._lastModified);
  });
});
