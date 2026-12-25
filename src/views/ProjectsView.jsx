import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createProject,
  createProjectTask,
  deleteProject,
  getProjectBoard,
  patchCollabTask,
  setProjectMembers,
  updateProject
} from "../sync.js";
import { CATEGORIES, PRIORITY_OPTIONS, formatRecurrenceLabel, shiftDayKey } from "../data.js";
import { Checkbox, CustomDatePicker, CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { MentionInput } from "../components/MentionInput.jsx";
import { MentionPicker } from "../components/MentionPicker.jsx";
import { Avatar, DeadlineChip, EmptyState, Modal, PriorityBadge, StatusBadge } from "../components/UI.jsx";
import { appendUserMention, findMentionedUsers, getMentionLabel, groupUsersByDepartment, rankMentionCandidates, removeUserMention } from "../mentions.js";
import { useIsMobile } from "../useIsMobile.js";

const PROJECT_COLORS = ["#2563EB", "#0F766E", "#7C3AED", "#D97706", "#DC2626", "#0284C7", "#059669", "#DB2777"];
const KANBAN_MOVE_OPTIONS = [
  { value: "待启动", label: "移至：待启动" },
  { value: "进行中", label: "移至：进行中" },
  { value: "已完成", label: "移至：已完成" },
  { value: "blocked", label: "标记：阻塞" }
];

export function ProjectsView({
  currentUser,
  workspaceUser = null,
  isImpersonating = false,
  readOnly = false,
  isSuperAdmin,
  canCreateProject,
  projects,
  selectedProjectId = null,
  onSelectProjectId,
  mentionUsers,
  todayKey,
  weekStart,
  weekEnd,
  boardRefreshKey = 0,
  categories = CATEGORIES,
  onRefreshProjects,
  onOwnWorkspaceMutated,
  onOpenCollabTask,
  onGoToProjectReport,
  onAskConfirm,
  onToast
}) {
  const [internalSelectedId, setInternalSelectedId] = useState(() => selectedProjectId || projects[0]?.id || null);
  const selectedId = selectedProjectId || internalSelectedId;
  const setSelectedId = useCallback((id) => {
    setInternalSelectedId(id);
    onSelectProjectId?.(id);
  }, [onSelectProjectId]);

  const [board, setBoard] = useState(null);
  const [loading, setLoading] = useState(false);
  const boardReqIdRef = useRef(0);
  const isMobile = useIsMobile(768);
  const [boardMode, setBoardMode] = useState("kanban"); // "kanban" | "list"
  const [mobileKanbanCol, setMobileKanbanCol] = useState("进行中");
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all"); // all | active | blocked | done
  const [memberFilter, setMemberFilter] = useState("all");
  const [priorityFilter, setPriorityFilter] = useState("all");
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const [onlyBlocked, setOnlyBlocked] = useState(false);
  const [boardSearch, setBoardSearch] = useState("");
  const [showAllMembers, setShowAllMembers] = useState(false);
  const [dragTask, setDragTask] = useState(null);
  const [dragOverCol, setDragOverCol] = useState(null);

  // Blocker reason prompt when moving card to blocked column
  const [blockerPrompt, setBlockerPrompt] = useState({ open: false, task: null, reason: "" });

  // Quick-create project task modal (progressive disclosure matching TaskDrawer)
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskMoreOpen, setNewTaskMoreOpen] = useState(false);
  const [newTaskForm, setNewTaskForm] = useState({
    name: "",
    category: categories[0] || "项目推进",
    priority: "中",
    status: "进行中",
    planTiming: "today", // "today" | "tomorrow" | "none"
    assigneeUserId: "",
    deadlineDate: "",
    participants: "",
    description: ""
  });

  // Create / Edit Project modal
  const [projectModal, setProjectModal] = useState({ open: false, mode: "create", project: null });
  const [form, setForm] = useState({ name: "", code: "", description: "", color: PROJECT_COLORS[0], status: "active" });
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [memberDraft, setMemberDraft] = useState(new Map()); // userId -> "lead" | "member"
  const [memberSearch, setMemberSearch] = useState("");
  const [memberDeptFilter, setMemberDeptFilter] = useState("all");
  const [saving, setSaving] = useState(false);

  const effectiveProjectId = useMemo(() => {
    if (selectedId && projects.some((p) => p.id === selectedId)) return selectedId;
    return projects[0]?.id || null;
  }, [selectedId, projects]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === effectiveProjectId) || null,
    [projects, effectiveProjectId]
  );

  const isArchivedProject = activeProject?.status === "archived";

  const canManageActive = Boolean(
    !readOnly && activeProject && (isSuperAdmin || activeProject.memberRole === "lead")
  );
  const viewerOwnerId = workspaceUser?.id || currentUser?.id;
  const viewerOwnerName = workspaceUser?.displayName || workspaceUser?.username || "";

  const refreshBoard = useCallback(async () => {
    const reqId = ++boardReqIdRef.current;
    if (!effectiveProjectId) {
      setBoard(null);
      setLoading(false);
      return;
    }
    setBoard((prev) => (prev && Number(prev.project?.id) === Number(effectiveProjectId) ? prev : null));
    setLoading(true);
    try {
      const res = await getProjectBoard(effectiveProjectId, { today: todayKey, weekStart, weekEnd });
      if (reqId !== boardReqIdRef.current) return;
      setBoard(res);
    } catch (err) {
      if (reqId === boardReqIdRef.current) {
        setBoard(null);
        onToast?.(err?.message || "加载项目看板失败", "error");
      }
    } finally {
      if (reqId === boardReqIdRef.current) setLoading(false);
    }
  }, [effectiveProjectId, todayKey, weekStart, weekEnd, onToast]);

  useEffect(() => {
    refreshBoard();
  }, [refreshBoard, boardRefreshKey]);

  const newTaskMentionedUsers = useMemo(
    () => findMentionedUsers(newTaskForm.participants, mentionUsers),
    [newTaskForm.participants, mentionUsers]
  );

  async function handleCreateProjectTask(event) {
    event?.preventDefault();
    if (!activeProject || isArchivedProject || !newTaskForm.name.trim() || saving) return;
    setSaving(true);
    try {
      const cleanName = newTaskForm.name.trim();
      let dailyActions = {};
      if (newTaskForm.planTiming !== "none" && todayKey) {
        const planDay = newTaskForm.planTiming === "tomorrow" ? shiftDayKey(todayKey, 1) : todayKey;
        dailyActions = { [planDay]: [{ title: cleanName, content: "", done: false, status: "pending" }] };
      }
      const nextStatus = newTaskForm.planTiming === "none" && !newTaskMoreOpen ? "待启动" : (newTaskForm.status || "进行中");
      const created = await createProjectTask(activeProject.id, {
        name: cleanName,
        category: newTaskForm.category,
        priority: newTaskForm.priority,
        status: nextStatus,
        assigneeUserId: newTaskForm.assigneeUserId ? Number(newTaskForm.assigneeUserId) : undefined,
        deadlineMode: newTaskForm.deadlineDate ? "date" : "none",
        deadlineDate: newTaskForm.deadlineDate || "",
        participants: newTaskForm.participants,
        description: newTaskForm.description,
        dailyActions
      });
      setNewTaskOpen(false);
      setNewTaskMoreOpen(false);
      setNewTaskForm({
        name: "",
        category: categories[0] || "项目推进",
        priority: "中",
        status: "进行中",
        planTiming: "today",
        assigneeUserId: currentUser?.id ? String(currentUser.id) : "",
        deadlineDate: "",
        participants: "",
        description: ""
      });
      await refreshBoard();
      onOwnWorkspaceMutated?.(created?.workspaceUserId || currentUser?.id);
      onToast?.("项目任务已创建并同步至看板");
    } catch (err) {
      onToast?.(err?.message || "创建项目任务失败", "error");
    } finally {
      setSaving(false);
    }
  }

  async function executeKanbanMove(task, targetCol, blockerReason = "") {
    if (!task?.workspaceUser?.id || !task?.id || task.archived || isArchivedProject) return;
    let patch = null;
    if (targetCol === "blocked") {
      patch = {
        blocked: true,
        blockerReason: String(blockerReason || "").trim(),
        status: task.status === "已完成" ? "进行中" : task.status
      };
    } else {
      if (task.status === targetCol && !task.blocked) return;
      patch = {
        status: targetCol,
        blocked: false,
        blockerReason: ""
      };
    }
    try {
      await patchCollabTask(task.workspaceUser.id, task.id, patch, task.version ?? null);
      await refreshBoard();
      onOwnWorkspaceMutated?.(task.workspaceUser.id);
      onToast?.(targetCol === "blocked" ? `已标记「${task.name}」为阻塞` : `已移至「${targetCol}」`);
    } catch (err) {
      if (err?.status === 409) {
        onToast?.("该任务已被其他成员更新，已刷新最新看板", "warning");
        await refreshBoard();
      } else {
        onToast?.(err?.message || "更新状态失败", "error");
      }
    }
  }

  function handleKanbanMove(task, targetCol) {
    if (!task?.workspaceUser?.id || !task?.id || task.archived || isArchivedProject) return;
    if (targetCol === "blocked") {
      if (task.blocked && task.status !== "已完成") return;
      setBlockerPrompt({ open: true, task, reason: task.blockerReason || "" });
      return;
    }
    executeKanbanMove(task, targetCol);
  }

  const allBoardTasks = useMemo(() => {
    const active = (board?.tasks || []).map((t) => ({ ...t, archived: false }));
    const archived = (board?.archivedTasks || []).map((t) => ({ ...t, archived: true, status: "已完成", blocked: false }));
    return [...active, ...archived];
  }, [board]);

  const matchesBoardFilters = useCallback((t) => {
    if (memberFilter !== "all" && String(t.workspaceUser?.id) !== memberFilter) return false;
    if (priorityFilter !== "all" && t.priority !== priorityFilter) return false;
    if (onlyOverdue) {
      const overdue = !t.archived && t.status !== "已完成" && t.deadlineMode === "date" && Boolean(t.deadlineDate) && t.deadlineDate < todayKey;
      if (!overdue) return false;
    }
    if (onlyBlocked && boardMode === "kanban") {
      if (t.archived || t.status === "已完成" || !t.blocked) return false;
    }
    const q = boardSearch.trim().toLowerCase();
    if (q) {
      const hay = [t.name, t.responsible, t.participants, t.blockerReason, t.workspaceUser?.displayName, t.workspaceUser?.username]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }, [memberFilter, priorityFilter, onlyOverdue, onlyBlocked, boardMode, todayKey, boardSearch]);

  const kanbanBlockedCount = useMemo(
    () => (board?.tasks || []).filter((t) => t.blocked && t.status !== "已完成").length,
    [board]
  );

  const kanbanColumns = useMemo(() => {
    const activeList = (board?.tasks || []).filter(matchesBoardFilters);
    const archivedList = (board?.archivedTasks || [])
      .map((t) => ({ ...t, archived: true, status: "已完成", blocked: false }))
      .filter(matchesBoardFilters);
    const blockedFirst = (list) => [...list].sort((a, b) => Number(Boolean(b.blocked)) - Number(Boolean(a.blocked)));
    return [
      { key: "待启动", label: "待启动", tone: "neutral", tasks: blockedFirst(activeList.filter((t) => t.status === "待启动")) },
      { key: "进行中", label: "进行中", tone: "active", tasks: blockedFirst(activeList.filter((t) => t.status === "进行中" || t.status === "已搁置")) },
      { key: "已完成", label: "已完成", tone: "success", tasks: [...activeList.filter((t) => t.status === "已完成"), ...archivedList] }
    ];
  }, [board, matchesBoardFilters]);

  function openCreateModal() {
    setForm({ name: "", code: "", description: "", color: PROJECT_COLORS[projects.length % PROJECT_COLORS.length], status: "active" });
    setProjectModal({ open: true, mode: "create", project: null });
  }

  function openEditModal(project) {
    setForm({
      name: project.name || "",
      code: project.code || "",
      description: project.description || "",
      color: project.color || PROJECT_COLORS[0],
      status: project.status === "archived" ? "archived" : "active"
    });
    setProjectModal({ open: true, mode: "edit", project });
  }

  function openMemberModal(project) {
    const map = new Map();
    (project.members || []).forEach((m) => map.set(m.userId, m.memberRole === "lead" ? "lead" : "member"));
    setMemberDraft(map);
    setMemberSearch("");
    setMemberDeptFilter("all");
    setMemberModalOpen(true);
  }

  async function handleSaveProject(event) {
    event?.preventDefault();
    if (!form.name.trim() || saving) return;
    setSaving(true);
    try {
      if (projectModal.mode === "create") {
        const created = await createProject(form);
        await onRefreshProjects?.();
        setSelectedId(created.id);
        onToast?.(`项目组「${created.name}」已创建`);
      } else {
        await updateProject(projectModal.project.id, form);
        await onRefreshProjects?.();
        await refreshBoard();
        onToast?.(form.status === "archived" ? "项目组已归档" : "项目信息已更新");
      }
      setProjectModal({ open: false, mode: "create", project: null });
    } catch (err) {
      onToast?.(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  }

  async function executeSaveMembers() {
    if (!activeProject || !memberDraft.size || saving) return;
    const removedSelf = Boolean(!isSuperAdmin && currentUser && !memberDraft.has(currentUser.id));
    setSaving(true);
    try {
      const members = [...memberDraft.entries()].map(([userId, memberRole]) => ({ userId, memberRole }));
      await setProjectMembers(activeProject.id, members);
      await onRefreshProjects?.();
      if (!removedSelf) {
        await refreshBoard();
      }
      setMemberModalOpen(false);
      onToast?.("项目组成员已更新");
    } catch (err) {
      onToast?.(err?.message || "成员保存失败", "error");
    } finally {
      setSaving(false);
    }
  }

  function handleSaveMembers() {
    if (!activeProject || !memberDraft.size || saving) return;
    // Warn if a non-super-admin lead is removing or demoting themselves
    const myNextRole = currentUser ? memberDraft.get(currentUser.id) : null;
    if (!isSuperAdmin && activeProject.memberRole === "lead" && myNextRole !== "lead") {
      onAskConfirm?.({
        title: myNextRole ? "确认卸任该项目负责人？" : "确认将自己移出该项目组？",
        message: myNextRole
          ? "保存后你将不再具备该项目的成员与配置管理权限。"
          : "保存后你将立即失去对该项目组的访问权限。",
        confirmLabel: "确认保存",
        confirmTone: "danger",
        onConfirm: executeSaveMembers
      });
      return;
    }
    executeSaveMembers();
  }

  function handleDeleteProject(project) {
    onAskConfirm?.({
      title: `删除项目组「${project.name}」`,
      message: "删除项目组不会删除成员个人工作台里的任务本身，但会解除该项目组的跨部门关联。",
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteProject(project.id);
          await onRefreshProjects?.();
          onToast?.(`已删除项目组「${project.name}」`, "warning");
        } catch (err) {
          onToast?.(err?.message || "删除失败", "error");
        }
      }
    });
  }

  const filteredTasks = useMemo(() => {
    return allBoardTasks.filter((t) => {
      if (!matchesBoardFilters(t)) return false;
      if (statusFilter === "active" && (t.archived || t.status === "已完成")) return false;
      if (statusFilter === "blocked" && (!t.blocked || t.archived || t.status === "已完成")) return false;
      if (statusFilter === "done" && !t.archived && t.status !== "已完成") return false;
      return true;
    });
  }, [allBoardTasks, matchesBoardFilters, statusFilter]);

  const memberDeptGroups = useMemo(
    () => groupUsersByDepartment(mentionUsers, currentUser?.departmentId || null),
    [mentionUsers, currentUser?.departmentId]
  );

  const selectedMemberUsers = useMemo(() => {
    const byId = new Map(mentionUsers.map((u) => [u.id, u]));
    return [...memberDraft.entries()]
      .map(([userId, role]) => ({ user: byId.get(userId), role }))
      .filter((entry) => entry.user);
  }, [memberDraft, mentionUsers]);

  const filteredUsersForPicker = useMemo(() => {
    const q = memberSearch.trim();
    if (q) {
      return rankMentionCandidates(mentionUsers, {
        query: q,
        currentDeptId: currentUser?.departmentId || null
      });
    }
    if (memberDeptFilter !== "all") {
      return memberDeptGroups.find((g) => g.key === memberDeptFilter)?.users || [];
    }
    return mentionUsers;
  }, [mentionUsers, memberSearch, memberDeptFilter, memberDeptGroups, currentUser?.departmentId]);

  const activeMembers = activeProject?.members || [];
  const visibleMembers = showAllMembers ? activeMembers : activeMembers.slice(0, isMobile ? 4 : 8);
  const activeBoardFilterCount = (boardSearch.trim() ? 1 : 0)
    + (onlyOverdue ? 1 : 0)
    + (onlyBlocked && boardMode === "kanban" ? 1 : 0)
    + (priorityFilter !== "all" ? 1 : 0)
    + (memberFilter !== "all" ? 1 : 0);
  const visibleKanbanColumns = isMobile
    ? kanbanColumns.filter((col) => col.key === mobileKanbanCol)
    : kanbanColumns;

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        {!projects.length ? (
          <div className="card">
            <EmptyState
              icon={<Icon.Briefcase size={24} />}
              title={isImpersonating ? `${viewerOwnerName} 暂未加入任何项目组` : "你还没有加入任何项目组"}
              description={
                isImpersonating
                  ? `当前正在预览 ${viewerOwnerName} 的项目视角。该成员未加入任何跨部门项目组，因此看不到其他项目看板。`
                  : "项目组用于将跨部门成员的专项任务聚合到协作看板中：成员只能看到自己加入的项目任务，互不暴露其他部门工作内容。"
              }
              actions={!isImpersonating && canCreateProject ? (
                <button type="button" className="btn btn-primary" onClick={openCreateModal}>
                  <Icon.Plus size={15} /> 创建第一个项目组
                </button>
              ) : null}
            />
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {/* Top Horizontal Project Switcher Bar (frees full stage width for the Kanban board) */}
            <div className="project-switcher-bar">
              <div className="project-switcher-pills" role="tablist" aria-label={isImpersonating ? `${viewerOwnerName} 的项目组` : "切换项目组"}>
                {projects.map((p) => {
                  const isActive = p.id === effectiveProjectId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`project-pill-tab ${isActive ? "active" : ""}`}
                      onClick={() => {
                        setSelectedId(p.id);
                        setMemberFilter("all");
                        setStatusFilter("all");
                        setPriorityFilter("all");
                        setOnlyOverdue(false);
                        setBoardSearch("");
                        setShowAllMembers(false);
                      }}
                    >
                      <span className="pill-dot" style={{ background: p.color, width: 9, height: 9 }} />
                      <span className="project-pill-name">{p.name}</span>
                      <span className="project-pill-meta tabular">{p.memberCount}人{p.status === "archived" ? " · 归档" : ""}</span>
                    </button>
                  );
                })}
              </div>
              {!isImpersonating && canCreateProject ? (
                <button type="button" className="btn btn-secondary btn-sm" style={{ flexShrink: 0 }} onClick={openCreateModal}>
                  <Icon.Plus size={13} /> 新建项目组
                </button>
              ) : null}
            </div>

            {/* Project Board Main Stage (Full Width) */}
            <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
              {activeProject ? (
                <>
                  <div className="card" style={{ overflow: "hidden" }}>
                    <div style={{ padding: "14px 18px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span className="pill-dot" style={{ background: activeProject.color, width: 11, height: 11 }} />
                            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{activeProject.name}</h2>
                            {activeProject.code ? <span className="badge badge-neutral">{activeProject.code}</span> : null}
                            {isArchivedProject ? (
                              <span className="badge badge-hold">已归档（只读）</span>
                            ) : (
                              <span className="badge badge-active">跨部门项目</span>
                            )}
                          </div>
                          {activeProject.description ? (
                            <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", marginTop: 4 }}>{activeProject.description}</div>
                          ) : null}
                          <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", marginTop: 8 }}>
                            {visibleMembers.map((m) => (
                              <span key={m.userId} className="badge badge-neutral" style={{ gap: 4 }}>
                                <Avatar name={m.displayName || m.username} seed={m.username} size={17} />
                                <span>{m.displayName || m.username}</span>
                                {m.departmentName ? <span style={{ color: "var(--ink-muted)" }}>({m.departmentName})</span> : null}
                                {m.memberRole === "lead" ? <span style={{ color: "var(--accent)", fontWeight: 700 }}>负责人</span> : null}
                              </span>
                            ))}
                            {activeMembers.length > (isMobile ? 4 : 8) ? (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                style={{ height: 22, fontSize: 11.5 }}
                                onClick={() => setShowAllMembers((v) => !v)}
                              >
                                {showAllMembers ? "收起成员" : `+${activeMembers.length - (isMobile ? 4 : 8)} 名成员`}
                              </button>
                            ) : null}
                          </div>
                        </div>

                        <div className="project-head-actions" style={{ display: "flex", gap: 6, flexWrap: "wrap", flexShrink: 0, maxWidth: "100%" }}>
                          {!isArchivedProject && !readOnly ? (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => {
                                setNewTaskMoreOpen(false);
                                setNewTaskForm({
                                  name: "",
                                  category: categories[0] || "项目推进",
                                  priority: "中",
                                  status: "进行中",
                                  planTiming: "today",
                                  assigneeUserId: viewerOwnerId ? String(viewerOwnerId) : "",
                                  deadlineDate: "",
                                  participants: "",
                                  description: ""
                                });
                                setNewTaskOpen(true);
                              }}
                            >
                              <Icon.Plus size={13} /> 新建项目任务
                            </button>
                          ) : null}
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onGoToProjectReport?.(activeProject.id)}>
                            <Icon.FileText size={13} /> 项目周报
                          </button>
                          {canManageActive ? (
                            <>
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => openMemberModal(activeProject)}>
                                <Icon.Users size={13} /> 成员管理
                              </button>
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditModal(activeProject)}>
                                <Icon.Edit size={13} /> 编辑
                              </button>
                              <button type="button" className="btn btn-danger btn-sm" aria-label="删除项目组" onClick={() => handleDeleteProject(activeProject)}>
                                <Icon.Trash size={13} />
                              </button>
                            </>
                          ) : null}
                          <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-label="刷新" onClick={refreshBoard}>
                            <Icon.Refresh size={14} />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Compact Inline Project KPI Strip (keeps Kanban board prominent above the fold) */}
                    {board?.stats ? (
                      <div className="project-stats-strip tabular">
                        <span className="report-stat-chip">
                          推进中 <strong>{board.stats.activeTasks}</strong>
                          <span style={{ color: "var(--ink-muted)" }}>/ 共 {board.stats.totalTasks}</span>
                        </span>
                        <span className="report-stat-chip">
                          本周计划
                          <strong style={{ color: "var(--accent)" }}>
                            {board.stats.weekPlanTotal ? `${Math.round((board.stats.weekPlanDone / board.stats.weekPlanTotal) * 100)}%` : "—"}
                          </strong>
                          <span style={{ color: "var(--ink-muted)" }}>({board.stats.weekPlanDone}/{board.stats.weekPlanTotal})</span>
                        </span>
                        <span className="report-stat-chip">
                          阻塞 <strong style={{ color: board.stats.blockedTasks > 0 ? "var(--danger-text)" : "var(--success-text)" }}>{board.stats.blockedTasks}</strong>
                        </span>
                        <span className="report-stat-chip">
                          逾期 <strong style={{ color: board.stats.overdueTasks > 0 ? "var(--danger-text)" : "var(--success-text)" }}>{board.stats.overdueTasks}</strong>
                        </span>
                      </div>
                    ) : null}
                  </div>

                  {/* Project Tasks Board (Kanban + List Co-Edit View) */}
                  <div className="card">
                    <div className="card-header project-board-toolbar">
                      <div className="project-board-toolbar-left">
                        <div className="segmented" role="tablist" aria-label="项目看板视图">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={boardMode === "kanban"}
                            className={`segmented-item ${boardMode === "kanban" ? "active" : ""}`}
                            onClick={() => setBoardMode("kanban")}
                          >
                            <Icon.LayoutGrid size={13} /> 协同看板
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={boardMode === "list"}
                            className={`segmented-item ${boardMode === "list" ? "active" : ""}`}
                            onClick={() => setBoardMode("list")}
                          >
                            <Icon.List size={13} /> 列表视图
                          </button>
                        </div>

                        {isMobile ? (
                          <button
                            type="button"
                            className={`filter-pill ${mobileFilterOpen || activeBoardFilterCount > 0 ? "active" : ""}`}
                            aria-expanded={mobileFilterOpen}
                            onClick={() => setMobileFilterOpen((v) => !v)}
                          >
                            <Icon.Sliders size={12} /> 筛选{activeBoardFilterCount > 0 ? ` (${activeBoardFilterCount})` : ""}
                          </button>
                        ) : null}

                        {boardMode === "list" ? (
                          <div className="segmented">
                            {[
                              { key: "all", label: "全部" },
                              { key: "active", label: "推进中" },
                              { key: "blocked", label: board?.stats?.blockedTasks ? `阻塞 ${board.stats.blockedTasks}` : "阻塞" },
                              { key: "done", label: "已完成" }
                            ].map((tab) => (
                              <button
                                key={tab.key}
                                type="button"
                                className={`segmented-item ${statusFilter === tab.key ? "active" : ""}`}
                                onClick={() => setStatusFilter(tab.key)}
                              >
                                {tab.label}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      {(!isMobile || mobileFilterOpen) ? (
                      <div className="project-board-toolbar-right">
                        <div className="search-box">
                          <Icon.Search size={13} className="search-box-icon" />
                          <input
                            value={boardSearch}
                            onChange={(e) => setBoardSearch(e.target.value)}
                            placeholder="搜任务/成员…"
                            aria-label="筛选项目任务"
                          />
                          {boardSearch ? (
                            <button type="button" className="search-box-clear" aria-label="清空" onClick={() => setBoardSearch("")}>
                              <Icon.X size={12} />
                            </button>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className={`pill-btn ${onlyOverdue ? "active" : ""}`}
                          style={onlyOverdue ? { background: "var(--warning)", borderColor: "var(--warning)", color: "#fff" } : undefined}
                          onClick={() => setOnlyOverdue((v) => !v)}
                        >
                          逾期
                        </button>
                        {boardMode === "kanban" ? (
                          <button
                            type="button"
                            className={`pill-btn ${onlyBlocked ? "active" : ""}`}
                            style={onlyBlocked
                              ? { background: "var(--danger)", borderColor: "var(--danger)", color: "#fff" }
                              : (kanbanBlockedCount > 0 ? { color: "var(--danger-text)", borderColor: "var(--danger-soft)" } : undefined)}
                            onClick={() => setOnlyBlocked((v) => !v)}
                          >
                            阻塞{kanbanBlockedCount > 0 ? ` ${kanbanBlockedCount}` : ""}
                          </button>
                        ) : null}
                        <CustomSelect
                          variant="compact"
                          value={priorityFilter}
                          onChange={setPriorityFilter}
                          options={[
                            { value: "all", label: "全部优先级" },
                            ...PRIORITY_OPTIONS.map((p) => ({ value: p, label: `${p}优先级` }))
                          ]}
                          ariaLabel="按优先级筛选"
                        />
                        <CustomSelect
                          variant="compact"
                          value={memberFilter}
                          onChange={setMemberFilter}
                          options={[
                            { value: "all", label: "全部项目成员" },
                            ...activeMembers.map((m) => ({
                              value: String(m.userId),
                              label: m.displayName || m.username,
                              sub: m.departmentName || undefined
                            }))
                          ]}
                          ariaLabel="按成员筛选"
                        />
                      </div>
                      ) : null}
                    </div>

                    {loading && !board ? (
                      <div style={{ padding: 36, textAlign: "center", color: "var(--ink-muted)" }}>正在汇总项目任务…</div>
                    ) : boardMode === "kanban" ? (
                      <>
                        {isMobile ? (
                          <div className="mob-kanban-tabs" role="tablist" aria-label="看板状态列">
                            {kanbanColumns.map((col) => (
                              <button
                                key={col.key}
                                type="button"
                                role="tab"
                                aria-selected={mobileKanbanCol === col.key}
                                className={`mob-kanban-tab tone-${col.tone} ${mobileKanbanCol === col.key ? "active" : ""}`}
                                onClick={() => setMobileKanbanCol(col.key)}
                              >
                                <span>{col.label}</span>
                                <span className="mob-kanban-tab-count tabular">{col.tasks.length}</span>
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <div className="project-kanban">
                        {visibleKanbanColumns.map((col) => (
                          <div
                            key={col.key}
                            className={`kanban-col ${dragOverCol === col.key ? "drag-over" : ""}`}
                            onDragOver={(e) => {
                              if (isArchivedProject || readOnly) return;
                              e.preventDefault();
                              if (dragOverCol !== col.key) setDragOverCol(col.key);
                            }}
                            onDragLeave={(e) => {
                              if (e.currentTarget.contains(e.relatedTarget)) return;
                              if (dragOverCol === col.key) setDragOverCol(null);
                            }}
                            onDrop={(e) => {
                              if (isArchivedProject || readOnly) return;
                              e.preventDefault();
                              setDragOverCol(null);
                              if (dragTask) {
                                handleKanbanMove(dragTask, col.key);
                                setDragTask(null);
                              }
                            }}
                          >
                            <div className={`kanban-col-head tone-${col.tone}`}>
                              <span>{col.label}</span>
                              <span className="kanban-col-count tabular">{col.tasks.length}</span>
                            </div>
                            <div className="kanban-col-body">
                              {!col.tasks.length ? (
                                <div className="kanban-empty">{isArchivedProject || readOnly ? "暂无任务" : "拖拽任务至此列"}</div>
                              ) : col.tasks.map((task) => {
                                const isOwnerTask = task.workspaceUser?.id === viewerOwnerId;
                                const canDrag = !task.archived && !isArchivedProject && !readOnly;
                                const roleLabel = isImpersonating ? (isOwnerTask ? "其主责" : "协作成员") : (isOwnerTask ? "我的" : "共编");
                                const currentColKey = task.blocked && task.status !== "已完成"
                                  ? "blocked"
                                  : (task.status === "已搁置" ? "进行中" : task.status);
                                return (
                                  <div
                                    key={`${task.workspaceUser?.id}-${task.id}-${task.archived ? "arch" : "live"}`}
                                    className={`kanban-card ${task.blocked && task.status !== "已完成" ? "is-blocked" : ""}`}
                                    style={task.archived ? { opacity: 0.82 } : undefined}
                                    draggable={canDrag}
                                    onDragStart={(e) => {
                                      if (!canDrag) return;
                                      e.dataTransfer.effectAllowed = "move";
                                      e.dataTransfer.setData("text/plain", String(task.id));
                                      setDragTask(task);
                                    }}
                                    onDragEnd={() => { setDragTask(null); setDragOverCol(null); }}
                                    onClick={() => onOpenCollabTask?.({ workspaceUserId: task.workspaceUser?.id, taskId: task.id })}
                                  >
                                    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 6, marginBottom: 6 }}>
                                      <strong style={{ fontSize: 13, lineHeight: 1.4 }}>{task.name}</strong>
                                      <PriorityBadge priority={task.priority} />
                                    </div>
                                    {task.blocked && task.blockerReason ? (
                                      <div style={{ fontSize: 11.5, color: "var(--danger-text)", marginBottom: 6 }}>
                                        阻塞：{task.blockerReason}
                                      </div>
                                    ) : null}
                                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                                      {!task.archived && task.blocked && task.status !== "已完成" ? (
                                        <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞</span>
                                      ) : null}
                                      {!task.archived && task.recurrence ? (
                                        <span className="badge badge-neutral">↻ {formatRecurrenceLabel(task.recurrence)}</span>
                                      ) : null}
                                      {task.archived ? <span className="badge badge-done">已归档</span> : null}
                                      {!task.archived && task.status === "已搁置" ? <StatusBadge status="已搁置" /> : null}
                                      <DeadlineChip task={task} todayKey={todayKey} />
                                      {task.weekPlanTotal > 0 ? (
                                        <span className="badge badge-neutral tabular">本周 {task.weekPlanDone}/{task.weekPlanTotal}</span>
                                      ) : null}
                                    </div>
                                    <div className="kanban-card-foot">
                                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                        <Avatar name={task.workspaceUser?.displayName || task.workspaceUser?.username} seed={task.workspaceUser?.username} size={18} />
                                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                          {task.workspaceUser?.displayName || task.workspaceUser?.username}
                                        </span>
                                      </span>
                                      <span style={{ fontSize: 11, color: "var(--ink-faint)", flexShrink: 0 }}>
                                        {task.archived ? "只读归档" : roleLabel}
                                      </span>
                                    </div>
                                    {canDrag ? (
                                      <div className="kanban-touch-move" style={{ marginTop: 8 }} onClick={(e) => e.stopPropagation()}>
                                        <CustomSelect
                                          variant="compact"
                                          value={currentColKey}
                                          options={KANBAN_MOVE_OPTIONS}
                                          onChange={(val) => handleKanbanMove(task, val)}
                                          ariaLabel="快速流转状态"
                                        />
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                      </>
                    ) : !filteredTasks.length ? (
                      <EmptyState
                        icon={<Icon.Briefcase size={22} />}
                        title="该项目组下暂无匹配任务"
                        description="成员可点击右上角「新建项目任务」，或在个人工作台为任务选择所属项目组，任务会自动同步到此协同空间。"
                      />
                    ) : filteredTasks.map((task) => {
                      const isOwnerTask = task.workspaceUser?.id === viewerOwnerId;
                      return (
                        <div
                          key={`${task.workspaceUser?.id}-${task.id}-${task.archived ? "arch" : "live"}`}
                          className="project-task-card"
                          style={task.archived ? { opacity: 0.85 } : undefined}
                          onClick={() => onOpenCollabTask?.({ workspaceUserId: task.workspaceUser?.id, taskId: task.id })}
                        >
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                              <strong style={{ fontSize: 14 }}>{task.name}</strong>
                              <PriorityBadge priority={task.priority} />
                              {task.archived ? <span className="badge badge-done">已归档</span> : <StatusBadge status={task.status} />}
                              {task.blocked ? <span className="badge badge-blocked"><Icon.AlertOctagon size={11} /> 阻塞</span> : null}
                              <DeadlineChip task={task} todayKey={todayKey} />
                            </div>
                            {task.blocked && task.blockerReason ? (
                              <div style={{ fontSize: 12, color: "var(--danger-text)", marginBottom: 4 }}>
                                阻塞原因：{task.blockerReason}
                              </div>
                            ) : null}
                            <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, color: "var(--ink-muted)", flexWrap: "wrap" }}>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                                <Avatar name={task.workspaceUser?.displayName || task.workspaceUser?.username} seed={task.workspaceUser?.username} size={18} />
                                {task.workspaceUser?.displayName || task.workspaceUser?.username}
                                {task.workspaceUser?.departmentName ? ` · ${task.workspaceUser.departmentName}` : ""}
                              </span>
                              {task.weekPlanTotal > 0 ? (
                                <span className="tabular">本周计划 {task.weekPlanDone}/{task.weekPlanTotal}</span>
                              ) : null}
                              {task.updatedByName ? (
                                <span>最近编辑：{task.updatedByName}</span>
                              ) : null}
                            </div>
                          </div>
                          <span className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }}>
                            {task.archived ? "查看快照" : (readOnly ? "查看详情" : (isOwnerTask ? "编辑" : "协作共编"))} <Icon.ArrowRight size={13} />
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : null}
            </div>
          </div>
        )}
      </div>

      {/* Blocker Reason Prompt Modal */}
      <Modal
        open={blockerPrompt.open}
        onClose={() => setBlockerPrompt({ open: false, task: null, reason: "" })}
        title="填写阻塞说明"
        subtitle={blockerPrompt.task ? `任务「${blockerPrompt.task.name}」即将标记为阻塞状态` : ""}
        width={420}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setBlockerPrompt({ open: false, task: null, reason: "" })}>
                取消
              </button>
              <button
                type="submit"
                form="proj-blocker-form"
                className="btn btn-danger"
              >
                <Icon.AlertOctagon size={13} /> 确认标记阻塞
              </button>
            </div>
          </>
        )}
      >
        <form
          id="proj-blocker-form"
          onSubmit={(e) => {
            e.preventDefault();
            const target = blockerPrompt.task;
            const reason = blockerPrompt.reason;
            setBlockerPrompt({ open: false, task: null, reason: "" });
            if (target) executeKanbanMove(target, "blocked", reason);
          }}
        >
          <div className="field" style={{ marginBottom: 0 }}>
            <label className="field-label" htmlFor="proj-blocker-reason">阻塞卡点或待协助事项（可选，将同步推送提醒）</label>
            <input
              id="proj-blocker-reason"
              className="field-input"
              autoFocus
              value={blockerPrompt.reason}
              onChange={(e) => setBlockerPrompt((p) => ({ ...p, reason: e.target.value }))}
              placeholder="如：等待法务审定合同条款 / 等客户确认终稿"
            />
          </div>
        </form>
      </Modal>

      {/* Create / Edit Project Modal */}
      <Modal
        open={projectModal.open}
        onClose={() => setProjectModal({ open: false, mode: "create", project: null })}
        title={projectModal.mode === "create" ? "新建跨部门项目组" : "编辑项目组"}
        width={460}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setProjectModal({ open: false, mode: "create", project: null })}>取消</button>
              <button type="submit" form="proj-edit-form" className="btn btn-primary" disabled={!form.name.trim() || saving}>
                {saving ? "保存中…" : "保存"}
              </button>
            </div>
          </>
        )}
      >
        <form id="proj-edit-form" onSubmit={handleSaveProject}>
          <div className="field">
            <label className="field-label" htmlFor="proj-name">项目组名称</label>
            <input id="proj-name" className="field-input" autoFocus value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="如：朝天宫文创联名专项组" />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="proj-code">项目代号（可选）</label>
            <input id="proj-code" className="field-input" value={form.code} onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))} placeholder="如：CTG-2026" />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="proj-desc">项目简介（可选）</label>
            <textarea id="proj-desc" className="field-textarea" rows={2} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="说明项目目标或交付里程碑" />
          </div>
          {projectModal.mode === "edit" ? (
            <div className="field">
              <span className="field-label">项目状态</span>
              <div className="segmented full">
                <button
                  type="button"
                  className={`segmented-item ${form.status !== "archived" ? "active" : ""}`}
                  onClick={() => setForm((f) => ({ ...f, status: "active" }))}
                >
                  推进中
                </button>
                <button
                  type="button"
                  className={`segmented-item ${form.status === "archived" ? "active" : ""}`}
                  onClick={() => setForm((f) => ({ ...f, status: "archived" }))}
                >
                  已归档（只读）
                </button>
              </div>
            </div>
          ) : null}
          <div className="field">
            <span className="field-label">主题色</span>
            <div className="swatch-row">
              {PROJECT_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`swatch-dot ${form.color === c ? "active" : ""}`}
                  style={{ background: c }}
                  aria-label={`颜色 ${c}`}
                  onClick={() => setForm((f) => ({ ...f, color: c }))}
                />
              ))}
            </div>
          </div>
        </form>
      </Modal>

      {/* Quick Create Project Task Modal */}
      <Modal
        open={newTaskOpen}
        onClose={() => setNewTaskOpen(false)}
        title={`在「${activeProject?.name || ""}」新建任务`}
        subtitle="可指派给项目组内任意成员并自动同步到协同看板，供全组共编"
        width={560}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setNewTaskOpen(false)}>取消</button>
              <button type="submit" form="proj-new-task-form" className="btn btn-primary" disabled={!newTaskForm.name.trim() || saving}>
                <Icon.Plus size={14} /> {saving ? "创建中…" : "创建并上墙"}
              </button>
            </div>
          </>
        )}
      >
        <form id="proj-new-task-form" onSubmit={handleCreateProjectTask}>
          <div className="field">
            <label className="field-label" htmlFor="proj-new-task-name">任务名称</label>
            <input
              id="proj-new-task-name"
              className="field-input"
              autoFocus
              value={newTaskForm.name}
              onChange={(e) => setNewTaskForm((f) => ({ ...f, name: e.target.value }))}
              placeholder="写下要推进的项目任务，如：现场点位采集方案评审"
            />
          </div>
          <div className="field">
            <span className="field-label">负责人（同步到其个人工作台）</span>
            <CustomSelect
              value={newTaskForm.assigneeUserId}
              onChange={(val) => setNewTaskForm((f) => ({
                ...f,
                assigneeUserId: val,
                planTiming: Number(val) === Number(currentUser?.id) ? "today" : f.planTiming
              }))}
              options={activeMembers.map((m) => ({
                value: String(m.userId),
                label: m.userId === currentUser?.id ? `${m.displayName || m.username}（我）` : (m.displayName || m.username),
                sub: m.departmentName || undefined
              }))}
              ariaLabel="选择任务归属成员"
            />
          </div>
          <div className="field">
            <span className="field-label">什么时候开始做</span>
            <div className="segmented full">
              {[
                { key: "today", label: "今天（加入今日待办）" },
                { key: "tomorrow", label: "明天" },
                { key: "none", label: "暂不排期" }
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`segmented-item ${newTaskForm.planTiming === opt.key ? "active" : ""}`}
                  onClick={() => setNewTaskForm((f) => ({ ...f, planTiming: opt.key }))}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ marginBottom: newTaskMoreOpen ? 12 : 4 }}>
            <button
              type="button"
              className="drawer-more-toggle"
              aria-expanded={newTaskMoreOpen}
              onClick={() => setNewTaskMoreOpen((v) => !v)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <Icon.Sliders size={13} />
                {newTaskMoreOpen ? "收起更多设置" : "更多设置（任务说明、优先级、截止日、分类、协作者）"}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--ink-muted)" }}>
                {!newTaskMoreOpen ? (
                  <span>{newTaskForm.priority}优 · {newTaskForm.category}{newTaskForm.deadlineDate ? ` · ${newTaskForm.deadlineDate}` : ""}</span>
                ) : null}
                <Icon.ChevronDown size={14} style={{ transform: newTaskMoreOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s ease" }} />
              </span>
            </button>
          </div>

          {newTaskMoreOpen ? (
            <>
              <div className="field">
                <span className="field-label">任务说明（选填）</span>
                <MentionInput
                  as="textarea"
                  rows={2}
                  className="field-textarea"
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={newTaskForm.description}
                  onChange={(val) => setNewTaskForm((f) => ({ ...f, description: val }))}
                  placeholder="补充任务背景、具体要求或相关文档链接（选填）"
                />
              </div>
              <div className="field-row">
                <div className="field">
                  <span className="field-label">优先级</span>
                  <div className="segmented full">
                    {PRIORITY_OPTIONS.map((p) => (
                      <button
                        key={p}
                        type="button"
                        className={`segmented-item ${newTaskForm.priority === p ? "active" : ""}`}
                        onClick={() => setNewTaskForm((f) => ({ ...f, priority: p }))}
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="field">
                  <span className="field-label">初始状态</span>
                  <div className="segmented full">
                    {["待启动", "进行中"].map((st) => (
                      <button
                        key={st}
                        type="button"
                        className={`segmented-item ${newTaskForm.status === st ? "active" : ""}`}
                        onClick={() => setNewTaskForm((f) => ({ ...f, status: st }))}
                      >
                        {st}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="field-row">
                <div className="field">
                  <span className="field-label">分类</span>
                  <CustomSelect
                    value={newTaskForm.category}
                    onChange={(val) => setNewTaskForm((f) => ({ ...f, category: val }))}
                    options={categories}
                    ariaLabel="项目任务分类"
                  />
                </div>
                <div className="field">
                  <span className="field-label">截止日期（可选）</span>
                  <CustomDatePicker
                    value={newTaskForm.deadlineDate}
                    onChange={(val) => setNewTaskForm((f) => ({ ...f, deadlineDate: val || "" }))}
                    placeholder="选择日期"
                    clearable
                    ariaLabel="项目任务截止日期"
                  />
                </div>
              </div>
              <div className="field">
                <span className="field-label">协作者（打 @ 选人）</span>
                <MentionInput
                  className="field-input"
                  users={mentionUsers}
                  currentUser={currentUser}
                  value={newTaskForm.participants}
                  onChange={(val) => setNewTaskForm((f) => ({ ...f, participants: val }))}
                  placeholder="输入 @ 提及项目成员"
                />
                <MentionPicker
                  users={mentionUsers}
                  mentionedUsers={newTaskMentionedUsers}
                  currentUser={currentUser}
                  triggerLabel="选择协作者"
                  onAdd={(u) => setNewTaskForm((f) => ({ ...f, participants: appendUserMention(f.participants, u, mentionUsers) }))}
                  onRemove={(u) => setNewTaskForm((f) => ({ ...f, participants: removeUserMention(f.participants, u, mentionUsers) }))}
                />
              </div>
            </>
          ) : null}
        </form>
      </Modal>

      {/* Cross-Department Project Member Manager Modal */}
      <Modal
        open={memberModalOpen}
        onClose={() => setMemberModalOpen(false)}
        title={`管理「${activeProject?.name || ""}」项目成员`}
        subtitle="支持跨部门按部门筛选或搜索拉入成员；点击已选成员可设「负责人」"
        width={600}
        footer={(
          <>
            <span style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>已选 {memberDraft.size} 名成员</span>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setMemberModalOpen(false)}>取消</button>
              <button type="button" className="btn btn-primary" disabled={!memberDraft.size || saving} onClick={handleSaveMembers}>
                {saving ? "保存中…" : "保存成员名单"}
              </button>
            </div>
          </>
        )}
      >
        {selectedMemberUsers.length > 0 ? (
          <div className="project-selected-strip">
            {selectedMemberUsers.map(({ user: u, role }) => {
              const label = getMentionLabel(u);
              return (
                <span key={u.id} className="mention-selected-chip" data-tooltip={[label, u.departmentName, u.jobTitle].filter(Boolean).join(" · ")}>
                  <Avatar name={label} seed={u.username || label} size={18} />
                  <span className="mention-selected-name">{label}</span>
                  {role === "lead" ? <span className="project-lead-tag">负责人</span> : null}
                  <button
                    type="button"
                    className="mention-selected-remove"
                    aria-label={`移除 ${label}`}
                    onClick={() => {
                      setMemberDraft((prev) => {
                        const next = new Map(prev);
                        next.delete(u.id);
                        return next;
                      });
                    }}
                  >
                    <Icon.X size={11} />
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}

        <div className="field" style={{ marginBottom: 8 }}>
          <input
            className="field-input"
            value={memberSearch}
            onChange={(e) => setMemberSearch(e.target.value)}
            placeholder="按姓名、拼音、职位或部门搜索同事…"
          />
        </div>

        {!memberSearch.trim() && memberDeptGroups.length > 1 ? (
          <div
            className="mention-dept-tabs project-member-dept-tabs"
            role="tablist"
            aria-label="按部门筛选同事"
            onWheel={(e) => {
              if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                e.preventDefault();
                e.currentTarget.scrollLeft += e.deltaY;
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={memberDeptFilter === "all"}
              className={`mention-dept-tab ${memberDeptFilter === "all" ? "active" : ""}`}
              onClick={() => setMemberDeptFilter("all")}
            >
              全部 ({mentionUsers.length})
            </button>
            {memberDeptGroups.map((group) => (
              <button
                key={group.key}
                type="button"
                role="tab"
                aria-selected={memberDeptFilter === group.key}
                className={`mention-dept-tab ${memberDeptFilter === group.key ? "active" : ""}`}
                onClick={() => setMemberDeptFilter(group.key)}
              >
                {group.isOwnDept ? `本部门 · ${group.name}` : group.name} ({group.users.length})
              </button>
            ))}
          </div>
        ) : null}

        <div className="member-pick-scroll">
          {memberSearch.trim() || memberDeptFilter !== "all" ? (
            filteredUsersForPicker.length > 0 ? (
              <div className="member-pick-grid">
                {filteredUsersForPicker.map((u) => {
                  const role = memberDraft.get(u.id);
                  const checked = Boolean(role);
                  const label = getMentionLabel(u);
                  return (
                    <div
                      key={u.id}
                      className={`member-pick-item ${checked ? "checked" : ""}`}
                      onClick={() => {
                        setMemberDraft((prev) => {
                          const next = new Map(prev);
                          if (next.has(u.id)) next.delete(u.id);
                          else next.set(u.id, "member");
                          return next;
                        });
                      }}
                    >
                      <Checkbox checked={checked} readOnly />
                      <Avatar name={label} seed={u.username || label} size={22} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {label}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--ink-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {[u.departmentName || "未分配部门", u.jobTitle].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                      {checked ? (
                        <button
                          type="button"
                          className={`btn btn-sm ${role === "lead" ? "btn-primary" : "btn-ghost"}`}
                          style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setMemberDraft((prev) => {
                              const next = new Map(prev);
                              next.set(u.id, role === "lead" ? "member" : "lead");
                              return next;
                            });
                          }}
                        >
                          {role === "lead" ? "负责人" : "设负责人"}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="mention-picker-empty">未找到匹配的同事</div>
            )
          ) : (
            memberDeptGroups.map((group) => (
              <div key={group.key} className="member-pick-dept-group">
                <div className="mention-group-label" style={{ position: "static", marginBottom: 6 }}>
                  <span>{group.name}</span>
                  {group.isOwnDept ? <span className="mention-own-dept-tag">本部门</span> : null}
                  <span className="mention-group-count tabular">{group.users.length}</span>
                </div>
                <div className="member-pick-grid">
                  {group.users.map((u) => {
                    const role = memberDraft.get(u.id);
                    const checked = Boolean(role);
                    const label = getMentionLabel(u);
                    return (
                      <div
                        key={u.id}
                        className={`member-pick-item ${checked ? "checked" : ""}`}
                        onClick={() => {
                          setMemberDraft((prev) => {
                            const next = new Map(prev);
                            if (next.has(u.id)) next.delete(u.id);
                            else next.set(u.id, "member");
                            return next;
                          });
                        }}
                      >
                        <Checkbox checked={checked} readOnly />
                        <Avatar name={label} seed={u.username || label} size={22} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {label}
                          </div>
                          {u.jobTitle ? (
                            <div style={{ fontSize: 11, color: "var(--ink-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {u.jobTitle}
                            </div>
                          ) : null}
                        </div>
                        {checked ? (
                          <button
                            type="button"
                            className={`btn btn-sm ${role === "lead" ? "btn-primary" : "btn-ghost"}`}
                            style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setMemberDraft((prev) => {
                                const next = new Map(prev);
                                next.set(u.id, role === "lead" ? "member" : "lead");
                                return next;
                              });
                            }}
                          >
                            {role === "lead" ? "负责人" : "设负责人"}
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </Modal>
    </div>
  );
}
