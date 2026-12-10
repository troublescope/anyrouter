export const noisyToolOutput = "\x1b]0;title\x07\x1b[32mboot\x1b[0m \t\r\n" +
  "10%\r50%\r100%\r\n\r\n\r\n\r\n" + "one row\r\n".repeat(260) + "\r\n\r\nend  \r\n";
export const cleanedToolOutput = "boot\n100%\n\none row\n(repeated 260 times)\n\n\nend";

export const prettyToolJson = '[\n[\n' + " ".repeat(2200) + '{"label": "two  spaces \\" here", "n": 1e400, "zero": -0}\n]\n]';
export const brokenToolJson = '{\r\n' + '  "invalid": true,  \r\n'.repeat(1100);
export const encodedToolOutput = btoa("mock image bytes!".repeat(250));

export function toolList(count = 900) {
  return Array.from({ length: count }, (_, i) => `entry ${String(i).padStart(4, "0")}  src/module-${i}/feature.ts`).join("\n");
}

export const toolStack = "Error: task failed\n    at first (" + "very deep / ".repeat(300) + ")\n" +
  Array.from({ length: 240 }, (_, i) => `    at run${i} (/work/src/main.ts:${i}:4)`).join("\n");

export function toolRound(turn: string, ...results: string[]) {
  const calls = results.map((_, index) => ({
    id: `${turn}-${index}`, type: "function" as const, function: { name: "shell", arguments: '{ "command": "show output" }' },
  }));
  return [
    { role: "assistant" as const, content: null, tool_calls: calls },
    ...results.map((content, i) => ({ role: "tool" as const, tool_call_id: calls[i]!.id, content })),
  ];
}

export function codingTranscript() {
  const diff = 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -10,1 +10,500 @@\n' +
    Array.from({ length: 500 }, (_, i) => `+export const entry${i} = makeEntry(${i});`).join("\n");
  const grep = Array.from({ length: 1050 }, (_, i) => `src/module-${i}/index.ts:${i + 1}: const entry = findHandler(request);`).join("\n");
  const npm = "\x1b[32mnpm install\x1b[0m\r\n10%\r70%\r100%\r\n" +
    'npm warn deprecated: use the supported package\r\n'.repeat(420) + "installed 158 packages";
  return [diff, grep, toolList(), npm];
}
