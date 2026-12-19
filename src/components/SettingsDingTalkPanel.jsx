import React, { useCallback, useEffect, useState } from "react";
import {
  createDingTalkWebhook,
  deleteDingTalkWebhook,
  listDingTalkWebhooks,
  testDingTalkWebhook,
  updateDingTalkWebhook
} from "../sync.js";
import { Checkbox, CustomSelect, CustomTimePicker, Switch } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";
import { Modal } from "./UI.jsx";

const WEEKDAY_LABELS = [
  { val: 1, label: "周一" },
  { val: 2, label: "周二" },
  { val: 3, label: "周三" },
  { val: 4, label: "周四" },
  { val: 5, label: "周五" },
  { val: 6, label: "周六" },
  { val: 7, label: "周日" }
];

export function SettingsDingTalkPanel({ onAskConfirm, onToast }) {
  const [webhooks, setWebhooks] = useState([]);
  const [scopes, setScopes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState(null);
  const [togglingId, setTogglingId] = useState(null);

  // Edit Webhook Modal
  const [editingWh, setEditingWh] = useState(null);
  const [editForm, setEditForm] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const [form, setForm] = useState({
    scopeKey: "",
    name: "",
    webhookUrl: "",
    secret: "",
    keyword: "",
    notifyMentions: true,
    notifyBlockers: true,
    morningEnabled: true,
    morningTime: "09:00",
    weeklyEnabled: true,
    weeklyDay: 5,
    weeklyTime: "16:30"
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listDingTalkWebhooks();
      const scopeList = res.scopes || [];
      setWebhooks(res.webhooks || []);
      setScopes(scopeList);
      setForm((prev) => ({
        ...prev,
        scopeKey: prev.scopeKey || (scopeList[0] ? `${scopeList[0].scopeType}:${scopeList[0].scopeId}` : "")
      }));
    } catch (err) {
      onToast?.(err?.message || "加载钉钉机器人配置失败", "error");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function handleCreate(event) {
    event.preventDefault();
    if (!form.scopeKey || !form.name.trim() || !form.webhookUrl.trim() || busy) return;
    const [scopeType, scopeId] = String(form.scopeKey).split(":");
    setBusy(true);
    try {
      await createDingTalkWebhook({
        scopeType,
        scopeId: Number(scopeId || 0),
        name: form.name.trim(),
        webhookUrl: form.webhookUrl.trim(),
        secret: form.secret.trim(),
        keyword: form.keyword.trim(),
        notifyMentions: form.notifyMentions,
        notifyBlockers: form.notifyBlockers,
        morningEnabled: form.morningEnabled,
        morningTime: form.morningTime,
        weeklyEnabled: form.weeklyEnabled,
        weeklyDay: Number(form.weeklyDay),
        weeklyTime: form.weeklyTime
      });
      setForm((prev) => ({ ...prev, name: "", webhookUrl: "", secret: "", keyword: "" }));
      await refresh();
      onToast?.("钉钉群机器人已添加，点击「发送测试」验证连通性");
    } catch (err) {
      onToast?.(err?.message || "添加失败", "error");
    } finally {
      setBusy(false);
    }
  }

  function openEditModal(wh) {
    setEditingWh(wh);
    setEditForm({
      name: wh.name || "",
      webhookUrl: "",
      secret: "",
      clearSecret: false,
      keyword: wh.keyword || "",
      isEnabled: Boolean(wh.isEnabled),
      notifyMentions: Boolean(wh.notifyMentions),
      notifyBlockers: Boolean(wh.notifyBlockers),
      morningEnabled: Boolean(wh.morningEnabled),
      morningTime: wh.morningTime || "09:00",
      weeklyEnabled: Boolean(wh.weeklyEnabled),
      weeklyDay: Number(wh.weeklyDay || 5),
      weeklyTime: wh.weeklyTime || "16:30"
    });
  }

  async function handleSaveEdit(event) {
    event?.preventDefault();
    if (!editingWh || !editForm?.name?.trim() || savingEdit) return;
    setSavingEdit(true);
    try {
      const payload = {
        name: editForm.name.trim(),
        keyword: editForm.keyword.trim(),
        isEnabled: editForm.isEnabled,
        notifyMentions: editForm.notifyMentions,
        notifyBlockers: editForm.notifyBlockers,
        morningEnabled: editForm.morningEnabled,
        morningTime: editForm.morningTime,
        weeklyEnabled: editForm.weeklyEnabled,
        weeklyDay: Number(editForm.weeklyDay),
        weeklyTime: editForm.weeklyTime
      };
      if (editForm.webhookUrl.trim()) payload.webhookUrl = editForm.webhookUrl.trim();
      if (editForm.clearSecret) payload.secret = "";
      else if (editForm.secret.trim()) payload.secret = editForm.secret.trim();

      await updateDingTalkWebhook(editingWh.id, payload);
      setEditingWh(null);
      setEditForm(null);
      await refresh();
      onToast?.("钉钉机器人配置已更新");
    } catch (err) {
      onToast?.(err?.message || "更新失败", "error");
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleToggle(wh, field) {
    if (togglingId === wh.id) return;
    setTogglingId(wh.id);
    try {
      await updateDingTalkWebhook(wh.id, { [field]: !wh[field] });
      await refresh();
      onToast?.(wh[field] ? "已暂停该机器人推送" : "已启用该机器人推送");
    } catch (err) {
      onToast?.(err?.message || "更新失败", "error");
    } finally {
      setTogglingId(null);
    }
  }

  async function handleTest(wh) {
    if (testingId === wh.id) return;
    setTestingId(wh.id);
    try {
      await testDingTalkWebhook(wh.id);
      onToast?.(`测试消息已成功发送到「${wh.name}」`);
    } catch (err) {
      onToast?.(err?.message || "测试发送失败", "error");
    } finally {
      setTestingId(null);
    }
  }

  function handleDelete(wh) {
    onAskConfirm?.({
      title: `删除钉钉机器人「${wh.name}」`,
      message: "删除后将不再向该钉钉群推送消息。确认删除？",
      confirmLabel: "确认删除",
      confirmTone: "danger",
      onConfirm: async () => {
        try {
          await deleteDingTalkWebhook(wh.id);
          await refresh();
          onToast?.("已删除钉钉机器人", "warning");
        } catch (err) {
          onToast?.(err?.message || "删除失败", "error");
        }
      }
    });
  }

  const scopeLabel = (wh) => {
    const found = scopes.find((s) => s.scopeType === wh.scopeType && Number(s.scopeId) === Number(wh.scopeId));
    if (found) return found.label;
    return { personal: "个人专属群", department: "部门群", project: "项目群", company: "全公司群" }[wh.scopeType] || wh.scopeType;
  };

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Send size={15} /> 添加钉钉群自定义机器人</div>
        </div>
        <form className="card-body" onSubmit={handleCreate}>
          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="dt-scope">绑定范围（遵循部门与项目组隔离）</label>
              <CustomSelect
                id="dt-scope"
                value={form.scopeKey}
                onChange={(val) => setForm((f) => ({ ...f, scopeKey: val }))}
                options={scopes.map((s) => ({ value: `${s.scopeType}:${s.scopeId}`, label: s.label }))}
                placeholder="请选择绑定范围…"
                ariaLabel="绑定范围"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="dt-name">机器人显示名称</label>
              <input
                id="dt-name"
                className="field-input"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="如：研发部日常播报群 / 朝天宫项目群"
              />
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="dt-url">Webhook 地址（钉钉群设置 → 智能群助手 → 添加自定义机器人）</label>
            <input
              id="dt-url"
              className="field-input"
              value={form.webhookUrl}
              onChange={(e) => setForm((f) => ({ ...f, webhookUrl: e.target.value }))}
              placeholder="https://oapi.dingtalk.com/robot/send?access_token=..."
            />
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="dt-secret">加签密钥 Secret（推荐，以 SEC 开头）</label>
              <input
                id="dt-secret"
                type="password"
                className="field-input"
                value={form.secret}
                onChange={(e) => setForm((f) => ({ ...f, secret: e.target.value }))}
                placeholder="SECxxxx（加密存储于服务端）"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="dt-kw">或自定义关键词（未用加签时填写）</label>
              <input
                id="dt-kw"
                className="field-input"
                value={form.keyword}
                onChange={(e) => setForm((f) => ({ ...f, keyword: e.target.value }))}
                placeholder="如：工作台"
              />
            </div>
          </div>
          {!form.secret.trim() && !form.keyword.trim() ? (
            <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: -6, marginBottom: 10 }}>
              提示：钉钉要求至少启用一种安全设置，建议填写加签密钥 Secret 或自定义关键词。
            </div>
          ) : null}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8, marginBottom: 12 }}>
            <div className="toggle-row" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }} onClick={() => setForm((f) => ({ ...f, notifyMentions: !f.notifyMentions }))}>
              <span>实时推送 @ 提及与评论</span>
              <Switch checked={form.notifyMentions} onChange={(val) => setForm((f) => ({ ...f, notifyMentions: val }))} ariaLabel="实时推送 @ 提及与评论" />
            </div>
            <div className="toggle-row" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }} onClick={() => setForm((f) => ({ ...f, notifyBlockers: !f.notifyBlockers }))}>
              <span>实时推送任务阻塞告警</span>
              <Switch checked={form.notifyBlockers} onChange={(val) => setForm((f) => ({ ...f, notifyBlockers: val }))} ariaLabel="实时推送任务阻塞告警" />
            </div>
          </div>

          <div className="field-row">
            <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
              <div className="toggle-row" style={{ padding: 0, border: "none", marginBottom: 8 }} onClick={() => setForm((f) => ({ ...f, morningEnabled: !f.morningEnabled }))}>
                <span style={{ fontWeight: 600 }}>工作日定时推送晨报</span>
                <Switch checked={form.morningEnabled} onChange={(val) => setForm((f) => ({ ...f, morningEnabled: val }))} ariaLabel="工作日定时推送晨报" />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>推送时间（北京时间）</span>
                <CustomTimePicker
                  variant="sm"
                  style={{ width: 112 }}
                  value={form.morningTime}
                  disabled={!form.morningEnabled}
                  onChange={(val) => setForm((f) => ({ ...f, morningTime: val }))}
                  ariaLabel="晨报推送时间"
                />
              </div>
            </div>

            <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
              <div className="toggle-row" style={{ padding: 0, border: "none", marginBottom: 8 }} onClick={() => setForm((f) => ({ ...f, weeklyEnabled: !f.weeklyEnabled }))}>
                <span style={{ fontWeight: 600 }}>每周定时推送周报汇总</span>
                <Switch checked={form.weeklyEnabled} onChange={(val) => setForm((f) => ({ ...f, weeklyEnabled: val }))} ariaLabel="每周定时推送周报汇总" />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <CustomSelect
                  variant="sm"
                  style={{ width: 94 }}
                  value={String(form.weeklyDay)}
                  disabled={!form.weeklyEnabled}
                  onChange={(val) => setForm((f) => ({ ...f, weeklyDay: Number(val) }))}
                  options={WEEKDAY_LABELS.map((d) => ({ value: String(d.val), label: d.label }))}
                  ariaLabel="周报推送星期"
                />
                <CustomTimePicker
                  variant="sm"
                  style={{ width: 112 }}
                  value={form.weeklyTime}
                  disabled={!form.weeklyEnabled}
                  onChange={(val) => setForm((f) => ({ ...f, weeklyTime: val }))}
                  ariaLabel="周报推送时间"
                />
              </div>
            </div>
          </div>

          <button type="submit" className="btn btn-primary" disabled={!form.scopeKey || !form.name.trim() || !form.webhookUrl.trim() || busy}>
            <Icon.Plus size={14} /> {busy ? "保存中…" : "保存钉钉机器人"}
          </button>
        </form>
      </div>

      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Bell size={15} /> 已配置的钉钉机器人 ({webhooks.length})</div>
        </div>
        {loading ? (
          <div style={{ padding: 24, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>正在加载…</div>
        ) : !webhooks.length ? (
          <div style={{ padding: 28, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
            尚未绑定任何钉钉机器人。绑定后可在「工作汇报」一键直推钉钉群，并自动推送 @ 提醒与晨报。
          </div>
        ) : (
          <div>
            {webhooks.map((wh) => (
              <div key={wh.id} className="admin-table-row" style={{ alignItems: "flex-start" }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5 }}>{wh.name}</strong>
                    <span className="badge badge-active">{scopeLabel(wh)}</span>
                    {!wh.isEnabled ? <span className="badge badge-hold">已暂停</span> : null}
                    {wh.hasSecret ? <span className="badge badge-done">已加签</span> : null}
                    {wh.keyword ? <span className="badge badge-neutral">词：{wh.keyword}</span> : null}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 4 }}>
                    {wh.webhookUrlMasked}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--ink-secondary)", marginTop: 4, display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <span>@提醒：{wh.notifyMentions ? "开" : "关"}</span>
                    <span>阻塞告警：{wh.notifyBlockers ? "开" : "关"}</span>
                    <span>晨报：{wh.morningEnabled ? `工作日 ${wh.morningTime}` : "关"}</span>
                    <span>周报：{wh.weeklyEnabled ? `${WEEKDAY_LABELS.find((d) => d.val === wh.weeklyDay)?.label || "周五"} ${wh.weeklyTime}` : "关"}</span>
                  </div>
                  {(wh.lastMorningDate || wh.lastWeeklyDate) ? (
                    <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 3 }} className="tabular">
                      {wh.lastMorningDate ? `最近晨报：${wh.lastMorningDate}` : ""}
                      {wh.lastMorningDate && wh.lastWeeklyDate ? " · " : ""}
                      {wh.lastWeeklyDate ? `最近周报：${wh.lastWeeklyDate}` : ""}
                    </div>
                  ) : null}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="btn btn-primary btn-sm" disabled={testingId === wh.id} onClick={() => handleTest(wh)}>
                    <Icon.Send size={13} /> {testingId === wh.id ? "发送中…" : "发送测试"}
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditModal(wh)}>
                    <Icon.Edit size={13} /> 编辑
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={togglingId === wh.id} onClick={() => handleToggle(wh, "isEnabled")}>
                    {togglingId === wh.id ? "处理中…" : (wh.isEnabled ? "暂停" : "启用")}
                  </button>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDelete(wh)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Edit Webhook Modal */}
      <Modal
        open={Boolean(editingWh && editForm)}
        onClose={() => { setEditingWh(null); setEditForm(null); }}
        title={`编辑钉钉机器人「${editingWh?.name || ""}」`}
        subtitle={editingWh ? `范围：${scopeLabel(editingWh)} · 留空地址或密钥表示保持原配置不变` : ""}
        width={520}
        footer={(
          <>
            <span />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => { setEditingWh(null); setEditForm(null); }}>取消</button>
              <button type="submit" form="dt-edit-form" className="btn btn-primary" disabled={!editForm?.name?.trim() || savingEdit}>
                {savingEdit ? "保存中…" : "保存修改"}
              </button>
            </div>
          </>
        )}
      >
        {editForm ? (
          <form id="dt-edit-form" onSubmit={handleSaveEdit}>
            <div className="field">
              <label className="field-label" htmlFor="dt-edit-name">机器人显示名称</label>
              <input
                id="dt-edit-name"
                className="field-input"
                value={editForm.name}
                onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="dt-edit-url">
                更换 Webhook 地址（可选；当前：{editingWh?.webhookUrlMasked}）
              </label>
              <input
                id="dt-edit-url"
                className="field-input"
                value={editForm.webhookUrl}
                onChange={(e) => setEditForm((f) => ({ ...f, webhookUrl: e.target.value }))}
                placeholder="留空保持当前地址不变"
              />
            </div>
            <div className="field-row">
              <div className="field">
                <label className="field-label" htmlFor="dt-edit-secret">
                  加签密钥 Secret（{editingWh?.hasSecret ? "已配置，留空不变" : "未配置"}）
                </label>
                <input
                  id="dt-edit-secret"
                  type="password"
                  className="field-input"
                  disabled={editForm.clearSecret}
                  value={editForm.secret}
                  onChange={(e) => setEditForm((f) => ({ ...f, secret: e.target.value }))}
                  placeholder="输入新 SECxxxx 覆盖"
                />
                {editingWh?.hasSecret ? (
                  <div
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 6, fontSize: 12, color: "var(--ink-secondary)", cursor: "pointer" }}
                    onClick={() => setEditForm((f) => ({ ...f, clearSecret: !f.clearSecret, secret: !f.clearSecret ? "" : f.secret }))}
                  >
                    <Checkbox
                      checked={editForm.clearSecret}
                      readOnly
                      ariaLabel="清除加签密钥"
                    />
                    <span>清除已存加签密钥</span>
                  </div>
                ) : null}
              </div>
              <div className="field">
                <label className="field-label" htmlFor="dt-edit-kw">自定义关键词</label>
                <input
                  id="dt-edit-kw"
                  className="field-input"
                  value={editForm.keyword}
                  onChange={(e) => setEditForm((f) => ({ ...f, keyword: e.target.value }))}
                  placeholder="如：工作台"
                />
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 12 }}>
              <div className="toggle-row" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }} onClick={() => setEditForm((f) => ({ ...f, notifyMentions: !f.notifyMentions }))}>
                <span>@ 提及与评论</span>
                <Switch checked={editForm.notifyMentions} onChange={(val) => setEditForm((f) => ({ ...f, notifyMentions: val }))} ariaLabel="@提及推送" />
              </div>
              <div className="toggle-row" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }} onClick={() => setEditForm((f) => ({ ...f, notifyBlockers: !f.notifyBlockers }))}>
                <span>任务阻塞告警</span>
                <Switch checked={editForm.notifyBlockers} onChange={(val) => setEditForm((f) => ({ ...f, notifyBlockers: val }))} ariaLabel="阻塞告警" />
              </div>
            </div>

            <div className="field-row">
              <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
                <div className="toggle-row" style={{ padding: 0, border: "none", marginBottom: 8 }} onClick={() => setEditForm((f) => ({ ...f, morningEnabled: !f.morningEnabled }))}>
                  <span style={{ fontWeight: 600 }}>工作日晨报</span>
                  <Switch checked={editForm.morningEnabled} onChange={(val) => setEditForm((f) => ({ ...f, morningEnabled: val }))} ariaLabel="工作日晨报" />
                </div>
                <CustomTimePicker
                  variant="sm"
                  style={{ width: 112 }}
                  value={editForm.morningTime}
                  disabled={!editForm.morningEnabled}
                  onChange={(val) => setEditForm((f) => ({ ...f, morningTime: val }))}
                  ariaLabel="晨报推送时间"
                />
              </div>

              <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
                <div className="toggle-row" style={{ padding: 0, border: "none", marginBottom: 8 }} onClick={() => setEditForm((f) => ({ ...f, weeklyEnabled: !f.weeklyEnabled }))}>
                  <span style={{ fontWeight: 600 }}>每周周报汇总</span>
                  <Switch checked={editForm.weeklyEnabled} onChange={(val) => setEditForm((f) => ({ ...f, weeklyEnabled: val }))} ariaLabel="每周周报汇总" />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <CustomSelect
                    variant="sm"
                    style={{ width: 88 }}
                    value={String(editForm.weeklyDay)}
                    disabled={!editForm.weeklyEnabled}
                    onChange={(val) => setEditForm((f) => ({ ...f, weeklyDay: Number(val) }))}
                    options={WEEKDAY_LABELS.map((d) => ({ value: String(d.val), label: d.label }))}
                    ariaLabel="周报星期"
                  />
                  <CustomTimePicker
                    variant="sm"
                    style={{ width: 108 }}
                    value={editForm.weeklyTime}
                    disabled={!editForm.weeklyEnabled}
                    onChange={(val) => setEditForm((f) => ({ ...f, weeklyTime: val }))}
                    ariaLabel="周报时间"
                  />
                </div>
              </div>
            </div>
          </form>
        ) : null}
      </Modal>
    </>
  );
}
