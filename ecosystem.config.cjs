module.exports = {
  apps: [
    {
      name: 'wa-ai-bot',
      script: './index.js',
      // Wajib 1 instance agar folder sesi ./auth tidak diakses bersamaan
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      // Jangan watch agar rotasi key sesi di ./auth tidak memicu restart
      watch: false,
      max_memory_restart: '250M',
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 5000,
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      out_file: './logs/out.log',
      error_file: './logs/error.log',
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};
