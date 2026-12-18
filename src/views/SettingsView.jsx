import React, { useRef, useState } from "react";
import { catColor } from "../data.js";
import { Icon } from "../components/Icons.jsx";
import { Avatar, Modal } from "../components/UI.jsx";

const SHORTCUTS = [
  { keys: "Ctrl / ⌘ + K", label: "打开命令面板 / 全局搜索" },
  { keys: "N", label: "新建任务" },
  { keys: "1 / 2 / 3 / 4", label: "切换核心视图" },
  { keys: "T", label: "跳回今天 / 本周" },
  { keys: "← / →", label: "周历切上一周 / 下一周" },
  { keys: "Ctrl / ⌘ + Z", label: "撤销上一次操作" },
  { keys: "Esc", label: "关闭当前抽屉或弹窗" }
];

export function SettingsView({
  currentUser,
  workspaceUser,
  isAdmin,
  isSuperAdmin,
  adminUsers,
  categories,
  sync,
  backupInfo,
  preferences,
  onChangePassword,
  onCreateAdminUser,
  onToggleUserActive,
  onDeleteAdminUser,
  onResetUserPassword,
  onSwitchWorkspace,
  onMoveCategory,
  onAddCategory,
  onRenameCategory,
  onRemoveCategory,
  onPullFromCloud,
  onExportData,
  onImportFile,
  onRestoreBackup,
  onResetData,
  onLogout
}) {
  const [tab, setTab] = useState("account");
  const [pwForm, setPwForm] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [pwBusy, setPwBusy] = useState(false);

  // Category inline UI states (ZERO window.prompt)
  const [newCatName, setNewCatName] = useState("");
  const [renamingCat, setRenamingCat] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingCat, setDeletingCat] = useState(null);
  const [migrateTarget, setMigrateTarget] = useState("");

  // Admin user forms (ZERO window.prompt)
  const [userSearch, setUserSearch] = useState("");
  const [createForm, setCreateForm] = useState({ username: "", displayName: "", password: "", role: "user", adminLevel: 3 });
  const [resetTarget, setResetTarget] = useState(null);
  const [resetPasswordVal, setResetPasswordVal] = useState("");
  const [resetBusy, setResetBusy] = useState(false);

  const fileRef = useRef(null);

  function canManage(user) {
    return isSuperAdmin || user.role !== "admin";
  }

  function roleLabel(user) {
    if (user.role !== "admin") return "普通成员";
    if (!isSuperAdmin) return "管理员";
    return { 1: "一级管理员", 2: "二级管理员", 3: "三级管理员" }[user.adminLevel] || "三级管理员";
  }

  async function submitPassword(event) {
    event.preventDefault();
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
    const ok = await onCreateAdminUser(createForm);
    if (ok) setCreateForm({ username: "", displayName: "", password: "", role: "user", adminLevel: 3 });
  }

  async function submitResetPassword(event) {
    event.preventDefault();
    if (!resetTarget || resetPasswordVal.length < 8) return;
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

  const tabs = [
    { key: "account", label: "账号与安全", icon: <Icon.Shield size={15} /> },
    { key: "appearance", label: "外观与快捷键", icon: <Icon.Sliders size={15} /> },
    { key: "categories", label: "分类管理", icon: <Icon.Folder size={15} /> },
    ...(isAdmin ? [{ key: "users", label: "团队账号", icon: <Icon.Users size={15} /> }] : []),
    { key: "data", label: "同步与数据", icon: <Icon.Cloud size={15} /> }
  ];

  const filteredAdminUsers = adminUsers.filter((user) => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    return user.username.toLowerCase().includes(q) || String(user.displayName || "").toLowerCase().includes(q);
  });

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
                onClick={() => setTab(item.key)}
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
                  <form className="card-body" onSubmit={submitPassword} style={{ maxWidth: 440 }}>
                    <div className="field">
                      <label className="field-label" htmlFor="pw-current">当前密码</label>
                      <input
                        id="pw-current"
                        type="password"
                        className="field-input"
                        autoComplete="current-password"
                        value={pwForm.currentPassword}
                        onChange={(e) => setPwForm((p) => ({ ...p, currentPassword: e.target.value }))}
                      />
                    </div>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label" htmlFor="pw-new">新密码</label>
                        <input
                          id="pw-new"
                          type="password"
                          className="field-input"
                          autoComplete="new-password"
                          placeholder="至少 8 位"
                          value={pwForm.newPassword}
                          onChange={(e) => setPwForm((p) => ({ ...p, newPassword: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="pw-confirm">确认新密码</label>
                        <input
                          id="pw-confirm"
                          type="password"
                          className="field-input"
                          autoComplete="new-password"
                          placeholder="再次输入"
                          value={pwForm.confirmPassword}
                          onChange={(e) => setPwForm((p) => ({ ...p, confirmPassword: e.target.value }))}
                        />
                      </div>
                    </div>
                    <button type="submit" className="btn btn-primary" disabled={pwBusy || !pwForm.currentPassword || !pwForm.newPassword}>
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
                          <button
                            key={item.key}
                            type="button"
                            className={`segmented-item ${preferences.themeMode === item.key ? "active" : ""}`}
                            onClick={() => preferences.setThemeMode(item.key)}
                          >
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
                        <button
                          type="button"
                          className={`segmented-item ${preferences.density === "comfortable" ? "active" : ""}`}
                          onClick={() => preferences.setDensity("comfortable")}
                        >
                          舒适
                        </button>
                        <button
                          type="button"
                          className={`segmented-item ${preferences.density === "compact" ? "active" : ""}`}
                          onClick={() => preferences.setDensity("compact")}
                        >
                          紧凑
                        </button>
                      </div>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">默认首页</div>
                        <div className="setting-row-desc">每次打开系统时首先展示的视图</div>
                      </div>
                      <div className="segmented">
                        <button
                          type="button"
                          className={`segmented-item ${preferences.homeView === "today" ? "active" : ""}`}
                          onClick={() => preferences.setHomeView("today")}
                        >
                          今日聚焦
                        </button>
                        <button
                          type="button"
                          className={`segmented-item ${preferences.homeView === "week" ? "active" : ""}`}
                          onClick={() => preferences.setHomeView("week")}
                        >
                          周历排期
                        </button>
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
                <div className="card-header"><div className="card-title"><Icon.Folder size={15} /> 任务分类管理</div></div>
                <div className="card-body">
                  <form
                    style={{ display: "flex", gap: 8, marginBottom: 14 }}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!newCatName.trim()) return;
                      if (onAddCategory(newCatName.trim())) setNewCatName("");
                    }}
                  >
                    <input
                      className="field-input"
                      placeholder="输入新分类名称…"
                      value={newCatName}
                      onChange={(e) => setNewCatName(e.target.value)}
                    />
                    <button type="submit" className="btn btn-primary" disabled={!newCatName.trim()}>
                      <Icon.Plus size={14} /> 新增分类
                    </button>
                  </form>

                  <div style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-sm)", overflow: "hidden" }}>
                    {categories.map((category, index) => (
                      <div key={category} className="admin-table-row">
                        {renamingCat === category ? (
                          <form
                            style={{ display: "flex", gap: 6, flex: 1 }}
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (onRenameCategory(category, renameDraft.trim())) setRenamingCat(null);
                            }}
                          >
                            <input
                              className="field-input"
                              style={{ height: 30, padding: "0 8px" }}
                              value={renameDraft}
                              autoFocus
                              onChange={(e) => setRenameDraft(e.target.value)}
                            />
                            <button type="submit" className="btn btn-primary btn-sm">保存</button>
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRenamingCat(null)}>取消</button>
                          </form>
                        ) : (
                          <>
                            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                              <span className="pill-dot" style={{ background: catColor(category) }} />
                              <span>{category}</span>
                            </div>
                            <div style={{ display: "flex", gap: 6 }}>
                              <button type="button" className="btn btn-secondary btn-sm" disabled={index === 0} onClick={() => onMoveCategory(category, -1)}>上移</button>
                              <button type="button" className="btn btn-secondary btn-sm" disabled={index === categories.length - 1} onClick={() => onMoveCategory(category, 1)}>下移</button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  setRenamingCat(category);
                                  setRenameDraft(category);
                                }}
                              >
                                重命名
                              </button>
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
                    ))}
                  </div>
                </div>
              </div>
            ) : null}

            {tab === "users" && isAdmin ? (
              <>
                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Plus size={15} /> 创建团队成员账号</div></div>
                  <form className="card-body" onSubmit={submitCreateUser}>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-name">登录账号</label>
                        <input
                          id="new-u-name"
                          className="field-input"
                          placeholder="如 zhangsan（字母/数字）"
                          value={createForm.username}
                          onChange={(e) => setCreateForm((c) => ({ ...c, username: e.target.value }))}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-display">显示姓名</label>
                        <input
                          id="new-u-display"
                          className="field-input"
                          placeholder="如 张三"
                          value={createForm.displayName}
                          onChange={(e) => setCreateForm((c) => ({ ...c, displayName: e.target.value }))}
                        />
                      </div>
                    </div>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label" htmlFor="new-u-pass">初始密码</label>
                        <input
                          id="new-u-pass"
                          type="password"
                          className="field-input"
                          placeholder="至少 8 位"
                          value={createForm.password}
                          onChange={(e) => setCreateForm((c) => ({ ...c, password: e.target.value }))}
                        />
                      </div>
                      {isSuperAdmin ? (
                        <div className="field">
                          <label className="field-label" htmlFor="new-u-role">权限角色</label>
                          <div style={{ display: "flex", gap: 8 }}>
                            <select
                              id="new-u-role"
                              className="field-select"
                              value={createForm.role}
                              onChange={(e) => setCreateForm((c) => ({ ...c, role: e.target.value }))}
                            >
                              <option value="user">普通成员</option>
                              <option value="admin">管理员</option>
                            </select>
                            {createForm.role === "admin" ? (
                              <select
                                className="field-select"
                                aria-label="管理员级别"
                                value={createForm.adminLevel}
                                onChange={(e) => setCreateForm((c) => ({ ...c, adminLevel: Number(e.target.value) }))}
                              >
                                <option value={1}>一级</option>
                                <option value={2}>二级</option>
                                <option value={3}>三级</option>
                              </select>
                            ) : null}
                          </div>
                        </div>
                      ) : <div />}
                    </div>
                    <button type="submit" className="btn btn-primary" disabled={!createForm.username.trim() || createForm.password.length < 8}>
                      创建账号
                    </button>
                  </form>
                </div>

                <div className="card">
                  <div className="card-header">
                    <div className="card-title"><Icon.Users size={15} /> 账号列表 ({adminUsers.length})</div>
                    <div className="search-box">
                      <Icon.Search size={14} className="search-box-icon" />
                      <input value={userSearch} onChange={(e) => setUserSearch(e.target.value)} placeholder="搜索账号或姓名…" />
                    </div>
                  </div>
                  <div>
                    {filteredAdminUsers.map((user) => (
                      <div key={user.id} className="admin-table-row">
                        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                          <Avatar name={user.displayName || user.username} seed={user.username} size={32} />
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                              {user.displayName || user.username}
                              {!user.isActive ? <span className="badge badge-hold" style={{ marginLeft: 6 }}>已停用</span> : null}
                            </div>
                            <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                              @{user.username} · {roleLabel(user)}
                            </div>
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onSwitchWorkspace(user)}>工作台</button>
                          {canManage(user) ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  setResetTarget(user);
                                  setResetPasswordVal("");
                                }}
                              >
                                重置密码
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={user.id === currentUser.id}
                                onClick={() => onToggleUserActive(user)}
                              >
                                {user.isActive ? "停用" : "启用"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={user.id === currentUser.id}
                                onClick={() => onDeleteAdminUser(user)}
                              >
                                删除
                              </button>
                            </>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : null}

            {tab === "data" ? (
              <>
                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Cloud size={15} /> 云端同步状态</div></div>
                  <div className="card-body">
                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">当前工作台：{workspaceUser?.displayName || workspaceUser?.username}</div>
                        <div className="setting-row-desc">
                          状态：{{ ok: "已与服务端实时同步", syncing: "正在同步…", pending: "等待同步…", loading: "正在加载…", error: sync.errorMessage || "同步异常", conflict: "检测到版本冲突" }[sync.status] || "同步中"}
                        </div>
                      </div>
                      <button type="button" className="btn btn-secondary" onClick={onPullFromCloud}>
                        <Icon.Refresh size={14} /> 从服务端强制刷新
                      </button>
                    </div>
                  </div>
                </div>

                <div className="card">
                  <div className="card-header"><div className="card-title"><Icon.Download size={15} /> 导入导出与本地安全备份</div></div>
                  <div className="card-body">
                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">JSON 数据导出 / 导入</div>
                        <div className="setting-row-desc">随时导出完整个人数据作为离线归档；导入前会自动保留一份本机备份</div>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="btn btn-secondary" onClick={onExportData}><Icon.Download size={14} /> 导出</button>
                        <button type="button" className="btn btn-secondary" onClick={() => fileRef.current?.click()}><Icon.Upload size={14} /> 导入</button>
                        <input ref={fileRef} type="file" accept=".json" style={{ display: "none" }} onChange={onImportFile} />
                      </div>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title">最近本机自动备份</div>
                        <div className="setting-row-desc">
                          {backupInfo
                            ? `${new Date(backupInfo.savedAt).toLocaleString("zh-CN")} · ${backupInfo.reason}`
                            : "当前工作台暂无本机备份"}
                        </div>
                      </div>
                      <button type="button" className="btn btn-secondary" disabled={!backupInfo} onClick={onRestoreBackup}>
                        <Icon.RotateCcw size={14} /> 恢复备份
                      </button>
                    </div>

                    <div className="setting-row">
                      <div>
                        <div className="setting-row-title" style={{ color: "var(--danger-text)" }}>清空当前工作台</div>
                        <div className="setting-row-desc">清空所有活跃任务与归档记录（执行前会自动留存一份本机备份）</div>
                      </div>
                      <button type="button" className="btn btn-danger" onClick={onResetData}>
                        <Icon.Trash size={14} /> 重置数据
                      </button>
                    </div>
                  </div>
                </div>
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
        subtitle="原属于该分类的任务会安全迁移到目标分类，不会丢失"
        width={420}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setDeletingCat(null)}>取消</button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={!migrateTarget}
                onClick={() => {
                  onRemoveCategory(deletingCat, migrateTarget);
                  setDeletingCat(null);
                }}
              >
                确认迁移并删除
              </button>
            </div>
          </>
        )}
      >
        <div className="field">
          <label className="field-label" htmlFor="migrate-target-select">将已有任务迁移到</label>
          <select
            id="migrate-target-select"
            className="field-select"
            value={migrateTarget}
            onChange={(e) => setMigrateTarget(e.target.value)}
          >
            {categories.filter((c) => c !== deletingCat).map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
      </Modal>

      {/* Admin Reset Password Modal */}
      <Modal
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={`重置「${resetTarget?.displayName || resetTarget?.username || ""}」的密码`}
        subtitle="重置后该账号在所有设备上的现有登录会立即失效"
        width={400}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => setResetTarget(null)} disabled={resetBusy}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={resetBusy || resetPasswordVal.length < 8}
                onClick={submitResetPassword}
              >
                {resetBusy ? "重置中…" : "确认重置"}
              </button>
            </div>
          </>
        )}
      >
        <form onSubmit={submitResetPassword}>
          <div className="field">
            <label className="field-label" htmlFor="admin-reset-pw">新密码（至少 8 位）</label>
            <input
              id="admin-reset-pw"
              type="password"
              className="field-input"
              autoFocus
              placeholder="输入新密码"
              value={resetPasswordVal}
              onChange={(e) => setResetPasswordVal(e.target.value)}
            />
          </div>
        </form>
      </Modal>
    </div>
  );
}
