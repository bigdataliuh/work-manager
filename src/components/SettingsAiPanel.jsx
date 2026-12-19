import React, { useCallback, useEffect, useState } from "react";
import { getAdminAiConfig, listAdminAiModels, saveAdminAiConfig, testAdminAiConfig } from "../sync.js";
import { Checkbox, CustomSelect, Switch } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";

const FEATURE_LABELS = {
  agent_chat: "工作台智能体",
  parse_input: "智能建任务",
  breakdown: "任务拆解",
  polish_report: "汇报润色",
  extract_meeting: "会议纪要",
  plan_today: "今日排期"
};

export function SettingsAiPanel({ onRefreshAiStatus, onToast }) {
  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [liveModels, setLiveModels] = useState([]);
  const [testResult, setTestResult] = useState(null);

  const [form, setForm] = useState({
    provider: "dashscope",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.7-plus",
    apiKey: "",
    clearApiKey: false,
    enabled: true
  });

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getAdminAiConfig();
      setConfig(res);
      setForm({
        provider: res.provider || "dashscope",
        baseUrl: res.baseUrl || "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: res.model || "qwen3.7-plus",
        apiKey: "",
        clearApiKey: false,
        enabled: res.enabled !== false
      });
    } catch (err) {
      onToast?.(err?.message || "加载 AI 配置失败", "error");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  function handleProviderChange(provider) {
    const preset = config?.presets?.[provider];
    setLiveModels([]);
    setForm((prev) => ({
      ...prev,
      provider,
      baseUrl: provider === "custom" ? (config?.provider === "custom" ? (config.baseUrl || "") : "") : (preset?.baseUrl || ""),
      model: preset?.defaultModel || (provider === "custom" ? "" : prev.model)
    }));
  }

  const isDirty = Boolean(
    config && (
      form.provider !== (config.provider || "dashscope") ||
      (form.provider === "custom" && form.baseUrl.trim() !== (config.baseUrl || "")) ||
      form.model.trim() !== (config.model || "") ||
      form.enabled !== (config.enabled !== false) ||
      Boolean(form.apiKey.trim()) ||
      form.clearApiKey
    )
  );

  async function handleSave(event) {
    event.preventDefault();
    setSaving(true);
    setTestResult(null);
    try {
      const updated = await saveAdminAiConfig({
        provider: form.provider,
        baseUrl: form.baseUrl.trim(),
        model: form.model.trim(),
        apiKey: form.clearApiKey ? undefined : (form.apiKey.trim() || undefined),
        clearApiKey: form.clearApiKey || undefined,
        enabled: form.enabled
      });
      setConfig(updated);
      setForm({
        provider: updated.provider || form.provider,
        baseUrl: updated.baseUrl || form.baseUrl,
        model: updated.model || form.model,
        apiKey: "",
        clearApiKey: false,
        enabled: updated.enabled !== false
      });
      await onRefreshAiStatus?.();
      onToast?.("平台 AI 配置已保存（密钥已加密落库，全员不限次使用）");
    } catch (err) {
      onToast?.(err?.message || "保存 AI 配置失败", "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleFetchLiveModels() {
    if (isDirty) {
      onToast?.("请先保存配置后再拉取当前服务商的实时模型列表", "warning");
      return;
    }
    setFetchingModels(true);
    try {
      const res = await listAdminAiModels();
      const models = Array.isArray(res?.models) ? res.models : [];
      setLiveModels(models);
      onToast?.(models.length ? `已从服务商拉取 ${models.length} 个可用对话模型` : "服务商未返回可用模型列表", models.length ? "success" : "warning");
    } catch (err) {
      onToast?.(err?.message || "拉取线上模型列表失败", "error");
    } finally {
      setFetchingModels(false);
    }
  }

  async function handleTest() {
    if (isDirty) {
      onToast?.("检测到未保存的表单修改，请先点击「保存配置」后再测试连通性", "warning");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testAdminAiConfig();
      setTestResult({ ok: true, message: `模型 ${res.model} 连通成功（响应耗时 ${res.durationMs} ms）` });
      onToast?.("AI 大模型接口连通测试通过！");
    } catch (err) {
      setTestResult({ ok: false, message: err?.message || "连通测试失败" });
      onToast?.(err?.message || "连通测试失败", "error");
    } finally {
      setTesting(false);
    }
  }

  if (loading && !config) {
    return <div className="card" style={{ padding: 32, textAlign: "center", color: "var(--ink-muted)" }}>正在加载 AI 配置…</div>;
  }

  const presetModels = config?.presets?.[form.provider]?.models || [];
  const presetHints = config?.presets?.[form.provider]?.modelHints || {};
  const isCustomProvider = form.provider === "custom";
  const keySourceLabel = config?.keySource === "db"
    ? "数据库加密配置"
    : config?.keySource === "env"
      ? "环境变量兜底"
      : "未配置";

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Sparkles size={15} /> 平台级 AI 大模型配置（全公司共用一个 Key）</div>
          {config?.configured && config?.enabled ? (
            <span className="badge badge-done">已启用 · {config.model}</span>
          ) : (
            <span className="badge badge-hold">未配置 / 已停用</span>
          )}
        </div>
        <form className="card-body" onSubmit={handleSave}>
          <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--surface-subtle)", border: "1px solid var(--border)", fontSize: 12.5, color: "var(--ink-secondary)", marginBottom: 14, lineHeight: 1.6 }}>
            由超级管理员统一配置一份大模型 <strong>API Key</strong>（推荐阿里云百炼 <strong>qwen3.7-plus</strong> 均衡主力、<strong>qwen4-max</strong> 深度推理或 <strong>qwen3.8-flash</strong> 极速响应，亦支持 DeepSeek、Kimi、智谱 GLM 及自定义 HTTPS 接口），全员不设个人使用限额，开箱即用工作台智能体、智能捕获、任务拆解与汇报润色。API Key 使用 AES-256-GCM 加密存储，绝不下发前端。
          </div>

          <div className="toggle-row" style={{ marginBottom: 12 }} onClick={() => setForm((f) => ({ ...f, enabled: !f.enabled }))}>
            <span style={{ fontWeight: 600 }}>开启全员 AI 助手服务</span>
            <Switch checked={form.enabled} onChange={(val) => setForm((f) => ({ ...f, enabled: val }))} ariaLabel="开启全员 AI 助手服务" />
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="ai-provider">模型服务商</label>
              <CustomSelect
                id="ai-provider"
                value={form.provider}
                onChange={handleProviderChange}
                options={Object.entries(config?.presets || {}).map(([key, info]) => ({ value: key, label: info.label }))}
                ariaLabel="模型服务商"
              />
            </div>
            <div className="field">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                <label className="field-label" htmlFor="ai-model" style={{ marginBottom: 0 }}>默认模型</label>
                {config?.configured ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ height: 22, padding: "0 6px", fontSize: 11.5 }}
                    disabled={fetchingModels || isDirty}
                    onClick={handleFetchLiveModels}
                  >
                    <Icon.Refresh size={11} /> {fetchingModels ? "拉取中…" : "拉取线上模型"}
                  </button>
                ) : null}
              </div>
              <input
                id="ai-model"
                className="field-input"
                value={form.model}
                onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                placeholder="如 qwen3.7-plus / qwen4-max / qwen3.8-flash"
              />
              {presetModels.length > 0 ? (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                  {presetModels.map((m) => (
                    <button
                      key={m}
                      type="button"
                      title={presetHints[m] || m}
                      className={`mention-chip ${form.model === m ? "active" : ""}`}
                      style={form.model === m ? { borderColor: "var(--accent)", color: "var(--accent)" } : undefined}
                      onClick={() => setForm((f) => ({ ...f, model: m }))}
                    >
                      {m}{presetHints[m] ? ` · ${presetHints[m].split(" · ")[0]}` : ""}
                    </button>
                  ))}
                </div>
              ) : null}
              {liveModels.length > 0 ? (
                <div style={{ marginTop: 8 }}>
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginBottom: 4 }}>
                    线上实时拉取到的可用模型（点选填入）：
                  </div>
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap", maxHeight: 110, overflowY: "auto" }}>
                    {liveModels.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`mention-chip ${form.model === m ? "active" : ""}`}
                        style={form.model === m ? { borderColor: "var(--accent)", color: "var(--accent)" } : undefined}
                        onClick={() => setForm((f) => ({ ...f, model: m }))}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="ai-baseurl">
              API Base URL（{isCustomProvider ? "仅允许公网 HTTPS 标准接口地址" : "预设服务商自动绑定官方安全地址"}）
            </label>
            <input
              id="ai-baseurl"
              className="field-input"
              disabled={!isCustomProvider}
              value={form.baseUrl}
              onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
              placeholder="https://api.example.com/v1"
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="ai-apikey">
              API Key（来源：{keySourceLabel}{config?.apiKeyMasked ? ` · ${config.apiKeyMasked}` : ""}）
            </label>
            <input
              id="ai-apikey"
              type="password"
              className="field-input"
              autoComplete="new-password"
              disabled={form.clearApiKey}
              value={form.apiKey}
              onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
              placeholder={config?.apiKeyMasked ? "输入新 Key 以覆盖，留空保持当前 Key" : "sk-xxxxxxxxxxxxxxxx"}
            />
            {config?.keySource === "db" ? (
              <div
                style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 6, fontSize: 12, color: "var(--ink-secondary)", cursor: "pointer" }}
                onClick={() => setForm((f) => ({ ...f, clearApiKey: !f.clearApiKey, apiKey: !f.clearApiKey ? "" : f.apiKey }))}
              >
                <Checkbox
                  checked={form.clearApiKey}
                  readOnly
                  ariaLabel="清除数据库已保存的 API Key"
                />
                <span>清除已保存的 API Key</span>
              </div>
            ) : null}
          </div>

          {testResult ? (
            <div
              style={{
                padding: "9px 12px",
                borderRadius: 8,
                marginBottom: 12,
                fontSize: 12.5,
                background: testResult.ok ? "var(--success-soft)" : "var(--danger-soft)",
                color: testResult.ok ? "var(--success-text)" : "var(--danger-text)"
              }}
            >
              {testResult.ok ? "✅ " : "❌ "}{testResult.message}
            </div>
          ) : null}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              <Icon.Check size={14} /> {saving ? "保存中…" : "保存配置"}
            </button>
            <button type="button" className="btn btn-ai" disabled={testing || isDirty || !config?.configured} onClick={handleTest}>
              <Icon.Sparkles size={14} /> {testing ? "测试中…" : "测试模型连通性"}
            </button>
            {isDirty ? (
              <span style={{ fontSize: 12, color: "var(--warn-text)" }}>配置已修改，请先保存再测试连通性</span>
            ) : null}
          </div>
        </form>
      </div>

      {/* 7-day Team Usage Dashboard */}
      {config?.usage7d ? (
        <div className="card">
          <div className="card-header">
            <div className="card-title"><Icon.Sliders size={15} /> 近 7 天全员 AI 使用统计</div>
          </div>
          <div className="card-body">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
              <div className="stat-pill">
                <span className="stat-pill-val tabular accent">{config.usage7d.totalCalls ?? 0}</span>
                <span className="stat-pill-label">总调用次数</span>
              </div>
              <div className="stat-pill">
                <span className="stat-pill-val tabular">{config.usage7d.activeUsers ?? 0}</span>
                <span className="stat-pill-label">活跃使用人数</span>
              </div>
              <div className="stat-pill">
                <span className="stat-pill-val tabular">{Number(config.usage7d.totalTokens || 0).toLocaleString("zh-CN")}</span>
                <span className="stat-pill-label">累计消耗 Tokens</span>
              </div>
            </div>
            {Array.isArray(config.usage7d.byFeature) && config.usage7d.byFeature.length > 0 ? (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 12 }}>
                {config.usage7d.byFeature.map((row) => (
                  <span key={row.feature} className="badge badge-neutral tabular">
                    {FEATURE_LABELS[row.feature] || row.feature}：{row.calls} 次
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
