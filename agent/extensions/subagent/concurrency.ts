export async function mapWithAgentLimits<TIn, TOut>(
  items: TIn[], concurrency: number, limits: Record<string, number>,
  getAgent: (item: TIn, index: number) => string, fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  const results = new Array<TOut>(items.length);
  const pending = items.map((item, index) => ({ item, index, agent: getAgent(item, index) }));
  const active = new Map<string, number>();
  const running = new Set<Promise<void>>();
  while (pending.length || running.size) {
    while (running.size < Math.max(1, concurrency)) {
      const index = pending.findIndex(({ agent }) => (active.get(agent) ?? 0) < (Number.isInteger(limits[agent]) && limits[agent] > 0 ? limits[agent] : Infinity));
      if (index < 0) break;
      const task = pending.splice(index, 1)[0];
      active.set(task.agent, (active.get(task.agent) ?? 0) + 1);
      let promise: Promise<void>;
      promise = Promise.resolve().then(() => fn(task.item, task.index)).then((result) => { results[task.index] = result; }).finally(() => {
        active.set(task.agent, active.get(task.agent)! - 1);
        running.delete(promise);
      });
      running.add(promise);
    }
    if (running.size) await Promise.race(running);
  }
  return results;
}
