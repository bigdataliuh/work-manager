module.exports = {
  apps: [
    {
      name: "work-manager-api",
      script: "./server/index.js",
      cwd: "/opt/work-manager-clean",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "512M",
      exp_backoff_restart_delay: 200,
      min_uptime: "10s",
      max_restarts: 50,
      kill_timeout: 10000,
      time: true,
      env: {
        NODE_ENV: "production"
      }
    }
  ]
};
