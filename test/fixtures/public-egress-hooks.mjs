/**
 * 测试专用：让 legacy SSE bridge 子进程里的 publicFetch 把 catalog.example.test 解析到本机 TLS fixture。
 * 不覆盖 env，信任开关与代理变量必须来自实际子进程环境。
 */
import { readFileSync } from 'node:fs';
import { setPublicEgressTestHooks } from '../../lib/public-egress.js';
const cert = readFileSync(new URL('./catalog-proxy/cert.pem', import.meta.url));
setPublicEgressTestHooks({
  resolveAddresses: async () => [{ address: '127.0.0.1', family: 4 }],
  validateAddress: (address) => ({ address }),
  connectOptions: { ca: cert },
});