// Isolate-local diagnostics. Count dispatched RPCs and KV keys, including
// rejected promises. Never retain bindings, keys, request IDs or payloads.
const counts = { kvReads:0, kvWrites:0, kvDeletes:0, routingRpc:0, streamRpc:0 };
export function counted<T>(kind:keyof typeof counts, task:T, units=1):T {
  counts[kind] += units;
  return task;
}
export function operationCounts() {
  return {scope:'isolate', ...counts};
}
