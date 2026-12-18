import React, { useState } from "react";
import { Icon } from "../components/Icons.jsx";

export function LoadingScreen() {
  return (
    <div className="login-shell">
      <div className="login-card" style={{ textAlign: "center", padding: "36px 28px" }}>
        <div className="login-logo-wrap" style={{ margin: "0 auto 16px" }}>
          <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" className="login-logo" />
        </div>
        <div className="login-title">江苏文创 · 工作台</div>
        <div className="login-subtitle" style={{ marginTop: 6 }}>正在连接工作空间…</div>
      </div>
    </div>
  );
}

export function ServiceUnavailableScreen({ onRetry }) {
  return (
    <div className="login-shell">
      <div className="login-card" role="alert">
        <div className="login-brand">
          <div className="login-logo-wrap">
            <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" className="login-logo" />
          </div>
          <div>
            <div className="login-title">服务暂时不可用</div>
            <div className="login-subtitle">无法连接到工作台服务器</div>
          </div>
        </div>
        <div className="alert-box warning">
          <Icon.CloudOff size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>请检查当前网络连接，或稍后点击重试。</span>
        </div>
        <button type="button" className="btn btn-primary btn-lg btn-block" onClick={onRetry}>
          <Icon.Refresh size={15} /> 重新连接
        </button>
      </div>
    </div>
  );
}

export function checkStrongPassword(password, currentPassword = "") {
  const value = String(password || "");
  const minLength = value.length >= 8;
  const hasUpper = /[A-Z]/.test(value);
  const hasLower = /[a-z]/.test(value);
  const hasDigit = /[0-9]/.test(value);
  const notSame = !currentPassword || value !== currentPassword;
  return {
    minLength,
    hasUpper,
    hasLower,
    hasDigit,
    notSame,
    ok: minLength && hasUpper && hasLower && hasDigit && notSame
  };
}

export function PasswordStrengthChecklist({ password, currentPassword = "" }) {
  const check = checkStrongPassword(password, currentPassword);
  const rules = [
    { key: "len", pass: check.minLength, label: "长度至少 8 位" },
    { key: "upper", pass: check.hasUpper, label: "包含大写字母 (A-Z)" },
    { key: "lower", pass: check.hasLower, label: "包含小写字母 (a-z)" },
    { key: "digit", pass: check.hasDigit, label: "包含数字 (0-9)" }
  ];
  return (
    <div className="pw-checklist" aria-label="密码强度要求">
      {rules.map((rule) => (
        <div key={rule.key} className={`pw-rule ${rule.pass ? "pass" : ""}`}>
          <span className="pw-rule-dot">
            {rule.pass ? <Icon.Check size={10} strokeWidth={2.6} /> : null}
          </span>
          <span>{rule.label}</span>
        </div>
      ))}
    </div>
  );
}

export function LoginView({ onSubmit, error, loading }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  function handleSubmit(event) {
    event.preventDefault();
    if (!username.trim() || !password) return;
    onSubmit(username.trim(), password);
  }

  return (
    <div className="login-shell">
      <form className="login-card" onSubmit={handleSubmit}>
        <div className="login-brand">
          <div className="login-logo-wrap">
            <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" className="login-logo" />
          </div>
          <div>
            <div className="login-title">江苏文创 · 工作台</div>
            <div className="login-subtitle">任务排期 · 每日推进 · 一键汇报</div>
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="login-user">登录账号</label>
          <input
            id="login-user"
            className="field-input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="请输入姓名全拼小写"
            autoComplete="username"
            autoFocus
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="login-pass">登录密码</label>
          <div className="password-wrap">
            <input
              id="login-pass"
              className="field-input"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="首次登录请输入初始密码（同账号）"
              autoComplete="current-password"
            />
            <button
              type="button"
              className="password-toggle"
              aria-label={showPassword ? "隐藏密码" : "显示密码"}
              onClick={() => setShowPassword((prev) => !prev)}
            >
              {showPassword ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
            </button>
          </div>
        </div>

        {error ? (
          <div className="alert-box danger" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{error}</span>
          </div>
        ) : null}

        <button
          type="submit"
          className="btn btn-primary btn-lg btn-block"
          disabled={loading || !username.trim() || !password}
        >
          {loading ? "登录中…" : "进入工作台"}
        </button>

        <div style={{ marginTop: 18, fontSize: 11.5, color: "var(--ink-muted)", textAlign: "center" }}>
          使用公司分配的拼音账号登录 · 首次登录需修改初始密码
        </div>
      </form>
    </div>
  );
}

export function ForcePasswordChangeView({ user, onSubmit, onLogout, error, loading }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);

  const strength = checkStrongPassword(newPassword, currentPassword);
  const confirmMismatch = Boolean(confirmPassword && confirmPassword !== newPassword);
  const sameAsOld = Boolean(currentPassword && newPassword && currentPassword === newPassword);
  const canSubmit = Boolean(!loading && currentPassword && strength.ok && confirmPassword === newPassword);

  function handleSubmit(event) {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit(currentPassword, newPassword);
  }

  return (
    <div className="login-shell">
      <form className="login-card" style={{ maxWidth: 440 }} onSubmit={handleSubmit}>
        <div className="login-brand">
          <div className="login-logo-wrap">
            <img src="./assets/jiangsu-wenchuang-mark.png" alt="江苏文创" className="login-logo" />
          </div>
          <div>
            <div className="login-title">你好，{user?.displayName || user?.username}</div>
            <div className="login-subtitle">账号 @{user?.username} · 首次登录需设置专属密码</div>
          </div>
        </div>

        <div className="alert-box info">
          <Icon.Shield size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>为保障账号与部门数据安全，请先将初始密码修改为<strong>至少 8 位且同时包含大写字母、小写字母和数字</strong>的新密码。</span>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="fp-current">当前初始密码</label>
          <div className="password-wrap">
            <input
              id="fp-current"
              className="field-input"
              type={showCurrent ? "text" : "password"}
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              placeholder="请输入刚才登录用的初始密码"
              autoComplete="current-password"
              autoFocus
            />
            <button
              type="button"
              className="password-toggle"
              aria-label={showCurrent ? "隐藏密码" : "显示密码"}
              onClick={() => setShowCurrent((prev) => !prev)}
            >
              {showCurrent ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
            </button>
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="fp-new">设置新密码</label>
          <div className="password-wrap">
            <input
              id="fp-new"
              className="field-input"
              type={showNew ? "text" : "password"}
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              placeholder="如 Jswc2026（大小写字母 + 数字，至少 8 位）"
              autoComplete="new-password"
            />
            <button
              type="button"
              className="password-toggle"
              aria-label={showNew ? "隐藏密码" : "显示密码"}
              onClick={() => setShowNew((prev) => !prev)}
            >
              {showNew ? <Icon.EyeOff size={15} /> : <Icon.Eye size={15} />}
            </button>
          </div>
        </div>

        <PasswordStrengthChecklist password={newPassword} currentPassword={currentPassword} />

        {sameAsOld ? (
          <div className="alert-box warning" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>新密码不能与初始密码相同，请换一个更安全的密码。</span>
          </div>
        ) : null}

        <div className="field">
          <label className="field-label" htmlFor="fp-confirm">确认新密码</label>
          <input
            id="fp-confirm"
            className="field-input"
            type={showNew ? "text" : "password"}
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            placeholder="请再次输入新密码"
            autoComplete="new-password"
          />
          {confirmMismatch ? (
            <div style={{ marginTop: 6, fontSize: 12, color: "var(--danger-text)" }}>两次输入的新密码不一致</div>
          ) : null}
        </div>

        {error ? (
          <div className="alert-box danger" role="alert">
            <Icon.Alert size={15} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{error}</span>
          </div>
        ) : null}

        <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={!canSubmit}>
          {loading ? "正在保存新密码…" : "确认修改并进入工作台"}
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-block"
          style={{ marginTop: 8 }}
          disabled={loading}
          onClick={onLogout}
        >
          <Icon.LogOut size={14} /> 退出登录，切换其他账号
        </button>
      </form>
    </div>
  );
}
