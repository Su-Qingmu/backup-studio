/**
 * IPC 契约：preload 暴露给渲染层的方法入参/出参结构。
 *
 * 只在此定义一份，preload 与渲染层 api 都从这里 import 并 re-export；
 * 两侧各写一份时字段会漂移（PlanPayload 曾缺 truncated/totalActions/previewLimit），
 * 而类型检查不会报错，因为两份都是合法定义。
 */

import type { AppState, PlanAction, SyncMode } from './types';

export interface StartOptions {
  sourceRoot: string;
  targetRoot: string;
  syncMode: SyncMode;
  allowMassDelete: boolean;
  resume: boolean;
  /** 「需人工确认」回执：携带用户确认时的许可修订号 */
  acknowledgeRisk?: number;
}

export interface PlanPayload {
  actions: PlanAction[];
  summary: AppState['summary'];
  requiresConfirmation: boolean;
  confirmReason: string;
  /**
   * 引擎在计划条目超过预览上限时的截断标记。
   * 引擎未上报该字段时为 undefined，界面据此显示「已展示前 N 项」提示。
   */
  truncated?: boolean;
  /** 截断前的完整条目数。 */
  totalActions?: number;
  /** 预览上限，与 electron/engine/planner.ts 的 MAX_PREVIEW_ACTIONS 保持一致。 */
  previewLimit?: number;
  /** 本次计划的定位授权作用域 ID；没有则表示当前不允许定位。 */
  revealScopeId?: string;
}

export interface ProgressPayload {
  copiedBytes: number;
  bytes: number;
  activeFile?: string;
  throughput: number;
  etaMs: number;
}
