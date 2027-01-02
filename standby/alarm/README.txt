Crash alarm (2026-12-31), in the owner's Amazon account, us-east-2. Nothing here runs on the server itself.
- Lambda castslate-alarm (index.mjs) checks the website, sign-in and database every minute.
- CloudWatch alarm "CastSlate website check": 2 bad minutes of 3 = one email (SNS topic castslate-alarm); one more when it works again.
- CloudWatch alarm "CastSlate server frozen, restarting it": 3 minutes of failed instance checks = Amazon restarts the server.
- Set up or change: CloudShell, bash setup.sh <email> <instance id>. The email is not written here (public repository).
- Slower second check from outside Amazon: .github/workflows/site-check.yml on main; its site-down issue starts the cloud
  scheduled task "CastSlate crash helper" (claude.ai/code/routines).
