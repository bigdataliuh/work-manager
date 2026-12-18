import React, { useCallback, useEffect, useState } from "react";
import {
  createDingTalkWebhook,
  deleteDingTalkWebhook,
  listDingTalkWebhooks,
  testDingTalkWebhook,
  updateDingTalkWebhook
} from "../sync.js";
import { Icon } from "./Icons.jsx";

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
    if (!form.name.trim() || !form.webhookUrl.trim() || busy) return;
    const [scopeType, scopeId] = String(form.scopeKey || "personal:0").split(":");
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

  async function handleToggle(wh, field) {
    try {
      await updateDingTalkWebhook(wh.id, { [field]: !wh[field] });
      await refresh();
    } catch (err) {
      onToast?.(err?.message || "更新失败", "error");
    }
  }

  async function handleTest(wh) {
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
              <select
                id="dt-scope"
                className="field-select"
                value={form.scopeKey}
                onChange={(e) => setForm((f) => ({ ...f, scopeKey: e.target.value }))}
              >
                {scopes.map((s) => (
                  <option key={`${s.scopeType}:${s.scopeId}`} value={`${s.scopeType}:${s.scopeId}`}>{s.label}</option>
                ))}
              </select>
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

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8, marginBottom: 12 }}>
            <label className="toggle-row" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }}>
              <span>实时推送 @ 提及与评论</span>
              <input type="checkbox" checked={form.notifyMentions} onChange={(e) => setForm((f) => ({ ...f, notifyMentions: e.target.checked }))} />
            </label>
            <label className="toggle-row" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }}>
              <span>实时推送任务阻塞告警</span>
              <input type="checkbox" checked={form.notifyBlockers} onChange={(e) => setForm((f) => ({ ...f, notifyBlockers: e.target.checked }))} />
            </label>
          </div>

          <div className="field-row">
            <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
              <label className="toggle-row" style={{ padding: 0, border: "none", marginBottom: 8 }}>
                <span style={{ fontWeight: 600 }}>工作日定时推送晨报</span>
                <input type="checkbox" checked={form.morningEnabled} onChange={(e) => setForm((f) => ({ ...f, morningEnabled: e.target.checked }))} />
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>推送时间</span>
                <input
                  type="time"
                  className="field-input"
                  style={{ height: 30, width: 120 }}
                  value={form.morningTime}
                  disabled={!form.morningEnabled}
                  onChange={(e) => setForm((f) => ({ ...f, morningTime: e.target.value }))}
                />
              </div>
            </div>

            <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px" }}>
              <label className="toggle-row" style={{ padding: 0, border: "none", marginBottom: 8 }}>
                <span style={{ fontWeight: 600 }}>每周定时推送周报汇总</span>
                <input type="checkbox" checked={form.weeklyEnabled} onChange={(e) => setForm((f) => ({ ...f, weeklyEnabled: e.target.checked }))} />
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <select
                  className="field-select"
                  style={{ height: 30, width: 86 }}
                  value={form.weeklyDay}
                  disabled={!form.weeklyEnabled}
                  onChange={(e) => setForm((f) => ({ ...f, weeklyDay: Number(e.target.value) }))}
                >
                  {WEEKDAY_LABELS.map((d) => <option key={d.val} value={d.val}>{d.label}</option>)}
                </select>
                <input
                  type="time"
                  className="field-input"
                  style={{ height: 30, width: 110 }}
                  value={form.weeklyTime}
                  disabled={!form.weeklyEnabled}
                  onChange={(e) => setForm((f) => ({ ...f, weeklyTime: e.target.value }))}
                />
              </div>
            </div>
          </div>

          <button type="submit" className="btn btn-primary" disabled={!form.name.trim() || !form.webhookUrl.trim() || busy}>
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
            尚未绑定任何钉钉机器人。绑定后可在「日报 / 周报」一键直推钉钉群，并自动推送 @ 提醒与晨报。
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
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="btn btn-primary btn-sm" disabled={testingId === wh.id} onClick={() => handleTest(wh)}>
                    <Icon.Send size={13} /> {testingId === wh.id ? "发送中…" : "发送测试"}
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleToggle(wh, "isEnabled")}>
                    {wh.isEnabled ? "暂停" : "启用"}
                  </button>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => handleDelete(wh)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
