import React, { useEffect, useMemo, useState } from "react";
import { CATEGORY_PALETTE, catColor } from "../data.js";
import { CustomSelect } from "../components/FormControls.jsx";
import { Icon } from "../components/Icons.jsx";
import { SettingsAiPanel } from "../components/SettingsAiPanel.jsx";
import { SettingsDingTalkPanel } from "../components/SettingsDingTalkPanel.jsx";
import { SettingsHistoryPanel } from "../components/SettingsHistoryPanel.jsx";
import { SettingsOrgPanel } from "../components/SettingsOrgPanel.jsx";
import { Avatar, Modal } from "../components/UI.jsx";
import { loadWorkspaceState, transferUserKbAssets } from "../sync.js";
import { PasswordStrengthChecklist, checkStrongPassword } from "./LoginView.jsx";

const SHORTCUTS = [
  { keys: "Ctrl / ⌘ + K", label: "打开命令面板 / 全局搜索" },
  { keys: "Ctrl / ⌘ + J", label: "唤起 AI 智能助手" },
  { keys: "N", label: "新建任务" },
  { keys: "1 / 2 / 3 / 4 / 5 / 6", label: "切换核心视图（今日/周历/任务/项目/汇报/知识库）" },
  { keys: "T", label: "跳回今天 / 本周" },
  { keys: "← / →", label: "周历切上一周 / 下一周" },
  { keys: "Ctrl / ⌘ + Z", label: "撤销上一次操作" },
  { keys: "Ctrl / ⌘ + Shift + Z", label: "重做上一次撤销" },
  { keys: "Esc", label: "关闭当前抽屉或弹窗" }
];

function collectSubtreeDeptIds(departments, rootId) {
  if (!rootId) return new Set();
  const ids = new Set([Number(rootId)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of departments || []) {
      const id = Number(d.id);
      const pid = d.parentId ? Number(d.parentId) : null;
      if (pid && ids.has(pid) && !ids.has(id)) {
        ids.add(id);
        grew = true;
      }
    }
  }
  return ids;
}

export function SettingsView({
  currentUser,
  workspaceUser,
  workspaceId,
  isAdmin,
  isSuperAdmin,
  adminUsers = [],
  departments = [],
  categories = [],
  categoryColors,
  tasks = [],
  archivedTasks = [],
  initialTab = null,
  initialDataTargetUserId = null,
  onTabChange,
  sync,
  preferences,
  onChangePassword,
  onCreateAdminUser,
  onUpdateAdminUserOrg,
  onToggleUserActive,
  onDeleteAdminUser,
  onResetUserPassword,
  onSwitchWorkspace,
  onMoveCategory,
  onAddCategory,
  onRenameCategory,
  onSetCategoryColor,
  onRemoveCategory,
  onRefreshDepartments,
  onRefreshAdminUsers,
  onRefreshAiStatus,
  onHistoryRestored,
  onPullFromCloud,
  onExportData,
  onAskConfirm,
  onToast,
  onLogout
}) {
  const [tab, setTabState] = useState(initialTab || "account");
  const [pwForm, setPwForm] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [showPwCurrent, setShowPwCurrent] = useState(false);
  const [showPwNew, setShowPwNew] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);

  // Category inline UI states (ZERO window.prompt)
  const [newCatName, setNewCatName] = useState("");
  const [renamingCat, setRenamingCat] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [colorPickerCat, setColorPickerCat] = useState(null);
  const [deletingCat, setDeletingCat] = useState(null);
  const [migrateTarget, setMigrateTarget] = useState("");

  // Admin user forms (ZERO window.prompt)
  const [userSearch, setUserSearch] = useState("");
  const [userDeptFilter, setUserDeptFilter] = useState("");
  const [creatingUser, setCreatingUser] = useState(false);
  const [showCreatePw, setShowCreatePw] = useState(false);
  const [createForm, setCreateForm] = useState({
    username: "",
    displayName: "",
    jobTitle: "",
    password: "",
    role: "user",
    adminLevel: 3,
    departmentId: !isSuperAdmin && currentUser?.departmentId ? String(currentUser.departmentId) : "",
    deptRole: "member"
  });
  const [editingUserOrg, setEditingUserOrg] = useState(null);
  const [editOrgForm, setEditOrgForm] = useState({ displayName: "", jobTitle: "", departmentId: "", deptRole: "member" });
  const [savingOrg, setSavingOrg] = useState(false);
  const [resetTarget, setResetTarget] = useState(null);
  const [resetPasswordVal, setResetPasswordVal] = useState("");
  const [showResetPw, setShowResetPw] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [transferKbTarget, setTransferKbTarget] = useState(null);
  const [transferToUserId, setTransferToUserId] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);
  const [dataTargetUserId, setDataTargetUserId] = useState(() => (initialDataTargetUserId ? String(initialDataTargetUserId) : ""));
  const [exportingTargetJson, setExportingTargetJson] = useState(false);

  useEffect(() => {
    if (initialDataTargetUserId) {
      setDataTargetUserId(String(initialDataTargetUserId));
    }
  }, [initialDataTargetUserId]);

  const tabs = useMemo(() => [
    { key: "account", label: "账号与安全", icon: <Icon.Shield size={15} /> },
    { key: "appearance", label: "外观与快捷键", icon: <Icon.Sliders size={15} /> },
    { key: "categories", label: "分类管理", icon: <Icon.Folder size={15} /> },
    { key: "dingtalk", label: "钉钉推送", icon: <Icon.Send size={15} /> },
    ...(isSuperAdmin ? [{ key: "ai", label: "AI 助手配置", icon: <Icon.Sparkles size={15} /> }] : []),
    ...(isSuperAdmin ? [{ key: "org", label: "部门架构", icon: <Icon.Building size={15} /> }] : []),
    ...(isAdmin ? [{ key: "users", label: "团队账号", icon: <Icon.Users size={15} /> }] : []),
    ...(isSuperAdmin ? [{ key: "data", label: "数据容灾", icon: <Icon.History size={15} /> }] : [])
  ], [isSuperAdmin, isAdmin]);

  useEffect(() => {
    if (initialTab && tabs.some((t) => t.key === initialTab)) {
      setTabState(initialTab);
    } else if (!tabs.some((t) => t.key === tab)) {
      setTabState("account");
    }
  }, [initialTab, tabs, tab]);

  useEffect(() => {
    if (tab === "data" && isSuperAdmin && adminUsers.length <= 1) {
      onRefreshAdminUsers?.();
    }
  }, [tab, isSuperAdmin, adminUsers.length, onRefreshAdminUsers]);

  const dataUserOptions = useMemo(() => {
    const activeList = (adminUsers || []).filter((u) => u && u.id);
    const sorted = [...activeList].sort((a, b) => {
      if (a.id === currentUser?.id) return -1;
      if (b.id === currentUser?.id) return 1;
      return String(a.displayName || a.username).localeCompare(String(b.displayName || b.username), "zh-CN");
    });
    return sorted.map((u) => ({
      value: String(u.id),
      label: `${u.displayName || u.username}（@${u.username}${u.departmentName ? ` · ${u.departmentName}` : ""}）${u.isActive === false ? " [已停用]" : ""}`
    }));
  }, [adminUsers, currentUser?.id]);

  const effectiveDataUserId = dataTargetUserId
    ? Number(dataTargetUserId)
    : Number(workspaceUser?.id || currentUser?.id || 0);
  const effectiveDataUser = useMemo(
    () => (adminUsers || []).find((u) => Number(u.id) === effectiveDataUserId) || workspaceUser || currentUser,
    [adminUsers, effectiveDataUserId, workspaceUser, currentUser]
  );
  const isOwnDataTarget = Number(effectiveDataUserId) === Number(workspaceUser?.id || currentUser?.id || 0);
  const effectiveHistoryWorkspaceId = isOwnDataTarget
    ? workspaceId
    : (effectiveDataUserId > 0 ? String(effectiveDataUserId) : workspaceId);

  async function handleExportTargetData() {
    if (isOwnDataTarget) {
      onExportData?.();
      return;
    }
    if (!effectiveDataUserId || exportingTargetJson) return;
    setExportingTargetJson(true);
    try {
      const loaded = await loadWorkspaceState(String(effectiveDataUserId));
      const payload = loaded?.state || {};
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const safeName = (effectiveDataUser?.username || String(effectiveDataUserId)).replace(/[^a-zA-Z0-9_-]/g, "_");
      a.href = url;
      a.download = `work-manager-${safeName}-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onToast?.(`已导出「${effectiveDataUser?.displayName || safeName}」的只读 JSON 备份`);
    } catch (err) {
      onToast?.(err?.message || "导出目标成员数据失败", "error");
    } finally {
      setExportingTargetJson(false);
    }
  }

  function selectTab(nextTab) {
    setTabState(nextTab);
    onTabChange?.(nextTab);
  }

  // Allowed departments for sub-admins when creating accounts
  const assignableDepartments = useMemo(() => {
    if (isSuperAdmin || !currentUser?.departmentId) return departments;
    const allowed = collectSubtreeDeptIds(departments, currentUser.departmentId);
    return departments.filter((d) => allowed.has(Number(d.id)));
  }, [isSuperAdmin, currentUser?.departmentId, departments]);

  function canManage(user) {
    if (typeof user?.canManage === "boolean") return user.canManage;
    if (user?.id === currentUser?.id) return false;
    return isSuperAdmin || user.role !== "admin";
  }

  function roleLabel(user) {
    const parts = [];
    if (user.jobTitle) parts.push(user.jobTitle);
    if (user.departmentName) {
      const hasDeptInTitle = user.jobTitle && user.jobTitle.includes(user.departmentName);
      if (!hasDeptInTitle) {
        parts.push(`${user.departmentName}${user.deptRole === "manager" && !user.jobTitle ? "（主管）" : ""}`);
      } else if (user.deptRole === "manager" && !user.jobTitle) {
        parts.push("主管");
      }
    }
    if (user.isSuperAdmin && !user.departmentId) {
      parts.push("公司最高权限");
    } else if (user.role === "admin" && !user.isSuperAdmin) {
      if (!isSuperAdmin) parts.push("管理员");
      else parts.push({ 1: "一级管理员", 2: "二级管理员", 3: "三级管理员" }[user.adminLevel] || "三级管理员");
    } else if (!parts.length) {
      parts.push("普通成员");
    }
    return parts.join(" · ");
  }

  async function submitPassword(event) {
    event.preventDefault();
    if (pwBusy) return;
    setPwBusy(true);
    try {
      const ok = await onChangePassword(pwForm);
      if (ok) setPwForm({ currentPassword: "", newPassword: "", confirmPassword: "" });
    } finally {
      setPwBusy(false);
    }
  }

  async function submitCreateUser(event) {
    event.preventDefault();
    if (creatingUser || !createForm.username.trim() || createForm.password.length < 4) return;
    setCreatingUser(true);
    try {
      const ok = await onCreateAdminUser({
        ...createForm,
        departmentId: createForm.departmentId ? Number(createForm.departmentId) : null
      });
      if (ok) {
        setCreateForm({
          username: "",
          displayName: "",
          jobTitle: "",
          password: "",
          role: "user",
          adminLevel: 3,
          departmentId: !isSuperAdmin && currentUser?.departmentId ? String(currentUser.departmentId) : "",
          deptRole: "member"
        });
      }
    } finally {
      setCreatingUser(false);
    }
  }

  async function submitEditUserOrg(event) {
    event?.preventDefault();
    if (!editingUserOrg || savingOrg) return;
    setSavingOrg(true);
    try {
      const ok = await onUpdateAdminUserOrg?.(editingUserOrg, {
        displayName: editOrgForm.displayName.trim() || editingUserOrg.displayName,
        jobTitle: editOrgForm.jobTitle.trim(),
        departmentId: editOrgForm.departmentId ? Number(editOrgForm.departmentId) : null,
        deptRole: editOrgForm.departmentId ? editOrgForm.deptRole : "member"
      });
      if (ok) setEditingUserOrg(null);
    } finally {
      setSavingOrg(false);
    }
  }

  async function submitResetPassword(event) {
    event?.preventDefault();
    if (!resetTarget || resetPasswordVal.length < 8 || resetBusy) return;
    setResetBusy(true);
    try {
      const ok = await onResetUserPassword(resetTarget, resetPasswordVal);
      if (ok) {
        setResetTarget(null);
        setResetPasswordVal("");
      }
    } finally {
      setResetBusy(false);
    }
  }

  const pwStrength = checkStrongPassword(pwForm.newPassword, pwForm.currentPassword);

  const filteredAdminUsers = adminUsers.filter((user) => {
    if (userDeptFilter === "__none__" && user.departmentId) return false;
    if (userDeptFilter && userDeptFilter !== "__none__" && String(user.departmentId || "") !== userDeptFilter) return false;
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      user.username.toLowerCase().includes(q) ||
      String(user.displayName || "").toLowerCase().includes(q) ||
      String(user.jobTitle || "").toLowerCase().includes(q) ||
      String(user.departmentName || "").toLowerCase().includes(q)
    );
  });

  const deletingCatActiveCount = deletingCat ? tasks.filter((t) => t.category === deletingCat).length : 0;
  const deletingCatArchivedCount = deletingCat ? archivedTasks.filter((t) => t.category === deletingCat).length : 0;

  return (
    <div className="stage-scroll">
      <div className="stage-container">
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="设置分组">
            {tabs.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`nav-item ${tab === item.key ? "active" : ""}`}
                onClick={() => selectTab(item.key)}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </nav>

          <div className="settings-section">
            {tab === "account" ? (
              <>
                <div className="card">
                  <div className="card-header">
                    <div className="card-title"><Icon.Shield size={15} /> 当前账号</div>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={onLogout}>
                      <Icon.LogOut size={14} /> 退出登录
                    </button>
                  </div>
                  <div className="card-body" style={{ display: "flex", alignItems: "center", gap: 14 }}>
                    <Avatar name={currentUser.displayName || currentUser.username} seed={currentUser.username} size={46} />
                    <div>
                      <div style={{ fontSize: 16, fontWeight: 700 }}>{currentUser.displayName || currentUser.username}</div>
                      <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                        @{currentUser.username} · {roleLabel(currentUser)}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="card">
                  <div className="card-header">
                    <div className="card-title"><Icon.Key size={15} /> 修改登录密码</div>
                  </div>
                  <form className="card-body" onSubmit={submitPassword} style={{ maxWidth: 460 }}>
                    <div className="field">
                      <label className="field-label" htmlFor="pw-current">当前密码</label>
                      <div className="password-wrap">
                        <input
                          id="pw-current"
                          type={showPwCurrent ? "text" : "password"}
                          className="field-input"
                          autoComplete="current-password"
                          value={pwForm.currentPassword}
                          onChange={(e) => setPwForm((p) => ({ ...p, currentPassword: e.target.value }))}
                        />
                        <button type="button" className="password-toggle" aria-label={showPwCurrent ? "隐藏密码" : "显示密码"} onClick={() => setShowPwCurrent((v) => !v)}>
                          {showPwCurrent ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
                        </button>
                      </div>
                    </div>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label" htmlFor="pw-new">新密码</label>
                        <div className="password-wrap">
                          <input
                            id="pw-new"
                            type={showPwNew ? "text" : "password"}
                            className="field-input"
                            autoComplete="new-password"
                            placeholder="8–128 位，含大小写字母与数字"
                            value={pwForm.newPassword}
                            onChange={(e) => setPwForm((p) => ({ ...p, newPassword: e.target.value }))}
                          />
                          <button type="button" className="password-toggle" aria-label={showPwNew ? "隐藏密码" : "显示密码"} onClick={() => setShowPwNew((v) => !v)}>
                            {showPwNew ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
                          </button>
                        </div>
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="pw-confirm">确认新密码</label>
                        <input
                          id="pw-confirm"
                          type={showPwNew ? "text" : "password"}
                          className="field-input"
                          autoComplete="new-password"
                          placeholder="再次输入新密码"
                          value={pwForm.confirmPassword}
                          onChange={(e) => setPwForm((p) => ({ ...p, confirmPassword: e.target.value }))}
                        />
                      </div>
                    </div>
                    <PasswordStrengthChecklist password={pwForm.newPassword} currentPassword={pwForm.currentPassword} />
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={pwBusy || !pwForm.currentPassword || !pwStrength.ok || pwForm.confirmPassword !== pwForm.newPassword}
                    >
                      {pwBusy ? "保存中…" : "更新密码"}
                    </button>
                    <div className="field-help">修改密码后，你在其他设备上的登录会话会自动失效。</div>
                  </form>
                </div>
              </>
            ) : null}

            {tab === "appearance" ? (
              <>
                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Sliders size={15} /> 界面偏好</div></div>
                  <div className="card-body">
                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">主题外观</div>
                        <div className="setting-row-desc">切换浅色、深色或自动跟随系统主题</div>
                      </div>
                      <div className="segmented">
                        {[
                          { key: "light", label: "浅色", icon: <Icon.Sun size={13} /> },
                          { key: "dark", label: "深色", icon: <Icon.Moon size={13} /> },
                          { key: "system", label: "跟随系统", icon: <Icon.Monitor size={13} /> }
                        ].map((item) => (
                          <button key={item.key} type="button" className={`segmented-item ${preferences.themeMode === item.key ? "active" : ""}`} onClick={() => preferences.setThemeMode(item.key)}>
                            {item.icon} {item.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">周历信息密度</div>
                        <div className="setting-row-desc">紧凑模式可在同屏展示更多任务行</div>
                      </div>
                      <div className="segmented">
                        <button type="button" className={`segmented-item ${preferences.density === "comfortable" ? "active" : ""}`} onClick={() => preferences.setDensity("comfortable")}>舒适</button>
                        <button type="button" className={`segmented-item ${preferences.density === "compact" ? "active" : ""}`} onClick={() => preferences.setDensity("compact")}>紧凑</button>
                      </div>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">默认首页</div>
                        <div className="setting-row-desc">每次打开系统时首先展示的视图</div>
                      </div>
                      <div className="segmented">
                        <button type="button" className={`segmented-item ${preferences.homeView === "today" ? "active" : ""}`} onClick={() => preferences.setHomeView("today")}>今日聚焦</button>
                        <button type="button" className={`segmented-item ${preferences.homeView === "week" ? "active" : ""}`} onClick={() => preferences.setHomeView("week")}>周历排期</button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Command size={15} /> 快捷键速查</div></div>
                  <div className="card-body">
                    <div className="shortcut-grid">
                      {SHORTCUTS.map((item) => (
                        <div key={item.keys} className="shortcut-item">
                          <span>{item.label}</span>
                          <span className="kbd">{item.keys}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            ) : null}

            {tab === "categories" ? (
              <div className="card">
                <div className="card-header"><div className="card-title"><Icon.Folder size={15} /> 任务分类与自定义配色</div></div>
                <div className="card-body">
                  <form
                    style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!newCatName.trim()) return;
                      if (onAddCategory(newCatName.trim())) setNewCatName("");
                    }}
                  >
                    <input className="field-input" placeholder="输入新分类名称…" value={newCatName} onChange={(e) => setNewCatName(e.target.value)} />
                    <button type="submit" className="btn btn-primary" style={{ height: 36 }} disabled={!newCatName.trim()}>
                      <Icon.Plus size={14} /> 新增分类
                    </button>
                  </form>

                  <div style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", overflow: "hidden" }}>
                    {categories.map((category, index) => {
                      const currentColor = catColor(category, categoryColors);
                      return (
                        <div key={category} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                          <div className="admin-table-row" style={{ borderBottom: "none" }}>
                            {renamingCat === category ? (
                              <form
                                style={{ display: "flex", alignItems: "center", gap: 6, flex: 1 }}
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  if (onRenameCategory(category, renameDraft.trim())) setRenamingCat(null);
                                }}
                              >
                                <input className="field-input" style={{ height: 30, padding: "0 8px" }} value={renameDraft} autoFocus onChange={(e) => setRenameDraft(e.target.value)} />
                                <button type="submit" className="btn btn-primary btn-sm" style={{ height: 30 }}>保存</button>
                                <button type="button" className="btn btn-ghost btn-sm" style={{ height: 30 }} onClick={() => setRenamingCat(null)}>取消</button>
                              </form>
                            ) : (
                              <>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                                  <button
                                    type="button"
                                    className="swatch-dot"
                                    style={{ background: currentColor, width: 14, height: 14 }}
                                    data-tooltip="点击切换分类颜色"
                                    aria-label={`修改分类 ${category} 颜色`}
                                    onClick={() => setColorPickerCat(colorPickerCat === category ? null : category)}
                                  />
                                  <span>{category}</span>
                                </div>
                                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setColorPickerCat(colorPickerCat === category ? null : category)}>配色</button>
                                  <button type="button" className="btn btn-secondary btn-sm" disabled={index === 0} onClick={() => onMoveCategory(category, -1)}>上移</button>
                                  <button type="button" className="btn btn-secondary btn-sm" disabled={index === categories.length - 1} onClick={() => onMoveCategory(category, 1)}>下移</button>
                                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setRenamingCat(category); setRenameDraft(category); }}>重命名</button>
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-sm"
                                    disabled={categories.length <= 1}
                                    onClick={() => {
                                      const remaining = categories.filter((c) => c !== category);
                                      setDeletingCat(category);
                                      setMigrateTarget(remaining[0] || "");
                                    }}
                                  >
                                    删除
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                          {colorPickerCat === category ? (
                            <div style={{ padding: "0 14px 12px", display: "flex", alignItems: "center", gap: 10 }}>
                              <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>选择颜色：</span>
                              <div className="swatch-row">
                                {CATEGORY_PALETTE.map((hex) => (
                                  <button
                                    key={hex}
                                    type="button"
                                    aria-label={`将分类 ${category} 设为颜色 ${hex}`}
                                    className={`swatch-dot ${currentColor === hex ? "active" : ""}`}
                                    style={{ background: hex }}
                                    onClick={() => {
                                      onSetCategoryColor?.(category, hex);
                                      setColorPickerCat(null);
                                    }}
                                  />
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : null}

            {tab === "dingtalk" ? (
              <SettingsDingTalkPanel onAskConfirm={onAskConfirm} onToast={onToast} />
            ) : null}

            {tab === "ai" && isSuperAdmin ? (
              <SettingsAiPanel onRefreshAiStatus={onRefreshAiStatus} onToast={onToast} />
            ) : null}

            {tab === "org" && isSuperAdmin ? (
              <SettingsOrgPanel
                departments={departments}
                onRefreshDepartments={onRefreshDepartments}
                onRefreshUsers={onRefreshAdminUsers}
                onAskConfirm={onAskConfirm}
                onToast={onToast}
              />
            ) : null}

            {tab === "users" && isAdmin ? (
              <>
                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Plus size={15} /> 创建团队成员账号</div></div>
                  <form className="card-body" onSubmit={submitCreateUser}>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-name">登录账号</label>
                        <input id="new-u-name" className="field-input" placeholder="如 zhangsan（姓名全拼小写）" value={createForm.username} onChange={(e) => setCreateForm((c) => ({ ...c, username: e.target.value }))} />
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-display">显示姓名</label>
                        <input id="new-u-display" className="field-input" placeholder="如 张三" value={createForm.displayName} onChange={(e) => setCreateForm((c) => ({ ...c, displayName: e.target.value }))} />
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-title">职位 / 身份</label>
                        <input id="new-u-title" className="field-input" placeholder="如 副总经理 / 前端开发工程师" value={createForm.jobTitle} onChange={(e) => setCreateForm((c) => ({ ...c, jobTitle: e.target.value }))} />
                      </div>
                    </div>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-pass">初始密码</label>
                        <div className="password-wrap">
                          <input
                            id="new-u-pass"
                            type={showCreatePw ? "text" : "password"}
                            className="field-input"
                            placeholder="至少 4 位（首次登录将强制改强密码）"
                            value={createForm.password}
                            onChange={(e) => setCreateForm((c) => ({ ...c, password: e.target.value }))}
                          />
                          <button type="button" className="password-toggle" aria-label={showCreatePw ? "隐藏密码" : "显示密码"} onClick={() => setShowCreatePw((v) => !v)}>
                            {showCreatePw ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
                          </button>
                        </div>
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-dept">所属部门</label>
                        <div style={{ display: "flex", gap: 6 }}>
                          <CustomSelect
                            id="new-u-dept"
                            style={{ flex: 1 }}
                            value={createForm.departmentId}
                            onChange={(val) => setCreateForm((c) => ({ ...c, departmentId: val }))}
                            options={[
                              ...(isSuperAdmin ? [{ value: "", label: "未分配部门" }] : []),
                              ...assignableDepartments.map((d) => ({ value: String(d.id), label: d.name }))
                            ]}
                            ariaLabel="所属部门"
                          />
                          {isSuperAdmin && createForm.departmentId ? (
                            <CustomSelect
                              style={{ width: 120 }}
                              value={createForm.deptRole}
                              onChange={(val) => setCreateForm((c) => ({ ...c, deptRole: val }))}
                              options={[
                                { value: "member", label: "部门成员" },
                                { value: "manager", label: "部门主管" }
                              ]}
                              ariaLabel="部门角色"
                            />
                          ) : null}
                        </div>
                      </div>
                    </div>
                    {isSuperAdmin ? (
                      <div className="field" style={{ maxWidth: 320 }}>
                        <label className="field-label" htmlFor="new-u-role">系统权限</label>
                        <div style={{ display: "flex", gap: 8 }}>
                          <CustomSelect
                            id="new-u-role"
                            style={{ flex: 1 }}
                            value={createForm.role}
                            onChange={(val) => setCreateForm((c) => ({ ...c, role: val }))}
                            options={[
                              { value: "user", label: "普通账号" },
                              { value: "admin", label: "系统管理员" }
                            ]}
                            ariaLabel="系统权限"
                          />
                          {createForm.role === "admin" ? (
                            <CustomSelect
                              style={{ width: 110 }}
                              value={String(createForm.adminLevel)}
                              onChange={(val) => setCreateForm((c) => ({ ...c, adminLevel: Number(val) }))}
                              options={[
                                { value: "1", label: "一级" },
                                { value: "2", label: "二级" },
                                { value: "3", label: "三级" }
                              ]}
                              ariaLabel="管理员级别"
                            />
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    <button type="submit" className="btn btn-primary" disabled={creatingUser || !createForm.username.trim() || createForm.password.length < 4}>
                      {creatingUser ? "创建中…" : "创建账号"}
                    </button>
                    <div className="field-help">新创建的账号在首次登录时会被强制要求修改为至少 8 位且包含大小写字母与数字的新密码。</div>
                  </form>
                </div>

                <div className="card">
                  <div className="card-header" style={{ flexWrap: "wrap" }}>
                    <div className="card-title"><Icon.Users size={15} /> 账号列表 ({filteredAdminUsers.length})</div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {assignableDepartments.length > 0 ? (
                        <CustomSelect
                          variant="compact"
                          value={userDeptFilter}
                          onChange={setUserDeptFilter}
                          options={[
                            { value: "", label: "全部部门" },
                            ...(isSuperAdmin ? [{ value: "__none__", label: "未分配部门" }] : []),
                            ...assignableDepartments.map((d) => ({ value: String(d.id), label: d.name }))
                          ]}
                          ariaLabel="按部门筛选"
                        />
                      ) : null}
                      <div className="search-box">
                        <Icon.Search size={14} className="search-box-icon" />
                        <input value={userSearch} onChange={(e) => setUserSearch(e.target.value)} placeholder="搜索账号、姓名或部门…" />
                      </div>
                    </div>
                  </div>
                  <div>
                    {filteredAdminUsers.map((user) => {
                      const manageable = canManage(user);
                      return (
                        <div key={user.id} className="admin-table-row">
                          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                            <Avatar name={user.displayName || user.username} seed={user.username} size={32} />
                            <div>
                              <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                                {user.displayName || user.username}
                                {user.mustChangePassword ? <span className="badge badge-neutral" style={{ marginLeft: 6 }}>待改初密</span> : null}
                                {!user.isActive ? <span className="badge badge-hold" style={{ marginLeft: 6 }}>已停用</span> : null}
                              </div>
                              <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                                @{user.username} · {roleLabel(user)}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onSwitchWorkspace(user)}>工作台</button>
                            {isSuperAdmin && manageable ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => {
                                    setEditingUserOrg(user);
                                    setEditOrgForm({
                                      displayName: user.displayName || "",
                                      jobTitle: user.jobTitle || "",
                                      departmentId: user.departmentId ? String(user.departmentId) : "",
                                      deptRole: user.deptRole === "manager" ? "manager" : "member"
                                    });
                                  }}
                                >
                                  部门/职位
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  data-tooltip="将该成员名下的公司/部门/共享知识库文档与目录一键转交给指定同事（离职交接）"
                                  onClick={() => {
                                    setTransferKbTarget(user);
                                    const firstActive = adminUsers.find((u) => u.isActive && Number(u.id) !== Number(user.id));
                                    setTransferToUserId(firstActive ? String(firstActive.id) : "");
                                  }}
                                >
                                  转交知识库
                                </button>
                              </>
                            ) : null}
                            {manageable ? (
                              <>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setResetTarget(user); setResetPasswordVal(""); setShowResetPw(false); }}>
                                  重置密码
                                </button>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onToggleUserActive(user)}>
                                  {user.isActive ? "停用" : "启用"}
                                </button>
                                <button type="button" className="btn btn-danger btn-sm" onClick={() => onDeleteAdminUser(user)}>
                                  删除
                                </button>
                              </>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : null}

            {tab === "data" && isSuperAdmin ? (
              <>
                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Cloud size={15} /> 云端同步与只读导出（仅超级管理员可见）</div></div>
                  <div className="card-body">
                    <div className="setting-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="setting-row-title">
                          容灾目标成员：{effectiveDataUser?.displayName || effectiveDataUser?.username}
                          {!isOwnDataTarget ? <span className="badge badge-active" style={{ marginLeft: 8 }}>他人工作台</span> : null}
                        </div>
                        <div className="setting-row-desc">
                          {isOwnDataTarget
                            ? `当前同步状态：${{ ok: "已与服务端实时同步", syncing: "正在同步…", pending: "等待同步…", loading: "正在加载…", error: sync.errorMessage || "同步异常", conflict: "检测到版本冲突" }[sync.status] || "同步中"}`
                            : "下方「云端历史快照」与「只读 JSON 导出」将严格针对所选成员生效，不会影响管理员自己的工作台。"}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        {dataUserOptions.length > 0 ? (
                          <div style={{ minWidth: 230 }}>
                            <CustomSelect
                              variant="compact"
                              value={String(effectiveDataUserId || "")}
                              onChange={(val) => setDataTargetUserId(String(val || ""))}
                              options={dataUserOptions}
                              ariaLabel="选择容灾目标成员"
                            />
                          </div>
                        ) : null}
                        {isOwnDataTarget ? (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={onPullFromCloud}>
                            <Icon.Refresh size={14} /> 强制刷新
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">只读 JSON 数据导出</div>
                        <div className="setting-row-desc">
                          导出「{effectiveDataUser?.displayName || effectiveDataUser?.username}」的完整工作台 JSON 用于线下归档或排障（不支持覆写导入，避免破坏多人协作记录）
                        </div>
                      </div>
                      <button type="button" className="btn btn-secondary" onClick={handleExportTargetData} disabled={exportingTargetJson}>
                        <Icon.Download size={14} /> {exportingTargetJson ? "导出中…" : "导出 JSON"}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Cloud Version History (Super-Admin Disaster Recovery) */}
                <SettingsHistoryPanel
                  workspaceId={effectiveHistoryWorkspaceId}
                  targetLabel={effectiveDataUser?.displayName || effectiveDataUser?.username || ""}
                  onRestored={(restored) => {
                    if (isOwnDataTarget) onHistoryRestored?.(restored);
                  }}
                  onAskConfirm={onAskConfirm}
                  onToast={onToast}
                />
              </>
            ) : null}
          </div>
        </div>
      </div>

      {/* Category Delete + Migrate Modal */}
      <Modal
        open={Boolean(deletingCat)}
        onClose={() => setDeletingCat(null)}
        title={`删除分类「${deletingCat || ""}」`}
        subtitle={`当前有 ${deletingCatActiveCount} 项活跃任务、${deletingCatArchivedCount} 项归档任务使用该分类，删除后将安全迁移到目标分类`}
        width={430}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setDeletingCat(null)}>取消</button>
              <button type="button" className="btn btn-danger" disabled={!migrateTarget} onClick={() => { onRemoveCategory(deletingCat, migrateTarget); setDeletingCat(null); }}>
                确认迁移并删除
              </button>
            </div>
          </>
        )}
      >
        <div className="field">
          <label className="field-label" htmlFor="migrate-target-select">将已有任务迁移到</label>
          <CustomSelect
            id="migrate-target-select"
            value={migrateTarget}
            onChange={setMigrateTarget}
            options={categories.filter((c) => c !== deletingCat).map((c) => ({ value: c, label: c, color: catColor(c, categoryColors) }))}
            ariaLabel="迁移目标分类"
          />
        </div>
      </Modal>

      {/* Transfer KB Assets Modal (Offboarding Safety) */}
      <Modal
        open={Boolean(transferKbTarget)}
        onClose={() => { if (!transferBusy) setTransferKbTarget(null); }}
        title={`转交知识库资产：${transferKbTarget?.displayName || transferKbTarget?.username || ""}`}
        subtitle="将该成员上传的公司公开、部门及定向共享知识库文档与自建目录安全移交给接任同事，避免账号清理导致资产流失"
        width={450}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" disabled={transferBusy} onClick={() => setTransferKbTarget(null)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={transferBusy || !transferToUserId}
                onClick={async () => {
                  if (!transferKbTarget || !transferToUserId) return;
                  setTransferBusy(true);
                  try {
                    const res = await transferUserKbAssets(transferKbTarget.id, { toUserId: Number(transferToUserId) });
                    onToast?.(
                      `已转交 ${res.transferredDocs || 0} 份文档、${res.transferredFolders || 0} 个目录给「${res.toUserName}」`,
                      "success"
                    );
                    setTransferKbTarget(null);
                  } catch (err) {
                    onToast?.(err?.message || "知识库资产转交失败", "error");
                  } finally {
                    setTransferBusy(false);
                  }
                }}
              >
                {transferBusy ? "转交中…" : "确认转交"}
              </button>
            </div>
          </>
        )}
      >
        <div className="field">
          <label className="field-label" htmlFor="kb-transfer-target">选择接收同事（在职账号）</label>
          <CustomSelect
            id="kb-transfer-target"
            value={transferToUserId}
            onChange={setTransferToUserId}
            options={adminUsers
              .filter((u) => u.isActive && Number(u.id) !== Number(transferKbTarget?.id))
              .map((u) => ({
                value: String(u.id),
                label: u.displayName || u.username,
                sub: u.departmentName || u.jobTitle || undefined
              }))}
            placeholder="请选择接收人"
            ariaLabel="知识库资产接收人"
          />
          <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 6 }}>
            注：仅移交公司/部门/定向共享文档及公共目录，不影响原文档权限范围与 AI 检索状态；个人私密文档保持私密。
          </div>
        </div>
      </Modal>

      {/* Edit User Department, Job Title & Manager Role Modal */}
      <Modal
        open={Boolean(editingUserOrg)}
        onClose={() => setEditingUserOrg(null)}
        title={`编辑成员信息：${editingUserOrg?.displayName || editingUserOrg?.username || ""}`}
        subtitle="可调整显示姓名、职位身份与所属部门；部门主管可查看本部门及下属子部门全员工作台"
        width={440}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setEditingUserOrg(null)} disabled={savingOrg}>取消</button>
              <button type="submit" form="edit-user-org-form" className="btn btn-primary" disabled={savingOrg}>
                {savingOrg ? "保存中…" : "保存修改"}
              </button>
            </div>
          </>
        )}
      >
        <form id="edit-user-org-form" onSubmit={submitEditUserOrg}>
          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="edit-org-display">显示姓名</label>
              <input
                id="edit-org-display"
                className="field-input"
                value={editOrgForm.displayName}
                onChange={(e) => setEditOrgForm((f) => ({ ...f, displayName: e.target.value }))}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="edit-org-title">职位 / 身份</label>
              <input
                id="edit-org-title"
                className="field-input"
                placeholder="如 副总经理 / 市场总监"
                value={editOrgForm.jobTitle}
                onChange={(e) => setEditOrgForm((f) => ({ ...f, jobTitle: e.target.value }))}
              />
            </div>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="edit-org-dept">所属部门</label>
            <CustomSelect
              id="edit-org-dept"
              value={editOrgForm.departmentId}
              onChange={(val) => setEditOrgForm((f) => ({ ...f, departmentId: val }))}
              options={[
                ...(isSuperAdmin ? [{ value: "", label: "未分配部门" }] : []),
                ...assignableDepartments.map((d) => ({ value: String(d.id), label: d.name }))
              ]}
              ariaLabel="所属部门"
            />
          </div>
          {editOrgForm.departmentId ? (
            <div className="field">
              <label className="field-label" htmlFor="edit-org-role">部门角色</label>
              <CustomSelect
                id="edit-org-role"
                value={editOrgForm.deptRole}
                onChange={(val) => setEditOrgForm((f) => ({ ...f, deptRole: val }))}
                options={[
                  { value: "member", label: "普通成员（严格隐私隔离）" },
                  { value: "manager", label: "部门主管（可看本部门全员 & 部门汇总周报）" }
                ]}
                ariaLabel="部门角色"
              />
            </div>
          ) : null}
        </form>
      </Modal>

      {/* Admin Reset Password Modal */}
      <Modal
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={`重置「${resetTarget?.displayName || resetTarget?.username || ""}」的密码`}
        subtitle="重置后该账号在所有设备上的现有登录会立即失效，且下次登录必须修改为强密码"
        width={420}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setResetTarget(null)} disabled={resetBusy}>取消</button>
              <button type="submit" form="admin-reset-pw-form" className="btn btn-primary" disabled={resetBusy || resetPasswordVal.length < 8}>
                {resetBusy ? "重置中…" : "确认重置"}
              </button>
            </div>
          </>
        )}
      >
        <form id="admin-reset-pw-form" onSubmit={submitResetPassword}>
          <div className="field">
            <label className="field-label" htmlFor="admin-reset-pw">临时重置密码（至少 8 位）</label>
            <div className="password-wrap">
              <input
                id="admin-reset-pw"
                type={showResetPw ? "text" : "password"}
                className="field-input"
                autoFocus
                placeholder="输入至少 8 位临时密码"
                value={resetPasswordVal}
                onChange={(e) => setResetPasswordVal(e.target.value)}
              />
              <button type="button" className="password-toggle" aria-label={showResetPw ? "隐藏密码" : "显示密码"} onClick={() => setShowResetPw((v) => !v)}>
                {showResetPw ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
              </button>
            </div>
          </div>
        </form>
      </Modal>
    </div>
  );
}
