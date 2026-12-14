/**
 * 全局设置（spec-teaching-level-mark §7.2 / §9）
 *
 * 存储位置：workspace.json 的 `settings` 段。workspace.json 由 store.ts 统一管理
 * （书架索引 + 整体可搬迁），settings 挂在这里可避免多一份配置文件。
 *
 * 闸门取值优先级（高 → 低）：
 *   1. 环境变量 SHUGU_DENSITY_GATE   —— 便于临时压过配置做验收/调试，不需要改盘内文件
 *   2. workspace.json settings.density_gate
 *   3. 代码默认 'off'（D3 定稿：教学程度标注不再被密度闸门拦住）
 *
 * 设计约束：本模块只做「配置读写 + 取值解析」，不参与标注写入判定；
 * 判定统一由 annotations.ts 的 densityGateResult() 消费 resolveDensityGate() 结果。
 */
import { readJson, writeJsonAtomic, PATHS, Mutex, exists } from './store.js';
import { ApiError, ERROR_CODES } from './types.js';
import type { DensityGateMode, DensityGateState, WorkspaceSettings } from './types.js';

export const DENSITY_GATE_MODES: readonly DensityGateMode[] = ['off', 'teaching-only', 'all'];
export const DEFAULT_DENSITY_GATE: DensityGateMode = 'off';

/** workspace.json 里被本模块关心的最小形状：其余字段原样保留，不做任何裁剪 */
interface WorkspaceShape {
  version?: number;
  updated_at?: string;
  groups?: unknown[];
  items?: Record<string, unknown>;
  settings?: Partial<WorkspaceSettings> & Record<string, unknown>;
  [key: string]: unknown;
}

/** settings 写入串行化：与书架写操作共用一个进程内锁，避免 workspace.json 并发覆盖 */
const settingsMutex = new Mutex();

export function isDensityGateMode(value: unknown): value is DensityGateMode {
  return typeof value === 'string' && (DENSITY_GATE_MODES as readonly string[]).includes(value);
}

/** 环境变量解析：非法值按「未设置」处理，避免手滑写错导致闸门行为不可预期 */
function envGateMode(): DensityGateMode | undefined {
  const raw = process.env.SHUGU_DENSITY_GATE;
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  return isDensityGateMode(v) ? v : undefined;
}

async function readWorkspace(): Promise<WorkspaceShape> {
  if (!(await exists(PATHS.workspace))) {
    return { version: 1, groups: [], items: {} };
  }
  return readJson<WorkspaceShape>(PATHS.workspace);
}

/**
 * 当前生效的闸门配置（带来源）。读取失败（文件损坏等）时不阻断标注流程：
 * 记录到调用方可见的 source='default'，避免「配置坏了就完全不能标注」。
 */
export async function resolveDensityGate(): Promise<DensityGateState> {
  const env = envGateMode();
  if (env) return { mode: env, source: 'env' };
  try {
    const ws = await readWorkspace();
    const stored = ws.settings?.density_gate;
    if (isDensityGateMode(stored)) return { mode: stored, source: 'workspace' };
  } catch {
    // 配置读取异常按默认值继续，不改变写入可用性
  }
  return { mode: DEFAULT_DENSITY_GATE, source: 'default' };
}

/** 读设置（GET /settings）：density_gate 为生效值，其余字段原样回显便于前端展示 */
export async function getSettings(): Promise<{
  settings: WorkspaceSettings;
  gate_source: DensityGateState['source'];
  defaults: WorkspaceSettings;
}> {
  const ws = await readWorkspace().catch(() => ({}) as WorkspaceShape);
  const gate = await resolveDensityGate();
  return {
    settings: {
      ...(ws.settings as Partial<WorkspaceSettings> | undefined),
      density_gate: gate.mode,
    } as WorkspaceSettings,
    gate_source: gate.source,
    defaults: { density_gate: DEFAULT_DENSITY_GATE },
  };
}

/**
 * 写设置（PUT /settings）：只接受 density_gate，其余键忽略并保持原值。
 * 注意：环境变量优先于本处写入的值——若 env 存在，写入会成功落盘但不生效，
 * 返回值里的 gate_source 会如实标为 'env'，由调用方决定是否提示用户。
 */
export async function updateSettings(
  patch: unknown,
): Promise<{ settings: WorkspaceSettings; gate_source: DensityGateState['source'] }> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'settings 必须是对象', 400);
  }
  const raw = patch as Record<string, unknown>;
  const mode = raw.density_gate;
  if (mode === undefined) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 'settings 至少要包含 density_gate', 400, {
      allowed: Array.from(DENSITY_GATE_MODES),
    });
  }
  if (!isDensityGateMode(mode)) {
    throw new ApiError(ERROR_CODES.VALIDATION_ERROR, `非法 density_gate：${String(mode)}`, 400, {
      allowed: Array.from(DENSITY_GATE_MODES),
    });
  }

  return settingsMutex.run(async () => {
    const ws = await readWorkspace();
    const next: WorkspaceShape = {
      ...ws,
      settings: { ...(ws.settings ?? {}), density_gate: mode },
      updated_at: new Date().toISOString(),
    };
    await writeJsonAtomic(PATHS.workspace, next);
    const gate = await resolveDensityGate();
    return {
      settings: { ...(next.settings as WorkspaceSettings), density_gate: gate.mode },
      gate_source: gate.source,
    };
  });
}
