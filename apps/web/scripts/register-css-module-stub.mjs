// Registers lightweight CJS `.css` and `.scss` extension stubs for Node/tsx
// unit tests so components importing CSS Modules or route-scoped SCSS render
// cleanly in SSR unit tests.
import Module from 'node:module';

const extMap = Module._extensions;
if (extMap) {
  const cssProxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === '__esModule') return false;
        if (prop === 'default') return cssProxy;
        return typeof prop === 'string' ? prop : undefined;
      },
    }
  );
  for (const ext of ['.css', '.scss']) {
    if (!extMap[ext]) {
      extMap[ext] = (mod) => {
        mod.exports = cssProxy;
      };
    }
  }
}
