// Registers a lightweight CJS `.css` extension stub for Node/tsx unit tests
// so components importing `*.module.css` render cleanly in SSR unit tests.
import Module from 'node:module';

const extMap = Module._extensions;
if (extMap && !extMap['.css']) {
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
  extMap['.css'] = (mod) => {
    mod.exports = cssProxy;
  };
}
