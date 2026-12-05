// Shared setup of the core-rate-architecture test files. The former single
// core-rate-architecture.test.ts (15k lines) was split by section range so no
// file nears the TS2563 control-flow limit (DOS/Rate#2902). Add new assertions to
// the file whose section they extend, or start a new numbered file; never grow
// one file past about 2,000 lines. Import-boundary and server-only checks live in
// core-rate-architecture-boundaries.test.ts.

/** CSS imports in the code under test resolve to a stub in plain Node. */
export async function installCssStub() {
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = { bar: 'bar' };
    };
  }
}
