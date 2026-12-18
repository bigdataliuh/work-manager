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
          <label className="field-label" htmlFor="login-user">部门账号</label>
          <input
            id="login-user"
            className="field-input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="请输入账号名"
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
              placeholder="请输入密码"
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
          使用部门分配的账号登录 · 如忘记密码请联系管理员重置
        </div>
      </form>
    </div>
  );
}
