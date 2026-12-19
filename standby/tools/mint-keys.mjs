// Makes the two public API keys (anon, service_role) from a JWT secret, the way Supabase does.
// Usage: node tools/mint-keys.mjs <jwt-secret>   -> prints ANON_KEY=... and SERVICE_ROLE_KEY=...
import { createHmac } from 'node:crypto';
const secret = process.argv[2];
if (!secret || secret.length < 32) { console.error('need a JWT secret of 32+ characters'); process.exit(1); }
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = (payload) => {
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64(payload);
  return `${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`;
};
const iat = Math.floor(Date.now() / 1000), exp = iat + 10 * 365 * 24 * 3600;
console.log(`ANON_KEY=${sign({ iss: 'castslate-standby', role: 'anon', iat, exp })}`);
console.log(`SERVICE_ROLE_KEY=${sign({ iss: 'castslate-standby', role: 'service_role', iat, exp })}`);
