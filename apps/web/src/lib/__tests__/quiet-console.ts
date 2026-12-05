// Test helper (DOS/Rate#2863): runs `fn` with the console methods silenced.
//
// A test that pollutes `Object.prototype` (to prove the code under test ignores
// inherited properties) must not let anything write to stderr meanwhile. When
// stderr is a file (`npm test > log`, a nohup run, a CI step that redirects),
// Node writes it with `fs.writeSync`, which reads `error`, `errno` and `code`
// off an internal result object; an inherited `Object.prototype.error` makes
// that write throw, the stream is destroyed and the process dies with an
// unhandled 'error' event. On a pipe or a terminal the same test passes, which
// is why it looked like a flake that depended on load.
//
// Silencing only drops log lines; every assertion still runs.
type ConsoleMethod = 'error' | 'warn' | 'log' | 'info' | 'debug';
const METHODS: ConsoleMethod[] = ['error', 'warn', 'log', 'info', 'debug'];

export async function withQuietConsole<T>(
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = METHODS.map((name) => [name, console[name]] as const);
  for (const name of METHODS) console[name] = () => {};
  try {
    return await fn();
  } finally {
    for (const [name, original] of saved) console[name] = original;
  }
}
