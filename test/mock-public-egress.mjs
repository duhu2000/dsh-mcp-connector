import { setPublicEgressTestHooks } from '../lib/public-egress.js';

// 在受限通道内部模拟网络，保留请求前的 URL 判定，并隔离开发机的代理设置。
export function mockPublicFetch(t, handler) {
  const fetchImpl = t.mock.fn(handler);
  setPublicEgressTestHooks({ env: {}, fetchImpl });
  t.after(() => setPublicEgressTestHooks(null));
  return fetchImpl;
}

export function mockCardFetch(t, cards) {
  return mockPublicFetch(t, async (input) => {
    const url = String(input?.url ?? input);
    const card = cards[url];
    if (!card) throw new Error('unexpected fetch: ' + url);
    const response = Response.json(card);
    // 安装流程也会校验响应地址。
    Object.defineProperty(response, 'url', { value: url, configurable: true });
    return response;
  });
}
