import React, { useState } from "react";
import { createDepartment, deleteDepartment, updateDepartment } from "../sync.js";
import { CustomSelect } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";

function collectDescendantIds(departments, rootId) {
  const excluded = new Set([Number(rootId)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of departments || []) {
      const id = Number(d.id);
      const pid = d.parentId ? Number(d.parentId) : null;
      if (pid && excluded.has(pid) && !excluded.has(id)) {
        excluded.add(id);
        grew = true;
      }
    }
  }
  return excluded;
}

export function SettingsOrgPanel({ departments = [], onRefreshDepartments, onRefreshUsers, onAskConfirm, onToast }) {
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState("");
  const [editParentId, setEditParentId] = useState("");
  const [editDescription, setEditDescription] = useState("");

  async function handleCreate(event) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await createDepartment({
        name: name.trim(),
        parentId: parentId ? Number(parentId) : null,
        description: description.trim()
      });
      setName("");
      setParentId("");
      setDescription("");
      await onRefreshDepartments?.();
      onToast?.("部门已创建");
    } catch (err) {
      onToast?.(err?.message || "创建部门失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEdit(event, deptId) {
    event.preventDefault();
    if (!editName.trim() || busy) return;
    setBusy(true);
    try {
      await updateDepartment(deptId, {
        name: editName.trim(),
        parentId: editParentId ? Number(editParentId) : null,
        description: editDescription.trim()
      });
      setEditingId(null);
      await onRefreshDepartments?.();
      await onRefreshUsers?.();
      onToast?.("部门已更新");
    } catch (err) {
      onToast?.(err?.message || "更新部门失败", "error");
    } finally {
      setBusy(false);
    }
  }

  function handleDelete(dept) {
    const childCount = departments.filter((d) => Number(d.parentId) === Number(dept.id)).length;
    const details = [
      dept.memberCount ? `当前下属 ${dept.memberCount} 名成员将变为「未分配部门」` : "当前无直属成员",
      childCount ? `${childCount} 个下级子部门将自动提升为一级部门` : "",
      "绑定到该部门的钉钉机器人将自动暂停"
    ].filter(Boolean).join("；");
    onAskConfirm?.({
      title: `删除部门「${dept.name}」`,
      message: `${details}（如果该部门下仍有部门管理员账号，请先在「团队账号」中调整归属）。确认删除？`,
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteDepartment(dept.id);
          await onRefreshDepartments?.();
          await onRefreshUsers?.();
          onToast?.(`已删除部门「${dept.name}」`, "warning");
        } catch (err) {
          onToast?.(err?.message || "删除部门失败", "error");
        }
      }
    });
  }

  const deptNameById = (id) => departments.find((d) => Number(d.id) === Number(id))?.name || "";

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Building size={15} /> 创建公司部门（支持上下级树结构）</div>
        </div>
        <form className="card-body" onSubmit={handleCreate}>
          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="dept-new-name">部门名称</label>
              <input
                id="dept-new-name"
                className="field-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="如：研发中心 / 市场商务部 / 文创设计组"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="dept-new-parent">上级部门（可选）</label>
              <CustomSelect
                id="dept-new-parent"
                value={parentId}
                onChange={setParentId}
                options={[
                  { value: "", label: "一级部门（无上级）" },
                  ...departments.map((d) => ({ value: String(d.id), label: d.name }))
                ]}
                ariaLabel="上级部门"
              />
            </div>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="dept-new-desc">部门职责说明（可选）</label>
            <input
              id="dept-new-desc"
              className="field-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简述部门职责范围"
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>
            <Icon.Plus size={14} /> 新增部门
          </button>
          <div className="field-help">
            严格隔离规则：部门负责人仅可查看本部门及下属子部门成员工作台与汇总周报；跨部门协作请通过左侧「项目空间」建立跨部门项目组。
          </div>
        </form>
      </div>

      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Building size={15} /> 部门架构列表 ({departments.length})</div>
        </div>
        {!departments.length ? (
          <div style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--ink-muted)" }}>
            暂未创建部门，请在上方添加公司组织架构（之后在「团队账号」中为成员分配所属部门与部门负责人）。
          </div>
        ) : (
          <div>
            {departments.map((dept) => {
              const forbiddenParents = editingId === dept.id ? collectDescendantIds(departments, dept.id) : null;
              return (
                <div key={dept.id} className="admin-table-row">
                  {editingId === dept.id ? (
                    <form style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1 }} onSubmit={(e) => handleSaveEdit(e, dept.id)}>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <input className="field-input" style={{ height: 30, flex: 1, minWidth: 140 }} value={editName} autoFocus onChange={(e) => setEditName(e.target.value)} placeholder="部门名称" />
                        <CustomSelect
                          variant="sm"
                          style={{ width: 170 }}
                          value={editParentId}
                          onChange={setEditParentId}
                          options={[
                            { value: "", label: "一级部门" },
                            ...departments.filter((d) => !forbiddenParents.has(Number(d.id))).map((d) => ({ value: String(d.id), label: d.name }))
                          ]}
                          ariaLabel="上级部门"
                        />
                        <button type="submit" className="btn btn-primary btn-sm" style={{ height: 30 }} disabled={busy || !editName.trim()}>保存</button>
                        <button type="button" className="btn btn-ghost btn-sm" style={{ height: 30 }} onClick={() => setEditingId(null)}>取消</button>
                      </div>
                      <input
                        className="field-input"
                        style={{ height: 30, fontSize: 12.5 }}
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                        placeholder="部门职责说明（可选）"
                      />
                    </form>
                  ) : (
                    <>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13.5 }}>{dept.name}</strong>
                          <span className="badge badge-neutral tabular">{dept.memberCount || 0} 人</span>
                          {dept.parentId && deptNameById(dept.parentId) ? <span className="badge badge-neutral">上级：{deptNameById(dept.parentId)}</span> : null}
                        </div>
                        {dept.description ? <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>{dept.description}</div> : null}
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setEditingId(dept.id);
                            setEditName(dept.name);
                            setEditParentId(dept.parentId ? String(dept.parentId) : "");
                            setEditDescription(dept.description || "");
                          }}
                        >
                          编辑
                        </button>
                        <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDelete(dept)}>删除</button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
