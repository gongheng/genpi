// run 队列（契约 33）：活跃 run 期间的新工作需求不再「自动搁置旧 run」，而是入队串行接续——
// worktree 隔离保证互不干扰，单活跃锁（契约 15）不破：队列只把「开始时刻」推后。
// 持久化 <项目根>/.genpi/queue.json（原子写，进程重启不丢）；消费由展示层在 run 终态事件后驱动
//（引擎不感知队列：路由是展示层职责，引擎仍只见 start/resume）。
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PathId, Tier } from "../types";

export interface QueuedRoute {
  path: PathId;
  tier?: Tier;
  waive?: boolean;
  waiveReason?: string;
  title?: string;
  /** 路由理由快照（展示用；前缀入队由调用方给出说明） */
  reason: string;
  by: "model" | "heuristic" | "prefix";
  followUp?: boolean;
}

export interface QueuedRequest {
  id: string;
  /** 需求规范文本（前缀剥离后） */
  text: string;
  ts: string;
  /** 路由结果快照（入队时定档，消费时零路由成本与零再判定） */
  route: QueuedRoute;
  /** 启动失败连续计数（2026-12-27 审查）：失败重投放回队首时 +1，≥上限即移除不再重投——
   *  防「取出→失败→放回」变新死循环（重投修复饿死必须自带防回环） */
  failCount?: number;
}

/** 单写者假设（对齐台账单活跃锁的粒度）：队列文件由单个 genpi 前端进程读写（TUI 或 ACP 之一活跃），
 *  push/remove/takeNext 之间不做跨进程互斥——两前端并发写为 last-writer-wins（极端场景，损失可接受：
 *  队列是便利层不是账本，run 台账才是恢复依据）。 */
export class RunQueue {
  constructor(private file: string) {}

  async list(): Promise<QueuedRequest[]> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as { items?: QueuedRequest[] };
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return []; // 不存在/损坏 = 空队列（对齐台账「跳过损坏」精神：统计与展示不因个别文件损坏而失败）
    }
  }

  /** 入队（FIFO 尾部；原子写：tmp+rename，防进程被杀留半截 JSON）。 */
  async push(text: string, route: QueuedRoute, now: () => Date = () => new Date()): Promise<QueuedRequest> {
    const items = await this.list();
    const item: QueuedRequest = {
      id: `q${now().getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      text,
      ts: now().toISOString(),
      route,
    };
    items.push(item);
    await this.#write(items);
    return item;
  }

  async remove(id: string): Promise<boolean> {
    const items = await this.list();
    const next = items.filter((i) => i.id !== id);
    if (next.length === items.length) return false;
    await this.#write(next);
    return true;
  }

  /** 失败重投（放回 FIFO 头部，id/ts/路由快照不变）：封顶移除由消费方负责（failCount 语义见接口注释）。 */
  async requeueFront(item: QueuedRequest): Promise<void> {
    const items = await this.list();
    await this.#write([item, ...items.filter((i) => i.id !== item.id)]);
  }

  /** 取出最旧一项（FIFO 头部）。 */
  async takeNext(): Promise<QueuedRequest | null> {
    const items = await this.list();
    if (items.length === 0) return null;
    const [next, ...rest] = items;
    await this.#write(rest);
    return next;
  }

  async #write(items: QueuedRequest[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true }); // 父目录自洽（对齐 appendConversation：生产中曾因目录缺失静默失败）
    const tmp = join(dirname(this.file), `queue.json.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`);
    await writeFile(tmp, JSON.stringify({ items }, null, 2));
    await rename(tmp, this.file);
  }
}
