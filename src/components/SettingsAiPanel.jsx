import React, { useCallback, useEffect, useState } from "react";
import {
  getAdminAiConfig,
  getAdminKbConfig,
  listAdminAiModels,
  saveAdminAiConfig,
  saveAdminKbConfig,
  testAdminAiConfig,
  testAdminKbConfig
} from "../sync.js";
import { Checkbox, CustomSelect, Switch } from "./FormControls.jsx";
import { Icon } from "./Icons.jsx";

const BAILIAN_PRESET_IDS = {
  endpoint: "bailian.cn-beijing.aliyuncs.com",
  workspaceId: "llm-w2yksw8kbujgc7td",
  indexId: "n7jruzmr9l",
  categoryId: "cate_8482dfdc571b42e88f983e34caa6709a_10025326"
};

const FEATURE_LABELS = {
  agent_chat: "工作台智能体",
  agent_compact: "长对话记忆压缩",
  agent_title: "会话标题提炼",
  polish_report: "汇报润色",
  polish_report_table: "表格汇报提炼",
  breakdown: "任务拆解",
  agent_file_parse: "临时附件解析",
  test: "连通性测试",
  parse_input: "智能建任务",
  extract_meeting: "会议纪要",
  plan_today: "今日排期"
};

export function SettingsAiPanel({ onRefreshAiStatus, onToast }) {
  const [config, setConfig] = useState(null);
  const [kbConfig, setKbConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [liveModels, setLiveModels] = useState([]);
  const [testResult, setTestResult] = useState(null);

  const [kbSaving, setKbSaving] = useState(false);
  const [kbTesting, setKbTesting] = useState(false);
  const [kbTestResult, setKbTestResult] = useState(null);

  const [form, setForm] = useState({
    provider: "dashscope",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.7-plus",
    fastModel: "",
    apiKey: "",
    clearApiKey: false,
    enabled: true
  });

  const [kbForm, setKbForm] = useState({
    enabled: true,
    endpoint: BAILIAN_PRESET_IDS.endpoint,
    workspaceId: "",
    indexId: "",
    categoryId: "default",
    accessKeyId: "",
    accessKeySecret: "",
    clearAccessKey: false
  });

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const [res, kbRes] = await Promise.all([
        getAdminAiConfig(),
        getAdminKbConfig().catch(() => null)
      ]);
      setConfig(res);
      setForm({
        provider: res.provider || "dashscope",
        baseUrl: res.baseUrl || "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: res.model || "qwen3.7-plus",
        fastModel: res.fastModel || "",
        apiKey: "",
        clearApiKey: false,
        enabled: res.enabled !== false
      });
      if (kbRes) {
        setKbConfig(kbRes);
        setKbForm({
          enabled: kbRes.enabled !== false,
          endpoint: kbRes.endpoint || BAILIAN_PRESET_IDS.endpoint,
          workspaceId: kbRes.workspaceId || "",
          indexId: kbRes.indexId || "",
          categoryId: kbRes.categoryId || "default",
          accessKeyId: "",
          accessKeySecret: "",
          clearAccessKey: false
        });
      }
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
      model: preset?.defaultModel || (provider === "custom" ? "" : prev.model),
      fastModel: provider === config?.provider ? (config?.fastModel || "") : (preset?.defaultFastModel || "")
    }));
  }

  const isDirty = Boolean(
    config && (
      form.provider !== (config.provider || "dashscope") ||
      (form.provider === "custom" && form.baseUrl.trim() !== (config.baseUrl || "")) ||
      form.model.trim() !== (config.model || "") ||
      form.fastModel.trim() !== (config.fastModel || "") ||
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
        fastModel: form.fastModel.trim(),
        apiKey: form.clearApiKey ? undefined : (form.apiKey.trim() || undefined),
        clearApiKey: form.clearApiKey || undefined,
        enabled: form.enabled
      });
      setConfig(updated);
      setForm({
        provider: updated.provider || form.provider,
        baseUrl: updated.baseUrl || form.baseUrl,
        model: updated.model || form.model,
        fastModel: updated.fastModel || "",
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

  const kbIsDirty = Boolean(
    kbConfig && (
      kbForm.enabled !== (kbConfig.enabled !== false) ||
      kbForm.endpoint.trim() !== (kbConfig.endpoint || BAILIAN_PRESET_IDS.endpoint) ||
      kbForm.workspaceId.trim() !== (kbConfig.workspaceId || "") ||
      kbForm.indexId.trim() !== (kbConfig.indexId || "") ||
      kbForm.categoryId.trim() !== (kbConfig.categoryId || "default") ||
      Boolean(kbForm.accessKeyId.trim()) ||
      Boolean(kbForm.accessKeySecret.trim()) ||
      kbForm.clearAccessKey
    )
  );

  async function handleSaveKb(event) {
    event.preventDefault();
    setKbSaving(true);
    setKbTestResult(null);
    try {
      const updated = await saveAdminKbConfig({
        enabled: kbForm.enabled,
        endpoint: kbForm.endpoint.trim() || BAILIAN_PRESET_IDS.endpoint,
        workspaceId: kbForm.workspaceId.trim(),
        indexId: kbForm.indexId.trim(),
        categoryId: kbForm.categoryId.trim() || "default",
        accessKeyId: kbForm.clearAccessKey ? undefined : (kbForm.accessKeyId.trim() || undefined),
        accessKeySecret: kbForm.clearAccessKey ? undefined : (kbForm.accessKeySecret.trim() || undefined),
        clearAccessKey: kbForm.clearAccessKey || undefined
      });
      setKbConfig(updated);
      setKbForm({
        enabled: updated.enabled !== false,
        endpoint: updated.endpoint || BAILIAN_PRESET_IDS.endpoint,
        workspaceId: updated.workspaceId || "",
        indexId: updated.indexId || "",
        categoryId: updated.categoryId || "default",
        accessKeyId: "",
        accessKeySecret: "",
        clearAccessKey: false
      });
      onToast?.("百炼知识库配置已保存（AccessKey 已加密落库）");
    } catch (err) {
      onToast?.(err?.message || "保存知识库配置失败", "error");
    } finally {
      setKbSaving(false);
    }
  }

  async function handleTestKb() {
    if (kbIsDirty) {
      onToast?.("检测到未保存的知识库修改，请先点击「保存知识库配置」后再测试连通性", "warning");
      return;
    }
    setKbTesting(true);
    setKbTestResult(null);
    try {
      const res = await testAdminKbConfig();
      setKbTestResult({
        ok: true,
        message: `百炼知识库 ${res.indexId} 连通成功！当前云端已索引 ${res.totalIndexedDocuments} 份文档（耗时 ${res.durationMs} ms）`
      });
      onToast?.("阿里云百炼知识库连通测试通过！");
    } catch (err) {
      setKbTestResult({ ok: false, message: err?.message || "知识库连通测试失败" });
      onToast?.(err?.message || "知识库连通测试失败", "error");
    } finally {
      setKbTesting(false);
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
      const parts = [`主力模型 ${res.model} 连通成功（${res.durationMs} ms）`];
      if (res.fastModel) {
        if (res.fastOk) {
          parts.push(`轻量模型 ${res.fastModel} 连通成功（${res.fastDurationMs} ms）`);
        } else {
          parts.push(`轻量模型 ${res.fastModel} 异常：${res.fastError || "不可用"}`);
        }
      }
      const allOk = !res.fastModel || res.fastOk !== false;
      setTestResult({ ok: allOk, message: parts.join("；") });
      onToast?.(allOk ? "AI 大模型接口连通测试通过！" : "主力模型连通正常，但轻量模型测试异常", allOk ? "success" : "warning");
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
  const presetFastModels = config?.presets?.[form.provider]?.fastModels || [];
  const presetHints = config?.presets?.[form.provider]?.modelHints || {};
  const isCustomProvider = form.provider === "custom";
  const keySourceLabel = config?.keySource === "db"
    ? "数据库加密配置"
    : config?.keySource === "env"
      ? "环境变量兜底"
      : "未配置";
  const kbKeySourceLabel = kbConfig?.keySource === "db"
    ? "数据库加密配置"
    : kbConfig?.keySource === "env"
      ? "环境变量兜底"
      : "未配置";

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title"><Icon.Sparkles size={15} /> 平台级 AI 大模型配置（全公司共用一个 Key）</div>
          {config?.configured && config?.enabled ? (
            <span className="badge badge-done">
              已启用 · {config.model}{config.fastModel && config.fastModel !== config.model ? ` + ${config.fastModel}` : ""}
            </span>
          ) : (
            <span className="badge badge-hold">未配置 / 已停用</span>
          )}
        </div>
        <form className="card-body" onSubmit={handleSave}>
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
                      data-tooltip={presetHints[m] || m}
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
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
              <label className="field-label" htmlFor="ai-fast-model" style={{ marginBottom: 0 }}>
                极速轻量模型（可选 · 双模型分级提速与自动降级兜底）
              </label>
              {form.fastModel ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 22, padding: "0 6px", fontSize: 11.5 }}
                  onClick={() => setForm((f) => ({ ...f, fastModel: "" }))}
                >
                  关闭双模型
                </button>
              ) : null}
            </div>
            <input
              id="ai-fast-model"
              className="field-input"
              value={form.fastModel}
              onChange={(e) => setForm((f) => ({ ...f, fastModel: e.target.value }))}
              placeholder="留空则全场景走主力模型；推荐如 qwen3.8-flash / qwen4-35b-a3b"
            />
            {presetFastModels.length > 0 ? (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                {presetFastModels.map((m) => (
                  <button
                    key={m}
                    type="button"
                    data-tooltip={presetHints[m] || `设为极速轻量模型：${m}`}
                    className={`mention-chip ${form.fastModel === m ? "active" : ""}`}
                    style={form.fastModel === m ? { borderColor: "var(--accent)", color: "var(--accent)" } : undefined}
                    onClick={() => setForm((f) => ({ ...f, fastModel: m }))}
                  >
                    <Icon.Zap size={11} /> {m}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="field-help" style={{ marginTop: 6 }}>
              启用后：表格汇报批量提炼、任务拆解优先走轻量模型显著提速；智能体对话与长汇报润色仍走主力旗舰模型，遇超时、429 限流或服务抖动时自动双向无感降级兜底。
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

      {/* Alibaba Cloud Bailian Knowledge Base (RAG) Configuration */}
      <div className="card">
        <div className="card-header" style={{ flexWrap: "wrap", gap: 8 }}>
          <div className="card-title"><Icon.BookOpen size={15} /> 阿里云百炼知识库（RAG）配置</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {!kbForm.workspaceId && !kbForm.indexId ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setKbForm((f) => ({
                  ...f,
                  endpoint: BAILIAN_PRESET_IDS.endpoint,
                  workspaceId: BAILIAN_PRESET_IDS.workspaceId,
                  indexId: BAILIAN_PRESET_IDS.indexId,
                  categoryId: BAILIAN_PRESET_IDS.categoryId
                }))}
              >
                一键填入已建百炼资源 ID
              </button>
            ) : null}
            {kbConfig?.ready ? (
              <span className="badge badge-done">已就绪 · {kbConfig.indexId}</span>
            ) : (
              <span className="badge badge-hold">未配置 / 已停用</span>
            )}
          </div>
        </div>
        <form className="card-body" onSubmit={handleSaveKb}>
          <div className="toggle-row" style={{ marginBottom: 12 }} onClick={() => setKbForm((f) => ({ ...f, enabled: !f.enabled }))}>
            <div>
              <div style={{ fontWeight: 600 }}>开启知识库 AI 文档解析与 RAG 检索</div>
              <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>
                开启后，员工上传至公司/部门/个人知识库的文档将自动同步百炼解析，AI 助手严格按权限检索并引用原文回答
              </div>
            </div>
            <Switch checked={kbForm.enabled} onChange={(val) => setKbForm((f) => ({ ...f, enabled: val }))} ariaLabel="开启知识库 AI 检索" />
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="kb-endpoint">百炼服务接入点（Endpoint）</label>
              <input
                id="kb-endpoint"
                className="field-input"
                value={kbForm.endpoint}
                onChange={(e) => setKbForm((f) => ({ ...f, endpoint: e.target.value }))}
                placeholder="bailian.cn-beijing.aliyuncs.com"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="kb-workspace">业务空间 ID（WorkspaceId）</label>
              <input
                id="kb-workspace"
                className="field-input"
                value={kbForm.workspaceId}
                onChange={(e) => setKbForm((f) => ({ ...f, workspaceId: e.target.value }))}
                placeholder={BAILIAN_PRESET_IDS.workspaceId}
              />
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="kb-index">知识库 ID（IndexId）</label>
              <input
                id="kb-index"
                className="field-input"
                value={kbForm.indexId}
                onChange={(e) => setKbForm((f) => ({ ...f, indexId: e.target.value }))}
                placeholder={BAILIAN_PRESET_IDS.indexId}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="kb-category">数据类目 ID（CategoryId）</label>
              <input
                id="kb-category"
                className="field-input"
                value={kbForm.categoryId}
                onChange={(e) => setKbForm((f) => ({ ...f, categoryId: e.target.value }))}
                placeholder={BAILIAN_PRESET_IDS.categoryId}
              />
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label" htmlFor="kb-ak-id">
                RAM AccessKey ID（来源：{kbKeySourceLabel}{kbConfig?.accessKeyIdMasked ? ` · ${kbConfig.accessKeyIdMasked}` : ""}）
              </label>
              <input
                id="kb-ak-id"
                type="password"
                className="field-input"
                autoComplete="new-password"
                disabled={kbForm.clearAccessKey}
                value={kbForm.accessKeyId}
                onChange={(e) => setKbForm((f) => ({ ...f, accessKeyId: e.target.value }))}
                placeholder={kbConfig?.accessKeyIdMasked ? "留空保持已加密的 AccessKey ID" : "LTAI5t..."}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="kb-ak-secret">
                RAM AccessKey Secret{kbConfig?.accessKeySecretMasked ? `（${kbConfig.accessKeySecretMasked}）` : ""}
              </label>
              <input
                id="kb-ak-secret"
                type="password"
                className="field-input"
                autoComplete="new-password"
                disabled={kbForm.clearAccessKey}
                value={kbForm.accessKeySecret}
                onChange={(e) => setKbForm((f) => ({ ...f, accessKeySecret: e.target.value }))}
                placeholder={kbConfig?.accessKeySecretMasked ? "留空保持已加密的 Secret" : "粘贴子账号 AccessKey Secret"}
              />
            </div>
          </div>

          {kbConfig?.keySource === "db" ? (
            <div
              style={{ display: "inline-flex", alignItems: "center", gap: 6, marginBottom: 12, fontSize: 12, color: "var(--ink-secondary)", cursor: "pointer" }}
              onClick={() => setKbForm((f) => ({
                ...f,
                clearAccessKey: !f.clearAccessKey,
                accessKeyId: !f.clearAccessKey ? "" : f.accessKeyId,
                accessKeySecret: !f.clearAccessKey ? "" : f.accessKeySecret
              }))}
            >
              <Checkbox checked={kbForm.clearAccessKey} readOnly ariaLabel="清除已保存的百炼 AccessKey" />
              <span>清除已保存的百炼 AccessKey</span>
            </div>
          ) : null}

          {kbTestResult ? (
            <div
              style={{
                padding: "9px 12px",
                borderRadius: 8,
                marginBottom: 12,
                fontSize: 12.5,
                background: kbTestResult.ok ? "var(--success-soft)" : "var(--danger-soft)",
                color: kbTestResult.ok ? "var(--success-text)" : "var(--danger-text)"
              }}
            >
              {kbTestResult.ok ? "✅ " : "❌ "}{kbTestResult.message}
            </div>
          ) : null}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button type="submit" className="btn btn-primary" disabled={kbSaving}>
              <Icon.Check size={14} /> {kbSaving ? "保存中…" : "保存知识库配置"}
            </button>
            <button type="button" className="btn btn-ai" disabled={kbTesting || kbIsDirty || !kbConfig?.configured} onClick={handleTestKb}>
              <Icon.BookOpen size={14} /> {kbTesting ? "测试中…" : "测试知识库连通性"}
            </button>
            {kbIsDirty ? (
              <span style={{ fontSize: 12, color: "var(--warn-text)" }}>配置已修改，请先保存再测试连通性</span>
            ) : null}
          </div>
          <div className="field-help" style={{ marginTop: 8 }}>
            安全提示：全公司仅共用 1 个百炼索引，所有三级隔离与自定义白名单均由本系统服务端强制鉴权，个人私密文档严禁跨账号泄露。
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
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
              <div className="stat-pill">
                <span className="stat-pill-val tabular accent">{config.usage7d.totalCalls ?? 0}</span>
                <span className="stat-pill-label">成功调用次数</span>
              </div>
              <div className="stat-pill">
                <span className="stat-pill-val tabular">{config.usage7d.activeUsers ?? 0}</span>
                <span className="stat-pill-label">活跃使用人数</span>
              </div>
              <div className="stat-pill">
                <span className="stat-pill-val tabular">
                  {config.usage7d.avgDurationMs > 0 ? `${(config.usage7d.avgDurationMs / 1000).toFixed(2)}s` : "—"}
                </span>
                <span className="stat-pill-label">平均响应耗时</span>
              </div>
              <div
                className="stat-pill"
                data-tooltip={`近7天共 ${config.usage7d.attemptCalls ?? config.usage7d.totalCalls ?? 0} 次请求，失败 ${config.usage7d.errorCalls ?? 0} 次，自动降级兜底成功 ${config.usage7d.fallbackCalls ?? 0} 次`}
              >
                <span className="stat-pill-val tabular" style={{ color: (config.usage7d.successRate ?? 100) >= 95 ? "var(--success-text)" : "var(--warn-text)" }}>
                  {config.usage7d.successRate ?? 100}%
                </span>
                <span className="stat-pill-label">
                  调用成功率{config.usage7d.fallbackCalls > 0 ? `（含降级 ${config.usage7d.fallbackCalls}）` : ""}
                </span>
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
                    {FEATURE_LABELS[row.feature] || row.feature}：{row.calls} 次{row.avgDurationMs > 0 ? ` · ${(row.avgDurationMs / 1000).toFixed(1)}s` : ""}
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
