/**
 * RAG provider：外部检索端点（http）
 *
 * 协议（POST JSON，8s 超时）：
 *   请求 { query, top_k }
 *   响应 { hits: [{ title, page?, url?, excerpt, score? }] }
 * 端点通过环境变量注入：SHUGU_RAG_ENDPOINT（未配置即视为 skipped）。
 *
 * 约束：缺 title 的命中直接丢弃（来源强制），并把丢弃条数回传给调用方统计。
 */

const TIMEOUT_MS = Number(process.env.SHUGU_RAG_TIMEOUT_MS ?? 8000);

export interface HttpSearchOutcome {
  hits: import('./types.js').RagHit[];
  /** 未配置端点 */
  skipped: boolean;
  /** 本 provider 因缺 title 丢弃的条数 */
  dropped: number;
  error?: string;
}

interface RawHttpHit {
  title?: unknown;
  page?: unknown;
  url?: unknown;
  excerpt?: unknown;
  score?: unknown;
}

function endpoint(): string {
  return (process.env.SHUGU_RAG_ENDPOINT ?? '').trim();
}

export async function searchHttp(query: string, topK: number): Promise<HttpSearchOutcome> {
  const url = endpoint();
  if (!url) return { hits: [], skipped: true, dropped: 0 };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, top_k: topK }),
      signal: controller.signal,
    });
    if (!resp.ok) return { hits: [], skipped: false, dropped: 0, error: `HTTP ${resp.status}` };

    const data = (await resp.json()) as { hits?: RawHttpHit[] };
    const hits: import('./types.js').RagHit[] = [];
    let dropped = 0;
    for (const raw of data.hits ?? []) {
      const title = typeof raw.title === 'string' ? raw.title.trim() : '';
      const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt.trim() : '';
      if (!title || !excerpt) {
        dropped += 1; // 无出处不成卡（D5）
        continue;
      }
      const page = typeof raw.page === 'number' ? raw.page : null;
      const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? Math.min(Math.max(raw.score, 0), 1) : 0.6;
      hits.push({
        provider: 'http',
        source: { title, page, url: typeof raw.url === 'string' ? raw.url : null },
        excerpt,
        score,
      });
    }
    return { hits, skipped: false, dropped };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { hits: [], skipped: false, dropped: 0, error: message.includes('abort') ? 'timeout' : message };
  } finally {
    clearTimeout(timer);
  }
}
