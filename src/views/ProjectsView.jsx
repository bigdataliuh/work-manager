import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  createProject,
  deleteProject,
  getProjectBoard,
  setProjectMembers,
  updateProject
} from "../sync.js";
import { Checkbox, CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { Avatar, DeadlineChip, EmptyState, Modal, PriorityBadge, StatusBadge } from "../components/UI.jsx";
import { getMentionLabel, groupUsersByDepartment, rankMentionCandidates } from "../mentions.js";

const PROJECT_COLORS = ["#2563EB", "#0F766E", "#7C3AED", "#D97706", "#DC2626", "#0284C7", "#059669", "#DB2777"];

export function ProjectsView({
  currentUser,
  isSuperAdmin,
  canCreateProject,
  projects,
  mentionUsers,
  todayKey,
  weekStart,
  weekEnd,
  onRefreshProjects,
  onOpenCollabTask,
  onOpenOwnTask,
  onGoToProjectReport,
  onAskConfirm,
  onToast
}) {
  const [selectedId, setSelectedId] = useState(() => projects[0]?.id || null);
  const [board, setBoard] = useState(null);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all"); // all | active | blocked | done
  const [memberFilter, setMemberFilter] = useState("all");

  // Create / Edit Project modal
  const [projectModal, setProjectModal] = useState({ open: false, mode: "create", project: null });
  const [form, setForm] = useState({ name: "", code: "", description: "", color: PROJECT_COLORS[0] });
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

  const canManageActive = Boolean(
    activeProject && (isSuperAdmin || activeProject.memberRole === "lead")
  );

  const refreshBoard = useCallback(async () => {
    if (!effectiveProjectId) {
      setBoard(null);
      return;
    }
    setLoading(true);
    try {
      const res = await getProjectBoard(effectiveProjectId, { today: todayKey, weekStart, weekEnd });
      setBoard(res);
    } catch (err) {
      onToast?.(err?.message || "加载项目看板失败", "error");
    } finally {
      setLoading(false);
    }
  }, [effectiveProjectId, todayKey, weekStart, weekEnd, onToast]);

  useEffect(() => {
    refreshBoard();
  }, [refreshBoard]);

  function openCreateModal() {
    setForm({ name: "", code: "", description: "", color: PROJECT_COLORS[projects.length % PROJECT_COLORS.length] });
    setProjectModal({ open: true, mode: "create", project: null });
  }

  function openEditModal(project) {
    setForm({
      name: project.name || "",
      code: project.code || "",
      description: project.description || "",
      color: project.color || PROJECT_COLORS[0]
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
    event.preventDefault();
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
        onToast?.("项目信息已更新");
      }
      setProjectModal({ open: false, mode: "create", project: null });
    } catch (err) {
      onToast?.(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveMembers() {
    if (!activeProject || !memberDraft.size || saving) return;
    setSaving(true);
    try {
      const members = [...memberDraft.entries()].map(([userId, memberRole]) => ({ userId, memberRole }));
      await setProjectMembers(activeProject.id, members);
      await onRefreshProjects?.();
      await refreshBoard();
      setMemberModalOpen(false);
      onToast?.("项目组成员已更新");
    } catch (err) {
      onToast?.(err?.message || "成员保存失败", "error");
    } finally {
      setSaving(false);
    }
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
    const list = board?.tasks || [];
    return list.filter((t) => {
      if (memberFilter !== "all" && String(t.workspaceUser?.id) !== memberFilter) return false;
      if (statusFilter === "active" && t.status === "已完成") return false;
      if (statusFilter === "blocked" && !t.blocked) return false;
      if (statusFilter === "done" && t.status !== "已完成") return false;
      return true;
    });
  }, [board, statusFilter, memberFilter]);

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

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        {!projects.length ? (
          <div className="card">
            <EmptyState
              icon={<Icon.Briefcase size={24} />}
              title="你还没有加入任何跨部门项目组"
              description="项目组用于将跨部门成员的专项任务聚合到一个隔离空间中：成员只能看到该项目下的任务，互不暴露其他部门或私人工作内容。"
              actions={canCreateProject ? (
                <button type="button" className="btn btn-primary" onClick={openCreateModal}>
                  <Icon.Plus size={15} /> 创建第一个项目组
                </button>
              ) : null}
            />
          </div>
        ) : (
          <div className="project-layout">
            {/* Project Switcher Rail */}
            <div className="card project-list-card">
              <div className="card-header">
                <div className="card-title"><Icon.Briefcase size={15} /> 我的项目组 ({projects.length})</div>
                {canCreateProject ? (
                  <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}>
                    <Icon.Plus size={13} /> 新建
                  </button>
                ) : null}
              </div>
              <div>
                {projects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`project-nav-item ${p.id === effectiveProjectId ? "active" : ""}`}
                    onClick={() => {
                      setSelectedId(p.id);
                      setMemberFilter("all");
                      setStatusFilter("all");
                    }}
                  >
                    <span className="pill-dot" style={{ background: p.color, width: 10, height: 10 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {p.name}
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                        {p.memberCount} 名成员{p.code ? ` · ${p.code}` : ""}{p.status === "archived" ? " · 已归档" : ""}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Project Board Main Stage */}
            <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
              {activeProject ? (
                <>
                  <div className="card" style={{ padding: "16px 20px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span className="pill-dot" style={{ background: activeProject.color, width: 11, height: 11 }} />
                          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>{activeProject.name}</h2>
                          {activeProject.code ? <span className="badge badge-neutral">{activeProject.code}</span> : null}
                          <span className="badge badge-active">跨部门隔离空间</span>
                        </div>
                        {activeProject.description ? (
                          <div style={{ fontSize: 13, color: "var(--ink-secondary)", marginTop: 6 }}>{activeProject.description}</div>
                        ) : null}
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                          {(activeProject.members || []).map((m) => (
                            <span key={m.userId} className="badge badge-neutral" style={{ gap: 5 }}>
                              <Avatar name={m.displayName || m.username} seed={m.username} size={18} />
                              <span>{m.displayName || m.username}</span>
                              {m.departmentName ? <span style={{ color: "var(--ink-muted)" }}>({m.departmentName})</span> : null}
                              {m.memberRole === "lead" ? <span style={{ color: "var(--accent)", fontWeight: 700 }}>负责人</span> : null}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => onGoToProjectReport?.(activeProject.id)}>
                          <Icon.FileText size={13} /> 生成项目周报
                        </button>
                        {canManageActive ? (
                          <>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => openMemberModal(activeProject)}>
                              <Icon.Users size={13} /> 成员管理
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditModal(activeProject)}>
                              <Icon.Edit size={13} /> 编辑
                            </button>
                            <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDeleteProject(activeProject)}>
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

                  {/* Project KPIs */}
                  {board?.stats ? (
                    <div className="kpi-grid">
                      <div className="card kpi-card">
                        <span className="kpi-label"><Icon.ListTodo size={14} /> 项目任务</span>
                        <span className="kpi-value tabular">
                          {board.stats.activeTasks}
                          <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--ink-muted)", marginLeft: 6 }}>推进中 / 共 {board.stats.totalTasks}</span>
                        </span>
                      </div>
                      <div className="card kpi-card">
                        <span className="kpi-label"><Icon.CheckCircle size={14} /> 本周计划完成</span>
                        <span className="kpi-value tabular" style={{ color: "var(--accent)" }}>
                          {board.stats.weekPlanTotal ? `${Math.round((board.stats.weekPlanDone / board.stats.weekPlanTotal) * 100)}%` : "—"}
                          <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--ink-muted)", marginLeft: 6 }}>
                            {board.stats.weekPlanDone}/{board.stats.weekPlanTotal}
                          </span>
                        </span>
                      </div>
                      <div className="card kpi-card">
                        <span className="kpi-label"><Icon.AlertOctagon size={14} /> 阻塞任务</span>
                        <span className="kpi-value tabular" style={{ color: board.stats.blockedTasks > 0 ? "var(--danger-text)" : "var(--success-text)" }}>
                          {board.stats.blockedTasks}
                        </span>
                      </div>
                      <div className="card kpi-card">
                        <span className="kpi-label"><Icon.Alert size={14} /> 逾期任务</span>
                        <span className="kpi-value tabular" style={{ color: board.stats.overdueTasks > 0 ? "var(--danger-text)" : "var(--success-text)" }}>
                          {board.stats.overdueTasks}
                        </span>
                      </div>
                    </div>
                  ) : null}

                  {/* Project Tasks List */}
                  <div className="card">
                    <div className="card-header" style={{ flexWrap: "wrap" }}>
                      <div className="segmented">
                        {[
                          { key: "all", label: "全部" },
                          { key: "active", label: "推进中" },
                          { key: "blocked", label: `阻塞 (${board?.stats?.blockedTasks || 0})` },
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

                      <CustomSelect
                        variant="compact"
                        value={memberFilter}
                        onChange={setMemberFilter}
                        options={[
                          { value: "all", label: "全部项目成员" },
                          ...(activeProject.members || []).map((m) => ({
                            value: String(m.userId),
                            label: m.displayName || m.username,
                            sub: m.departmentName || undefined
                          }))
                        ]}
                        ariaLabel="按成员筛选"
                      />
                    </div>

                    {loading && !board ? (
                      <div style={{ padding: 36, textAlign: "center", color: "var(--ink-muted)" }}>正在汇总项目任务…</div>
                    ) : !filteredTasks.length ? (
                      <EmptyState
                        icon={<Icon.Briefcase size={22} />}
                        title="该项目组下暂无匹配任务"
                        description="成员在新建或编辑任务时选择「所属项目组」，该任务就会自动同步到这个跨部门空间中。"
                      />
                    ) : filteredTasks.map((task) => {
                      const isMine = task.workspaceUser?.id === currentUser?.id;
                      return (
                        <div
                          key={`${task.workspaceUser?.id}-${task.id}`}
                          className="project-task-card"
                          onClick={() => {
                            if (isMine) onOpenOwnTask?.(task.id);
                            else onOpenCollabTask?.({ workspaceUserId: task.workspaceUser?.id, taskId: task.id });
                          }}
                        >
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                              <strong style={{ fontSize: 14 }}>{task.name}</strong>
                              <PriorityBadge priority={task.priority} />
                              <StatusBadge status={task.status} />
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
                              {task.checklistTotal > 0 ? (
                                <span className="tabular">清单 {task.checklistDone}/{task.checklistTotal}</span>
                              ) : null}
                              {task.weekPlanTotal > 0 ? (
                                <span className="tabular">本周计划 {task.weekPlanDone}/{task.weekPlanTotal}</span>
                              ) : null}
                            </div>
                          </div>
                          <span className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }}>
                            {isMine ? "编辑" : "查看与评论"} <Icon.ArrowRight size={13} />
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
              <button type="button" className="btn btn-primary" disabled={!form.name.trim() || saving} onClick={handleSaveProject}>
                {saving ? "保存中…" : "保存"}
              </button>
            </div>
          </>
        )}
      >
        <form onSubmit={handleSaveProject}>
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
                <span key={u.id} className="mention-selected-chip" title={[label, u.departmentName, u.jobTitle].filter(Boolean).join(" · ")}>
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
